import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AI_PROVIDER } from './ai-provider.interface.js';
import { OpenAiCompatibleProvider } from './openai-compatible.provider.js';

@Global()
@Module({
  providers: [
    {
      provide: AI_PROVIDER,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        new OpenAiCompatibleProvider(config),
    },
  ],
  exports: [AI_PROVIDER],
})
export class AiModule {}
