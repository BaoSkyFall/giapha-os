import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { MediaDriver } from './media.driver';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const BLOG_FOLDERS = ['blog/covers', 'blog/content'] as const;

export interface UploadedImage {
  buffer: Buffer;
  mimetype: string;
  size: number;
}

const bad = (error: string): never => {
  throw new BadRequestException({ error });
};

function assertImage(file: UploadedImage | undefined): UploadedImage {
  if (!file) return bad('No file provided');
  if (!file.mimetype.startsWith('image/')) return bad('Only image files are allowed');
  if (file.size > MAX_UPLOAD_BYTES) return bad('File too large (max 10MB)');
  return file;
}

@Injectable()
export class MediaService {
  constructor(
    private readonly driver: MediaDriver,
    private readonly prisma: PrismaService,
  ) {}

  async uploadBlogImage(file: UploadedImage | undefined, folder: string | undefined) {
    const img = assertImage(file);
    const target = folder || 'blog/content';
    if (!(BLOG_FOLDERS as readonly string[]).includes(target)) return bad('Invalid folder');
    const r = await this.driver.upload(img.buffer, { folder: target });
    return { url: r.url, public_id: r.publicId, width: r.width, height: r.height };
  }

  private async requirePerson(id: string) {
    const p = await this.prisma.persons.findUnique({ where: { id }, select: { id: true } });
    if (!p) throw new NotFoundException({ error: 'Không tìm thấy thành viên.' });
  }

  /** Deterministic public_id avatars/<id>: re-uploads overwrite and the CDN cache is invalidated. */
  async setAvatar(id: string, file: UploadedImage | undefined) {
    const img = assertImage(file);
    await this.requirePerson(id);
    const r = await this.driver.upload(img.buffer, {
      folder: 'avatars',
      publicId: id,
      overwrite: true,
      invalidate: true,
    });
    await this.prisma.persons.update({ where: { id }, data: { avatar_url: r.url } });
    return { avatar_url: r.url, public_id: r.publicId };
  }

  async removeAvatar(id: string) {
    await this.requirePerson(id);
    await this.driver.destroy(`avatars/${id}`);
    await this.prisma.persons.update({ where: { id }, data: { avatar_url: null } });
    return { success: true };
  }
}
