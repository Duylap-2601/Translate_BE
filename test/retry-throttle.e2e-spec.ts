import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test, TestingModule } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types.js';
import type { Mock } from 'vitest';
import type { NextFunction, Request, Response } from 'express';

import type { AuthenticatedUser } from '../src/common/decorators/current-user.decorator.js';
import { VideosController } from '../src/modules/videos/videos.controller.js';
import {
  VideosService,
  type VideoDetail,
} from '../src/modules/videos/videos.service.js';

const VIDEO_ID = '00000000-0000-4000-8000-000000000000';
const RETRY_PATH = `/videos/${VIDEO_ID}/retry`;

type AuthedRequest = Request & { user?: AuthenticatedUser };

describe('Video retry throttling (e2e)', () => {
  let app: INestApplication<App>;
  let retryProcessing: Mock;

  beforeEach(async () => {
    retryProcessing = vi
      .fn()
      .mockResolvedValue({ id: VIDEO_ID, status: 'QUEUED' } as VideoDetail);

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }])],
      controllers: [VideosController],
      providers: [
        { provide: VideosService, useValue: { retryProcessing } },
        { provide: JwtService, useValue: {} },
        { provide: ConfigService, useValue: {} },
        { provide: APP_GUARD, useClass: ThrottlerGuard },
      ],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.use(
      (req: AuthedRequest, _res: Response, next: NextFunction): void => {
        req.user = { id: 'u1', email: 'u@example.com' };
        next();
      },
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('allows 5 retries per minute then returns 429', async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await request(app.getHttpServer()).post(RETRY_PATH);
      expect(res.status).not.toBe(429);
    }

    const blocked = await request(app.getHttpServer()).post(RETRY_PATH);
    expect(blocked.status).toBe(429);
    expect(retryProcessing).toHaveBeenCalledTimes(5);
  });

  it('ignores a spoofed X-Forwarded-For when trust proxy is off', async () => {
    // configureApp is not applied, so Express keeps its default `trust proxy`
    // of false: a client-supplied header must not become the throttler key.
    for (let i = 0; i < 5; i += 1) {
      const res = await request(app.getHttpServer())
        .post(RETRY_PATH)
        .set('X-Forwarded-For', `203.0.113.${i + 1}`);
      expect(res.status).not.toBe(429);
    }

    const blocked = await request(app.getHttpServer())
      .post(RETRY_PATH)
      .set('X-Forwarded-For', '203.0.113.99');
    expect(blocked.status).toBe(429);
    expect(retryProcessing).toHaveBeenCalledTimes(5);
  });
});