import { Injectable } from '@nestjs/common';
import { EventsService } from '../events/events.service';
import { PrismaService } from '../prisma/prisma.service';

/** Minimal persons columns needed to compute anniversaries (computeEvents) on the public pages. */
const PUBLIC_PERSON_SELECT = {
  id: true,
  full_name: true,
  birth_year: true,
  birth_month: true,
  birth_day: true,
  death_year: true,
  death_month: true,
  death_day: true,
  is_deceased: true,
} as const;

/**
 * Privacy: anonymous visitors only see the deceased (ngày giỗ). Living members' names and
 * birth dates are personal data (Nghị định 13/2023) and stay behind login (/dashboard/events).
 */
const PUBLIC_PERSON_WHERE = { is_deceased: true } as const;

/**
 * Anonymous façade (plan 3c) replacing the service-role reads in app/page.tsx:38 and
 * app/events/page.tsx:15: published events and the date columns of deceased persons only.
 */
@Injectable()
export class PublicService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly eventsService: EventsService,
  ) {}

  /** app/page.tsx (the blog highlights come from the public blog endpoint). */
  async landing() {
    const [persons, customEvents] = await Promise.all([
      this.prisma.persons.findMany({ where: PUBLIC_PERSON_WHERE, select: PUBLIC_PERSON_SELECT }),
      this.eventsService.list(false),
    ]);
    return { persons, customEvents };
  }

  /** app/events/page.tsx (adds avatar_url for the event cards). */
  async events() {
    const [persons, customEvents] = await Promise.all([
      this.prisma.persons.findMany({
        where: PUBLIC_PERSON_WHERE,
        select: { ...PUBLIC_PERSON_SELECT, avatar_url: true },
      }),
      this.eventsService.list(false),
    ]);
    return { persons, customEvents };
  }
}
