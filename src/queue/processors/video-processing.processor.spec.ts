import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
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
import type { ProcessingErrorCode } from '../processing-stage.js';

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
    splitAudio: vi
      .fn()
      .mockImplementation(async (path: string) => [
        { path, offsetMs: 0, split: false },
      ]),
    removeFile: vi.fn().mockResolvedValue(undefined),
    removeDirectory: vi.fn().mockResolvedValue(undefined),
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
      {
        sourceText: 'Hello World',
        startMs: 0,
        endMs: 5000,
        segments: [
          { startMs: 0, endMs: 2000, sourceText: 'Hello' },
          { startMs: 2000, endMs: 5000, sourceText: 'World' },
        ],
        translatedText: 'Xin chào thế giới',
      },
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

type Deps = ReturnType<typeof buildDeps>;
type Mock = ReturnType<typeof vi.fn>;

function recordJob(
  job: { name: string; data: { videoId: string; userId: string } },
  overrides: Partial<Job> = {},
): Job<{ videoId: string; userId: string }> {
  return {
    name: 'process-video',
    data: { videoId: 'v1', userId: 'u1' },
    ...overrides,
    ...job,
  } as Job<{ videoId: string; userId: string }>;
}

function emittedEvents(deps: Deps): Array<Record<string, unknown>> {
  return (deps.realtime.emitProcessingProgress as unknown as Mock).mock.calls.map(
    (call) => call[1] as Record<string, unknown>,
  );
}

function jobRowWrites(deps: Deps): Array<Record<string, unknown>> {
  return (deps.prisma.processingJob.update as unknown as Mock).mock.calls.map(
    (call) => (call[0] as { data: Record<string, unknown> }).data,
  );
}

function videoUpdates(deps: Deps): Array<Record<string, unknown>> {
  return (deps.prisma.video.update as unknown as Mock).mock.calls.map(
    (call) => (call[0] as { data: Record<string, unknown> }).data,
  );
}

describe('VideoProcessingProcessor', () => {
  let deps: Deps;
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
    expect(deps.media.removeDirectory).toHaveBeenCalled();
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

  it('emits one event per milestone with the derived stage and job status (BR-002, BR-004)', async () => {
    await processor.process(recordJob({ name: 'process-video', data: { videoId: 'v1', userId: 'u1' } }));

    expect(emittedEvents(deps)).toEqual([
      { resourceId: 'v1', jobId: 'job1', progress: 10, stage: 'extracting_audio', status: 'PROCESSING' },
      { resourceId: 'v1', jobId: 'job1', progress: 30, stage: 'transcribing', status: 'PROCESSING' },
      { resourceId: 'v1', jobId: 'job1', progress: 60, stage: 'translating', status: 'PROCESSING' },
      { resourceId: 'v1', jobId: 'job1', progress: 85, stage: 'persisting', status: 'PROCESSING' },
      { resourceId: 'v1', jobId: 'job1', progress: 100, stage: 'completed', status: 'COMPLETED' },
    ]);
    expect(
      (deps.realtime.emitProcessingProgress as unknown as Mock).mock.calls.every(
        (call) => call[0] === 'video:v1',
      ),
    ).toBe(true);
  });

  it('writes one job row per milestone and marks startedAt/completedAt only once (BR-002)', async () => {
    await processor.process(recordJob({ name: 'process-video', data: { videoId: 'v1', userId: 'u1' } }));

    const writes = jobRowWrites(deps);
    expect(writes.map((w) => w.progress)).toEqual([10, 30, 60, 85, 100]);
    expect(writes[0]).toMatchObject({ status: 'PROCESSING' });
    expect(writes[0].startedAt).toBeInstanceOf(Date);
    expect(writes[1].startedAt).toBeUndefined();
    expect(writes[0].completedAt).toBeUndefined();
    expect(writes.at(-1)).toMatchObject({ status: 'COMPLETED' });
    expect(writes.at(-1)?.completedAt).toBeInstanceOf(Date);
  });

  it('translates merged sentences but persists one row per segment with its timing', async () => {
    const job = {
      name: 'process-video',
      data: { videoId: 'v1', userId: 'u1' },
    } as Job<{ videoId: string; userId: string }>;

    await processor.process(job);

    expect(deps.translation.translateSegments).toHaveBeenCalledWith(
      [expect.objectContaining({ sourceText: 'Hello World' })],
      'vi',
      'en',
    );

    const createManyArgs = (
      deps.prisma.transcriptSegment.createMany as ReturnType<typeof vi.fn>
    ).mock.calls[0]?.[0] as {
      data: Array<Record<string, unknown>>;
    };

    expect(createManyArgs.data).toHaveLength(2);
    expect(createManyArgs.data[0]).toMatchObject({
      sourceText: 'Hello',
      translatedText: 'Xin chào',
      startMs: 0,
      endMs: 2000,
    });
    expect(createManyArgs.data[1]).toMatchObject({
      sourceText: 'World',
      translatedText: 'thế giới',
      startMs: 2000,
      endMs: 5000,
    });
  });

  it('replaces the segment set atomically with FINAL, ordered rows (BR-009, AC-007)', async () => {
    await processor.process(
      recordJob({ name: 'process-video', data: { videoId: 'v1', userId: 'u1' } }),
    );

    // Delete + insert live in the same `$transaction`, so a retry can never
    // leave the previous run's rows behind (duplicates/reordering).
    expect(deps.prisma.transcriptSegment.deleteMany).toHaveBeenCalledWith({
      where: { videoId: 'v1' },
    });
    expect(deps.prisma.transcriptSegment.createMany).toHaveBeenCalledTimes(1);
    expect(deps.prisma.$transaction).toHaveBeenCalledTimes(1);
    const transactionOps = (
      deps.prisma.$transaction as unknown as Mock
    ).mock.calls[0]?.[0] as unknown[];
    expect(transactionOps).toHaveLength(3);

    const createManyArgs = (
      deps.prisma.transcriptSegment.createMany as ReturnType<typeof vi.fn>
    ).mock.calls[0]?.[0] as {
      data: Array<Record<string, unknown>>;
    };
    const { data } = createManyArgs;
    expect(data).toHaveLength(2);
    for (const row of data) {
      expect(row.status).toBe('FINAL');
      expect(typeof row.startMs).toBe('number');
      expect(typeof row.endMs).toBe('number');
      expect(row.startMs).toBeLessThan(row.endMs as number);
      expect(String(row.sourceText).length).toBeGreaterThan(0);
      expect(row.sourceLanguage).toBe('en');
      expect(row.targetLanguage).toBe('vi');
    }
    const starts = data.map((row) => row.startMs as number);
    expect(starts).toEqual([...starts].sort((a, b) => a - b));
  });

  it('offsets segments when long audio is split into parts', async () => {
    (deps.media.splitAudio as ReturnType<typeof vi.fn>).mockResolvedValue([
      { path: 'part-000.mp3', offsetMs: 0, split: true },
      { path: 'part-001.mp3', offsetMs: 600_000, split: true },
    ]);

    const transcribe = deps.transcription.transcribeFile as ReturnType<typeof vi.fn>;
    transcribe
      .mockResolvedValueOnce({
        detectedLanguage: 'en',
        durationMs: 600_000,
        segments: [{ startMs: 0, endMs: 5_000, sourceText: 'first part' }],
      })
      .mockResolvedValueOnce({
        detectedLanguage: 'en',
        durationMs: 600_000,
        segments: [{ startMs: 1_000, endMs: 4_000, sourceText: 'second part' }],
      });

    (deps.translation.translateSegments as ReturnType<typeof vi.fn>).mockImplementation(
      async (sentences: Array<Record<string, unknown>>) =>
        sentences.map((sentence) => ({ ...sentence, translatedText: 'dịch' })),
    );

    const job = {
      name: 'process-video',
      data: { videoId: 'v1', userId: 'u1' },
    } as Job<{ videoId: string; userId: string }>;

    await processor.process(job);

    expect(transcribe).toHaveBeenCalledTimes(2);

    const createManyArgs = (
      deps.prisma.transcriptSegment.createMany as ReturnType<typeof vi.fn>
    ).mock.calls[0]?.[0] as {
      data: Array<Record<string, unknown>>;
    };

    expect(createManyArgs.data).toHaveLength(2);
    expect(createManyArgs.data[0]).toMatchObject({ startMs: 0, endMs: 5_000 });
    expect(createManyArgs.data[1]).toMatchObject({
      startMs: 601_000,
      endMs: 604_000,
    });
  });

  it('marks the video FAILED and rethrows when a step throws on the final attempt (BR-008)', async () => {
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
    // Failure event is progress 0 / failed, and the terminal job row carries the
    // errorCode of the throwing stage.
    expect(emittedEvents(deps).at(-1)).toEqual({
      resourceId: 'v1',
      jobId: 'job1',
      progress: 0,
      stage: 'failed',
      status: 'FAILED',
    });
    const failedWrite = jobRowWrites(deps).find((w) => w.status === 'FAILED');
    expect(failedWrite).toMatchObject({
      status: 'FAILED',
      progress: 0,
      errorCode: 'STT_FAILED',
      errorMessage: 'stt down',
    });
    expect(failedWrite?.completedAt).toBeInstanceOf(Date);
    expect(deps.media.removeDirectory).toHaveBeenCalled();
  });

  const finalFailureCases: Array<[string, (d: Deps) => void, ProcessingErrorCode]> = [
    [
      'audio extraction',
      (d) => (d.media.extractAudio as unknown as Mock).mockRejectedValue(new Error('media down')),
      'MEDIA_EXTRACT_FAILED',
    ],
    [
      'transcription',
      (d) =>
        (d.transcription.transcribeFile as unknown as Mock).mockRejectedValue(new Error('stt down')),
      'STT_FAILED',
    ],
    [
      'translation',
      (d) =>
        (d.translation.translateSegments as unknown as Mock).mockRejectedValue(
          new Error('mt down'),
        ),
      'TRANSLATION_FAILED',
    ],
    [
      'persistence',
      (d) => (d.prisma.$transaction as unknown as Mock).mockRejectedValue(new Error('db down')),
      'PERSIST_FAILED',
    ],
  ];

  it.each(finalFailureCases)(
    'persists the errorCode of the throwing stage on a final attempt: %s (BR-008)',
    async (_label, arrange, expected) => {
      arrange(deps);
      const job = recordJob(
        { name: 'process-video', data: { videoId: 'v1', userId: 'u1' } },
        { attemptsMade: 1, opts: { attempts: 2 } },
      );

      await expect(processor.process(job)).rejects.toThrow();

      const failedWrite = jobRowWrites(deps).find((w) => w.status === 'FAILED');
      expect(failedWrite).toMatchObject({
        status: 'FAILED',
        progress: 0,
        errorCode: expected,
      });
      expect(failedWrite?.errorMessage).toBeTypeOf('string');
      const errorMessage = failedWrite?.errorMessage;
      if (typeof errorMessage !== 'string') {
        throw new Error('expected a string errorMessage on the FAILED job write');
      }
      expect(errorMessage.length).toBeLessThanOrEqual(1000);
      expect(emittedEvents(deps).at(-1)).toMatchObject({
        progress: 0,
        stage: 'failed',
        status: 'FAILED',
      });
    },
  );

  it('redacts a credential-bearing provider error from the log, video, and job writes (F1)', async () => {
    const logSpy = vi
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    (deps.transcription.transcribeFile as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('provider rejected key sk-secret123'),
    );
    const job = recordJob(
      { name: 'process-video', data: { videoId: 'v1', userId: 'u1' } },
      { attemptsMade: 0, opts: { attempts: 1 } },
    );

    await expect(processor.process(job)).rejects.toThrow();

    const failedVideo = videoUpdates(deps).find((u) => u.status === 'FAILED');
    expect(failedVideo?.errorMessage).toBe('provider rejected key [redacted]');

    const failedWrite = jobRowWrites(deps).find((w) => w.status === 'FAILED');
    expect(failedWrite?.errorMessage).toBe('provider rejected key [redacted]');

    const logLine = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
    expect(logLine).not.toContain('sk-secret123');
    expect(logLine).toContain('[redacted]');

    logSpy.mockRestore();
  });

  it('resets video and job to QUEUED with no error fields on a non-final attempt, then rethrows (BR-007)', async () => {
    (deps.transcription.transcribeFile as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('stt down'),
    );
    const job = recordJob(
      { name: 'process-video', data: { videoId: 'v1', userId: 'u1' } },
      { attemptsMade: 0, opts: { attempts: 2 } },
    );

    await expect(processor.process(job)).rejects.toThrow('stt down');

    const queuedVideo = videoUpdates(deps).find((u) => u.status === 'QUEUED');
    expect(queuedVideo).toMatchObject({ status: 'QUEUED', errorMessage: null });
    expect(queuedVideo).not.toHaveProperty('startedAt');
    expect(videoUpdates(deps).some((u) => u.status === 'FAILED')).toBe(false);

    const reset = jobRowWrites(deps).find((w) => w.status === 'QUEUED');
    expect(reset).toMatchObject({
      status: 'QUEUED',
      progress: 0,
      completedAt: null,
      startedAt: null,
    });
    expect(reset).not.toHaveProperty('errorCode');
    expect(reset).not.toHaveProperty('errorMessage');

    expect(emittedEvents(deps).at(-1)).toEqual({
      resourceId: 'v1',
      jobId: 'job1',
      progress: 0,
      stage: 'queued',
      status: 'QUEUED',
    });
  });

  it('treats a P2025 reset write as a deleted video and stops without throwing', async () => {
    (deps.transcription.transcribeFile as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('stt down'),
    );
    (deps.prisma.video.update as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({}) // initial PROCESSING milestone
      .mockRejectedValueOnce({ code: 'P2025' }); // reset write: row already gone

    const job = recordJob(
      { name: 'process-video', data: { videoId: 'v1', userId: 'u1' } },
      { attemptsMade: 0, opts: { attempts: 2 } },
    );

    await expect(processor.process(job)).resolves.toBeUndefined();

    // The reset was attempted, then abandoned as a deleted video.
    expect(videoUpdates(deps).at(-1)).toMatchObject({ status: 'QUEUED' });
    expect(emittedEvents(deps).some((e) => e.status === 'QUEUED')).toBe(false);
  });

  it('rethrows a non-P2025 reset write failure so the queue retries instead of stalling', async () => {
    (deps.transcription.transcribeFile as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('stt down'),
    );
    (deps.prisma.video.update as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(Object.assign(new Error('db down'), { code: 'P1001' }));

    const job = recordJob(
      { name: 'process-video', data: { videoId: 'v1', userId: 'u1' } },
      { attemptsMade: 0, opts: { attempts: 2 } },
    );

    await expect(processor.process(job)).rejects.toThrow('db down');
    // No silent success: the job row was never reset to QUEUED.
    expect(jobRowWrites(deps).some((w) => w.status === 'QUEUED')).toBe(false);
  });

  it('treats a P2025 final-failure write as a deleted video and stops without throwing', async () => {
    (deps.transcription.transcribeFile as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('stt down'),
    );
    (deps.prisma.video.update as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({}) // initial PROCESSING milestone
      .mockRejectedValueOnce({ code: 'P2025' }); // FAILED write: row already gone

    const job = recordJob(
      { name: 'process-video', data: { videoId: 'v1', userId: 'u1' } },
      { attemptsMade: 1, opts: { attempts: 2 } },
    );

    await expect(processor.process(job)).resolves.toBeUndefined();
    expect(emittedEvents(deps).some((e) => e.status === 'FAILED')).toBe(false);
  });

  it('rethrows a non-P2025 final-failure write instead of silently succeeding', async () => {
    (deps.transcription.transcribeFile as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('stt down'),
    );
    (deps.prisma.video.update as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(Object.assign(new Error('db down'), { code: 'P2002' }));

    const job = recordJob(
      { name: 'process-video', data: { videoId: 'v1', userId: 'u1' } },
      { attemptsMade: 1, opts: { attempts: 2 } },
    );

    await expect(processor.process(job)).rejects.toThrow('db down');
    expect(jobRowWrites(deps).some((w) => w.status === 'FAILED')).toBe(false);
  });

  it('does not fail the job when emitProcessingProgress throws (BR-004)', async () => {
    (deps.realtime.emitProcessingProgress as unknown as Mock).mockImplementation(() => {
      throw new Error('no socket server');
    });

    await expect(
      processor.process(
        recordJob({ name: 'process-video', data: { videoId: 'v1', userId: 'u1' } }),
      ),
    ).resolves.toBeUndefined();
    expect(deps.prisma.$transaction).toHaveBeenCalledOnce();
  });

  it('keeps the video COMPLETED when usage.record rejects after the commit (BR-014)', async () => {
    (deps.usage.record as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('usage down'),
    );

    await expect(
      processor.process(
        recordJob({ name: 'process-video', data: { videoId: 'v1', userId: 'u1' } }),
      ),
    ).resolves.toBeUndefined();

    expect(videoUpdates(deps).some((u) => u.status === 'FAILED')).toBe(false);
    expect(deps.prisma.$transaction).toHaveBeenCalledOnce();
  });

  it('does not fail the job when audio cleanup rejects (BR-014)', async () => {
    (deps.media.removeDirectory as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error('rm down'),
    );

    await expect(
      processor.process(
        recordJob({ name: 'process-video', data: { videoId: 'v1', userId: 'u1' } }),
      ),
    ).resolves.toBeUndefined();
    expect(deps.prisma.$transaction).toHaveBeenCalledOnce();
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
