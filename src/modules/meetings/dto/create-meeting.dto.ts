import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export const MEETING_LANGUAGES = [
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

export class CreateTabSessionDto {
  @ApiPropertyOptional({ example: 'YouTube — AI keynote' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string;

  @ApiPropertyOptional({
    description: 'The page URL being translated (for reference only)',
    example: 'https://www.youtube.com/watch?v=...',
  })
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  sourceUrl?: string;

  @ApiPropertyOptional({ enum: MEETING_LANGUAGES, description: 'Auto-detect if omitted' })
  @IsOptional()
  @IsIn(MEETING_LANGUAGES)
  sourceLanguage?: (typeof MEETING_LANGUAGES)[number];

  @ApiProperty({ enum: MEETING_LANGUAGES, example: 'vi' })
  @IsIn(MEETING_LANGUAGES)
  targetLanguage!: (typeof MEETING_LANGUAGES)[number];
}

export class CreateMeetingDto {
  @ApiPropertyOptional({ example: 'Weekly sync' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string;

  @ApiPropertyOptional({ enum: MEETING_LANGUAGES, description: 'Auto-detect if omitted' })
  @IsOptional()
  @IsIn(MEETING_LANGUAGES)
  sourceLanguage?: (typeof MEETING_LANGUAGES)[number];

  @ApiProperty({ enum: MEETING_LANGUAGES, example: 'vi' })
  @IsIn(MEETING_LANGUAGES)
  targetLanguage!: (typeof MEETING_LANGUAGES)[number];
}
