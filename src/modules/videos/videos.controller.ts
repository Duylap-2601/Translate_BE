import {
  Body,
  Controller,
  Delete,
  Get,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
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
import type { Request, Response } from 'express';

import {
  CurrentUser,
  type AuthenticatedUser,
} from '../../common/decorators/current-user.decorator.js';
import { Public } from '../../common/decorators/public.decorator.js';
import type { JwtPayload } from '../auth/auth.service.js';
import { VideosService, type VideoDetail } from './videos.service.js';
import { CreateVideoDto } from './dto/create-video.dto.js';
import { ListVideosQueryDto } from './dto/list-videos-query.dto.js';
import {
  AbortMultipartUploadDto,
  CompleteMultipartUploadDto,
  InitMultipartUploadDto,
  PresignUploadPartDto,
} from './dto/multipart-upload.dto.js';

@ApiTags('videos')
@ApiBearerAuth()
@Controller('videos')
export class VideosController {
  constructor(
    private readonly videosService: VideosService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
  ) {}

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

  @Get('uploads/config')
  @ApiOperation({
    summary: 'Direct-upload support and the configured media size limit',
  })
  getUploadConfig() {
    return this.videosService.getUploadConfig();
  }

  @Post('uploads/init')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Start a direct-to-bucket multipart upload (S3/R2)',
  })
  initMultipartUpload(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: InitMultipartUploadDto,
  ) {
    return this.videosService.initMultipartUpload(user.id, dto);
  }

  @Post('uploads/presign-part')
  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  @ApiOperation({ summary: 'Presign one PUT URL for a multipart part' })
  presignUploadPart(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: PresignUploadPartDto,
  ) {
    return this.videosService.presignUploadPart(user.id, dto);
  }

  @Post('uploads/complete')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({
    summary: 'Complete a multipart upload and queue the video',
  })
  completeMultipartUpload(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CompleteMultipartUploadDto,
  ): Promise<VideoDetail> {
    return this.videosService.completeMultipartUpload(user.id, dto);
  }

  @Post('uploads/abort')
  @ApiOperation({ summary: 'Abort a multipart upload and discard its parts' })
  abortMultipartUpload(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: AbortMultipartUploadDto,
  ) {
    return this.videosService.abortMultipartUpload(user.id, dto);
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

  @Public()
  @Get(':videoId/file')
  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  @ApiOperation({ summary: 'Stream the uploaded video file (supports HTTP Range)' })
  async getVideoFile(
    @Param('videoId', new ParseUUIDPipe()) videoId: string,
    @Query('token') queryToken: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const authHeader = req.headers.authorization;
    const bearer =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : undefined;
    const token = bearer || queryToken?.trim();
    if (!token) {
      throw new UnauthorizedException('Missing authentication token');
    }

    let payload: JwtPayload;
    try {
      payload = await this.jwtService.verifyAsync<JwtPayload>(token, {
        secret: this.config.get<string>('jwt.accessSecret'),
      });
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }

    const result = await this.videosService.openVideoStream(
      payload.sub,
      videoId,
      req.headers.range,
    );

    if ('redirectUrl' in result) {
      res.setHeader('Cache-Control', 'no-store');
      res.redirect(HttpStatus.FOUND, result.redirectUrl);
      return;
    }

    res.status(
      result.contentRange ? HttpStatus.PARTIAL_CONTENT : HttpStatus.OK,
    );
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'private, max-age=300');
    if (result.contentLength !== undefined) {
      res.setHeader('Content-Length', result.contentLength.toString());
    }
    if (result.contentRange) {
      res.setHeader('Content-Range', result.contentRange);
    }

    result.stream.on('error', () => {
      if (!res.headersSent) {
        res.status(HttpStatus.NOT_FOUND).end();
      } else {
        res.destroy();
      }
    });
    result.stream.pipe(res);
  }

  @Post(':videoId/summary')
  @ApiOperation({ summary: 'Generate or refresh overview and key points for a video' })
  generateSummary(
    @CurrentUser() user: AuthenticatedUser,
    @Param('videoId', new ParseUUIDPipe()) videoId: string,
  ) {
    return this.videosService.generateSummary(user.id, videoId);
  }

  @Post(':videoId/retry')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: 'Retry processing for a failed or stalled video' })
  retry(
    @CurrentUser() user: AuthenticatedUser,
    @Param('videoId', new ParseUUIDPipe()) videoId: string,
  ): Promise<VideoDetail> {
    return this.videosService.retryProcessing(user.id, videoId);
  }
}
