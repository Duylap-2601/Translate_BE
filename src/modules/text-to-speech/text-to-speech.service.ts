import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AI_PROVIDER, type AiProvider } from '../../providers/ai/ai-provider.interface.js';

const DEFAULT_MAX_CHARS_PER_CHUNK = 3500;
const ORPHEUS_MAX_CHARS_PER_CHUNK = 200;

function maxCharsForModel(model: string): number {
  return model.toLowerCase().includes('orpheus')
    ? ORPHEUS_MAX_CHARS_PER_CHUNK
    : DEFAULT_MAX_CHARS_PER_CHUNK;
}

@Injectable()
export class TextToSpeechService {
  private readonly logger = new Logger(TextToSpeechService.name);

  constructor(
    @Inject(AI_PROVIDER) private readonly ai: AiProvider,
    private readonly config: ConfigService,
  ) {}

  /** Split text into chunks under `maxChars`, preferring sentence and word boundaries. */
  private chunk(text: string, maxChars: number): string[] {
    const trimmed = text.trim();
    if (!trimmed) {
      return [];
    }
    if (trimmed.length <= maxChars) {
      return [trimmed];
    }

    const chunks: string[] = [];
    let current = '';

    const pushPiece = (piece: string) => {
      if (!piece) return;
      if (piece.length > maxChars) {
        if (current) {
          chunks.push(current);
          current = '';
        }
        // Fallback word-split for long unpunctuated sentences.
        for (const word of piece.split(/\s+/)) {
          if (!word) continue;
          if (word.length > maxChars) {
            if (current) {
              chunks.push(current);
              current = '';
            }
            for (let i = 0; i < word.length; i += maxChars) {
              chunks.push(word.slice(i, i + maxChars));
            }
            continue;
          }
          const next = current ? `${current} ${word}` : word;
          if (next.length > maxChars) {
            chunks.push(current);
            current = word;
          } else {
            current = next;
          }
        }
        return;
      }

      const next = current ? `${current} ${piece}` : piece;
      if (next.length > maxChars) {
        if (current) chunks.push(current);
        current = piece;
      } else {
        current = next;
      }
    };

    for (const sentence of trimmed.split(/(?<=[.!?\n])\s+|\n+/)) {
      pushPiece(sentence.trim());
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
    const chunks = this.chunk(text, maxCharsForModel(model));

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
