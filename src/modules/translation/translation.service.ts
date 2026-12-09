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

/** Options for the stateless `translateLines` (extension synced captions). */
export interface TranslateLinesOptions {
  /** `'music'` switches the prompt to lyric-aware translation. */
  mode?: 'speech' | 'music';
  /** Video/lyric title, forwarded to the model as `topicContext`. */
  title?: string;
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
   * Translate a bounded array of caption lines, guaranteeing a 1:1 index
   * alignment with the input (BR-002): `translations.length === lines.length`.
   * Blank/whitespace-only lines pass through as `""` without a provider call.
   * Non-blank lines are batched (25 per call, 2 concurrent) like
   * `translateSegments`; a batch that comes back with the wrong item count is
   * retried once with a numbered-line prompt. If the retry still mismatches, the
   * batch is realigned: missing indices keep their source text and any extras
   * are dropped, so the 1:1 contract always holds.
   */
  async translateLines(
    lines: string[],
    targetLanguage: string,
    sourceLanguage?: string,
    options?: TranslateLinesOptions,
  ): Promise<string[]> {
    const translations: string[] = lines.map(() => '');
    if (lines.length === 0) {
      return translations;
    }

    const indexed = lines
      .map((text, index) => ({ index, text: text.trim() }))
      .filter((entry) => entry.text.length > 0);
    if (indexed.length === 0) {
      return translations;
    }

    const model = this.requireModel();
    const contextBlock = this.buildContextBlock(
      options?.title ? { topicContext: options.title } : undefined,
    );

    const batches: Array<Array<{ index: number; text: string }>> = [];
    for (let i = 0; i < indexed.length; i += BATCH_SIZE) {
      batches.push(indexed.slice(i, i + BATCH_SIZE));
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
          translatedBatches[currentIndex] = await this.translateLineBatch(
            batches[currentIndex]!,
            targetLanguage,
            sourceLanguage,
            model,
            options,
            contextBlock,
          );
        }
      }),
    );

    batches.forEach((batch, batchIndex) => {
      const batchTranslations = translatedBatches[batchIndex] ?? [];
      batch.forEach((entry, itemIndex) => {
        translations[entry.index] = (batchTranslations[itemIndex] ?? '').trim();
      });
    });

    return translations;
  }

  private async translateLineBatch(
    batch: Array<{ index: number; text: string }>,
    targetLanguage: string,
    sourceLanguage: string | undefined,
    model: string,
    options: TranslateLinesOptions | undefined,
    contextBlock: string,
  ): Promise<string[]> {
    const first = await this.requestLineTranslations(
      batch.map((entry) => entry.text),
      targetLanguage,
      sourceLanguage,
      model,
      options,
      contextBlock,
      false,
    );
    if (first.length === batch.length) {
      return first;
    }

    this.logger.warn(
      `Line translation count mismatch: expected ${batch.length}, got ${first.length}; retrying with numbered output`,
    );
    const retry = await this.requestLineTranslations(
      batch.map((entry) => entry.text),
      targetLanguage,
      sourceLanguage,
      model,
      options,
      contextBlock,
      true,
    );
    if (retry.length === batch.length) {
      return retry;
    }

    // The model refused to align even after the numbered retry: keep the 1:1
    // contract by padding missing indices with their source text and dropping
    // any extras, preserving the original index order. The warning carries only
    // counts, never provider or user content.
    this.logger.warn(
      `Line translation count mismatch after retry: expected ${batch.length}, got ${retry.length}; using source text for missing lines`,
    );
    return batch.map((entry, itemIndex) => retry[itemIndex] ?? entry.text);
  }

  private async requestLineTranslations(
    texts: string[],
    targetLanguage: string,
    sourceLanguage: string | undefined,
    model: string,
    options: TranslateLinesOptions | undefined,
    contextBlock: string,
    numberedOutput: boolean,
  ): Promise<string[]> {
    const sourceHint = sourceLanguage ? ` from ${sourceLanguage}` : '';
    const rules = this.buildTranslationRules(targetLanguage, sourceLanguage);
    const musicRules =
      options?.mode === 'music'
        ? [
            'The source lines are song lyrics. Translate them into natural, singable target-language lyrics:',
            'preserve the imagery, emotion and rhythm; never translate word-for-word or literally.',
            'Keep every lyric line self-contained; do not merge, split or reorder lines.',
          ].join(' ')
        : '';
    const outputRule = numberedOutput
      ? `Reply with exactly ${texts.length} lines, each prefixed by its 1-based number (e.g. "1. ..."). Do not use JSON.`
      : `Always answer with a valid JSON array of strings matching the input line count (${texts.length} items).`;

    const systemPrompt = [
      rules,
      musicRules,
      outputRule,
      contextBlock,
    ]
      .filter(Boolean)
      .join('\n\n');

    const numbered = texts
      .map((text, index) => `${index + 1}. ${text}`)
      .join('\n');
    const userPrompt = [
      `Translate each numbered subtitle line${sourceHint} into ${targetLanguage}.`,
      `Preserve the exact ${texts.length} items in order.`,
      '',
      numbered,
    ].join('\n');

    const content = await this.ai.complete(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      model,
      { temperature: 0.1, reasoningEffort: 'low' },
    );

    const parsed = this.parseArray(content);
    if (parsed) {
      return parsed;
    }
    const numberedParsed = this.parseNumbered(content);
    if (numberedParsed) {
      return numberedParsed;
    }
    // A single line has no array framing: treat the whole reply as the line.
    return texts.length === 1 ? [content.trim()] : [];
  }

  /** Parse `1. text` / `1) text` lines in strict ascending order. */
  private parseNumbered(content: string): string[] | null {
    const results: string[] = [];
    for (const rawLine of content.split(/\r?\n/)) {
      const match = rawLine.match(/^\s*(\d+)[.)]\s*(.*)$/);
      if (!match) {
        continue;
      }
      const position = Number(match[1]);
      if (position !== results.length + 1) {
        return null;
      }
      results.push((match[2] ?? '').trim());
    }
    return results.length > 0 ? results : null;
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
    options?: { fast?: boolean },
  ): Promise<string> {
    const trimmed = sourceText.trim();
    if (!trimmed) {
      return '';
    }

    // BR-012: speculative (fast) passes may use a separate low-TTFT model and a
    // compact one-line prompt; the final pass keeps the full rules + context.
    const fast = options?.fast === true;
    const model = fast ? this.requireLiveModel() : this.requireModel();
    const systemPrompt = fast
      ? `Translate the user text into ${targetLanguage}. Reply with the translation only.`
      : [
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
    const requestOptions = {
      temperature: 0.1,
      maxTokens: fast ? 120 : 180,
      reasoningEffort: 'low' as const,
      ...(fast ? { fast: true } : {}),
    };

    if (!this.ai.completeStream) {
      const result = await this.ai.complete(messages, model, requestOptions);
      const clean = result.trim();
      if (clean) onPartial(clean);
      return clean;
    }

    let lastEmitAt = 0;
    let lastText = '';
    const deltaThrottleMs = fast ? 40 : 60;
    const final = await this.ai.completeStream(messages, model, requestOptions, (acc) => {
      const now = Date.now();
      if (now - lastEmitAt >= deltaThrottleMs && acc.trim() !== lastText) {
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

  /** BR-012: the live model defaults to the batch translation model. */
  private requireLiveModel(): string {
    return (
      this.config.get<string>('ai.liveTranslationModel') || this.requireModel()
    );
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
