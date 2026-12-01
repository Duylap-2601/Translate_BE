import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export const SUPPORTED_SOURCE_LANGUAGES = [
  'auto',
  'en',
  'vi',
  'ja',
  'ko',
  'zh',
  'fr',
  'de',
  'es',
  'th',
] as const;

export const SUPPORTED_TARGET_LANGUAGES = [
  'vi',
  'en',
  'ja',
  'ko',
  'zh',
  'fr',
  'de',
  'es',
  'th',
] as const;

export class CreateVideoDto {
  @ApiPropertyOptional({ example: 'My video' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string;

  @ApiPropertyOptional({
    enum: SUPPORTED_SOURCE_LANGUAGES,
    default: 'auto',
    description: 'Source language or "auto" for detection',
  })
  @IsOptional()
  @IsIn(SUPPORTED_SOURCE_LANGUAGES)
  sourceLanguage?: (typeof SUPPORTED_SOURCE_LANGUAGES)[number];

  @ApiProperty({ enum: SUPPORTED_TARGET_LANGUAGES, example: 'vi' })
  @IsIn(SUPPORTED_TARGET_LANGUAGES)
  targetLanguage!: (typeof SUPPORTED_TARGET_LANGUAGES)[number];
}
