import { Controller, Get, Query } from '@nestjs/common';
import { Authz } from '../common/authz/matrix';
import { GenealogyService } from './genealogy.service';

@Controller('genealogy')
export class GenealogyController {
  constructor(private readonly genealogy: GenealogyService) {}

  /** `{ persons, relationships }`; `view=kinship` → compact columns, `order=id` → stats ordering. */
  @Get('graph')
  @Authz('persons.read')
  graph(@Query('view') view?: string, @Query('order') order?: string) {
    return this.genealogy.graph(view === 'kinship' ? 'kinship' : 'full', order === 'id' ? 'id' : 'birth');
  }
}
