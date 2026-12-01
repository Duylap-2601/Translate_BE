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
import { TranslationService } from '../../modules/translation/translation.service.js';
import {
  STORAGE_SERVICE,
  type StorageService,
} from '../../modules/storage/storage.interface.js';
import { UsageService } from '../../modules/usage/usage.service.js';
import type { JwtPayload } from '../../modules/auth/auth.service.js';
import { ChunkLimiter } from '../chunk-limiter.js';

interface AuthenticatedSocket extends Socket {
  data: {
    userId?: string;
    email?: string;
    meetingId?: string;
  };
}

interface AudioChunkPayload {
  meetingId: string;
  audioBase64: string;
  startMs?: number;
  endMs?: number;
}

const MAX_CHUNK_BYTES = 10 * 1024 * 1024;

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
  private readonly limiter = new ChunkLimiter(3, 6);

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
  ) {}

  private room(prefix: 'meeting' | 'video', id: string): string {
    return `${prefix}:${id}`;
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
    if (client.data.meetingId) {
      void client.leave(this.room('meeting', client.data.meetingId));
    }
    this.logger.log(`Socket disconnected: ${client.id}`);
  }

  emitProcessingProgress(
    room: string,
    payload: { jobId: string; progress: number; resourceId: string },
  ): void {
    this.server.to(room).emit('processing:progress', payload);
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
    void client.leave(this.room('meeting', payload.meetingId));
    client.data.meetingId = undefined;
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

        const sourceText =
          transcription.segments
            .map((segment) => segment.sourceText)
            .join(' ')
            .trim() || '';

        if (!sourceText) {
          // Nothing intelligible in this chunk. Tell the client so it can keep
          // showing "listening" instead of looking frozen, and skip the (paid)
          // translation call entirely.
          this.server.to(room).emit('transcript:silence', {
            meetingId: payload.meetingId,
            chunkId,
          });
          return;
        }

        // Partial: show the source text immediately so the UI updates per word
        // group instead of waiting for the (slower) translation call.
        this.server.to(room).emit('transcript:partial', {
          meetingId: payload.meetingId,
          chunkId,
          sourceText,
          startMs: payload.startMs ?? 0,
          endMs: payload.endMs ?? transcription.durationMs ?? 0,
        });

        const translatedSegments = await this.translation.translateSegments(
          transcription.segments,
          meeting.targetLanguage,
          transcription.detectedLanguage ?? meeting.sourceLanguage ?? undefined,
        );

        const translatedText = translatedSegments
          .map((segment) => segment.translatedText)
          .join(' ')
          .trim();

        const startMs = payload.startMs ?? 0;
        const endMs = payload.endMs ?? transcription.durationMs ?? 0;

        const saved = await this.prisma.transcriptSegment.create({
          data: {
            meetingId: payload.meetingId,
            sourceText,
            translatedText,
            sourceLanguage:
              transcription.detectedLanguage ?? meeting.sourceLanguage,
            targetLanguage: meeting.targetLanguage,
            startMs,
            endMs,
            status: 'FINAL',
          },
        });

        this.server.to(room).emit('transcript:final', {
          id: saved.id,
          meetingId: payload.meetingId,
          chunkId,
          sourceText: saved.sourceText,
          translatedText: saved.translatedText,
          startMs: saved.startMs,
          endMs: saved.endMs,
        });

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
