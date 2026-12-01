import { Module } from '@nestjs/common';
import { TextToSpeechService } from './text-to-speech.service.js';

@Module({
  providers: [TextToSpeechService],
  exports: [TextToSpeechService],
})
export class TextToSpeechModule {}
