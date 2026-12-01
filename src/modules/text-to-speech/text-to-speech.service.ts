import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AI_PROVIDER, type AiProvider } from '../../providers/ai/ai-provider.interface.js';

const MAX_CHARS_PER_CHUNK = 3500;

@Injectable()
export class TextToSpeechService {
  private readonly logger = new Logger(TextToSpeechService.name);

  constructor(
    @Inject(AI_PROVIDER) private readonly ai: AiProvider,
    private readonly config: ConfigService,
  ) {}

  /** Split long text into chunks that respect sentence boundaries. */
  private chunk(text: string): string[] {
    const trimmed = text.trim();
    if (trimmed.length <= MAX_CHARS_PER_CHUNK) {
      return trimmed ? [trimmed] : [];
    }

    const chunks: string[] = [];
    let current = '';

    for (const sentence of trimmed.split(/(?<=[.!?])\s+/)) {
      if ((current + ' ' + sentence).trim().length > MAX_CHARS_PER_CHUNK) {
        if (current) {
          chunks.push(current.trim());
        }
        current = sentence;
      } else {
        current = `${current} ${sentence}`.trim();
      }
    }

    if (current) {
      chunks.push(current.trim());
    }

    return chunks;
  }

  /** Synthesize text to a single mp3 buffer, stitching chunks together. */
  async synthesize(
    text: string,
    voice?: string,
  ): Promise<{ audio: Buffer; model: string; chars: number }> {
    const model = this.config.get<string>('ai.ttsModel');
    if (!model) {
      throw new Error(
        'No TTS model configured. Set AI_TTS_MODEL (or AI_PROVIDER to a provider that supports TTS).',
      );
    }
    const resolvedVoice = voice ?? this.config.get<string>('ai.ttsVoice');
    const chunks = this.chunk(text);

    if (chunks.length === 0) {
      return { audio: Buffer.alloc(0), model, chars: 0 };
    }

    const buffers: Buffer[] = [];
    for (const part of chunks) {
      const audio = await this.ai.synthesizeSpeech(part, {
        voice: resolvedVoice,
        model,
      });
      buffers.push(audio);
    }

    this.logger.log(`Synthesized ${chunks.length} chunk(s), ${text.length} chars`);
    return { audio: Buffer.concat(buffers), model, chars: text.length };
  }
}
