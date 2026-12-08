import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';

import configuration from './config/configuration.js';
import { validateEnv } from './config/env.validation.js';
import { DatabaseModule } from './database/database.module.js';
import { GlobalJwtGuard } from './common/guards/global-jwt.guard.js';
import { HttpThrottlerGuard } from './common/http-throttler.guard.js';

import { AuthModule } from './modules/auth/auth.module.js';
import { UsersModule } from './modules/users/users.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { StorageModule } from './modules/storage/storage.module.js';
import { VideosModule } from './modules/videos/videos.module.js';
import { MeetingsModule } from './modules/meetings/meetings.module.js';
import { MediaModule } from './modules/media/media.module.js';
import { TranscriptionModule } from './modules/transcription/transcription.module.js';
import { TranslationModule } from './modules/translation/translation.module.js';
import { TextToSpeechModule } from './modules/text-to-speech/text-to-speech.module.js';
import { SummariesModule } from './modules/summaries/summaries.module.js';
import { UsageModule } from './modules/usage/usage.module.js';

import { AiModule } from './providers/ai/ai.module.js';
import { QueueModule } from './queue/queue.module.js';
import { RealtimeModule } from './realtime/realtime.module.js';
import { createObserveModule } from '@nestjs/observe';

export const { ObserveModule, ObserveInstrument } = createObserveModule();

@Module({
  imports: [
    ObserveModule.forRoot({
      appKey: process.env.OBSERVE_APP_KEY,
      appSecret: process.env.OBSERVE_APP_SECRET,
      serviceId: 'linguaflow-api',
    }),
    ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
      load: [configuration],
      validate: validateEnv,
    }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }]),
    DatabaseModule,
    StorageModule,
    AiModule,
    RealtimeModule,
    QueueModule,
    AuthModule,
    UsersModule,
    HealthModule,
    VideosModule,
    MeetingsModule,
    MediaModule,
    TranscriptionModule,
    TranslationModule,
    TextToSpeechModule,
    SummariesModule,
    UsageModule,
  ],
  providers: [
    {
      provide: APP_GUARD,
      useClass: GlobalJwtGuard,
    },
    // Rate limiting runs after authentication so overloaded clients, not
    // shared deployment buckets, are throttled first. It is HTTP-only: global
    // guards also run for WebSocket handlers, where the throttler has no
    // per-client key.
    {
      provide: APP_GUARD,
      useClass: HttpThrottlerGuard,
    },
  ],
})
export class AppModule {}
