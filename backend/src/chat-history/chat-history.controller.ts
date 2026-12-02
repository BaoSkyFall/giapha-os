import { Controller, Delete, Get, HttpCode, Param, Query } from '@nestjs/common';
import { Authz } from '../common/authz/matrix';
import { intQuery } from '../common/http/query';
import { badRequest, UuidParam } from '../persons/validation';
import { ChatHistoryService, STATS_DAYS, type StatsDays } from './chat-history.service';

/** Admin-only view over every member's AI chat sessions (owner routes stay in chat-sessions). */
@Authz('chatHistory.admin')
@Controller('admin/chat-history')
export class ChatHistoryController {
  constructor(private readonly history: ChatHistoryService) {}

  @Get('members')
  members(@Query('search') search?: string, @Query('offset') offset?: string, @Query('limit') limit?: string) {
    return this.history.members(
      typeof search === 'string' ? search : '',
      intQuery(offset, 0, 0, Number.MAX_SAFE_INTEGER, 'offset'),
      intQuery(limit, 50, 1, 100, 'limit'),
    );
  }

  @Get('members/:userId/sessions')
  memberSessions(@Param('userId', UuidParam) userId: string) {
    return this.history.memberSessions(userId);
  }

  @Get('sessions/:id')
  session(@Param('id', UuidParam) id: string) {
    return this.history.session(id);
  }

  @Delete('sessions/:id')
  @HttpCode(204)
  remove(@Param('id', UuidParam) id: string) {
    return this.history.remove(id);
  }

  @Get('stats')
  stats(@Query('days') days?: string) {
    const n = intQuery(days, 30, 0, 365, 'days');
    if (!(STATS_DAYS as readonly number[]).includes(n)) badRequest('Tham số days không hợp lệ.');
    return this.history.stats(n as StatsDays);
  }
}
