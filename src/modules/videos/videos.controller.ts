import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { diskStorage } from 'multer';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { extname } from 'node:path';
import type { Response } from 'express';

import {
  CurrentUser,
  type AuthenticatedUser,
} from '../../common/decorators/current-user.decorator.js';
import { VideosService, type VideoDetail } from './videos.service.js';
import { CreateVideoDto } from './dto/create-video.dto.js';
import { ListVideosQueryDto } from './dto/list-videos-query.dto.js';

@ApiTags('videos')
@ApiBearerAuth()
@Controller('videos')
export class VideosController {
  constructor(private readonly videosService: VideosService) {}

  @Post()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: diskStorage({
        destination: tmpdir(),
        filename: (_req, file, callback) => {
          callback(null, `${randomUUID()}${extname(file.originalname)}`);
        },
      }),
    }),
  )
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'targetLanguage'],
      properties: {
        file: { type: 'string', format: 'binary' },
        title: { type: 'string' },
        sourceLanguage: { type: 'string', example: 'auto' },
        targetLanguage: { type: 'string', example: 'vi' },
      },
    },
  })
  @ApiOperation({ summary: 'Upload a video and queue it for processing' })
  upload(
    @CurrentUser() user: AuthenticatedUser,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() dto: CreateVideoDto,
  ): Promise<VideoDetail> {
    return this.videosService.upload(user.id, file, dto);
  }

  @Get()
  @ApiOperation({ summary: 'List the current user videos' })
  list(@CurrentUser() user: AuthenticatedUser, @Query() query: ListVideosQueryDto) {
    return this.videosService.list(user.id, query);
  }

  @Get(':videoId')
  @ApiOperation({ summary: 'Get a video with its bilingual segments' })
  getOne(
    @CurrentUser() user: AuthenticatedUser,
    @Param('videoId', new ParseUUIDPipe()) videoId: string,
  ): Promise<VideoDetail> {
    return this.videosService.getById(user.id, videoId);
  }

  @Delete(':videoId')
  @ApiOperation({ summary: 'Delete a video and its files' })
  remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('videoId', new ParseUUIDPipe()) videoId: string,
  ): Promise<{ deleted: true }> {
    return this.videosService.remove(user.id, videoId);
  }

  @Post(':videoId/voice')
  @ApiOperation({ summary: 'Generate AI voice (TTS) from translated subtitles' })
  generateVoice(
    @CurrentUser() user: AuthenticatedUser,
    @Param('videoId', new ParseUUIDPipe()) videoId: string,
  ) {
    return this.videosService.generateVoice(user.id, videoId);
  }

  @Get(':videoId/voice')
  @ApiOperation({ summary: 'Download the generated voice audio (mp3)' })
  async getVoice(
    @CurrentUser() user: AuthenticatedUser,
    @Param('videoId', new ParseUUIDPipe()) videoId: string,
    @Res() res: Response,
  ): Promise<void> {
    const { data } = await this.videosService.getVoiceFile(user.id, videoId);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', data.length.toString());
    res.end(data);
  }
}
