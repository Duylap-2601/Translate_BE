import { describe, expect, it, vi } from 'vitest';

import { RealtimeGateway, countSpeechUnits } from './realtime.gateway.js';

const VIDEO_ID = '11111111-1111-1111-1111-111111111111';
const USER_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const MEETING_ID = '22222222-2222-2222-2222-222222222222';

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

function createStreamGateway() {
  const prisma = {
    meeting: {
      findFirst: vi.fn().mockResolvedValue({
        id: MEETING_ID,
        userId: USER_ID,
        sourceLanguage: 'en',
        targetLanguage: 'vi',
      }),
    },
  };
  const deepgram = {
    isConfigured: vi.fn().mockReturnValue(true),
    createSession: vi.fn().mockReturnValue({
      close: vi.fn(),
      getStreamedSeconds: vi.fn().mockReturnValue(0),
    }),
    getModel: vi.fn().mockReturnValue('nova-3'),
  };
  const gateway = new RealtimeGateway(
    {} as never,
    {} as never,
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    deepgram as never,
  );
  gateway.server = { to: vi.fn().mockReturnValue({ emit: vi.fn() }) } as never;
  return { gateway, deepgram, client: createClient() };
}

describe('RealtimeGateway.handleStreamStart (TC-005)', () => {
  it("forwards mode 'music' to the Deepgram session", async () => {
    const { gateway, deepgram, client } = createStreamGateway();

    await gateway.handleStreamStart(client as never, {
      meetingId: MEETING_ID,
      mode: 'music',
    } as never);

    expect(deepgram.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'music' }),
      expect.any(Object),
    );
  });

  it("defaults an omitted mode to 'speech'", async () => {
    const { gateway, deepgram, client } = createStreamGateway();

    await gateway.handleStreamStart(client as never, {
      meetingId: MEETING_ID,
    } as never);

    expect(deepgram.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'speech' }),
      expect.any(Object),
    );
  });

  it("coerces an invalid mode to 'speech'", async () => {
    const { gateway, deepgram, client } = createStreamGateway();

    await gateway.handleStreamStart(client as never, {
      meetingId: MEETING_ID,
      mode: 'karaoke',
    } as never);

    expect(deepgram.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'speech' }),
      expect.any(Object),
    );
  });
});

type SessionCallbacks = {
  onInterim: (p: {
    utteranceId: string;
    sourceText: string;
    startMs: number;
    endMs: number;
  }) => void;
  onUtteranceFinal: (p: {
    utteranceId: string;
    sourceText: string;
    detectedLanguage?: string;
    startMs: number;
    endMs: number;
  }) => void;
};

function createLiveTranslationGateway() {
  const emitted: Array<{ event: string; payload: unknown }> = [];
  const prisma = {
    meeting: {
      findFirst: vi.fn().mockResolvedValue({
        id: MEETING_ID,
        userId: USER_ID,
        sourceLanguage: 'zh',
        targetLanguage: 'vi',
      }),
    },
    // A never-resolving insert proves the emit does not wait for Postgres.
    transcriptSegment: {
      create: vi.fn().mockReturnValue(new Promise(() => {})),
    },
  };
  const translation = {
    translateLineStream: vi.fn().mockResolvedValue('Xin chào'),
  };
  let callbacks: SessionCallbacks | undefined;
  const deepgram = {
    isConfigured: vi.fn().mockReturnValue(true),
    createSession: vi.fn((_options: unknown, cbs: SessionCallbacks) => {
      callbacks = cbs;
      return { close: vi.fn(), getStreamedSeconds: vi.fn().mockReturnValue(0) };
    }),
    getModel: vi.fn().mockReturnValue('nova-3'),
  };
  const gateway = new RealtimeGateway(
    {} as never,
    {} as never,
    prisma as never,
    {} as never,
    translation as never,
    {} as never,
    {} as never,
    deepgram as never,
  );
  gateway.server = {
    to: vi.fn().mockReturnValue({
      emit: (event: string, payload: unknown) => emitted.push({ event, payload }),
    }),
  } as never;

  return {
    gateway,
    prisma,
    translation,
    emitted,
    callbacks: () => {
      if (!callbacks) throw new Error('deepgram session never created');
      return callbacks;
    },
    client: createClient(),
  };
}

describe('countSpeechUnits (BR-011)', () => {
  it('counts space-delimited words', () => {
    expect(countSpeechUnits('hello world how are you')).toBe(5);
  });

  it('counts two CJK/Kana/Hangul/Thai characters as one unit', () => {
    expect(countSpeechUnits('你好世界朋友')).toBe(3);
    expect(countSpeechUnits('こんにちは')).toBe(2);
    expect(countSpeechUnits('안녕하세요')).toBe(2);
    expect(countSpeechUnits('สวัสดีครับ')).toBe(5);
  });

  it('mixes Latin words and CJK units', () => {
    expect(countSpeechUnits('hello 你好')).toBe(2);
  });

  it('ignores whitespace and punctuation', () => {
    expect(countSpeechUnits('   ')).toBe(0);
    expect(countSpeechUnits('… ！')).toBe(0);
  });
});

describe('RealtimeGateway speculative translation (BR-011, TC-010)', () => {
  it('dispatches on three units of CJK interim text and passes fast mode', async () => {
    const harness = createLiveTranslationGateway();
    await harness.gateway.handleStreamStart(harness.client as never, {
      meetingId: MEETING_ID,
    } as never);

    const callbacks = harness.callbacks();
    callbacks.onInterim({
      utteranceId: 'u1',
      sourceText: '你好',
      startMs: 0,
      endMs: 400,
    });
    expect(harness.translation.translateLineStream).not.toHaveBeenCalled();

    callbacks.onInterim({
      utteranceId: 'u1',
      sourceText: '你好世界朋友',
      startMs: 0,
      endMs: 800,
    });

    expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(1);
    expect(harness.translation.translateLineStream.mock.calls[0]?.[5]).toEqual({
      fast: true,
    });
  });
});

describe('RealtimeGateway transcript:final ordering (BR-013, TC-010)', () => {
  it('emits the final subtitle while the insert is still pending', async () => {
    const harness = createLiveTranslationGateway();
    await harness.gateway.handleStreamStart(harness.client as never, {
      meetingId: MEETING_ID,
    } as never);

    harness.callbacks().onUtteranceFinal({
      utteranceId: 'u2',
      sourceText: '你好世界朋友',
      detectedLanguage: 'zh',
      startMs: 0,
      endMs: 1200,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const finals = harness.emitted.filter((e) => e.event === 'transcript:final');
    expect(finals).toHaveLength(1);
    expect(finals[0]?.payload).toMatchObject({
      id: 'u2',
      chunkId: 'u2',
      translatedText: 'Xin chào',
    });
    expect(harness.prisma.transcriptSegment.create).toHaveBeenCalledTimes(1);
  });
});

/** Let speculative promises and the translateChain settle without fake timers. */
async function flushPromises(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
  }
}

function latinUnits(units: number): string {
  return Array.from({ length: units }, () => 'w').join(' ');
}

describe('RealtimeGateway quota degradation (BR-014, TC-013)', () => {
  it('pauses speculative dispatch for 60 s after a quota failure, then retries', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const harness = createLiveTranslationGateway();
      harness.translation.translateLineStream.mockRejectedValueOnce(
        Object.assign(new Error('429 quota'), { status: 429 }),
      );
      await harness.gateway.handleStreamStart(harness.client as never, {
        meetingId: MEETING_ID,
      } as never);
      const { onInterim } = harness.callbacks();

      onInterim({ utteranceId: 'u1', sourceText: latinUnits(3), startMs: 0, endMs: 400 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(1);
      await flushPromises();

      // Still inside the 60 s quota pause: more units, but no dispatch.
      now += 1_000;
      onInterim({ utteranceId: 'u1', sourceText: latinUnits(5), startMs: 0, endMs: 800 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(1);

      // Past the pause the half-open retry can dispatch again.
      now += 60_000;
      onInterim({ utteranceId: 'u1', sourceText: latinUnits(6), startMs: 0, endMs: 1_200 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('doubles the speculative cooldown after a failure and enforces it', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const harness = createLiveTranslationGateway();
      harness.translation.translateLineStream.mockRejectedValueOnce(
        new Error('provider down'),
      );
      await harness.gateway.handleStreamStart(harness.client as never, {
        meetingId: MEETING_ID,
      } as never);
      const { onInterim } = harness.callbacks();

      onInterim({ utteranceId: 'u1', sourceText: latinUnits(3), startMs: 0, endMs: 400 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(1);
      await flushPromises();

      // 350 ms after the failure: enough for the base 300 ms, not the doubled 600 ms.
      now += 350;
      onInterim({ utteranceId: 'u1', sourceText: latinUnits(5), startMs: 0, endMs: 800 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(1);

      // At 1200 ms the doubled penalty is satisfied.
      now = 1_001_200;
      onInterim({ utteranceId: 'u1', sourceText: latinUnits(6), startMs: 0, endMs: 1_200 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('recovers the base cooldown after three consecutive successful passes', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const harness = createLiveTranslationGateway();
      harness.translation.translateLineStream.mockRejectedValueOnce(
        new Error('provider down'),
      );
      await harness.gateway.handleStreamStart(harness.client as never, {
        meetingId: MEETING_ID,
      } as never);
      const { onInterim } = harness.callbacks();

      // One failure doubles the penalty to 600 ms.
      onInterim({ utteranceId: 'u1', sourceText: latinUnits(3), startMs: 0, endMs: 400 });
      await flushPromises();
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(1);

      // Three successes at the doubled gap reset the penalty to the 300 ms base.
      for (const units of [5, 7, 9]) {
        now += 600;
        onInterim({ utteranceId: 'u1', sourceText: latinUnits(units), startMs: 0, endMs: now });
        await flushPromises();
      }
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(4);

      // A 300 ms gap now dispatches again only because the penalty was reset.
      now += 300;
      onInterim({ utteranceId: 'u1', sourceText: latinUnits(11), startMs: 0, endMs: now });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(5);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps the 60 s quota pause across an utterance boundary', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const harness = createLiveTranslationGateway();
      harness.translation.translateLineStream.mockRejectedValueOnce(
        Object.assign(new Error('429 quota'), { status: 429 }),
      );
      await harness.gateway.handleStreamStart(harness.client as never, {
        meetingId: MEETING_ID,
      } as never);
      const { onInterim } = harness.callbacks();

      // Arm the pause under u1.
      onInterim({ utteranceId: 'u1', sourceText: latinUnits(3), startMs: 0, endMs: 400 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(1);
      await flushPromises();

      // Deepgram rotates the utterance id; 3+ units inside the pause must not
      // dispatch. The pause belongs to the stream, not the utterance.
      now += 1_000;
      onInterim({ utteranceId: 'u2', sourceText: latinUnits(4), startMs: 0, endMs: 800 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(1);

      // Still inside the 60 s window on a later flush of the new utterance.
      now += 5_000;
      onInterim({ utteranceId: 'u2', sourceText: latinUnits(8), startMs: 0, endMs: 1_200 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps the doubled penalty across an utterance boundary', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const harness = createLiveTranslationGateway();
      harness.translation.translateLineStream.mockRejectedValueOnce(
        new Error('provider down'),
      );
      await harness.gateway.handleStreamStart(harness.client as never, {
        meetingId: MEETING_ID,
      } as never);
      const { onInterim } = harness.callbacks();

      // One failure under u1 doubles the penalty to 600 ms.
      onInterim({ utteranceId: 'u1', sourceText: latinUnits(3), startMs: 0, endMs: 400 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(1);
      await flushPromises();

      // 350 ms after the failure a new utterance is still inside the penalty.
      now += 350;
      onInterim({ utteranceId: 'u2', sourceText: latinUnits(3), startMs: 0, endMs: 800 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(1);

      // Past the 600 ms penalty the new utterance may dispatch.
      now = 1_001_200;
      onInterim({ utteranceId: 'u2', sourceText: latinUnits(5), startMs: 0, endMs: 1_200 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('emits a short quota notice for a final-pass quota failure', async () => {
    const harness = createLiveTranslationGateway();
    await harness.gateway.handleStreamStart(harness.client as never, {
      meetingId: MEETING_ID,
    } as never);
    harness.translation.translateLineStream.mockRejectedValueOnce(
      Object.assign(
        new Error('{"error":{"code":429,"message":"quota exceeded"}}'),
        { status: 429 },
      ),
    );

    harness.callbacks().onUtteranceFinal({
      utteranceId: 'u9',
      sourceText: '你好世界朋友',
      detectedLanguage: 'zh',
      startMs: 0,
      endMs: 1_200,
    });
    await flushPromises();

    const errors = harness.client.emit.mock.calls.filter(
      (call) => call[0] === 'meeting:error',
    );
    expect(errors).toHaveLength(1);
    const payload = errors[0]?.[1] as { message: string; code?: string };
    expect(payload.code).toBe('quota');
    expect(payload.message).not.toContain('429');
    expect(payload.message).not.toContain('{"error"');
  });

  it('keeps the existing final-pass error for a non-quota failure', async () => {
    const harness = createLiveTranslationGateway();
    await harness.gateway.handleStreamStart(harness.client as never, {
      meetingId: MEETING_ID,
    } as never);
    harness.translation.translateLineStream.mockRejectedValueOnce(
      new Error('upstream exploded'),
    );

    harness.callbacks().onUtteranceFinal({
      utteranceId: 'u10',
      sourceText: '你好世界朋友',
      detectedLanguage: 'zh',
      startMs: 0,
      endMs: 1_200,
    });
    await flushPromises();

    const errors = harness.client.emit.mock.calls.filter(
      (call) => call[0] === 'meeting:error',
    );
    expect(errors).toHaveLength(1);
    const payload = errors[0]?.[1] as { message: string; code?: string };
    expect(payload.message).toMatch(/^Failed to translate live utterance: /);
    expect('code' in payload).toBe(false);
  });
});

describe('RealtimeGateway quota breaker across an utterance rotation (BR-014, TC-013)', () => {
  it('arms the pause even when the failing pass settles after the id rotated', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const harness = createLiveTranslationGateway();
      await harness.gateway.handleStreamStart(harness.client as never, {
        meetingId: MEETING_ID,
      } as never);
      const { onInterim } = harness.callbacks();

      let rejectFirst: (error: unknown) => void = () => {};
      harness.translation.translateLineStream.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectFirst = reject;
          }),
      );

      onInterim({ utteranceId: 'u1', sourceText: latinUnits(3), startMs: 0, endMs: 400 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(1);

      // Deepgram rotates the utterance id while the speculative call is still
      // in flight; the new utterance dispatches its own (overlapping) pass.
      now += 200;
      onInterim({ utteranceId: 'u2', sourceText: latinUnits(3), startMs: 0, endMs: 600 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(2);

      rejectFirst(Object.assign(new Error('429 quota'), { status: 429 }));
      await flushPromises();

      // The stream-scoped 60 s pause still applies after the rotation.
      now += 30_000;
      onInterim({ utteranceId: 'u3', sourceText: latinUnits(4), startMs: 0, endMs: 900 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(2);

      // Past the pause, the half-open retry dispatches again.
      now += 31_000;
      onInterim({ utteranceId: 'u4', sourceText: latinUnits(5), startMs: 0, endMs: 1_200 });
      expect(harness.translation.translateLineStream).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
