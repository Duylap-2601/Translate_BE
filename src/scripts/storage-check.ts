import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import configuration from '../config/configuration.js';
import { validateEnv } from '../config/env.validation.js';
import { LocalStorageDriver } from '../modules/storage/local-storage.driver.js';
import { S3StorageDriver } from '../modules/storage/s3-storage.driver.js';
import type { StorageService } from '../modules/storage/storage.interface.js';

/**
 * Roundtrip storage check: save -> read -> compare -> remove.
 * Verifies credentials/endpoint before you rely on uploads.
 *
 *   pnpm storage:check
 */
async function main() {
  const logger = new Logger('StorageCheck');

  // Load and validate env the same way the app does.
  const env = validateEnv(process.env);
  const loaded = configuration();
  const config = new ConfigService({
    storage: loaded.storage,
    s3: loaded.s3,
    env,
  });

  const driver = loaded.storage.driver ?? 'local';
  const storage: StorageService =
    driver === 's3' ? new S3StorageDriver(config) : new LocalStorageDriver(config);

  logger.log(`Driver: ${driver}`);
  if (driver === 's3') {
    logger.log(`Endpoint: ${loaded.s3.endpoint ?? '(aws default)'}`);
    logger.log(`Bucket:   ${loaded.s3.bucket}`);
    logger.log(`Region:   ${loaded.s3.region}`);
  } else {
    logger.log(`Upload dir: ${loaded.storage.uploadDir}`);
  }

  const key = `healthcheck/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.txt`;
  const payload = Buffer.from(`linguaflow storage check ${new Date().toISOString()}`);

  try {
    const saved = await storage.save(key, payload);
    logger.log(`PUT ok  (${saved.size} bytes) -> ${key}`);

    const readBack = await storage.read(key);
    if (!readBack.equals(payload)) {
      throw new Error('GET returned different bytes than were written');
    }
    logger.log('GET ok  (content matches)');

    if (loaded.storage.driver === 's3') {
      const localPath = await storage.getLocalPath(key);
      logger.log(`Download-to-temp ok -> ${localPath}`);
      await storage.releaseLocalPath(key);
      logger.log('Temp cache released');
    }

    await storage.remove(key);
    logger.log('DELETE ok');

    logger.log('STORAGE CHECK PASSED');
    process.exit(0);
  } catch (error) {
    logger.error(
      `STORAGE CHECK FAILED: ${error instanceof Error ? error.message : String(error)}`,
    );
    if (driver === 's3') {
      logger.error(
        'Hints: R2 needs S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com, ' +
          'S3_REGION=auto, S3_FORCE_PATH_STYLE=true, and a token with Object Read & Write.',
      );
    }
    process.exit(1);
  }
}

await main();
