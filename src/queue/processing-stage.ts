/**
 * Server-owned processing stage vocabulary (BR-002, BR-003).
 *
 * The stage is a pure function of the job status and its progress, so it is
 * never stored: the processor ships it in `processing:progress` and the videos
 * service ships it in `GET /videos/:id` from the same mapping. Clients never
 * derive it. This module deliberately has no Nest imports so both the worker
 * processor and the gateway/service layer can depend on it.
 */
export type ProcessingStage =
  | 'queued'
  | 'extracting_audio'
  | 'transcribing'
  | 'translating'
  | 'persisting'
  | 'completed'
  | 'failed';

/**
 * Strip credential-bearing tokens (provider API keys) from an error message
 * before it is logged, persisted to `Video.errorMessage`, or written to the
 * processing job row (F1). Mirrors the redaction the realtime gateway applies
 * to streamed translation errors; this module stays Nest-free so it can be
 * reused anywhere.
 */
export function sanitizeErrorMessage(message: string): string {
  return message.replace(/(gsk_|sk-|AIza)[A-Za-z0-9_-]+/g, '[redacted]');
}

export type ProcessingErrorCode =
  | 'MEDIA_EXTRACT_FAILED'
  | 'STT_FAILED'
  | 'TRANSLATION_FAILED'
  | 'PERSIST_FAILED'
  | 'UNKNOWN';

/**
 * Derive the stage from `(status, progress)` exactly per BR-003:
 * QUEUED→`queued`; PROCESSING with p<30→`extracting_audio`, 30≤p<60→`transcribing`,
 * 60≤p<85→`translating`, p≥85→`persisting`; COMPLETED→`completed`; FAILED→`failed`.
 * Progress is floored and clamped to `[0, 100]` (a non-finite value reads as 0)
 * so a stray value can never escape the vocabulary.
 */
export function deriveProcessingStage(
  status: 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED',
  progress: number,
): ProcessingStage {
  switch (status) {
    case 'QUEUED':
      return 'queued';
    case 'COMPLETED':
      return 'completed';
    case 'FAILED':
      return 'failed';
    default:
      break;
  }

  const safe = Number.isFinite(progress) ? progress : 0;
  const p = Math.min(100, Math.max(0, Math.floor(safe)));

  if (p < 30) return 'extracting_audio';
  if (p < 60) return 'transcribing';
  if (p < 85) return 'translating';
  return 'persisting';
}
