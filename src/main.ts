import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { AppModule, ObserveInstrument } from './app.module.js';
import { API_PREFIX, configureApp } from './app.setup.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, {
    instrument: ObserveInstrument,
  });
  const config = app.get(ConfigService);
  const logger = new Logger('Bootstrap');

  configureApp(app);

  const port = config.get<number>('app.port') ?? 3000;
  await app.listen(port);
  logger.log(`API listening on http://localhost:${port}/${API_PREFIX}`);
  logger.log(`Swagger UI at http://localhost:${port}/${API_PREFIX}/docs`);
}

await bootstrap();
