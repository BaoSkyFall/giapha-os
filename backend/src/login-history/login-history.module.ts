import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { LoginAuditModule } from '../login-audit/login-audit.module';
import { UsersAdminModule } from '../users/users-admin.module';
import { LoginHistoryController } from './login-history.controller';
import { LoginHistoryService } from './login-history.service';

@Module({
  imports: [AuthModule, UsersAdminModule, LoginAuditModule],
  controllers: [LoginHistoryController],
  providers: [LoginHistoryService],
})
export class LoginHistoryModule {}
