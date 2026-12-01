import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

export class ListVideosQueryDto {
  @ApiPropertyOptional({ default: 20, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @ApiPropertyOptional({ default: 0, minimum: 0 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number = 0;

  @ApiPropertyOptional({
    enum: ['QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED'],
  })
  @IsOptional()
  @IsIn(['QUEUED', 'PROCESSING', 'COMPLETED', 'FAILED'])
  status?: 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
}
