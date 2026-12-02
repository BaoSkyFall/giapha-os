import type { INestApplication } from '@nestjs/common';
import { json, type NextFunction, type Request, type Response } from 'express';

/** Routes whose JSON bodies outgrow Nest's default 100 kb parser. */
export const LARGE_JSON_ROUTES: { path: string; limit: string }[] = [
  { path: '/v1/data-transfer/import', limit: '50mb' }, // full-tree restore (~4k persons in prod)
  { path: '/v1/internal/chat-sessions', limit: '5mb' }, // whole chat history per upsert
  { path: '/v1/chat-sessions', limit: '5mb' },
];

/**
 * Same mechanism as useAiDocumentsBodyParser: must be registered before app.init()/listen() so
 * it runs ahead of Nest's default parser. The wrapper must not be named `jsonParser`.
 */
export function useLargeJsonBodyParsers(app: INestApplication): void {
  for (const { path, limit } of LARGE_JSON_ROUTES) {
    const parser = json({ limit });
    app.use(path, function largeJsonBodyParser(req: Request, res: Response, next: NextFunction) {
      parser(req, res, next);
    });
  }
}
