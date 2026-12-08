import { ConfigService } from '@nestjs/config';
import type { ConnectionOptions } from 'bullmq';

/**
 * Builds a Redis connection from configuration, honouring an explicit
 * `env.REDIS_URL` (with `rediss:`/credentials support) before falling back to
 * the discrete `redis.*` settings. Shared by the BullMQ module and the realtime
 * progress bridge so both speak to the same server.
 */
export function buildRedisConnection(config: ConfigService): ConnectionOptions {
  const explicitUrl = config.get<string>('env.REDIS_URL')?.trim();
  if (explicitUrl) {
    const parsed = new URL(explicitUrl);
    return {
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : 6379,
      username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
      password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
      tls: parsed.protocol === 'rediss:' ? {} : undefined,
    };
  }

  return {
    host: config.get<string>('redis.host') ?? 'localhost',
    port: config.get<number>('redis.port') ?? 6379,
    password: config.get<string>('redis.password') || undefined,
  };
}
