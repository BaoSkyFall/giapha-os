import { Module } from '@nestjs/common';
import { ChatGrantGuard } from './chat-grant.guard';
import { ChatGrantService } from './chat-grant.service';
import { ChatSessionsController, InternalChatSessionsController } from './chat-sessions.controller';
import { ChatSessionsService } from './chat-sessions.service';

@Module({
  controllers: [ChatSessionsController, InternalChatSessionsController],
  providers: [ChatSessionsService, ChatGrantService, ChatGrantGuard],
})
export class ChatSessionsModule {}
