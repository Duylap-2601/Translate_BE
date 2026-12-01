import { Logger } from '@nestjs/common';
import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';

import { PrismaService } from '../../database/prisma.service.js';
import { SummariesService } from '../../modules/summaries/summaries.service.js';
import { UsageService } from '../../modules/usage/usage.service.js';
import {
  QUEUE_NAMES,
  type MeetingSummaryJobData,
} from '../queue.constants.js';

@Processor(QUEUE_NAMES.meetingSummary)
export class MeetingSummaryProcessor extends WorkerHost {
  private readonly logger = new Logger(MeetingSummaryProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly summaries: SummariesService,
    private readonly usage: UsageService,
  ) {
    super();
  }

  async process(job: Job<MeetingSummaryJobData>): Promise<void> {
    if (job.name !== 'summarize-meeting') {
      return;
    }

    const { meetingId, userId } = job.data;

    const meeting = await this.prisma.meeting.findUnique({
      where: { id: meetingId },
      include: { segments: { orderBy: { startMs: 'asc' } } },
    });

    if (!meeting) {
      this.logger.warn(`Meeting ${meetingId} not found; skipping summary job`);
      return;
    }

    if (meeting.segments.length === 0) {
      this.logger.log(`Meeting ${meetingId} has no segments; skipping summary`);
      return;
    }

    try {
      const result = await this.summaries.generate(meeting.segments, {
        title: meeting.title,
        targetLanguage: meeting.targetLanguage,
      });

      await this.prisma.meetingSummary.upsert({
        where: { meetingId },
        create: {
          meetingId,
          overview: result.overview,
          keyPoints: result.keyPoints,
          actionItems: result.actionItems,
        },
        update: {
          overview: result.overview,
          keyPoints: result.keyPoints,
          actionItems: result.actionItems,
        },
      });

      await this.usage.record({
        userId,
        kind: 'SUMMARY',
        model: result.model,
        inputUnits: meeting.segments.reduce(
          (sum, segment) => sum + segment.sourceText.length,
          0,
        ),
        resourceType: 'MEETING',
        resourceId: meetingId,
      });

      this.logger.log(`Summary generated for meeting ${meetingId}`);
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unknown summary error';
      this.logger.error(`Summary failed for ${meetingId}: ${message}`);
      throw error;
    }
  }
}
