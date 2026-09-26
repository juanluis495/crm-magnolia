import { env } from '../../config/env.js';
import { queryOne, type Queryable } from '../../db/pool.js';

/**
 * Almacenamiento de adjuntos, intercambiable por configuración (MEDIA_STORAGE):
 *  - postgres (por defecto): sin costo ni servicios adicionales; tabla separada media_blobs.
 *  - s3: cualquier servicio compatible (AWS S3, Cloudflare R2, Backblaze B2, MinIO) para
 *    volúmenes grandes, sin cambiar el resto del sistema.
 * En ambos casos se guarda el contenido YA CIFRADO (AES-256-GCM): el proveedor nunca ve la imagen.
 */

export interface StoredObject {
  storage: 'postgres' | 's3';
  objectKey: string | null;
}

export interface MediaStorage {
  readonly kind: 'postgres' | 's3';
  /** Guarda el contenido cifrado. db permite escribir dentro de la misma transacción (postgres). */
  put(mediaId: string, encrypted: Buffer, db: Queryable): Promise<StoredObject>;
  get(mediaId: string, objectKey: string | null): Promise<Buffer>;
  delete(objectKey: string): Promise<void>;
}

class PostgresMediaStorage implements MediaStorage {
  readonly kind = 'postgres' as const;

  async put(mediaId: string, encrypted: Buffer, db: Queryable): Promise<StoredObject> {
    await db.query(`INSERT INTO media_blobs (media_id, data) VALUES ($1, $2)`, [mediaId, encrypted]);
    return { storage: 'postgres', objectKey: null };
  }

  async get(mediaId: string): Promise<Buffer> {
    const row = await queryOne<{ data: Buffer }>(`SELECT data FROM media_blobs WHERE media_id = $1`, [mediaId]);
    if (!row) throw new Error('Adjunto no encontrado en el almacenamiento');
    return row.data;
  }

  async delete(): Promise<void> {
    // El contenido se elimina en cascada junto con media_files.
  }
}

type S3Module = typeof import('@aws-sdk/client-s3');

class S3MediaStorage implements MediaStorage {
  readonly kind = 's3' as const;
  private client: import('@aws-sdk/client-s3').S3Client | null = null;
  private mod: S3Module | null = null;

  /** El SDK se carga solo si se usa S3 (no pesa en instalaciones solo-PostgreSQL). */
  private async s3() {
    this.mod ??= await import('@aws-sdk/client-s3');
    this.client ??= new this.mod.S3Client({
      region: env.S3_REGION,
      endpoint: env.S3_ENDPOINT,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      credentials: { accessKeyId: env.S3_ACCESS_KEY_ID!, secretAccessKey: env.S3_SECRET_ACCESS_KEY! },
    });
    return { client: this.client, mod: this.mod };
  }

  async put(mediaId: string, encrypted: Buffer): Promise<StoredObject> {
    const { client, mod } = await this.s3();
    const d = new Date();
    const key = `media/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${mediaId}.bin`;
    await client.send(
      new mod.PutObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: key,
        Body: encrypted,
        ContentType: 'application/octet-stream',
        ServerSideEncryption: env.S3_ENDPOINT ? undefined : 'AES256',
      }),
    );
    return { storage: 's3', objectKey: key };
  }

  async get(_mediaId: string, objectKey: string | null): Promise<Buffer> {
    if (!objectKey) throw new Error('Adjunto sin clave de objeto');
    const { client, mod } = await this.s3();
    const res = await client.send(new mod.GetObjectCommand({ Bucket: env.S3_BUCKET, Key: objectKey }));
    return Buffer.from(await res.Body!.transformToByteArray());
  }

  async delete(objectKey: string): Promise<void> {
    const { client, mod } = await this.s3();
    await client.send(new mod.DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: objectKey }));
  }
}

const postgresStorage = new PostgresMediaStorage();
let s3Storage: S3MediaStorage | null = null;

/** Almacenamiento para NUEVOS adjuntos. */
export function activeStorage(): MediaStorage {
  if (env.MEDIA_STORAGE === 's3') return (s3Storage ??= new S3MediaStorage());
  return postgresStorage;
}

/** Almacenamiento de un adjunto existente (permite migrar de postgres a s3 sin perder los antiguos). */
export function storageFor(kind: 'postgres' | 's3'): MediaStorage {
  if (kind === 'postgres') return postgresStorage;
  return (s3Storage ??= new S3MediaStorage());
}
