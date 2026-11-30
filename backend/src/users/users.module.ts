import { Module } from '@nestjs/common';
import { PasswordWriteService } from './password-write.service';
import { UsersService } from './users.service';

@Module({
  providers: [UsersService, PasswordWriteService],
  exports: [UsersService, PasswordWriteService],
})
export class UsersModule {}
