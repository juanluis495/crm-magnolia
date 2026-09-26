import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env.js';
import { workQueue } from '../../src/jobs/queue.js';
import { ingestInbound } from '../../src/modules/leads/capture.service.js';
import { changeLeadStatusTx } from '../../src/modules/leads/leads.service.js';
import { assertAllowedMediaUrl, processMediaDeletions, purgeExpiredMedia, sniffMime } from '../../src/modules/media/media.service.js';
import { samplePng } from '../../src/modules/media/samplePng.js';
import { loginAs, pool, request, app, resetDb } from '../helpers.js';

// La suite comparte proceso: se restaura la configuración al terminar este archivo.
const envSnapshot = { ...env };
afterAll(() => Object.assign(env, envSnapshot));

beforeEach(resetDb);
afterEach(() => {
  vi.restoreAllMocks();
  env.CHANNELS_MODE = 'sandbox';
  env.WHATSAPP_ACCESS_TOKEN = '';
});

const PNG = samplePng();

async function whatsappImage(n: number, source: 'sample' | 'whatsapp' = 'sample', ref = `sim-${n}`) {
  return ingestInbound({
    channel: 'whatsapp',
    externalUserId: `5698000000${n}`,
    phone: `+5698000000${n}`,
    displayName: `Foto ${n}`,
    externalMessageId: `wamid.img${n}`,
    text: '[Imagen] mi sonrisa',
    contentType: 'image',
    media: { source, ref, kind: 'image' },
  });
}

async function mediaOf(messageId: string) {
  return (await pool.query(`SELECT payload->'media' AS media FROM messages WHERE id = $1`, [messageId])).rows[0].media;
}

describe('Detección de tipo por firma binaria', () => {
  it('identifica formatos permitidos e ignora el tipo declarado', () => {
    expect(sniffMime(PNG)).toBe('image/png');
    expect(sniffMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('image/jpeg');
    expect(sniffMime(Buffer.from('%PDF-1.7\n'))).toBe('application/pdf');
    expect(sniffMime(Buffer.from('OggS\0\0\0\0'))).toBe('audio/ogg');
    expect(sniffMime(Buffer.from('\0\0\0\x18ftypmp42'))).toBe('video/mp4');
    expect(sniffMime(Buffer.from('\0\0\0\x18ftypM4A '))).toBe('audio/mp4');
    expect(sniffMime(Buffer.from('<svg onload="alert(1)">'))).toBeNull();
    expect(sniffMime(Buffer.from('<html><script>'))).toBeNull();
  });

  it('solo permite descargar desde dominios de Meta por HTTPS (anti-SSRF)', () => {
    expect(assertAllowedMediaUrl('https://lookaside.fbsbx.com/whatsapp_business/x').hostname).toBe('lookaside.fbsbx.com');
    expect(assertAllowedMediaUrl('https://scontent.xx.fbcdn.net/v/t1.jpg').hostname).toBe('scontent.xx.fbcdn.net');
    expect(() => assertAllowedMediaUrl('http://lookaside.fbsbx.com/x')).toThrow();
    expect(() => assertAllowedMediaUrl('https://169.254.169.254/latest/meta-data')).toThrow();
    expect(() => assertAllowedMediaUrl('https://fbsbx.com.evil.example/x')).toThrow();
    expect(() => assertAllowedMediaUrl('no-es-url')).toThrow();
  });
});

describe('Adjuntos: descarga en segundo plano, cifrado y entrega autorizada', () => {
  it('guarda la imagen cifrada y solo la entrega a quien tiene acceso', async () => {
    const rec = await loginAs('recepcionista');
    const dentist = await loginAs('odontologo');
    const r = await whatsappImage(1);
    expect(await mediaOf(r.messageId!)).toMatchObject({ status: 'pending', kind: 'image' });

    expect(await workQueue()).toBe(1);
    const media = await mediaOf(r.messageId!);
    expect(media).toMatchObject({ status: 'stored', contentType: 'image/png', sizeBytes: PNG.length });

    // En reposo está cifrado: el contenido guardado no contiene la firma PNG.
    const blob = await pool.query(`SELECT data FROM media_blobs WHERE media_id = $1`, [media.mediaId]);
    expect(blob.rows[0].data.includes(PNG.subarray(0, 8))).toBe(false);

    const msgs = await rec.agent.get(`/api/conversations/${r.conversationId}/messages`);
    expect(msgs.body.items[0].media).toMatchObject({ status: 'stored', mediaId: media.mediaId });

    const got = await rec.agent.get(`/api/media/${media.mediaId}`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(got.status).toBe(200);
    expect(Buffer.compare(got.body as Buffer, PNG)).toBe(0);
    expect(got.headers['content-type']).toBe('image/png');
    expect(got.headers['content-security-policy']).toContain('sandbox');
    expect(got.headers['cache-control']).toContain('no-store');
    const audit = await pool.query(`SELECT 1 FROM audit_log WHERE action = 'media.view' AND entity_id = $1`, [r.leadId]);
    expect(audit.rowCount).toBe(1);

    // El odontólogo no ve adjuntos de leads no derivados; sí cuando el lead tiene cita.
    expect((await dentist.agent.get(`/api/media/${media.mediaId}`)).status).toBe(404);
    await changeLeadStatusTx(r.leadId, { status: 'cita_agendada' }, { userId: null });
    expect((await dentist.agent.get(`/api/media/${media.mediaId}`)).status).toBe(200);

    expect((await request(app).get(`/api/media/${media.mediaId}`)).status).toBe(401);
  });

  it('descarga desde WhatsApp Cloud API (modo live) con token en cabecera, no en la URL', async () => {
    env.CHANNELS_MODE = 'live';
    env.WHATSAPP_ACCESS_TOKEN = 'token-wa';
    const calls: Array<{ url: string; auth: string | null }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
      if (url.includes('graph.facebook.com')) {
        return new Response(JSON.stringify({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1', file_size: PNG.length }), { status: 200 });
      }
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/jpeg' } }); // tipo declarado falso
    });
    const r = await whatsappImage(2, 'whatsapp', '123456789');
    await workQueue();
    expect(await mediaOf(r.messageId!)).toMatchObject({ status: 'stored', contentType: 'image/png' });
    expect(calls[0]!.url).toMatch(/graph\.facebook\.com\/v\d+\.\d+\/123456789$/);
    expect(calls.every((c) => c.auth === 'Bearer token-wa')).toBe(true);
    expect(calls.every((c) => !c.url.includes('token-wa'))).toBe(true);
  });

  it('rechaza archivos demasiado grandes, tipos no permitidos y orígenes externos', async () => {
    env.CHANNELS_MODE = 'live';
    env.WHATSAPP_ACCESS_TOKEN = 'token-wa';
    let scenario = 'big';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('graph.facebook.com')) {
        if (scenario === 'big') return new Response(JSON.stringify({ url: 'https://lookaside.fbsbx.com/x', file_size: env.MEDIA_MAX_BYTES + 1 }));
        if (scenario === 'evil') return new Response(JSON.stringify({ url: 'https://attacker.example/x', file_size: 10 }));
        return new Response(JSON.stringify({ url: 'https://lookaside.fbsbx.com/x', file_size: 10 }));
      }
      return new Response('<svg onload="alert(1)"></svg>', { status: 200, headers: { 'content-type': 'image/png' } });
    });
    const big = await whatsappImage(3, 'whatsapp', '111');
    await workQueue();
    expect(await mediaOf(big.messageId!)).toMatchObject({ status: 'too_large' });

    scenario = 'evil';
    const evil = await whatsappImage(4, 'whatsapp', '222');
    await workQueue();
    expect(await mediaOf(evil.messageId!)).toMatchObject({ status: 'failed' });

    scenario = 'svg';
    const svg = await whatsappImage(5, 'whatsapp', '333');
    await workQueue();
    expect(await mediaOf(svg.messageId!)).toMatchObject({ status: 'unsupported' });
    expect((await pool.query(`SELECT count(*)::int AS n FROM media_files`)).rows[0].n).toBe(0);
  });

  it('en modo sandbox no intenta descargar adjuntos reales', async () => {
    const spy = vi.spyOn(globalThis, 'fetch');
    const r = await whatsappImage(6, 'whatsapp', '444');
    await workQueue();
    expect(await mediaOf(r.messageId!)).toMatchObject({ status: 'unavailable' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('aplica la retención y elimina adjuntos al anonimizar', async () => {
    const admin = await loginAs('admin');
    const r1 = await whatsappImage(7);
    const r2 = await whatsappImage(8);
    await workQueue();
    await pool.query(`UPDATE media_files SET created_at = now() - interval '200 days' WHERE message_id = $1`, [r1.messageId]);
    expect(await purgeExpiredMedia()).toBe(1);
    expect(await mediaOf(r1.messageId!)).toMatchObject({ status: 'expired', mediaId: null });

    await admin.agent.post(`/api/privacy/leads/${r2.leadId}/anonymize`).set('X-CSRF-Token', admin.csrf).send({ reason: 'solicitud_titular', confirm: true });
    expect((await pool.query(`SELECT count(*)::int AS n FROM media_files`)).rows[0].n).toBe(0);
    expect((await pool.query(`SELECT count(*)::int AS n FROM media_blobs`)).rows[0].n).toBe(0);
  });

  it('registra los objetos S3 por borrar incluso en eliminaciones en cascada', async () => {
    const r = await whatsappImage(9);
    await pool.query(
      `INSERT INTO media_files (message_id, storage, object_key, content_type, size_bytes, sha256) VALUES ($1, 's3', 'media/2026/09/x.bin', 'image/png', 1, 'x')`,
      [r.messageId],
    );
    await pool.query(`DELETE FROM messages WHERE id = $1`, [r.messageId]);
    const pending = await pool.query(`SELECT object_key FROM media_deletions`);
    expect(pending.rows).toEqual([{ object_key: 'media/2026/09/x.bin' }]);
    expect(await processMediaDeletions()).toBe(0); // sin S3 configurado no se pierde la tarea pendiente
    expect((await pool.query(`SELECT count(*)::int AS n FROM media_deletions`)).rows[0].n).toBe(1);
  });

  it('el simulador puede enviar una foto de ejemplo por WhatsApp', async () => {
    const admin = await loginAs('admin');
    const res = await admin.agent.post('/api/dev/simulate').set('X-CSRF-Token', admin.csrf).send({ kind: 'message', channel: 'whatsapp', name: 'Con foto', phone: '+56912340000', text: 'mira', withImage: true });
    expect(res.status).toBe(200);
    await workQueue();
    const m = await pool.query(`SELECT body, payload->'media'->>'status' AS status FROM messages WHERE direction = 'in'`);
    expect(m.rows[0]).toEqual({ body: '[Imagen] mira', status: 'stored' });
  });
});
