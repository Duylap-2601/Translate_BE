import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

import { AI_PROVIDER, type AiProvider } from '../../providers/ai/ai-provider.interface.js';

export interface TranscribedSegment {
  startMs: number;
  endMs: number;
  sourceText: string;
}

export interface TranscriptionOutput {
  detectedLanguage?: string;
  durationMs: number;
  segments: TranscribedSegment[];
}

@Injectable()
export class TranscriptionService {
  constructor(
    @Inject(AI_PROVIDER) private readonly ai: AiProvider,
    private readonly config: ConfigService,
  ) {}

  async transcribeFile(
    audioPath: string,
    sourceLanguage?: string,
  ): Promise<TranscriptionOutput> {
    const audio = await readFile(audioPath);

    const result = await this.ai.transcribe({
      audio,
      filename: basename(audioPath),
      language: sourceLanguage,
      model: this.config.get<string>('ai.transcriptionModel') || undefined,
    });

    // Fall back to a single segment when the provider omits timestamps.
    const segments =
      result.segments.length > 0
        ? result.segments.map((segment) => ({
            startMs: segment.startMs,
            endMs: segment.endMs,
            sourceText: segment.text,
          }))
        : [
            {
              startMs: 0,
              endMs: result.durationMs ?? 0,
              sourceText: result.text,
            },
          ];

    return {
      detectedLanguage: sourceLanguage,
      durationMs: result.durationMs ?? 0,
      segments,
    };
  }
}
