import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { MediaService } from '../modules/media/media.service.js';
import { LocalStorageDriver } from '../modules/storage/local-storage.driver.js';
import { S3StorageDriver } from '../modules/storage/s3-storage.driver.js';
import type {
  MultipartUploadedPart,
  StorageService,
} from '../modules/storage/storage.interface.js';
import {
  CleanupRegistry,
  LiveCheckRunner,
  collectConfiguredSecrets,
  evaluateCorsHeaders,
  generateSyntheticMp4,
  loadStorageConfigFromEnv,
  normalizeOrigin,
  parseCliFlags,
  readStreamToBuffer,
  redactSecrets,
  sanitizeUrlOrigin,
  validateHttpRangeResponse,
} from './live-verify.helpers.js';

const FIVE_MIB_PLUS_1K = 5 * 1024 * 1024 + 1024;
const SIXTY_FOUR_KIB = 64 * 1024;

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function makePatternBuffer(size: number, seedByte: number): Buffer {
  const buf = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i += 1) {
    buf[i] = (seedByte + i) & 0xff;
  }
  return buf;
}

/**
 * Opt-in storage verification harness (local disk or S3 / Cloudflare R2).
 * Never runs in `pnpm test`; reads env injected via `--env-file-if-exists=.env`
 * or the shell. Writes only under `healthcheck/live-verify/<date>/<runId>/`.
 *
 * Flags:
 *   --require-s3             Fail if STORAGE_DRIVER is not `s3`
 *   --full-multipart         Also test 2-part (>5 MiB) out-of-order multipart assembly
 *   --cors-origin=<origin>   Origin to test preflight OPTIONS + PUT ETag CORS headers
 *   --require-cors           Fail if CORS probe fails or origin is missing
 */
async function main(): Promise<void> {
  const secrets = collectConfiguredSecrets(process.env);
  const parsed = parseCliFlags(process.argv.slice(2));
  const requireS3 = parsed.flags.has('require-s3');
  const fullMultipart = parsed.flags.has('full-multipart');
  const requireCors = parsed.flags.has('require-cors');

  const runId = randomUUID().slice(0, 8);
  const datePart = new Date().toISOString().slice(0, 10);
  const prefix = `healthcheck/live-verify/${datePart}/${runId}`;
  // Relative path required so S3StorageDriver's join(process.cwd(), uploadDir, 'cache') works on Windows.
  const tempRelDir = `.tmp-storage-check-${runId}`;
  const tempAbsDir = join(process.cwd(), tempRelDir);

  let storageConfig;
  try {
    storageConfig = loadStorageConfigFromEnv(process.env, {
      tempUploadDir: tempRelDir,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${redactSecrets(msg, secrets)}\n`);
    process.exit(1);
  }

  const corsOrigin = normalizeOrigin(
    parsed.values.get('cors-origin') ?? storageConfig.defaultCorsOrigin,
  );

  process.stdout.write(
    [
      `Storage Check (${runId})`,
      `  driver: ${storageConfig.driver}`,
      ...(storageConfig.driver === 's3'
        ? [
            `  endpoint: ${sanitizeUrlOrigin(storageConfig.endpoint)}`,
            `  bucket: ${storageConfig.bucket}`,
            `  region: ${storageConfig.region}`,
            `  forcePathStyle: ${String(storageConfig.forcePathStyle)}`,
          ]
        : [`  tempUploadDir: ${storageConfig.uploadDir}`]),
      `  prefix: ${prefix}`,
      '',
    ].join('\n'),
  );

  if (
    storageConfig.driver === 's3' &&
    storageConfig.endpoint &&
    storageConfig.forcePathStyleUnset
  ) {
    process.stdout.write(
      'WARN: S3_ENDPOINT is set while S3_FORCE_PATH_STYLE is unset/empty; ' +
        'Nest env.validation.ts passes forcePathStyle=false. Set S3_FORCE_PATH_STYLE=true explicitly for Cloudflare R2.\n\n',
    );
  }

  if (requireS3 && storageConfig.driver !== 's3') {
    process.stderr.write(
      `✗ --require-s3 set, but STORAGE_DRIVER=${storageConfig.driver}\n`,
    );
    process.exit(1);
  }

  const storage: StorageService =
    storageConfig.driver === 's3'
      ? new S3StorageDriver(storageConfig.configService)
      : new LocalStorageDriver(storageConfig.configService);
  const media = new MediaService();
  const runner = new LiveCheckRunner(secrets);
  const cleanup = new CleanupRegistry(secrets);
  cleanup.attachSignalHandlers();

  const createdKeys = new Set<string>();
  const trackKey = (key: string) => {
    createdKeys.add(key);
    return key;
  };

  cleanup.add('local temp directory', async () => {
    await rm(tempAbsDir, { recursive: true, force: true });
  });

  cleanup.add('remote test keys', async () => {
    for (const key of createdKeys) {
      await storage.remove(key);
    }
  });

  try {
    await mkdir(tempAbsDir, { recursive: true });
    const fixtureMp4Path = join(tempAbsDir, 'sample.mp4');
    await generateSyntheticMp4(fixtureMp4Path, 2);
    const fixtureMp4Bytes = await readFile(fixtureMp4Path);

    const textKey = trackKey(`${prefix}/roundtrip.txt`);
    const textPayload = Buffer.from(
      `linguaflow-live-verify ${datePart} ${runId}`,
      'utf8',
    );
    const mp4Key = trackKey(`${prefix}/sample.mp4`);

    // 1. save / read / headObject
    await runner.run('1. save + read + headObject', async () => {
      const saved = await storage.save(textKey, textPayload);
      if (saved.size !== textPayload.length) {
        throw new Error(
          `save returned size ${saved.size}, expected ${textPayload.length}`,
        );
      }
      const got = await storage.read(textKey);
      if (!got.equals(textPayload)) {
        throw new Error('read() returned mismatched bytes');
      }
      if (storage.headObject) {
        const head = await storage.headObject(textKey);
        if (!head || head.size !== textPayload.length) {
          throw new Error(
            `headObject size=${head?.size ?? 'null'}, expected ${textPayload.length}`,
          );
        }
      }
      return `${saved.size} bytes`;
    });

    // 2. saveFile
    await runner.run('2. saveFile (local MP4 -> storage)', async () => {
      if (!storage.saveFile) {
        throw new Error('saveFile is not implemented on storage driver');
      }
      const saved = await storage.saveFile(mp4Key, fixtureMp4Path);
      if (saved.size !== fixtureMp4Bytes.length) {
        throw new Error(
          `saveFile size ${saved.size} != ${fixtureMp4Bytes.length}`,
        );
      }
      if (storage.headObject) {
        const head = await storage.headObject(mp4Key);
        if (!head || head.size !== fixtureMp4Bytes.length) {
          throw new Error('headObject size mismatch after saveFile');
        }
      }
      return `${saved.size} bytes`;
    });

    // 3. openStream (full + Range + missing 404)
    if (storage.openStream) {
      await runner.run(
        '3. openStream (full + Range + 404 NotFoundException)',
        async () => {
          const fullRes = await storage.openStream!(mp4Key);
          const fullBuf = await readStreamToBuffer(fullRes.stream);
          if (!fullBuf.equals(fixtureMp4Bytes)) {
            throw new Error('full openStream bytes mismatch');
          }

          const sliceStart = 10;
          const sliceEnd = 29;
          const expectedSlice = fixtureMp4Bytes.subarray(sliceStart, sliceEnd + 1);
          const rangeRes = await storage.openStream!(
            mp4Key,
            `bytes=${sliceStart}-${sliceEnd}`,
          );
          const rangeBuf = await readStreamToBuffer(rangeRes.stream);
          if (!rangeBuf.equals(expectedSlice)) {
            throw new Error(
              `Range stream mismatch (${rangeBuf.length} vs ${expectedSlice.length})`,
            );
          }
          const expectedContentRange = `bytes ${sliceStart}-${sliceEnd}/${fixtureMp4Bytes.length}`;
          if (
            rangeRes.contentRange &&
            rangeRes.contentRange !== expectedContentRange
          ) {
            throw new Error(
              `Expected Content-Range ${expectedContentRange}, got ${rangeRes.contentRange}`,
            );
          }

          let missingRejected = false;
          try {
            await storage.openStream!(`${prefix}/missing-${runId}.bin`);
          } catch (error) {
            if (error instanceof NotFoundException) {
              missingRejected = true;
            } else {
              throw error;
            }
          }
          if (!missingRejected) {
            throw new Error(
              'Expected NotFoundException when streaming missing key',
            );
          }
          return `full=${fullBuf.length}B range=${rangeBuf.length}B 404=ok`;
        },
      );
    } else {
      runner.skip('3. openStream', 'driver does not implement openStream');
    }

    // 4. getLocalPath + releaseLocalPath
    await runner.run('4. getLocalPath + releaseLocalPath', async () => {
      const localPath = await storage.getLocalPath(mp4Key);
      const localBytes = await readFile(localPath);
      if (!localBytes.equals(fixtureMp4Bytes)) {
        throw new Error('Downloaded local cache file bytes mismatch');
      }
      await storage.releaseLocalPath(mp4Key);

      if (storageConfig.driver === 's3') {
        const stillExists = await stat(localPath)
          .then(() => true)
          .catch(() => false);
        if (stillExists) {
          throw new Error(`Expected S3 cache file to be deleted at ${localPath}`);
        }
      }
      return storageConfig.driver === 's3'
        ? 'downloaded and cache removed'
        : 'resolved local path';
    });

    // 5. presignGet HTTP 200/206 + MediaService.probe + extractAudio
    if (storage.presignGet) {
      await runner.run(
        '5. presignGet (HTTP 200/206 + ffprobe + ffmpeg extractAudio)',
        async () => {
          const signedUrl = await storage.presignGet!(mp4Key, 180);

          const resFull = await fetch(signedUrl);
          if (resFull.status !== 200) {
            throw new Error(`Expected HTTP 200, got ${resFull.status}`);
          }
          const fullBody = Buffer.from(await resFull.arrayBuffer());
          if (!fullBody.equals(fixtureMp4Bytes)) {
            throw new Error('presignGet HTTP 200 body mismatch');
          }

          const start = 16;
          const end = 63;
          const expectedSlice = fixtureMp4Bytes.subarray(start, end + 1);
          const resRange = await fetch(signedUrl, {
            headers: { Range: `bytes=${start}-${end}` },
          });
          const rangeBody = Buffer.from(await resRange.arrayBuffer());
          validateHttpRangeResponse({
            status: resRange.status,
            contentRange: resRange.headers.get('content-range'),
            body: rangeBody,
            expectedSlice,
            start,
            totalSize: fixtureMp4Bytes.length,
          });

          const probed = await media.probe(signedUrl);
          if (!probed.hasVideo || !probed.hasAudio || probed.durationMs <= 0) {
            throw new Error(
              `Unexpected probe result: ${JSON.stringify(probed)}`,
            );
          }

          const extractedMp3 = join(tempAbsDir, 'extracted-from-presign.mp3');
          await media.extractAudio(signedUrl, extractedMp3);
          const audioProbe = await media.probe(extractedMp3);
          if (!audioProbe.hasAudio || audioProbe.durationMs <= 0) {
            throw new Error(
              `Extracted audio probe invalid: ${JSON.stringify(audioProbe)}`,
            );
          }

          return `duration=${probed.durationMs}ms extracted=${audioProbe.durationMs}ms`;
        },
      );
    } else {
      runner.skip('5. presignGet + ffmpeg', 'driver does not support presignGet');
    }

    // 6. Multipart upload + complete (+ optional 2-part out-of-order)
    if (
      storage.createMultipartUpload &&
      storage.presignUploadPart &&
      storage.completeMultipartUpload
    ) {
      await runner.run(
        fullMultipart
          ? '6. multipart complete (1-part MP4 + 2-part >5 MiB out-of-order)'
          : '6. multipart complete (1-part MP4)',
        async () => {
          // 6a: 1-part MP4 upload
          const singleKey = trackKey(`${prefix}/multipart-single.mp4`);
          const { uploadId: singleUploadId } = await storage.createMultipartUpload!(
            singleKey,
            'video/mp4',
          );
          let singleCompleted = false;
          cleanup.add(`abort ${singleKey}`, async () => {
            if (!singleCompleted) {
              await storage.abortMultipartUpload?.(singleKey, singleUploadId);
            }
          });

          const part1Url = await storage.presignUploadPart!(
            singleKey,
            singleUploadId,
            1,
            180,
          );
          const putSingle = await fetch(part1Url, {
            method: 'PUT',
            body: new Uint8Array(fixtureMp4Bytes),
          });
          if (!putSingle.ok) {
            throw new Error(`Multipart PUT failed with HTTP ${putSingle.status}`);
          }
          const singleEtag = putSingle.headers.get('etag');
          if (!singleEtag) {
            throw new Error('Multipart PUT response missing ETag header');
          }
          await storage.completeMultipartUpload!(singleKey, singleUploadId, [
            { partNumber: 1, etag: singleEtag },
          ]);
          singleCompleted = true;

          const singleRead = await storage.read(singleKey);
          if (!singleRead.equals(fixtureMp4Bytes)) {
            throw new Error('1-part multipart object bytes mismatch');
          }

          if (!fullMultipart) {
            return `single=${fixtureMp4Bytes.length}B`;
          }

          // 6b: 2-part (>5 MiB + 64 KiB) out-of-order assembly
          const fullKey = trackKey(`${prefix}/multipart-full.bin`);
          const part1 = makePatternBuffer(FIVE_MIB_PLUS_1K, 17);
          const part2 = makePatternBuffer(SIXTY_FOUR_KIB, 99);
          const expectedCombined = Buffer.concat([part1, part2]);
          const expectedHash = sha256Hex(expectedCombined);

          const { uploadId: fullUploadId } = await storage.createMultipartUpload!(
            fullKey,
            'application/octet-stream',
          );
          let fullCompleted = false;
          cleanup.add(`abort ${fullKey}`, async () => {
            if (!fullCompleted) {
              await storage.abortMultipartUpload?.(fullKey, fullUploadId);
            }
          });

          const [url1, url2] = await Promise.all([
            storage.presignUploadPart!(fullKey, fullUploadId, 1, 180),
            storage.presignUploadPart!(fullKey, fullUploadId, 2, 180),
          ]);

          const [res1, res2] = await Promise.all([
            fetch(url1, { method: 'PUT', body: new Uint8Array(part1) }),
            fetch(url2, { method: 'PUT', body: new Uint8Array(part2) }),
          ]);
          if (!res1.ok || !res2.ok) {
            throw new Error(
              `2-part upload failed (part1=${res1.status}, part2=${res2.status})`,
            );
          }
          const etag1 = res1.headers.get('etag');
          const etag2 = res2.headers.get('etag');
          if (!etag1 || !etag2) {
            throw new Error('Missing ETag header on 2-part upload');
          }

          // Intentionally pass parts out of order to verify driver sorting.
          const outOfOrderParts: MultipartUploadedPart[] = [
            { partNumber: 2, etag: etag2 },
            { partNumber: 1, etag: etag1 },
          ];
          await storage.completeMultipartUpload!(
            fullKey,
            fullUploadId,
            outOfOrderParts,
          );
          fullCompleted = true;

          const head = await storage.headObject?.(fullKey);
          if (head && head.size !== expectedCombined.length) {
            throw new Error(
              `2-part head size=${head.size}, expected ${expectedCombined.length}`,
            );
          }
          const assembled = await storage.read(fullKey);
          if (sha256Hex(assembled) !== expectedHash) {
            throw new Error('2-part out-of-order assembled SHA-256 mismatch');
          }

          return `single=${fixtureMp4Bytes.length}B twoPart=${expectedCombined.length}B`;
        },
      );
    } else {
      runner.skip('6. multipart complete', 'driver does not support multipart');
    }

    // 7. Multipart abort + idempotency
    if (
      storage.createMultipartUpload &&
      storage.abortMultipartUpload &&
      storage.headObject
    ) {
      await runner.run('7. multipart abort + NoSuchUpload idempotency', async () => {
        const abortKey = trackKey(`${prefix}/multipart-abort.bin`);
        const { uploadId } = await storage.createMultipartUpload!(
          abortKey,
          'application/octet-stream',
        );
        if (storage.presignUploadPart) {
          const partUrl = await storage.presignUploadPart(
            abortKey,
            uploadId,
            1,
            120,
          );
          const putRes = await fetch(partUrl, {
            method: 'PUT',
            body: Buffer.from('abort-me'),
          });
          if (!putRes.ok) {
            throw new Error(`Part PUT before abort failed: HTTP ${putRes.status}`);
          }
        }
        await storage.abortMultipartUpload!(abortKey, uploadId);
        // Second call must succeed cleanly (NoSuchUpload treated as idempotent).
        await storage.abortMultipartUpload!(abortKey, uploadId);
        const head = await storage.headObject!(abortKey);
        if (head !== null) {
          throw new Error('Expected aborted object headObject to be null');
        }
        return 'aborted cleanly (idempotent)';
      });
    } else {
      runner.skip('7. multipart abort', 'driver does not support multipart abort');
    }

    // 8. CORS preflight + PUT ETag check
    if (
      storage.createMultipartUpload &&
      storage.presignUploadPart &&
      storage.abortMultipartUpload
    ) {
      if (!corsOrigin) {
        if (requireCors) {
          await runner.run('8. CORS ETag probe', async () => {
            throw new Error(
              '--require-cors is set, but no --cors-origin, WEB_URL, or CORS_ORIGIN is available',
            );
          });
        } else {
          runner.skip(
            '8. CORS ETag probe',
            'no --cors-origin, WEB_URL, or CORS_ORIGIN configured',
          );
        }
      } else {
        await runner.run(`8. CORS probe (${corsOrigin})`, async () => {
          const corsKey = trackKey(`${prefix}/cors-probe.bin`);
          const { uploadId } = await storage.createMultipartUpload!(
            corsKey,
            'application/octet-stream',
          );
          let aborted = false;
          const abortOnce = async () => {
            if (!aborted) {
              aborted = true;
              await storage.abortMultipartUpload!(corsKey, uploadId);
            }
          };
          cleanup.add(`abort ${corsKey}`, abortOnce);

          try {
            const putUrl = await storage.presignUploadPart!(
              corsKey,
              uploadId,
              1,
              120,
            );
            const preflightRes = await fetch(putUrl, {
              method: 'OPTIONS',
              headers: {
                Origin: corsOrigin,
                'Access-Control-Request-Method': 'PUT',
                'Access-Control-Request-Headers': 'content-type',
              },
            });
            const preflightEval = evaluateCorsHeaders({
              mode: 'preflight',
              expectedOrigin: corsOrigin,
              headers: preflightRes.headers,
            });

            const putRes = await fetch(putUrl, {
              method: 'PUT',
              headers: { Origin: corsOrigin },
              body: Buffer.from('cors-etag-probe'),
            });
            const putEval = evaluateCorsHeaders({
              mode: 'put',
              expectedOrigin: corsOrigin,
              headers: putRes.headers,
            });

            const issues = [
              ...(!preflightRes.ok
                ? [`OPTIONS preflight returned HTTP ${preflightRes.status}`]
                : []),
              ...preflightEval.reasons,
              ...(!putRes.ok ? [`PUT probe returned HTTP ${putRes.status}`] : []),
              ...putEval.reasons,
            ];
            if (issues.length > 0) {
              const summary = `CORS issues for ${corsOrigin}: ${issues.join('; ')}`;
              if (requireCors) {
                throw new Error(summary);
              }
              return `WARN (${summary})`;
            }
            return `Allow-Origin=${putEval.allowOrigin} Expose=${putEval.exposeHeaders}`;
          } finally {
            await abortOnce();
          }
        });
      }
    } else {
      runner.skip('8. CORS ETag probe', 'driver does not support multipart');
    }

    // 9. Remove test objects + verify headObject === null
    await runner.run('9. delete test keys & verify removal', async () => {
      let verifiedMissing = 0;
      for (const key of createdKeys) {
        await storage.remove(key);
        if (storage.headObject) {
          const head = await storage.headObject(key);
          if (head !== null) {
            throw new Error(`Key ${key} still exists after remove()`);
          }
          verifiedMissing += 1;
        }
      }
      createdKeys.clear();
      return storage.headObject
        ? `${verifiedMissing} keys verified deleted`
        : 'local test files removed';
    });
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
    if (storageConfig.driver === 's3') {
      process.stderr.write(
        'Hints: Cloudflare R2 requires S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com, ' +
          'S3_REGION=auto, Object Read & Write token, and bucket CORS exposing ETag for GET/PUT/HEAD.\n',
      );
    }
    process.exit(1);
  }
}

await main();
