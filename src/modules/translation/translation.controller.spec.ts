import { describe, expect, it, vi, type Mock } from 'vitest';
import { BadGatewayException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { TranslateLinesDto } from './dto/translate-lines.dto.js';
import { TranslationController } from './translation.controller.js';
import type { TranslationService } from './translation.service.js';
import type { UsageService } from '../usage/usage.service.js';
import type { ConfigService } from '@nestjs/config';

const USER_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

async function dtoErrors(payload: unknown): Promise<string[]> {
  const errors = await validate(plainToInstance(TranslateLinesDto, payload));
  return errors.flatMap((error) =>
    Object.values(error.constraints ?? {}),
  );
}

function makeController(overrides?: {
  translateLines?: Mock;
  record?: Mock;
}) {
  const translateLines =
    overrides?.translateLines ?? vi.fn().mockResolvedValue(['Xin chào', '']);
  const record = overrides?.record ?? vi.fn().mockResolvedValue(undefined);
  const controller = new TranslationController(
    { translateLines } as unknown as TranslationService,
    { record } as unknown as UsageService,
    { get: () => 'test-model' } as unknown as ConfigService,
  );
  return { controller, translateLines, record };
}

describe('TranslateLinesDto (TC-001)', () => {
  it('accepts a valid payload with a BCP-47 source tag and music mode', async () => {
    const errors = await dtoErrors({
      lines: ['大家好，我是王宇', ''],
      targetLanguage: 'vi',
      sourceLanguage: 'zh-Hans',
      mode: 'music',
      title: 'Biển, Đảo Và Em',
    });

    expect(errors).toEqual([]);
  });

  it("accepts sourceLanguage 'auto' and an omitted mode", async () => {
    const errors = await dtoErrors({
      lines: ['Hello'],
      targetLanguage: 'en',
      sourceLanguage: 'auto',
    });

    expect(errors).toEqual([]);
  });

  it('rejects an empty lines array', async () => {
    expect(await dtoErrors({ lines: [], targetLanguage: 'vi' })).not.toEqual([]);
  });

  it('rejects more than 100 lines', async () => {
    const errors = await dtoErrors({
      lines: Array.from({ length: 101 }, () => 'a'),
      targetLanguage: 'vi',
    });
    expect(errors).not.toEqual([]);
  });

  it('rejects a single line longer than 500 chars', async () => {
    const errors = await dtoErrors({
      lines: ['a'.repeat(501)],
      targetLanguage: 'vi',
    });
    expect(errors).not.toEqual([]);
  });

  it('rejects a total of more than 15,000 non-whitespace chars', async () => {
    const errors = await dtoErrors({
      lines: Array.from({ length: 40 }, () => 'a'.repeat(400)),
      targetLanguage: 'vi',
    });
    expect(errors.some((message) => /15_?000|15000/.test(message))).toBe(true);
  });

  it('rejects an unsupported target language', async () => {
    const errors = await dtoErrors({ lines: ['Hello'], targetLanguage: 'xx' });
    expect(errors).not.toEqual([]);
  });

  it('rejects an invalid sourceLanguage and mode', async () => {
    const errors = await dtoErrors({
      lines: ['Hello'],
      targetLanguage: 'vi',
      sourceLanguage: 'not a tag!',
      mode: 'karaoke',
    });
    expect(errors.length).toBeGreaterThanOrEqual(2);
  });
});

describe('TranslationController (TC-003)', () => {
  it('returns the translations and records usage with source/output char counts', async () => {
    const { controller, record } = makeController();
    const dto = plainToInstance(TranslateLinesDto, {
      lines: ['Hello world', ''],
      targetLanguage: 'vi',
      sourceLanguage: 'en',
    });

    const result = await controller.translateLines(
      { id: USER_ID, email: 'u@example.com' },
      dto,
    );

    expect(result).toEqual({ translations: ['Xin chào', ''] });
    expect(record).toHaveBeenCalledWith({
      userId: USER_ID,
      kind: 'TRANSLATION',
      model: 'test-model',
      inputUnits: 'Hello world'.length,
      outputUnits: 'Xin chào'.length,
    });
  });

  it('still returns translations when usage recording fails', async () => {
    const record = vi.fn().mockRejectedValue(new Error('db down'));
    const translateLines = vi.fn().mockResolvedValue(['Xin chào']);
    const { controller } = makeController({ record, translateLines });
    const dto = plainToInstance(TranslateLinesDto, {
      lines: ['Hello'],
      targetLanguage: 'vi',
    });

    await expect(
      controller.translateLines({ id: USER_ID, email: 'u@example.com' }, dto),
    ).resolves.toEqual({ translations: ['Xin chào'] });
  });

  it('surfaces a provider rejection as a 502 with a sanitized message', async () => {
    const translateLines = vi
      .fn()
      .mockRejectedValue(
        new Error('Provider rejected key sk-secret123 at /v1/translate'),
      );
    const { controller } = makeController({ translateLines });
    const dto = plainToInstance(TranslateLinesDto, {
      lines: ['Hello'],
      targetLanguage: 'vi',
    });

    let caught: unknown;
    try {
      await controller.translateLines({ id: USER_ID, email: 'u@example.com' }, dto);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BadGatewayException);
    const error = caught as BadGatewayException;
    expect(error.getStatus()).toBe(502);

    const response = error.getResponse();
    const message =
      typeof response === 'string'
        ? response
        : response && typeof response === 'object' && 'message' in response
          ? String(response.message)
          : '';
    expect(message).toContain('[redacted]');
    expect(message).not.toContain('sk-secret123');
    expect(error.message).not.toContain('sk-secret123');
  });
});
