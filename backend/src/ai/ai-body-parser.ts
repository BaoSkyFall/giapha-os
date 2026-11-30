import type { INestApplication } from '@nestjs/common';
import { json, type NextFunction, type Request, type Response } from 'express';

/**
 * Larger JSON limit (gzip request bodies inflated) for the AI documents write endpoints.
 * Must be registered before app.init()/listen() so it runs ahead of Nest's default 100 kb parser
 * (which then skips the already-read body). The wrapper's name must not be `jsonParser`:
 * Nest skips registering its global JSON parser when a layer with that name already exists.
 */
export function useAiDocumentsBodyParser(app: INestApplication, limit: string): void {
  const parser = json({ limit, inflate: true });
  app.use('/v1/ai/documents', function aiDocumentsBodyParser(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    parser(req, res, next);
  });
}
