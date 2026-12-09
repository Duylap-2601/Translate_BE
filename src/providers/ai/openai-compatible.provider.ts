import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { spawn } from 'node:child_process';
import OpenAI from 'openai';

import {
  AI_PROVIDER_DEFAULTS,
  type AiProviderName,
} from '../../config/ai-providers.js';
import type {
  AiProvider,
  ChatMessage,
  CompleteOptions,
  SpeechOptions,
  TranscribeOptions,
  TranscriptionResult,
} from './ai-provider.interface.js';
import { isQuotaError } from './quota-error.js';

function isReasoningModel(model: string): boolean {
  const normalized = model.toLowerCase();
  return (
    normalized.includes('gpt-oss') ||
    normalized.includes('qwen3') ||
    normalized.includes('deepseek-r1') ||
    normalized.startsWith('o1') ||
    normalized.startsWith('o3') ||
    normalized.startsWith('o4') ||
    normalized.startsWith('gpt-5')
  );
}

function resolveReasoningEffort(
  model: string,
  options: CompleteOptions,
): CompleteOptions['reasoningEffort'] {
  return isReasoningModel(model) ? (options.reasoningEffort ?? 'low') : undefined;
}

function requiresWavSpeechFormat(model: string): boolean {
  return model.toLowerCase().includes('orpheus');
}

function isRiffWavBuffer(buffer: Buffer): boolean {
  return buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF';
}

function transcodeWavToMp3(wavBuffer: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'wav',
      '-i',
      'pipe:0',
      '-acodec',
      'libmp3lame',
      '-b:a',
      '64k',
      '-f',
      'mp3',
      'pipe:1',
    ]);
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('ffmpeg WAV-to-MP3 conversion timed out'));
    }, 60_000);

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        resolve(Buffer.concat(stdoutChunks));
      } else {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        reject(new Error(`ffmpeg exited with code ${code}: ${stderr}`));
      }
    });

    child.stdin.on('error', () => {
      /* ignore EPIPE if ffmpeg exits early; close handler reports the failure */
    });
    child.stdin.end(wavBuffer);
  });
}

/**
 * Works with any OpenAI-compatible endpoint. Pick the backend via AI_PROVIDER
 * / AI_BASE_URL in the environment; optionally route text completions
 * (translation/summary) through AI_TEXT_BASE_URL + AI_TEXT_API_KEY so STT
 * can stay on Groq Whisper while translation uses Gemini Flash-Lite or OpenAI.
 */
export class OpenAiCompatibleProvider implements AiProvider {
  private readonly logger = new Logger(OpenAiCompatibleProvider.name);
  private readonly client: OpenAI | null;
  private readonly textClient: OpenAI | null;
  private readonly liveClient: OpenAI | null;
  private readonly provider: string;

  constructor(private readonly config: ConfigService) {
    const provider = config.get<string>('ai.provider') ?? 'openai';
    const apiKey = config.get<string>('ai.apiKey');
    const baseUrl = config.get<string>('ai.baseUrl');
    const textApiKey = config.get<string>('ai.textApiKey') ?? apiKey;
    const textBaseUrl = config.get<string>('ai.textBaseUrl') ?? baseUrl;
    this.provider = provider;

    // Ollama / LocalAI / custom self-hosted servers may not require an API key.
    const keyless =
      provider === 'ollama' || provider === 'localai' || provider === 'custom';

    if (apiKey || keyless) {
      this.client = new OpenAI({
        apiKey: apiKey || 'not-needed',
        timeout: 120_000,
        maxRetries: 3,
        ...(baseUrl ? { baseURL: baseUrl } : {}),
      });
    } else {
      this.client = null;
    }

    if (config.get<string>('ai.textApiKey') || config.get<string>('ai.textBaseUrl')) {
      this.textClient = new OpenAI({
        apiKey: textApiKey || 'not-needed',
        timeout: 90_000,
        maxRetries: 3,
        ...(textBaseUrl ? { baseURL: textBaseUrl } : {}),
      });
    } else {
      this.textClient = this.client;
    }

    const liveApiKey = config.get<string>('ai.liveTextApiKey') ?? textApiKey;
    const liveBaseUrl = config.get<string>('ai.liveTextBaseUrl') ?? textBaseUrl;
    if (config.get<string>('ai.liveTextApiKey') || config.get<string>('ai.liveTextBaseUrl')) {
      // A speculative pass is worthless once the utterance ends, so the live
      // client fails fast (30 s timeout, 1 retry) instead of retrying for 90 s.
      this.liveClient = new OpenAI({
        apiKey: liveApiKey || 'not-needed',
        timeout: 30_000,
        maxRetries: 1,
        ...(liveBaseUrl ? { baseURL: liveBaseUrl } : {}),
      });
    } else {
      this.liveClient = this.textClient;
    }

    if (!this.client) {
      this.logger.warn(
        `AI provider "${provider}" has no API key configured. AI features will fail until AI_API_KEY is set.`,
      );
    }
  }

  private requireClient(kind: 'default' | 'text' | 'live' = 'default'): OpenAI {
    const selected =
      kind === 'live'
        ? this.liveClient
        : kind === 'text'
          ? this.textClient
          : this.client;
    if (!selected) {
      throw new Error(
        `AI provider "${this.provider}" is not configured (missing AI_API_KEY)`,
      );
    }
    return selected;
  }

  /**
   * BR-014: the main client to retry a quota-exhausted request on, when it is
   * configured and different from the client that just failed. Returns null
   * when there is no distinct main client to fall back to.
   */
  private fallbackClient(used: OpenAI): OpenAI | null {
    return this.client && this.client !== used ? this.client : null;
  }

  private requireModel(value: string | undefined, feature: string): string {
    if (!value) {
      throw new Error(
        `Provider "${this.provider}" has no ${feature} model configured. Set AI_${feature.toUpperCase()}_MODEL.`,
      );
    }
    return value;
  }

  async transcribe(options: TranscribeOptions): Promise<TranscriptionResult> {
    const client = this.requireClient();
    const model = this.requireModel(
      options.model ?? this.config.get<string>('ai.transcriptionModel'),
      'transcription',
    );

    const file = new File([new Uint8Array(options.audio)], options.filename, {
      type: 'audio/mpeg',
    });

    const response = await client.audio.transcriptions.create({
      file,
      model,
      language: options.language,
      response_format: 'verbose_json',
    });

    const segments = (response.segments ?? []).map((segment) => ({
      startMs: Math.round(segment.start * 1000),
      endMs: Math.round(segment.end * 1000),
      text: segment.text.trim(),
    }));

    return {
      text: response.text.trim(),
      durationMs:
        response.duration !== undefined
          ? Math.round(response.duration * 1000)
          : undefined,
      segments,
    };
  }

  async complete(
    messages: ChatMessage[],
    model: string,
    options: CompleteOptions = {},
  ): Promise<string> {
    const client = this.requireClient(options.fast ? 'live' : 'text');
    const reasoningEffort = resolveReasoningEffort(model, options);

    const payload: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming = {
      model,
      messages,
      temperature: options.temperature ?? 0.2,
      ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      ...(options.responseFormat === 'json_object'
        ? { response_format: { type: 'json_object' } }
        : {}),
    };

    let response;
    try {
      response = await client.chat.completions.create(payload);
    } catch (error) {
      // A speculative pass is worthless once it fails: never retry it.
      if (options.fast || !isQuotaError(error)) {
        throw error;
      }
      const fallback = this.fallbackClient(client);
      if (!fallback) {
        throw error;
      }
      // The main provider may not know the requested model (e.g. a Gemini
      // model id sent to Groq), so translate onto its own default model.
      const fallbackModel =
        AI_PROVIDER_DEFAULTS[this.provider as AiProviderName]?.translationModel ||
        model;
      this.logger.warn(
        `Translation provider quota exhausted for model ${model}; retrying on the main client with model ${fallbackModel}`,
      );
      // The fallback model is not necessarily a reasoning model, so re-resolve
      // the effort instead of replaying the requested model's value.
      const fallbackPayload = { ...payload, model: fallbackModel };
      const fallbackEffort = resolveReasoningEffort(fallbackModel, options);
      if (fallbackEffort) {
        fallbackPayload.reasoning_effort = fallbackEffort;
      } else {
        delete fallbackPayload.reasoning_effort;
      }
      try {
        response = await fallback.chat.completions.create(fallbackPayload);
      } catch {
        // Preserve the original quota error so the gateway still classifies it.
        throw error;
      }
    }

    return response.choices[0]?.message?.content?.trim() ?? '';
  }

  private async runStream(
    client: OpenAI,
    payload: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
    onDelta: (accumulatedText: string) => void,
  ): Promise<string> {
    const stream = await client.chat.completions.create(payload);

    let accumulated = '';
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content;
      if (delta) {
        accumulated += delta;
        onDelta(accumulated);
      }
    }

    return accumulated.trim();
  }

  async completeStream(
    messages: ChatMessage[],
    model: string,
    options: CompleteOptions,
    onDelta: (accumulatedText: string) => void,
  ): Promise<string> {
    const client = this.requireClient(options.fast ? 'live' : 'text');
    const reasoningEffort = resolveReasoningEffort(model, options);

    const payload: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming = {
      model,
      messages,
      temperature: options.temperature ?? 0.2,
      stream: true,
      ...(options.maxTokens ? { max_tokens: options.maxTokens } : {}),
      ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
    };

    // A stream that already delivered output can never be safely restarted:
    // the consumer has seen partial text, so a retry would duplicate it.
    let emittedDelta = false;
    const emit = (accumulatedText: string): void => {
      emittedDelta = true;
      onDelta(accumulatedText);
    };

    try {
      return await this.runStream(client, payload, emit);
    } catch (error) {
      if (options.fast || emittedDelta || !isQuotaError(error)) {
        throw error;
      }
      const fallback = this.fallbackClient(client);
      if (!fallback) {
        throw error;
      }
      // The main provider may not know the requested model (e.g. a Gemini
      // model id sent to Groq), so translate onto its own default model.
      const fallbackModel =
        AI_PROVIDER_DEFAULTS[this.provider as AiProviderName]?.translationModel ||
        model;
      this.logger.warn(
        `Translation provider quota exhausted for model ${model}; retrying on the main client with model ${fallbackModel}`,
      );
      const fallbackPayload = { ...payload, model: fallbackModel };
      const fallbackEffort = resolveReasoningEffort(fallbackModel, options);
      if (fallbackEffort) {
        fallbackPayload.reasoning_effort = fallbackEffort;
      } else {
        delete fallbackPayload.reasoning_effort;
      }
      try {
        return await this.runStream(fallback, fallbackPayload, emit);
      } catch {
        // Preserve the original quota error so the gateway still classifies it.
        throw error;
      }
    }
  }

  async synthesizeSpeech(
    text: string,
    options: SpeechOptions = {},
  ): Promise<Buffer> {
    const client = this.requireClient();
    const model = this.requireModel(
      options.model ?? this.config.get<string>('ai.ttsModel'),
      'tts',
    );
    const voice =
      options.voice ?? this.config.get<string>('ai.ttsVoice') ?? 'alloy';
    const responseFormat = requiresWavSpeechFormat(model) ? 'wav' : 'mp3';

    const response = await client.audio.speech.create({
      model,
      voice: voice as 'alloy',
      input: text,
      response_format: responseFormat,
    });

    const audio = Buffer.from(await response.arrayBuffer());
    if (responseFormat === 'wav' && isRiffWavBuffer(audio)) {
      return transcodeWavToMp3(audio);
    }
    return audio;
  }
}
