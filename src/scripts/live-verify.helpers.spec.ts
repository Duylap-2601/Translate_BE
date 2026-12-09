import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';

import {
  CleanupRegistry,
  LiveCheckRunner,
  collectConfiguredSecrets,
  evaluateCorsHeaders,
  loadAiConfigFromEnv,
  loadStorageConfigFromEnv,
  normalizeOrigin,
  parseCliFlags,
  readStreamToBuffer,
  redactSecrets,
  sanitizeUrlOrigin,
  validateHttpRangeResponse,
} from './live-verify.helpers.js';

describe('live-verify.helpers', () => {
  it('redacts known secrets, presigned query params, auth headers, and URL credentials', () => {
    const secrets = collectConfiguredSecrets({
      S3_SECRET_KEY: 'my-super-secret-r2-key',
      AI_API_KEY: 'gsk_1234567890abcdef',
      DATABASE_URL: 'postgresql://user:secretpass@db.example.com:5432/app',
    });

    const noisy = [
      'Error with key my-super-secret-r2-key',
      'Token gsk_1234567890abcdef failed',
      'Authorization: Token dg_secret_token_999',
      '"Authorization": "AWS4-HMAC-SHA256 Credential=AKIA123/20261209/auto/s3/aws4_request, SignedHeaders=host, Signature=deadbeef"',
      'https://bucket.r2.dev/key?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=abc&X-Amz-Signature=deadbeef1234',
      'postgresql://user:secretpass@db.example.com:5432/app',
    ].join(' | ');

    const cleaned = redactSecrets(noisy, secrets);
    expect(cleaned).not.toContain('my-super-secret-r2-key');
    expect(cleaned).not.toContain('gsk_1234567890abcdef');
    expect(cleaned).not.toContain('dg_secret_token_999');
    expect(cleaned).not.toContain('AKIA123');
    expect(cleaned).not.toContain('deadbeef1234');
    expect(cleaned).not.toContain('secretpass');
    expect(cleaned).toContain('X-Amz-Signature=[redacted]');
    expect(cleaned).toContain('Authorization: [redacted]');
  });

  it('sanitizes URLs to origin only', () => {
    expect(
      sanitizeUrlOrigin('https://acc123.r2.cloudflarestorage.com/private/path?x=1'),
    ).toBe('https://acc123.r2.cloudflarestorage.com');
    expect(sanitizeUrlOrigin(undefined)).toBe('(unset)');
    expect(sanitizeUrlOrigin('not-a-url')).toBe('(invalid url)');
  });

  it('parses CLI flags and key=value pairs', () => {
    const parsed = parseCliFlags([
      '--',
      '--require-s3',
      '--only=translation,summary',
      '--cors-origin=https://app.example.com',
      'extra',
    ]);
    expect(parsed.flags.has('require-s3')).toBe(true);
    expect(parsed.values.get('only')).toBe('translation,summary');
    expect(parsed.values.get('cors-origin')).toBe('https://app.example.com');
    expect(parsed.positionals).toEqual(['extra']);
  });

  it('matches env.validation.ts for S3_FORCE_PATH_STYLE and normalizes S3_REGION and CORS origin', () => {
    const loaded = loadStorageConfigFromEnv(
      {
        STORAGE_DRIVER: 's3',
        S3_ENDPOINT: 'https://acc.r2.cloudflarestorage.com',
        S3_REGION: '   ',
        S3_BUCKET: 'my-bucket',
        S3_ACCESS_KEY: 'access123',
        S3_SECRET_KEY: 'secret456',
        WEB_URL: 'https://translate-fe.vercel.app/',
      },
      { tempUploadDir: '.tmp-storage-check-1' },
    );

    expect(loaded.driver).toBe('s3');
    expect(loaded.forcePathStyle).toBe(false);
    expect(loaded.forcePathStyleUnset).toBe(true);
    expect(loaded.region).toBe('us-east-1');
    expect(loaded.defaultCorsOrigin).toBe('https://translate-fe.vercel.app');
    expect(loaded.uploadDir).toBe('.tmp-storage-check-1');
    expect(loaded.configService.get('s3.forcePathStyle')).toBe(false);
    expect(normalizeOrigin('https://example.com/path/')).toBe('https://example.com');
  });

  it('respects explicit S3_FORCE_PATH_STYLE=true', () => {
    const loaded = loadStorageConfigFromEnv({
      STORAGE_DRIVER: 's3',
      S3_ENDPOINT: 'https://acc.r2.cloudflarestorage.com',
      S3_BUCKET: 'my-bucket',
      S3_ACCESS_KEY: 'access123',
      S3_SECRET_KEY: 'secret456',
      S3_FORCE_PATH_STYLE: 'true',
    });

    expect(loaded.forcePathStyle).toBe(true);
    expect(loaded.forcePathStyleUnset).toBe(false);
  });

  it('throws clear missing-key error for incomplete S3 env', () => {
    expect(() =>
      loadStorageConfigFromEnv({
        STORAGE_DRIVER: 's3',
        S3_BUCKET: 'my-bucket',
      }),
    ).toThrow(/S3_ACCESS_KEY, S3_SECRET_KEY/);
  });

  it('loads AI provider defaults without DATABASE_URL', () => {
    const loaded = loadAiConfigFromEnv({
      AI_PROVIDER: 'groq',
      AI_API_KEY: 'gsk_test_1234',
      DEEPGRAM_API_KEY: 'dg_test_1234',
    });

    expect(loaded.provider).toBe('groq');
    expect(loaded.transcriptionModel).toBe('whisper-large-v3-turbo');
    expect(loaded.hasApiKey).toBe(true);
    expect(loaded.deepgramConfigured).toBe(true);
    expect(loaded.deepgramModel).toBe('nova-3');
  });

  it('evaluates preflight and PUT CORS headers including Allow-Headers and ETag exposure', () => {
    const preflightOk = evaluateCorsHeaders({
      mode: 'preflight',
      expectedOrigin: 'https://translate-fe.vercel.app',
      headers: new Headers({
        'access-control-allow-origin': 'https://translate-fe.vercel.app',
        'access-control-allow-methods': 'GET, PUT, HEAD',
        'access-control-allow-headers': 'Content-Type',
      }),
    });
    expect(preflightOk.ok).toBe(true);

    const preflightMissingHeader = evaluateCorsHeaders({
      mode: 'preflight',
      expectedOrigin: 'https://translate-fe.vercel.app',
      headers: new Headers({
        'access-control-allow-origin': 'https://translate-fe.vercel.app',
        'access-control-allow-methods': 'GET, PUT, HEAD',
      }),
    });
    expect(preflightMissingHeader.ok).toBe(false);
    expect(preflightMissingHeader.reasons[0]).toContain('content-type');

    const putMissingEtag = evaluateCorsHeaders({
      mode: 'put',
      expectedOrigin: 'https://translate-fe.vercel.app',
      headers: new Headers({
        'access-control-allow-origin': 'https://translate-fe.vercel.app',
        'access-control-expose-headers': 'Content-Length',
      }),
    });
    expect(putMissingEtag.ok).toBe(false);
    expect(putMissingEtag.reasons[0]).toContain('ETag');

    const putOk = evaluateCorsHeaders({
      mode: 'put',
      expectedOrigin: 'https://translate-fe.vercel.app',
      headers: new Headers({
        'access-control-allow-origin': '*',
        'access-control-expose-headers': 'ETag, x-amz-request-id',
      }),
    });
    expect(putOk.ok).toBe(true);
  });

  it('validates HTTP 206 Range responses and reads streams', async () => {
    const full = Buffer.from('0123456789abcdef');
    const slice = full.subarray(4, 10);

    expect(() =>
      validateHttpRangeResponse({
        status: 206,
        contentRange: 'bytes 4-9/16',
        body: slice,
        expectedSlice: slice,
        start: 4,
        totalSize: 16,
      }),
    ).not.toThrow();

    expect(() =>
      validateHttpRangeResponse({
        status: 200,
        contentRange: null,
        body: full,
        expectedSlice: slice,
        start: 4,
        totalSize: 16,
      }),
    ).toThrow(/206/);

    const buffered = await readStreamToBuffer(Readable.from([slice]));
    expect(buffered.equals(slice)).toBe(true);
  });

  it('tracks runner counts and runs cleanup in LIFO order even when one fails', async () => {
    const runner = new LiveCheckRunner(['secret-token-value']);
    await runner.run('passes', async () => 'ok secret-token-value');
    runner.skip('optional', 'not configured');
    await runner.run(
      'soft-skip',
      async () => {
        throw new Error('403 terms secret-token-value');
      },
      { skipOn: (err) => (String(err).includes('403') ? String(err) : undefined) },
    );
    await runner.run('fails', async () => {
      throw new Error('boom secret-token-value');
    });
    expect(runner.hasFailures).toBe(true);
    expect(runner.summary()).toBe('passed=1 skipped=2 failed=1');

    const order: string[] = [];
    const registry = new CleanupRegistry(['secret-token-value']);
    registry.add('first', async () => {
      order.push('first');
    });
    registry.add('second-throws', async () => {
      order.push('second-throws');
      throw new Error('cleanup secret-token-value');
    });
    registry.add('third', async () => {
      order.push('third');
    });

    const ok = await registry.runAll();
    expect(ok).toBe(false);
    expect(order).toEqual(['third', 'second-throws', 'first']);
  });

  it('awaits an in-flight CleanupRegistry.runAll() instead of returning early', async () => {
    const registry = new CleanupRegistry();
    let finished = false;
    registry.add('async-cleanup', async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      finished = true;
    });

    const firstCall = registry.runAll();
    const secondCall = registry.runAll();
    const [res1, res2] = await Promise.all([firstCall, secondCall]);

    expect(finished).toBe(true);
    expect(res1).toBe(true);
    expect(res2).toBe(true);
  });
});
