import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { STORAGE_SERVICE } from './storage.interface.js';
import { LocalStorageDriver } from './local-storage.driver.js';
import { S3StorageDriver } from './s3-storage.driver.js';

@Global()
@Module({
  providers: [
    {
      provide: STORAGE_SERVICE,
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        const driver = config.get<string>('storage.driver') ?? 'local';
        return driver === 's3'
          ? new S3StorageDriver(config)
          : new LocalStorageDriver(config);
      },
    },
  ],
  exports: [STORAGE_SERVICE],
})
export class StorageModule {}
