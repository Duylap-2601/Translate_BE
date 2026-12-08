import { INestApplication, ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter.js';
import { TransformInterceptor } from './common/interceptors/transform.interceptor.js';

export const API_PREFIX = 'api/v1';

export function configureApp(app: INestApplication): void {
  const config = app.get(ConfigService);
  const allowedOrigins = config.get<string[]>('app.corsOrigins') ?? [];

  // Default `false` ignores X-Forwarded-For so a client cannot spoof its
  // address and mint throttling buckets. Deployments behind a known edge
  // (Caddy/Render) set TRUST_PROXY to the hop count or the proxy CIDR so
  // req.ip is the real client instead of the shared proxy address.
  const trustProxy =
    config.get<boolean | number | string>('app.trustProxy') ?? false;
  app.getHttpAdapter().getInstance().set('trust proxy', trustProxy);

  app.setGlobalPrefix(API_PREFIX);

  app.enableCors({
    // Allow the configured web origins plus browser-extension origins
    // (chrome-extension://, moz-extension://) so the subtitle extension can
    // call the API. Requests without an Origin (curl, some SW fetches) pass.
    origin: (
      origin: string | undefined,
      callback: (err: Error | null, allow?: boolean) => void,
    ) => {
      if (
        !origin ||
        allowedOrigins.includes(origin) ||
        origin.startsWith('chrome-extension://') ||
        origin.startsWith('moz-extension://')
      ) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
  });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new TransformInterceptor());

  const swaggerConfig = new DocumentBuilder()
    .setTitle(config.get<string>('app.name') ?? 'LinguaFlow AI')
    .setDescription('LinguaFlow AI backend API')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup(`${API_PREFIX}/docs`, app, document);
}
