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

export interface GlossaryEntry {
  source: string;
  target: string;
}

/**
 * Optional context shared by Track B (translation quality) and Track C
 * (glossary). Every field is optional so existing callers keep working.
 */
export interface TranslateContext {
  /** Short description of the video/meeting subject. */
  topicContext?: string;
  /** Previous source lines for pronoun/tense continuity; never translated. */
  previousLines?: string[];
  /** Terms that must be translated exactly as given. */
  glossary?: GlossaryEntry[];
}

const BATCH_SIZE = 25;
const BATCH_CONCURRENCY = 2;
const MAX_CONTEXT_LINES = 3;
const MAX_GLOSSARY_TERMS = 20;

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
    context?: TranslateContext,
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
            context,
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
    context?: TranslateContext,
  ): Promise<string> {
    const trimmed = sourceText.trim();
    if (!trimmed) {
      return '';
    }

    const model = this.requireModel();
    const systemPrompt = [
      this.buildTranslationRules(targetLanguage, sourceLanguage),
      'Output ONLY the translated text.',
      this.buildContextBlock(context),
    ]
      .filter(Boolean)
      .join('\n\n');
    const messages = [
      { role: 'system' as const, content: systemPrompt },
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

  private buildTranslationRules(
    targetLanguage: string,
    sourceLanguage?: string,
  ): string {
    const sourceHint = sourceLanguage ? ` from ${sourceLanguage}` : '';
    return [
      `You are a professional subtitle translator. Translate${sourceHint} into ${targetLanguage}.`,
      "Translate the meaning, not the words: keep the speaker's intent, tone and implied subject.",
      `Render idioms, slang and collocations as natural ${targetLanguage} phrasing, never word by word.`,
      `Keep technical terms accurate. When ${targetLanguage} has no established term, keep the source term in parentheses.`,
      'Preserve names, numbers, units and punctuation.',
      'Never add explanations, notes, alternatives or quotation marks around the translation.',
    ].join('\n');
  }

  private buildContextBlock(context?: TranslateContext): string {
    if (!context) {
      return '';
    }

    const blocks: string[] = [];
    const topic = context.topicContext?.trim();
    if (topic) {
      blocks.push(`Topic: ${topic}`);
    }

    const previousLines = (context.previousLines ?? [])
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-MAX_CONTEXT_LINES);
    if (previousLines.length > 0) {
      blocks.push(
        `Previous lines (context only, do not translate them):\n${previousLines.join('\n')}`,
      );
    }

    const glossary = (context.glossary ?? [])
      .map((entry) => ({
        source: entry.source.trim(),
        target: entry.target.trim(),
      }))
      .filter((entry) => entry.source && entry.target)
      .slice(0, MAX_GLOSSARY_TERMS);
    if (glossary.length > 0) {
      blocks.push(
        [
          'Glossary (use these exact translations whenever the source term appears):',
          ...glossary.map((entry) => `- ${entry.source} => ${entry.target}`),
        ].join('\n'),
      );
    }

    return blocks.join('\n\n');
  }

  private async translateBatch(
    batch: TranslatableSegment[],
    targetLanguage: string,
    sourceLanguage: string | undefined,
    model: string,
    context?: TranslateContext,
  ): Promise<string[]> {
    const sourceHint = sourceLanguage ? ` from ${sourceLanguage}` : '';
    const rules = this.buildTranslationRules(targetLanguage, sourceLanguage);
    const contextBlock = this.buildContextBlock(context);

    // Single-line fast path: skip JSON array framing for lower latency and
    // fewer tokens on realtime chunks with 1 subtitle line.
    if (batch.length === 1) {
      const text = batch[0]!.sourceText.trim();
      if (!text) return [''];

      const content = await this.ai.complete(
        [
          {
            role: 'system',
            content: [rules, 'Output ONLY the translated text.', contextBlock]
              .filter(Boolean)
              .join('\n\n'),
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
      contextBlock,
      '',
      numbered,
    ]
      .filter((line) => line !== '')
      .join('\n');

    const content = await this.ai.complete(
      [
        {
          role: 'system',
          content: [
            rules,
            'Always answer with a valid JSON array of strings matching the input line count.',
          ].join('\n\n'),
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
