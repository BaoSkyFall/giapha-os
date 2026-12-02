import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LoginAuditModule } from '../login-audit/login-audit.module';
import { UsersAdminService } from './users-admin.service';
import { UsersController } from './users.controller';
import { UsersModule } from './users.module';

/** Admin endpoints (plan 3a); separate from UsersModule because it needs AuthModule's TokenService. */
@Module({
  imports: [UsersModule, AuthModule, LoginAuditModule],
  controllers: [UsersController],
  providers: [UsersAdminService],
  exports: [UsersAdminService],
})
export class UsersAdminModule {}
