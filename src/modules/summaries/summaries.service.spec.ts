import { describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import { SummariesService } from './summaries.service.js';
import type { AiProvider } from '../../providers/ai/ai-provider.interface.js';

function makeConfig(): ConfigService {
  return {
    get: (key: string) => (key === 'ai.translationModel' ? 'gpt-4o-mini' : undefined),
  } as unknown as ConfigService;
}

describe('SummariesService', () => {
  it('parses a well-formed JSON summary', async () => {
    const ai = {
      complete: vi.fn().mockResolvedValue(
        JSON.stringify({
          overview: 'Team aligned on the roadmap.',
          keyPoints: ['Ship v1', 'Hire designer'],
          actionItems: [{ description: 'Draft PRD', owner: 'An' }],
        }),
      ),
    } as unknown as AiProvider;
    const service = new SummariesService(ai, makeConfig());

    const result = await service.generate(
      [{ sourceText: 'We agreed to ship v1.' }],
      { title: 'Roadmap', targetLanguage: 'en' },
    );

    expect(result.overview).toContain('roadmap');
    expect(result.keyPoints).toHaveLength(2);
    expect(result.actionItems[0]).toEqual({ description: 'Draft PRD', owner: 'An' });
    expect(result.model).toBe('gpt-4o-mini');
  });

  it('falls back to raw text and empty arrays on invalid JSON', async () => {
    const ai = {
      complete: vi.fn().mockResolvedValue('Just a plain overview.'),
    } as unknown as AiProvider;
    const service = new SummariesService(ai, makeConfig());

    const result = await service.generate([{ sourceText: 'x' }], {
      title: 'T',
      targetLanguage: 'en',
    });

    expect(result.overview).toBe('Just a plain overview.');
    expect(result.keyPoints).toEqual([]);
    expect(result.actionItems).toEqual([]);
  });

  it('prefers translated text when present', async () => {
    const ai = { complete: vi.fn().mockResolvedValue('{}') } as unknown as AiProvider;
    const service = new SummariesService(ai, makeConfig());

    await service.generate(
      [{ sourceText: 'Hello', translatedText: 'Xin chào' }],
      { title: 'T', targetLanguage: 'vi' },
    );

    const prompt = (ai.complete as ReturnType<typeof vi.fn>).mock.calls[0][0][1].content as string;
    expect(prompt).toContain('Xin chào');
    expect(prompt).not.toContain('Hello');
  });

  it('throws when no text model is configured', async () => {
    const ai = { complete: vi.fn() } as unknown as AiProvider;
    const service = new SummariesService(ai, {
      get: () => undefined,
    } as unknown as ConfigService);

    await expect(
      service.generate([{ sourceText: 'x' }], { title: 'T', targetLanguage: 'en' }),
    ).rejects.toThrow(/model/i);
  });

  it('uses the video analyst prompt when kind is video', async () => {
    const ai = {
      complete: vi.fn().mockResolvedValue(
        JSON.stringify({
          overview: 'Video này nói về thiền định.',
          keyPoints: ['Chú ý hơi thở'],
          actionItems: [],
        }),
      ),
    } as unknown as AiProvider;
    const service = new SummariesService(ai, makeConfig());

    const result = await service.generate(
      [{ sourceText: 'Focus on breath', translatedText: 'Chú ý hơi thở' }],
      { title: 'Meditation', targetLanguage: 'vi', kind: 'video' },
    );

    const systemMsg = (ai.complete as ReturnType<typeof vi.fn>).mock.calls[0][0][0]
      .content as string;
    expect(systemMsg).toContain('video content analyst');
    expect(result.overview).toContain('thiền định');
  });
});
