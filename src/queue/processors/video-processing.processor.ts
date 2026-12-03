import { Inject, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { join } from 'node:path';

import { PrismaService } from '../../database/prisma.service.js';
import { MediaService } from '../../modules/media/media.service.js';
import { SummariesService } from '../../modules/summaries/summaries.service.js';
import { TranscriptionService } from '../../modules/transcription/transcription.service.js';
import { TranslationService } from '../../modules/translation/translation.service.js';
import {
  STORAGE_SERVICE,
  type StorageService,
} from '../../modules/storage/storage.interface.js';
import { UsageService } from '../../modules/usage/usage.service.js';
import { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';
import { QUEUE_NAMES, type VideoJobData } from '../queue.constants.js';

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

    const setProgress = async (progress: number, status: 'PROCESSING' | 'COMPLETED' | 'FAILED') => {
      if (jobRecord) {
        // Job row may be gone if the resource was deleted mid-flight; ignore.
        await this.prisma.processingJob
          .update({
            where: { id: jobRecord.id },
            data: {
              progress,
              status,
              ...(status === 'PROCESSING' ? { startedAt: new Date() } : {}),
              ...(status !== 'PROCESSING' ? { completedAt: new Date() } : {}),
            },
          })
          .catch(() => undefined);
      }
      this.realtime.emitProcessingProgress(room, {
        jobId: jobRecord?.id ?? '',
        progress,
        resourceId: videoId,
      });
    };

    try {
      await this.prisma.video.update({
        where: { id: videoId },
        data: { status: 'PROCESSING', errorMessage: null },
      });
      await setProgress(10, 'PROCESSING');

      const videoPath = await this.storage.getLocalPath(video.originalFileKey);
      await this.media.extractAudio(videoPath, audioPath);
      await setProgress(30, 'PROCESSING');

      const transcription = await this.transcription.transcribeFile(
        audioPath,
        video.sourceLanguage ?? undefined,
      );
      await setProgress(60, 'PROCESSING');

      const translated = await this.translation.translateSegments(
        transcription.segments,
        video.targetLanguage,
        transcription.detectedLanguage ?? video.sourceLanguage ?? undefined,
      );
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
      const message =
        error instanceof Error ? error.message : 'Unknown processing error';
      this.logger.error(`Video ${videoId} failed: ${message}`);

      // The video may have been deleted while this job was running; treat that
      // as a normal stop rather than a failure.
      const stillExists = await this.prisma.video
        .update({
          where: { id: videoId },
          data: { status: 'FAILED', errorMessage: message.slice(0, 1000) },
        })
        .catch(() => null);

      if (!stillExists) {
        this.logger.warn(`Video ${videoId} no longer exists; aborting job`);
        return;
      }

      await setProgress(0, 'FAILED');

      throw error;
    } finally {
      await this.media.removeFile(audioPath);
      await this.storage.releaseLocalPath(video.originalFileKey).catch(() => undefined);
    }
  }
}
