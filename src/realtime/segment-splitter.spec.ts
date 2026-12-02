import { describe, expect, it } from 'vitest';
import { splitIntoSubtitleSegments } from './segment-splitter.js';

describe('splitIntoSubtitleSegments', () => {
  it('preserves multiple Whisper segments and shifts timestamps by chunkOffsetMs', () => {
    const result = splitIntoSubtitleSegments(
      [
        { startMs: 0, endMs: 1400, sourceText: 'Hello everyone.' },
        { startMs: 1400, endMs: 3100, sourceText: 'Welcome to the weekly sync.' },
        { startMs: 3100, endMs: 4500, sourceText: 'Let us check the roadmap.' },
      ],
      10_000,
    );

    expect(result).toEqual([
      { startMs: 10_000, endMs: 11_400, sourceText: 'Hello everyone.' },
      { startMs: 11_400, endMs: 13_100, sourceText: 'Welcome to the weekly sync.' },
      { startMs: 13_100, endMs: 14_500, sourceText: 'Let us check the roadmap.' },
    ]);
  });

  it('splits a multi-sentence Whisper segment proportionally across its time span', () => {
    const result = splitIntoSubtitleSegments(
      [
        {
          startMs: 0,
          endMs: 4000,
          sourceText: 'First sentence. Second sentence! Third?',
        },
      ],
      5000,
    );

    expect(result).toHaveLength(3);
    expect(result[0]?.sourceText).toBe('First sentence.');
    expect(result[1]?.sourceText).toBe('Second sentence!');
    expect(result[2]?.sourceText).toBe('Third?');
    expect(result[0]?.startMs).toBe(5000);
    expect(result[2]?.endMs).toBe(9000);
    expect(result[0]!.endMs).toBe(result[1]!.startMs);
    expect(result[1]!.endMs).toBe(result[2]!.startMs);
  });

  it('drops empty or whitespace-only segments', () => {
    const result = splitIntoSubtitleSegments(
      [
        { startMs: 0, endMs: 500, sourceText: '   ' },
        { startMs: 500, endMs: 1500, sourceText: 'Actual speech' },
      ],
      0,
    );

    expect(result).toEqual([
      { startMs: 500, endMs: 1500, sourceText: 'Actual speech' },
    ]);
  });
});
