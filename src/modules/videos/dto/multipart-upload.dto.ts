import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import {
  SUPPORTED_SOURCE_LANGUAGES,
  SUPPORTED_TARGET_LANGUAGES,
} from './create-video.dto.js';

export const MAX_UPLOAD_PARTS = 10_000;
export const MAX_UPLOAD_ID_LENGTH = 2048;

export class InitMultipartUploadDto {
  @ApiProperty({ example: 'lecture.mp4' })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  filename!: string;

  @ApiPropertyOptional({ example: 734003200 })
  @IsOptional()
  @IsInt()
  @Min(1)
  sizeBytes?: number;

  @ApiPropertyOptional({ example: 'video/mp4' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  contentType?: string;
}

export class PresignUploadPartDto {
  @ApiProperty()
  @IsString()
  @MaxLength(500)
  key!: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_UPLOAD_ID_LENGTH)
  uploadId!: string;

  @ApiProperty({ minimum: 1, maximum: MAX_UPLOAD_PARTS })
  @IsInt()
  @Min(1)
  @Max(MAX_UPLOAD_PARTS)
  partNumber!: number;
}

export class UploadedPartDto {
  @ApiProperty({ minimum: 1, maximum: MAX_UPLOAD_PARTS })
  @IsInt()
  @Min(1)
  @Max(MAX_UPLOAD_PARTS)
  partNumber!: number;

  @ApiProperty({ example: '"d41d8cd98f00b204e9800998ecf8427e"' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  etag!: string;
}

export class CompleteMultipartUploadDto {
  @ApiProperty()
  @IsString()
  @MaxLength(500)
  key!: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_UPLOAD_ID_LENGTH)
  uploadId!: string;

  @ApiProperty({ type: [UploadedPartDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_UPLOAD_PARTS)
  @ValidateNested({ each: true })
  @Type(() => UploadedPartDto)
  parts!: UploadedPartDto[];

  @ApiPropertyOptional({ example: 'lecture.mp4' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  filename?: string;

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

export class AbortMultipartUploadDto {
  @ApiProperty()
  @IsString()
  @MaxLength(500)
  key!: string;

  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(MAX_UPLOAD_ID_LENGTH)
  uploadId!: string;
}
