import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { v2 as cloudinary } from 'cloudinary';
import type { Env } from '../config/env';

export interface UploadOptions {
  folder?: string;
  publicId?: string;
  overwrite?: boolean;
  invalidate?: boolean;
}
export interface UploadResult {
  url: string;
  publicId: string;
  width?: number;
  height?: number;
}

export abstract class MediaDriver {
  abstract upload(buffer: Buffer, opts: UploadOptions): Promise<UploadResult>;
  abstract destroy(publicId: string): Promise<void>;
}

/** Real Cloudinary; credentials come from CLOUDINARY_URL (never logged). */
@Injectable()
export class CloudinaryMediaDriver extends MediaDriver {
  constructor(config: ConfigService<Env, true>) {
    super();
    // The SDK only reads CLOUDINARY_URL from the environment at import time, so parse it and
    // configure explicitly (otherwise uploads fail with "Must supply api_key").
    const url = config.get('CLOUDINARY_URL', { infer: true }) ?? process.env.CLOUDINARY_URL;
    const m = url ? /^cloudinary:\/\/([^:]+):([^@]+)@([^/?#]+)/.exec(url) : null;
    if (!m) throw new Error('CLOUDINARY_URL is missing or malformed (expected cloudinary://key:secret@cloud)');
    cloudinary.config({
      api_key: decodeURIComponent(m[1]),
      api_secret: decodeURIComponent(m[2]),
      cloud_name: m[3],
      secure: true,
    });
  }

  upload(buffer: Buffer, opts: UploadOptions): Promise<UploadResult> {
    return new Promise((resolve, reject) => {
      cloudinary.uploader
        .upload_stream(
          {
            folder: opts.folder,
            public_id: opts.publicId,
            overwrite: opts.overwrite,
            invalidate: opts.invalidate,
            resource_type: 'image',
            transformation: [{ quality: 'auto', fetch_format: 'auto' }],
          },
          (error, result) => {
            if (error || !result) return reject(error ?? new Error('Upload failed'));
            resolve({
              url: result.secure_url,
              publicId: result.public_id,
              width: result.width,
              height: result.height,
            });
          },
        )
        .end(buffer);
    });
  }

  async destroy(publicId: string): Promise<void> {
    await cloudinary.uploader.destroy(publicId, { invalidate: true });
  }
}

/** Test driver: records every call and returns deterministic URLs. */
@Injectable()
export class FakeMediaDriver extends MediaDriver {
  readonly uploads: { buffer: Buffer; opts: UploadOptions }[] = [];
  readonly destroyed: string[] = [];
  private seq = 0;

  upload(buffer: Buffer, opts: UploadOptions): Promise<UploadResult> {
    this.uploads.push({ buffer, opts });
    const base = opts.folder ?? 'misc';
    const publicId = opts.publicId ? `${base}/${opts.publicId}` : `${base}/fake-${++this.seq}`;
    return Promise.resolve({
      url: `https://fake.media.local/image/upload/v${++this.seq}/${publicId}`,
      publicId,
      width: 1,
      height: 1,
    });
  }

  destroy(publicId: string): Promise<void> {
    this.destroyed.push(publicId);
    return Promise.resolve();
  }
}
