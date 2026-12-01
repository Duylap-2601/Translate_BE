import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import { MeetingSummaryProcessor } from './meeting-summary.processor.js';
import type { PrismaService } from '../../database/prisma.service.js';
import type { SummariesService } from '../../modules/summaries/summaries.service.js';
import type { UsageService } from '../../modules/usage/usage.service.js';

function buildDeps(segments: Array<{ sourceText: string; translatedText: string | null }> = []) {
  const prisma = {
    meeting: {
      findUnique: vi.fn().mockResolvedValue({
        id: 'm1',
        title: 'Sync',
        targetLanguage: 'vi',
        segments: segments.map((s) => ({ ...s, startMs: 0 })),
      }),
    },
    meetingSummary: {
      upsert: vi.fn().mockResolvedValue({}),
    },
  } as unknown as PrismaService;

  const summaries = {
    generate: vi.fn().mockResolvedValue({
      overview: 'overview text',
      keyPoints: ['k1'],
      actionItems: [{ description: 'a1' }],
      model: 'gpt-4o-mini',
    }),
  } as unknown as SummariesService;

  const usage = { record: vi.fn().mockResolvedValue(undefined) } as unknown as UsageService;

  return { prisma, summaries, usage };
}

describe('MeetingSummaryProcessor', () => {
  let deps: ReturnType<typeof buildDeps>;
  let processor: MeetingSummaryProcessor;

  beforeEach(() => {
    deps = buildDeps([{ sourceText: 'hello', translatedText: 'xin chào' }]);
    processor = new MeetingSummaryProcessor(deps.prisma, deps.summaries, deps.usage);
  });

  it('generates and upserts a summary', async () => {
    await processor.process({ name: 'summarize-meeting', data: { meetingId: 'm1', userId: 'u1' } } as Job<{ meetingId: string; userId: string }>);

    expect(deps.summaries.generate).toHaveBeenCalledOnce();
    expect(deps.prisma.meetingSummary.upsert).toHaveBeenCalledOnce();
    expect(deps.usage.record).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'SUMMARY', resourceId: 'm1' }),
    );
  });

  it('skips when there are no segments', async () => {
    const emptyDeps = buildDeps([]);
    const emptyProcessor = new MeetingSummaryProcessor(emptyDeps.prisma, emptyDeps.summaries, emptyDeps.usage);

    await emptyProcessor.process({ name: 'summarize-meeting', data: { meetingId: 'm1', userId: 'u1' } } as Job<{ meetingId: string; userId: string }>);

    expect(emptyDeps.summaries.generate).not.toHaveBeenCalled();
    expect(emptyDeps.prisma.meetingSummary.upsert).not.toHaveBeenCalled();
  });

  it('ignores unrelated job names', async () => {
    await processor.process({ name: 'other', data: { meetingId: 'm1', userId: 'u1' } } as Job<{ meetingId: string; userId: string }>);
    expect(deps.summaries.generate).not.toHaveBeenCalled();
  });
});
