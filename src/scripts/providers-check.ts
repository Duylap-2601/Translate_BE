import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { MediaService } from '../modules/media/media.service.js';
import { SummariesService } from '../modules/summaries/summaries.service.js';
import { TextToSpeechService } from '../modules/text-to-speech/text-to-speech.service.js';
import { TranscriptionService } from '../modules/transcription/transcription.service.js';
import { TranslationService } from '../modules/translation/translation.service.js';
import { OpenAiCompatibleProvider } from '../providers/ai/openai-compatible.provider.js';
import { DeepgramStreamService } from '../realtime/deepgram-stream.service.js';
import {
  CleanupRegistry,
  LiveCheckRunner,
  collectConfiguredSecrets,
  generateSyntheticMp3,
  loadAiConfigFromEnv,
  parseCliFlags,
  redactSecrets,
  sanitizeUrlOrigin,
  transcodeToPcm16kMono,
} from './live-verify.helpers.js';

type ProviderStep = 'translation' | 'summary' | 'tts' | 'stt' | 'deepgram';
const ALL_STEPS: readonly ProviderStep[] = [
  'translation',
  'summary',
  'tts',
  'stt',
  'deepgram',
];

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

function isModelAccessOrMissingError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('403') ||
    lower.includes('404') ||
    lower.includes('model_not_found') ||
    lower.includes('does not exist') ||
    lower.includes('not accept') ||
    lower.includes('terms') ||
    lower.includes('access to it')
  );
}

function parseSelectedSteps(rawOnly?: string): Set<ProviderStep> {
  if (!rawOnly?.trim()) {
    return new Set(ALL_STEPS);
  }
  const selected = new Set<ProviderStep>();
  for (const part of rawOnly.split(/[,\s]+/)) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    if ((ALL_STEPS as readonly string[]).includes(trimmed)) {
      selected.add(trimmed as ProviderStep);
    } else {
      throw new Error(
        `Unknown --only step "${trimmed}". Valid steps: ${ALL_STEPS.join(', ')}`,
      );
    }
  }
  if (selected.size === 0) {
    throw new Error('--only produced an empty step list');
  }
  return selected;
}

/**
 * Opt-in live verification harness for AI providers (Translation, Summary,
 * TTS, STT, and optional Deepgram streaming STT).
 * Never runs in `pnpm test`; reads env injected via `--env-file-if-exists=.env`
 * or the shell.
 *
 * Flags:
 *   --only=translation,summary,tts,stt,deepgram
 *   --audio=<path>             Local audio/video file for STT & Deepgram checks
 *   --require-tts              Fail instead of skipping when TTS is unconfigured/blocked
 *   --require-deepgram         Fail instead of skipping when DEEPGRAM_API_KEY is unset
 *   --allow-non-speech-stt     Allow empty STT transcript when synthetic tone fallback is used
 */
async function main(): Promise<void> {
  const secrets = collectConfiguredSecrets(process.env);
  const parsed = parseCliFlags(process.argv.slice(2));
  const requireTts = parsed.flags.has('require-tts');
  const requireDeepgram = parsed.flags.has('require-deepgram');
  const allowNonSpeechStt = parsed.flags.has('allow-non-speech-stt');
  const customAudioRaw = parsed.values.get('audio')?.trim();
  const customAudioPath = customAudioRaw ? resolve(customAudioRaw) : undefined;

  let selectedSteps: Set<ProviderStep>;
  let aiConfig;
  try {
    selectedSteps = parseSelectedSteps(parsed.values.get('only'));
    aiConfig = loadAiConfigFromEnv(process.env);
    if (customAudioPath) {
      const info = await stat(customAudioPath).catch(() => null);
      if (!info || !info.isFile()) {
        throw new Error(`--audio path does not exist or is not a file: ${customAudioPath}`);
      }
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${redactSecrets(msg, secrets)}\n`);
    process.exit(1);
  }

  const runId = randomUUID().slice(0, 8);
  const tempAbsDir = join(process.cwd(), `.tmp-providers-check-${runId}`);

  process.stdout.write(
    [
      `AI Providers Check (${runId})`,
      `  provider: ${aiConfig.provider}`,
      `  baseUrl: ${sanitizeUrlOrigin(aiConfig.baseUrl)}`,
      `  textBaseUrl: ${sanitizeUrlOrigin(aiConfig.textBaseUrl)}`,
      `  transcriptionModel: ${aiConfig.transcriptionModel || '(unset)'}`,
      `  translationModel: ${aiConfig.translationModel || '(unset)'}`,
      `  ttsModel: ${aiConfig.ttsModel || '(unset)'}`,
      `  deepgramConfigured: ${String(aiConfig.deepgramConfigured)} (${aiConfig.deepgramModel})`,
      `  steps: ${Array.from(selectedSteps).join(', ')}`,
      '',
    ].join('\n'),
  );

  const aiProvider = new OpenAiCompatibleProvider(aiConfig.configService);
  const translation = new TranslationService(aiProvider, aiConfig.configService);
  const summaries = new SummariesService(aiProvider, aiConfig.configService);
  const tts = new TextToSpeechService(aiProvider, aiConfig.configService);
  const transcription = new TranscriptionService(
    aiProvider,
    aiConfig.configService,
  );
  const deepgram = new DeepgramStreamService(aiConfig.configService);
  const media = new MediaService();

  const runner = new LiveCheckRunner(secrets);
  const cleanup = new CleanupRegistry(secrets);
  cleanup.attachSignalHandlers();
  cleanup.add('temp providers directory', async () => {
    await rm(tempAbsDir, { recursive: true, force: true });
  });

  let ttsAudioPath: string | undefined;

  try {
    await mkdir(tempAbsDir, { recursive: true });

    // 1. Translation (batch + streaming)
    if (selectedSteps.has('translation')) {
      if (!aiConfig.hasTextApiKey && aiConfig.provider !== 'ollama' && aiConfig.provider !== 'localai' && aiConfig.provider !== 'custom') {
        await runner.run('1. translation (batch + stream)', async () => {
          throw new Error('Missing AI_API_KEY / AI_TEXT_API_KEY');
        });
      } else {
        await runner.run('1. translation (batch + stream)', async () => {
          const batch = await translation.translateSegments(
            [
              {
                sourceText:
                  'Hello everyone, today we are verifying live translation throughput.',
              },
            ],
            'vi',
            'en',
          );
          const batchText = batch[0]?.translatedText?.trim() ?? '';
          if (!batchText) {
            throw new Error('translateSegments returned empty translation');
          }

          let partials = 0;
          const streamed = await translation.translateLineStream(
            'Please upload the presentation slides before the afternoon meeting.',
            'vi',
            'en',
            () => {
              partials += 1;
            },
          );
          if (!streamed.trim()) {
            throw new Error('translateLineStream returned empty text');
          }
          return `batchChars=${batchText.length} streamChars=${streamed.trim().length} partials=${partials}`;
        });
      }
    }

    // 2. Summary (JSON output)
    if (selectedSteps.has('summary')) {
      await runner.run('2. summary (overview + keyPoints JSON)', async () => {
        const result = await summaries.generate(
          [
            {
              sourceText:
                'Welcome to the product kickoff. We will roll out direct multipart uploads to Cloudflare R2 this week.',
              translatedText:
                'Chào mừng đến với buổi khởi động sản phẩm. Tuần này chúng ta sẽ triển khai upload multipart trực tiếp lên Cloudflare R2.',
            },
            {
              sourceText:
                'Action item: verify bucket CORS rules and keep audio chunks under 20 megabytes.',
              translatedText:
                'Đầu việc: kiểm tra cấu hình CORS của bucket và giữ các đoạn âm thanh dưới 20 MB.',
            },
          ],
          {
            title: 'Cloudflare R2 Rollout Sync',
            targetLanguage: 'vi',
            kind: 'video',
          },
        );
        if (!result.overview.trim()) {
          throw new Error('Summary overview is empty');
        }
        return `model=${result.model} overviewChars=${result.overview.length} keyPoints=${result.keyPoints.length}`;
      });
    }

    // 3. TTS (optional when blocked by model/terms unless --require-tts)
    if (selectedSteps.has('tts')) {
      if (!aiConfig.ttsModel) {
        if (requireTts) {
          await runner.run('3. tts (synthesize + ffprobe)', async () => {
            throw new Error('No AI_TTS_MODEL configured and --require-tts is set');
          });
        } else {
          runner.skip(
            '3. tts (synthesize + ffprobe)',
            'AI_TTS_MODEL is not configured',
          );
        }
      } else {
        const candidatePath = join(tempAbsDir, 'tts-sample.mp3');
        await runner.run(
          '3. tts (synthesize + ffprobe)',
          async () => {
            const synth = await tts.synthesize(
              'Hello team. This short audio verifies speech synthesis and transcription roundtrip.',
            );
            if (synth.audio.length === 0) {
              throw new Error('TTS returned empty audio buffer');
            }
            await writeFile(candidatePath, synth.audio);
            const probe = await media.probe(candidatePath);
            if (!probe.hasAudio || probe.durationMs <= 0) {
              throw new Error(
                `TTS MP3 probe failed: ${JSON.stringify(probe)}`,
              );
            }
            ttsAudioPath = candidatePath;
            return `model=${synth.model} bytes=${synth.audio.length} duration=${probe.durationMs}ms`;
          },
          {
            skipOn: (error) => {
              if (requireTts) return undefined;
              const msg = error instanceof Error ? error.message : String(error);
              return isModelAccessOrMissingError(msg)
                ? `TTS model "${aiConfig.ttsModel}" unavailable or requires Model Terms (${msg})`
                : undefined;
            },
          },
        );
      }
    }

    // Helper: pick audio input for STT / Deepgram
    const resolveInputAudio = async (): Promise<{
      path: string;
      isSpeech: boolean;
      sourceLabel: string;
    }> => {
      if (customAudioPath) {
        return { path: customAudioPath, isSpeech: true, sourceLabel: '--audio' };
      }
      if (ttsAudioPath) {
        return { path: ttsAudioPath, isSpeech: true, sourceLabel: 'tts.mp3' };
      }
      const fallbackMp3 = join(tempAbsDir, 'synthetic-tone.mp3');
      await generateSyntheticMp3(fallbackMp3, 2);
      return {
        path: fallbackMp3,
        isSpeech: false,
        sourceLabel: 'synthetic-tone',
      };
    };

    // 4. Batch STT (transcodes non-mp3 custom --audio via ffmpeg just like VideoProcessingProcessor)
    if (selectedSteps.has('stt')) {
      if (!aiConfig.transcriptionModel) {
        runner.skip('4. stt (TranscriptionService)', 'AI_TRANSCRIPTION_MODEL unset');
      } else {
        await runner.run('4. stt (TranscriptionService)', async () => {
          const input = await resolveInputAudio();
          let sttPath = input.path;
          if (!sttPath.toLowerCase().endsWith('.mp3')) {
            sttPath = join(tempAbsDir, 'stt-extracted.mp3');
            await media.extractAudio(input.path, sttPath);
          }
          const result = await transcription.transcribeFile(sttPath, 'en');
          const combinedText = result.segments
            .map((seg) => seg.sourceText.trim())
            .filter(Boolean)
            .join(' ')
            .trim();

          if (!combinedText) {
            if (!input.isSpeech && allowNonSpeechStt) {
              return `source=${input.sourceLabel} empty transcript allowed (--allow-non-speech-stt)`;
            }
            if (!input.isSpeech) {
              throw new Error(
                'STT returned empty text for synthetic tone (no TTS speech or --audio provided). ' +
                  'Pass --audio=<speech.mp3>, enable TTS, or pass --allow-non-speech-stt.',
              );
            }
            throw new Error(
              `STT returned empty transcript for ${input.sourceLabel}`,
            );
          }

          return `source=${input.sourceLabel} segments=${result.segments.length} duration=${result.durationMs}ms chars=${combinedText.length}`;
        });
      }
    }

    // 5. Deepgram streaming STT
    if (selectedSteps.has('deepgram')) {
      if (!deepgram.isConfigured()) {
        if (requireDeepgram) {
          await runner.run('5. deepgram (WebSocket streaming STT)', async () => {
            throw new Error(
              'DEEPGRAM_API_KEY is not configured and --require-deepgram is set',
            );
          });
        } else {
          runner.skip(
            '5. deepgram (WebSocket streaming STT)',
            'DEEPGRAM_API_KEY not configured',
          );
        }
      } else {
        await runner.run('5. deepgram (WebSocket streaming STT)', async () => {
          const input = await resolveInputAudio();
          const pcmBuffer = await transcodeToPcm16kMono(input.path);
          if (pcmBuffer.length === 0) {
            throw new Error('ffmpeg produced empty PCM buffer for Deepgram');
          }

          let interimCount = 0;
          const finals: string[] = [];
          const errors: string[] = [];
          let streamClosed = false;
          let resolveFinal!: () => void;
          let resolveClose!: () => void;
          const firstFinalPromise = new Promise<void>((res) => {
            resolveFinal = res;
          });
          const closedPromise = new Promise<void>((res) => {
            resolveClose = res;
          });

          const session = deepgram.createSession(
            { sourceLanguage: 'en' },
            {
              onInterim: () => {
                interimCount += 1;
              },
              onUtteranceFinal: (payload) => {
                if (payload.sourceText.trim()) {
                  finals.push(payload.sourceText.trim());
                  resolveFinal();
                }
              },
              onError: (msg) => {
                errors.push(msg);
              },
              onClose: () => {
                streamClosed = true;
                resolveClose();
              },
            },
          );

          try {
            // Stream in 100 ms (3200 B) linear16 PCM frames to avoid queue overflow.
            const frameBytes = 3200;
            for (let offset = 0; offset < pcmBuffer.length; offset += frameBytes) {
              if (streamClosed || errors.length > 0) break;
              session.sendAudio(
                pcmBuffer.subarray(
                  offset,
                  Math.min(offset + frameBytes, pcmBuffer.length),
                ),
              );
              await sleep(100);
            }

            // Send 1.5s trailing silence so endpointing (200 ms) + utterance_end_ms (1000 ms) flush cleanly.
            const silenceFrame = Buffer.alloc(frameBytes);
            for (let i = 0; i < 15; i += 1) {
              if (streamClosed || errors.length > 0) break;
              session.sendAudio(silenceFrame);
              await sleep(100);
            }

            if (!streamClosed && errors.length === 0) {
              await Promise.race([firstFinalPromise, closedPromise, sleep(8_000)]);
            }
          } finally {
            session.close();
            await Promise.race([closedPromise, sleep(3_000)]);
          }

          if (errors.length > 0) {
            throw new Error(`Deepgram stream errors: ${errors.join('; ')}`);
          }
          if (finals.length === 0) {
            if (!input.isSpeech && allowNonSpeechStt) {
              return `source=${input.sourceLabel} interim=${interimCount} finals=0 (allowed non-speech)`;
            }
            if (!input.isSpeech) {
              throw new Error(
                'Deepgram produced 0 final utterances for synthetic tone. Pass --audio=<speech.mp3>, enable TTS, or pass --allow-non-speech-stt.',
              );
            }
            throw new Error('Deepgram produced 0 final utterances for speech input');
          }

          const totalChars = finals.join(' ').length;
          return `source=${input.sourceLabel} interim=${interimCount} finals=${finals.length} chars=${totalChars}`;
        });
      }
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Fatal error: ${redactSecrets(msg, secrets)}\n`);
    process.exitCode = 1;
  } finally {
    const cleanupOk = await cleanup.runAll();
    cleanup.detachSignalHandlers();
    if (!cleanupOk) {
      process.exitCode = 1;
    }
  }

  process.stdout.write(`\nSummary: ${runner.summary()}\n`);
  if (runner.hasFailures || (process.exitCode ?? 0) !== 0) {
    process.exit(1);
  }
}

await main();
