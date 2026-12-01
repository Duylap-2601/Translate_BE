import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';

import {
  CurrentUser,
  type AuthenticatedUser,
} from '../../common/decorators/current-user.decorator.js';
import { MeetingsService } from './meetings.service.js';
import {
  CreateMeetingDto,
  CreateTabSessionDto,
} from './dto/create-meeting.dto.js';

@ApiTags('meetings')
@ApiBearerAuth()
@Controller('meetings')
export class MeetingsController {
  constructor(private readonly meetingsService: MeetingsService) {}

  @Post()
  @ApiOperation({ summary: 'Create a meeting session' })
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateMeetingDto,
  ) {
    return this.meetingsService.create(user.id, dto);
  }

  @Post('tab-sessions')
  @ApiOperation({
    summary: 'Create a browser-tab session (extension: YouTube/Facebook)',
  })
  createTabSession(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateTabSessionDto,
  ) {
    return this.meetingsService.createTabSession(user.id, dto);
  }

  @Get()
  @ApiOperation({ summary: 'List the current user meetings' })
  list(@CurrentUser() user: AuthenticatedUser) {
    return this.meetingsService.list(user.id);
  }

  @Get(':meetingId')
  @ApiOperation({ summary: 'Meeting detail with transcript and summary' })
  getOne(
    @CurrentUser() user: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
  ) {
    return this.meetingsService.getById(user.id, meetingId);
  }

  @Get(':meetingId/transcript')
  @ApiOperation({ summary: 'Meeting transcript segments' })
  transcript(
    @CurrentUser() user: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
  ) {
    return this.meetingsService.getTranscript(user.id, meetingId);
  }

  @Get(':meetingId/summary')
  @ApiOperation({ summary: 'Meeting summary' })
  summary(
    @CurrentUser() user: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
  ) {
    return this.meetingsService.getSummary(user.id, meetingId);
  }

  @Post(':meetingId/start')
  @ApiOperation({ summary: 'Start a meeting recording session' })
  start(
    @CurrentUser() user: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
  ) {
    return this.meetingsService.start(user.id, meetingId);
  }

  @Post(':meetingId/stop')
  @ApiOperation({ summary: 'Stop a meeting and enqueue summary generation' })
  stop(
    @CurrentUser() user: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
  ) {
    return this.meetingsService.stop(user.id, meetingId);
  }

  @Delete(':meetingId')
  @ApiOperation({ summary: 'Delete a meeting and its data' })
  remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('meetingId', new ParseUUIDPipe()) meetingId: string,
  ) {
    return this.meetingsService.remove(user.id, meetingId);
  }
}
