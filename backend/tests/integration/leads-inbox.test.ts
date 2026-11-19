import { beforeEach, describe, expect, it } from 'vitest';
import { captureFormLead, ingestInbound } from '../../src/modules/leads/capture.service.js';
import { processDueFollowups } from '../../src/modules/followups/followups.service.js';
import { loginAs, pool, resetDb } from '../helpers.js';

beforeEach(resetDb);

async function newWhatsappLead(n = 1) {
  return ingestInbound({
    channel: 'whatsapp',
    externalUserId: `5691000000${n}`,
    phone: `+5691000000${n}`,
    displayName: `Paciente ${n}`,
    externalMessageId: `wamid.t${n}`,
    text: 'Hola, quiero información',
  });
}

describe('Gestión de estados (RF4, HU06)', () => {
  it('registra el historial con usuario y exige motivo al marcar perdido', async () => {
    const { agent, csrf, user } = await loginAs('recepcionista');
    const { leadId } = await newWhatsappLead();

    const noReason = await agent.post(`/api/leads/${leadId}/status`).set('X-CSRF-Token', csrf).send({ status: 'perdido' });
    expect(noReason.status).toBe(400);
    expect(noReason.body.error.code).toBe('LOST_REASON_REQUIRED');

    const ok = await agent.post(`/api/leads/${leadId}/status`).set('X-CSRF-Token', csrf).send({ status: 'perdido', lostReason: 'precio', note: 'Muy caro' });
    expect(ok.status).toBe(200);
    expect(ok.body.lead).toMatchObject({ status: 'perdido', lostReason: 'precio' });

    const same = await agent.post(`/api/leads/${leadId}/status`).set('X-CSRF-Token', csrf).send({ status: 'perdido', lostReason: 'precio' });
    expect(same.body.changed).toBe(false);

    const back = await agent.post(`/api/leads/${leadId}/status`).set('X-CSRF-Token', csrf).send({ status: 'contactado' });
    expect(back.body.lead.lostReason).toBeNull();

    const hist = await pool.query(`SELECT from_status, to_status, changed_by FROM lead_status_history WHERE lead_id = $1 ORDER BY id`, [leadId]);
    expect(hist.rows.map((h) => h.to_status)).toEqual(['nuevo', 'perdido', 'contactado']);
    expect(hist.rows[1].changed_by).toBe(user.id);

    const timeline = await agent.get(`/api/leads/${leadId}/timeline`);
    expect(timeline.body.items.map((i: { kind: string }) => i.kind)).toEqual(expect.arrayContaining(['status', 'message']));
  });

  it('tablero Kanban agrupa por estado y filtra por canal', async () => {
    const { agent } = await loginAs('recepcionista');
    await newWhatsappLead(1);
    await captureFormLead({ channel: 'web', kind: 'web', fullName: 'Web', email: 'w@x.cl' });
    const all = await agent.get('/api/leads/board');
    expect(all.body.columns.nuevo).toHaveLength(2);
    expect(all.body.counts.nuevo).toBe(2);
    const wa = await agent.get('/api/leads/board').query({ channel: 'whatsapp' });
    expect(wa.body.columns.nuevo).toHaveLength(1);
  });

  it('busca por nombre, teléfono y RUT (índice ciego)', async () => {
    const { agent } = await loginAs('admin');
    const { leadId } = await newWhatsappLead(2);
    const { setLeadRut } = await import('../../src/modules/leads/leads.service.js');
    await setLeadRut(leadId, '12.345.678-5', pool);
    expect((await agent.get('/api/leads').query({ q: 'Paciente 2' })).body.total).toBe(1);
    expect((await agent.get('/api/leads').query({ q: '9 1000 0002' })).body.total).toBe(1);
    expect((await agent.get('/api/leads').query({ q: '12.345.678-5' })).body.total).toBe(1);
    expect((await agent.get('/api/leads').query({ q: '11.111.111-1' })).body.total).toBe(0);
  });

  it('edita datos, crea leads manuales y evita duplicados por teléfono', async () => {
    const { agent, csrf } = await loginAs('recepcionista');
    const c = await agent.post('/api/leads').set('X-CSRF-Token', csrf).send({ fullName: 'Manual', phone: '+56912121212', channel: 'whatsapp', inquiryReason: 'ortodoncia' });
    expect(c.status).toBe(201);
    const dup = await agent.post('/api/leads').set('X-CSRF-Token', csrf).send({ fullName: 'Otro', phone: '912121212', channel: 'web' });
    expect(dup.status).toBe(400);
    const p = await agent.patch(`/api/leads/${c.body.lead.id}`).set('X-CSRF-Token', csrf).send({ email: 'NUEVO@X.CL', inquiryReason: 'limpieza' });
    expect(p.body.lead).toMatchObject({ email: 'nuevo@x.cl', inquiryReason: 'limpieza' });
    const bad = await agent.patch(`/api/leads/${c.body.lead.id}`).set('X-CSRF-Token', csrf).send({ rut: '1-9' });
    expect(bad.status).toBe(400); // no se puede asignar RUT por esta vía
    const audit = await pool.query(`SELECT metadata FROM audit_log WHERE action = 'lead.updated' AND entity_id = $1`, [c.body.lead.id]);
    expect(audit.rows[0].metadata).toEqual({ fields: ['email', 'inquiryReason'] }); // sin valores personales
  });
});

describe('Bandeja omnicanal y respuestas (RF1, HU01, HU02)', () => {
  it('lista conversaciones, responde por el canal original y marca el lead como contactado', async () => {
    const { agent, csrf } = await loginAs('recepcionista');
    const { conversationId, leadId } = await newWhatsappLead(3);
    const list = await agent.get('/api/conversations');
    expect(list.body.items[0]).toMatchObject({ id: conversationId, channel: 'whatsapp', unreadCount: 1 });

    const msgs = await agent.get(`/api/conversations/${conversationId}/messages`);
    expect(msgs.body.items).toHaveLength(1);

    const send = await agent.post(`/api/conversations/${conversationId}/messages`).set('X-CSRF-Token', csrf).send({ body: 'Hola! ¿En qué te ayudamos?' });
    expect(send.status).toBe(201);
    expect(send.body.message).toMatchObject({ direction: 'out', status: 'simulated' });

    const lead = (await pool.query(`SELECT status, first_response_at FROM leads WHERE id = $1`, [leadId])).rows[0];
    expect(lead.status).toBe('contactado');
    expect(lead.first_response_at).not.toBeNull();

    await agent.post(`/api/conversations/${conversationId}/read`).set('X-CSRF-Token', csrf);
    expect((await agent.get('/api/conversations').query({ unread: 'true' })).body.items).toHaveLength(0);
  });

  it('pagina mensajes y conversaciones por cursor sin saltar filas del mismo milisegundo', async () => {
    const { agent } = await loginAs('recepcionista');
    const { conversationId } = await newWhatsappLead(6);
    // 9 mensajes dentro del mismo milisegundo (distintos microsegundos) + el mensaje original.
    await pool.query(
      `INSERT INTO messages (conversation_id, direction, channel, body, status, created_at)
       SELECT $1, 'in', 'whatsapp', 'm' || g, 'received', timestamptz '2026-01-01 12:00:00.123000+00' + g * interval '1 microsecond'
         FROM generate_series(1, 9) g`,
      [conversationId],
    );
    const all = (await agent.get(`/api/conversations/${conversationId}/messages`).query({ limit: 200 })).body.items.map((m: { id: string }) => m.id);
    expect(all).toHaveLength(10);
    let paged: string[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < 20; i++) {
      const r = await agent.get(`/api/conversations/${conversationId}/messages`).query({ limit: 2, ...(cursor ? { cursor } : {}) });
      paged = [...r.body.items.map((m: { id: string }) => m.id), ...paged];
      cursor = r.body.olderCursor ?? undefined;
      if (!cursor) break;
    }
    expect(paged).toEqual(all);

    // Conversaciones: varias con el mismo milisegundo en last_message_at.
    for (let n = 7; n <= 11; n++) await newWhatsappLead(n);
    await pool.query(`UPDATE conversations SET last_message_at = timestamptz '2026-01-02 12:00:00.456000+00' + (random() * 900)::int * interval '1 microsecond'`);
    const convAll = (await agent.get('/api/conversations').query({ limit: 100 })).body.items.map((c: { id: string }) => c.id);
    const convPaged: string[] = [];
    cursor = undefined;
    for (let i = 0; i < 20; i++) {
      const r = await agent.get('/api/conversations').query({ limit: 2, ...(cursor ? { cursor } : {}) });
      convPaged.push(...r.body.items.map((c: { id: string }) => c.id));
      cursor = r.body.nextCursor ?? undefined;
      if (!cursor) break;
    }
    expect(convPaged).toEqual(convAll);
    expect(new Set(convPaged).size).toBe(6);

    expect((await agent.get('/api/conversations').query({ cursor: 'no-es-un-cursor' })).status).toBe(400);
  });

  it('bloquea solicitar o enviar el RUT por canales de Meta', async () => {
    const { agent, csrf } = await loginAs('recepcionista');
    const { conversationId } = await newWhatsappLead(4);
    const ask = await agent.post(`/api/conversations/${conversationId}/messages`).set('X-CSRF-Token', csrf).send({ body: 'Hola, envíame tu RUT para agendar' });
    expect(ask.status).toBe(422);
    expect(ask.body.error.code).toBe('RUT_REQUEST_BLOCKED');
    const leak = await agent.post(`/api/conversations/${conversationId}/messages`).set('X-CSRF-Token', csrf).send({ body: 'Tu ficha es 12.345.678-5' });
    expect(leak.body.error.code).toBe('RUT_IN_MESSAGE');
  });

  it('no permite responder a leads de formulario ni a quienes se opusieron', async () => {
    const { agent, csrf } = await loginAs('recepcionista');
    const form = await captureFormLead({ channel: 'instagram', kind: 'lead_ad', submissionId: '777', fullName: 'Form', phone: '+56913131313' });
    const r = await agent.post(`/api/conversations/${form.conversationId}/messages`).set('X-CSRF-Token', csrf).send({ body: 'hola' });
    expect(r.body.error.code).toBe('FORM_LEAD_NO_REPLY');

    // Iniciar WhatsApp con plantilla para el lead de formulario
    const start = await agent.post(`/api/leads/${form.leadId}/whatsapp/start`).set('X-CSRF-Token', csrf);
    expect(start.status).toBe(200);
    expect(start.body.conversationId).toBeTruthy();

    const { conversationId, leadId } = await newWhatsappLead(5);
    await pool.query(`UPDATE leads SET do_not_contact = true WHERE id = $1`, [leadId]);
    const r2 = await agent.post(`/api/conversations/${conversationId}/messages`).set('X-CSRF-Token', csrf).send({ body: 'hola' });
    expect(r2.body.error.code).toBe('DO_NOT_CONTACT');
  });

  it('respuestas rápidas: el recepcionista las usa, solo el admin las gestiona (RF10)', async () => {
    const admin = await loginAs('admin');
    const rec = await loginAs('recepcionista');
    const c = await admin.agent.post('/api/quick-replies').set('X-CSRF-Token', admin.csrf).send({ shortcut: 'precio', title: 'Precio', body: 'La evaluación cuesta...' });
    expect(c.status).toBe(201);
    expect(c.body.item.shortcut).toBe('/precio');
    const list = await rec.agent.get('/api/quick-replies');
    expect(list.body.items).toHaveLength(1);
    const denied = await rec.agent.post('/api/quick-replies').set('X-CSRF-Token', rec.csrf).send({ shortcut: '/x', title: 'x', body: 'x' });
    expect(denied.status).toBe(403);
    const upd = await admin.agent.put(`/api/quick-replies/${c.body.item.id}`).set('X-CSRF-Token', admin.csrf).send({ shortcut: '/precio', title: 'Precio', body: 'Nuevo', isActive: false });
    expect(upd.body.item.isActive).toBe(false);
    expect((await rec.agent.get('/api/quick-replies')).body.items).toHaveLength(0);
    expect((await admin.agent.delete(`/api/quick-replies/${c.body.item.id}`).set('X-CSRF-Token', admin.csrf)).status).toBe(200);
  });
});

describe('Filtro por fecha en bandeja y leads (hora de Chile)', () => {
  const ids = (r: { body: { items: Array<{ id: string }> } }) => r.body.items.map((i) => i.id).sort();

  async function twoLeadsOnDifferentDays() {
    const a = await newWhatsappLead(4);
    const b = await newWhatsappLead(5);
    // "a" llegó el 10-11 a las 23:30 de Chile (02:30 UTC del 11-11): debe contar como día 10, no 11.
    await pool.query(`UPDATE leads SET created_at = timestamptz '2026-11-10 23:30:00-03' WHERE id = $1`, [a.leadId]);
    await pool.query(`UPDATE conversations SET last_message_at = timestamptz '2026-11-10 23:30:00-03' WHERE id = $1`, [a.conversationId]);
    await pool.query(`UPDATE leads SET created_at = timestamptz '2026-11-12 09:00:00-03' WHERE id = $1`, [b.leadId]);
    await pool.query(`UPDATE conversations SET last_message_at = timestamptz '2026-11-12 09:00:00-03' WHERE id = $1`, [b.conversationId]);
    return { a, b };
  }

  it('filtra leads por fecha de ingreso (lista y tablero), con ambos días incluidos', async () => {
    const { agent } = await loginAs('recepcionista');
    const { a, b } = await twoLeadsOnDifferentDays();

    expect(ids(await agent.get('/api/leads').query({ from: '2026-11-10', to: '2026-11-10' }))).toEqual([a.leadId]);
    expect(ids(await agent.get('/api/leads').query({ from: '2026-11-11' }))).toEqual([b.leadId]);
    expect(ids(await agent.get('/api/leads').query({ to: '2026-11-11' }))).toEqual([a.leadId]);
    expect((await agent.get('/api/leads').query({ from: '2026-11-10', to: '2026-11-12' })).body.total).toBe(2);
    expect((await agent.get('/api/leads').query({ from: '2026-11-13' })).body.total).toBe(0);

    const board = await agent.get('/api/leads/board').query({ from: '2026-11-12', to: '2026-11-12' });
    expect(board.body.columns.nuevo.map((l: { id: string }) => l.id)).toEqual([b.leadId]);
    expect(board.body.counts.nuevo).toBe(1);
  });

  it('filtra la bandeja por fecha del último mensaje', async () => {
    const { agent } = await loginAs('recepcionista');
    const { a, b } = await twoLeadsOnDifferentDays();

    expect(ids(await agent.get('/api/conversations').query({ from: '2026-11-10', to: '2026-11-10' }))).toEqual([a.conversationId]);
    expect(ids(await agent.get('/api/conversations').query({ from: '2026-11-11', to: '2026-11-12' }))).toEqual([b.conversationId]);
    expect(ids(await agent.get('/api/conversations').query({ from: '2026-11-10', channel: 'whatsapp' }))).toEqual([a.conversationId, b.conversationId].sort());
  });

  it('rechaza rangos invertidos y fechas inexistentes', async () => {
    const { agent } = await loginAs('recepcionista');
    for (const path of ['/api/leads', '/api/leads/board', '/api/conversations']) {
      const inverted = await agent.get(path).query({ from: '2026-11-12', to: '2026-11-10' });
      expect(inverted.status).toBe(400);
      expect((await agent.get(path).query({ from: '2026-02-30' })).status).toBe(400);
      expect((await agent.get(path).query({ to: '12-11-2026' })).status).toBe(400);
    }
  });
});

describe('Seguimientos y recordatorios (RF7, HU07)', () => {
  it('notifica al responsable cuando vence el seguimiento', async () => {
    const { agent, csrf, user } = await loginAs('recepcionista');
    const { leadId } = await newWhatsappLead(6);
    const past = await agent.post(`/api/leads/${leadId}/followups`).set('X-CSRF-Token', csrf).send({ dueAt: new Date(Date.now() - 3_600_000).toISOString(), note: 'x' });
    expect(past.status).toBe(400);
    const f = await agent.post(`/api/leads/${leadId}/followups`).set('X-CSRF-Token', csrf).send({ dueAt: new Date(Date.now() + 60_000).toISOString(), note: 'Llamar' });
    expect(f.status).toBe(201);
    await pool.query(`UPDATE followups SET due_at = now() - interval '1 minute'`);
    expect(await processDueFollowups()).toBe(1);
    expect(await processDueFollowups()).toBe(0); // solo una notificación por seguimiento

    const n = await agent.get('/api/notifications');
    expect(n.body.unread).toBeGreaterThanOrEqual(1);
    expect(n.body.items.some((i: { type: string }) => i.type === 'followup.due')).toBe(true);
    await agent.post('/api/notifications/read-all').set('X-CSRF-Token', csrf);
    expect((await agent.get('/api/notifications')).body.unread).toBe(0);

    const mine = await agent.get('/api/followups').query({ scope: 'mine' });
    expect(mine.body.items[0]).toMatchObject({ note: 'Llamar', overdue: true, assignedTo: user.id });
    const done = await agent.patch(`/api/followups/${f.body.item.id}`).set('X-CSRF-Token', csrf).send({ status: 'completado' });
    expect(done.body.item.status).toBe('completado');
  });
});
