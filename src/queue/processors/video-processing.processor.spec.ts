import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import type { ConfigService } from '@nestjs/config';
import { VideoProcessingProcessor } from './video-processing.processor.js';
import type { PrismaService } from '../../database/prisma.service.js';
import type { MediaService } from '../../modules/media/media.service.js';
import type { TranscriptionService } from '../../modules/transcription/transcription.service.js';
import type { TranslationService } from '../../modules/translation/translation.service.js';
import type { StorageService } from '../../modules/storage/storage.interface.js';
import type { UsageService } from '../../modules/usage/usage.service.js';
import type { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';

function buildDeps() {
  const prisma = {
    video: {
      findUnique: vi.fn().mockResolvedValue({
        id: 'v1',
        userId: 'u1',
        originalFileKey: 'videos/u1/a.mp4',
        sourceLanguage: 'en',
        targetLanguage: 'vi',
        durationMs: 5000,
      }),
      update: vi.fn().mockResolvedValue({}),
    },
    processingJob: {
      findFirst: vi.fn().mockResolvedValue({ id: 'job1' }),
      update: vi.fn().mockResolvedValue({}),
    },
    transcriptSegment: {
      deleteMany: vi.fn(),
      createMany: vi.fn(),
    },
    $transaction: vi.fn().mockResolvedValue([]),
  } as unknown as PrismaService;

  const media = {
    extractAudio: vi.fn().mockResolvedValue(undefined),
    removeFile: vi.fn().mockResolvedValue(undefined),
  } as unknown as MediaService;

  const storage = {
    getLocalPath: vi.fn().mockResolvedValue('C:/abs/a.mp4'),
    releaseLocalPath: vi.fn().mockResolvedValue(undefined),
  } as unknown as StorageService;

  const transcription = {
    transcribeFile: vi.fn().mockResolvedValue({
      detectedLanguage: 'en',
      durationMs: 5000,
      segments: [
        { startMs: 0, endMs: 2000, sourceText: 'Hello' },
        { startMs: 2000, endMs: 5000, sourceText: 'World' },
      ],
    }),
  } as unknown as TranscriptionService;

  const translation = {
    translateSegments: vi.fn().mockResolvedValue([
      { startMs: 0, endMs: 2000, sourceText: 'Hello', translatedText: 'Xin chào' },
      { startMs: 2000, endMs: 5000, sourceText: 'World', translatedText: 'Thế giới' },
    ]),
  } as unknown as TranslationService;

  const realtime = {
    emitProcessingProgress: vi.fn(),
  } as unknown as RealtimeGateway;

  const usage = {
    record: vi.fn().mockResolvedValue(undefined),
  } as unknown as UsageService;

  const config = {
    get: (key: string) =>
      key === 'ai.transcriptionModel'
        ? 'test-stt'
        : key === 'ai.translationModel'
          ? 'test-mt'
          : undefined,
  } as unknown as ConfigService;

  return { prisma, media, storage, transcription, translation, usage, realtime, config };
}

describe('VideoProcessingProcessor', () => {
  let deps: ReturnType<typeof buildDeps>;
  let processor: VideoProcessingProcessor;

  beforeEach(() => {
    deps = buildDeps();
    processor = new VideoProcessingProcessor(
      deps.prisma,
      deps.media,
      deps.storage,
      deps.transcription,
      deps.translation,
      deps.usage,
      deps.realtime,
      deps.config,
    );
  });

  it('runs the full pipeline and persists bilingual segments', async () => {
    const job = {
      name: 'process-video',
      data: { videoId: 'v1', userId: 'u1' },
    } as Job<{ videoId: string; userId: string }>;

    await processor.process(job);

    expect(deps.media.extractAudio).toHaveBeenCalledOnce();
    expect(deps.transcription.transcribeFile).toHaveBeenCalledWith(
      expect.any(String),
      'en',
    );
    expect(deps.translation.translateSegments).toHaveBeenCalledOnce();
    expect(deps.prisma.$transaction).toHaveBeenCalledOnce();

    // Video marked COMPLETED.
    expect(deps.prisma.video.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'PROCESSING' }),
      }),
    );

    // Audio cleaned up.
    expect(deps.media.removeFile).toHaveBeenCalled();
    // Progress reached 100.
    expect(deps.realtime.emitProcessingProgress).toHaveBeenCalledWith(
      'video:v1',
      expect.objectContaining({ progress: 100 }),
    );
    // Usage recorded for STT + translation.
    expect(deps.usage.record).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'TRANSCRIPTION', resourceId: 'v1' }),
    );
    expect(deps.usage.record).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'TRANSLATION', resourceId: 'v1' }),
    );
  });

  it('marks the video FAILED and rethrows when a step throws', async () => {
    (deps.transcription.transcribeFile as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('stt down'),
    );

    const job = {
      name: 'process-video',
      data: { videoId: 'v1', userId: 'u1' },
    } as Job<{ videoId: string; userId: string }>;

    await expect(processor.process(job)).rejects.toThrow('stt down');

    expect(deps.prisma.video.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'FAILED',
          errorMessage: 'stt down',
        }),
      }),
    );
    expect(deps.media.removeFile).toHaveBeenCalled();
  });

  it('ignores unrelated job names', async () => {
    const job = {
      name: 'other-job',
      data: { videoId: 'v1', userId: 'u1' },
    } as Job<{ videoId: string; userId: string }>;

    await processor.process(job);

    expect(deps.media.extractAudio).not.toHaveBeenCalled();
  });
});
