import type { TranscribedSegment } from '../modules/transcription/transcription.service.js';

const SENTENCE_SPLIT_REGEX = /(?<=[.!?。！？])\s+/;

/**
 * Split Whisper segments into individual subtitle lines with monotonic timestamps
 * anchored to the meeting timeline (`chunkOffsetMs`).
 *
 * - Keeps Whisper's native segments when each segment is already one sentence.
 * - Also splits multi-sentence Whisper segments on terminal punctuation and
 *   distributes their duration proportionally by character length.
 * - Zero extra AI calls: all lines are translated in one batched request.
 */
export function splitIntoSubtitleSegments(
  rawSegments: TranscribedSegment[],
  chunkOffsetMs = 0,
  fallbackDurationMs = 0,
): TranscribedSegment[] {
  const results: TranscribedSegment[] = [];
  const safeOffset = Math.max(0, Math.round(chunkOffsetMs));

  for (const segment of rawSegments) {
    const trimmed = segment.sourceText.trim();
    if (!trimmed) {
      continue;
    }

    const rawStart = Math.max(0, segment.startMs);
    const rawEnd = Math.max(rawStart, segment.endMs || fallbackDurationMs);
    const sentences = trimmed
      .split(SENTENCE_SPLIT_REGEX)
      .map((part) => part.trim())
      .filter((part) => part.length > 0);

    if (sentences.length <= 1) {
      results.push({
        startMs: safeOffset + rawStart,
        endMs: safeOffset + rawEnd,
        sourceText: trimmed,
      });
      continue;
    }

    const totalChars = sentences.reduce((sum, line) => sum + line.length, 0);
    const spanMs = Math.max(0, rawEnd - rawStart);
    let cursorMs = rawStart;

    sentences.forEach((sentence, index) => {
      const isLast = index === sentences.length - 1;
      const portionMs =
        totalChars > 0
          ? Math.round((spanMs * sentence.length) / totalChars)
          : Math.round(spanMs / sentences.length);
      const nextCursorMs = isLast
        ? rawEnd
        : Math.min(rawEnd, cursorMs + portionMs);

      results.push({
        startMs: safeOffset + cursorMs,
        endMs: safeOffset + nextCursorMs,
        sourceText: sentence,
      });

      cursorMs = nextCursorMs;
    });
  }

  return results;
}
