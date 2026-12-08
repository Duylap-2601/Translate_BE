/**
 * Sentence-level helpers for subtitle translation.
 *
 * Transcription providers cut subtitles at arbitrary points, so translating each
 * segment in isolation loses the meaning of the sentence. These helpers merge
 * consecutive segments into whole sentences for translation, then split the
 * translated sentence back onto the original rows so timings and the frontend
 * contract do not change.
 */

export interface TimedTextSegment {
  startMs?: number | null;
  endMs?: number | null;
  sourceText: string;
}

export interface MergedSentence<T extends TimedTextSegment = TimedTextSegment> {
  /** Whitespace-normalised source text used for the translation call. */
  sourceText: string;
  startMs?: number;
  endMs?: number;
  /** Original segments in order; the split step maps translations back onto them. */
  segments: T[];
}

export interface MergeOptions {
  /** Hard cap on a merged sentence, in characters. */
  maxSentenceChars?: number;
  /** Merge only when the silence between two segments is shorter than this. */
  maxGapMs?: number;
}

export interface SplittableSegment {
  sourceText: string;
}

export const DEFAULT_MAX_SENTENCE_CHARS = 350;
export const DEFAULT_MAX_GAP_MS = 1200;

const TERMINAL_PUNCTUATION = /[.!?。？！…]["'”’)\]]*$/u;
const TRAILING_WHITESPACE_AND_PUNCTUATION = /[.!?。？！…"'”’)\]]+$/u;
const SINGLE_INITIAL = /^[a-z]$/u;
const CJK_CHAR =
  /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]/u;
const STRONG_BOUNDARY = /[,;:，；：、.!?。！？]/u;
const ATTACHED_PUNCTUATION = /^[,.;:!?%)\]}]/u;

const ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'jr',
  'st',
  'vs',
  'etc',
  'e.g',
  'i.e',
  'u.s',
  'a.m',
  'p.m',
]);

function endsWithSentencePunctuation(text: string): boolean {
  if (!TERMINAL_PUNCTUATION.test(text)) {
    return false;
  }

  const lastToken = text.split(/\s+/u).at(-1) ?? '';
  const stripped = lastToken
    .replace(TRAILING_WHITESPACE_AND_PUNCTUATION, '')
    .toLowerCase();

  if (!stripped) {
    return true;
  }
  if (ABBREVIATIONS.has(stripped) || SINGLE_INITIAL.test(stripped)) {
    return false;
  }

  return true;
}

function needsSpaceBetween(left: string, right: string): boolean {
  const last = left.at(-1);
  const first = right.charAt(0);
  if (!last || !first) {
    return false;
  }
  if (CJK_CHAR.test(last) || CJK_CHAR.test(first)) {
    return false;
  }
  // A word broken by the transcriber ("inter-" / "national") joins without a space.
  if (last === '-') {
    return false;
  }
  if (ATTACHED_PUNCTUATION.test(first)) {
    return false;
  }

  return true;
}

function silenceBefore<T extends TimedTextSegment>(
  current: MergedSentence<T>,
  next: T,
): number | null {
  const previousEndMs = current.segments.at(-1)?.endMs;
  if (typeof previousEndMs !== 'number' || typeof next.startMs !== 'number') {
    return null;
  }

  return Math.max(0, next.startMs - previousEndMs);
}

function openSentence<T extends TimedTextSegment>(
  text: string,
  segment: T,
): MergedSentence<T> {
  return {
    sourceText: text,
    segments: [segment],
    ...(typeof segment.startMs === 'number' ? { startMs: segment.startMs } : {}),
    ...(typeof segment.endMs === 'number' ? { endMs: segment.endMs } : {}),
  };
}

/**
 * Merge Whisper-style segments into sentences (BR-001..BR-003).
 * Returns the original segment objects so callers can persist them unchanged.
 */
export function mergeSegmentsToSentences<T extends TimedTextSegment>(
  segments: readonly T[],
  options: MergeOptions = {},
): MergedSentence<T>[] {
  const maxChars = options.maxSentenceChars ?? DEFAULT_MAX_SENTENCE_CHARS;
  const maxGapMs = options.maxGapMs ?? DEFAULT_MAX_GAP_MS;
  const sentences: MergedSentence<T>[] = [];
  let current: MergedSentence<T> | null = null;

  for (const segment of segments) {
    const text = segment.sourceText.replace(/\s+/gu, ' ').trim();
    if (!text) {
      continue;
    }

    if (!current) {
      current = openSentence(text, segment);
      continue;
    }

    const gap = silenceBefore(current, segment);
    const separator = needsSpaceBetween(current.sourceText, text) ? ' ' : '';
    const mergedLength = current.sourceText.length + separator.length + text.length;
    const canMerge =
      !endsWithSentencePunctuation(current.sourceText) &&
      (gap === null || gap < maxGapMs) &&
      mergedLength <= maxChars;

    if (!canMerge) {
      sentences.push(current);
      current = openSentence(text, segment);
      continue;
    }

    current.sourceText += `${separator}${text}`;
    current.segments.push(segment);
    if (typeof segment.endMs === 'number') {
      current.endMs = segment.endMs;
    }
  }

  if (current) {
    sentences.push(current);
  }

  return sentences;
}

function isSplitPoint(chars: readonly string[], index: number): boolean {
  if (index <= 0 || index >= chars.length) {
    return false;
  }

  const previous = chars[index - 1]!;
  const next = chars[index]!;

  return (
    /\s/u.test(next) ||
    CJK_CHAR.test(previous) ||
    CJK_CHAR.test(next) ||
    STRONG_BOUNDARY.test(previous)
  );
}

function findBoundary(
  chars: readonly string[],
  ideal: number,
  lower: number,
  upper: number,
): number {
  const window = Math.max(4, Math.round(chars.length * 0.15));
  let best = ideal;
  let bestScore = Number.POSITIVE_INFINITY;

  for (let offset = -window; offset <= window; offset += 1) {
    const cut = ideal + offset;
    if (cut < lower || cut > upper || !isSplitPoint(chars, cut)) {
      continue;
    }

    // Prefer a punctuation boundary over a plain space when both are close.
    const score = Math.abs(offset) - (STRONG_BOUNDARY.test(chars[cut - 1]!) ? 2 : 0);
    if (score < bestScore) {
      bestScore = score;
      best = cut;
    }
  }

  return best;
}

function singlePartFallback(sentence: string, count: number): string[] {
  const parts = Array.from({ length: count }, () => '');
  parts[0] = sentence;
  return parts;
}

function snapWordBoundary(
  words: readonly string[],
  target: number,
  lower: number,
  upper: number,
): number {
  for (const distance of [0, -1, 1, -2, 2]) {
    const candidate = target + distance;
    if (candidate < lower || candidate > upper) {
      continue;
    }
    const previousWord = words[candidate - 1]!;
    if (STRONG_BOUNDARY.test(previousWord.at(-1) ?? '')) {
      return candidate;
    }
  }

  return target;
}

/** Latin-style text: cut between words so a word is never split (BR-004). */
function splitWords(
  sentence: string,
  weights: readonly number[],
  count: number,
): string[] {
  const words = sentence.split(/\s+/u).filter(Boolean);
  if (words.length < count) {
    return singlePartFallback(sentence, count);
  }

  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const cuts: number[] = [];
  let cumulative = 0;

  for (let index = 0; index < count - 1; index += 1) {
    cumulative += weights[index]!;
    const lower = (cuts.at(-1) ?? 0) + 1;
    const upper = words.length - (count - 1 - index);
    const target = Math.round((words.length * cumulative) / totalWeight);
    cuts.push(
      snapWordBoundary(words, Math.min(Math.max(target, lower), upper), lower, upper),
    );
  }

  const parts: string[] = [];
  let start = 0;
  for (const cut of cuts) {
    parts.push(words.slice(start, cut).join(' '));
    start = cut;
  }
  parts.push(words.slice(start).join(' '));

  return parts;
}

/** CJK-style text without spaces: cut at the proportional character position. */
function splitCharacters(
  sentence: string,
  weights: readonly number[],
  count: number,
): string[] {
  const chars = Array.from(sentence);
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const cuts: number[] = [];
  let cumulative = 0;

  for (let index = 0; index < count - 1; index += 1) {
    cumulative += weights[index]!;
    const lower = (cuts.at(-1) ?? 0) + 1;
    const upper = chars.length - (count - 1 - index);
    if (lower > upper) {
      cuts.push(Math.min(chars.length, Math.max(1, lower)));
      continue;
    }
    const target = Math.round((chars.length * cumulative) / totalWeight);
    cuts.push(
      findBoundary(chars, Math.min(Math.max(target, lower), upper), lower, upper),
    );
  }

  const parts: string[] = [];
  let start = 0;
  for (const cut of cuts) {
    parts.push(chars.slice(start, cut).join('').trim());
    start = cut;
  }
  parts.push(chars.slice(start).join('').trim());

  if (parts.some((part) => part.length === 0)) {
    return singlePartFallback(sentence, count);
  }

  return parts;
}

/**
 * Split a sentence translation back onto the original segments (BR-004..BR-005).
 * Returns exactly `originalSegments.length` parts.
 */
export function splitTranslationBackToSegments(
  translatedSentence: string,
  originalSegments: readonly SplittableSegment[],
): string[] {
  const count = originalSegments.length;
  if (count === 0) {
    return [];
  }

  const sentence = translatedSentence.trim();
  if (count === 1) {
    return [sentence];
  }
  if (!sentence) {
    return Array.from({ length: count }, () => '');
  }

  const weights = originalSegments.map((segment) =>
    Math.max(1, Array.from(segment.sourceText.trim()).length),
  );

  return /\s/u.test(sentence)
    ? splitWords(sentence, weights, count)
    : splitCharacters(sentence, weights, count);
}
