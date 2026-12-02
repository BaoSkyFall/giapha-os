import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/** Wraps the kept SQL functions auth_consume_rate_limit / auth_consume_otp_attempt (plan 2.3). */
@Injectable()
export class RateLimitService {
  constructor(private readonly prisma: PrismaService) {}

  async consume(
    key: string,
    limit: number,
    windowSeconds: number,
    scope = 'auth',
  ): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    const rows = await this.prisma.$queryRaw<{ allowed: boolean; retry_after_seconds: number | null }[]>`
      SELECT allowed, retry_after_seconds
        FROM public.auth_consume_rate_limit(${scope}, ${key}, ${limit}::int, ${windowSeconds}::int)`;
    const row = rows[0];
    if (!row || typeof row.allowed !== 'boolean') throw new Error('Rate limit RPC returned invalid payload.');
    return { allowed: row.allowed, retryAfterSeconds: Number(row.retry_after_seconds || 0) };
  }

  async consumeOtpAttempt(
    requestId: string,
    maxAttempts: number,
  ): Promise<{ allowed: boolean; attempts: number; remainingAttempts: number; locked: boolean }> {
    const rows = await this.prisma.$queryRaw<
      { allowed: boolean; attempts: number; remaining_attempts: number; locked: boolean }[]
    >`SELECT allowed, attempts, remaining_attempts, locked
        FROM public.auth_consume_otp_attempt(${requestId}::uuid, ${maxAttempts}::int)`;
    const row = rows[0];
    if (!row || typeof row.allowed !== 'boolean') throw new Error('OTP attempt RPC returned invalid payload.');
    return {
      allowed: row.allowed,
      attempts: Number(row.attempts || 0),
      remainingAttempts: Number(row.remaining_attempts || 0),
      locked: Boolean(row.locked),
    };
  }
}
