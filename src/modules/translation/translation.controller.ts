import {
  BadGatewayException,
  Body,
  Controller,
  Logger,
  Post,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';

import {
  CurrentUser,
  type AuthenticatedUser,
} from '../../common/decorators/current-user.decorator.js';
import { sanitizeErrorMessage } from '../../queue/processing-stage.js';
import { UsageService } from '../usage/usage.service.js';
import { TranslateLinesDto } from './dto/translate-lines.dto.js';
import { TranslationService } from './translation.service.js';

@ApiTags('translation')
@ApiBearerAuth()
@Controller('translation')
export class TranslationController {
  private readonly logger = new Logger(TranslationController.name);

  constructor(
    private readonly translationService: TranslationService,
    private readonly usage: UsageService,
    private readonly config: ConfigService,
  ) {}

  @Post('lines')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Translate a bounded array of caption lines, preserving order',
  })
  async translateLines(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: TranslateLinesDto,
  ): Promise<{ translations: string[] }> {
    let translations: string[];
    try {
      translations = await this.translationService.translateLines(
        dto.lines,
        dto.targetLanguage,
        dto.sourceLanguage,
        { mode: dto.mode, title: dto.title },
      );
    } catch (error) {
      // Provider failures carry upstream text (which may include credentials or
      // internal endpoint detail): never let it reach the client raw.
      const message = sanitizeErrorMessage(
        error instanceof Error ? error.message : String(error),
      ).slice(0, 300);
      this.logger.error(`translation/lines failed: ${message}`);
      throw new BadGatewayException(message);
    }

    await this.recordUsage(user.id, dto.lines, translations);

    return { translations };
  }

  /** Usage is a side effect: a recording failure never fails the request. */
  private async recordUsage(
    userId: string,
    lines: string[],
    translations: string[],
  ): Promise<void> {
    try {
      await this.usage.record({
        userId,
        kind: 'TRANSLATION',
        model: this.config.get<string>('ai.translationModel') ?? 'unknown',
        inputUnits: lines.reduce((sum, line) => sum + line.length, 0),
        outputUnits: translations.reduce((sum, line) => sum + line.length, 0),
      });
    } catch (error) {
      this.logger.warn(
        `Usage recording skipped for translation/lines: ${sanitizeErrorMessage(
          error instanceof Error ? error.message : String(error),
        )}`,
      );
    }
  }
}
