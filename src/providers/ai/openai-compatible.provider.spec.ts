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
