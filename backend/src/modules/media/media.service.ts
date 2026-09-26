import { createHash, randomUUID } from 'node:crypto';
import { env } from '../../config/env.js';
import { pool, query, queryOne, withTransaction } from '../../db/pool.js';
import { decryptBuffer, encryptBuffer } from '../../lib/crypto.js';
import { logger } from '../../lib/logger.js';
import { PermanentJobError, registerJobHandler } from '../../jobs/queue.js';
import { emitToInbox } from '../../realtime/io.js';
import { graphRequest } from '../channels/meta.client.js';
import { samplePng } from './samplePng.js';
import { activeStorage, storageFor } from './storage.js';

/**
 * Adjuntos multimedia (fotos, audios, videos, documentos) recibidos por WhatsApp,
 * Instagram y Facebook. Se descargan en segundo plano (cola de trabajos), se
 * verifican por su firma binaria real, se cifran y se guardan con límite de
 * tamaño y retención (minimización: pueden contener información de salud).
 */

export const MEDIA_JOB = 'media.download';

export interface MediaRef {
  /** whatsapp: id de medio de Cloud API; url: enlace temporal de la CDN de Meta; sample: simulador. */
  source: 'whatsapp' | 'url' | 'sample';
  ref: string;
  kind: string;
}

export type MediaStatus = 'pending' | 'stored' | 'too_large' | 'unsupported' | 'failed' | 'unavailable' | 'expired';

class MediaRejected extends PermanentJobError {
  constructor(
    readonly status: MediaStatus,
    message: string,
  ) {
    super(message);
  }
}

/** Tipos permitidos. SVG y HTML se excluyen a propósito (pueden ejecutar código). */
const ALLOWED = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/amr',
  'video/mp4',
  'video/3gpp',
  'application/pdf',
]);

/** Detecta el tipo REAL por su firma binaria (no se confía en el Content-Type declarado). */
export function sniffMime(buf: Buffer): string | null {
  const hex = buf.subarray(0, 12).toString('hex');
  const ascii = buf.subarray(0, 12).toString('latin1');
  if (hex.startsWith('ffd8ff')) return 'image/jpeg';
  if (hex.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (ascii.startsWith('GIF8')) return 'image/gif';
  if (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP') return 'image/webp';
  if (ascii.startsWith('%PDF-')) return 'application/pdf';
  if (ascii.startsWith('OggS')) return 'audio/ogg';
  if (ascii.startsWith('#!AMR')) return 'audio/amr';
  if (ascii.startsWith('ID3') || (buf[0] === 0xff && ((buf[1] ?? 0) & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (ascii.slice(4, 8) === 'ftyp') {
    const brand = ascii.slice(8, 12);
    if (brand.startsWith('3gp')) return 'video/3gpp';
    if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4';
    return 'video/mp4';
  }
  return null;
}

/** Solo se descargan adjuntos desde dominios de Meta por HTTPS (evita SSRF). */
const ALLOWED_HOSTS = [/(^|\.)fbcdn\.net$/, /(^|\.)fbsbx\.com$/, /(^|\.)facebook\.com$/, /(^|\.)cdninstagram\.com$/, /(^|\.)whatsapp\.net$/];

export function assertAllowedMediaUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new MediaRejected('failed', 'URL de adjunto inválida');
  }
  if (url.protocol !== 'https:' || !ALLOWED_HOSTS.some((re) => re.test(url.hostname))) {
    throw new MediaRejected('failed', `Origen de adjunto no permitido: ${url.hostname}`);
  }
  return url;
}

async function fetchLimited(url: URL, headers: Record<string, string>): Promise<Buffer> {
  let res: Response;
  try {
    res = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    throw new Error(`No se pudo descargar el adjunto: ${(err as Error).message}`); // reintentable
  }
  if (!res.ok) {
    if (res.status >= 500 || res.status === 429) throw new Error(`Descarga de adjunto respondió ${res.status}`);
    throw new MediaRejected('failed', `Descarga de adjunto respondió ${res.status}`);
  }
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > env.MEDIA_MAX_BYTES) throw new MediaRejected('too_large', 'El adjunto supera el tamaño máximo');
  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body!.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > env.MEDIA_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new MediaRejected('too_large', 'El adjunto supera el tamaño máximo');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function download(ref: MediaRef): Promise<Buffer> {
  if (ref.source === 'sample') {
    if (env.NODE_ENV === 'production') throw new MediaRejected('unavailable', 'Adjunto de ejemplo no disponible en producción');
    return samplePng();
  }
  if (env.CHANNELS_MODE !== 'live') throw new MediaRejected('unavailable', 'Modo sandbox: no se descargan adjuntos reales');
  if (ref.source === 'whatsapp') {
    if (!/^\d{1,40}$/.test(ref.ref)) throw new MediaRejected('failed', 'Id de medio inválido');
    const meta = await graphRequest<{ url?: string; file_size?: number }>('GET', `/${ref.ref}`, { token: env.WHATSAPP_ACCESS_TOKEN });
    if (meta.file_size && meta.file_size > env.MEDIA_MAX_BYTES) throw new MediaRejected('too_large', 'El adjunto supera el tamaño máximo');
    if (!meta.url) throw new MediaRejected('failed', 'Meta no entregó la URL del adjunto');
    return fetchLimited(assertAllowedMediaUrl(meta.url), { Authorization: `Bearer ${env.WHATSAPP_ACCESS_TOKEN}` });
  }
  return fetchLimited(assertAllowedMediaUrl(ref.ref), {});
}

async function setStatus(messageId: string, media: Record<string, unknown>): Promise<string | null> {
  const row = await queryOne<{ conversation_id: string }>(
    `UPDATE messages SET payload = jsonb_set(payload, '{media}', coalesce(payload->'media', '{}'::jsonb) || $2::jsonb)
      WHERE id = $1 RETURNING conversation_id`,
    [messageId, JSON.stringify(media)],
  );
  return row?.conversation_id ?? null;
}

/** Guarda un adjunto ya verificado: cifra, persiste y vincula al mensaje. */
export async function saveMedia(messageId: string, data: Buffer, contentType: string): Promise<string> {
  const mediaId = randomUUID();
  const encrypted = encryptBuffer(data, `media:${mediaId}`);
  const storage = activeStorage();
  // Con S3 el objeto se sube antes de la transacción; si ésta falla, se registra para borrarlo.
  const external = storage.kind === 's3' ? await storage.put(mediaId, encrypted, pool) : null;
  try {
    await withTransaction(async (db) => {
      const stored = external ?? { storage: 'postgres' as const, objectKey: null };
      await db.query(
        `INSERT INTO media_files (id, message_id, storage, object_key, content_type, size_bytes, sha256)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [mediaId, messageId, stored.storage, stored.objectKey, contentType, data.length, createHash('sha256').update(data).digest('hex')],
      );
      if (!external) await storage.put(mediaId, encrypted, db);
    });
  } catch (err) {
    if (external?.objectKey) await pool.query(`INSERT INTO media_deletions (object_key) VALUES ($1)`, [external.objectKey]).catch(() => undefined);
    throw err;
  }
  return mediaId;
}

async function runDownload(payload: Record<string, unknown>): Promise<void> {
  const messageId = payload.messageId as string;
  const ref = payload.ref as MediaRef;
  const exists = await queryOne(`SELECT 1 FROM messages WHERE id = $1`, [messageId]);
  if (!exists) return; // el mensaje fue eliminado (p. ej. anonimización)
  const already = await queryOne(`SELECT 1 FROM media_files WHERE message_id = $1`, [messageId]);
  if (already) return;

  try {
    const data = await download(ref);
    const mime = sniffMime(data);
    if (!mime || !ALLOWED.has(mime)) throw new MediaRejected('unsupported', 'Tipo de archivo no permitido');
    const mediaId = await saveMedia(messageId, data, mime);
    const conversationId = await setStatus(messageId, { status: 'stored', mediaId, contentType: mime, sizeBytes: data.length });
    if (conversationId) emitToInbox('message:updated', { conversationId, messageId });
  } catch (err) {
    if (err instanceof MediaRejected) {
      const conversationId = await setStatus(messageId, { status: err.status, reason: err.message });
      if (conversationId) emitToInbox('message:updated', { conversationId, messageId });
      if (err.status !== 'unavailable') logger.warn({ messageId, status: err.status, msg: err.message }, 'Adjunto no guardado');
      return; // rechazo definitivo: no se reintenta
    }
    throw err; // error transitorio: la cola reintenta con retroceso
  }
}

registerJobHandler(MEDIA_JOB, {
  run: runDownload,
  async onFailure(payload, _error, willRetry) {
    if (willRetry) return;
    const conversationId = await setStatus(payload.messageId as string, { status: 'failed' });
    if (conversationId) emitToInbox('message:updated', { conversationId, messageId: payload.messageId });
  },
});

export interface MediaFileRow {
  id: string;
  message_id: string;
  storage: 'postgres' | 's3';
  object_key: string | null;
  content_type: string;
  size_bytes: number;
  lead_id: string;
  lead_status: string;
}

export async function findMediaFile(id: string): Promise<MediaFileRow | null> {
  return queryOne<MediaFileRow>(
    `SELECT mf.id, mf.message_id, mf.storage, mf.object_key, mf.content_type, mf.size_bytes,
            c.lead_id, l.status AS lead_status
       FROM media_files mf
       JOIN messages m ON m.id = mf.message_id
       JOIN conversations c ON c.id = m.conversation_id
       JOIN leads l ON l.id = c.lead_id
      WHERE mf.id = $1 AND l.anonymized_at IS NULL`,
    [id],
  );
}

export async function readMedia(file: MediaFileRow): Promise<Buffer> {
  const encrypted = await storageFor(file.storage).get(file.id, file.object_key);
  return decryptBuffer(encrypted, `media:${file.id}`);
}

/** Retención: elimina adjuntos más antiguos que MEDIA_RETENTION_DAYS (el mensaje queda con aviso). */
export async function purgeExpiredMedia(): Promise<number> {
  if (!env.MEDIA_RETENTION_DAYS) return 0;
  const rows = await query<{ message_id: string }>(
    `DELETE FROM media_files WHERE id IN (
       SELECT id FROM media_files WHERE created_at < now() - make_interval(days => $1) LIMIT 500)
     RETURNING message_id`,
    [env.MEDIA_RETENTION_DAYS],
  );
  for (const r of rows) await setStatus(r.message_id, { status: 'expired', mediaId: null });
  return rows.length;
}

/** Procesa la bandeja de borrados de S3 (generada por trigger, incluso en eliminaciones en cascada). */
export async function processMediaDeletions(): Promise<number> {
  const rows = await query<{ id: string; object_key: string }>(
    `SELECT d.id::text AS id, d.object_key FROM media_deletions d ORDER BY d.id LIMIT 200`,
  );
  if (!rows.length) return 0;
  if (!env.S3_BUCKET) {
    logger.warn({ pending: rows.length }, 'Hay objetos S3 por borrar pero S3 no está configurado');
    return 0;
  }
  let n = 0;
  for (const r of rows) {
    try {
      await storageFor('s3').delete(r.object_key);
      await pool.query(`DELETE FROM media_deletions WHERE id = $1`, [r.id]);
      n++;
    } catch (err) {
      logger.warn({ err, key: r.object_key }, 'No se pudo borrar un adjunto en S3');
    }
  }
  return n;
}
