import { Body, Controller, Delete, Get, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { NotifiesAiReload } from '../ai/notifies-ai-reload.decorator';
import { Authz } from '../common/authz/matrix';
import { parseBody, UuidParam } from '../persons/validation';
import { RelationshipsService } from './relationships.service';

const createRelationshipSchema = z.object({
  person_a: z.string({ required_error: 'Thiếu thành viên.' }).uuid('Mã không hợp lệ.'),
  person_b: z.string({ required_error: 'Thiếu thành viên.' }).uuid('Mã không hợp lệ.'),
  type: z.enum(['marriage', 'biological_child', 'adopted_child'], {
    errorMap: () => ({ message: 'Loại quan hệ không hợp lệ.' }),
  }),
  note: z.string().nullable().optional(),
});

/** relationships (plan 3b): RelationshipManager reads/writes. */
@Controller()
export class RelationshipsController {
  constructor(private readonly relationships: RelationshipsService) {}

  @Get('relationships')
  @Authz('relationships.read')
  async all() {
    return { relationships: await this.relationships.all() };
  }

  @Get('persons/:id/relationships')
  @Authz('relationships.read')
  async forPerson(@Param('id', UuidParam) id: string) {
    return { relationships: await this.relationships.forPerson(id) };
  }

  @Post('relationships')
  @Authz('relationships.write')
  @NotifiesAiReload()
  create(@Body() body: unknown) {
    return this.relationships.create(parseBody(createRelationshipSchema, body));
  }

  @Delete('relationships/:id')
  @Authz('relationships.write')
  @NotifiesAiReload()
  async remove(@Param('id', UuidParam) id: string) {
    await this.relationships.remove(id);
    return { success: true };
  }
}
