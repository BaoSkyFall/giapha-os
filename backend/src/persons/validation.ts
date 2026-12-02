import { BadRequestException, HttpException, NotFoundException, ParseUUIDPipe } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { z } from 'zod';

/** Legacy JSON error shape `{ error }` used by the frontend actions/route handlers. */
export function badRequest(error: string): never {
  throw new BadRequestException({ error });
}
export function notFound(error: string): never {
  throw new NotFoundException({ error });
}
export function httpError(status: number, error: string): never {
  throw new HttpException({ error }, status);
}

/** zod parse → 400 `{ error }` with the first issue's message (Vietnamese messages live in the schemas). */
export function parseBody<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    badRequest(issue?.message && issue.message !== 'Required' ? issue.message : 'Dữ liệu không hợp lệ.');
  }
  return parsed.data;
}

/** `:id` route params: 400 `{ error }` instead of a Prisma error on malformed uuids. */
export const UuidParam = new ParseUUIDPipe({
  exceptionFactory: () => new BadRequestException({ error: 'Mã không hợp lệ.' }),
});

export const isPrismaError = (e: unknown, code: string): boolean =>
  e instanceof Prisma.PrismaClientKnownRequestError && e.code === code;
