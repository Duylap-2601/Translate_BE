import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service.js';

/**
 * Rough public list prices (USD) per unit. These are configurable estimates,
 * not billing-grade figures. Unknown models fall back to a per-kind default so
 * cost tracking never silently reports zero for a real provider.
 */
const PRICES: Record<string, { unit: 'token' | 'minute' | 'char'; usd: number }> = {
  // OpenAI
  'whisper-1': { unit: 'minute', usd: 0.006 },
  'gpt-4o-mini': { unit: 'token', usd: 0.00000015 },
  'tts-1': { unit: 'char', usd: 0.000015 },
  // Groq (usually free tier; kept for reference)
  'whisper-large-v3-turbo': { unit: 'minute', usd: 0.0006 },
  'openai/gpt-oss-20b': { unit: 'token', usd: 0.0000006 },
  'canopylabs/orpheus-v1-english': { unit: 'char', usd: 0 },
  'canopylabs/orpheus-arabic-saudi': { unit: 'char', usd: 0 },
  'playai-tts': { unit: 'char', usd: 0 },
};

/** Fallback unit price per usage kind when the model is not listed above. */
const FALLBACK_PRICE: Record<
  'TRANSCRIPTION' | 'TRANSLATION' | 'TEXT_TO_SPEECH' | 'SUMMARY',
  number
> = {
  TRANSCRIPTION: 0.006,
  TRANSLATION: 0.00000015,
  TEXT_TO_SPEECH: 0.000015,
  SUMMARY: 0.00000015,
};

export type UsageKind =
  | 'TRANSCRIPTION'
  | 'TRANSLATION'
  | 'TEXT_TO_SPEECH'
  | 'SUMMARY';

export interface UsageInput {
  userId: string;
  kind: UsageKind;
  model: string;
  inputUnits?: number;
  outputUnits?: number;
  resourceType?: 'VIDEO' | 'MEETING';
  resourceId?: string;
}

@Injectable()
export class UsageService {
  private readonly logger = new Logger(UsageService.name);

  constructor(private readonly prisma: PrismaService) {}

  private estimateCost(input: UsageInput, units: number): number {
    const price = PRICES[input.model];
    const usd = price ? price.usd : FALLBACK_PRICE[input.kind];
    return Number((usd * units).toFixed(6));
  }

  async record(input: UsageInput): Promise<void> {
    const units =
      input.kind === 'TRANSCRIPTION'
        ? input.inputUnits ?? 0
        : input.kind === 'TEXT_TO_SPEECH'
          ? input.inputUnits ?? 0
          : (input.inputUnits ?? 0) + (input.outputUnits ?? 0);

    const costUsd = this.estimateCost(input, units);

    await this.prisma.usageRecord.create({
      data: {
        userId: input.userId,
        kind: input.kind,
        model: input.model,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        inputUnits: input.inputUnits ?? 0,
        outputUnits: input.outputUnits ?? 0,
        costUsd,
      },
    });
  }

  async summarizeForUser(userId: string) {
    const records = await this.prisma.usageRecord.findMany({
      where: { userId },
      select: { kind: true, costUsd: true, inputUnits: true, outputUnits: true },
    });

    const totalCostUsd = records.reduce(
      (sum, record) => sum + Number(record.costUsd),
      0,
    );

    const byKind = records.reduce<Record<string, number>>((acc, record) => {
      acc[record.kind] = (acc[record.kind] ?? 0) + 1;
      return acc;
    }, {});

    return {
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
      totalRecords: records.length,
      byKind,
    };
  }
}
