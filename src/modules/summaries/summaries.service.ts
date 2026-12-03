import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { AI_PROVIDER, type AiProvider } from '../../providers/ai/ai-provider.interface.js';

export interface SummarySegment {
  speakerId?: string | null;
  sourceText: string;
  translatedText?: string | null;
}

export interface SummaryResult {
  overview: string;
  keyPoints: string[];
  actionItems: Array<{ description: string; owner?: string }>;
  model: string;
}

@Injectable()
export class SummariesService {
  private readonly logger = new Logger(SummariesService.name);

  constructor(
    @Inject(AI_PROVIDER) private readonly ai: AiProvider,
    private readonly config: ConfigService,
  ) {}

  async generate(
    segments: SummarySegment[],
    context: { title: string; targetLanguage: string; kind?: 'meeting' | 'video' },
  ): Promise<SummaryResult> {
    const model = this.config.get<string>('ai.translationModel');
    if (!model) {
      throw new Error(
        'No text model configured for summaries. Set AI_TRANSLATION_MODEL.',
      );
    }

    const transcript = segments
      .map((segment) => {
        const text = segment.translatedText ?? segment.sourceText;
        return segment.speakerId ? `${segment.speakerId}: ${text}` : text;
      })
      .join('\n')
      .slice(0, 12_000);

    const isVideo = context.kind === 'video';
    const system = isVideo
      ? 'You are a video content analyst. Summarize video transcripts into a clear overview of what the video is about and concise key points. Always answer with valid JSON.'
      : 'You are a meeting assistant. You summarize transcripts into an overview, key points, and action items. Always answer with valid JSON.';

    const prompt = isVideo
      ? [
          `Video: ${context.title}`,
          `Output language: ${context.targetLanguage}`,
          '',
          'Return a JSON object with this exact shape:',
          '{ "overview": string, "keyPoints": string[], "actionItems": [] }',
          'Write "overview" as a concise 2-4 sentence summary explaining what the video talks about, and "keyPoints" as 3-6 main takeaways.',
          '',
          'Transcript:',
          transcript,
        ].join('\n')
      : [
          `Meeting: ${context.title}`,
          `Output language: ${context.targetLanguage}`,
          '',
          'Return a JSON object with this exact shape:',
          '{ "overview": string, "keyPoints": string[], "actionItems": [{ "description": string, "owner"?: string }] }',
          'If there are no action items, use an empty array.',
          '',
          'Transcript:',
          transcript,
        ].join('\n');

    const content = await this.ai.complete(
      [
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ],
      model,
      { temperature: 0.3, responseFormat: 'json_object' },
    );

    const parsed = this.parse(content);

    return { ...parsed, model };
  }

  private parse(content: string): Omit<SummaryResult, 'model'> {
    const match = content.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        const value = JSON.parse(match[0]) as {
          overview?: unknown;
          keyPoints?: unknown;
          actionItems?: unknown;
        };
        return {
          overview:
            typeof value.overview === 'string' ? value.overview : content,
          keyPoints: Array.isArray(value.keyPoints)
            ? value.keyPoints.filter((item): item is string => typeof item === 'string')
            : [],
          actionItems: Array.isArray(value.actionItems)
            ? (value.actionItems as Array<{ description: string; owner?: string }>)
                .filter((item) => item && typeof item.description === 'string')
            : [],
        };
      } catch {
        this.logger.warn('Summary response was not valid JSON; using raw text');
      }
    }

    return { overview: content, keyPoints: [], actionItems: [] };
  }
}
