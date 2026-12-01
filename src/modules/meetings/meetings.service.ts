import {
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';

import { PrismaService } from '../../database/prisma.service.js';
import { RealtimeGateway } from '../../realtime/gateways/realtime.gateway.js';
import { QueueService } from '../../queue/queue.service.js';
import type {
  CreateMeetingDto,
  CreateTabSessionDto,
} from './dto/create-meeting.dto.js';

@Injectable()
export class MeetingsService {
  private readonly logger = new Logger(MeetingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeGateway,
    private readonly queue: QueueService,
  ) {}

  async create(userId: string, dto: CreateMeetingDto) {
    const meeting = await this.prisma.meeting.create({
      data: {
        userId,
        title: dto.title?.trim() || 'Untitled meeting',
        sessionType: 'MEETING',
        sourceLanguage: dto.sourceLanguage ?? null,
        targetLanguage: dto.targetLanguage,
        status: 'SCHEDULED',
      },
    });

    return meeting;
  }

  /** Create a browser-tab session (used by the extension for YouTube/Facebook). */
  async createTabSession(userId: string, dto: CreateTabSessionDto) {
    const meeting = await this.prisma.meeting.create({
      data: {
        userId,
        title: dto.title?.trim() || 'Tab session',
        sessionType: 'TAB',
        sourceUrl: dto.sourceUrl ?? null,
        sourceLanguage: dto.sourceLanguage ?? null,
        targetLanguage: dto.targetLanguage,
        status: 'SCHEDULED',
      },
    });

    return meeting;
  }

  async list(userId: string) {
    const meetings = await this.prisma.meeting.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { segments: true } } },
    });

    return meetings.map((meeting) => ({
      ...meeting,
      segmentCount: meeting._count.segments,
    }));
  }

  async getById(userId: string, meetingId: string) {
    await this.assertOwnership(userId, meetingId);

    return this.prisma.meeting.findUniqueOrThrow({
      where: { id: meetingId },
      include: {
        segments: { orderBy: { startMs: 'asc' } },
        summary: true,
      },
    });
  }

  async getTranscript(userId: string, meetingId: string) {
    await this.assertOwnership(userId, meetingId);

    return this.prisma.transcriptSegment.findMany({
      where: { meetingId },
      orderBy: { startMs: 'asc' },
    });
  }

  async getSummary(userId: string, meetingId: string) {
    await this.assertOwnership(userId, meetingId);

    return this.prisma.meetingSummary.findUnique({ where: { meetingId } });
  }

  async start(userId: string, meetingId: string) {
    await this.assertOwnership(userId, meetingId);

    const meeting = await this.prisma.meeting.update({
      where: { id: meetingId },
      data: { status: 'RECORDING', startedAt: new Date() },
    });

    this.realtime.emitMeetingStatus(meetingId, { status: 'RECORDING' });
    this.logger.log(`Meeting ${meetingId} started`);

    return meeting;
  }

  async stop(userId: string, meetingId: string) {
    await this.assertOwnership(userId, meetingId);

    const meeting = await this.prisma.meeting.update({
      where: { id: meetingId },
      data: { status: 'COMPLETED', endedAt: new Date() },
    });

    this.realtime.emitMeetingStatus(meetingId, { status: 'COMPLETED' });
    await this.queue.enqueueMeetingSummary({ meetingId, userId });
    this.logger.log(`Meeting ${meetingId} stopped; summary queued`);

    return meeting;
  }

  async remove(userId: string, meetingId: string) {
    await this.assertOwnership(userId, meetingId);
    await this.prisma.meeting.delete({ where: { id: meetingId } });
    return { deleted: true as const };
  }

  private async assertOwnership(userId: string, meetingId: string) {
    const meeting = await this.prisma.meeting.findFirst({
      where: { id: meetingId, userId },
    });

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    return meeting;
  }
}
