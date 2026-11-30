import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { NotifiesAiReload } from '../ai/notifies-ai-reload.decorator';
import { Authz } from '../common/authz/matrix';
import {
  bulkChildrenSchema,
  bulkUpdateSchema,
  createPersonSchema,
  privateFieldsSchema,
  quickSpouseSchema,
  updatePersonSchema,
} from './persons.schemas';
import { type ListQuery, PersonsService } from './persons.service';
import { parseBody, UuidParam } from './validation';

/** persons + person_details_private (plan 3b). Static paths are declared before `:id`. */
@Controller('persons')
export class PersonsController {
  constructor(private readonly persons: PersonsService) {}

  /** `?all=1` → `{ persons }` (single query); otherwise the paginated members list. */
  @Get()
  @Authz('persons.read')
  async list(@Query() query: ListQuery & { all?: string }) {
    if (query.all === '1' || query.all === 'true') return { persons: await this.persons.all() };
    return this.persons.list(query);
  }

  /** app/api/members/search: `{ ok, persons, traceId }`. */
  @Get('search')
  @Authz('persons.read')
  async search(@Query('q') q?: string, @Query('limit') limit?: string) {
    return { ok: true, persons: await this.persons.search(q, limit), traceId: randomUUID() };
  }

  @Get('lookup')
  @Authz('persons.read')
  async lookup(@Query('q') q?: string, @Query('exclude') exclude?: string) {
    return { persons: await this.persons.lookup(q, exclude) };
  }

  /** LineageManager: `{ updates: [{ id, generation, birth_order }] }`. */
  @Patch('bulk')
  @Authz('persons.write')
  @NotifiesAiReload()
  bulkUpdate(@Body() body: unknown) {
    return this.persons.bulkUpdate(parseBody(bulkUpdateSchema, body).updates);
  }

  @Post()
  @Authz('persons.write')
  @NotifiesAiReload()
  create(@Body() body: unknown) {
    return this.persons.create(parseBody(createPersonSchema, body));
  }

  @Get(':id')
  @Authz('persons.read')
  get(@Param('id', UuidParam) id: string) {
    return this.persons.get(id);
  }

  @Patch(':id')
  @Authz('persons.write')
  @NotifiesAiReload()
  update(@Param('id', UuidParam) id: string, @Body() body: unknown) {
    return this.persons.update(id, parseBody(updatePersonSchema, body));
  }

  @Delete(':id')
  @Authz('persons.write')
  @NotifiesAiReload()
  async remove(@Param('id', UuidParam) id: string) {
    await this.persons.remove(id);
    return { success: true };
  }

  @Get(':id/private')
  @Authz('persons.private.read')
  getPrivate(@Param('id', UuidParam) id: string) {
    return this.persons.getPrivate(id);
  }

  @Put(':id/private')
  @Authz('persons.write')
  @NotifiesAiReload()
  upsertPrivate(@Param('id', UuidParam) id: string, @Body() body: unknown) {
    return this.persons.upsertPrivate(id, parseBody(privateFieldsSchema, body));
  }

  /** SyncFamilyButton. */
  @Post(':id/sync-family')
  @HttpCode(200)
  @Authz('persons.write')
  @NotifiesAiReload()
  syncFamily(@Param('id', UuidParam) id: string) {
    return this.persons.syncFamily(id);
  }

  /** RelationshipManager bulk "add children". */
  @Post(':id/children')
  @Authz('persons.write')
  @NotifiesAiReload()
  addChildren(@Param('id', UuidParam) id: string, @Body() body: unknown) {
    return this.persons.addChildren(id, parseBody(bulkChildrenSchema, body));
  }

  /** RelationshipManager quick "add spouse". */
  @Post(':id/spouse')
  @Authz('persons.write')
  @NotifiesAiReload()
  addSpouse(@Param('id', UuidParam) id: string, @Body() body: unknown) {
    return this.persons.addSpouse(id, parseBody(quickSpouseSchema, body));
  }
}
