import { z } from 'zod';

import { isTrustProxyValue } from '../common/trust-proxy.js';

const envSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development'),
  APP_NAME: z.string().default('LinguaFlow AI'),

  API_PORT: z.coerce.number().int().positive().default(3000),
  PORT: z.coerce.number().int().positive().optional(),
  API_URL: z.string().url().default('http://localhost:3000'),
  WEB_URL: z.string().url().default('http://localhost:5173'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),

  // Express `trust proxy`: false (default) ignores X-Forwarded-For, a hop
  // count trusts that many proxies, or an IP/CIDR (comma list) names them.
  TRUST_PROXY: z
    .string()
    .optional()
    .refine((value) => isTrustProxyValue(value), {
      message:
        'TRUST_PROXY must be false, true, a hop count, or an IP/CIDR (comma list)',
    }),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),

  REDIS_HOST: z.string().default('localhost'),
  REDIS_PORT: z.coerce.number().int().positive().default(6379),
  REDIS_PASSWORD: z.string().optional(),
  REDIS_URL: z.string().optional(),

  JWT_ACCESS_SECRET: z
    .string()
    .min(16, 'JWT_ACCESS_SECRET must be at least 16 characters'),
  JWT_REFRESH_SECRET: z
    .string()
    .min(16, 'JWT_REFRESH_SECRET must be at least 16 characters'),
  JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
  JWT_EXTENSION_EXPIRES_IN: z.string().default('30d'),

  // Google Sign-In (Google Identity Services ID token). Leave empty to disable.
  GOOGLE_CLIENT_ID: z.string().optional(),

  // AI provider (any OpenAI-compatible backend). OPENAI_* kept for compat.
  AI_PROVIDER: z
    .enum(['openai', 'groq', 'openrouter', 'ollama', 'localai', 'custom'])
    .default('openai'),
  AI_API_KEY: z.string().optional(),
  AI_BASE_URL: z.string().optional(),
  AI_TRANSCRIPTION_MODEL: z.string().optional(),
  AI_TRANSLATION_MODEL: z.string().optional(),
  // Optional low-latency model for live streaming translation only.
  AI_LIVE_TRANSLATION_MODEL: z.string().optional(),
  AI_TEXT_API_KEY: z.string().optional(),
  AI_TEXT_BASE_URL: z.string().optional(),
  // Optional live-only endpoint for speculative live translation (BR-012).
  // Falls back to AI_TEXT_*, then the main provider; batch/video unaffected.
  AI_LIVE_TEXT_API_KEY: z.string().optional(),
  AI_LIVE_TEXT_BASE_URL: z.string().optional(),
  AI_TTS_MODEL: z.string().optional(),
  AI_TTS_VOICE: z.string().optional(),
  AI_REALTIME_TRANSCRIPTION_MODEL: z.string().optional(),

  // Streaming STT (Deepgram live WebSocket). Leave empty to keep chunked Whisper fallback.
  DEEPGRAM_API_KEY: z.string().optional(),
  DEEPGRAM_MODEL: z.string().default('nova-3'),

  OPENAI_API_KEY: z.string().optional(),
  OPENAI_TRANSCRIPTION_MODEL: z.string().optional(),
  OPENAI_REALTIME_TRANSCRIPTION_MODEL: z.string().optional(),
  OPENAI_TTS_MODEL: z.string().optional(),
  OPENAI_TRANSLATION_MODEL: z.string().optional(),

  MAX_VIDEO_SIZE_MB: z.coerce.number().int().positive().default(500),
  MAX_AUDIO_SIZE_MB: z.coerce.number().int().positive().default(20),
  UPLOAD_DIR: z.string().default('./uploads'),

  // Storage: local disk or any S3-compatible object store (R2, MinIO, B2, S3).
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  S3_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().default('linguaflow'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: z
    .string()
    .optional()
    .transform((value) => value === 'true'),
  /** Size of each part in a browser direct-to-bucket upload (min 5 MB). */
  S3_MULTIPART_PART_SIZE_MB: z.coerce.number().int().min(5).max(64).default(8),
  /** TTL for presigned PUT/GET URLs, in seconds (S3 max is 604800). */
  S3_PRESIGN_EXPIRES_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .max(604800)
    .default(3600),
});

export type Env = z.infer<typeof envSchema>;

export function validateEnv(config: Record<string, unknown>): Env {
  const parsed = envSchema.safeParse(config);

  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment variables:\n${issues}`);
  }

  return parsed.data;
}
