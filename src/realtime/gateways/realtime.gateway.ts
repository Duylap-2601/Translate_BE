import { Inject, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import {
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
} from '@nestjs/websockets';
import type { Server, Socket } from 'socket.io';

import { PrismaService } from '../../database/prisma.service.js';
import { TranscriptionService } from '../../modules/transcription/transcription.service.js';
import { TranslationService, type TranslateContext } from '../../modules/translation/translation.service.js';
import {
  STORAGE_SERVICE,
  type StorageService,
} from '../../modules/storage/storage.interface.js';
import { UsageService } from '../../modules/usage/usage.service.js';
import type { JwtPayload } from '../../modules/auth/auth.service.js';
import { ChunkLimiter } from '../chunk-limiter.js';
import type { ProcessingStage } from '../../queue/processing-stage.js';
import {
  DeepgramStreamService,
  type DeepgramStreamSession,
  type StreamMode,
} from '../deepgram-stream.service.js';
import { splitIntoSubtitleSegments } from '../segment-splitter.js';
import { isQuotaError } from '../../providers/ai/quota-error.js';

interface AuthenticatedSocket extends Socket {
  data: {
    userId?: string;
    email?: string;
    meetingId?: string;
    videoId?: string;
  };
}

interface AudioChunkPayload {
  meetingId: string;
  audioBase64: string;
  startMs?: number;
  endMs?: number;
}

interface StreamStartPayload {
  meetingId: string;
  baseOffsetMs?: number;
  mode?: 'speech' | 'music';
}

interface PcmChunkPayload {
  meetingId: string;
  pcm: ArrayBuffer | Uint8Array | Buffer;
}

interface SpeculativeState {
  utteranceId: string;
  lastUnits: number;
  lastDispatchedAt: number;
  inFlight: boolean;
  /** Earliest wall-clock time the next speculative pass may dispatch (BR-014). */
  cooldownUntil: number;
  /** Adaptive inter-dispatch gap; doubles on failure, recovers on success. */
  penaltyMs: number;
  /** Consecutive successful speculative passes since the last failure. */
  successes: number;
}

interface ActiveStreamEntry {
  meetingId: string;
  userId: string;
  /** Live-caption mode; music tunes Deepgram endpointing and lyric prompts. */
  mode: StreamMode;
  session: DeepgramStreamSession;
  translateChain: Promise<void>;
  finalizedUtterances: Set<string>;
  /** Last finalized source lines, used as translation context. */
  recentLines: string[];
  speculative: SpeculativeState;
}

const MAX_CHUNK_BYTES = 10 * 1024 * 1024;
const MAX_RECENT_LINES = 5;
const CONTEXT_LINES = 3;
// BR-014: speculative passes never retry; instead they back off per stream.
const SPECULATIVE_BASE_COOLDOWN_MS = 300;
const SPECULATIVE_MAX_COOLDOWN_MS = 1200;
const SPECULATIVE_QUOTA_PAUSE_MS = 60_000;
const SPECULATIVE_RECOVERY_SUCCESSES = 3;

const CJK_UNIT_PATTERN =
  /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g;

/**
 * BR-011: language-aware speech units for the speculative trigger. Latin-like
 * languages count space-delimited words; Chinese/Japanese/Korean/Thai have no
 * spaces, so every two characters count as one unit (a 6-character Chinese
 * clause is 3 units — enough to start translating before the sentence ends).
 */
export function countSpeechUnits(text: string): number {
  const cjkChars = text.match(CJK_UNIT_PATTERN)?.length ?? 0;
  const latinWords = text
    .replace(CJK_UNIT_PATTERN, ' ')
    .split(/\s+/)
    .filter((token) => /[A-Za-z0-9\u00c0-\u024f]/.test(token)).length;
  return latinWords + Math.floor(cjkChars / 2);
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@WebSocketGateway({
  namespace: '/realtime',
  cors: { origin: true, credentials: true },
  maxHttpBufferSize: MAX_CHUNK_BYTES + 1024,
})
export class RealtimeGateway
  implements OnGatewayConnection, OnGatewayDisconnect
{
  private readonly logger = new Logger(RealtimeGateway.name);
  // Cap concurrent chunk processing so a slow provider does not serialize every
  // chunk; cap the backlog so memory cannot grow without bound.
  private readonly limiter = new ChunkLimiter(4, 8);
  private readonly activeStreams = new Map<string, ActiveStreamEntry>();

  @WebSocketServer()
  server!: Server;

  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly transcription: TranscriptionService,
    private readonly translation: TranslationService,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
    private readonly usage: UsageService,
    private readonly deepgram: DeepgramStreamService,
  ) {}

  private room(prefix: 'meeting' | 'video', id: string): string {
    return `${prefix}:${id}`;
  }

  /**
   * Lyrics context for music mode; the speech/default path passes only the
   * rolling previous lines, exactly as before.
   */
  private streamTranslateContext(
    mode: StreamMode,
    previousLines: string[],
  ): TranslateContext {
    return mode === 'music'
      ? { topicContext: 'Song lyrics / sung vocals', previousLines }
      : { previousLines };
  }

  handleConnection(client: AuthenticatedSocket): void {
    const token =
      (client.handshake.auth?.token as string | undefined) ??
      (client.handshake.headers.authorization?.toString().replace('Bearer ', ''));

    if (!token) {
      client.emit('meeting:error', { message: 'Missing auth token' });
      client.disconnect(true);
      return;
    }

    try {
      const payload = this.jwt.verify<JwtPayload>(token, {
        secret: this.config.get<string>('jwt.accessSecret'),
      });
      client.data.userId = payload.sub;
      client.data.email = payload.email;
      this.logger.log(`Socket connected: ${client.id} (user ${payload.sub})`);
    } catch {
      client.emit('meeting:error', { message: 'Invalid auth token' });
      client.disconnect(true);
    }
  }

  handleDisconnect(client: AuthenticatedSocket): void {
    void this.closeClientStream(client.id);
    if (client.data.meetingId) {
      void client.leave(this.room('meeting', client.data.meetingId));
    }
    if (client.data.videoId) {
      void client.leave(this.room('video', client.data.videoId));
    }
    this.logger.log(`Socket disconnected: ${client.id}`);
  }

  emitProcessingProgress(
    room: string,
    payload: {
      resourceId: string;
      jobId: string;
      progress: number;
      stage: ProcessingStage;
      status: 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
    },
  ): void {
    // The BullMQ worker container runs `createApplicationContext` and never
    // binds a Socket.IO server, so `this.server` is undefined there. Emission is
    // best-effort: delivery never affects the pipeline's outcome.
    if (!this.server) {
      return;
    }
    try {
      this.server.to(room).emit('processing:progress', payload);
    } catch (error) {
      this.logger.warn(
        `Failed to emit processing:progress for ${payload.resourceId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  emitMeetingStatus(meetingId: string, payload: { status: string }): void {
    this.server.to(this.room('meeting', meetingId)).emit('meeting:status', payload);
  }

  /** Client asks to join a meeting room; ownership is verified server-side. */
  @SubscribeMessage('meeting:join')
  async handleJoinMeeting(
    client: AuthenticatedSocket,
    payload: { meetingId: string },
  ): Promise<void> {
    if (!client.data.userId) {
      return;
    }

    const meeting = await this.prisma.meeting.findFirst({
      where: { id: payload.meetingId, userId: client.data.userId },
    });

    if (!meeting) {
      client.emit('meeting:error', { message: 'Meeting not found' });
      return;
    }

    client.data.meetingId = payload.meetingId;
    await client.join(this.room('meeting', payload.meetingId));
    client.emit('meeting:joined', { meetingId: payload.meetingId });
  }

  @SubscribeMessage('meeting:leave')
  handleLeaveMeeting(
    client: AuthenticatedSocket,
    payload: { meetingId: string },
  ): void {
    void this.closeClientStream(client.id);
    void client.leave(this.room('meeting', payload.meetingId));
    client.data.meetingId = undefined;
  }

  /** Client asks to follow a video's processing progress; ownership is verified. */
  @SubscribeMessage('video:join')
  async handleJoinVideo(
    client: AuthenticatedSocket,
    payload: { videoId: string },
  ): Promise<void> {
    const userId = client.data.userId;
    if (!userId) {
      return;
    }

    if (!this.isUuid(payload?.videoId)) {
      client.emit('video:error', { message: 'Video not found' });
      return;
    }

    // BR-005: a repeated join for the already-followed video is a no-op.
    if (client.data.videoId === payload.videoId) {
      client.emit('video:joined', { videoId: payload.videoId });
      return;
    }

    const video = await this.prisma.video.findFirst({
      where: { id: payload.videoId, userId },
      select: { id: true },
    });
    if (!video) {
      client.emit('video:error', { message: 'Video not found' });
      return;
    }

    // Following a different video: stop following the previous one so a later
    // `video:leave` for it is not silently ignored.
    if (client.data.videoId) {
      const previousVideoId = client.data.videoId;
      client.data.videoId = undefined;
      await client.leave(this.room('video', previousVideoId));
    }

    client.data.videoId = video.id;
    await client.join(this.room('video', video.id));
    client.emit('video:joined', { videoId: video.id });
  }

  @SubscribeMessage('video:leave')
  handleLeaveVideo(
    client: AuthenticatedSocket,
    payload: { videoId: string },
  ): void {
    if (client.data.videoId && client.data.videoId === payload?.videoId) {
      void client.leave(this.room('video', payload.videoId));
      client.data.videoId = undefined;
    }
  }

  private isUuid(value: unknown): value is string {
    return typeof value === 'string' && UUID_PATTERN.test(value);
  }

  /**
   * Start a low-latency Deepgram live WebSocket STT stream for a meeting.
   * Clients stream 16kHz mono linear16 PCM via `meeting:pcm-chunk`.
   */
  @SubscribeMessage('meeting:stream-start')
  async handleStreamStart(
    client: AuthenticatedSocket,
    payload: StreamStartPayload,
  ): Promise<void> {
    const userId = client.data.userId;
    if (!userId) return;

    const meeting = await this.prisma.meeting.findFirst({
      where: { id: payload.meetingId, userId },
    });
    if (!meeting) {
      client.emit('meeting:error', { message: 'Meeting not found' });
      return;
    }

    if (!this.deepgram.isConfigured()) {
      client.emit('meeting:stream-unavailable', {
        meetingId: payload.meetingId,
        reason: 'DEEPGRAM_API_KEY is not configured',
      });
      return;
    }

    await this.closeClientStream(client.id);

    // Only an explicit `'music'` changes behavior; omitted/invalid → speech.
    const mode: StreamMode = payload.mode === 'music' ? 'music' : 'speech';

    const room = this.room('meeting', payload.meetingId);
    const entry: ActiveStreamEntry = {
      meetingId: payload.meetingId,
      userId,
      mode,
      translateChain: Promise.resolve(),
      session: null as unknown as DeepgramStreamSession,
      finalizedUtterances: new Set<string>(),
      recentLines: [],
      speculative: {
        utteranceId: '',
        lastUnits: 0,
        lastDispatchedAt: 0,
        inFlight: false,
        cooldownUntil: 0,
        penaltyMs: SPECULATIVE_BASE_COOLDOWN_MS,
        successes: 0,
      },
    };

    const session = this.deepgram.createSession(
      {
        sourceLanguage: meeting.sourceLanguage,
        baseOffsetMs: payload.baseOffsetMs ?? 0,
        mode,
      },
      {
        onInterim: ({ utteranceId, sourceText, startMs, endMs }) => {
          this.server.to(room).emit('transcript:interim', {
            meetingId: payload.meetingId,
            utteranceId,
            chunkId: utteranceId,
            sourceText,
            startMs,
            endMs,
          });

          // BR-011: speculative rolling translation starts once the partial
          // clause reaches 3 language-aware units (Latin words, or 2 CJK/Thai
          // chars per unit) so non-space languages do not stall until the end.
          if (entry.finalizedUtterances.has(utteranceId)) {
            return;
          }
          if (entry.speculative.utteranceId !== utteranceId) {
            // A new utterance resets the per-utterance trigger state, but the
            // BR-014 backoff is stream-scoped: Deepgram rotates utterance ids on
            // every flush, so the quota pause and penalty ladder must survive.
            const previous = entry.speculative;
            entry.speculative = {
              utteranceId,
              lastUnits: 0,
              lastDispatchedAt: 0,
              inFlight: false,
              cooldownUntil: previous.cooldownUntil,
              penaltyMs: previous.penaltyMs,
              successes: previous.successes,
            };
          }
          const units = countSpeechUnits(sourceText);
          const now = Date.now();
          if (
            !entry.speculative.inFlight &&
            units >= 3 &&
            units - entry.speculative.lastUnits >= 2 &&
            now >= entry.speculative.cooldownUntil &&
            now - entry.speculative.lastDispatchedAt >= entry.speculative.penaltyMs
          ) {
            entry.speculative.inFlight = true;
            entry.speculative.lastUnits = units;
            entry.speculative.lastDispatchedAt = now;

            void this.translation
              .translateLineStream(
                sourceText,
                meeting.targetLanguage,
                meeting.sourceLanguage ?? undefined,
                (delta) => {
                  if (!entry.finalizedUtterances.has(utteranceId)) {
                    this.server.to(room).emit('transcript:translation-delta', {
                      meetingId: payload.meetingId,
                      utteranceId,
                      chunkId: utteranceId,
                      translatedText: delta,
                    });
                  }
                },
                this.streamTranslateContext(
                  entry.mode,
                  entry.recentLines.slice(-CONTEXT_LINES),
                ),
                { fast: true },
              )
              .then(() => {
                // BR-014: the backoff is stream-scoped, so a speculative pass
                // that settles after the utterance rotated still counts as a
                // success instead of being discarded.
                entry.speculative.successes += 1;
                if (
                  entry.speculative.successes >= SPECULATIVE_RECOVERY_SUCCESSES
                ) {
                  entry.speculative.penaltyMs = SPECULATIVE_BASE_COOLDOWN_MS;
                  entry.speculative.successes = 0;
                }
              })
              .catch((err) => {
                // Speculative translation failures are silent; the final pass
                // surfaces errors. BR-014: back off instead of burning quota.
                // The failure belongs to the stream, not to the utterance the
                // call was dispatched for: an id guard here would drop every
                // quota failure that lands after a flush (the common timing).
                entry.speculative.penaltyMs = Math.min(
                  SPECULATIVE_MAX_COOLDOWN_MS,
                  entry.speculative.penaltyMs * 2,
                );
                entry.speculative.successes = 0;
                // Arm the stream-scoped cooldown so the penalty survives the
                // next utterance boundary; a quota failure holds the full pause.
                entry.speculative.cooldownUntil =
                  Date.now() +
                  (isQuotaError(err)
                    ? SPECULATIVE_QUOTA_PAUSE_MS
                    : entry.speculative.penaltyMs);
              })
              .finally(() => {
                if (entry.speculative.utteranceId === utteranceId) {
                  entry.speculative.inFlight = false;
                }
              });
          }
        },
        onUtteranceFinal: ({
          utteranceId,
          sourceText,
          detectedLanguage,
          startMs,
          endMs,
        }) => {
          entry.finalizedUtterances.add(utteranceId);
          if (entry.finalizedUtterances.size > 100) {
            const oldest = entry.finalizedUtterances.values().next().value;
            if (oldest) entry.finalizedUtterances.delete(oldest);
          }

          // Start translation immediately in parallel with previous utterances;
          // only the DB insert + emit order is serialized via translateChain.
          const previousLines = entry.recentLines.slice(-CONTEXT_LINES);
          entry.recentLines.push(sourceText.slice(0, 500));
          if (entry.recentLines.length > MAX_RECENT_LINES) {
            entry.recentLines.splice(
              0,
              entry.recentLines.length - MAX_RECENT_LINES,
            );
          }

          const translationPromise = this.translation.translateLineStream(
            sourceText,
            meeting.targetLanguage,
            detectedLanguage ?? meeting.sourceLanguage ?? undefined,
            (delta) => {
              this.server.to(room).emit('transcript:translation-delta', {
                meetingId: payload.meetingId,
                utteranceId,
                chunkId: utteranceId,
                translatedText: delta,
              });
            },
            this.streamTranslateContext(entry.mode, previousLines),
          );

          entry.translateChain = entry.translateChain
            .then(async () => {
              const translatedText = await translationPromise;

              // BR-013: show the finalized subtitle before touching Postgres —
              // the Neon round-trip must not delay the live caption.
              this.server.to(room).emit('transcript:final', {
                id: utteranceId,
                meetingId: payload.meetingId,
                chunkId: utteranceId,
                utteranceId,
                sourceText,
                translatedText,
                startMs,
                endMs,
              });

              // Persistence is a background side effect: it neither delays the
              // chain nor drops the emitted event when the DB write fails.
              void this.prisma.transcriptSegment
                .create({
                  data: {
                    meetingId: payload.meetingId,
                    sourceText,
                    translatedText,
                    sourceLanguage:
                      detectedLanguage ?? meeting.sourceLanguage,
                    targetLanguage: meeting.targetLanguage,
                    startMs,
                    endMs,
                    status: 'FINAL',
                  },
                })
                .catch((err) => {
                  const raw = err instanceof Error ? err.message : String(err);
                  this.logger.warn(
                    `Persisting final segment failed for ${payload.meetingId}: ${raw
                      .replace(/(gsk_|sk-|AIza)[A-Za-z0-9_-]+/g, '[redacted]')
                      .slice(0, 140)}`,
                  );
                });
            })
            .catch((err) => {
              const raw = err instanceof Error ? err.message : String(err);
              const detail = raw
                .replace(/(gsk_|sk-|AIza)[A-Za-z0-9_-]+/g, '[redacted]')
                .slice(0, 140);
              this.logger.error(
                `Streaming translation failed for ${payload.meetingId}: ${raw}`,
              );
              // BR-014: a quota-exhausted provider gets a short, stable notice
              // instead of the raw provider payload; other errors are unchanged.
              if (isQuotaError(err)) {
                client.emit('meeting:error', {
                  message:
                    'Live translation is temporarily degraded: the AI provider quota is exhausted. Captions resume automatically.',
                  code: 'quota',
                });
              } else {
                client.emit('meeting:error', {
                  message: `Failed to translate live utterance: ${detail}`,
                });
              }
            });
        },
        onError: (message) => {
          this.logger.error(`Deepgram error for ${payload.meetingId}: ${message}`);
          client.emit('meeting:error', {
            message: 'Streaming transcription error',
          });
        },
      },
    );

    entry.session = session;
    this.activeStreams.set(client.id, entry);
    client.data.meetingId = payload.meetingId;
    await client.join(room);
    client.emit('meeting:stream-ready', {
      meetingId: payload.meetingId,
      mode: 'deepgram',
    });
  }

  @SubscribeMessage('meeting:pcm-chunk')
  handlePcmChunk(
    client: AuthenticatedSocket,
    payload: PcmChunkPayload,
  ): void {
    const entry = this.activeStreams.get(client.id);
    if (!entry || entry.meetingId !== payload.meetingId || !payload.pcm) {
      return;
    }

    const buffer = Buffer.isBuffer(payload.pcm)
      ? payload.pcm
      : Buffer.from(payload.pcm as ArrayBuffer);
    entry.session.sendAudio(buffer);
  }

  @SubscribeMessage('meeting:stream-stop')
  async handleStreamStop(client: AuthenticatedSocket): Promise<void> {
    await this.closeClientStream(client.id);
  }

  private async closeClientStream(clientId: string): Promise<void> {
    const entry = this.activeStreams.get(clientId);
    if (!entry) return;
    this.activeStreams.delete(clientId);

    const seconds = entry.session.getStreamedSeconds();
    entry.session.close();

    // Wait briefly for in-flight translation of flushed tail utterances.
    await entry.translateChain.catch(() => {});

    if (seconds > 0) {
      await this.usage
        .record({
          userId: entry.userId,
          kind: 'TRANSCRIPTION',
          model: this.deepgram.getModel(),
          inputUnits: seconds,
          resourceType: 'MEETING',
          resourceId: entry.meetingId,
        })
        .catch(() => {});
    }
  }

  /**
   * Receive an audio chunk, run STT + translation, persist the final segment,
   * and stream partial/final events back to the meeting room.
   *
   * Chunks are processed concurrently (bounded) so a slow provider does not
   * serialize every chunk into one growing latency. A real partial transcript
   * with the source text is emitted as soon as STT finishes, before translation.
   */
  @SubscribeMessage('meeting:audio-chunk')
  async handleAudioChunk(
    client: AuthenticatedSocket,
    payload: AudioChunkPayload,
  ): Promise<void> {
    const userId = client.data.userId;

    if (!userId) {
      return;
    }

    const meeting = await this.prisma.meeting.findFirst({
      where: { id: payload.meetingId, userId },
    });

    if (!meeting) {
      client.emit('meeting:error', { message: 'Meeting not found' });
      return;
    }

    const audio = Buffer.from(payload.audioBase64, 'base64');
    if (audio.length === 0 || audio.length > MAX_CHUNK_BYTES) {
      client.emit('meeting:error', { message: 'Invalid audio chunk size' });
      return;
    }

    const key = `meetings/${userId}/${payload.meetingId}/${Date.now()}.webm`;
    await this.storage.save(key, audio);

    const chunkId = key;
    const room = this.room('meeting', payload.meetingId);

    const accepted = await this.limiter.run(async () => {
      try {
        const localPath = await this.storage.getLocalPath(key);
        const transcription = await this.transcription.transcribeFile(
          localPath,
          meeting.sourceLanguage ?? undefined,
        );

        const subtitleSegments = splitIntoSubtitleSegments(
          transcription.segments,
          payload.startMs ?? 0,
          transcription.durationMs ?? 0,
        );

        if (subtitleSegments.length === 0) {
          // Nothing intelligible in this chunk. Tell the client so it can keep
          // showing "listening" instead of looking frozen, and skip the (paid)
          // translation call entirely.
          this.server.to(room).emit('transcript:silence', {
            meetingId: payload.meetingId,
            chunkId,
          });
          return;
        }

        const partialSourceText = subtitleSegments
          .map((segment) => segment.sourceText)
          .join(' ');
        const firstStartMs = subtitleSegments[0]!.startMs;
        const lastEndMs = subtitleSegments[subtitleSegments.length - 1]!.endMs;

        // Partial: show the source lines immediately so the UI updates as soon as
        // STT returns, without waiting for the translation call.
        this.server.to(room).emit('transcript:partial', {
          meetingId: payload.meetingId,
          chunkId,
          sourceText: partialSourceText,
          segments: subtitleSegments,
          startMs: firstStartMs,
          endMs: lastEndMs,
        });

        // Previous finalized lines give the translator pronoun/tense continuity
        // without adding an LLM call. Indexed by (meetingId, startMs).
        const recentSegments = await this.prisma.transcriptSegment.findMany({
          where: { meetingId: payload.meetingId, status: 'FINAL' },
          orderBy: { startMs: 'desc' },
          take: CONTEXT_LINES,
          select: { sourceText: true },
        });

        const translatedSegments = await this.translation.translateSegments(
          subtitleSegments,
          meeting.targetLanguage,
          transcription.detectedLanguage ?? meeting.sourceLanguage ?? undefined,
          {
            previousLines: recentSegments
              .map((segment) => segment.sourceText)
              .reverse(),
          },
        );

        const detectedOrMeetingSource =
          transcription.detectedLanguage ?? meeting.sourceLanguage;

        const savedSegments = await this.prisma.$transaction(
          translatedSegments.map((segment) =>
            this.prisma.transcriptSegment.create({
              data: {
                meetingId: payload.meetingId,
                sourceText: segment.sourceText,
                translatedText: segment.translatedText.trim(),
                sourceLanguage: detectedOrMeetingSource,
                targetLanguage: meeting.targetLanguage,
                startMs: segment.startMs,
                endMs: segment.endMs,
                status: 'FINAL',
              },
            }),
          ),
        );

        for (const saved of savedSegments) {
          this.server.to(room).emit('transcript:final', {
            id: saved.id,
            meetingId: payload.meetingId,
            chunkId,
            sourceText: saved.sourceText,
            translatedText: saved.translatedText,
            startMs: saved.startMs,
            endMs: saved.endMs,
          });
        }

        await this.usage.record({
          userId,
          kind: 'TRANSCRIPTION',
          model: this.config.get<string>('ai.transcriptionModel') ?? 'unknown',
          inputUnits: Math.round((transcription.durationMs || 0) / 1000),
          resourceType: 'MEETING',
          resourceId: payload.meetingId,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Chunk failed';
        this.logger.error(
          `Audio chunk failed for ${payload.meetingId}: ${message}`,
        );
        client.emit('meeting:error', { message: 'Failed to process audio chunk' });
      } finally {
        await this.storage.remove(key);
        await this.storage.releaseLocalPath(key).catch(() => undefined);
      }
    });

    if (!accepted) {
      client.emit('meeting:error', {
        message: 'Server is busy; audio chunk dropped. Try a longer chunk interval.',
      });
    }
  }
}
