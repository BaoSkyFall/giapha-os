import { Global, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AiReloadInterceptor } from './ai-reload.interceptor';
import { AiServiceKeyGuard } from './ai-service-key.guard';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';
import { ReloadNotifier } from './reload-notifier.service';

@Global()
@Module({
  controllers: [AiController],
  providers: [
    AiService,
    AiServiceKeyGuard,
    ReloadNotifier,
    { provide: APP_INTERCEPTOR, useClass: AiReloadInterceptor },
  ],
  exports: [ReloadNotifier],
})
export class AiModule {}
