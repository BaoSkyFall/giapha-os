import { Module } from '@nestjs/common';
import { DataRequestsController } from './data-requests.controller';
import { DataRequestsService } from './data-requests.service';
import { NotificationsService } from './notifications.service';

@Module({
  controllers: [DataRequestsController],
  providers: [DataRequestsService, NotificationsService],
})
export class DataRequestsModule {}
