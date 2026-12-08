import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_SENTENCE_CHARS,
  mergeSegmentsToSentences,
  splitTranslationBackToSegments,
} from './sentence-merger.js';

function normalized(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

describe('mergeSegmentsToSentences', () => {
  it('merges a sentence cut mid-way when the gaps are short (TC-001)', () => {
    const sentences = mergeSegmentsToSentences([
      { startMs: 0, endMs: 1200, sourceText: 'So today we are going to' },
      { startMs: 1300, endMs: 2400, sourceText: 'talk about the new release' },
      { startMs: 2500, endMs: 5200, sourceText: 'and what it changes for users.' },
    ]);

    expect(sentences).toHaveLength(1);
    expect(sentences[0]!.sourceText).toBe(
      'So today we are going to talk about the new release and what it changes for users.',
    );
    expect(sentences[0]!.startMs).toBe(0);
    expect(sentences[0]!.endMs).toBe(5200);
    expect(sentences[0]!.segments).toHaveLength(3);
  });

  it('does not merge across sentence punctuation (TC-002)', () => {
    const sentences = mergeSegmentsToSentences([
      { startMs: 0, endMs: 1000, sourceText: 'That is done.' },
      { startMs: 1100, endMs: 2000, sourceText: 'Now the next topic' },
    ]);

    expect(sentences).toHaveLength(2);
    expect(sentences[0]!.sourceText).toBe('That is done.');
    expect(sentences[1]!.sourceText).toBe('Now the next topic');
  });

  it('does not merge across a pause of 1200 ms or more (TC-002)', () => {
    const sentences = mergeSegmentsToSentences([
      { startMs: 0, endMs: 1000, sourceText: 'first thought' },
      { startMs: 2500, endMs: 4000, sourceText: 'second thought' },
    ]);

    expect(sentences).toHaveLength(2);
  });

  it('caps a merged sentence at the character limit (TC-003)', () => {
    const chunk = 'a'.repeat(150);
    const sentences = mergeSegmentsToSentences([
      { startMs: 0, endMs: 1000, sourceText: chunk },
      { startMs: 1000, endMs: 2000, sourceText: chunk },
      { startMs: 2000, endMs: 3000, sourceText: chunk },
    ]);

    expect(sentences).toHaveLength(2);
    expect(sentences[0]!.segments).toHaveLength(2);
    expect(sentences[0]!.sourceText.length).toBeLessThanOrEqual(
      DEFAULT_MAX_SENTENCE_CHARS,
    );
  });

  it('joins CJK segments without inserting a space (TC-004)', () => {
    const sentences = mergeSegmentsToSentences([
      { startMs: 0, endMs: 1000, sourceText: '今日はいい' },
      { startMs: 1000, endMs: 2000, sourceText: '天気ですね。' },
    ]);

    expect(sentences).toHaveLength(1);
    expect(sentences[0]!.sourceText).toBe('今日はいい天気ですね。');
  });

  it('treats common abbreviations as non-terminal (TC-005)', () => {
    const sentences = mergeSegmentsToSentences([
      { startMs: 0, endMs: 800, sourceText: 'Dr.' },
      { startMs: 900, endMs: 2000, sourceText: 'Smith is joining us today.' },
    ]);

    expect(sentences).toHaveLength(1);
    expect(sentences[0]!.sourceText).toBe('Dr. Smith is joining us today.');
  });

  it('joins a hyphenated word without a space (BR-003)', () => {
    const sentences = mergeSegmentsToSentences([
      { sourceText: 'a well-' },
      { sourceText: 'known result' },
    ]);

    expect(sentences[0]!.sourceText).toBe('a well-known result');
  });

  it('skips empty segments and keeps a single segment intact', () => {
    const sentences = mergeSegmentsToSentences([
      { startMs: 0, endMs: 500, sourceText: '   ' },
      { startMs: 500, endMs: 1000, sourceText: 'only line' },
    ]);

    expect(sentences).toHaveLength(1);
    expect(sentences[0]!.segments).toHaveLength(1);
  });
});

describe('splitTranslationBackToSegments', () => {
  it('returns exactly one part for one segment (TC-006)', () => {
    expect(
      splitTranslationBackToSegments('Xin chào', [{ sourceText: 'Hello' }]),
    ).toEqual(['Xin chào']);
  });

  it('is lossless for 2..4 segments (TC-006)', () => {
    const cases = [
      {
        translation: 'Xin chào mọi người, hôm nay chúng ta họp.',
        segments: [{ sourceText: 'Hello everyone' }, { sourceText: 'today we meet.' }],
      },
      {
        translation: 'Đây là bản dịch của cả câu đã được ghép lại từ ba mảnh.',
        segments: [
          { sourceText: 'This is the translation' },
          { sourceText: 'of the whole sentence' },
          { sourceText: 'merged from three fragments.' },
        ],
      },
      {
        translation: 'Bốn mảnh câu được dịch một lần rồi chia lại theo độ dài nguồn.',
        segments: [
          { sourceText: 'Four sentence fragments' },
          { sourceText: 'are translated once' },
          { sourceText: 'then split back' },
          { sourceText: 'by source length.' },
        ],
      },
    ];

    for (const { translation, segments } of cases) {
      const parts = splitTranslationBackToSegments(translation, segments);

      expect(parts).toHaveLength(segments.length);
      expect(parts.every((part) => part.length > 0)).toBe(true);
      expect(normalized(parts.join(' '))).toBe(normalized(translation));
    }
  });

  it('prefers a punctuation boundary over the exact proportional cut (TC-006)', () => {
    const parts = splitTranslationBackToSegments('Xin chào, tạm biệt', [
      { sourceText: 'Hello' },
      { sourceText: 'Goodbye' },
    ]);

    expect(parts).toEqual(['Xin chào,', 'tạm biệt']);
  });

  it('keeps every part non-empty for CJK text (TC-006)', () => {
    const parts = splitTranslationBackToSegments('今日はいい天気ですね今日は', [
      { sourceText: '今日はいい' },
      { sourceText: '天気ですね今日は' },
    ]);

    expect(parts).toHaveLength(2);
    expect(parts.every((part) => part.length > 0)).toBe(true);
    expect(parts.join('')).toBe('今日はいい天気ですね今日は');
  });

  it('falls back to words when the translation has fewer words than segments (TC-007)', () => {
    const parts = splitTranslationBackToSegments('Xin chào', [
      { sourceText: 'Hello' },
      { sourceText: 'everyone' },
      { sourceText: 'here' },
    ]);

    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe('Xin chào');
  });

  it('returns empty parts for empty input and no parts for no segments (BR-005)', () => {
    expect(splitTranslationBackToSegments('   ', [{ sourceText: 'a' }, { sourceText: 'b' }])).toEqual([
      '',
      '',
    ]);
    expect(splitTranslationBackToSegments('text', [])).toEqual([]);
  });
});
