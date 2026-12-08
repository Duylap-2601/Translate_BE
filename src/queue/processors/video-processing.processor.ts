import { Inject, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { join } from 'node:path';

import { PrismaService } from '../../database/prisma.service.js';
import { MediaService } from '../../modules/media/media.service.js';
import { SummariesService } from '../../modules/summaries/summaries.service.js';
import { TranscriptionService } from '../../modules/transcription/transcription.service.js';
import {
  mergeSegmentsToSentences,
  splitTranslationBackToSegments,
} from '../../modules/translation/sentence-merger.js';
import { TranslationService } from '../../modules/translation/translation.service.js';
import {
  STORAGE_SERVICE,
  type StorageService,
} from '../../modules/storage/storage.interface.js';
import { UsageService } from '../../modules/usage/usage.service.js';
import { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';
import { QUEUE_NAMES, type VideoJobData } from '../queue.constants.js';
import {
  deriveProcessingStage,
  sanitizeErrorMessage,
  type ProcessingErrorCode,
  type ProcessingStage,
} from '../processing-stage.js';

/** Machine-readable failure class for the milestone in flight when it threw (BR-008). */
const FAILURE_CODE_BY_STAGE: Record<ProcessingStage, ProcessingErrorCode> = {
  queued: 'UNKNOWN',
  extracting_audio: 'MEDIA_EXTRACT_FAILED',
  transcribing: 'STT_FAILED',
  translating: 'TRANSLATION_FAILED',
  persisting: 'PERSIST_FAILED',
  completed: 'UNKNOWN',
  failed: 'UNKNOWN',
};

/**
 * Prisma raises `P2025` when an `update` targets a row that no longer exists.
 * That is the only write failure meaning the video was deleted mid-flight;
 * every other error must propagate so BullMQ retries instead of silently
 * leaving the row stuck in PROCESSING.
 */
function isRecordNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2025'
  );
}

@Processor(QUEUE_NAMES.videoProcessing)
export class VideoProcessingProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessingProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
    private readonly transcription: TranscriptionService,
    private readonly translation: TranslationService,
    private readonly usage: UsageService,
    private readonly realtime: RealtimeGateway,
    private readonly config: ConfigService,
    @Optional() private readonly summaries?: SummariesService,
  ) {
    super();
  }

  async process(job: Job<VideoJobData>): Promise<void> {
    if (job.name !== 'process-video') {
      return;
    }

    const { videoId, userId } = job.data;
    const room = `video:${videoId}`;
    const uploadDir = join(process.cwd(), 'uploads');
    const audioPath = join(uploadDir, 'audio', videoId, 'audio.mp3');

    const video = await this.prisma.video.findUnique({ where: { id: videoId } });
    if (!video) {
      this.logger.warn(`Video ${videoId} not found; skipping job`);
      return;
    }

    const jobRecord = await this.prisma.processingJob.findFirst({
      where: { resourceId: videoId, resourceType: 'VIDEO' },
      orderBy: { createdAt: 'desc' },
    });

    // Stage of the milestone currently in flight; used to name the failure when
    // an attempt throws (BR-008).
    let currentStage: ProcessingStage = 'queued';
    let startedAtWritten = false;

    // Emission is best-effort (BR-004): a process without a bound Socket.IO
    // server, or an emit that throws, must never change the job's outcome.
    const emitProgress = (
      progress: number,
      stage: ProcessingStage,
      status: 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED',
    ) => {
      try {
        this.realtime.emitProcessingProgress(room, {
          resourceId: videoId,
          jobId: jobRecord?.id ?? '',
          progress,
          stage,
          status,
        });
      } catch (error) {
        this.logger.warn(
          `Failed to emit processing:progress for video ${videoId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    };

    const setProgress = async (
      progress: number,
      status: 'PROCESSING' | 'COMPLETED' | 'FAILED',
    ) => {
      const stage = deriveProcessingStage(status, progress);
      currentStage = stage;
      if (jobRecord) {
        // `startedAt` marks the first PROCESSING milestone only; `completedAt`
        // is written once, on the terminal milestone (BR-002).
        const writeStartedAt = status === 'PROCESSING' && !startedAtWritten;
        if (status === 'PROCESSING') {
          startedAtWritten = true;
        }
        // Job row may be gone if the resource was deleted mid-flight; ignore.
        await this.prisma.processingJob
          .update({
            where: { id: jobRecord.id },
            data: {
              progress,
              status,
              ...(writeStartedAt ? { startedAt: new Date() } : {}),
              ...(status !== 'PROCESSING' ? { completedAt: new Date() } : {}),
            },
          })
          .catch(() => undefined);
      }
      emitProgress(progress, stage, status);
    };

    try {
      await this.prisma.video.update({
        where: { id: videoId },
        data: { status: 'PROCESSING', errorMessage: null },
      });
      await setProgress(10, 'PROCESSING');

      const videoInput = this.storage.presignGet
        ? await this.storage.presignGet(
            video.originalFileKey,
            this.config.get<number>('s3.presignExpiresSeconds') ?? 3600,
          )
        : await this.storage.getLocalPath(video.originalFileKey);
      await this.media.extractAudio(videoInput, audioPath);
      await setProgress(30, 'PROCESSING');

      // Long audio over the STT upload cap is cut into 10-minute parts and
      // transcribed sequentially; offsets restore the original timeline.
      const audioParts = await this.media.splitAudio(audioPath, {
        maxBytes:
          (this.config.get<number>('storage.maxAudioSizeMb') ?? 20) *
          1024 *
          1024,
      });

      const segments: Array<{
        startMs: number;
        endMs: number;
        sourceText: string;
      }> = [];
      let detectedLanguage: string | undefined;
      let durationMs = 0;

      for (const part of audioParts) {
        const partial = await this.transcription.transcribeFile(
          part.path,
          video.sourceLanguage ?? undefined,
        );
        detectedLanguage ??= partial.detectedLanguage;
        durationMs = Math.max(durationMs, part.offsetMs + partial.durationMs);
        for (const segment of partial.segments) {
          segments.push({
            ...segment,
            startMs: segment.startMs + part.offsetMs,
            endMs: segment.endMs + part.offsetMs,
          });
        }
      }

      const transcription = { segments, detectedLanguage, durationMs };
      await setProgress(60, 'PROCESSING');

      // Translate whole sentences (Whisper cuts mid-sentence), then split the
      // translation back onto the original rows so timings stay unchanged.
      const sentences = mergeSegmentsToSentences(transcription.segments);
      const translatedSentences = await this.translation.translateSegments(
        sentences,
        video.targetLanguage,
        transcription.detectedLanguage ?? video.sourceLanguage ?? undefined,
      );
      const translated = translatedSentences.flatMap((sentence) => {
        const parts = splitTranslationBackToSegments(
          sentence.translatedText,
          sentence.segments,
        );
        return sentence.segments.map((segment, index) => ({
          ...segment,
          translatedText: (parts[index] ?? '').trim(),
        }));
      });
      await setProgress(85, 'PROCESSING');

      await this.prisma.$transaction([
        this.prisma.transcriptSegment.deleteMany({ where: { videoId } }),
        this.prisma.transcriptSegment.createMany({
          data: translated.map((segment) => ({
            videoId,
            sourceText: segment.sourceText,
            translatedText: segment.translatedText,
            sourceLanguage: transcription.detectedLanguage ?? video.sourceLanguage,
            targetLanguage: video.targetLanguage,
            startMs: segment.startMs,
            endMs: segment.endMs,
            status: 'FINAL',
          })),
        }),
        this.prisma.video.update({
          where: { id: videoId },
          data: {
            status: 'COMPLETED',
            durationMs: transcription.durationMs || video.durationMs,
          },
        }),
      ]);

      await setProgress(100, 'COMPLETED');
      this.logger.log(
        `Video ${videoId} processed: ${translated.length} segments (user ${userId})`,
      );

      // Side effects after the completion commit never change Video.status
      // (BR-014): a usage failure is logged, not fatal.
      try {
        await this.usage.record({
          userId,
          kind: 'TRANSCRIPTION',
          model: this.config.get<string>('ai.transcriptionModel') ?? 'unknown',
          inputUnits: Math.round((transcription.durationMs || 0) / 1000),
          resourceType: 'VIDEO',
          resourceId: videoId,
        });
        await this.usage.record({
          userId,
          kind: 'TRANSLATION',
          model: this.config.get<string>('ai.translationModel') ?? 'unknown',
          inputUnits: translated.reduce(
            (sum, segment) => sum + segment.sourceText.length,
            0,
          ),
          resourceType: 'VIDEO',
          resourceId: videoId,
        });
      } catch (usageError) {
        this.logger.warn(
          `Usage recording skipped for video ${videoId}: ${
            usageError instanceof Error ? usageError.message : String(usageError)
          }`,
        );
      }

      if (this.summaries && translated.length > 0) {
        try {
          const summary = await this.summaries.generate(translated, {
            title: video.title,
            targetLanguage: video.targetLanguage,
            kind: 'video',
          });
          await this.prisma.videoSummary.upsert({
            where: { videoId },
            create: {
              videoId,
              overview: summary.overview,
              keyPoints: summary.keyPoints,
            },
            update: {
              overview: summary.overview,
              keyPoints: summary.keyPoints,
            },
          });
          await this.usage.record({
            userId,
            kind: 'SUMMARY',
            model: summary.model,
            inputUnits: translated.reduce(
              (sum, s) => sum + (s.translatedText ?? s.sourceText).length,
              0,
            ),
            outputUnits: summary.overview.length,
            resourceType: 'VIDEO',
            resourceId: videoId,
          });
        } catch (summaryErr) {
          this.logger.warn(
            `Auto-summary skipped for video ${videoId}: ${
              summaryErr instanceof Error ? summaryErr.message : String(summaryErr)
            }`,
          );
        }
      }
    } catch (error) {
      // Sanitize once: the same value feeds the log line, the Video status
      // write, and the job row, so a provider message can never leak a key (F1).
      const message = sanitizeErrorMessage(
        error instanceof Error ? error.message : 'Unknown processing error',
      );
      this.logger.error(`Video ${videoId} failed: ${message}`);

      const failedStage = currentStage;
      const attempts = job.opts?.attempts ?? 1;
      const isFinal = (job.attemptsMade ?? 0) + 1 >= attempts;

      if (!isFinal) {
        // A non-final failure resets the video and its job to QUEUED with no
        // error surface and returns the milestone to 0; BullMQ retries the whole
        // pipeline (BR-007), so the client never sees FAILED→PROCESSING flapping.
        // `startedAt` is cleared so a QUEUED row never carries the previous
        // attempt's start; the first PROCESSING milestone of the retry rewrites
        // it (BR-002).
        try {
          await this.prisma.video.update({
            where: { id: videoId },
            data: {
              status: 'QUEUED',
              errorMessage: null,
            },
          });
        } catch (resetError) {
          // Only a missing row means the video was deleted mid-flight; any other
          // write failure must bubble up so BullMQ retries rather than leaving
          // the row stuck in PROCESSING.
          if (isRecordNotFound(resetError)) {
            this.logger.warn(`Video ${videoId} no longer exists; aborting job`);
            return;
          }
          throw resetError;
        }

        if (jobRecord) {
          await this.prisma.processingJob
            .update({
              where: { id: jobRecord.id },
              data: { status: 'QUEUED', progress: 0, completedAt: null, startedAt: null },
            })
            .catch(() => undefined);
        }
        emitProgress(0, 'queued', 'QUEUED');
        throw error;
      }

      try {
        await this.prisma.video.update({
          where: { id: videoId },
          data: { status: 'FAILED', errorMessage: message.slice(0, 1000) },
        });
      } catch (failureError) {
        if (isRecordNotFound(failureError)) {
          this.logger.warn(`Video ${videoId} no longer exists; aborting job`);
          return;
        }
        throw failureError;
      }

      const errorCode = FAILURE_CODE_BY_STAGE[failedStage];
      if (jobRecord) {
        await this.prisma.processingJob
          .update({
            where: { id: jobRecord.id },
            data: {
              status: 'FAILED',
              progress: 0,
              errorCode,
              errorMessage: message.slice(0, 1000),
              completedAt: new Date(),
            },
          })
          .catch(() => undefined);
      }
      emitProgress(0, 'failed', 'FAILED');

      throw error;
    } finally {
      // Cleanup can never mask the terminal state (BR-014).
      await this.media
        .removeDirectory(join(uploadDir, 'audio', videoId))
        .catch((cleanupError) => {
          this.logger.warn(
            `Failed to clean up audio for video ${videoId}: ${
              cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError)
            }`,
          );
        });
      await this.storage.releaseLocalPath(video.originalFileKey).catch(() => undefined);
    }
  }
}
