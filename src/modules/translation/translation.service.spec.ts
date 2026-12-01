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
});
