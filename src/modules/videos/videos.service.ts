import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  PayloadTooLargeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { Readable } from 'node:stream';

import { PrismaService } from '../../database/prisma.service.js';
import {
  STORAGE_SERVICE,
  type StorageService,
  type StorageStreamResult,
} from '../storage/storage.interface.js';
import { MediaService } from '../media/media.service.js';
import { SummariesService } from '../summaries/summaries.service.js';
import { UsageService } from '../usage/usage.service.js';
import { QueueService } from '../../queue/queue.service.js';
import {
  deriveProcessingStage,
  sanitizeErrorMessage,
  type ProcessingErrorCode,
  type ProcessingStage,
} from '../../queue/processing-stage.js';

import type { CreateVideoDto } from './dto/create-video.dto.js';
import type { ListVideosQueryDto } from './dto/list-videos-query.dto.js';
import type {
  AbortMultipartUploadDto,
  CompleteMultipartUploadDto,
  InitMultipartUploadDto,
  PresignUploadPartDto,
} from './dto/multipart-upload.dto.js';

const ALLOWED_EXTENSIONS = [
  '.mp4',
  '.mov',
  '.mkv',
  '.webm',
  '.avi',
  '.m4v',
  '.mp3',
  '.wav',
  '.m4a',
];

export interface VideoSegmentView {
  id: string;
  startMs: number | null;
  endMs: number | null;
  sourceText: string;
  translatedText: string | null;
  speakerId: string | null;
}

const VIDEO_MIME_TYPES: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
};

const BYTES_PER_MB = 1024 * 1024;

type MultipartStorage = StorageService & {
  createMultipartUpload: NonNullable<StorageService['createMultipartUpload']>;
  presignUploadPart: NonNullable<StorageService['presignUploadPart']>;
  completeMultipartUpload: NonNullable<StorageService['completeMultipartUpload']>;
  abortMultipartUpload: NonNullable<StorageService['abortMultipartUpload']>;
  headObject: NonNullable<StorageService['headObject']>;
  presignGet: NonNullable<StorageService['presignGet']>;
};

export interface VideoSummaryView {
  id: string;
  videoId: string;
  overview: string;
  keyPoints: string[];
  createdAt: Date;
  updatedAt: Date;
}

export interface VideoDetail {
  id: string;
  userId: string;
  title: string;
  durationMs: number | null;
  fileSize: string | null;
  sourceLanguage: string | null;
  targetLanguage: string;
  status: string;
  errorMessage: string | null;
  voiceStatus: string | null;
  voiceAudioKey: string | null;
  progress: number | null;
  stage: ProcessingStage | null;
  jobStatus: 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | null;
  errorCode: ProcessingErrorCode | null;
  progressUpdatedAt: string | null;
  createdAt: Date;
  updatedAt: Date;
  segments?: VideoSegmentView[];
  summary?: VideoSummaryView | null;
}

type VideoRow = {
  id: string;
  userId: string;
  title: string;
  durationMs: number | null;
  fileSize: bigint | null;
  sourceLanguage: string | null;
  targetLanguage: string;
  status: string;
  errorMessage: string | null;
  voiceStatus: string | null;
  voiceAudioKey: string | null;
  createdAt: Date;
  updatedAt: Date;
  segments?: VideoSegmentView[];
  summary?: {
    id: string;
    videoId: string;
    overview: string;
    keyPoints: unknown;
    createdAt: Date;
    updatedAt: Date;
  } | null;
};

type ProcessingJobSummary = {
  progress: number;
  status: 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  errorCode: string | null;
  updatedAt: Date;
};

@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);
  private readonly maxVideoSizeMb: number;
  private readonly uploadDir: string;
  private readonly storageDriver: 'local' | 's3';
  private readonly multipartPartSizeBytes: number;
  private readonly presignExpiresSeconds: number;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
    private readonly media: MediaService,
    private readonly queue: QueueService,
    config: ConfigService,
    @Optional() private readonly summaries?: SummariesService,
    @Optional() private readonly usage?: UsageService,
  ) {
    this.maxVideoSizeMb = config.get<number>('storage.maxVideoSizeMb') ?? 500;
    this.uploadDir = config.get<string>('storage.uploadDir') ?? './uploads';
    this.storageDriver = config.get<'local' | 's3'>('storage.driver') ?? 'local';
    this.multipartPartSizeBytes =
      (config.get<number>('storage.multipartPartSizeMb') ?? 8) * BYTES_PER_MB;
    this.presignExpiresSeconds =
      config.get<number>('s3.presignExpiresSeconds') ?? 3600;
  }

  async upload(
    userId: string,
    file: Express.Multer.File | undefined,
    dto: CreateVideoDto,
  ): Promise<VideoDetail> {
    if (!file) {
      throw new BadRequestException('A video file is required');
    }

    const maxBytes = this.maxVideoSizeMb * 1024 * 1024;
    if (file.size > maxBytes) {
      await this.media.removeFile(file.path);
      throw new PayloadTooLargeException(
        `File exceeds the ${this.maxVideoSizeMb} MB limit`,
      );
    }

    const ext = extname(file.originalname).toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      await this.media.removeFile(file.path);
      throw new BadRequestException(
        `Unsupported file type "${ext}". Allowed: ${ALLOWED_EXTENSIONS.join(', ')}`,
      );
    }

    // Verify the file is real media (ffprobe), not just a renamed extension.
    let probe;
    try {
      probe = await this.media.probe(file.path);
    } catch {
      await this.media.removeFile(file.path);
      throw new BadRequestException('File is not a valid media file');
    }

    if (!probe.hasAudio) {
      await this.media.removeFile(file.path);
      throw new BadRequestException('File has no audio track to transcribe');
    }

    const videoKey = `videos/${userId}/${randomUUID()}${ext}`;
    if (this.storage.saveFile) {
      await this.storage.saveFile(videoKey, file.path);
    } else {
      await this.storage.save(videoKey, await readFile(file.path));
    }
    await this.media.removeFile(file.path);

    const title =
      dto.title?.trim() || this.stripExtension(file.originalname);

    const { video, job } = await this.createQueuedVideo({
      userId,
      title,
      videoKey,
      sizeBytes: file.size,
      durationMs: probe.durationMs,
      sourceLanguage: dto.sourceLanguage,
      targetLanguage: dto.targetLanguage,
    });

    return this.toDetail(video, job);
  }

  /** Whether the configured driver can do browser direct-to-bucket uploads. */
  getUploadConfig(): { directUpload: boolean; maxFileSizeMb: number } {
    return {
      directUpload: this.supportsMultipartUploads(),
      maxFileSizeMb: this.maxVideoSizeMb,
    };
  }

  /**
   * Start a browser direct-to-bucket upload. The browser receives presigned
   * part URLs and never streams the file through the API.
   */
  async initMultipartUpload(
    userId: string,
    dto: InitMultipartUploadDto,
  ): Promise<{
    key: string;
    uploadId: string;
    partSize: number;
    expiresInSeconds: number;
    maxFileSizeMb: number;
  }> {
    const storage = this.requireMultipartStorage();
    const ext = extname(dto.filename).toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      throw new BadRequestException(
        `Unsupported file type "${ext}". Allowed: ${ALLOWED_EXTENSIONS.join(', ')}`,
      );
    }

    const maxBytes = this.maxVideoSizeMb * BYTES_PER_MB;
    if (dto.sizeBytes !== undefined && dto.sizeBytes > maxBytes) {
      throw new PayloadTooLargeException(
        `File exceeds the ${this.maxVideoSizeMb} MB limit`,
      );
    }

    const key = `videos/${userId}/${randomUUID()}${ext}`;
    const { uploadId } = await storage.createMultipartUpload(
      key,
      dto.contentType ?? VIDEO_MIME_TYPES[ext] ?? 'application/octet-stream',
    );

    return {
      key,
      uploadId,
      partSize: this.multipartPartSizeBytes,
      expiresInSeconds: this.presignExpiresSeconds,
      maxFileSizeMb: this.maxVideoSizeMb,
    };
  }

  async presignUploadPart(
    userId: string,
    dto: PresignUploadPartDto,
  ): Promise<{ partNumber: number; url: string; expiresInSeconds: number }> {
    const storage = this.requireMultipartStorage();
    this.assertUploadKey(userId, dto.key);

    const url = await storage.presignUploadPart(
      dto.key,
      dto.uploadId,
      dto.partNumber,
      this.presignExpiresSeconds,
    );

    return {
      partNumber: dto.partNumber,
      url,
      expiresInSeconds: this.presignExpiresSeconds,
    };
  }

  async completeMultipartUpload(
    userId: string,
    dto: CompleteMultipartUploadDto,
  ): Promise<VideoDetail> {
    const storage = this.requireMultipartStorage();
    this.assertUploadKey(userId, dto.key);

    const ext = extname(dto.key).toLowerCase();
    if (!ALLOWED_EXTENSIONS.includes(ext)) {
      await storage.abortMultipartUpload(dto.key, dto.uploadId).catch(() => undefined);
      throw new BadRequestException(
        `Unsupported file type "${ext}". Allowed: ${ALLOWED_EXTENSIONS.join(', ')}`,
      );
    }

    try {
      await storage.completeMultipartUpload(dto.key, dto.uploadId, dto.parts);
    } catch (error) {
      const name = (error as { name?: string })?.name;
      this.logger.warn(
        `Multipart completion failed for ${dto.key}: ${String(error)}`,
      );
      throw new BadRequestException(
        name === 'NoSuchUpload'
          ? 'Upload session is invalid or expired'
          : 'Could not complete the upload. Retry or restart it.',
      );
    }

    const head = await storage.headObject(dto.key);
    if (!head) {
      throw new BadRequestException('Uploaded object not found in storage');
    }

    const maxBytes = this.maxVideoSizeMb * BYTES_PER_MB;
    if (head.size > maxBytes) {
      await storage.remove(dto.key);
      throw new PayloadTooLargeException(
        `File exceeds the ${this.maxVideoSizeMb} MB limit`,
      );
    }

    // Direct uploads bypass the multer validation path, so re-validate here:
    // ffprobe a short-lived URL instead of downloading the whole object.
    let probe;
    try {
      const url = await storage.presignGet(
        dto.key,
        this.presignExpiresSeconds,
      );
      probe = await this.media.probe(url);
    } catch {
      await storage.remove(dto.key);
      throw new BadRequestException('File is not a valid media file');
    }

    if (!probe.hasAudio) {
      await storage.remove(dto.key);
      throw new BadRequestException('File has no audio track to transcribe');
    }

    const title = dto.title?.trim()
      || (dto.filename
        ? this.stripExtension(basename(dto.filename))
        : 'Untitled video');

    const { video, job } = await this.createQueuedVideo({
      userId,
      title,
      videoKey: dto.key,
      sizeBytes: head.size,
      durationMs: probe.durationMs,
      sourceLanguage: dto.sourceLanguage,
      targetLanguage: dto.targetLanguage,
    });

    return this.toDetail(video, job);
  }

  async abortMultipartUpload(
    userId: string,
    dto: AbortMultipartUploadDto,
  ): Promise<{ aborted: true }> {
    const storage = this.requireMultipartStorage();
    this.assertUploadKey(userId, dto.key);
    await storage.abortMultipartUpload(dto.key, dto.uploadId);
    return { aborted: true };
  }

  async list(userId: string, query: ListVideosQueryDto) {
    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;
    const where = { userId, status: query.status };

    const [items, total] = await Promise.all([
      this.prisma.video.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      this.prisma.video.count({ where }),
    ]);

    const latestJobs = await this.findLatestJobs(items.map((item) => item.id));

    return {
      items: items.map((item) => this.toDetail(item, latestJobs.get(item.id))),
      total,
      limit,
      offset,
    };
  }

  /**
   * Load the newest ProcessingJob for the listed videos in one query so list
   * rows expose the same job contract as the detail endpoint. Rows come back
   * ordered by `createdAt desc`; the map keeps the first (newest) row per
   * resource.
   */
  private async findLatestJobs(
    videoIds: string[],
  ): Promise<Map<string, ProcessingJobSummary>> {
    const latest = new Map<string, ProcessingJobSummary>();
    if (videoIds.length === 0) {
      return latest;
    }

    const jobs = await this.prisma.processingJob.findMany({
      where: { resourceType: 'VIDEO', resourceId: { in: videoIds } },
      orderBy: { createdAt: 'desc' },
      select: {
        resourceId: true,
        progress: true,
        status: true,
        errorCode: true,
        updatedAt: true,
      },
    });

    for (const job of jobs) {
      if (!latest.has(job.resourceId)) {
        latest.set(job.resourceId, {
          progress: job.progress,
          status: job.status,
          errorCode: job.errorCode,
          updatedAt: job.updatedAt,
        });
      }
    }

    return latest;
  }

  async getById(userId: string, videoId: string): Promise<VideoDetail> {
    await this.assertOwnership(userId, videoId);

    const [video, latestJob] = await Promise.all([
      this.prisma.video.findUniqueOrThrow({
        where: { id: videoId },
        include: {
          segments: {
            orderBy: { startMs: 'asc' },
            select: {
              id: true,
              startMs: true,
              endMs: true,
              sourceText: true,
              translatedText: true,
              speakerId: true,
            },
          },
          summary: true,
        },
      }),
      this.prisma.processingJob.findFirst({
        where: { resourceType: 'VIDEO', resourceId: videoId },
        orderBy: { createdAt: 'desc' },
        select: {
          progress: true,
          status: true,
          errorCode: true,
          updatedAt: true,
        },
      }),
    ]);

    return this.toDetail(video, latestJob);
  }

  async retryProcessing(userId: string, videoId: string): Promise<VideoDetail> {
    const video = await this.assertOwnership(userId, videoId);
    if (video.status === 'COMPLETED') {
      return this.getById(userId, videoId);
    }
    if (video.status !== 'FAILED') {
      throw new ConflictException('Video is still processing');
    }

    // Atomic compare-and-set: only the request that flips FAILED → QUEUED may
    // create a job, so two concurrent retries still produce exactly one run.
    const updated = await this.prisma.video.updateMany({
      where: { id: videoId, userId, status: 'FAILED' },
      data: { status: 'QUEUED', errorMessage: null },
    });
    if (updated.count === 0) {
      const current = await this.prisma.video.findFirst({
        where: { id: videoId, userId },
      });
      this.logger.warn(
        `Retry rejected for video ${videoId}: status is ${
          current?.status ?? 'missing'
        }`,
      );
      throw new ConflictException('Video is still processing');
    }

    const job = await this.prisma.processingJob.create({
      data: {
        userId,
        resourceType: 'VIDEO',
        resourceId: videoId,
        jobType: 'VIDEO_PROCESSING',
        status: 'QUEUED',
        progress: 0,
      },
    });

    try {
      await this.queue.enqueueVideoProcessing({ videoId, userId });
    } catch (error) {
      throw new Error(await this.markEnqueueFailure(videoId, job.id, error));
    }

    this.logger.log(`Re-queued video ${videoId} for user ${userId}`);
    return this.getById(userId, videoId);
  }

  async remove(userId: string, videoId: string): Promise<{ deleted: true }> {
    const video = await this.assertOwnership(userId, videoId);

    await this.prisma.video.delete({ where: { id: videoId } });
    await this.storage.remove(video.originalFileKey);
    if (video.voiceAudioKey) {
      await this.storage.remove(video.voiceAudioKey);
    }
    if (this.storageDriver === 'local') {
      await rm(join(process.cwd(), this.uploadDir, 'audio', videoId), {
        recursive: true,
        force: true,
      });
    }

    return { deleted: true };
  }

  async generateVoice(userId: string, videoId: string) {
    const video = await this.assertOwnership(userId, videoId);

    if (video.status !== 'COMPLETED') {
      throw new BadRequestException(
        'Video must finish processing before generating voice',
      );
    }

    await this.prisma.video.update({
      where: { id: videoId },
      data: { voiceStatus: 'QUEUED' },
    });
    await this.queue.enqueueVideoVoice({ videoId, userId });

    return { voiceStatus: 'QUEUED' as const };
  }

  async getVoiceFile(userId: string, videoId: string) {
    const video = await this.assertOwnership(userId, videoId);

    if (!video.voiceAudioKey) {
      throw new NotFoundException('Voice audio is not available yet');
    }

    const data = await this.storage.read(video.voiceAudioKey);
    return {
      key: video.voiceAudioKey,
      status: video.voiceStatus,
      data,
    };
  }

  async openVideoStream(
    userId: string,
    videoId: string,
    rangeHeader?: string,
  ): Promise<
    | { redirectUrl: string }
    | (StorageStreamResult & { contentType: string })
  > {
    const video = await this.assertOwnership(userId, videoId);
    const ext = extname(video.originalFileKey).toLowerCase();
    const fallbackMime = VIDEO_MIME_TYPES[ext] ?? 'video/mp4';

    // Remote storage: hand the browser a short-lived URL so video bytes never
    // flow through the API, and Range requests are served by the bucket.
    if (typeof this.storage.presignGet === 'function') {
      return {
        redirectUrl: await this.storage.presignGet(
          video.originalFileKey,
          this.presignExpiresSeconds,
        ),
      };
    }

    if (this.storage.openStream) {
      const result = await this.storage.openStream(
        video.originalFileKey,
        rangeHeader,
      );
      return {
        ...result,
        contentType: result.contentType || fallbackMime,
      };
    }

    const buffer = await this.storage.read(video.originalFileKey);
    return {
      stream: Readable.from(buffer),
      contentLength: buffer.length,
      totalSize: buffer.length,
      contentType: fallbackMime,
    };
  }

  async generateSummary(
    userId: string,
    videoId: string,
  ): Promise<VideoSummaryView> {
    if (!this.summaries) {
      throw new BadRequestException('Summary service is not available');
    }
    const video = await this.assertOwnership(userId, videoId);
    if (video.status !== 'COMPLETED') {
      throw new BadRequestException(
        'Video must finish processing before generating an overview',
      );
    }

    const segments = await this.prisma.transcriptSegment.findMany({
      where: { videoId },
      orderBy: { startMs: 'asc' },
      select: { sourceText: true, translatedText: true, speakerId: true },
    });
    if (segments.length === 0) {
      throw new BadRequestException(
        'Video has no transcript segments to summarize',
      );
    }

    const result = await this.summaries.generate(segments, {
      title: video.title,
      targetLanguage: video.targetLanguage,
      kind: 'video',
    });

    const saved = await this.prisma.videoSummary.upsert({
      where: { videoId },
      create: {
        videoId,
        overview: result.overview,
        keyPoints: result.keyPoints,
      },
      update: {
        overview: result.overview,
        keyPoints: result.keyPoints,
      },
    });

    if (this.usage) {
      await this.usage
        .record({
          userId,
          kind: 'SUMMARY',
          model: result.model,
          inputUnits: segments.reduce(
            (sum, s) => sum + (s.translatedText ?? s.sourceText).length,
            0,
          ),
          outputUnits: result.overview.length,
          resourceType: 'VIDEO',
          resourceId: videoId,
        })
        .catch(() => undefined);
    }

    return {
      id: saved.id,
      videoId: saved.videoId,
      overview: saved.overview,
      keyPoints: Array.isArray(saved.keyPoints)
        ? saved.keyPoints.filter((p): p is string => typeof p === 'string')
        : [],
      createdAt: saved.createdAt,
      updatedAt: saved.updatedAt,
    };
  }

  private async createQueuedVideo(input: {
    userId: string;
    title: string;
    videoKey: string;
    sizeBytes: number;
    durationMs: number;
    sourceLanguage?: string;
    targetLanguage: string;
  }): Promise<{ video: VideoRow; job: ProcessingJobSummary }> {
    const video = await this.prisma.video.create({
      data: {
        userId: input.userId,
        title: input.title,
        originalFileKey: input.videoKey,
        durationMs: input.durationMs || null,
        fileSize: BigInt(input.sizeBytes),
        sourceLanguage:
          input.sourceLanguage && input.sourceLanguage !== 'auto'
            ? input.sourceLanguage
            : null,
        targetLanguage: input.targetLanguage,
        status: 'QUEUED',
      },
    });

    const job = await this.prisma.processingJob.create({
      data: {
        userId: input.userId,
        resourceType: 'VIDEO',
        resourceId: video.id,
        jobType: 'VIDEO_PROCESSING',
        status: 'QUEUED',
        progress: 0,
      },
    });

    try {
      await this.queue.enqueueVideoProcessing({
        videoId: video.id,
        userId: input.userId,
      });
    } catch (error) {
      throw new Error(await this.markEnqueueFailure(video.id, job.id, error));
    }

    this.logger.log(
      `Queued video ${video.id} for user ${input.userId} (${input.videoKey})`,
    );
    return { video, job };
  }

  /**
   * BR-010: once the DB row exists, a queue failure is converted to FAILED with
   * `UNKNOWN` so the response stays truthful and the user can retry. The raw
   * queue error may carry a provider credential, so it is sanitized before it is
   * persisted and rethrown (F1).
   */
  private async markEnqueueFailure(
    videoId: string,
    jobId: string,
    error: unknown,
  ): Promise<string> {
    const errorMessage = sanitizeErrorMessage(
      error instanceof Error ? error.message : String(error),
    ).slice(0, 1000);
    await this.prisma.processingJob.update({
      where: { id: jobId },
      data: { status: 'FAILED', errorCode: 'UNKNOWN', errorMessage },
    });
    await this.prisma.video.update({
      where: { id: videoId },
      data: { status: 'FAILED', errorMessage },
    });
    return errorMessage;
  }

  private supportsMultipartUploads(): boolean {
    const storage = this.storage;
    return (
      typeof storage.createMultipartUpload === 'function' &&
      typeof storage.presignUploadPart === 'function' &&
      typeof storage.completeMultipartUpload === 'function' &&
      typeof storage.abortMultipartUpload === 'function' &&
      typeof storage.headObject === 'function' &&
      typeof storage.presignGet === 'function'
    );
  }

  private requireMultipartStorage(): MultipartStorage {
    if (!this.supportsMultipartUploads()) {
      throw new BadRequestException(
        'Direct uploads are not available with the current storage driver',
      );
    }

    return this.storage as MultipartStorage;
  }

  private assertUploadKey(userId: string, key: string): void {
    const prefix = `videos/${userId}/`;
    if (
      !key.startsWith(prefix) ||
      key.length === prefix.length ||
      key.slice(prefix.length).includes('..')
    ) {
      throw new BadRequestException('Invalid upload key');
    }
  }

  private async assertOwnership(userId: string, videoId: string) {
    const video = await this.prisma.video.findFirst({
      where: { id: videoId, userId },
    });

    if (!video) {
      throw new NotFoundException('Video not found');
    }

    return video;
  }

  private stripExtension(filename: string): string {
    const index = filename.lastIndexOf('.');
    return index > 0 ? filename.slice(0, index) : filename;
  }

  private toDetail(
    video: VideoRow,
    job?: ProcessingJobSummary | null,
  ): VideoDetail {
    return {
      id: video.id,
      userId: video.userId,
      title: video.title,
      durationMs: video.durationMs,
      fileSize: video.fileSize !== null ? video.fileSize.toString() : null,
      sourceLanguage: video.sourceLanguage,
      targetLanguage: video.targetLanguage,
      status: video.status,
      errorMessage: video.errorMessage,
      voiceStatus: video.voiceStatus,
      voiceAudioKey: video.voiceAudioKey,
      progress: job?.progress ?? null,
      stage: job ? deriveProcessingStage(job.status, job.progress) : null,
      jobStatus: job?.status ?? null,
      errorCode: (job?.errorCode as ProcessingErrorCode | null) ?? null,
      progressUpdatedAt: job ? job.updatedAt.toISOString() : null,
      createdAt: video.createdAt,
      updatedAt: video.updatedAt,
      segments: video.segments,
      ...(video.summary !== undefined
        ? {
            summary: video.summary
              ? {
                  id: video.summary.id,
                  videoId: video.summary.videoId,
                  overview: video.summary.overview,
                  keyPoints: Array.isArray(video.summary.keyPoints)
                    ? video.summary.keyPoints.filter(
                        (p): p is string => typeof p === 'string',
                      )
                    : [],
                  createdAt: video.summary.createdAt,
                  updatedAt: video.summary.updatedAt,
                }
              : null,
          }
        : {}),
    };
  }
}
