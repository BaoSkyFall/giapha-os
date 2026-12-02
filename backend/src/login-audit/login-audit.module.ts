import { Module } from '@nestjs/common';
import { LoginAuditRetentionService } from './login-audit-retention.service';
import { LoginAuditService } from './login-audit.service';
import { LOGIN_EVENT_WRITER, PrismaLoginEventWriter } from './login-event-writer';

@Module({
  providers: [
    LoginAuditService,
    LoginAuditRetentionService,
    { provide: LOGIN_EVENT_WRITER, useClass: PrismaLoginEventWriter },
  ],
  exports: [LoginAuditService],
})
export class LoginAuditModule {}
