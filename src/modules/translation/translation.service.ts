import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AI_PROVIDER, type AiProvider } from '../../providers/ai/ai-provider.interface.js';

export interface TranslatableSegment {
  sourceText: string;
}

export interface TranslatedSegment {
  translatedText: string;
}

const BATCH_SIZE = 25;

@Injectable()
export class TranslationService {
  private readonly logger = new Logger(TranslationService.name);

  constructor(
    @Inject(AI_PROVIDER) private readonly ai: AiProvider,
    private readonly config: ConfigService,
  ) {}

  async translateSegments<T extends TranslatableSegment>(
    segments: T[],
    targetLanguage: string,
    sourceLanguage?: string,
  ): Promise<Array<T & TranslatedSegment>> {
    if (segments.length === 0) {
      return [];
    }

    const model = this.requireModel();

    const results: Array<T & TranslatedSegment> = [];

    for (let i = 0; i < segments.length; i += BATCH_SIZE) {
      const batch = segments.slice(i, i + BATCH_SIZE);
      const translations = await this.translateBatch(
        batch,
        targetLanguage,
        sourceLanguage,
        model,
      );

      batch.forEach((segment, index) => {
        results.push({
          ...segment,
          translatedText: translations[index] ?? '',
        });
      });
    }

    return results;
  }

  private requireModel(): string {
    const model = this.config.get<string>('ai.translationModel');
    if (!model) {
      throw new Error(
        'No translation model configured. Set AI_TRANSLATION_MODEL for your provider.',
      );
    }
    return model;
  }

  private async translateBatch(
    batch: TranslatableSegment[],
    targetLanguage: string,
    sourceLanguage: string | undefined,
    model: string,
  ): Promise<string[]> {
    const numbered = batch
      .map((segment, index) => `${index + 1}. ${segment.sourceText}`)
      .join('\n');

    const sourceHint = sourceLanguage
      ? `The source language is ${sourceLanguage}.`
      : 'Detect the source language automatically.';

    const prompt = [
      `Translate each numbered line into ${targetLanguage}.`,
      sourceHint,
      'Preserve the exact line count and order.',
      'Return ONLY a JSON array of strings, one translation per input line, with no extra text.',
      '',
      numbered,
    ].join('\n');

    const content = await this.ai.complete(
      [
        {
          role: 'system',
          content:
            'You are a professional translator. You always answer with a valid JSON array of strings.',
        },
        { role: 'user', content: prompt },
      ],
      model,
      { temperature: 0.2 },
    );

    const parsed = this.parseArray(content);
    if (!parsed) {
      this.logger.warn('Translation response was not valid JSON; using raw text');
      return batch.map(() => content);
    }

    return parsed;
  }

  private parseArray(content: string): string[] | null {
    const match = content.match(/\[[\s\S]*\]/);
    if (!match) {
      return null;
    }

    try {
      const value: unknown = JSON.parse(match[0]);
      if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
        return value as string[];
      }
    } catch {
      return null;
    }

    return null;
  }
}
