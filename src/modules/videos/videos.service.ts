import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { PrismaService } from '../../database/prisma.service.js';
import { STORAGE_SERVICE, type StorageService } from '../storage/storage.interface.js';
import { MediaService } from '../media/media.service.js';
import { QueueService } from '../../queue/queue.service.js';

import type { CreateVideoDto } from './dto/create-video.dto.js';
import type { ListVideosQueryDto } from './dto/list-videos-query.dto.js';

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
  createdAt: Date;
  updatedAt: Date;
  segments?: VideoSegmentView[];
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
};

@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);
  private readonly maxVideoSizeMb: number;
  private readonly uploadDir: string;
  private readonly storageDriver: 'local' | 's3';

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
    private readonly media: MediaService,
    private readonly queue: QueueService,
    config: ConfigService,
  ) {
    this.maxVideoSizeMb = config.get<number>('storage.maxVideoSizeMb') ?? 500;
    this.uploadDir = config.get<string>('storage.uploadDir') ?? './uploads';
    this.storageDriver = config.get<'local' | 's3'>('storage.driver') ?? 'local';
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
    await this.storage.save(videoKey, await readFile(file.path));
    await this.media.removeFile(file.path);

    const title =
      dto.title?.trim() || this.stripExtension(file.originalname);

    const video = await this.prisma.video.create({
      data: {
        userId,
        title,
        originalFileKey: videoKey,
        durationMs: probe.durationMs || null,
        fileSize: BigInt(file.size),
        sourceLanguage:
          dto.sourceLanguage && dto.sourceLanguage !== 'auto'
            ? dto.sourceLanguage
            : null,
        targetLanguage: dto.targetLanguage,
        status: 'QUEUED',
      },
    });

    await this.prisma.processingJob.create({
      data: {
        userId,
        resourceType: 'VIDEO',
        resourceId: video.id,
        jobType: 'VIDEO_PROCESSING',
        status: 'QUEUED',
      },
    });

    await this.queue.enqueueVideoProcessing({ videoId: video.id, userId });

    this.logger.log(`Queued video ${video.id} for user ${userId}`);
    return this.toDetail(video);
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

    return {
      items: items.map((item) => this.toDetail(item)),
      total,
      limit,
      offset,
    };
  }

  async getById(userId: string, videoId: string): Promise<VideoDetail> {
    await this.assertOwnership(userId, videoId);

    const video = await this.prisma.video.findUniqueOrThrow({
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
      },
    });

    return this.toDetail(video);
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

  private toDetail(video: VideoRow): VideoDetail {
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
      createdAt: video.createdAt,
      updatedAt: video.updatedAt,
      segments: video.segments,
    };
  }
}
