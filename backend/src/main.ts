import { ValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import { useAiDocumentsBodyParser } from './ai/ai-body-parser';
import { AppModule } from './app.module';
import type { Env } from './config/env';
import { useLargeJsonBodyParsers } from './data-transfer/large-body-parser';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.setGlobalPrefix('v1');
  app.use(cookieParser());
  app.use(compression());
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.enableShutdownHooks();

  const config = app.get<ConfigService<Env, true>>(ConfigService);
  // req.ip honours X-Forwarded-For only from these hops (nginx via docker-proxy); see getRequestIp.
  app.set('trust proxy', config.get('TRUST_PROXY', { infer: true }));
  useAiDocumentsBodyParser(app, config.get('AI_DOCUMENTS_BODY_LIMIT', { infer: true }));
  useLargeJsonBodyParsers(app);
  await app.listen(config.get('PORT', { infer: true }));
}

void bootstrap();
