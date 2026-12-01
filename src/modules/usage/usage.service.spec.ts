import { describe, expect, it, vi } from 'vitest';
import { UsageService } from './usage.service.js';
import type { PrismaService } from '../../database/prisma.service.js';

function makePrisma(records: Array<{ kind: string; costUsd: number }> = []) {
  return {
    usageRecord: {
      create: vi.fn().mockResolvedValue({}),
      findMany: vi.fn().mockResolvedValue(
        records.map((record) => ({ ...record, inputUnits: 0, outputUnits: 0 })),
      ),
    },
  } as unknown as PrismaService;
}

describe('UsageService', () => {
  it('computes transcription cost from minutes', async () => {
    const prisma = makePrisma();
    const service = new UsageService(prisma);

    await service.record({
      userId: 'u1',
      kind: 'TRANSCRIPTION',
      model: 'whisper-1',
      inputUnits: 10,
    });

    const createArg = (prisma.usageRecord.create as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(createArg.data.costUsd).toBeCloseTo(0.06, 6); // 10 min * 0.006
  });

  it('uses a per-kind fallback price for unknown models', async () => {
    const prisma = makePrisma();
    const service = new UsageService(prisma);

    await service.record({
      userId: 'u1',
      kind: 'SUMMARY',
      model: 'unknown-model',
      inputUnits: 500,
    });

    const createArg = (prisma.usageRecord.create as ReturnType<typeof vi.fn>).mock.calls[0][0];
    // SUMMARY fallback is 0.00000015 * 500
    expect(createArg.data.costUsd).toBeCloseTo(0.000075, 6);
  });

  it('aggregates total cost and counts by kind', async () => {
    const prisma = makePrisma([
      { kind: 'TRANSCRIPTION', costUsd: 0.06 },
      { kind: 'TRANSCRIPTION', costUsd: 0.03 },
      { kind: 'TRANSLATION', costUsd: 0.001 },
    ]);
    const service = new UsageService(prisma);

    const summary = await service.summarizeForUser('u1');

    expect(summary.totalRecords).toBe(3);
    expect(summary.totalCostUsd).toBeCloseTo(0.091, 6);
    expect(summary.byKind.TRANSCRIPTION).toBe(2);
    expect(summary.byKind.TRANSLATION).toBe(1);
  });
});
