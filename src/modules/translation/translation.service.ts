import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import {
  AI_PROVIDER,
  type AiProvider,
} from '../../providers/ai/ai-provider.interface.js';

export interface TranslatableSegment {
  sourceText: string;
}

export interface TranslatedSegment {
  translatedText: string;
}

const BATCH_SIZE = 25;
const BATCH_CONCURRENCY = 2;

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
    const batches: T[][] = [];
    for (let i = 0; i < segments.length; i += BATCH_SIZE) {
      batches.push(segments.slice(i, i + BATCH_SIZE));
    }

    const translatedBatches: string[][] = Array.from(
      { length: batches.length },
      () => [],
    );

    let nextBatchIndex = 0;
    const workerCount = Math.min(BATCH_CONCURRENCY, batches.length);

    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (nextBatchIndex < batches.length) {
          const currentIndex = nextBatchIndex;
          nextBatchIndex += 1;
          const batch = batches[currentIndex]!;
          translatedBatches[currentIndex] = await this.translateBatch(
            batch,
            targetLanguage,
            sourceLanguage,
            model,
          );
        }
      }),
    );

    const results: Array<T & TranslatedSegment> = [];
    batches.forEach((batch, batchIndex) => {
      const translations = translatedBatches[batchIndex] ?? [];
      batch.forEach((segment, itemIndex) => {
        results.push({
          ...segment,
          translatedText: (translations[itemIndex] ?? '').trim(),
        });
      });
    });

    return results;
  }

  /**
   * Stream translation of a single finalized utterance, emitting progressive
   * partial snapshots (throttled) so UI subtitles update word-by-word.
   */
  async translateLineStream(
    sourceText: string,
    targetLanguage: string,
    sourceLanguage: string | undefined,
    onPartial: (translatedSoFar: string) => void,
  ): Promise<string> {
    const trimmed = sourceText.trim();
    if (!trimmed) {
      return '';
    }

    const model = this.requireModel();
    const sourceHint = sourceLanguage ? ` from ${sourceLanguage}` : '';
    const messages = [
      {
        role: 'system' as const,
        content: `Translate${sourceHint} to ${targetLanguage}. Output ONLY the translation.`,
      },
      { role: 'user' as const, content: trimmed },
    ];
    const options = {
      temperature: 0.1,
      maxTokens: 180,
      reasoningEffort: 'low' as const,
    };

    if (!this.ai.completeStream) {
      const result = await this.ai.complete(messages, model, options);
      const clean = result.trim();
      if (clean) onPartial(clean);
      return clean;
    }

    let lastEmitAt = 0;
    let lastText = '';
    const final = await this.ai.completeStream(messages, model, options, (acc) => {
      const now = Date.now();
      if (now - lastEmitAt >= 60 && acc.trim() !== lastText) {
        lastEmitAt = now;
        lastText = acc.trim();
        onPartial(lastText);
      }
    });

    const clean = final.trim();
    if (clean && clean !== lastText) {
      onPartial(clean);
    }
    return clean;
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
    const sourceHint = sourceLanguage ? ` from ${sourceLanguage}` : '';

    // Single-line fast path: skip JSON array framing for lower latency and
    // fewer tokens on realtime chunks with 1 subtitle line.
    if (batch.length === 1) {
      const text = batch[0]!.sourceText.trim();
      if (!text) return [''];

      const content = await this.ai.complete(
        [
          {
            role: 'system',
            content: `Translate${sourceHint} into ${targetLanguage}. Keep natural spoken phrasing. Output ONLY the translated text.`,
          },
          { role: 'user', content: text },
        ],
        model,
        { temperature: 0.1, reasoningEffort: 'low' },
      );

      const parsed = this.parseArray(content);
      return [parsed?.[0] ?? content.trim()];
    }

    const numbered = batch
      .map((segment, index) => `${index + 1}. ${segment.sourceText}`)
      .join('\n');

    const prompt = [
      `Translate each numbered subtitle line${sourceHint} into ${targetLanguage}.`,
      `Keep natural spoken phrasing and preserve the exact ${batch.length} items in order.`,
      'Reply ONLY with a JSON array of strings.',
      '',
      numbered,
    ].join('\n');

    const content = await this.ai.complete(
      [
        {
          role: 'system',
          content:
            'You are a subtitle translator. Always answer with a valid JSON array of strings matching the input line count.',
        },
        { role: 'user', content: prompt },
      ],
      model,
      { temperature: 0.1, reasoningEffort: 'low' },
    );

    const parsed = this.parseArray(content);
    if (!parsed) {
      this.logger.warn('Translation response was not valid JSON; using raw text');
      return batch.map(() => content);
    }

    if (parsed.length !== batch.length) {
      this.logger.warn(
        `Translation count mismatch: expected ${batch.length}, got ${parsed.length}`,
      );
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
