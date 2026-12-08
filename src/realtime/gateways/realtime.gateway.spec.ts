import { describe, expect, it, vi } from 'vitest';

import { RealtimeGateway } from './realtime.gateway.js';

const VIDEO_ID = '11111111-1111-1111-1111-111111111111';
const USER_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

function createGateway(videoFound: boolean) {
  const prisma = {
    video: { findFirst: vi.fn().mockResolvedValue(videoFound ? { id: VIDEO_ID } : null) },
  };
  const gateway = new RealtimeGateway(
    {} as never,
    {} as never,
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { gateway, prisma };
}

function createClient(data: Record<string, unknown> = { userId: USER_ID }) {
  return {
    id: 'socket-1',
    data: { ...data },
    join: vi.fn().mockResolvedValue(undefined),
    leave: vi.fn().mockResolvedValue(undefined),
    emit: vi.fn(),
    disconnect: vi.fn(),
  };
}

describe('RealtimeGateway video subscription', () => {
  it('lets the owner join and acks with video:joined', async () => {
    const { gateway, prisma } = createGateway(true);
    const client = createClient();

    await gateway.handleJoinVideo(client as never, { videoId: VIDEO_ID });

    expect(prisma.video.findFirst).toHaveBeenCalledWith({
      where: { id: VIDEO_ID, userId: USER_ID },
      select: { id: true },
    });
    expect(client.join).toHaveBeenCalledTimes(1);
    expect(client.join).toHaveBeenCalledWith(`video:${VIDEO_ID}`);
    expect(client.data.videoId).toBe(VIDEO_ID);
    expect(client.emit).toHaveBeenCalledWith('video:joined', {
      videoId: VIDEO_ID,
    });
  });

  it('rejects a foreign or unknown video without joining', async () => {
    const { gateway } = createGateway(false);
    const client = createClient();

    await gateway.handleJoinVideo(client as never, { videoId: VIDEO_ID });

    expect(client.emit).toHaveBeenCalledWith('video:error', {
      message: 'Video not found',
    });
    expect(client.join).not.toHaveBeenCalled();
    expect(client.data.videoId).toBeUndefined();
  });

  it('joins nothing when the socket has no userId', async () => {
    const { gateway, prisma } = createGateway(true);
    const client = createClient({});

    await gateway.handleJoinVideo(client as never, { videoId: VIDEO_ID });

    expect(prisma.video.findFirst).not.toHaveBeenCalled();
    expect(client.join).not.toHaveBeenCalled();
    expect(client.emit).not.toHaveBeenCalled();
  });

  it('rejects a non-UUID videoId without a Prisma call', async () => {
    const { gateway, prisma } = createGateway(true);
    const client = createClient();

    await gateway.handleJoinVideo(client as never, { videoId: 'not-a-uuid' });

    expect(prisma.video.findFirst).not.toHaveBeenCalled();
    expect(client.join).not.toHaveBeenCalled();
    expect(client.emit).toHaveBeenCalledWith('video:error', {
      message: 'Video not found',
    });
  });

  it('treats a repeated join for the same video as a no-op but re-acks', async () => {
    const { gateway, prisma } = createGateway(true);
    const client = createClient({ userId: USER_ID, videoId: VIDEO_ID });

    await gateway.handleJoinVideo(client as never, { videoId: VIDEO_ID });

    expect(prisma.video.findFirst).not.toHaveBeenCalled();
    expect(client.join).not.toHaveBeenCalled();
    expect(client.leave).not.toHaveBeenCalled();
    expect(client.emit).toHaveBeenCalledWith('video:joined', {
      videoId: VIDEO_ID,
    });
  });

  it('leaves the previous video room when joining a different video', async () => {
    const { gateway, prisma } = createGateway(true);
    const otherId = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
    prisma.video.findFirst.mockResolvedValue({ id: otherId });
    const client = createClient({ userId: USER_ID, videoId: VIDEO_ID });

    await gateway.handleJoinVideo(client as never, { videoId: otherId });

    expect(client.leave).toHaveBeenCalledWith(`video:${VIDEO_ID}`);
    expect(client.join).toHaveBeenCalledWith(`video:${otherId}`);
    expect(client.data.videoId).toBe(otherId);
    expect(client.emit).toHaveBeenCalledWith('video:joined', {
      videoId: otherId,
    });
  });

  it('joins and acks with the DB-normalized id for an uppercase videoId', async () => {
    const { gateway, prisma } = createGateway(true);
    const dbId = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
    prisma.video.findFirst.mockResolvedValue({ id: dbId });
    const client = createClient();

    await gateway.handleJoinVideo(client as never, { videoId: dbId.toUpperCase() });

    expect(client.join).toHaveBeenCalledWith(`video:${dbId}`);
    expect(client.data.videoId).toBe(dbId);
    expect(client.emit).toHaveBeenCalledWith('video:joined', { videoId: dbId });
  });

  it('leaves the video room on video:leave when the id matches', () => {
    const { gateway } = createGateway(true);
    const client = createClient({ userId: USER_ID, videoId: VIDEO_ID });

    gateway.handleLeaveVideo(client as never, { videoId: VIDEO_ID });

    expect(client.leave).toHaveBeenCalledWith(`video:${VIDEO_ID}`);
    expect(client.data.videoId).toBeUndefined();
  });
});

describe('RealtimeGateway.emitProcessingProgress', () => {
  const payload = {
    resourceId: VIDEO_ID,
    jobId: 'job-1',
    progress: 30,
    stage: 'transcribing' as const,
    status: 'PROCESSING' as const,
  };

  it('does nothing without a bound Socket.IO server', () => {
    const { gateway } = createGateway(false);
    gateway.server = undefined as never;

    expect(() =>
      gateway.emitProcessingProgress(`video:${VIDEO_ID}`, payload),
    ).not.toThrow();
  });

  it('forwards the payload to the room', () => {
    const { gateway } = createGateway(false);
    const emit = vi.fn();
    const to = vi.fn().mockReturnValue({ emit });
    gateway.server = { to } as never;

    gateway.emitProcessingProgress(`video:${VIDEO_ID}`, payload);

    expect(to).toHaveBeenCalledWith(`video:${VIDEO_ID}`);
    expect(emit).toHaveBeenCalledWith('processing:progress', payload);
  });

  it('swallows a throwing emit', () => {
    const { gateway } = createGateway(false);
    const emit = vi.fn(() => {
      throw new Error('no transport');
    });
    gateway.server = { to: vi.fn().mockReturnValue({ emit }) } as never;

    expect(() =>
      gateway.emitProcessingProgress(`video:${VIDEO_ID}`, payload),
    ).not.toThrow();
  });
});

describe('RealtimeGateway.handleDisconnect', () => {
  it('leaves the video room when the socket had joined one', () => {
    const { gateway } = createGateway(false);
    const client = createClient({ userId: USER_ID, videoId: VIDEO_ID });

    gateway.handleDisconnect(client as never);

    expect(client.leave).toHaveBeenCalledWith(`video:${VIDEO_ID}`);
  });
});
