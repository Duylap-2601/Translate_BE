import { describe, expect, it } from 'vitest';
import { validateEnv } from './env.validation.js';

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
