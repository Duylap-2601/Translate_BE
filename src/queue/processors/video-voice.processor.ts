import { Inject, Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';

import { PrismaService } from '../../database/prisma.service.js';
import {
  STORAGE_SERVICE,
  type StorageService,
} from '../../modules/storage/storage.interface.js';
import { TextToSpeechService } from '../../modules/text-to-speech/text-to-speech.service.js';
import { UsageService } from '../../modules/usage/usage.service.js';
import { QUEUE_NAMES, type VideoVoiceJobData } from '../queue.constants.js';

@Processor(QUEUE_NAMES.videoVoice)
export class VideoVoiceProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoVoiceProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
    private readonly tts: TextToSpeechService,
    private readonly usage: UsageService,
  ) {
    super();
  }

  async process(job: Job<VideoVoiceJobData>): Promise<void> {
    if (job.name !== 'generate-voice') {
      return;
    }

    const { videoId, userId } = job.data;

    const video = await this.prisma.video.findUnique({
      where: { id: videoId },
      include: { segments: { orderBy: { startMs: 'asc' } } },
    });

    if (!video) {
      this.logger.warn(`Video ${videoId} not found; skipping voice job`);
      return;
    }

    try {
      await this.prisma.video.update({
        where: { id: videoId },
        data: { voiceStatus: 'PROCESSING' },
      });

      const text = video.segments
        .map((segment) => segment.translatedText ?? '')
        .filter((line) => line.trim().length > 0)
        .join('\n');

      if (!text) {
        throw new Error('No translated text available to synthesize');
      }

      const { audio, model, chars } = await this.tts.synthesize(text);
      const key = `videos/${userId}/${videoId}/voice.mp3`;
      await this.storage.save(key, audio);

      await this.prisma.video.update({
        where: { id: videoId },
        data: { voiceStatus: 'COMPLETED', voiceAudioKey: key },
      });

      await this.usage.record({
        userId,
        kind: 'TEXT_TO_SPEECH',
        model,
        inputUnits: chars,
        resourceType: 'VIDEO',
        resourceId: videoId,
      });

      this.logger.log(`Voice generated for video ${videoId}`);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown TTS error';
      this.logger.error(`Voice generation failed for ${videoId}: ${message}`);

      await this.prisma.video.update({
        where: { id: videoId },
        data: { voiceStatus: 'FAILED', errorMessage: message.slice(0, 1000) },
      });

      throw error;
    }
  }
}
