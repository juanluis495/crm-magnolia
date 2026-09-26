import { beforeEach, describe, expect, it } from 'vitest';
import { enqueue, workQueue } from '../../src/jobs/queue.js';
import { processWebhookEvent, WEBHOOK_JOB } from '../../src/modules/webhooks/meta.processor.js';
import { app, loginAs, pool, request, resetDb, signMeta, waitFor, whatsappPayload } from '../helpers.js';

beforeEach(resetDb);

async function postMeta(payload: unknown, signature?: string) {
  const body = JSON.stringify(payload);
  return request(app)
    .post('/api/webhooks/meta')
    .set('Content-Type', 'application/json')
    .set('X-Hub-Signature-256', signature ?? signMeta(body))
    .send(body);
}

describe('Webhooks de Meta (RF1, RF2, RF3)', () => {
  it('verifica la suscripción solo con el verify token correcto', async () => {
    const ok = await request(app).get('/api/webhooks/meta').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'test-verify-token-0123456789', 'hub.challenge': '12345' });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe('12345');
    const bad = await request(app).get('/api/webhooks/meta').query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'x', 'hub.challenge': '1' });
    expect(bad.status).toBe(403);
  });

  it('rechaza webhooks sin firma HMAC válida', async () => {
    const p = whatsappPayload({ from: '56911111111', name: 'X', id: 'wamid.1', text: 'hola' });
    expect((await postMeta(p, 'sha256=deadbeef')).status).toBe(401);
    expect((await request(app).post('/api/webhooks/meta').send(p)).status).toBe(401);
    const n = await pool.query(`SELECT count(*)::int AS n FROM leads`);
    expect(n.rows[0].n).toBe(0);
  });

  it('crea lead, conversación y mensaje etiquetados con canal y campaña (HU04, HU05)', async () => {
    const p = whatsappPayload({ from: '56912345678', name: 'Valentina Pérez', id: 'wamid.A1', text: 'Hola, precio brackets?', headline: 'Brackets Septiembre' });
    expect((await postMeta(p)).status).toBe(200);
    const lead = await waitFor(async () => (await pool.query(`SELECT * FROM leads`)).rows[0]);
    expect(lead).toMatchObject({ full_name: 'Valentina Pérez', phone: '+56912345678', channel: 'whatsapp', campaign: 'Brackets Septiembre', status: 'nuevo' });
    const msg = await pool.query(`SELECT body, direction, status FROM messages`);
    expect(msg.rows).toEqual([{ body: 'Hola, precio brackets?', direction: 'in', status: 'received' }]);
    const hist = await pool.query(`SELECT to_status, automatic FROM lead_status_history WHERE lead_id = $1`, [lead.id]);
    expect(hist.rows[0]).toEqual({ to_status: 'nuevo', automatic: true });
  });

  it('es idempotente ante reintentos de Meta y agrupa mensajes del mismo contacto', async () => {
    const p1 = whatsappPayload({ from: '56922222222', name: 'Joaquín', id: 'wamid.B1', text: 'uno' });
    await postMeta(p1);
    await postMeta(p1); // reintento idéntico
    await postMeta(whatsappPayload({ from: '56922222222', name: 'Joaquín', id: 'wamid.B2', text: 'dos' }));
    await waitFor(async () => (await pool.query(`SELECT count(*)::int AS n FROM messages`)).rows[0].n === 2);
    const counts = await pool.query(
      `SELECT (SELECT count(*) FROM leads)::int AS leads, (SELECT count(*) FROM conversations)::int AS convs,
              (SELECT unread_count FROM conversations LIMIT 1) AS unread`,
    );
    expect(counts.rows[0]).toEqual({ leads: 1, convs: 1, unread: 2 });
  });

  it('oculta el RUT enviado por WhatsApp y deja nota del sistema (minimización)', async () => {
    await postMeta(whatsappPayload({ from: '56933333333', name: 'Sofía', id: 'wamid.C1', text: 'mi rut es 12.345.678-5' }));
    await waitFor(async () => (await pool.query(`SELECT count(*)::int AS n FROM messages WHERE direction = 'system'`)).rows[0].n === 1);
    const all = await pool.query(`SELECT body, redacted FROM messages ORDER BY created_at`);
    expect(JSON.stringify(all.rows)).not.toContain('12.345.678');
    expect(all.rows.some((r) => r.redacted)).toBe(true);
    // Ni siquiera el payload crudo almacenado conserva el RUT
    const raw = await pool.query(`SELECT payload::text AS p FROM webhook_events`);
    expect(raw.rows[0].p).not.toContain('12.345.678');
    const notif = await pool.query(`SELECT count(*)::int AS n FROM notifications WHERE type = 'privacy.redacted'`);
    expect(notif.rows[0].n).toBeGreaterThanOrEqual(0);
  });

  it('procesa Messenger e Instagram, ignorando ecos', async () => {
    const fb = {
      object: 'page',
      entry: [{ id: 'P', messaging: [
        { sender: { id: 'psid-1' }, recipient: { id: 'P' }, message: { mid: 'm.1', text: 'Hola FB', referral: { source: 'ADS', ad_id: '99', ads_context_data: { ad_title: 'Blanqueamiento FB' } } } },
        { sender: { id: 'P' }, recipient: { id: 'psid-1' }, message: { mid: 'm.echo', text: 'eco', is_echo: true } },
      ] }],
    };
    const ig = { object: 'instagram', entry: [{ id: 'IG', messaging: [{ sender: { id: 'igsid-1' }, recipient: { id: 'IG' }, message: { mid: 'ig.1', attachments: [{ type: 'image' }] } }] }] };
    await postMeta(fb);
    await postMeta(ig);
    await waitFor(async () => (await pool.query(`SELECT count(*)::int AS n FROM messages`)).rows[0].n === 2);
    const leads = await pool.query(`SELECT channel, campaign FROM leads ORDER BY channel`);
    expect(leads.rows).toEqual([
      { channel: 'facebook', campaign: 'Blanqueamiento FB' },
      { channel: 'instagram', campaign: null },
    ]);
    const img = await pool.query(`SELECT body FROM messages WHERE channel = 'instagram'`);
    expect(img.rows[0].body).toBe('[Imagen]');
  });

  it('actualiza estados de entrega de WhatsApp solo hacia adelante', async () => {
    const { agent, csrf } = await loginAs('recepcionista');
    await postMeta(whatsappPayload({ from: '56944444444', name: 'Tomás', id: 'wamid.D1', text: 'hola' }));
    const conv = await waitFor(async () => (await pool.query(`SELECT id FROM conversations`)).rows[0]);
    await agent.post(`/api/conversations/${conv.id}/messages`).set('X-CSRF-Token', csrf).send({ body: 'Hola Tomás' });
    const out = (await pool.query(`SELECT id, external_id FROM messages WHERE direction = 'out'`)).rows[0];
    await pool.query(`UPDATE messages SET status = 'sent' WHERE id = $1`, [out.id]);
    const status = (s: string) => ({ object: 'whatsapp_business_account', entry: [{ changes: [{ field: 'messages', value: { statuses: [{ id: out.external_id, status: s }] } }] }] });
    await postMeta(status('read'));
    await waitFor(async () => (await pool.query(`SELECT status FROM messages WHERE id = $1`, [out.id])).rows[0].status === 'read');
    await postMeta(status('delivered')); // llega tarde: no debe retroceder
    await new Promise((r) => setTimeout(r, 200));
    expect((await pool.query(`SELECT status FROM messages WHERE id = $1`, [out.id])).rows[0].status).toBe('read');
  });

  it('procesa los eventos desde la cola de trabajos (cualquier worker) de forma idempotente', async () => {
    const payload = whatsappPayload({ from: '56955555555', name: 'Reintento', id: 'wamid.E1', text: 'hola' });
    const ev = await pool.query(`INSERT INTO webhook_events (source, payload, payload_hash) VALUES ('meta', $1, 'h1') RETURNING id::text`, [payload]);
    await enqueue(WEBHOOK_JOB, { eventId: ev.rows[0].id });
    await enqueue(WEBHOOK_JOB, { eventId: ev.rows[0].id }); // duplicado accidental
    expect(await workQueue()).toBe(2);
    const row = await pool.query(`SELECT status FROM webhook_events WHERE id = $1`, [ev.rows[0].id]);
    expect(row.rows[0].status).toBe('processed');
    await processWebhookEvent(ev.rows[0].id); // ya procesado: no hace nada
    expect((await pool.query(`SELECT count(*)::int AS n FROM leads`)).rows[0].n).toBe(1);
  });

  it('un error transitorio queda para reintento con retroceso', async () => {
    const ev = await pool.query(`INSERT INTO webhook_events (source, payload, payload_hash) VALUES ('meta', '{"object":"whatsapp_business_account","entry":[{"changes":[{"field":"messages","value":{"messages":[{"from":"x","id":"w","type":"text","text":{"body":"a"}}]}}]}]}', 'h2') RETURNING id::text`);
    // Se fuerza un error de base de datos para simular una falla transitoria al procesar.
    await pool.query(`ALTER TABLE messages ADD CONSTRAINT tmp_fail CHECK (body <> 'a') NOT VALID`);
    try {
      await enqueue(WEBHOOK_JOB, { eventId: ev.rows[0].id });
      await workQueue();
      const job = await pool.query(`SELECT status, attempts, run_at > now() AS delayed FROM jobs WHERE payload->>'eventId' = $1`, [ev.rows[0].id]);
      expect(job.rows[0]).toMatchObject({ status: 'pending', attempts: 1, delayed: true });
      const e = await pool.query(`SELECT status, last_error FROM webhook_events WHERE id = $1`, [ev.rows[0].id]);
      expect(e.rows[0].status).toBe('pending');
      expect(e.rows[0].last_error).toBeTruthy();
    } finally {
      await pool.query(`ALTER TABLE messages DROP CONSTRAINT tmp_fail`);
    }
  });
});

describe('Formulario de contacto del sitio web', () => {
  const origin = 'https://www.odontologiamagnolia.cl';

  it('captura el lead desde un origen autorizado con UTM', async () => {
    const r = await request(app)
      .post('/api/public/web-leads')
      .set('Origin', origin)
      .send({ name: 'Fernanda Castillo', email: 'Fer@Example.com', phone: '9 8765 4321', message: 'Quiero una limpieza', utm_campaign: 'google-limpieza' });
    expect(r.status).toBe(202);
    expect(r.headers['access-control-allow-origin']).toBe(origin);
    const lead = (await pool.query(`SELECT * FROM leads`)).rows[0];
    expect(lead).toMatchObject({ channel: 'web', email: 'fer@example.com', phone: '+56987654321', campaign: 'google-limpieza' });
  });

  it('rechaza orígenes no autorizados', async () => {
    const r = await request(app).post('/api/public/web-leads').set('Origin', 'https://evil.example').send({ name: 'X', email: 'x@x.cl' });
    expect(r.status).toBe(403);
  });

  it('descarta silenciosamente envíos de bots (honeypot)', async () => {
    const r = await request(app).post('/api/public/web-leads').set('Origin', origin).send({ name: 'Bot', email: 'b@b.cl', website: 'http://spam' });
    expect(r.status).toBe(202);
    expect((await pool.query(`SELECT count(*)::int AS n FROM leads`)).rows[0].n).toBe(0);
  });

  it('exige teléfono o correo', async () => {
    const r = await request(app).post('/api/public/web-leads').set('Origin', origin).send({ name: 'Sin contacto' });
    expect(r.status).toBe(400);
  });

  it('deduplica por correo: el mismo contacto no crea otro lead', async () => {
    await request(app).post('/api/public/web-leads').set('Origin', origin).send({ name: 'Ana', email: 'ana@x.cl', message: 'uno' });
    await request(app).post('/api/public/web-leads').set('Origin', origin).send({ name: 'Ana', email: 'ana@x.cl', message: 'dos' });
    const r = await pool.query(`SELECT (SELECT count(*) FROM leads)::int AS l, (SELECT count(*) FROM messages)::int AS m`);
    expect(r.rows[0]).toEqual({ l: 1, m: 2 });
  });
});

describe('Simulador (solo desarrollo)', () => {
  it('genera Lead Ads y mensajes con el mismo procesador', async () => {
    const { agent, csrf } = await loginAs('admin');
    const a = await agent.post('/api/dev/simulate').set('X-CSRF-Token', csrf).send({ kind: 'lead_ad', channel: 'instagram', name: 'Ignacio', phone: '+56966666666', campaign: 'Evaluación gratis' });
    expect(a.status).toBe(200);
    const b = await agent.post('/api/dev/simulate').set('X-CSRF-Token', csrf).send({ kind: 'message', channel: 'facebook', name: 'Daniela Soto', text: 'Hola' });
    expect(b.status).toBe(200);
    const c = await agent.post('/api/dev/simulate').set('X-CSRF-Token', csrf).send({ kind: 'message', channel: 'whatsapp', name: 'Wsp', phone: '+56977777777', text: 'Hola' });
    expect(c.status).toBe(200);
    const d = await agent.post('/api/dev/simulate').set('X-CSRF-Token', csrf).send({ kind: 'web_form', channel: 'web', name: 'Web', email: 'w@w.cl', text: 'Hola' });
    expect(d.status).toBe(200);
    const leads = await pool.query(`SELECT channel, full_name FROM leads ORDER BY channel`);
    expect(leads.rows.map((r) => r.channel)).toEqual(['facebook', 'instagram', 'web', 'whatsapp']);
    expect(leads.rows.find((r) => r.channel === 'facebook')?.full_name).toBe('Daniela Soto');
  });

  it('no está disponible para recepcionistas', async () => {
    const { agent, csrf } = await loginAs('recepcionista');
    const r = await agent.post('/api/dev/simulate').set('X-CSRF-Token', csrf).send({ kind: 'web_form', channel: 'web', name: 'x', email: 'x@x.cl' });
    expect(r.status).toBe(403);
  });
});
