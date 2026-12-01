export const QUEUE_NAMES = {
  videoProcessing: 'video-processing',
  videoVoice: 'video-voice',
  meetingSummary: 'meeting-summary',
} as const;

export interface VideoJobData {
  videoId: string;
  userId: string;
}

export interface VideoVoiceJobData {
  videoId: string;
  userId: string;
}

export interface MeetingSummaryJobData {
  meetingId: string;
  userId: string;
}

export interface TranslatedSegmentInput {
  startMs: number;
  endMs: number;
  sourceText: string;
  translatedText?: string;
}
