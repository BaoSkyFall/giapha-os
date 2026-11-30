import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import type { AuthUser } from '../common/auth-user';
import { Authz, isAllowed } from '../common/authz/matrix';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { UuidParam } from '../persons/validation';
import { type CustomEventPayload, EventsService } from './events.service';

/** custom_events (plan 3c). Drafts are only listed for roles that may write events. */
@Controller('events')
export class EventsController {
  constructor(private readonly events: EventsService) {}

  @Get()
  @Authz('events.read')
  async list(@CurrentUser() user: AuthUser, @Query('status') status?: string) {
    const includeDrafts = status !== 'published' && isAllowed('events.write', user.role);
    return { events: await this.events.list(includeDrafts) };
  }

  @Post()
  @Authz('events.write')
  async create(@CurrentUser() user: AuthUser, @Body() body: CustomEventPayload) {
    return { success: true, event: await this.events.create(body ?? {}, user.id) };
  }

  @Patch(':id')
  @Authz('events.write')
  async update(@Param('id', UuidParam) id: string, @Body() body: CustomEventPayload) {
    return { success: true, event: await this.events.update(id, body ?? {}) };
  }

  @Delete(':id')
  @Authz('events.write')
  async remove(@Param('id', UuidParam) id: string) {
    await this.events.remove(id);
    return { success: true };
  }
}
