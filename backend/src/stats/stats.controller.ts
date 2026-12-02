import { Controller, Get } from '@nestjs/common';
import { Authz } from '../common/authz/matrix';
import { StatsService } from './stats.service';

@Controller('stats')
export class StatsController {
  constructor(private readonly stats: StatsService) {}

  /** FamilyStats numbers (any signed-in user; members can read persons). */
  @Get('family')
  @Authz('stats.read')
  family() {
    return this.stats.family();
  }

  /** Admin blog dashboard counters. */
  @Get('blog')
  @Authz('blog.write')
  blog() {
    return this.stats.blog();
  }
}
