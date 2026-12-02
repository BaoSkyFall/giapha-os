import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import type { AuthUser } from '../common/auth-user';
import { Authz } from '../common/authz/matrix';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { UuidParam } from '../persons/validation';
import { UsersAdminService } from './users-admin.service';

type Raw = Record<string, unknown>;

/** Admin user management (plan 3a) — replaces the users RPCs used by app/actions/user.ts. */
@Authz('users.admin')
@Controller('users')
export class UsersController {
  constructor(private readonly admin: UsersAdminService) {}

  @Get()
  list() {
    return this.admin.list();
  }

  @Post('phone')
  async createPhoneUser(@Body() body: Raw) {
    const { id } = await this.admin.createPhoneUser(body ?? {});
    return { success: true, id };
  }

  @Patch(':id/role')
  async setRole(@Param('id', UuidParam) id: string, @Body() body: Raw) {
    await this.admin.setRole(id, body?.role);
    return { success: true };
  }

  @Patch(':id/active')
  async setActive(@CurrentUser() user: AuthUser, @Param('id', UuidParam) id: string, @Body() body: Raw) {
    await this.admin.setActive(user.id, id, body?.is_active);
    return { success: true };
  }

  @Post(':id/reset-password')
  @HttpCode(200)
  async resetPassword(@CurrentUser() user: AuthUser, @Param('id', UuidParam) id: string) {
    await this.admin.resetPassword(user.id, id);
    return { success: true };
  }

  @Delete(':id')
  async remove(@CurrentUser() user: AuthUser, @Param('id', UuidParam) id: string) {
    await this.admin.remove(user.id, id);
    return { success: true };
  }
}
