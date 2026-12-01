import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

import { MediaModule } from '../modules/media/media.module.js';
import { SummariesModule } from '../modules/summaries/summaries.module.js';
import { TextToSpeechModule } from '../modules/text-to-speech/text-to-speech.module.js';
import { TranscriptionModule } from '../modules/transcription/transcription.module.js';
import { TranslationModule } from '../modules/translation/translation.module.js';

import { QUEUE_NAMES } from './queue.constants.js';
import { QueueService } from './queue.service.js';
import { VideoProcessingProcessor } from './processors/video-processing.processor.js';
import { VideoVoiceProcessor } from './processors/video-voice.processor.js';
import { MeetingSummaryProcessor } from './processors/meeting-summary.processor.js';

@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        connection: {
          host: config.get<string>('redis.host') ?? 'localhost',
          port: config.get<number>('redis.port') ?? 6379,
          password: config.get<string>('redis.password') || undefined,
        },
      }),
    }),
    BullModule.registerQueue(
      { name: QUEUE_NAMES.videoProcessing },
      { name: QUEUE_NAMES.videoVoice },
      { name: QUEUE_NAMES.meetingSummary },
    ),
    MediaModule,
    TranscriptionModule,
    TranslationModule,
    TextToSpeechModule,
    SummariesModule,
  ],
  providers: [
    QueueService,
    VideoProcessingProcessor,
    VideoVoiceProcessor,
    MeetingSummaryProcessor,
  ],
  exports: [QueueService],
})
export class QueueModule {}
