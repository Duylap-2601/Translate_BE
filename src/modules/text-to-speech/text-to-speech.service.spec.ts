import { describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import { TextToSpeechService } from './text-to-speech.service.js';
import type { AiProvider } from '../../providers/ai/ai-provider.interface.js';

function makeConfig(): ConfigService {
  return {
    get: (key: string) =>
      key === 'ai.ttsModel'
        ? 'tts-1'
        : key === 'ai.ttsVoice'
          ? 'alloy'
          : undefined,
  } as unknown as ConfigService;
}

describe('TextToSpeechService', () => {
  it('synthesizes short text in a single call', async () => {
    const ai = {
      synthesizeSpeech: vi.fn().mockResolvedValue(Buffer.from([1, 2, 3])),
    } as unknown as AiProvider;
    const service = new TextToSpeechService(ai, makeConfig());

    const result = await service.synthesize('Hello world');

    expect(ai.synthesizeSpeech).toHaveBeenCalledTimes(1);
    expect(result.audio).toEqual(Buffer.from([1, 2, 3]));
    expect(result.chars).toBe('Hello world'.length);
  });

  it('splits long text into multiple chunks', async () => {
    const ai = {
      synthesizeSpeech: vi.fn().mockResolvedValue(Buffer.from([0])),
    } as unknown as AiProvider;
    const service = new TextToSpeechService(ai, makeConfig());

    const sentence = 'This is a sentence. '.repeat(400);
    await service.synthesize(sentence);

    expect(
      (ai.synthesizeSpeech as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBeGreaterThan(1);
  });

  it('returns empty buffer for blank input', async () => {
    const ai = { synthesizeSpeech: vi.fn() } as unknown as AiProvider;
    const service = new TextToSpeechService(ai, makeConfig());

    const result = await service.synthesize('   ');

    expect(result.audio.length).toBe(0);
    expect(ai.synthesizeSpeech).not.toHaveBeenCalled();
  });

  it('throws when no TTS model is configured', async () => {
    const ai = { synthesizeSpeech: vi.fn() } as unknown as AiProvider;
    const service = new TextToSpeechService(ai, {
      get: () => undefined,
    } as unknown as ConfigService);

    await expect(service.synthesize('Hi')).rejects.toThrow(/TTS model/i);
  });

  it('caps every chunk at <= 200 chars for Orpheus models even without punctuation', async () => {
    const synthesizeSpeech = vi.fn().mockResolvedValue(Buffer.from([1]));
    const ai = { synthesizeSpeech } as unknown as AiProvider;
    const orpheusConfig = {
      get: (key: string) =>
        key === 'ai.ttsModel'
          ? 'canopylabs/orpheus-v1-english'
          : key === 'ai.ttsVoice'
            ? 'troy'
            : undefined,
    } as unknown as ConfigService;

    const service = new TextToSpeechService(ai, orpheusConfig);
    const longUnpunctuated = Array.from({ length: 65 }, (_, i) => `word${i}`).join(' ');
    await service.synthesize(longUnpunctuated);

    expect(synthesizeSpeech.mock.calls.length).toBeGreaterThan(1);
    for (const call of synthesizeSpeech.mock.calls) {
      const part = call[0] as string;
      expect(part.length).toBeLessThanOrEqual(200);
      expect(part.length).toBeGreaterThan(0);
    }
  });
});
