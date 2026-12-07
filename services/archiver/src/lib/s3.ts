import { CreateBucketCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { archiverConfig } from '../config/env.js';

export interface ArchiveUploader {
  ensureBucket?(): Promise<void>;
  uploadGzipChunk(key: string, body: Buffer): Promise<void>;
}

export class S3ChunkUploader implements ArchiveUploader {
  private readonly client: S3Client;

  constructor(private readonly bucket = archiverConfig.s3Bucket) {
    this.client = new S3Client({
      endpoint: archiverConfig.s3Endpoint,
      region: archiverConfig.s3Region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: archiverConfig.s3AccessKeyId,
        secretAccessKey: archiverConfig.s3SecretAccessKey
      }
    });
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (err: unknown) {
      const meta = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (meta?.$metadata?.httpStatusCode === 404 || meta?.name === 'NotFound' || meta?.name === 'NoSuchBucket') {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
        console.log(`[Archiver S3] Created bucket "${this.bucket}"`);
        return;
      }
      throw err;
    }
  }

  async uploadGzipChunk(key: string, body: Buffer): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: 'application/gzip',
        ContentEncoding: 'gzip'
      })
    );
  }
}
