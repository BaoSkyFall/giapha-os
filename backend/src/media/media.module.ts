import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env';
import { MediaController, PersonAvatarController } from './media.controller';
import { CloudinaryMediaDriver, FakeMediaDriver, MediaDriver } from './media.driver';
import { MediaService } from './media.service';

@Module({
  controllers: [MediaController, PersonAvatarController],
  providers: [
    MediaService,
    {
      provide: MediaDriver,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) =>
        config.get('MEDIA_DRIVER', { infer: true }) === 'cloudinary'
          ? new CloudinaryMediaDriver(config)
          : new FakeMediaDriver(),
    },
  ],
  exports: [MediaService, MediaDriver],
})
export class MediaModule {}
