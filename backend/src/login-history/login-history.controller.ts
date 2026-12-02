import { Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import type { AuthUser } from '../common/auth-user';
import { Authz } from '../common/authz/matrix';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { intQuery } from '../common/http/query';
import { badRequest, UuidParam } from '../persons/validation';
import { UsersAdminService } from '../users/users-admin.service';
import { LoginHistoryService, RESULT_FILTERS, type ResultFilter } from './login-history.service';

/** Optional `YYYY-MM-DD` (a real calendar date); anything else → 400. */
const dateQuery = (raw: string | undefined, name: string): string | undefined => {
  if (raw === undefined || raw === '') return undefined;
  const d = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T00:00:00Z`) : null;
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
    badRequest(`Tham số ${name} không hợp lệ.`);
  }
  return raw;
};

/** Admin-only login history: every login attempt + admin session actions (lock/unlock via UsersAdminService). */
@Authz('loginHistory.admin')
@Controller('admin/login-history')
export class LoginHistoryController {
  constructor(
    private readonly history: LoginHistoryService,
    private readonly usersAdmin: UsersAdminService,
  ) {}

  @Get('events')
  events(
    @Query('search') search?: string,
    @Query('result') result?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('offset') offset?: string,
    @Query('limit') limit?: string,
  ) {
    if (result !== undefined && result !== '' && !(RESULT_FILTERS as readonly string[]).includes(result)) {
      badRequest('Tham số result không hợp lệ.');
    }
    return this.history.events({
      search: typeof search === 'string' ? search : '',
      result: result ? (result as ResultFilter) : undefined,
      from: dateQuery(from, 'from'),
      to: dateQuery(to, 'to'),
      offset: intQuery(offset, 0, 0, Number.MAX_SAFE_INTEGER, 'offset'),
      limit: intQuery(limit, 50, 1, 100, 'limit'),
    });
  }

  @Get('users/:userId')
  detail(@CurrentUser() user: AuthUser, @Param('userId', UuidParam) userId: string) {
    return this.history.detail(userId, user);
  }

  @Post('users/:userId/sessions/:familyId/revoke')
  @HttpCode(200)
  revokeSession(
    @CurrentUser() user: AuthUser,
    @Param('userId', UuidParam) userId: string,
    @Param('familyId', UuidParam) familyId: string,
  ) {
    return this.history.revokeSession(user, userId, familyId);
  }

  @Post('users/:userId/sessions/revoke-all')
  @HttpCode(200)
  revokeAll(@CurrentUser() user: AuthUser, @Param('userId', UuidParam) userId: string) {
    return this.history.revokeAll(user, userId);
  }

  @Post('users/:userId/lock')
  @HttpCode(200)
  async lock(@CurrentUser() user: AuthUser, @Param('userId', UuidParam) userId: string) {
    await this.usersAdmin.setActive(user.id, userId, false);
    return { success: true };
  }

  @Post('users/:userId/unlock')
  @HttpCode(200)
  async unlock(@CurrentUser() user: AuthUser, @Param('userId', UuidParam) userId: string) {
    await this.usersAdmin.setActive(user.id, userId, true);
    return { success: true };
  }
}
