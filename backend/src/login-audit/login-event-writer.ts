import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** Injection token for the batch writer behind LoginAuditService (tests swap in failing/hanging writers). */
export const LOGIN_EVENT_WRITER = 'LOGIN_EVENT_WRITER';

export type LoginEventInput = Prisma.login_eventsCreateManyInput;

export interface LoginEventWriter {
  write(rows: LoginEventInput[]): Promise<void>;
}

@Injectable()
export class PrismaLoginEventWriter implements LoginEventWriter {
  constructor(private readonly prisma: PrismaService) {}

  async write(rows: LoginEventInput[]): Promise<void> {
    await this.prisma.login_events.createMany({ data: rows });
  }
}
