import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Validate,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';

import { SUPPORTED_TARGET_LANGUAGES } from '../../videos/dto/create-video.dto.js';

export const TRANSLATE_LINE_MODES = ['speech', 'music'] as const;
export type TranslateLineMode = (typeof TRANSLATE_LINE_MODES)[number];

/** BCP-47 tag or `auto`. */
const SOURCE_LANGUAGE_PATTERN = /^(auto|[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*)$/;

const MAX_LINES = 100;
const MAX_LINE_CHARS = 500;
const MAX_TOTAL_NON_WHITESPACE = 15_000;

/** Sum of every non-whitespace character across all lines. */
function totalNonWhitespace(lines: string[]): number {
  return lines.reduce(
    (sum, line) => sum + line.replace(/\s/g, '').length,
    0,
  );
}

@ValidatorConstraint({ name: 'totalNonWhitespaceMax', async: false })
class TotalNonWhitespaceMaxConstraint implements ValidatorConstraintInterface {
  validate(lines: unknown): boolean {
    if (!Array.isArray(lines)) {
      return true; // `@IsArray` reports the shape error.
    }
    return totalNonWhitespace(
      lines.filter((line): line is string => typeof line === 'string'),
    ) <= MAX_TOTAL_NON_WHITESPACE;
  }

  defaultMessage(): string {
    return `total non-whitespace characters across lines must not exceed ${MAX_TOTAL_NON_WHITESPACE}`;
  }
}

export class TranslateLinesDto {
  @ApiProperty({
    type: [String],
    minItems: 1,
    maxItems: MAX_LINES,
    example: ['大家好，我是王宇', ''],
  })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_LINES)
  @IsString({ each: true })
  @MaxLength(MAX_LINE_CHARS, { each: true })
  @Validate(TotalNonWhitespaceMaxConstraint)
  lines!: string[];

  @ApiProperty({ enum: SUPPORTED_TARGET_LANGUAGES, example: 'vi' })
  @IsIn(SUPPORTED_TARGET_LANGUAGES)
  targetLanguage!: (typeof SUPPORTED_TARGET_LANGUAGES)[number];

  @ApiPropertyOptional({
    description: "BCP-47 source tag or 'auto'",
    example: 'zh-Hans',
  })
  @IsOptional()
  @IsString()
  @MaxLength(16)
  @Matches(SOURCE_LANGUAGE_PATTERN, { message: 'sourceLanguage must be a BCP-47 tag or "auto"' })
  sourceLanguage?: string;

  @ApiPropertyOptional({ enum: TRANSLATE_LINE_MODES, default: 'speech' })
  @IsOptional()
  @IsIn(TRANSLATE_LINE_MODES)
  mode?: TranslateLineMode;

  @ApiPropertyOptional({ maxLength: 200, example: 'Biển, Đảo Và Em' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  title?: string;
}
