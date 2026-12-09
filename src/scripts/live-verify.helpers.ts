import { ConfigService } from '@nestjs/config';
import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  AI_PROVIDER_DEFAULTS,
  type AiProviderName,
} from '../config/ai-providers.js';

const execFileAsync = promisify(execFile);
const EXEC_OPTIONS = { maxBuffer: 16 * 1024 * 1024, timeout: 60_000 } as const;

const SECRET_ENV_KEYS = [
  'S3_ACCESS_KEY',
  'S3_SECRET_KEY',
  'AI_API_KEY',
  'AI_TEXT_API_KEY',
  'OPENAI_API_KEY',
  'DEEPGRAM_API_KEY',
  'DATABASE_URL',
  'REDIS_PASSWORD',
  'REDIS_URL',
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
] as const;

export interface ParsedCliFlags {
  flags: Set<string>;
  values: Map<string, string>;
  positionals: string[];
}

export function parseCliFlags(argv: readonly string[]): ParsedCliFlags {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const positionals: string[] = [];

  for (const arg of argv) {
    if (arg === '--') continue;
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eqIndex = body.indexOf('=');
    if (eqIndex === -1) {
      if (body) flags.add(body);
    } else {
      const key = body.slice(0, eqIndex).trim();
      const value = body.slice(eqIndex + 1);
      if (key) {
        values.set(key, value);
      }
    }
  }

  return { flags, values, positionals };
}

export function collectConfiguredSecrets(env: NodeJS.ProcessEnv): string[] {
  const seen = new Set<string>();
  for (const key of SECRET_ENV_KEYS) {
    const val = env[key]?.trim();
    if (val && val.length >= 4) {
      seen.add(val);
    }
  }
  return Array.from(seen).sort((a, b) => b.length - a.length);
}

/**
 * Redacts configured secret values, provider API key prefixes, Authorization
 * headers, URL credentials, and S3/R2 presigned query signatures.
 */
export function redactSecrets(
  input: string,
  knownSecrets: readonly string[] = [],
): string {
  let output = input;

  for (const secret of [...knownSecrets].sort((a, b) => b.length - a.length)) {
    if (secret.length >= 4) {
      output = output.split(secret).join('[redacted]');
    }
  }

  // Provider API key prefixes
  output = output.replace(
    /\b(?:gsk_|sk-|AIza|dg_|r2_)[A-Za-z0-9._-]+/g,
    '[redacted]',
  );

  // Authorization headers (quoted/unquoted Bearer, Token, Basic, or AWS4-HMAC-SHA256 clauses)
  output = output.replace(
    /(Authorization["']?\s*:\s*["']?)(?:AWS4-HMAC-SHA256\s+[^"'\r\n}]+|(?:(?:Bearer|Token|Basic)\s+)?[^\s,;'"`}]+)/gi,
    '$1[redacted]',
  );

  // Credentials embedded in URLs (e.g. redis://user:pass@host)
  output = output.replace(
    /:\/\/([^:\s/@]+):([^@\s/]+)@/g,
    '://[redacted]:[redacted]@',
  );

  // AWS / Cloudflare R2 presigned query parameters
  output = output.replace(
    /([?&](?:X-Amz-[A-Za-z-]+|Signature|AWSAccessKeyId)=)[^&#\s"'`]+/gi,
    '$1[redacted]',
  );

  return output;
}

export function normalizeOrigin(rawUrl?: string): string | undefined {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return undefined;
  }
  try {
    return new URL(trimmed).origin;
  } catch {
    return trimmed.replace(/\/+$/, '') || undefined;
  }
}

export function sanitizeUrlOrigin(rawUrl?: string): string {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    return '(unset)';
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.origin;
  } catch {
    return '(invalid url)';
  }
}

const storageEnvSchema = z.object({
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  UPLOAD_DIR: z.string().default('./uploads'),
  S3_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().default('linguaflow'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: z.string().optional(),
  S3_MULTIPART_PART_SIZE_MB: z.coerce.number().int().min(5).max(64).default(8),
  S3_PRESIGN_EXPIRES_SECONDS: z.coerce
    .number()
    .int()
    .positive()
    .max(604800)
    .default(3600),
  WEB_URL: z.string().optional(),
  CORS_ORIGIN: z.string().optional(),
});

export interface LoadedStorageCheckConfig {
  driver: 'local' | 's3';
  uploadDir: string;
  endpoint?: string;
  region: string;
  bucket: string;
  forcePathStyle: boolean;
  forcePathStyleUnset: boolean;
  presignExpiresSeconds: number;
  multipartPartSizeMb: number;
  defaultCorsOrigin?: string;
  configService: ConfigService;
}

/**
 * Validates only storage/S3 env vars so `storage-check` can run without
 * requiring DATABASE_URL or JWT secrets.
 * Note: S3StorageDriver joins `process.cwd()` with `uploadDir`, so pass a
 * relative `tempUploadDir` when running on Windows.
 */
export function loadStorageConfigFromEnv(
  env: NodeJS.ProcessEnv,
  options?: { tempUploadDir?: string },
): LoadedStorageCheckConfig {
  const parsed = storageEnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid storage environment variables:\n${issues}`);
  }

  const data = parsed.data;
  const endpoint = data.S3_ENDPOINT?.trim() || undefined;
  const region = data.S3_REGION.trim() || 'us-east-1';
  const accessKey = data.S3_ACCESS_KEY?.trim() || undefined;
  const secretKey = data.S3_SECRET_KEY?.trim() || undefined;
  const rawForcePathStyle = data.S3_FORCE_PATH_STYLE?.trim().toLowerCase();
  const forcePathStyleUnset = !rawForcePathStyle;
  // Match env.validation.ts + configuration.ts so storage-check tests the exact
  // S3Client configuration the running NestJS API/worker receives.
  const forcePathStyle = rawForcePathStyle === 'true';

  if (data.STORAGE_DRIVER === 's3') {
    const missing: string[] = [];
    if (!data.S3_BUCKET.trim()) missing.push('S3_BUCKET');
    if (!accessKey) missing.push('S3_ACCESS_KEY');
    if (!secretKey) missing.push('S3_SECRET_KEY');
    if (missing.length > 0) {
      throw new Error(
        `Missing required S3 environment variables: ${missing.join(', ')}`,
      );
    }
  }

  const uploadDir = options?.tempUploadDir ?? data.UPLOAD_DIR;
  const defaultCorsOrigin = normalizeOrigin(
    data.WEB_URL?.trim() || data.CORS_ORIGIN?.split(',')[0]?.trim(),
  );

  const configService = new ConfigService({
    storage: {
      driver: data.STORAGE_DRIVER,
      uploadDir,
      multipartPartSizeMb: data.S3_MULTIPART_PART_SIZE_MB,
    },
    s3: {
      endpoint,
      region,
      bucket: data.S3_BUCKET,
      accessKey,
      secretKey,
      forcePathStyle,
      presignExpiresSeconds: data.S3_PRESIGN_EXPIRES_SECONDS,
    },
  });

  return {
    driver: data.STORAGE_DRIVER,
    uploadDir,
    endpoint,
    region,
    bucket: data.S3_BUCKET,
    forcePathStyle,
    forcePathStyleUnset,
    presignExpiresSeconds: data.S3_PRESIGN_EXPIRES_SECONDS,
    multipartPartSizeMb: data.S3_MULTIPART_PART_SIZE_MB,
    defaultCorsOrigin,
    configService,
  };
}

const aiEnvSchema = z.object({
  AI_PROVIDER: z
    .enum(['openai', 'groq', 'openrouter', 'ollama', 'localai', 'custom'])
    .default('openai'),
  AI_API_KEY: z.string().optional(),
  AI_BASE_URL: z.string().optional(),
  AI_TRANSCRIPTION_MODEL: z.string().optional(),
  AI_TRANSLATION_MODEL: z.string().optional(),
  AI_TEXT_API_KEY: z.string().optional(),
  AI_TEXT_BASE_URL: z.string().optional(),
  AI_TTS_MODEL: z.string().optional(),
  AI_TTS_VOICE: z.string().optional(),
  AI_REALTIME_TRANSCRIPTION_MODEL: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_TRANSCRIPTION_MODEL: z.string().optional(),
  OPENAI_TRANSLATION_MODEL: z.string().optional(),
  OPENAI_TTS_MODEL: z.string().optional(),
  OPENAI_REALTIME_TRANSCRIPTION_MODEL: z.string().optional(),
  DEEPGRAM_API_KEY: z.string().optional(),
  DEEPGRAM_MODEL: z.string().default('nova-3'),
});

export interface LoadedAiCheckConfig {
  provider: AiProviderName;
  baseUrl?: string;
  textBaseUrl?: string;
  transcriptionModel: string;
  translationModel: string;
  ttsModel: string;
  ttsVoice: string;
  hasApiKey: boolean;
  hasTextApiKey: boolean;
  deepgramConfigured: boolean;
  deepgramModel: string;
  configService: ConfigService;
}

/**
 * Validates only AI & Deepgram env vars so `providers-check` can run without
 * database, Redis, or JWT secrets.
 */
export function loadAiConfigFromEnv(
  env: NodeJS.ProcessEnv,
): LoadedAiCheckConfig {
  const parsed = aiEnvSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid AI environment variables:\n${issues}`);
  }

  const data = parsed.data;
  const provider = data.AI_PROVIDER;
  const defaults = AI_PROVIDER_DEFAULTS[provider];
  const apiKey =
    data.AI_API_KEY?.trim() || data.OPENAI_API_KEY?.trim() || undefined;
  const baseUrl = data.AI_BASE_URL?.trim() || defaults.baseUrl;
  const textApiKey = data.AI_TEXT_API_KEY?.trim() || undefined;
  const textBaseUrl = data.AI_TEXT_BASE_URL?.trim() || undefined;
  const transcriptionModel =
    data.AI_TRANSCRIPTION_MODEL?.trim() ||
    data.OPENAI_TRANSCRIPTION_MODEL?.trim() ||
    defaults.transcriptionModel;
  const translationModel =
    data.AI_TRANSLATION_MODEL?.trim() ||
    data.OPENAI_TRANSLATION_MODEL?.trim() ||
    defaults.translationModel;
  const ttsModel =
    data.AI_TTS_MODEL?.trim() ||
    data.OPENAI_TTS_MODEL?.trim() ||
    defaults.ttsModel;
  const ttsVoice = data.AI_TTS_VOICE?.trim() || defaults.ttsVoice;
  const realtimeTranscriptionModel =
    data.AI_REALTIME_TRANSCRIPTION_MODEL?.trim() ||
    data.OPENAI_REALTIME_TRANSCRIPTION_MODEL?.trim() ||
    undefined;
  const deepgramApiKey = data.DEEPGRAM_API_KEY?.trim() || undefined;
  const deepgramModel = data.DEEPGRAM_MODEL?.trim() || 'nova-3';

  const configService = new ConfigService({
    ai: {
      provider,
      apiKey,
      baseUrl,
      transcriptionModel,
      translationModel,
      textApiKey,
      textBaseUrl,
      ttsModel,
      ttsVoice,
      realtimeTranscriptionModel,
    },
    deepgram: {
      apiKey: deepgramApiKey,
      model: deepgramModel,
    },
  });

  return {
    provider,
    baseUrl,
    textBaseUrl: textBaseUrl ?? baseUrl,
    transcriptionModel,
    translationModel,
    ttsModel,
    ttsVoice,
    hasApiKey: Boolean(apiKey),
    hasTextApiKey: Boolean(textApiKey ?? apiKey),
    deepgramConfigured: Boolean(deepgramApiKey),
    deepgramModel,
    configService,
  };
}

export interface CorsEvaluationResult {
  ok: boolean;
  allowOrigin: string | null;
  allowMethods: string | null;
  allowHeaders: string | null;
  exposeHeaders: string | null;
  reasons: string[];
}

export function evaluateCorsHeaders(params: {
  mode: 'preflight' | 'put';
  headers: Headers;
  expectedOrigin: string;
}): CorsEvaluationResult {
  const allowOrigin = params.headers.get('access-control-allow-origin');
  const allowMethods = params.headers.get('access-control-allow-methods');
  const allowHeaders = params.headers.get('access-control-allow-headers');
  const exposeHeaders = params.headers.get('access-control-expose-headers');
  const reasons: string[] = [];

  if (allowOrigin !== '*' && allowOrigin !== params.expectedOrigin) {
    reasons.push(
      `access-control-allow-origin=${allowOrigin ?? '(missing)'} does not allow ${params.expectedOrigin}`,
    );
  }

  if (params.mode === 'preflight') {
    const methods = (allowMethods ?? '')
      .split(',')
      .map((item) => item.trim().toUpperCase())
      .filter(Boolean);
    if (!methods.includes('PUT') && !methods.includes('*')) {
      reasons.push(
        `access-control-allow-methods=${allowMethods ?? '(missing)'} does not include PUT`,
      );
    }
    const allowedHeaders = (allowHeaders ?? '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (!allowedHeaders.includes('content-type') && !allowedHeaders.includes('*')) {
      reasons.push(
        `access-control-allow-headers=${allowHeaders ?? '(missing)'} does not allow content-type`,
      );
    }
  } else {
    const exposed = (exposeHeaders ?? '')
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    if (!exposed.includes('etag') && !exposed.includes('*')) {
      reasons.push(
        `access-control-expose-headers=${exposeHeaders ?? '(missing)'} does not expose ETag`,
      );
    }
  }

  return {
    ok: reasons.length === 0,
    allowOrigin,
    allowMethods,
    allowHeaders,
    exposeHeaders,
    reasons,
  };
}

export function validateHttpRangeResponse(params: {
  status: number;
  contentRange: string | null;
  body: Buffer;
  expectedSlice: Buffer;
  start: number;
  totalSize: number;
}): void {
  if (params.status !== 206) {
    throw new Error(`Expected HTTP 206 Partial Content, got ${params.status}`);
  }
  const end = params.start + params.expectedSlice.length - 1;
  const expectedRange = `bytes ${params.start}-${end}/${params.totalSize}`;
  if (params.contentRange !== expectedRange) {
    throw new Error(
      `Expected Content-Range "${expectedRange}", got "${params.contentRange ?? '(missing)'}"`,
    );
  }
  if (!params.body.equals(params.expectedSlice)) {
    throw new Error(
      `Range body mismatch (got ${params.body.length} bytes, expected ${params.expectedSlice.length})`,
    );
  }
}

export async function readStreamToBuffer(
  stream: NodeJS.ReadableStream,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** Generates a small valid MP4 with H.263/MPEG4 video and 16 kHz mono AAC audio. */
export async function generateSyntheticMp4(
  outputPath: string,
  durationSec = 2,
): Promise<void> {
  await mkdir(dirname(outputPath), { recursive: true });
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      `color=c=black:s=160x120:r=10:d=${durationSec}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=16000:duration=${durationSec}`,
      '-c:v',
      'mpeg4',
      '-q:v',
      '15',
      '-c:a',
      'aac',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-b:a',
      '32k',
      '-movflags',
      '+faststart',
      outputPath,
    ],
    EXEC_OPTIONS,
  );
}

/** Generates a tiny valid 16 kHz mono MP3 audio file for fallback STT probes. */
export async function generateSyntheticMp3(
  outputPath: string,
  durationSec = 2,
): Promise<void> {
  await mkdir(dirname(outputPath), { recursive: true });
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:sample_rate=16000:duration=${durationSec}`,
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '32k',
      outputPath,
    ],
    EXEC_OPTIONS,
  );
}

/** Transcodes an audio file into raw 16 kHz mono signed 16-bit LE PCM bytes. */
export async function transcodeToPcm16kMono(inputPath: string): Promise<Buffer> {
  const { stdout } = await execFileAsync(
    'ffmpeg',
    [
      '-nostdin',
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-f',
      's16le',
      '-acodec',
      'pcm_s16le',
      'pipe:1',
    ],
    {
      maxBuffer: 32 * 1024 * 1024,
      timeout: 60_000,
      encoding: 'buffer',
    },
  );
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

export class LiveCheckRunner {
  private passed = 0;
  private skipped = 0;
  private failed = 0;

  constructor(private readonly knownSecrets: readonly string[] = []) {}

  async run(
    name: string,
    fn: () => Promise<string | void>,
    options?: { skipOn?: (error: unknown) => string | undefined },
  ): Promise<boolean> {
    const started = Date.now();
    try {
      const detail = await fn();
      const elapsed = Date.now() - started;
      this.passed += 1;
      const suffix = detail ? ` — ${redactSecrets(detail, this.knownSecrets)}` : '';
      process.stdout.write(`✓ ${name} (${elapsed} ms)${suffix}\n`);
      return true;
    } catch (error) {
      const skipReason = options?.skipOn?.(error);
      if (skipReason !== undefined) {
        this.skip(name, skipReason);
        return true;
      }
      const elapsed = Date.now() - started;
      this.failed += 1;
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeMessage = redactSecrets(rawMessage, this.knownSecrets);
      process.stdout.write(`✗ ${name} (${elapsed} ms): ${safeMessage}\n`);
      return false;
    }
  }

  skip(name: string, reason: string): void {
    this.skipped += 1;
    process.stdout.write(
      `- SKIP ${name}: ${redactSecrets(reason, this.knownSecrets)}\n`,
    );
  }

  get hasFailures(): boolean {
    return this.failed > 0;
  }

  summary(): string {
    return `passed=${this.passed} skipped=${this.skipped} failed=${this.failed}`;
  }
}

export class CleanupRegistry {
  private readonly tasks: Array<{ label: string; fn: () => Promise<void> }> = [];
  private activeRun: Promise<boolean> | null = null;
  private signalsAttached = false;
  private sigintHandler?: () => void;
  private sigtermHandler?: () => void;

  constructor(private readonly knownSecrets: readonly string[] = []) {}

  add(label: string, fn: () => Promise<void>): void {
    this.tasks.push({ label, fn });
  }

  attachSignalHandlers(onSignalExitCode = 130): void {
    if (this.signalsAttached) return;
    this.signalsAttached = true;

    const handleSignal = (signal: string) => {
      process.stderr.write(`\nReceived ${signal}, cleaning up...\n`);
      void this.runAll().finally(() => {
        process.exit(onSignalExitCode);
      });
    };

    this.sigintHandler = () => handleSignal('SIGINT');
    this.sigtermHandler = () => handleSignal('SIGTERM');
    process.once('SIGINT', this.sigintHandler);
    process.once('SIGTERM', this.sigtermHandler);
  }

  detachSignalHandlers(): void {
    if (!this.signalsAttached) return;
    if (this.sigintHandler) process.off('SIGINT', this.sigintHandler);
    if (this.sigtermHandler) process.off('SIGTERM', this.sigtermHandler);
    this.signalsAttached = false;
  }

  runAll(): Promise<boolean> {
    if (this.activeRun) {
      return this.activeRun;
    }

    this.activeRun = this.executeAll().finally(() => {
      this.activeRun = null;
    });
    return this.activeRun;
  }

  private async executeAll(): Promise<boolean> {
    let allOk = true;

    while (this.tasks.length > 0) {
      const task = this.tasks.pop()!;
      try {
        await task.fn();
      } catch (error) {
        allOk = false;
        const msg = error instanceof Error ? error.message : String(error);
        process.stderr.write(
          `✗ cleanup (${task.label}): ${redactSecrets(msg, this.knownSecrets)}\n`,
        );
      }
    }

    return allOk;
  }
}
