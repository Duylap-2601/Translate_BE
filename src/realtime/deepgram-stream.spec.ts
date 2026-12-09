import { describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import {
  DeepgramStreamService,
  DeepgramTranscriptAccumulator,
  resolveDeepgramTuning,
} from './deepgram-stream.service.js';

const { wsInstances } = vi.hoisted(() => ({
  wsInstances: [] as Array<{ url: string; options: unknown }>,
}));

vi.mock('ws', () => {
  class MockWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 3;
    readyState = MockWebSocket.CONNECTING;
    constructor(url: string, options?: unknown) {
      wsInstances.push({ url, options });
    }
    on(): this {
      return this;
    }
    send(): void {}
    close(): void {}
  }
  return { default: MockWebSocket };
});

describe('DeepgramTranscriptAccumulator', () => {
  it('emits live interim updates and flushes final utterance on speech_final', () => {
    const acc = new DeepgramTranscriptAccumulator(10_000);
    const onInterim = vi.fn();
    const onUtteranceFinal = vi.fn();

    acc.handleMessage(
      {
        type: 'Results',
        is_final: false,
        speech_final: false,
        start: 0.2,
        duration: 0.5,
        channel: { alternatives: [{ transcript: 'Hello' }] },
      },
      { onInterim, onUtteranceFinal },
    );

    expect(onInterim).toHaveBeenCalledWith({
      utteranceId: 'utt-1',
      sourceText: 'Hello',
      startMs: 10_200,
      endMs: 10_700,
    });
    expect(onUtteranceFinal).not.toHaveBeenCalled();

    acc.handleMessage(
      {
        type: 'Results',
        is_final: true,
        speech_final: false,
        start: 0.2,
        duration: 1.0,
        channel: { alternatives: [{ transcript: 'Hello everyone,' }] },
      },
      { onInterim, onUtteranceFinal },
    );

    expect(onUtteranceFinal).not.toHaveBeenCalled();

    acc.handleMessage(
      {
        type: 'Results',
        is_final: true,
        speech_final: true,
        start: 1.2,
        duration: 1.1,
        channel: { alternatives: [{ transcript: 'welcome back.' }] },
      },
      { onInterim, onUtteranceFinal },
    );

    expect(onUtteranceFinal).toHaveBeenCalledWith({
      utteranceId: 'utt-1',
      sourceText: 'Hello everyone, welcome back.',
      detectedLanguage: undefined,
      startMs: 10_200,
      endMs: 12_300,
    });
  });

  it('flushes immediately on terminal punctuation even without speech_final (e.g. background music)', () => {
    const acc = new DeepgramTranscriptAccumulator(0);
    const onInterim = vi.fn();
    const onUtteranceFinal = vi.fn();

    acc.handleMessage(
      {
        type: 'Results',
        is_final: true,
        speech_final: false,
        start: 0,
        duration: 1.5,
        channel: { alternatives: [{ transcript: 'This ships today.' }] },
      },
      { onInterim, onUtteranceFinal },
    );

    expect(onUtteranceFinal).toHaveBeenCalledTimes(1);
    expect(onUtteranceFinal.mock.calls[0]?.[0]?.sourceText).toBe('This ships today.');
  });

  it('flushes remaining committed words on UtteranceEnd', () => {
    const acc = new DeepgramTranscriptAccumulator(0);
    const onInterim = vi.fn();
    const onUtteranceFinal = vi.fn();

    acc.handleMessage(
      {
        type: 'Results',
        is_final: true,
        speech_final: false,
        start: 0.5,
        duration: 1.0,
        channel: { alternatives: [{ transcript: 'Testing utterance end' }] },
      },
      { onInterim, onUtteranceFinal },
    );

    expect(onUtteranceFinal).not.toHaveBeenCalled();

    acc.handleMessage({ type: 'UtteranceEnd' }, { onInterim, onUtteranceFinal });

    expect(onUtteranceFinal).toHaveBeenCalledWith({
      utteranceId: 'utt-1',
      sourceText: 'Testing utterance end',
      detectedLanguage: undefined,
      startMs: 500,
      endMs: 1500,
    });
  });

  it('flushes long clauses at comma boundaries so continuous speakers get fast subtitles', () => {
    const acc = new DeepgramTranscriptAccumulator(0);
    const onInterim = vi.fn();
    const onUtteranceFinal = vi.fn();

    acc.handleMessage(
      {
        type: 'Results',
        is_final: true,
        speech_final: false,
        start: 0,
        duration: 2.0,
        channel: {
          alternatives: [
            {
              transcript:
                'And if you think about how people communicate daily,',
            },
          ],
        },
      },
      { onInterim, onUtteranceFinal },
    );

    expect(onUtteranceFinal).toHaveBeenCalledTimes(1);
    expect(onUtteranceFinal.mock.calls[0]?.[0]?.sourceText).toBe(
      'And if you think about how people communicate daily,',
    );
  });
});

describe('resolveDeepgramTuning (TC-004)', () => {
  it("uses the speech timing (200/1000) for 'speech'", () => {
    expect(resolveDeepgramTuning('speech')).toEqual({
      endpointing: '200',
      utterance_end_ms: '1000',
    });
  });

  it("uses the music timing (500/1500) for 'music'", () => {
    expect(resolveDeepgramTuning('music')).toEqual({
      endpointing: '500',
      utterance_end_ms: '1500',
    });
  });

  it('coerces an omitted mode to speech', () => {
    expect(resolveDeepgramTuning()).toEqual({
      endpointing: '200',
      utterance_end_ms: '1000',
    });
  });
});

describe('DeepgramStreamService.createSession (TC-004)', () => {
  const callbacks = {
    onInterim: () => {},
    onUtteranceFinal: () => {},
    onError: () => {},
  };

  function makeService(): DeepgramStreamService {
    const config = {
      get: (key: string) =>
        key === 'deepgram.apiKey'
          ? 'test-key'
          : key === 'deepgram.model'
            ? 'nova-3'
            : undefined,
    } as unknown as ConfigService;
    return new DeepgramStreamService(config);
  }

  function lastRequestUrl(): string {
    const instance = wsInstances.at(-1);
    if (!instance) throw new Error('no websocket was constructed');
    return instance.url;
  }

  it("wires the speech endpointing (200/1000) into the request URL", () => {
    wsInstances.length = 0;
    const session = makeService().createSession({ mode: 'speech' }, callbacks);

    const params = new URL(lastRequestUrl()).searchParams;
    expect(params.get('endpointing')).toBe('200');
    expect(params.get('utterance_end_ms')).toBe('1000');

    session.close();
  });

  it("wires the music endpointing (500/1500) into the request URL", () => {
    wsInstances.length = 0;
    const session = makeService().createSession({ mode: 'music' }, callbacks);

    const params = new URL(lastRequestUrl()).searchParams;
    expect(params.get('endpointing')).toBe('500');
    expect(params.get('utterance_end_ms')).toBe('1500');

    session.close();
  });
});
