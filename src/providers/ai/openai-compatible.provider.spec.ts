import { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { OpenAiCompatibleProvider } from './openai-compatible.provider.js';

function makeConfig(): ConfigService {
  const values: Record<string, string> = {
    'ai.provider': 'groq',
    'ai.apiKey': 'gsk_test_key',
    'ai.baseUrl': 'https://api.groq.com/openai/v1',
  };
  return {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
}

function makeTextConfig(): ConfigService {
  const values: Record<string, string> = {
    'ai.provider': 'groq',
    'ai.apiKey': 'gsk_test_key',
    'ai.baseUrl': 'https://api.groq.com/openai/v1',
    'ai.textApiKey': 'text_test_key',
    'ai.textBaseUrl': 'https://text.example.com/openai/v1',
  };
  return {
    get: (key: string) => values[key],
  } as unknown as ConfigService;
}

function makeTinyPcmWav(durationSamples = 1600): Buffer {
  const sampleRate = 16_000;
  const dataBytes = durationSamples * 2;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataBytes, 40);
  return Buffer.concat([header, Buffer.alloc(dataBytes)]);
}

describe('OpenAiCompatibleProvider.reasoningEffort', () => {
  it('omits reasoning_effort for non-reasoning models like llama-3.1-8b-instant', async () => {
    const provider = new OpenAiCompatibleProvider(makeConfig());
    const create = vi.fn().mockResolvedValue({
      choices: [{ message: { content: 'Xin chào' } }],
    });
    (provider as unknown as { textClient: { chat: { completions: { create: typeof create } } } })
      .textClient = { chat: { completions: { create } } };

    await provider.complete(
      [{ role: 'user', content: 'Hello' }],
      'llama-3.1-8b-instant',
      { temperature: 0.1, reasoningEffort: 'low' },
    );

    const payload = create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload).not.toHaveProperty('reasoning_effort');
  });

  it('forwards reasoning_effort for reasoning models like openai/gpt-oss-20b', async () => {
    const provider = new OpenAiCompatibleProvider(makeConfig());
    const create = vi.fn().mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'Xin chào' } }] };
      },
    });
    (provider as unknown as { textClient: { chat: { completions: { create: typeof create } } } })
      .textClient = { chat: { completions: { create } } };

    await provider.completeStream(
      [{ role: 'user', content: 'Hello' }],
      'openai/gpt-oss-20b',
      { temperature: 0.1, reasoningEffort: 'low' },
      () => {},
    );

    const payload = create.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(payload.reasoning_effort).toBe('low');
  });
});

describe('OpenAiCompatibleProvider.synthesizeSpeech', () => {
  it('requests wav for Groq Orpheus models and transcodes RIFF WAV to MP3', async () => {
    const provider = new OpenAiCompatibleProvider(makeConfig());
    const wavBytes = makeTinyPcmWav();
    const speechCreate = vi.fn().mockResolvedValue({
      arrayBuffer: async () =>
        wavBytes.buffer.slice(wavBytes.byteOffset, wavBytes.byteOffset + wavBytes.byteLength),
    });
    (
      provider as unknown as {
        client: { audio: { speech: { create: typeof speechCreate } } };
      }
    ).client = { audio: { speech: { create: speechCreate } } };

    const result = await provider.synthesizeSpeech('Hello team', {
      model: 'canopylabs/orpheus-v1-english',
      voice: 'troy',
    });

    expect(speechCreate).toHaveBeenCalledWith({
      model: 'canopylabs/orpheus-v1-english',
      voice: 'troy',
      input: 'Hello team',
      response_format: 'wav',
    });
    expect(result.length).toBeGreaterThan(0);
    expect(result.subarray(0, 4).toString('ascii')).not.toBe('RIFF');
  });

  it('requests mp3 directly for standard models like tts-1', async () => {
    const provider = new OpenAiCompatibleProvider(makeConfig());
    const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03]);
    const speechCreate = vi.fn().mockResolvedValue({
      arrayBuffer: async () =>
        fakeMp3.buffer.slice(fakeMp3.byteOffset, fakeMp3.byteOffset + fakeMp3.byteLength),
    });
    (
      provider as unknown as {
        client: { audio: { speech: { create: typeof speechCreate } } };
      }
    ).client = { audio: { speech: { create: speechCreate } } };

    const result = await provider.synthesizeSpeech('Hello team', {
      model: 'tts-1',
      voice: 'alloy',
    });

    expect(speechCreate).toHaveBeenCalledWith({
      model: 'tts-1',
      voice: 'alloy',
      input: 'Hello team',
      response_format: 'mp3',
    });
    expect(result).toEqual(fakeMp3);
  });
});

describe('live endpoint routing (TC-012)', () => {
  const baseValues: Record<string, string> = {
    'ai.provider': 'groq',
    'ai.apiKey': 'gsk_test_key',
    'ai.baseUrl': 'https://api.groq.com/openai/v1',
  };

  function configWith(values: Record<string, string>): ConfigService {
    return {
      get: (key: string) => values[key],
    } as unknown as ConfigService;
  }

  type ChatStub = {
    chat: { completions: { create: (payload: unknown) => unknown } };
  };

  it('routes fast completions through the configured live client only', async () => {
    const provider = new OpenAiCompatibleProvider(
      configWith({
        ...baseValues,
        'ai.liveTextApiKey': 'live_key',
        'ai.liveTextBaseUrl': 'https://live.example/v1',
      }),
    );
    const liveCreate = vi.fn().mockResolvedValue({
      choices: [{ message: { content: 'live' } }],
    });
    const textCreate = vi.fn().mockResolvedValue({
      choices: [{ message: { content: 'text' } }],
    });
    (provider as unknown as { liveClient: ChatStub }).liveClient = {
      chat: { completions: { create: liveCreate } },
    };
    (provider as unknown as { textClient: ChatStub }).textClient = {
      chat: { completions: { create: textCreate } },
    };

    const result = await provider.complete(
      [{ role: 'user', content: 'Hello' }],
      'gemini-2.5-flash-lite',
      { fast: true },
    );

    expect(result).toBe('live');
    expect(liveCreate).toHaveBeenCalledTimes(1);
    expect(textCreate).not.toHaveBeenCalled();
  });

  it('routes normal completions through the text client only', async () => {
    const provider = new OpenAiCompatibleProvider(
      configWith({
        ...baseValues,
        'ai.liveTextApiKey': 'live_key',
        'ai.liveTextBaseUrl': 'https://live.example/v1',
      }),
    );
    const liveCreate = vi.fn().mockResolvedValue({
      choices: [{ message: { content: 'live' } }],
    });
    const textCreate = vi.fn().mockResolvedValue({
      choices: [{ message: { content: 'text' } }],
    });
    (provider as unknown as { liveClient: ChatStub }).liveClient = {
      chat: { completions: { create: liveCreate } },
    };
    (provider as unknown as { textClient: ChatStub }).textClient = {
      chat: { completions: { create: textCreate } },
    };

    const result = await provider.complete(
      [{ role: 'user', content: 'Hello' }],
      'llama-3.1-8b-instant',
      {},
    );

    expect(result).toBe('text');
    expect(textCreate).toHaveBeenCalledTimes(1);
    expect(liveCreate).not.toHaveBeenCalled();
  });

  it('falls back to the text client when no live endpoint is configured', () => {
    const provider = new OpenAiCompatibleProvider(configWith(baseValues));

    expect((provider as unknown as { liveClient: unknown }).liveClient).toBe(
      (provider as unknown as { textClient: unknown }).textClient,
    );
  });
});

describe('provider quota fallback (TC-013)', () => {
  type ChatStub = {
    chat: { completions: { create: (payload: unknown) => unknown } };
  };

  const quotaError = (): Error =>
    Object.assign(new Error('429 quota exceeded'), { status: 429 });

  function providerWithClients(
    textCreate: (payload: unknown) => unknown,
    mainCreate: (payload: unknown) => unknown,
  ): OpenAiCompatibleProvider {
    const provider = new OpenAiCompatibleProvider(makeTextConfig());
    (provider as unknown as { textClient: ChatStub }).textClient = {
      chat: { completions: { create: textCreate } },
    };
    (provider as unknown as { client: ChatStub }).client = {
      chat: { completions: { create: mainCreate } },
    };
    return provider;
  }

  it('retries a non-fast completion once on the main client after a quota error', async () => {
    const textCreate = vi.fn().mockRejectedValue(quotaError());
    const mainCreate = vi.fn().mockResolvedValue({
      choices: [{ message: { content: 'Xin chao' } }],
    });
    const provider = providerWithClients(textCreate, mainCreate);

    await expect(
      provider.complete([{ role: 'user', content: 'Hello' }], 'llama-3.1-8b-instant'),
    ).resolves.toBe('Xin chao');
    expect(mainCreate).toHaveBeenCalledTimes(1);
  });

  it('never retries a fast completion after a quota error', async () => {
    const rejectingCreate = vi.fn().mockRejectedValue(quotaError());
    const mainCreate = vi.fn();
    const provider = new OpenAiCompatibleProvider(makeTextConfig());
    const stub: ChatStub = {
      chat: { completions: { create: rejectingCreate } },
    };
    (provider as unknown as { textClient: ChatStub }).textClient = stub;
    (provider as unknown as { liveClient: ChatStub }).liveClient = stub;
    (provider as unknown as { client: ChatStub }).client = {
      chat: { completions: { create: mainCreate } },
    };

    await expect(
      provider.complete(
        [{ role: 'user', content: 'Hello' }],
        'llama-3.1-8b-instant',
        { fast: true },
      ),
    ).rejects.toThrow('429 quota exceeded');
    expect(mainCreate).not.toHaveBeenCalled();
  });

  it('never retries when the failure is not a quota error', async () => {
    const textCreate = vi.fn().mockRejectedValue(new Error('boom'));
    const mainCreate = vi.fn();
    const provider = providerWithClients(textCreate, mainCreate);

    await expect(
      provider.complete([{ role: 'user', content: 'Hello' }], 'llama-3.1-8b-instant'),
    ).rejects.toThrow('boom');
    expect(mainCreate).not.toHaveBeenCalled();
  });

  it('retries a stream on the main client when no delta was emitted yet', async () => {
    const mainCreate = vi.fn().mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'Xin' } }] };
        yield { choices: [{ delta: { content: ' chao' } }] };
      },
    });
    const provider = providerWithClients(
      vi.fn().mockRejectedValue(quotaError()),
      mainCreate,
    );
    const deltas: string[] = [];

    await expect(
      provider.completeStream(
        [{ role: 'user', content: 'Hello' }],
        'llama-3.1-8b-instant',
        {},
        (accumulated) => deltas.push(accumulated),
      ),
    ).resolves.toBe('Xin chao');
    expect(mainCreate).toHaveBeenCalledTimes(1);
    expect(deltas.at(-1)).toBe('Xin chao');
  });

  it('never retries a stream that already delivered a delta', async () => {
    const textCreate = vi.fn().mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'Xin' } }] };
        throw quotaError();
      },
    });
    const mainCreate = vi.fn();
    const provider = providerWithClients(textCreate, mainCreate);
    const deltas: string[] = [];

    await expect(
      provider.completeStream(
        [{ role: 'user', content: 'Hello' }],
        'llama-3.1-8b-instant',
        {},
        (accumulated) => deltas.push(accumulated),
      ),
    ).rejects.toThrow('429 quota exceeded');
    expect(deltas).toEqual(['Xin']);
    expect(mainCreate).not.toHaveBeenCalled();
  });

  it('sends the main provider default model on fallback and returns its content', async () => {
    const textCreate = vi.fn().mockRejectedValue(quotaError());
    const mainCreate = vi.fn().mockResolvedValue({
      choices: [{ message: { content: 'Xin chao' } }],
    });
    const provider = providerWithClients(textCreate, mainCreate);

    await expect(
      provider.complete(
        [{ role: 'user', content: 'Hello' }],
        'gemini-2.5-flash-lite',
      ),
    ).resolves.toBe('Xin chao');
    expect(textCreate.mock.calls[0][0]).toMatchObject({
      model: 'gemini-2.5-flash-lite',
    });
    expect(mainCreate.mock.calls[0][0]).toMatchObject({
      model: 'openai/gpt-oss-20b',
    });
  });

  it('rethrows the original quota error when the fallback also fails', async () => {
    const original = quotaError();
    const textCreate = vi.fn().mockRejectedValue(original);
    const mainCreate = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('model_not_found'), { status: 404 }),
      );
    const provider = providerWithClients(textCreate, mainCreate);

    await expect(
      provider.complete(
        [{ role: 'user', content: 'Hello' }],
        'gemini-2.5-flash-lite',
      ),
    ).rejects.toBe(original);
    expect(mainCreate).toHaveBeenCalledTimes(1);
  });

  it('sends the main provider default model on stream fallback', async () => {
    const textCreate = vi.fn().mockRejectedValue(quotaError());
    const mainCreate = vi.fn().mockResolvedValue({
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'Xin chao' } }] };
      },
    });
    const provider = providerWithClients(textCreate, mainCreate);
    const deltas: string[] = [];

    await expect(
      provider.completeStream(
        [{ role: 'user', content: 'Hello' }],
        'gemini-2.5-flash-lite',
        {},
        (accumulated) => deltas.push(accumulated),
      ),
    ).resolves.toBe('Xin chao');
    expect(textCreate.mock.calls[0][0]).toMatchObject({
      model: 'gemini-2.5-flash-lite',
    });
    expect(mainCreate.mock.calls[0][0]).toMatchObject({
      model: 'openai/gpt-oss-20b',
    });
  });

  it('rethrows the original quota error when the stream fallback also fails', async () => {
    const original = quotaError();
    const textCreate = vi.fn().mockRejectedValue(original);
    const mainCreate = vi
      .fn()
      .mockRejectedValue(new Error('model_not_found'));
    const provider = providerWithClients(textCreate, mainCreate);
    const deltas: string[] = [];

    await expect(
      provider.completeStream(
        [{ role: 'user', content: 'Hello' }],
        'gemini-2.5-flash-lite',
        {},
        (accumulated) => deltas.push(accumulated),
      ),
    ).rejects.toBe(original);
    expect(mainCreate).toHaveBeenCalledTimes(1);
  });
});

describe('provider quota fallback reasoning effort (TC-013)', () => {
  type ChatStub = {
    chat: { completions: { create: (payload: unknown) => unknown } };
  };

  it('drops reasoning_effort when the fallback model is not a reasoning model', async () => {
    const values: Record<string, string> = {
      'ai.provider': 'openai',
      'ai.apiKey': 'sk_test_key',
      'ai.baseUrl': 'https://api.openai.com/v1',
      'ai.textApiKey': 'sk_text_key',
      'ai.textBaseUrl': 'https://text.example.test/v1',
    };
    const provider = new OpenAiCompatibleProvider({
      get: (key: string) => values[key],
    } as unknown as ConfigService);

    const textCreate = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('429 quota exceeded'), { status: 429 }),
      );
    const mainCreate = vi.fn().mockResolvedValue({
      choices: [{ message: { content: 'Xin chao' } }],
    });
    (provider as unknown as { textClient: ChatStub }).textClient = {
      chat: { completions: { create: textCreate } },
    };
    (provider as unknown as { client: ChatStub }).client = {
      chat: { completions: { create: mainCreate } },
    };

    await expect(
      provider.complete([{ role: 'user', content: 'Hello' }], 'o3-mini', {
        reasoningEffort: 'low',
      }),
    ).resolves.toBe('Xin chao');

    const primary = textCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    const fallback = mainCreate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(primary.model).toBe('o3-mini');
    expect(primary.reasoning_effort).toBe('low');
    expect(fallback.model).toBe('gpt-4o-mini');
    expect(fallback).not.toHaveProperty('reasoning_effort');
  });
});
