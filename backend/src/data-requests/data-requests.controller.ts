import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { NotifiesAiReload } from '../ai/notifies-ai-reload.decorator';
import type { AuthUser } from '../common/auth-user';
import { Authz } from '../common/authz/matrix';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { DataRequestsService, type SubmitInput } from './data-requests.service';

type DecisionBody = { decisionNote?: string | null } | undefined;

/**
 * additional_data_requests (plan §4): any signed-in user creates and reads their own
 * (foreign -> 404); editor/admin read all, approve, reject.
 */
@Authz('dataRequests.own')
@Controller('data-requests')
export class DataRequestsController {
  constructor(private readonly requests: DataRequestsService) {}

  @Post()
  submit(@CurrentUser() user: AuthUser, @Body() body: SubmitInput) {
    return this.requests.submit(user, body ?? {});
  }

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.requests.list(user);
  }

  /** Admin only: SMS to the configured test phone for the latest request this admin approved. */
  @Post('sms-test')
  @HttpCode(200)
  @Authz('admin.data')
  smsTest(@CurrentUser() user: AuthUser) {
    return this.requests.sendLatestApprovedSmsTest(user);
  }

  @Get(':id')
  getOne(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.requests.getOne(user, id);
  }

  /** Writes persons / person_details_private / relationships -> AI reload. */
  @Post(':id/approve')
  @HttpCode(200)
  @Authz('dataRequests.review')
  @NotifiesAiReload()
  approve(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: DecisionBody) {
    return this.requests.approve(user, id, body?.decisionNote);
  }

  @Post(':id/reject')
  @HttpCode(200)
  @Authz('dataRequests.review')
  reject(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: DecisionBody) {
    return this.requests.reject(user, id, body?.decisionNote);
  }
}
