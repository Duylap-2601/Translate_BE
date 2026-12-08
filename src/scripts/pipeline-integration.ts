import 'reflect-metadata';
import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import type { Job } from 'bullmq';
import { randomUUID } from 'node:crypto';

import { PrismaService } from '../database/prisma.service.js';
import { VideosService } from '../modules/videos/videos.service.js';
import { QueueService } from '../queue/queue.service.js';
import { QUEUE_NAMES, type VideoJobData } from '../queue/queue.constants.js';
import { buildRedisConnection } from '../queue/redis-connection.js';
import {
  ProcessingProgressBus,
  type ProcessingProgressPayload,
} from '../realtime/processing-progress.bus.js';
import { VideoProcessingProcessor } from '../queue/processors/video-processing.processor.js';

import type { MediaService } from '../modules/media/media.service.js';
import type { StorageService } from '../modules/storage/storage.interface.js';
import type {
  TranscriptionOutput,
  TranscriptionService,
} from '../modules/transcription/transcription.service.js';
import type { TranslationService } from '../modules/translation/translation.service.js';
import type { UsageService } from '../modules/usage/usage.service.js';
import type { RealtimeGateway } from '../realtime/gateways/realtime.gateway.js';

/**
 * Opt-in integration harness for the video-processing pipeline (TC-015).
 *
 * Exercises the real Postgres client, the real Redis/BullMQ queue, and the
 * Redis-backed progress bridge, with the AI/media/storage collaborators stubbed.
 * It constructs the services directly (no Nest app, no BullMQ workers), so it
 * proves the persistence/transport contract end to end without touching
 * production code or a running server.
 *
 *   DATABASE_URL=... REDIS_URL=... pnpm it:pipeline
 *
 * Fails with exit 1 on any wrong observation, prints one line per check, and
 * deletes every row/queue it created. Never reads `.env`.
 */

async function waitFor<T>(
  read: () => T | undefined,
  what: string,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    }
    await new Promise<void>((resolve) => {
      setTimeout(() => resolve(), 25);
    });
  }
}

function assert(condition: unknown, detail: string): asserts condition {
  if (!condition) {
    throw new Error(detail);
  }
}

class Checks {
  private failures = 0;

  async run(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
      process.stdout.write(`✓ ${name}\n`);
    } catch (error) {
      this.failures += 1;
      const message = error instanceof Error ? error.message : String(error);
      process.stdout.write(`✗ ${name}: ${message}\n`);
    }
  }

  async cleanup(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.failures += 1;
      const message = error instanceof Error ? error.message : String(error);
      process.stdout.write(`✗ cleanup (${name}): ${message}\n`);
    }
  }

  get failed(): boolean {
    return this.failures > 0;
  }
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const redisUrl = process.env.REDIS_URL?.trim();

  if (!databaseUrl || !redisUrl) {
    const missing = [
      !databaseUrl ? 'DATABASE_URL' : null,
      !redisUrl ? 'REDIS_URL' : null,
    ].filter((name): name is string => name !== null);
    process.stderr.write(`Missing required env: ${missing.join(', ')}\n`);
    process.stderr.write(
      'Usage: DATABASE_URL=... REDIS_URL=... pnpm it:pipeline\n',
    );
    process.exit(1);
  }

  const checks = new Checks();
  const createdUserIds: string[] = [];

  const config = new ConfigService({
    database: { url: databaseUrl },
    env: { REDIS_URL: redisUrl },
    redis: { host: 'localhost', port: 6379 },
    ai: { transcriptionModel: 'it-stt', translationModel: 'it-mt' },
    s3: { presignExpiresSeconds: 3600 },
    storage: {
      driver: 'local',
      uploadDir: './uploads',
      maxVideoSizeMb: 500,
      maxAudioSizeMb: 20,
      multipartPartSizeMb: 8,
    },
  });

  const prisma = new PrismaService(config);
  const connection = buildRedisConnection(config);
  const videoQueue = new Queue<VideoJobData>(QUEUE_NAMES.videoProcessing, {
    connection,
  });
  const busMessages: Array<{
    room: string;
    payload: ProcessingProgressPayload;
  }> = [];
  const gateway = {
    emitProcessingProgress: (room: string, payload: ProcessingProgressPayload) => {
      busMessages.push({ room, payload });
    },
  } as unknown as RealtimeGateway;
  const bus = new ProcessingProgressBus(config, gateway);

  // --- Collaborator stubs: never touch AI/media/storage -----------------------
  const media = {
    extractAudio: async () => undefined,
    splitAudio: async (path: string) => [{ path, offsetMs: 0, split: false }],
    removeDirectory: async () => undefined,
    removeFile: async () => undefined,
  } as unknown as MediaService;

  const storage = {
    presignGet: async (key: string) => `stub://${key}`,
    getLocalPath: async (key: string) => `stub://${key}`,
    releaseLocalPath: async () => undefined,
  } as unknown as StorageService;

  const usage = {
    record: async () => undefined,
  } as unknown as UsageService;

  const queueService = new QueueService(
    videoQueue,
    undefined as never,
    undefined as never,
  );
  const videos = new VideosService(
    prisma,
    storage,
    media,
    queueService,
    config,
  );

  const makeProcessor = (
    transcription: TranscriptionService,
    translation: TranslationService,
  ) => new VideoProcessingProcessor(
    prisma,
    media,
    storage,
    transcription,
    translation,
    usage,
    bus,
    config,
  );

  const echoTranslation = {
    translateSegments: async (sentences: Array<{ sourceText: string }>) =>
      sentences.map((sentence) => ({
        ...sentence,
        translatedText: sentence.sourceText,
      })),
  } as unknown as TranslationService;

  const stubJob = (
    videoId: string,
    userId: string,
    attemptsMade: number,
  ): Job<VideoJobData> =>
    ({
      name: 'process-video',
      data: { videoId, userId },
      attemptsMade,
      opts: { attempts: 2 },
    }) as unknown as Job<VideoJobData>;

  const createUser = async (): Promise<string> => {
    const user = await prisma.user.create({
      data: {
        email: `it-${randomUUID()}@linguaflow.test`,
        fullName: 'Integration Harness',
      },
    });
    createdUserIds.push(user.id);
    return user.id;
  };

  try {
    // --- Setup shared resources ---------------------------------------------
    await prisma.$connect();
    await bus.onModuleInit();
    const busReady = await bus.waitUntilReady();
    await videoQueue.obliterate({ force: true });

    // --- AC-006: detail contract --------------------------------------------
    await checks.run('AC-006 detail contract (job fields + null fallback)', async () => {
      const userId = await createUser();

      const video = await prisma.video.create({
        data: {
          userId,
          title: 'Detail contract',
          originalFileKey: `videos/${userId}/a.mp4`,
          targetLanguage: 'vi',
          status: 'PROCESSING',
        },
      });
      await prisma.processingJob.create({
        data: {
          userId,
          resourceType: 'VIDEO',
          resourceId: video.id,
          jobType: 'VIDEO_PROCESSING',
          status: 'PROCESSING',
          progress: 60,
        },
      });

      const withJob = await videos.getById(userId, video.id);
      assert(withJob.progress === 60, `progress was ${String(withJob.progress)}`);
      assert(withJob.stage === 'translating', `stage was ${String(withJob.stage)}`);
      assert(
        withJob.jobStatus === 'PROCESSING',
        `jobStatus was ${String(withJob.jobStatus)}`,
      );
      assert(
        typeof withJob.progressUpdatedAt === 'string' &&
          withJob.progressUpdatedAt.length > 0,
        'progressUpdatedAt was null/empty',
      );
      assert(withJob.errorCode === null, `errorCode was ${String(withJob.errorCode)}`);

      const orphan = await prisma.video.create({
        data: {
          userId,
          title: 'No job row',
          originalFileKey: `videos/${userId}/b.mp4`,
          targetLanguage: 'vi',
          status: 'QUEUED',
        },
      });
      const withoutJob = await videos.getById(userId, orphan.id);
      assert(withoutJob.progress === null, 'progress not null without a job');
      assert(withoutJob.stage === null, 'stage not null without a job');
      assert(withoutJob.jobStatus === null, 'jobStatus not null without a job');
      assert(withoutJob.errorCode === null, 'errorCode not null without a job');
      assert(
        withoutJob.progressUpdatedAt === null,
        'progressUpdatedAt not null without a job',
      );
    });

    // --- AC-004: retry compare-and-set + single enqueue ---------------------
    await checks.run('AC-004 retry CAS (one winner, one Conflict, one enqueue)', async () => {
      const userId = await createUser();
      const video = await prisma.video.create({
        data: {
          userId,
          title: 'Retry CAS',
          originalFileKey: `videos/${userId}/c.mp4`,
          targetLanguage: 'vi',
          status: 'FAILED',
        },
      });

      const jobsBefore = await prisma.processingJob.count({
        where: { resourceId: video.id, resourceType: 'VIDEO' },
      });
      const waitingBefore = (await videoQueue.getJobCounts()).waiting ?? 0;

      const results = await Promise.allSettled([
        videos.retryProcessing(userId, video.id),
        videos.retryProcessing(userId, video.id),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      assert(
        fulfilled.length === 1,
        `expected exactly one successful retry, got ${fulfilled.length}`,
      );
      assert(
        rejected.length === 1,
        `expected exactly one rejected retry, got ${rejected.length}`,
      );
      assert(
        rejected[0].reason instanceof ConflictException,
        `loser threw ${String(rejected[0].reason)} instead of ConflictException`,
      );

      const jobsAfter = await prisma.processingJob.count({
        where: { resourceId: video.id, resourceType: 'VIDEO' },
      });
      assert(
        jobsAfter - jobsBefore === 1,
        `expected exactly one new job row, delta was ${jobsAfter - jobsBefore}`,
      );

      const waitingAfter = (await videoQueue.getJobCounts()).waiting ?? 0;
      assert(
        waitingAfter - waitingBefore === 1,
        `expected exactly one enqueue, waiting delta was ${waitingAfter - waitingBefore}`,
      );

      // getVideoById-level contract: the single newest job is the one queued.
      const detail = await videos.getById(userId, video.id);
      assert(detail.jobStatus === 'QUEUED', `jobStatus was ${String(detail.jobStatus)}`);
      assert(detail.progress === 0, `progress was ${String(detail.progress)}`);
      assert(detail.stage === 'queued', `stage was ${String(detail.stage)}`);
    });

    // --- AC-012: Redis progress bridge roundtrip (non-final attempt) --------
    await checks.run('AC-012 redis bridge (non-final retry resets to QUEUED)', async () => {
      assert(busReady, 'progress bus subscriber never became ready');
      const userId = await createUser();
      const video = await prisma.video.create({
        data: {
          userId,
          title: 'Bridge non-final',
          originalFileKey: `videos/${userId}/d.mp4`,
          sourceLanguage: 'en',
          targetLanguage: 'vi',
          status: 'QUEUED',
        },
      });
      const jobRow = await prisma.processingJob.create({
        data: {
          userId,
          resourceType: 'VIDEO',
          resourceId: video.id,
          jobType: 'VIDEO_PROCESSING',
          status: 'QUEUED',
          progress: 0,
        },
      });

      const transcription = {
        transcribeFile: async () => {
          throw new Error('stt exploded');
        },
      } as unknown as TranscriptionService;

      const before = busMessages.length;
      const processor = makeProcessor(transcription, echoTranslation);
      await processor.process(stubJob(video.id, userId, 0)).catch(() => undefined);

      const videoRow = await prisma.video.findUniqueOrThrow({
        where: { id: video.id },
      });
      assert(videoRow.status === 'QUEUED', `video status was ${videoRow.status}`);

      const jobAfter = await prisma.processingJob.findUniqueOrThrow({
        where: { id: jobRow.id },
      });
      assert(jobAfter.status === 'QUEUED', `job status was ${jobAfter.status}`);
      assert(jobAfter.progress === 0, `job progress was ${jobAfter.progress}`);
      assert(jobAfter.startedAt === null, 'job startedAt was not cleared');

      const payload = await waitFor(
        () =>
          busMessages
            .slice(before)
            .find(
              (m) =>
                m.room === `video:${video.id}` &&
                m.payload.progress === 0 &&
                m.payload.status === 'QUEUED' &&
                m.payload.stage === 'queued',
            )?.payload,
        'processing:progress QUEUED through Redis',
      );
      assert(payload.progress === 0, `payload progress was ${payload.progress}`);
    });

    // --- AC-005: final attempt failure --------------------------------------
    await checks.run('AC-005 final attempt → FAILED with STT_FAILED', async () => {
      assert(busReady, 'progress bus subscriber never became ready');
      const userId = await createUser();
      const video = await prisma.video.create({
        data: {
          userId,
          title: 'Final attempt',
          originalFileKey: `videos/${userId}/e.mp4`,
          sourceLanguage: 'en',
          targetLanguage: 'vi',
          status: 'QUEUED',
        },
      });
      const jobRow = await prisma.processingJob.create({
        data: {
          userId,
          resourceType: 'VIDEO',
          resourceId: video.id,
          jobType: 'VIDEO_PROCESSING',
          status: 'QUEUED',
          progress: 0,
        },
      });

      const transcription = {
        transcribeFile: async () => {
          throw new Error('provider rejected the audio');
        },
      } as unknown as TranscriptionService;

      const before = busMessages.length;
      const processor = makeProcessor(transcription, echoTranslation);
      await processor.process(stubJob(video.id, userId, 1)).catch(() => undefined);

      const videoRow = await prisma.video.findUniqueOrThrow({
        where: { id: video.id },
      });
      assert(videoRow.status === 'FAILED', `video status was ${videoRow.status}`);
      assert(
        typeof videoRow.errorMessage === 'string' &&
          videoRow.errorMessage.length > 0 &&
          videoRow.errorMessage.length <= 1000,
        `video errorMessage invalid: ${String(videoRow.errorMessage)}`,
      );

      const jobAfter = await prisma.processingJob.findUniqueOrThrow({
        where: { id: jobRow.id },
      });
      assert(jobAfter.status === 'FAILED', `job status was ${jobAfter.status}`);
      assert(
        jobAfter.errorCode === 'STT_FAILED',
        `errorCode was ${String(jobAfter.errorCode)}`,
      );
      assert(
        typeof jobAfter.errorMessage === 'string' &&
          jobAfter.errorMessage.length > 0 &&
          jobAfter.errorMessage.length <= 1000,
        `job errorMessage invalid: ${String(jobAfter.errorMessage)}`,
      );

      await waitFor(
        () =>
          busMessages
            .slice(before)
            .find(
              (m) =>
                m.room === `video:${video.id}` &&
                m.payload.progress === 0 &&
                m.payload.status === 'FAILED' &&
                m.payload.stage === 'failed',
            )?.payload,
        'processing:progress FAILED through Redis',
      );
    });

    // --- AC-007: idempotent segments on retry -------------------------------
    await checks.run('AC-007 idempotent segments on re-run', async () => {
      const userId = await createUser();
      const video = await prisma.video.create({
        data: {
          userId,
          title: 'Idempotent segments',
          originalFileKey: `videos/${userId}/f.mp4`,
          sourceLanguage: 'en',
          targetLanguage: 'vi',
          status: 'QUEUED',
        },
      });
      await prisma.processingJob.create({
        data: {
          userId,
          resourceType: 'VIDEO',
          resourceId: video.id,
          jobType: 'VIDEO_PROCESSING',
          status: 'QUEUED',
          progress: 0,
        },
      });

      let output: TranscriptionOutput = {
        detectedLanguage: 'en',
        durationMs: 5000,
        segments: [
          { startMs: 0, endMs: 2000, sourceText: 'Hello' },
          { startMs: 2000, endMs: 5000, sourceText: 'World' },
        ],
      };
      const transcription = {
        transcribeFile: async () => output,
      } as unknown as TranscriptionService;
      const processor = makeProcessor(transcription, echoTranslation);

      await processor.process(stubJob(video.id, userId, 0));

      const firstRows = await prisma.transcriptSegment.findMany({
        where: { videoId: video.id },
        orderBy: { startMs: 'asc' },
      });
      assert(
        firstRows.length === 2,
        `first run wrote ${firstRows.length} segments, expected 2`,
      );
      assert(
        firstRows.every((row) => row.status === 'FINAL'),
        'first run wrote a non-FINAL segment',
      );
      assert(
        firstRows[0].startMs === 0 && firstRows[1].startMs === 2000,
        'segments not ordered by startMs',
      );

      // Re-run with a different (smaller) output; the row set must be replaced.
      output = {
        detectedLanguage: 'en',
        durationMs: 5000,
        segments: [{ startMs: 0, endMs: 5000, sourceText: 'Only one' }],
      };
      await processor.process(stubJob(video.id, userId, 0));

      const secondRows = await prisma.transcriptSegment.findMany({
        where: { videoId: video.id },
      });
      assert(
        secondRows.length === 1,
        `re-run left ${secondRows.length} segments, expected the set replaced (1)`,
      );
    });
  } finally {
    await checks.cleanup('users (cascade)', async () => {
      if (createdUserIds.length > 0) {
        await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      }
    });
    await checks.cleanup('queue obliterate', async () => {
      await videoQueue.obliterate({ force: true });
    });
    await checks.cleanup('queue close', async () => {
      await videoQueue.close();
    });
    await checks.cleanup('progress bus destroy', async () => {
      await bus.onModuleDestroy();
    });
    await checks.cleanup('prisma disconnect', async () => {
      await prisma.$disconnect();
    });
  }

  process.stdout.write(
    checks.failed
      ? 'PIPELINE INTEGRATION FAILED\n'
      : 'PIPELINE INTEGRATION PASSED\n',
  );
  process.exit(checks.failed ? 1 : 0);
}

await main();
