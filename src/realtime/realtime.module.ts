import { Global, Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { TranscriptionModule } from '../modules/transcription/transcription.module.js';
import { TranslationModule } from '../modules/translation/translation.module.js';
import { RealtimeGateway } from './gateways/realtime.gateway.js';
import { DeepgramStreamService } from './deepgram-stream.service.js';

@Global()
@Module({
  imports: [JwtModule.register({}), TranscriptionModule, TranslationModule],
  providers: [RealtimeGateway, DeepgramStreamService],
  exports: [RealtimeGateway],
})
export class RealtimeModule {}
