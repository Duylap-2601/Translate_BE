import { describe, expect, it } from 'vitest';
import { validateEnv } from './env.validation.js';
import configuration from './configuration.js';

const baseEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://user:pass@localhost:5433/db',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
};

describe('validateEnv', () => {
  it('accepts a valid environment and applies defaults', () => {
    const env = validateEnv(baseEnv);

    expect(env.API_PORT).toBe(3000);
    expect(env.REDIS_PORT).toBe(6379);
    expect(env.JWT_ACCESS_EXPIRES_IN).toBe('15m');
    expect(env.MAX_VIDEO_SIZE_MB).toBe(500);
  });

  it('coerces numeric strings', () => {
    const env = validateEnv({ ...baseEnv, API_PORT: '4000', PORT: '10000' });
    expect(env.API_PORT).toBe(4000);
    expect(env.PORT).toBe(10000);
  });

  it('throws when DATABASE_URL is missing', () => {
    const { DATABASE_URL: _omit, ...withoutDb } = baseEnv;
    expect(() => validateEnv(withoutDb)).toThrow(/DATABASE_URL/);
  });

  it('throws when JWT secrets are too short', () => {
    expect(() =>
      validateEnv({ ...baseEnv, JWT_ACCESS_SECRET: 'short' }),
    ).toThrow(/JWT_ACCESS_SECRET/);
  });
});

describe('AI_LIVE_TRANSLATION_MODEL (BR-012, TC-011)', () => {
  const restore = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };

  it('accepts the optional live model', () => {
    const env = validateEnv({
      ...baseEnv,
      AI_LIVE_TRANSLATION_MODEL: 'llama-3.1-8b-instant',
    });
    expect(env.AI_LIVE_TRANSLATION_MODEL).toBe('llama-3.1-8b-instant');
  });

  it('falls back to the translation model in the app config', () => {
    const saved = {
      CORS_ORIGIN: process.env.CORS_ORIGIN,
      AI_PROVIDER: process.env.AI_PROVIDER,
      AI_TRANSLATION_MODEL: process.env.AI_TRANSLATION_MODEL,
      AI_LIVE_TRANSLATION_MODEL: process.env.AI_LIVE_TRANSLATION_MODEL,
    };
    try {
      process.env.CORS_ORIGIN = 'http://localhost:5173';
      process.env.AI_PROVIDER = 'groq';
      process.env.AI_TRANSLATION_MODEL = 'batch-x';
      delete process.env.AI_LIVE_TRANSLATION_MODEL;
      expect(configuration().ai.liveTranslationModel).toBe('batch-x');

      process.env.AI_LIVE_TRANSLATION_MODEL = 'live-y';
      expect(configuration().ai.liveTranslationModel).toBe('live-y');
    } finally {
      restore('CORS_ORIGIN', saved.CORS_ORIGIN);
      restore('AI_PROVIDER', saved.AI_PROVIDER);
      restore('AI_TRANSLATION_MODEL', saved.AI_TRANSLATION_MODEL);
      restore('AI_LIVE_TRANSLATION_MODEL', saved.AI_LIVE_TRANSLATION_MODEL);
    }
  });
});
