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

describe('TranslationService.translateLines (TC-002)', () => {
  it('preserves exact length and index, passing blank lines through untouched', async () => {
    const complete = vi.fn().mockResolvedValue('["Xin chào","Thế giới"]');
    const ai = { complete } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    const result = await service.translateLines(
      ['Hello', '', '   ', 'World'],
      'vi',
      'en',
    );

    expect(result).toEqual(['Xin chào', '', '', 'Thế giới']);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('batches more than 25 non-blank lines into multiple provider calls', async () => {
    const complete = vi.fn(async (messages: Array<{ content: string }>) => {
      const user = messages[1]!.content;
      const count = (user.match(/^\d+\. /gm) ?? []).length;
      return JSON.stringify(Array(count).fill('x'));
    });
    const ai = { complete } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    const lines = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    const result = await service.translateLines(lines, 'vi');

    expect(complete).toHaveBeenCalledTimes(2);
    expect(result).toHaveLength(30);
    expect(result.every((line) => line === 'x')).toBe(true);
  });

  it('recovers when the first batch reply has the wrong item count', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce('["only-one"]')
      .mockResolvedValueOnce('["a","b"]');
    const ai = { complete } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    const result = await service.translateLines(['one', 'two'], 'vi');

    expect(complete).toHaveBeenCalledTimes(2);
    expect(result).toEqual(['a', 'b']);
  });

  it('parses a numbered-line retry reply', async () => {
    const complete = vi
      .fn()
      .mockResolvedValueOnce('["only-one"]')
      .mockResolvedValueOnce('1. a\n2. b');
    const ai = { complete } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    const result = await service.translateLines(['one', 'two'], 'vi');

    expect(result).toEqual(['a', 'b']);
  });

  it('pads missing indices with source text and drops extras when the count still mismatches', async () => {
    const shortAi = {
      complete: vi.fn().mockResolvedValue('["only-one"]'),
    } as unknown as AiProvider;
    const shortService = new TranslationService(shortAi, makeConfig());

    const padded = await shortService.translateLines(
      ['one', 'two', 'three'],
      'vi',
    );

    expect(padded).toEqual(['only-one', 'two', 'three']);

    const longAi = {
      complete: vi.fn().mockResolvedValue('["a","b","c"]'),
    } as unknown as AiProvider;
    const longService = new TranslationService(longAi, makeConfig());

    const dropped = await longService.translateLines(['one'], 'vi');

    expect(dropped).toEqual(['a']);
  });

  it('applies a lyric-aware prompt in music mode and forwards the title as topic context', async () => {
    const complete = vi.fn().mockResolvedValue('["x"]');
    const ai = { complete } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    await service.translateLines(['Anh ơi'], 'vi', 'vi', {
      mode: 'music',
      title: 'Biển, Đảo Và Em',
    });

    const messages = complete.mock.calls[0]?.[0] as Array<{ content: string }>;
    const system = messages[0]!.content;
    expect(system).toContain('song lyrics');
    expect(system).toContain('word-for-word');
    expect(system).toContain('Biển, Đảo Và Em');
  });

  it('does not add the lyrics instruction in speech mode', async () => {
    const complete = vi.fn().mockResolvedValue('["x"]');
    const ai = { complete } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    await service.translateLines(['Hello'], 'vi', 'en', { mode: 'speech' });

    const messages = complete.mock.calls[0]?.[0] as Array<{ content: string }>;
    const system = messages[0]!.content;
    expect(system).not.toContain('song lyrics');
  });

  it('returns an empty array for no lines without calling the provider', async () => {
    const complete = vi.fn();
    const ai = { complete } as unknown as AiProvider;
    const service = new TranslationService(ai, makeConfig());

    const result = await service.translateLines([], 'vi');

    expect(result).toEqual([]);
    expect(complete).not.toHaveBeenCalled();
  });
});

describe('TranslationService live fast path (BR-012, TC-011)', () => {
  function liveConfig(): ConfigService {
    return {
      get: (key: string) =>
        key === 'ai.translationModel'
          ? 'batch-model'
          : key === 'ai.liveTranslationModel'
            ? 'live-model'
            : undefined,
    } as unknown as ConfigService;
  }

  it('uses the live model, a one-line prompt and 120 tokens for fast passes', async () => {
    const complete = vi.fn().mockResolvedValue('Xin chào');
    const service = new TranslationService(
      { complete } as unknown as AiProvider,
      liveConfig(),
    );

    const result = await service.translateLineStream(
      'Hello',
      'vi',
      'en',
      () => {},
      undefined,
      { fast: true },
    );

    expect(result).toBe('Xin chào');
    const call = complete.mock.calls[0] as [
      Array<{ content: string }>,
      string,
      { maxTokens: number; fast?: boolean },
    ];
    expect(call[1]).toBe('live-model');
    expect(call[2].maxTokens).toBe(120);
    expect(call[2].fast).toBe(true);
    expect(call[0][0]?.content).toBe(
      'Translate the user text into vi. Reply with the translation only.',
    );
  });

  it('does not mark a normal (non-fast) line stream as fast', async () => {
    const complete = vi.fn().mockResolvedValue('Xin chào');
    const service = new TranslationService(
      { complete } as unknown as AiProvider,
      makeConfig(),
    );

    await service.translateLineStream('Hello', 'vi', 'en', () => {});

    const call = complete.mock.calls[0] as [unknown, string, Record<string, unknown>];
    expect(call[2]).not.toHaveProperty('fast');
  });

  it('falls back to the batch model when no live model is configured', async () => {
    const complete = vi.fn().mockResolvedValue('Xin chào');
    const service = new TranslationService(
      { complete } as unknown as AiProvider,
      makeConfig(),
    );

    await service.translateLineStream('Hello', 'vi', 'en', () => {}, undefined, {
      fast: true,
    });

    const call = complete.mock.calls[0] as [unknown, string];
    expect(call[1]).toBe('test-model');
  });
});
