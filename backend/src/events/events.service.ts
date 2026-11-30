import { Injectable } from '@nestjs/common';
import type { custom_events, Prisma } from '@prisma/client';
import { badRequest, notFound } from '../persons/validation';
import { PrismaService } from '../prisma/prisma.service';

/** custom_events columns the events pages select (id, name, content, event_date, location, created_by, status). */
const EVENT_SELECT = {
  id: true,
  name: true,
  content: true,
  event_date: true,
  location: true,
  created_by: true,
  status: true,
} as const satisfies Prisma.custom_eventsSelect;

type EventDbRow = Pick<custom_events, keyof typeof EVENT_SELECT>;
/** event_date is a `date` column: serialized as YYYY-MM-DD like PostgREST did. */
export type EventRow = Omit<EventDbRow, 'event_date'> & { event_date: string };

export interface CustomEventPayload {
  name?: unknown;
  event_date?: unknown;
  location?: unknown;
  content?: unknown;
  status?: unknown;
}

const toDateString = (d: Date): string => d.toISOString().slice(0, 10);
export const toEventRow = (e: EventDbRow): EventRow => ({ ...e, event_date: toDateString(e.event_date) });

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** app/actions/custom-event.ts normalizePayload + its validation. */
function normalizePayload(payload: CustomEventPayload) {
  const name = str(payload.name)?.trim() ?? '';
  const eventDate = str(payload.event_date)?.trim() ?? '';
  if (!name || !eventDate) badRequest('Thiếu tên sự kiện hoặc ngày diễn ra.');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(eventDate) ? new Date(`${eventDate}T00:00:00.000Z`) : null;
  if (!date || Number.isNaN(date.getTime()) || toDateString(date) !== eventDate) {
    badRequest('Ngày diễn ra không hợp lệ.');
  }
  return {
    name,
    event_date: date,
    location: str(payload.location)?.trim() || null,
    content: str(payload.content)?.trim() || null,
    status: payload.status === 'draft' ? 'draft' : 'published',
  };
}

@Injectable()
export class EventsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Dashboard events (published only) / manage page (all), ordered by event_date then name. */
  async list(includeDrafts: boolean): Promise<EventRow[]> {
    const rows = await this.prisma.custom_events.findMany({
      where: includeDrafts ? {} : { status: 'published' },
      select: EVENT_SELECT,
      orderBy: [{ event_date: 'asc' }, { name: 'asc' }],
    });
    return rows.map(toEventRow);
  }

  /** created_by always comes from the session, never from the body. */
  async create(payload: CustomEventPayload, createdBy: string): Promise<EventRow> {
    const data = normalizePayload(payload);
    return toEventRow(
      await this.prisma.custom_events.create({ data: { ...data, created_by: createdBy }, select: EVENT_SELECT }),
    );
  }

  async update(id: string, payload: CustomEventPayload): Promise<EventRow> {
    const data = normalizePayload(payload);
    const r = await this.prisma.custom_events.updateMany({ where: { id }, data });
    if (r.count === 0) notFound('Không tìm thấy sự kiện.');
    return toEventRow(await this.prisma.custom_events.findUniqueOrThrow({ where: { id }, select: EVENT_SELECT }));
  }

  async remove(id: string): Promise<void> {
    const r = await this.prisma.custom_events.deleteMany({ where: { id } });
    if (r.count === 0) notFound('Không tìm thấy sự kiện.');
  }
}
