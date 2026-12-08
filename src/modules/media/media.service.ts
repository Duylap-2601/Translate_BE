import { Injectable, Logger } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { mkdir, readdir, rm, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// ffmpeg writes progress to stderr; the default 1 MB maxBuffer can overflow on
// long remote inputs.
const EXEC_OPTIONS = { maxBuffer: 16 * 1024 * 1024 } as const;
const PROBE_TIMEOUT_MS = 120_000;
const EXTRACT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_SEGMENT_SECONDS = 600;

export interface MediaProbeResult {
  durationMs: number;
  hasAudio: boolean;
  hasVideo: boolean;
  format?: string;
}

export interface AudioPart {
  path: string;
  /** Start offset of this part inside the original audio, in milliseconds. */
  offsetMs: number;
  /** True when the file is a generated part rather than the original audio. */
  split: boolean;
}

export interface SplitAudioOptions {
  /** Split only when the file is larger than this; STT providers cap uploads. */
  maxBytes: number;
  /** Target length of each part. */
  segmentSeconds?: number;
}

@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);

  async probe(inputPath: string): Promise<MediaProbeResult> {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        inputPath,
      ],
      { ...EXEC_OPTIONS, timeout: PROBE_TIMEOUT_MS },
    );

    const parsed = JSON.parse(stdout) as {
      format?: { duration?: string; format_name?: string };
      streams?: Array<{ codec_type?: string }>;
    };

    const streams = parsed.streams ?? [];
    const durationSeconds = Number(parsed.format?.duration ?? 0);

    return {
      durationMs: Number.isFinite(durationSeconds)
        ? Math.round(durationSeconds * 1000)
        : 0,
      hasAudio: streams.some((stream) => stream.codec_type === 'audio'),
      hasVideo: streams.some((stream) => stream.codec_type === 'video'),
      format: parsed.format?.format_name,
    };
  }

  /**
   * Extract audio as 16 kHz mono MP3 (ideal for speech-to-text APIs).
   * `inputPath` may also be an HTTP(S) URL so ffmpeg can read object storage
   * directly instead of downloading the whole video first.
   */
  async extractAudio(inputPath: string, outputPath: string): Promise<void> {
    await mkdir(dirname(outputPath), { recursive: true });

    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-nostdin',
        '-i',
        inputPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-b:a',
        '32k',
        '-f',
        'mp3',
        outputPath,
      ],
      { ...EXEC_OPTIONS, timeout: EXTRACT_TIMEOUT_MS },
    );

    this.logger.log(`Extracted audio to ${outputPath}`);
  }

  /**
   * Split a long audio file into STT-sized parts with 10-minute segments.
   * Returns the original file when it already fits in `maxBytes`.
   */
  async splitAudio(
    inputPath: string,
    options: SplitAudioOptions,
  ): Promise<AudioPart[]> {
    const info = await stat(inputPath).catch(() => null);
    if (!info || info.size <= options.maxBytes) {
      return [{ path: inputPath, offsetMs: 0, split: false }];
    }

    const segmentSeconds = options.segmentSeconds ?? DEFAULT_SEGMENT_SECONDS;
    const outputDir = join(dirname(inputPath), 'parts');
    await rm(outputDir, { recursive: true, force: true });
    await mkdir(outputDir, { recursive: true });

    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-nostdin',
        '-i',
        inputPath,
        '-f',
        'segment',
        '-segment_time',
        String(segmentSeconds),
        '-reset_timestamps',
        '1',
        '-c',
        'copy',
        join(outputDir, 'part-%03d.mp3'),
      ],
      { ...EXEC_OPTIONS, timeout: EXTRACT_TIMEOUT_MS },
    );

    const files = (await readdir(outputDir))
      .filter((file) => file.endsWith('.mp3'))
      .sort();
    if (files.length === 0) {
      throw new Error('ffmpeg produced no audio parts');
    }

    const parts: AudioPart[] = [];
    let offsetMs = 0;
    for (const file of files) {
      const path = join(outputDir, file);
      const probe = await this.probe(path);
      parts.push({ path, offsetMs, split: true });
      offsetMs += probe.durationMs;
    }

    this.logger.log(
      `Split audio into ${parts.length} parts of <= ${segmentSeconds}s (${offsetMs} ms total)`,
    );
    return parts;
  }

  async removeFile(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }

  async removeDirectory(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true });
  }
}
