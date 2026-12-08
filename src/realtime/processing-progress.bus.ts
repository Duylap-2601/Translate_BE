import {
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis, type RedisOptions } from 'ioredis';

import type { ProcessingStage } from '../queue/processing-stage.js';
import { buildRedisConnection } from '../queue/redis-connection.js';
import { RealtimeGateway } from './gateways/realtime.gateway.js';

/** Pub/sub channel carrying processing-progress envelopes between containers. */
export const PROCESSING_PROGRESS_CHANNEL = 'linguaflow:processing:progress';

export interface ProcessingProgressPayload {
  resourceId: string;
  jobId: string;
  progress: number;
  stage: ProcessingStage;
  status: 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
}

interface ProgressEnvelope {
  room: string;
  payload: ProcessingProgressPayload;
}

/** Only a per-video room may be targeted by a bus envelope. */
const VIDEO_ROOM_PATTERN =
  /^video:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PROCESSING_STAGES: Record<string, true> = {
  queued: true,
  extracting_audio: true,
  transcribing: true,
  translating: true,
  persisting: true,
  completed: true,
  failed: true,
};

const PROCESSING_STATUSES: Record<string, true> = {
  QUEUED: true,
  PROCESSING: true,
  COMPLETED: true,
  FAILED: true,
};

/**
 * The bus is the trust boundary between containers: reject any envelope that
 * could target another room or carry an out-of-vocabulary payload before it is
 * handed to the gateway.
 */
function isProgressEnvelope(value: unknown): value is ProgressEnvelope {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { room, payload } = value as Partial<ProgressEnvelope>;
  if (typeof room !== 'string' || !VIDEO_ROOM_PATTERN.test(room)) {
    return false;
  }
  if (typeof payload !== 'object' || payload === null) {
    return false;
  }
  const { resourceId, jobId, progress, stage, status } =
    payload as Partial<ProcessingProgressPayload>;
  return (
    typeof resourceId === 'string' &&
    typeof jobId === 'string' &&
    typeof progress === 'number' &&
    Number.isInteger(progress) &&
    progress >= 0 &&
    progress <= 100 &&
    typeof stage === 'string' &&
    PROCESSING_STAGES[stage] === true &&
    typeof status === 'string' &&
    PROCESSING_STATUSES[status] === true
  );
}

/**
 * Bridges processing-progress events from the BullMQ worker container (which
 * has no bound Socket.IO server) to whichever container holds the gateway.
 *
 * The worker `PUBLISH`es; every container `SUBSCRIBE`s and forwards received
 * envelopes to its own gateway, which is a no-op when no server is bound.
 * Publishing is strictly best-effort: a Redis failure is logged, never thrown,
 * so it can never change a job's outcome.
 */
@Injectable()
export class ProcessingProgressBus implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ProcessingProgressBus.name);
  private publisher?: Redis;
  private subscriber?: Redis;

  constructor(
    private readonly config: ConfigService,
    private readonly gateway: RealtimeGateway,
  ) {}

  async onModuleInit(): Promise<void> {
    try {
      this.publisher = this.createClient(false);
      const subscriber = this.createClient();
      this.subscriber = subscriber;
      subscriber.on('message', (channel: string, message: string) => {
        if (channel === PROCESSING_PROGRESS_CHANNEL) {
          this.handleMessage(message);
        }
      });
      // Re-subscribe after a reconnect; do not await the first attempt so a
      // missing Redis can never block app boot (polling covers delivery).
      subscriber.on('ready', () => {
        void this.subscribe(subscriber);
      });
      void this.subscribe(subscriber);
    } catch (error) {
      // A progress bridge that cannot start must not stop the app booting;
      // publishing falls back to a lazily created client.
      this.logger.warn(
        `Progress bus failed to initialise: ${this.errorMessage(error)}`,
      );
    }
  }

  /**
   * Resolves true once the subscriber is connected; callers that must not race
   * the first subscribe (tests, integration harnesses, health checks) await it.
   */
  async waitUntilReady(timeoutMs = 5_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.subscriber?.status !== 'ready') {
      if (Date.now() >= deadline) {
        return false;
      }
      // tsc targets ES2023 (no `Promise.withResolvers`); the closure also keeps
      // oxlint's no-implied-eval quiet.
      await new Promise<void>((resolve) => {
        setTimeout(() => resolve(), 50);
      });
    }
    return true;
  }

  /** Subscribes, tolerating an offline client; `ready` retries. */
  private async subscribe(client: Redis): Promise<void> {
    try {
      await client.subscribe(PROCESSING_PROGRESS_CHANNEL);
    } catch (error) {
      this.logger.warn(
        `Progress bus subscribe failed: ${this.errorMessage(error)}`,
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    const publisher = this.publisher;
    const subscriber = this.subscriber;
    this.publisher = undefined;
    this.subscriber = undefined;
    await Promise.all([this.quit(publisher), this.quit(subscriber)]);
  }

  /** Fire-and-forget publication; never rejects. */
  async publish(room: string, payload: ProcessingProgressPayload): Promise<void> {
    try {
      const publisher =
        this.publisher ?? (this.publisher = this.createClient(false));
      const message: ProgressEnvelope = { room, payload };
      await publisher.publish(
        PROCESSING_PROGRESS_CHANNEL,
        JSON.stringify(message),
      );
    } catch (error) {
      this.logger.warn(
        `Failed to publish processing:progress for ${payload.resourceId}: ${this.errorMessage(error)}`,
      );
    }
  }

  private handleMessage(message: string): void {
    // A progress envelope is a few hundred bytes; anything larger is noise.
    if (message.length > 4_096) {
      this.logger.warn('Ignoring oversized processing:progress message');
      return;
    }

    let envelope: unknown;
    try {
      envelope = JSON.parse(message);
    } catch {
      this.logger.warn('Ignoring malformed processing:progress message');
      return;
    }

    if (!isProgressEnvelope(envelope)) {
      this.logger.warn('Ignoring malformed processing:progress message');
      return;
    }

    if (envelope.room !== `video:${envelope.payload.resourceId}`) {
      this.logger.warn('Ignoring processing:progress message with a mismatched room');
      return;
    }

    // Emit a freshly built payload so unknown extras from the channel never
    // reach clients (the channel is a trust boundary, not a schema).
    this.gateway.emitProcessingProgress(envelope.room, {
      resourceId: envelope.payload.resourceId,
      jobId: envelope.payload.jobId,
      progress: envelope.payload.progress,
      stage: envelope.payload.stage,
      status: envelope.payload.status,
    });
  }

  private createClient(enableOfflineQueue = true): Redis {
    const client = new Redis({
      ...(buildRedisConnection(this.config) as unknown as RedisOptions),
      // Keep reconnecting in the background so `ready` can (re)subscribe. The
      // subscriber queues its first subscribe until connect (default); the
      // publisher disables the offline queue so a publish while Redis is down
      // is dropped instead of piling up (polling covers delivery).
      retryStrategy: (times: number) => Math.min(times * 500, 5_000),
      enableOfflineQueue,
    });
    client.on('error', (error: Error) => {
      this.logger.warn(`Progress bus Redis error: ${error.message}`);
    });
    return client;
  }

  private async quit(client: Redis | undefined): Promise<void> {
    if (!client) {
      return;
    }
    try {
      await client.quit();
    } catch (error) {
      this.logger.warn(
        `Failed to close progress bus Redis client: ${this.errorMessage(error)}`,
      );
    }
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
