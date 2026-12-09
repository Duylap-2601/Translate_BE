import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import WebSocket from 'ws';

export type StreamMode = 'speech' | 'music';

export interface DeepgramTuning {
  endpointing: string;
  utterance_end_ms: string;
}

/**
 * Endpointing timing per mode (BR-010). Music tolerates longer gaps between
 * sung words so sustained vocals are not chopped mid-word; anything that is not
 * exactly `'music'` coerces to speech.
 */
export function resolveDeepgramTuning(mode?: StreamMode): DeepgramTuning {
  return mode === 'music'
    ? { endpointing: '500', utterance_end_ms: '1500' }
    : { endpointing: '200', utterance_end_ms: '1000' };
}

export interface DeepgramResultMessage {
  type: 'Results';
  is_final?: boolean;
  speech_final?: boolean;
  start?: number;
  duration?: number;
  channel?: {
    alternatives?: Array<{
      transcript?: string;
      languages?: string[];
    }>;
  };
}

export interface DeepgramUtteranceEndMessage {
  type: 'UtteranceEnd';
  last_word_end?: number;
}

export type DeepgramMessage =
  | DeepgramResultMessage
  | DeepgramUtteranceEndMessage
  | { type: string };

export interface StreamCallbacks {
  onInterim: (payload: {
    utteranceId: string;
    sourceText: string;
    startMs: number;
    endMs: number;
  }) => void;
  onUtteranceFinal: (payload: {
    utteranceId: string;
    sourceText: string;
    detectedLanguage?: string;
    startMs: number;
    endMs: number;
  }) => void;
  onError: (message: string) => void;
  onClose?: () => void;
}

const TERMINAL_PUNCTUATION = /[.!?。！？]$/;
const CLAUSE_PUNCTUATION = /[,;:]$/;
const MIN_CLAUSE_FLUSH_CHARS = 45;
const MAX_BUFFER_CHARS = 90;
const MAX_PENDING_AUDIO_CHUNKS = 50;

/**
 * Pure state machine that turns Deepgram interim/final/UtteranceEnd events into
 * clean per-sentence utterances while keeping live interim text smooth.
 */
export class DeepgramTranscriptAccumulator {
  private seq = 1;
  private committedParts: string[] = [];
  private utteranceStartMs: number | null = null;
  private utteranceEndMs = 0;
  private detectedLanguage: string | undefined;

  constructor(private readonly baseOffsetMs = 0) {}

  private currentUtteranceId(): string {
    return `utt-${this.seq}`;
  }

  handleMessage(
    msg: DeepgramMessage,
    callbacks: Pick<StreamCallbacks, 'onInterim' | 'onUtteranceFinal'>,
  ): void {
    if (msg.type === 'UtteranceEnd') {
      this.flush(callbacks.onUtteranceFinal);
      return;
    }

    if (msg.type !== 'Results') {
      return;
    }

    const result = msg as DeepgramResultMessage;
    const alt = result.channel?.alternatives?.[0];
    const transcript = alt?.transcript?.trim() ?? '';

    if (alt?.languages?.[0]) {
      this.detectedLanguage = alt.languages[0];
    }

    const segStartMs =
      this.baseOffsetMs + Math.max(0, Math.round((result.start ?? 0) * 1000));
    const segEndMs =
      segStartMs + Math.max(0, Math.round((result.duration ?? 0) * 1000));

    if (transcript) {
      if (this.utteranceStartMs === null) {
        this.utteranceStartMs = segStartMs;
      }
      this.utteranceEndMs = Math.max(this.utteranceEndMs, segEndMs);
    }

    if (result.is_final) {
      if (transcript) {
        this.committedParts.push(transcript);
      }

      const combined = this.committedParts.join(' ').trim();
      if (!combined) {
        return;
      }

      const shouldFlush =
        Boolean(result.speech_final) ||
        TERMINAL_PUNCTUATION.test(combined) ||
        (CLAUSE_PUNCTUATION.test(combined) &&
          combined.length >= MIN_CLAUSE_FLUSH_CHARS) ||
        combined.length >= MAX_BUFFER_CHARS;

      if (shouldFlush) {
        this.flush(callbacks.onUtteranceFinal);
      } else {
        callbacks.onInterim({
          utteranceId: this.currentUtteranceId(),
          sourceText: combined,
          startMs: this.utteranceStartMs ?? segStartMs,
          endMs: this.utteranceEndMs || segEndMs,
        });
      }
      return;
    }

    // Interim hypothesis: combine committed prefix + current interim tail.
    const liveParts = [...this.committedParts];
    if (transcript) {
      liveParts.push(transcript);
    }
    const liveText = liveParts.join(' ').trim();
    if (!liveText) {
      return;
    }

    callbacks.onInterim({
      utteranceId: this.currentUtteranceId(),
      sourceText: liveText,
      startMs: this.utteranceStartMs ?? segStartMs,
      endMs: this.utteranceEndMs || segEndMs,
    });
  }

  flush(onUtteranceFinal: StreamCallbacks['onUtteranceFinal']): void {
    const sourceText = this.committedParts.join(' ').trim();
    if (!sourceText) {
      return;
    }

    const payload = {
      utteranceId: this.currentUtteranceId(),
      sourceText,
      detectedLanguage: this.detectedLanguage,
      startMs: this.utteranceStartMs ?? this.baseOffsetMs,
      endMs: this.utteranceEndMs || this.baseOffsetMs,
    };

    this.seq += 1;
    this.committedParts = [];
    this.utteranceStartMs = null;
    this.utteranceEndMs = 0;

    onUtteranceFinal(payload);
  }
}

export class DeepgramStreamSession {
  private readonly logger = new Logger(DeepgramStreamSession.name);
  private readonly ws: WebSocket;
  private readonly accumulator: DeepgramTranscriptAccumulator;
  private readonly pendingAudio: Buffer[] = [];
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private lastAudioAt = Date.now();
  private closed = false;
  private totalAudioBytes = 0;

  constructor(
    url: string,
    apiKey: string,
    baseOffsetMs: number,
    private readonly callbacks: StreamCallbacks,
  ) {
    this.accumulator = new DeepgramTranscriptAccumulator(baseOffsetMs);
    this.ws = new WebSocket(url, {
      headers: {
        Authorization: `Token ${apiKey}`,
      },
    });

    this.ws.on('open', () => {
      while (this.pendingAudio.length > 0 && this.ws.readyState === WebSocket.OPEN) {
        const chunk = this.pendingAudio.shift();
        if (chunk) this.ws.send(chunk);
      }

      this.keepAliveTimer = setInterval(() => {
        if (
          this.ws.readyState === WebSocket.OPEN &&
          Date.now() - this.lastAudioAt > 5000
        ) {
          this.ws.send(JSON.stringify({ type: 'KeepAlive' }));
        }
      }, 5000);
    });

    this.ws.on('message', (data) => {
      if (this.closed) return;
      try {
        const text =
          typeof data === 'string'
            ? data
            : Buffer.isBuffer(data)
              ? data.toString('utf8')
              : Array.isArray(data)
                ? Buffer.concat(data).toString('utf8')
                : Buffer.from(data).toString('utf8');
        const msg = JSON.parse(text) as DeepgramMessage;
        this.accumulator.handleMessage(msg, this.callbacks);
      } catch (err) {
        this.logger.warn(
          `Failed to parse Deepgram message: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    this.ws.on('error', (err) => {
      if (!this.closed) {
        this.callbacks.onError(err.message || 'Deepgram streaming error');
      }
    });

    this.ws.on('close', (code) => {
      this.cleanupTimers();
      this.accumulator.flush(this.callbacks.onUtteranceFinal);
      if (!this.closed && code !== 1000 && code !== 1005) {
        this.callbacks.onError(`Deepgram stream closed unexpectedly (${code})`);
      }
      this.closed = true;
      this.callbacks.onClose?.();
    });
  }

  sendAudio(pcmChunk: Buffer): void {
    if (this.closed || pcmChunk.length === 0) {
      return;
    }
    this.lastAudioAt = Date.now();
    this.totalAudioBytes += pcmChunk.length;

    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(pcmChunk);
      return;
    }

    if (this.ws.readyState === WebSocket.CONNECTING) {
      if (this.pendingAudio.length >= MAX_PENDING_AUDIO_CHUNKS) {
        this.pendingAudio.shift();
      }
      this.pendingAudio.push(pcmChunk);
    }
  }

  /** Total streamed seconds (16 kHz * 2 bytes per sample = 32,000 bytes/sec). */
  getStreamedSeconds(): number {
    return Math.round(this.totalAudioBytes / 32_000);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cleanupTimers();
    this.accumulator.flush(this.callbacks.onUtteranceFinal);

    try {
      if (this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'CloseStream' }));
      }
      this.ws.close(1000);
    } catch {
      /* ignore close errors */
    }
  }

  private cleanupTimers(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }
}

@Injectable()
export class DeepgramStreamService {
  private readonly apiKey?: string;
  private readonly model: string;

  constructor(config: ConfigService) {
    this.apiKey = config.get<string>('deepgram.apiKey');
    this.model = config.get<string>('deepgram.model') ?? 'nova-3';
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  getModel(): string {
    return this.model;
  }

  createSession(
    options: {
      sourceLanguage?: string | null;
      baseOffsetMs?: number;
      mode?: StreamMode;
    },
    callbacks: StreamCallbacks,
  ): DeepgramStreamSession {
    if (!this.apiKey) {
      throw new Error('DEEPGRAM_API_KEY is not configured');
    }

    const language =
      options.sourceLanguage && options.sourceLanguage !== 'auto'
        ? options.sourceLanguage
        : 'multi';

    const tuning = resolveDeepgramTuning(options.mode);

    const params = new URLSearchParams({
      model: this.model,
      language,
      encoding: 'linear16',
      sample_rate: '16000',
      channels: '1',
      interim_results: 'true',
      smart_format: 'true',
      punctuate: 'true',
      endpointing: tuning.endpointing,
      utterance_end_ms: tuning.utterance_end_ms,
    });

    const url = `wss://api.deepgram.com/v1/listen?${params.toString()}`;
    return new DeepgramStreamSession(
      url,
      this.apiKey,
      options.baseOffsetMs ?? 0,
      callbacks,
    );
  }
}
