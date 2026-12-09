import type { Env } from './env.validation.js';
import {
  AI_PROVIDER_DEFAULTS,
  type AiProviderName,
} from './ai-providers.js';
import { parseTrustProxy } from '../common/trust-proxy.js';

export interface AppConfig {
  env: Env;
  app: {
    name: string;
    port: number;
    apiUrl: string;
    webUrl: string;
    corsOrigins: string[];
    trustProxy: boolean | number | string;
  };
  database: {
    url: string;
  };
  redis: {
    host: string;
    port: number;
    password?: string;
    url: string;
  };
  jwt: {
    accessSecret: string;
    refreshSecret: string;
    accessExpiresIn: string;
    refreshExpiresIn: string;
    extensionExpiresIn: string;
  };
  google: {
    clientId?: string;
  };
  ai: {
    provider: AiProviderName;
    apiKey?: string;
    baseUrl?: string;
    transcriptionModel: string;
    translationModel: string;
    /** Live streaming model; defaults to `translationModel` (BR-012). */
    liveTranslationModel: string;
    textApiKey?: string;
    textBaseUrl?: string;
    /** Live-only endpoint for speculative live translation (BR-012). */
    liveTextApiKey?: string;
    liveTextBaseUrl?: string;
    ttsModel: string;
    ttsVoice: string;
    realtimeTranscriptionModel?: string;
  };
  deepgram: {
    apiKey?: string;
    model: string;
  };
  storage: {
    driver: 'local' | 's3';
    uploadDir: string;
    maxVideoSizeMb: number;
    maxAudioSizeMb: number;
    multipartPartSizeMb: number;
  };
  s3: {
    endpoint?: string;
    region: string;
    bucket: string;
    accessKey?: string;
    secretKey?: string;
    forcePathStyle: boolean;
    presignExpiresSeconds: number;
  };
}

export function buildRedisUrl(env: Env): string {
  if (env.REDIS_URL) {
    return env.REDIS_URL;
  }
  const auth = env.REDIS_PASSWORD ? `:${encodeURIComponent(env.REDIS_PASSWORD)}@` : '';
  return `redis://${auth}${env.REDIS_HOST}:${env.REDIS_PORT}`;
}

export default (): AppConfig => {
  const env = process.env as unknown as Env;
  const provider = (env.AI_PROVIDER ?? 'openai') as AiProviderName;
  const defaults = AI_PROVIDER_DEFAULTS[provider];

  return {
    env,
    app: {
      name: env.APP_NAME,
      port: env.PORT ?? env.API_PORT,
      apiUrl: env.API_URL,
      webUrl: env.WEB_URL,
      corsOrigins: env.CORS_ORIGIN.split(',').map((origin) => origin.trim()),
      trustProxy: parseTrustProxy(env.TRUST_PROXY),
    },
    database: {
      url: env.DATABASE_URL,
    },
    redis: {
      host: env.REDIS_HOST,
      port: env.REDIS_PORT,
      password: env.REDIS_PASSWORD,
      url: buildRedisUrl(env),
    },
    jwt: {
      accessSecret: env.JWT_ACCESS_SECRET,
      refreshSecret: env.JWT_REFRESH_SECRET,
      accessExpiresIn: env.JWT_ACCESS_EXPIRES_IN,
      refreshExpiresIn: env.JWT_REFRESH_EXPIRES_IN,
      extensionExpiresIn: env.JWT_EXTENSION_EXPIRES_IN,
    },
    google: {
      clientId: env.GOOGLE_CLIENT_ID || undefined,
    },
    ai: {
      provider,
      // Prefer AI_API_KEY, fall back to legacy OPENAI_API_KEY.
      apiKey: env.AI_API_KEY || env.OPENAI_API_KEY || undefined,
      baseUrl: env.AI_BASE_URL || defaults.baseUrl,
      transcriptionModel:
        env.AI_TRANSCRIPTION_MODEL ||
        env.OPENAI_TRANSCRIPTION_MODEL ||
        defaults.transcriptionModel,
      translationModel:
        env.AI_TRANSLATION_MODEL ||
        env.OPENAI_TRANSLATION_MODEL ||
        defaults.translationModel,
      liveTranslationModel:
        env.AI_LIVE_TRANSLATION_MODEL ||
        env.AI_TRANSLATION_MODEL ||
        env.OPENAI_TRANSLATION_MODEL ||
        defaults.translationModel,
      textApiKey: env.AI_TEXT_API_KEY || undefined,
      textBaseUrl: env.AI_TEXT_BASE_URL || undefined,
      liveTextApiKey: env.AI_LIVE_TEXT_API_KEY || undefined,
      liveTextBaseUrl: env.AI_LIVE_TEXT_BASE_URL || undefined,
      ttsModel: env.AI_TTS_MODEL || env.OPENAI_TTS_MODEL || defaults.ttsModel,
      ttsVoice: env.AI_TTS_VOICE || defaults.ttsVoice,
      realtimeTranscriptionModel:
        env.AI_REALTIME_TRANSCRIPTION_MODEL ||
        env.OPENAI_REALTIME_TRANSCRIPTION_MODEL ||
        undefined,
    },
    deepgram: {
      apiKey: env.DEEPGRAM_API_KEY || undefined,
      model: env.DEEPGRAM_MODEL || 'nova-3',
    },
    storage: {
      driver: env.STORAGE_DRIVER ?? 'local',
      uploadDir: env.UPLOAD_DIR,
      maxVideoSizeMb: env.MAX_VIDEO_SIZE_MB,
      maxAudioSizeMb: env.MAX_AUDIO_SIZE_MB,
      multipartPartSizeMb: env.S3_MULTIPART_PART_SIZE_MB,
    },
    s3: {
      endpoint: env.S3_ENDPOINT || undefined,
      region: env.S3_REGION,
      bucket: env.S3_BUCKET,
      accessKey: env.S3_ACCESS_KEY || undefined,
      secretKey: env.S3_SECRET_KEY || undefined,
      forcePathStyle: env.S3_FORCE_PATH_STYLE ?? Boolean(env.S3_ENDPOINT),
      presignExpiresSeconds: env.S3_PRESIGN_EXPIRES_SECONDS,
    },
  };
};
