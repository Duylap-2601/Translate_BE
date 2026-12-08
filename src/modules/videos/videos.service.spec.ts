import { BadRequestException, ConflictException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';

import { VideosService } from './videos.service.js';
import type { PrismaService } from '../../database/prisma.service.js';
import type { MediaService } from '../media/media.service.js';
import type { QueueService } from '../../queue/queue.service.js';
import type { StorageService } from '../storage/storage.interface.js';

function buildDeps() {
  const prisma = {
    video: {
      findFirst: vi.fn().mockResolvedValue({
        id: 'v1',
        userId: 'u1',
        originalFileKey: 'videos/u1/video.mp4',
      }),
      create: vi.fn().mockResolvedValue({
        id: 'v1',
        userId: 'u1',
        title: 'lecture',
        durationMs: 5000,
        fileSize: 1234n,
        sourceLanguage: null,
        targetLanguage: 'vi',
        status: 'QUEUED',
        errorMessage: null,
        voiceStatus: null,
        voiceAudioKey: null,
        createdAt: new Date('2026-12-08T00:00:00Z'),
        updatedAt: new Date('2026-12-08T00:00:00Z'),
      }),
      findUniqueOrThrow: vi.fn().mockResolvedValue({
        id: 'v1',
        userId: 'u1',
        title: 'lecture',
        durationMs: 5000,
        fileSize: 1234n,
        sourceLanguage: null,
        targetLanguage: 'vi',
        status: 'QUEUED',
        errorMessage: null,
        voiceStatus: null,
        voiceAudioKey: null,
        createdAt: new Date('2026-12-08T00:00:00Z'),
        updatedAt: new Date('2026-12-08T00:00:00Z'),
        segments: [],
        summary: null,
      }),
      update: vi.fn().mockResolvedValue({ id: 'v1' }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      findMany: vi.fn().mockResolvedValue([]),
      count: vi.fn().mockResolvedValue(0),
    },
    processingJob: {
      create: vi.fn().mockResolvedValue({
        id: 'job1',
        progress: 0,
        status: 'QUEUED',
        errorCode: null,
        createdAt: new Date('2026-12-08T00:00:00Z'),
        updatedAt: new Date('2026-12-08T00:00:00Z'),
      }),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      update: vi.fn().mockResolvedValue({ id: 'job1' }),
    },
  } as unknown as PrismaService;

  const storage = {
    createMultipartUpload: vi.fn().mockResolvedValue({ uploadId: 'up1' }),
    presignUploadPart: vi.fn().mockResolvedValue('https://r2.example/part'),
    completeMultipartUpload: vi.fn().mockResolvedValue(undefined),
    abortMultipartUpload: vi.fn().mockResolvedValue(undefined),
    headObject: vi
      .fn()
      .mockResolvedValue({ size: 1234, contentType: 'video/mp4' }),
    presignGet: vi.fn().mockResolvedValue('https://r2.example/get'),
    remove: vi.fn().mockResolvedValue(undefined),
  } as unknown as StorageService;

  const media = {
    probe: vi.fn().mockResolvedValue({
      durationMs: 5000,
      hasAudio: true,
      hasVideo: true,
    }),
  } as unknown as MediaService;

  const queue = {
    enqueueVideoProcessing: vi.fn().mockResolvedValue(undefined),
  } as unknown as QueueService;

  const config = {
    get: (key: string) =>
      ({
        'storage.maxVideoSizeMb': 500,
        'storage.uploadDir': './uploads',
        'storage.driver': 's3',
        'storage.multipartPartSizeMb': 8,
        's3.presignExpiresSeconds': 3600,
      })[key],
  } as unknown as ConfigService;

  return { prisma, storage, media, queue, config };
}

describe('VideosService multipart uploads', () => {
  let deps: ReturnType<typeof buildDeps>;
  let service: VideosService;

  beforeEach(() => {
    deps = buildDeps();
    service = new VideosService(
      deps.prisma,
      deps.storage,
      deps.media,
      deps.queue,
      deps.config,
    );
  });

  it('reports direct-upload support and the configured size limit', () => {
    expect(service.getUploadConfig()).toEqual({
      directUpload: true,
      maxFileSizeMb: 500,
    });
  });

  it('reports no direct uploads when the driver lacks multipart', () => {
    const driver = {
      ...deps.storage,
      presignGet: undefined,
    } as unknown as StorageService;
    const localService = new VideosService(
      deps.prisma,
      driver,
      deps.media,
      deps.queue,
      deps.config,
    );

    expect(localService.getUploadConfig().directUpload).toBe(false);
  });

  it('creates a session under the caller prefix with the configured part size', async () => {
    const session = await service.initMultipartUpload('u1', {
      filename: 'Lecture.MP4',
      sizeBytes: 200 * 1024 * 1024,
    });

    expect(session.key.startsWith('videos/u1/')).toBe(true);
    expect(session.uploadId).toBe('up1');
    expect(session.partSize).toBe(8 * 1024 * 1024);
    expect(deps.storage.createMultipartUpload).toHaveBeenCalledWith(
      expect.stringMatching(/^videos\/u1\/.+\.mp4$/),
      'video/mp4',
    );
  });

  it('rejects a filename whose extension is not allowed', async () => {
    await expect(
      service.initMultipartUpload('u1', { filename: 'payload.exe' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects presigning a key that belongs to another user', async () => {
    await expect(
      service.presignUploadPart('user-b', {
        key: 'videos/user-a/video.mp4',
        uploadId: 'up1',
        partNumber: 1,
      }),
    ).rejects.toThrow(/invalid upload key/i);
  });

  it('presigns a part for the caller key', async () => {
    const result = await service.presignUploadPart('u1', {
      key: 'videos/u1/video.mp4',
      uploadId: 'up1',
      partNumber: 3,
    });

    expect(result).toEqual({
      partNumber: 3,
      url: 'https://r2.example/part',
      expiresInSeconds: 3600,
    });
  });

  it('re-validates the uploaded object and deletes it when ffprobe rejects it', async () => {
    (deps.media.probe as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('invalid data'),
    );

    await expect(
      service.completeMultipartUpload('u1', {
        key: 'videos/u1/video.mp4',
        uploadId: 'up1',
        parts: [{ partNumber: 1, etag: 'etag-1' }],
        targetLanguage: 'vi',
      }),
    ).rejects.toThrow(/not a valid media file/i);

    expect(deps.storage.remove).toHaveBeenCalledWith('videos/u1/video.mp4');
    expect(deps.prisma.video.create).not.toHaveBeenCalled();
  });

  it('deletes the object when it has no audio track', async () => {
    (deps.media.probe as ReturnType<typeof vi.fn>).mockResolvedValue({
      durationMs: 5000,
      hasAudio: false,
      hasVideo: true,
    });

    await expect(
      service.completeMultipartUpload('u1', {
        key: 'videos/u1/video.mp4',
        uploadId: 'up1',
        parts: [{ partNumber: 1, etag: 'etag-1' }],
        targetLanguage: 'vi',
      }),
    ).rejects.toThrow(/no audio track/i);

    expect(deps.storage.remove).toHaveBeenCalledWith('videos/u1/video.mp4');
  });

  it('creates the video, its job and enqueues processing when the upload is valid', async () => {
    const video = await service.completeMultipartUpload('u1', {
      key: 'videos/u1/video.mp4',
      uploadId: 'up1',
      filename: 'lecture.mp4',
      parts: [
        { partNumber: 2, etag: 'etag-2' },
        { partNumber: 1, etag: 'etag-1' },
      ],
      targetLanguage: 'vi',
    });

    expect(video.id).toBe('v1');
    expect(deps.storage.completeMultipartUpload).toHaveBeenCalledWith(
      'videos/u1/video.mp4',
      'up1',
      expect.arrayContaining([
        { partNumber: 1, etag: 'etag-1' },
        { partNumber: 2, etag: 'etag-2' },
      ]),
    );
    expect(deps.prisma.video.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          userId: 'u1',
          originalFileKey: 'videos/u1/video.mp4',
          title: 'lecture',
          targetLanguage: 'vi',
          status: 'QUEUED',
        }),
      }),
    );
    expect(deps.queue.enqueueVideoProcessing).toHaveBeenCalledWith({
      videoId: 'v1',
      userId: 'u1',
    });
  });

  it('aborts only the caller upload', async () => {
    await expect(
      service.abortMultipartUpload('u1', {
        key: 'videos/u1/video.mp4',
        uploadId: 'up1',
      }),
    ).resolves.toEqual({ aborted: true });

    expect(deps.storage.abortMultipartUpload).toHaveBeenCalledWith(
      'videos/u1/video.mp4',
      'up1',
    );
  });

  it('redirects playback to a presigned URL on S3-compatible storage', async () => {
    const result = await service.openVideoStream('u1', 'v1');

    expect(result).toEqual({ redirectUrl: 'https://r2.example/get' });
    expect(deps.storage.presignGet).toHaveBeenCalledWith(
      'videos/u1/video.mp4',
      3600,
    );
  });

  it('streams through the API when the driver has no presigned GET', async () => {
    const driver = {
      ...deps.storage,
      presignGet: undefined,
      read: vi.fn().mockResolvedValue(Buffer.from('video-bytes')),
    } as unknown as StorageService;
    const localService = new VideosService(
      deps.prisma,
      driver,
      deps.media,
      deps.queue,
      deps.config,
    );

    const result = await localService.openVideoStream('u1', 'v1');

    expect('redirectUrl' in result).toBe(false);
    if (!('redirectUrl' in result)) {
      expect(result.contentType).toBe('video/mp4');
      expect(result.contentLength).toBe(11);
    }
  });
});

describe('VideosService detail contract and retry guards', () => {
  let deps: ReturnType<typeof buildDeps>;
  let service: VideosService;

  const videoRow = (overrides: Record<string, unknown> = {}) => ({
    id: 'v1',
    userId: 'u1',
    title: 'lecture',
    durationMs: 5000,
    fileSize: 1234n,
    sourceLanguage: null,
    targetLanguage: 'vi',
    status: 'FAILED',
    errorMessage: 'boom',
    voiceStatus: null,
    voiceAudioKey: null,
    createdAt: new Date('2026-12-08T00:00:00Z'),
    updatedAt: new Date('2026-12-08T00:00:00Z'),
    segments: [],
    summary: null,
    ...overrides,
  });

  const jobRow = (overrides: Record<string, unknown> = {}) => ({
    progress: 0,
    status: 'QUEUED',
    errorCode: null,
    updatedAt: new Date('2026-12-08T00:05:00Z'),
    ...overrides,
  });

  beforeEach(() => {
    deps = buildDeps();
    service = new VideosService(
      deps.prisma,
      deps.storage,
      deps.media,
      deps.queue,
      deps.config,
    );
  });

  it('returns null job fields when the video has no processing job', async () => {
    (deps.prisma.video.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      videoRow(),
    );
    (deps.prisma.processingJob.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      null,
    );

    const detail = await service.getById('u1', 'v1');

    expect(detail).toMatchObject({
      progress: null,
      stage: null,
      jobStatus: null,
      errorCode: null,
      progressUpdatedAt: null,
    });
  });

  it('maps the latest job fields and derives the stage', async () => {
    (deps.prisma.video.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      videoRow({ status: 'PROCESSING' }),
    );
    (deps.prisma.processingJob.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      jobRow({ progress: 60, status: 'PROCESSING' }),
    );

    const detail = await service.getById('u1', 'v1');

    expect(detail.progress).toBe(60);
    expect(detail.stage).toBe('translating');
    expect(detail.jobStatus).toBe('PROCESSING');
    expect(detail.errorCode).toBeNull();
    expect(detail.progressUpdatedAt).toBe('2026-12-08T00:05:00.000Z');
  });

  it('returns the latest job fields for list rows and nulls for videos without one (D-006)', async () => {
    (deps.prisma.video.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([
      videoRow({ id: 'v1', status: 'PROCESSING' }),
      videoRow({ id: 'v2', status: 'QUEUED' }),
    ]);
    (deps.prisma.video.count as ReturnType<typeof vi.fn>).mockResolvedValue(2);
    (
      deps.prisma.processingJob.findMany as ReturnType<typeof vi.fn>
    ).mockResolvedValue([
      { resourceId: 'v1', ...jobRow({ progress: 60, status: 'PROCESSING' }) },
    ]);

    const result = await service.list('u1', { limit: 20, offset: 0 });

    expect(deps.prisma.processingJob.findMany).toHaveBeenCalledTimes(1);
    expect(deps.prisma.processingJob.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { resourceType: 'VIDEO', resourceId: { in: ['v1', 'v2'] } },
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(result).toMatchObject({ total: 2, limit: 20, offset: 0 });
    expect(result.items[0]).toMatchObject({
      id: 'v1',
      progress: 60,
      stage: 'translating',
      jobStatus: 'PROCESSING',
      errorCode: null,
    });
    expect(result.items[1]).toMatchObject({
      id: 'v2',
      progress: null,
      stage: null,
      jobStatus: null,
      errorCode: null,
      progressUpdatedAt: null,
    });
  });

  it("returns the latest job's errorCode and the failed stage (BR-008, TC-006)", async () => {
    (deps.prisma.video.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      videoRow({ status: 'FAILED' }),
    );
    (deps.prisma.processingJob.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      jobRow({ progress: 0, status: 'FAILED', errorCode: 'STT_FAILED' }),
    );

    const detail = await service.getById('u1', 'v1');

    // The detail must read the newest job row: a regression to ascending order
    // would surface the first attempt's stale progress/error.
    expect(deps.prisma.processingJob.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { resourceType: 'VIDEO', resourceId: 'v1' },
        orderBy: { createdAt: 'desc' },
      }),
    );
    expect(detail).toMatchObject({
      progress: 0,
      stage: 'failed',
      jobStatus: 'FAILED',
      errorCode: 'STT_FAILED',
    });
  });

  it('retry from FAILED flips the row and creates exactly one job', async () => {
    (deps.prisma.video.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      videoRow({ status: 'FAILED' }),
    );
    (deps.prisma.processingJob.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      jobRow(),
    );

    const detail = await service.retryProcessing('u1', 'v1');

    expect(deps.prisma.video.updateMany).toHaveBeenCalledTimes(1);
    expect(deps.prisma.video.updateMany).toHaveBeenCalledWith({
      where: { id: 'v1', userId: 'u1', status: 'FAILED' },
      data: { status: 'QUEUED', errorMessage: null },
    });
    expect(deps.prisma.processingJob.create).toHaveBeenCalledTimes(1);
    expect(deps.queue.enqueueVideoProcessing).toHaveBeenCalledTimes(1);
    expect(deps.queue.enqueueVideoProcessing).toHaveBeenCalledWith({
      videoId: 'v1',
      userId: 'u1',
    });
    expect(detail).toMatchObject({
      progress: 0,
      stage: 'queued',
      jobStatus: 'QUEUED',
    });
  });

  it('retry from COMPLETED returns the detail and creates nothing', async () => {
    (deps.prisma.video.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      videoRow({ status: 'COMPLETED' }),
    );
    (
      deps.prisma.video.findUniqueOrThrow as ReturnType<typeof vi.fn>
    ).mockResolvedValue(videoRow({ status: 'COMPLETED', errorMessage: null }));
    (deps.prisma.processingJob.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      null,
    );

    const detail = await service.retryProcessing('u1', 'v1');

    expect(detail.status).toBe('COMPLETED');
    expect(deps.prisma.video.updateMany).not.toHaveBeenCalled();
    expect(deps.prisma.processingJob.create).not.toHaveBeenCalled();
    expect(deps.queue.enqueueVideoProcessing).not.toHaveBeenCalled();
  });

  it.each(['QUEUED', 'PROCESSING'])(
    'retry from %s throws Conflict and creates nothing',
    async (status) => {
      (deps.prisma.video.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
        videoRow({ status }),
      );

      await expect(service.retryProcessing('u1', 'v1')).rejects.toBeInstanceOf(
        ConflictException,
      );

      expect(deps.prisma.video.updateMany).not.toHaveBeenCalled();
      expect(deps.prisma.processingJob.create).not.toHaveBeenCalled();
      expect(deps.queue.enqueueVideoProcessing).not.toHaveBeenCalled();
    },
  );

  it('retry that loses the compare-and-set throws Conflict and creates no job', async () => {
    (deps.prisma.video.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      videoRow({ status: 'FAILED' }),
    );
    (deps.prisma.video.updateMany as ReturnType<typeof vi.fn>).mockResolvedValue({
      count: 0,
    });

    await expect(service.retryProcessing('u1', 'v1')).rejects.toBeInstanceOf(
      ConflictException,
    );

    expect(deps.prisma.processingJob.create).not.toHaveBeenCalled();
    expect(deps.queue.enqueueVideoProcessing).not.toHaveBeenCalled();
  });

  it('retry enqueue failure marks the job and video FAILED with UNKNOWN', async () => {
    (deps.prisma.video.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(
      videoRow({ status: 'FAILED' }),
    );
    (
      deps.queue.enqueueVideoProcessing as ReturnType<typeof vi.fn>
    ).mockRejectedValue(new Error('redis down'));

    await expect(service.retryProcessing('u1', 'v1')).rejects.toThrow(
      'redis down',
    );

    expect(deps.prisma.processingJob.update).toHaveBeenCalledWith({
      where: { id: 'job1' },
      data: {
        status: 'FAILED',
        errorCode: 'UNKNOWN',
        errorMessage: 'redis down',
      },
    });
    expect(deps.prisma.video.update).toHaveBeenCalledWith({
      where: { id: 'v1' },
      data: { status: 'FAILED', errorMessage: 'redis down' },
    });
  });

  it('upload enqueue failure marks the job and video FAILED with UNKNOWN', async () => {
    (
      deps.queue.enqueueVideoProcessing as ReturnType<typeof vi.fn>
    ).mockRejectedValue(new Error('redis down'));

    await expect(
      service.completeMultipartUpload('u1', {
        key: 'videos/u1/video.mp4',
        uploadId: 'up1',
        parts: [{ partNumber: 1, etag: 'etag-1' }],
        targetLanguage: 'vi',
      }),
    ).rejects.toThrow('redis down');

    expect(deps.prisma.processingJob.update).toHaveBeenCalledWith({
      where: { id: 'job1' },
      data: {
        status: 'FAILED',
        errorCode: 'UNKNOWN',
        errorMessage: 'redis down',
      },
    });
    expect(deps.prisma.video.update).toHaveBeenCalledWith({
      where: { id: 'v1' },
      data: { status: 'FAILED', errorMessage: 'redis down' },
    });
  });

  it('enqueue failure redacts a credential before persisting and rethrowing (F1)', async () => {
    (
      deps.queue.enqueueVideoProcessing as ReturnType<typeof vi.fn>
    ).mockRejectedValue(new Error('redis down sk-secret123'));

    await expect(
      service.completeMultipartUpload('u1', {
        key: 'videos/u1/video.mp4',
        uploadId: 'up1',
        parts: [{ partNumber: 1, etag: 'etag-1' }],
        targetLanguage: 'vi',
      }),
    ).rejects.toThrow('redis down [redacted]');

    expect(deps.prisma.processingJob.update).toHaveBeenCalledWith({
      where: { id: 'job1' },
      data: {
        status: 'FAILED',
        errorCode: 'UNKNOWN',
        errorMessage: 'redis down [redacted]',
      },
    });
    expect(deps.prisma.video.update).toHaveBeenCalledWith({
      where: { id: 'v1' },
      data: { status: 'FAILED', errorMessage: 'redis down [redacted]' },
    });
  });

  it('create path returns progress 0 and the queued stage', async () => {
    const detail = await service.completeMultipartUpload('u1', {
      key: 'videos/u1/video.mp4',
      uploadId: 'up1',
      filename: 'lecture.mp4',
      parts: [{ partNumber: 1, etag: 'etag-1' }],
      targetLanguage: 'vi',
    });

    expect(detail).toMatchObject({
      progress: 0,
      stage: 'queued',
      jobStatus: 'QUEUED',
      errorCode: null,
      progressUpdatedAt: '2026-12-08T00:00:00.000Z',
    });
  });
});
