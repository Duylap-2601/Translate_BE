import { describe, expect, it, vi } from 'vitest';
import { DeepgramTranscriptAccumulator } from './deepgram-stream.service.js';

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
