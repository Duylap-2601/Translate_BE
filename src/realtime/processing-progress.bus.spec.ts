import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';

interface FakeRedisClient {
  publish: Mock;
  subscribe: Mock;
  on: Mock;
  quit: Mock;
}

const redisClients = vi.hoisted(() => [] as FakeRedisClient[]);

vi.mock('ioredis', () => {
  class FakeRedis {
    publish = vi.fn().mockResolvedValue(1);
    subscribe = vi.fn().mockResolvedValue(undefined);
    on = vi.fn().mockReturnThis();
    quit = vi.fn().mockResolvedValue('OK');
    constructor() {
      redisClients.push(this);
    }
  }
  return { default: FakeRedis, Redis: FakeRedis };
});

import {
  PROCESSING_PROGRESS_CHANNEL,
  ProcessingProgressBus,
  type ProcessingProgressPayload,
} from './processing-progress.bus.js';
import type { RealtimeGateway } from './gateways/realtime.gateway.js';

const VIDEO_ID = '00000000-0000-4000-8000-000000000000';

const payload: ProcessingProgressPayload = {
  resourceId: VIDEO_ID,
  jobId: 'job1',
  progress: 10,
  stage: 'extracting_audio',
  status: 'PROCESSING',
};

const ROOM = `video:${VIDEO_ID}`;

function buildBus() {
  const gateway = { emitProcessingProgress: vi.fn() };
  const bus = new ProcessingProgressBus(
    { get: () => undefined } as unknown as ConfigService,
    gateway as unknown as RealtimeGateway,
  );
  return { bus, gateway };
}

function messageHandler(client: FakeRedisClient): (channel: string, message: string) => void {
  const call = client.on.mock.calls.find(([event]) => event === 'message');
  if (!call) {
    throw new Error('subscriber never registered a message handler');
  }
  return call[1] as (channel: string, message: string) => void;
}

describe('ProcessingProgressBus', () => {
  beforeEach(() => {
    redisClients.length = 0;
    vi.restoreAllMocks();
  });

  it('publishes the JSON envelope on the progress channel', async () => {
    const { bus } = buildBus();
    await bus.onModuleInit();

    const publisher = redisClients[0];
    const subscriber = redisClients[1];
    expect(subscriber.subscribe).toHaveBeenCalledWith(PROCESSING_PROGRESS_CHANNEL);

    await bus.publish(ROOM, payload);

    expect(publisher.publish).toHaveBeenCalledWith(
      PROCESSING_PROGRESS_CHANNEL,
      JSON.stringify({ room: ROOM, payload }),
    );
  });

  it('never rejects when the publish fails', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const { bus } = buildBus();
    await bus.onModuleInit();

    redisClients[0].publish.mockRejectedValueOnce(new Error('redis down'));

    await expect(bus.publish(ROOM, payload)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it('re-emits a received envelope through the gateway', async () => {
    const { bus, gateway } = buildBus();
    await bus.onModuleInit();

    messageHandler(redisClients[1])(
      PROCESSING_PROGRESS_CHANNEL,
      JSON.stringify({ room: ROOM, payload }),
    );

    expect(gateway.emitProcessingProgress).toHaveBeenCalledWith(ROOM, payload);
  });

  it('ignores a malformed message with a warning', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const { bus, gateway } = buildBus();
    await bus.onModuleInit();

    messageHandler(redisClients[1])(PROCESSING_PROGRESS_CHANNEL, 'not-json');

    expect(gateway.emitProcessingProgress).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('malformed'));
  });

  it('drops an envelope targeting a non-video room', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const { bus, gateway } = buildBus();
    await bus.onModuleInit();

    messageHandler(redisClients[1])(
      PROCESSING_PROGRESS_CHANNEL,
      JSON.stringify({ room: 'meeting:abc', payload }),
    );

    expect(gateway.emitProcessingProgress).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('malformed'));
  });

  it('drops an envelope whose room does not match its resourceId', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const { bus, gateway } = buildBus();
    await bus.onModuleInit();

    messageHandler(redisClients[1])(
      PROCESSING_PROGRESS_CHANNEL,
      JSON.stringify({
        room: 'video:11111111-1111-4111-8111-111111111111',
        payload,
      }),
    );

    expect(gateway.emitProcessingProgress).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('mismatched room'));
  });

  it('drops an oversized message before parsing it', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const { bus, gateway } = buildBus();
    await bus.onModuleInit();

    messageHandler(redisClients[1])(
      PROCESSING_PROGRESS_CHANNEL,
      JSON.stringify({ room: ROOM, payload: { ...payload, extra: 'x'.repeat(5_000) } }),
    );

    expect(gateway.emitProcessingProgress).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('oversized'));
  });

  it('emits only the known payload fields, dropping extras', async () => {
    const { bus, gateway } = buildBus();
    await bus.onModuleInit();

    const message = JSON.stringify({
      room: ROOM,
      payload: { ...payload, injected: 'ignored' },
    });

    messageHandler(redisClients[1])(PROCESSING_PROGRESS_CHANNEL, message);

    expect(gateway.emitProcessingProgress).toHaveBeenCalledWith(ROOM, payload);
  });

  it('drops an envelope with a malformed payload', async () => {
    const warn = vi
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const { bus, gateway } = buildBus();
    await bus.onModuleInit();

    messageHandler(redisClients[1])(
      PROCESSING_PROGRESS_CHANNEL,
      JSON.stringify({ room: ROOM, payload: { ...payload, progress: 140 } }),
    );

    expect(gateway.emitProcessingProgress).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('malformed'));
  });

  it('closes both clients on destroy', async () => {
    const { bus } = buildBus();
    await bus.onModuleInit();

    await bus.onModuleDestroy();

    expect(redisClients[0].quit).toHaveBeenCalled();
    expect(redisClients[1].quit).toHaveBeenCalled();
  });
});
