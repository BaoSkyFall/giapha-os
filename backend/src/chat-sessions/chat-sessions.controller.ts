import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { AuthUser } from '../common/auth-user';
import { Authz } from '../common/authz/matrix';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { ChatGrantGuard, type GrantRequest } from './chat-grant.guard';
import { ChatSessionsService } from './chat-sessions.service';

/** Owner-only chat history (cookie session). Foreign sessions are 404, never reassigned. */
@Authz('chatSessions.own')
@Controller('chat-sessions')
export class ChatSessionsController {
  constructor(private readonly sessions: ChatSessionsService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.sessions.list(user.id);
  }

  /** Scoped grant for the Next chat route: {grant, expiresAt}. */
  @Post('grant')
  @HttpCode(200)
  grant(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.sessions.mintGrant(user.id, body);
  }

  @Post()
  @HttpCode(200)
  upsert(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    return this.sessions.upsert(user.id, body);
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.sessions.get(user.id, id);
  }

  @Delete(':id')
  remove(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.sessions.remove(user.id, id);
  }
}

/** Server-to-server upsert authorised only by `Bearer <chat grant>`. */
@Public()
@UseGuards(ChatGrantGuard)
@Controller('internal/chat-sessions')
export class InternalChatSessionsController {
  constructor(private readonly sessions: ChatSessionsService) {}

  @Post()
  @HttpCode(200)
  upsert(@Req() req: GrantRequest, @Body() body: unknown) {
    return this.sessions.internalUpsert(req.chatGrant!, body);
  }
}
