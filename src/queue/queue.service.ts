import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import {
  QUEUE_NAMES,
  type MeetingSummaryJobData,
  type VideoJobData,
  type VideoVoiceJobData,
} from './queue.constants.js';

const JOB_OPTIONS = {
  attempts: 2,
  backoff: { type: 'exponential' as const, delay: 5_000 },
  removeOnComplete: 100,
  removeOnFail: 500,
};

@Injectable()
export class QueueService {
  constructor(
    @InjectQueue(QUEUE_NAMES.videoProcessing)
    private readonly videoQueue: Queue<VideoJobData>,
    @InjectQueue(QUEUE_NAMES.videoVoice)
    private readonly voiceQueue: Queue<VideoVoiceJobData>,
    @InjectQueue(QUEUE_NAMES.meetingSummary)
    private readonly summaryQueue: Queue<MeetingSummaryJobData>,
  ) {}

  enqueueVideoProcessing(data: VideoJobData) {
    return this.videoQueue.add('process-video', data, JOB_OPTIONS);
  }

  enqueueVideoVoice(data: VideoVoiceJobData) {
    return this.voiceQueue.add('generate-voice', data, JOB_OPTIONS);
  }

  enqueueMeetingSummary(data: MeetingSummaryJobData) {
    return this.summaryQueue.add('summarize-meeting', data, JOB_OPTIONS);
  }
}
