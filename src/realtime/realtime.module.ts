import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { TranscriptionModule } from '../modules/transcription/transcription.module.js';
import { TranslationModule } from '../modules/translation/translation.module.js';
import { RealtimeGateway } from './gateways/realtime.gateway.js';
import { ProcessingProgressBus } from './processing-progress.bus.js';
import { DeepgramStreamService } from './deepgram-stream.service.js';

@Global()
@Module({
  imports: [JwtModule.register({}), TranscriptionModule, TranslationModule],
  providers: [RealtimeGateway, DeepgramStreamService, ProcessingProgressBus],
  exports: [RealtimeGateway, ProcessingProgressBus],
})
export class RealtimeModule {}
