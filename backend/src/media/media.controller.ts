import {
  Body,
  Controller,
  Delete,
  HttpCode,
  Param,
  Post,
  Put,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { NotifiesAiReload } from '../ai/notifies-ai-reload.decorator';
import { Authz } from '../common/authz/matrix';
import { UuidParam } from '../persons/validation';
import { MAX_UPLOAD_BYTES, MediaService, type UploadedImage } from './media.service';

// Multer limit has 1MB slack so the service (not multer) produces the 400 `{ error }` shape.
const upload = () =>
  FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES + 1024 * 1024 } });

/** Blog image upload (replaces frontend app/api/upload): editor/admin. */
@Controller('media')
export class MediaController {
  constructor(private readonly media: MediaService) {}

  @Post('upload')
  @HttpCode(200)
  @Authz('blog.write')
  @UseInterceptors(upload())
  uploadImage(@UploadedFile() file: UploadedImage | undefined, @Body('folder') folder?: string) {
    return this.media.uploadBlogImage(file, folder);
  }
}

/** persons.avatar_url lifecycle: deterministic Cloudinary public_id avatars/<personId>. */
@Controller('persons')
export class PersonAvatarController {
  constructor(private readonly media: MediaService) {}

  @Put(':id/avatar')
  @Authz('persons.write')
  @NotifiesAiReload()
  @UseInterceptors(upload())
  set(@Param('id', UuidParam) id: string, @UploadedFile() file: UploadedImage | undefined) {
    return this.media.setAvatar(id, file);
  }

  @Delete(':id/avatar')
  @Authz('persons.write')
  @NotifiesAiReload()
  remove(@Param('id', UuidParam) id: string) {
    return this.media.removeAvatar(id);
  }
}
