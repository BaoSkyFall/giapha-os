import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AiModule } from './ai/ai.module';
import { AuthModule } from './auth/auth.module';
import { validateEnv } from './config/env';
import { HealthController } from './health/health.controller';
import { PrismaModule } from './prisma/prisma.module';
import { EventsModule } from './events/events.module';
import { GenealogyModule } from './genealogy/genealogy.module';
import { PersonsModule } from './persons/persons.module';
import { PublicModule } from './public/public.module';
import { RelationshipsModule } from './relationships/relationships.module';
import { UsersAdminModule } from './users/users-admin.module';
import { BlogModule } from './blog/blog.module';
import { ChatSessionsModule } from './chat-sessions/chat-sessions.module';
import { DataRequestsModule } from './data-requests/data-requests.module';
import { DataTransferModule } from './data-transfer/data-transfer.module';
import { StatsModule } from './stats/stats.module';
import { ChatHistoryModule } from './chat-history/chat-history.module';
import { LoginHistoryModule } from './login-history/login-history.module';
import { MediaModule } from './media/media.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true, validate: validateEnv }),
    PrismaModule,
    AuthModule,
    AiModule,
    UsersAdminModule,
    PersonsModule,
    RelationshipsModule,
    GenealogyModule,
    EventsModule,
    PublicModule,
    BlogModule,
    DataRequestsModule,
    DataTransferModule,
    ChatSessionsModule,
    StatsModule,
    ChatHistoryModule,
    LoginHistoryModule,
    MediaModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
