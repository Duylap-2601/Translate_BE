import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';

import type {
  AiProvider,
  ChatMessage,
  CompleteOptions,
  SpeechOptions,
  TranscribeOptions,
  TranscriptionResult,
} from './ai-provider.interface.js';

/**
 * Works with any OpenAI-compatible endpoint. Pick the backend via AI_PROVIDER
 * / AI_BASE_URL in the environment; no code change needed to switch.
 */
export class OpenAiCompatibleProvider implements AiProvider {
  private readonly logger = new Logger(OpenAiCompatibleProvider.name);
  private readonly client: OpenAI | null;
  private readonly provider: string;

  constructor(private readonly config: ConfigService) {
    const provider = config.get<string>('ai.provider') ?? 'openai';
    const apiKey = config.get<string>('ai.apiKey');
    const baseUrl = config.get<string>('ai.baseUrl');
    this.provider = provider;

    // Ollama / LocalAI / custom self-hosted servers may not require an API key.
    const keyless =
      provider === 'ollama' || provider === 'localai' || provider === 'custom';

    if (apiKey || keyless) {
      this.client = new OpenAI({
        apiKey: apiKey || 'not-needed',
        ...(baseUrl ? { baseURL: baseUrl } : {}),
      });
    } else {
      this.client = null;
    }

    if (!this.client) {
      this.logger.warn(
        `AI provider "${provider}" has no API key configured. AI features will fail until AI_API_KEY is set.`,
      );
    }
  }

  private requireClient(): OpenAI {
    if (!this.client) {
      throw new Error(
        `AI provider "${this.provider}" is not configured (missing AI_API_KEY)`,
      );
    }
    return this.client;
  }

  private requireModel(value: string | undefined, feature: string): string {
    if (!value) {
      throw new Error(
        `Provider "${this.provider}" has no ${feature} model configured. Set AI_${feature.toUpperCase()}_MODEL.`,
      );
    }
    return value;
  }

  async transcribe(options: TranscribeOptions): Promise<TranscriptionResult> {
    const client = this.requireClient();
    const model = this.requireModel(
      options.model ?? this.config.get<string>('ai.transcriptionModel'),
      'transcription',
    );

    const file = new File([new Uint8Array(options.audio)], options.filename, {
      type: 'audio/mpeg',
    });

    const response = await client.audio.transcriptions.create({
      file,
      model,
      language: options.language,
      response_format: 'verbose_json',
    });

    const segments = (response.segments ?? []).map((segment) => ({
      startMs: Math.round(segment.start * 1000),
      endMs: Math.round(segment.end * 1000),
      text: segment.text.trim(),
    }));

    return {
      text: response.text.trim(),
      durationMs:
        response.duration !== undefined
          ? Math.round(response.duration * 1000)
          : undefined,
      segments,
    };
  }

  async complete(
    messages: ChatMessage[],
    model: string,
    options: CompleteOptions = {},
  ): Promise<string> {
    const client = this.requireClient();
    const response = await client.chat.completions.create({
      model,
      messages,
      temperature: options.temperature ?? 0.2,
      ...(options.responseFormat === 'json_object'
        ? { response_format: { type: 'json_object' } }
        : {}),
    });

    return response.choices[0]?.message?.content?.trim() ?? '';
  }

  async synthesizeSpeech(
    text: string,
    options: SpeechOptions = {},
  ): Promise<Buffer> {
    const client = this.requireClient();
    const model = this.requireModel(
      options.model ?? this.config.get<string>('ai.ttsModel'),
      'tts',
    );
    const voice =
      options.voice ?? this.config.get<string>('ai.ttsVoice') ?? 'alloy';

    const response = await client.audio.speech.create({
      model,
      voice: voice as 'alloy',
      input: text,
      response_format: 'mp3',
    });

    return Buffer.from(await response.arrayBuffer());
  }
}
