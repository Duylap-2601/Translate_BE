import { describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import { TranslationService } from './translation.service.js';
import type { AiProvider } from '../../providers/ai/ai-provider.interface.js';

function makeConfig(): ConfigService {
  return {
    get: (key: string) => (key === 'ai.translationModel' ? 'test-model' : undefined),
  } as unknown as ConfigService;
}

describe('TranslationService', () => {
  it('returns translated text aligned by index', async () => {
    const ai = {
      complete: vi.fn().mockResolvedValue('["Xin chào","Tạm biệt"]'),
    } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    const result = await service.translateSegments(
      [{ sourceText: 'Hello' }, { sourceText: 'Goodbye' }],
      'vi',
      'en',
    );

    expect(result).toEqual([
      { sourceText: 'Hello', translatedText: 'Xin chào' },
      { sourceText: 'Goodbye', translatedText: 'Tạm biệt' },
    ]);
  });

  it('returns empty array for no segments without calling the provider', async () => {
    const ai = { complete: vi.fn() } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    const result = await service.translateSegments([], 'vi');

    expect(result).toEqual([]);
    expect(ai.complete).not.toHaveBeenCalled();
  });

  it('falls back to raw content when JSON is invalid', async () => {
    const ai = {
      complete: vi.fn().mockResolvedValue('Xin chào'),
    } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    const result = await service.translateSegments(
      [{ sourceText: 'Hello' }],
      'vi',
    );

    expect(result[0].translatedText).toBe('Xin chào');
  });

  it('batches requests in groups of 25', async () => {
    const ai = {
      complete: vi
        .fn()
        .mockResolvedValue(JSON.stringify(Array(25).fill('x'))),
    } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    const segments = Array.from({ length: 30 }, (_, i) => ({
      sourceText: `line ${i}`,
    }));

    await service.translateSegments(segments, 'vi');

    expect(ai.complete).toHaveBeenCalledTimes(2);
  });

  it('throws when no translation model is configured', async () => {
    const ai = { complete: vi.fn() } as unknown as AiProvider;
    const service = new TranslationService(ai, {
      get: () => undefined,
    } as unknown as ConfigService);

    await expect(
      service.translateSegments([{ sourceText: 'Hi' }], 'vi'),
    ).rejects.toThrow(/translation model/i);
  });

  it('uses the direct single-line fast path when translating 1 segment', async () => {
    const complete = vi.fn().mockResolvedValue('Xin chào các bạn');
    const ai = { complete } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    const result = await service.translateSegments(
      [{ sourceText: 'Hello everyone' }],
      'vi',
      'en',
    );

    expect(result).toEqual([
      { sourceText: 'Hello everyone', translatedText: 'Xin chào các bạn' },
    ]);
    expect(complete).toHaveBeenCalledWith(
      expect.any(Array),
      'test-model',
      expect.objectContaining({ temperature: 0.1, reasoningEffort: 'low' }),
    );
  });

  it('streams incremental translation updates via translateLineStream', async () => {
    const completeStream = vi.fn(
      async (
        _msgs: unknown,
        _model: string,
        _opts: unknown,
        onDelta: (text: string) => void,
      ) => {
        onDelta('Xin');
        await new Promise((r) => setTimeout(r, 70));
        onDelta('Xin chào');
        return 'Xin chào';
      },
    );
    const ai = { complete: vi.fn(), completeStream } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    const partials: string[] = [];
    const result = await service.translateLineStream(
      'Hello',
      'vi',
      'en',
      (text) => partials.push(text),
    );

    expect(result).toBe('Xin chào');
    expect(partials).toEqual(['Xin', 'Xin chào']);
  });

  it('injects topic, previous lines and glossary into the prompt (TC-008)', async () => {
    const complete = vi.fn().mockResolvedValue('["Xin chào"]');
    const ai = { complete } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    await service.translateSegments(
      [{ sourceText: 'Hello there' }, { sourceText: 'working memory' }],
      'vi',
      'en',
      {
        topicContext: 'cognitive science lecture',
        previousLines: ['We discussed attention.'],
        glossary: [{ source: 'working memory', target: 'trí nhớ làm việc' }],
      },
    );

    const messages = complete.mock.calls[0]?.[0] as Array<{
      role: string;
      content: string;
    }>;
    const system = messages[0]!.content;
    const user = messages[1]!.content;

    expect(system).toContain('never word by word');
    expect(user).toContain('cognitive science lecture');
    expect(user).toContain('Previous lines');
    expect(user).toContain('We discussed attention.');
    expect(user).toContain('working memory => trí nhớ làm việc');
  });

  it('omits the context block when no context is given (TC-008)', async () => {
    const complete = vi.fn().mockResolvedValue('["Xin chào"]');
    const ai = { complete } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    await service.translateSegments(
      [{ sourceText: 'Hello' }, { sourceText: 'Goodbye' }],
      'vi',
      'en',
    );

    const messages = complete.mock.calls[0]?.[0] as Array<{
      role: string;
      content: string;
    }>;
    expect(messages[1]!.content).not.toContain('Glossary');
    expect(messages[1]!.content).not.toContain('Previous lines');
  });
});
