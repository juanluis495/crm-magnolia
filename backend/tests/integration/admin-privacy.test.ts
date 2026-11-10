import { beforeEach, describe, expect, it } from 'vitest';
import { housekeeping } from '../../src/jobs/scheduler.js';
import { audit } from '../../src/modules/audit/audit.service.js';
import { captureFormLead, ingestInbound } from '../../src/modules/leads/capture.service.js';
import { changeLeadStatusTx, setLeadRut } from '../../src/modules/leads/leads.service.js';
import { applyRetentionPolicy } from '../../src/modules/privacy/privacy.service.js';
import { codeFor, createUser, loginAs, pool, request, app, resetDb } from '../helpers.js';

beforeEach(resetDb);

describe('Gestión de usuarios y roles (RF9, HU11)', () => {
  it('un recepcionista recibe 403 en "Usuarios y roles" y el intento queda auditado', async () => {
    const { agent, user } = await loginAs('recepcionista');
    const r = await agent.get('/api/users');
    expect(r.status).toBe(403);
    const a = await pool.query(`SELECT metadata FROM audit_log WHERE action = 'access.denied' AND user_id = $1`, [user.id]);
    expect(a.rows[0].metadata.required).toEqual(['users:manage']);
  });

  it('el administrador crea, cambia rol, desactiva y reinicia 2FA', async () => {
    const { agent, csrf } = await loginAs('admin');
    const c = await agent.post('/api/users').set('X-CSRF-Token', csrf).send({ email: 'Nueva@Magnolia.cl', fullName: 'Nueva Recepción', role: 'recepcionista' });
    expect(c.status).toBe(201);
    expect(c.body.user).toMatchObject({ email: 'nueva@magnolia.cl', mustChangePassword: true, totpEnabled: false });
    expect(c.body.temporaryPassword).toHaveLength(16);

    const dup = await agent.post('/api/users').set('X-CSRF-Token', csrf).send({ email: 'nueva@magnolia.cl', fullName: 'Otra Persona', role: 'admin' });
    expect(dup.status).toBe(409);

    // El nuevo usuario inicia sesión con la contraseña temporal
    const login = await request(app).post('/api/auth/login').send({ email: 'nueva@magnolia.cl', password: c.body.temporaryPassword });
    expect(login.body.stage).toBe('mfa_setup_required');

    const id = c.body.user.id;
    const upd = await agent.patch(`/api/users/${id}`).set('X-CSRF-Token', csrf).send({ role: 'odontologo' });
    expect(upd.body.user.role).toBe('odontologo');
    const sessions = await pool.query(`SELECT count(*)::int AS n FROM sessions WHERE user_id = $1 AND revoked_at IS NULL`, [id]);
    expect(sessions.rows[0].n).toBe(0); // cambiar el rol revoca sesiones

    expect((await agent.post(`/api/users/${id}/reset-2fa`).set('X-CSRF-Token', csrf)).status).toBe(200);
    const rp = await agent.post(`/api/users/${id}/reset-password`).set('X-CSRF-Token', csrf);
    expect(rp.body.temporaryPassword).toBeTruthy();
    expect((await agent.post(`/api/users/${id}/unlock`).set('X-CSRF-Token', csrf)).status).toBe(200);
    const off = await agent.patch(`/api/users/${id}`).set('X-CSRF-Token', csrf).send({ isActive: false });
    expect(off.body.user.isActive).toBe(false);

    const list = await agent.get('/api/users');
    expect(list.body.items.length).toBe(2);
    expect(JSON.stringify(list.body)).not.toContain('password_hash');
    expect(JSON.stringify(list.body)).not.toContain('totp_secret');
  });

  it('no permite dejar el sistema sin administradores', async () => {
    const { agent, csrf, user } = await loginAs('admin');
    const r = await agent.patch(`/api/users/${user.id}`).set('X-CSRF-Token', csrf).send({ role: 'recepcionista' });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('LAST_ADMIN');
  });

  it('lista de personal para asignar leads', async () => {
    const { agent } = await loginAs('recepcionista');
    await createUser('odontologo');
    const r = await agent.get('/api/staff');
    expect(r.body.items.every((u: { role: string }) => u.role !== 'odontologo')).toBe(true);
  });
});

describe('Odontólogo: solo lectura de leads derivados (HU08)', () => {
  it('ve solo leads con cita agendada, con contacto enmascarado', async () => {
    const { agent, csrf } = await loginAs('odontologo');
    const a = await ingestInbound({ channel: 'whatsapp', externalUserId: '56987654321', phone: '+56987654321', displayName: 'Derivado', externalMessageId: 'w.1', text: 'Motivo: ortodoncia' });
    const b = await ingestInbound({ channel: 'whatsapp', externalUserId: '56911112222', phone: '+56911112222', displayName: 'No derivado', externalMessageId: 'w.2', text: 'hola' });
    await changeLeadStatusTx(a.leadId, { status: 'cita_agendada' }, { userId: null });

    const list = await agent.get('/api/leads');
    expect(list.body.total).toBe(1);
    expect(list.body.items[0]).toMatchObject({ fullName: 'Derivado', phone: '+569••••4321' });

    expect((await agent.get(`/api/leads/${b.leadId}`)).status).toBe(404);
    const tl = await agent.get(`/api/leads/${a.leadId}/timeline`);
    expect(tl.body.items.some((i: { kind: string }) => i.kind === 'message')).toBe(true);

    // Solo lectura: no puede modificar, ni ver la bandeja, ni el tablero
    expect((await agent.post(`/api/leads/${a.leadId}/status`).set('X-CSRF-Token', csrf).send({ status: 'nuevo' })).status).toBe(403);
    expect((await agent.get('/api/conversations')).status).toBe(403);
    expect((await agent.get('/api/leads/board')).status).toBe(403);
  });
});

describe('Auditoría (RNF3, HU13)', () => {
  it('la cadena de hashes es íntegra y la tabla es de solo inserción', async () => {
    const { agent } = await loginAs('admin');
    const v = await agent.get('/api/audit/verify');
    expect(v.body.ok).toBe(true);
    expect(v.body.checked).toBeGreaterThan(0);

    await expect(pool.query(`UPDATE audit_log SET action = 'x' WHERE seq = 1`)).rejects.toThrow(/solo inserción/);
    await expect(pool.query(`DELETE FROM audit_log WHERE seq = 1`)).rejects.toThrow(/solo inserción/);
    await expect(pool.query(`TRUNCATE audit_log`)).rejects.toThrow(/solo inserción/);

    const list = await agent.get('/api/audit').query({ action: 'auth.' });
    expect(list.body.items.length).toBeGreaterThan(0);
    expect(list.body.items[0]).toHaveProperty('ip');
  });

  it('la paginación por cursor recorre todo el registro en orden numérico, sin repetir ni saltar', async () => {
    const { agent } = await loginAs('admin');
    for (let i = 0; i < 12; i++) await audit({ action: 'test.pagination', metadata: { i } });
    const expected = (await pool.query<{ id: string }>(`SELECT a.id::text AS id FROM audit_log a ORDER BY a.id DESC`)).rows.map((r) => Number(r.id));
    // Los ids cruzan varios órdenes de magnitud (9 → 10 → 100): un orden textual los mezclaría.
    expect(expected.some((id) => id < 10) && expected.some((id) => id >= 10)).toBe(true);
    const seen: number[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 500; page++) {
      const r = await agent.get('/api/audit').query({ limit: 7, ...(cursor ? { cursor } : {}) });
      expect(r.status).toBe(200);
      seen.push(...r.body.items.map((i: { id: number }) => i.id));
      cursor = r.body.nextCursor ?? undefined;
      if (!cursor) break;
    }
    // La primera página registra "audit.view", que puede quedar por encima del snapshot.
    const walked = seen.filter((id) => id <= expected[0]!);
    expect(walked).toEqual(expected);
  });

  it('detecta manipulación si alguien desactiva los triggers (superusuario)', async () => {
    const { agent } = await loginAs('admin');
    await agent.get('/api/audit/verify'); // sella lo pendiente
    const target = (await pool.query(`SELECT seq, user_email FROM audit_log WHERE seq = (SELECT max(seq) FROM audit_log)`)).rows[0];
    const tamper = async (email: string | null) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('ALTER TABLE audit_log DISABLE TRIGGER audit_log_immutable');
        await client.query(`UPDATE audit_log SET user_email = $2 WHERE seq = $1`, [target.seq, email]);
        await client.query('ALTER TABLE audit_log ENABLE TRIGGER audit_log_immutable');
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    };
    await tamper('otro@x.cl');
    try {
      const v = await agent.get('/api/audit/verify');
      expect(v.body.ok).toBe(false);
      expect(v.body.brokenAtSeq).toBe(Number(target.seq));
    } finally {
      await tamper(target.user_email); // se restaura para no afectar a otras pruebas
    }
    expect((await agent.get('/api/audit/verify')).body.ok).toBe(true);
  });
});

describe('Derechos del titular y retención (Ley 19.628 / 21.719)', () => {
  it('exporta los datos (acceso/portabilidad) y anonimiza (supresión)', async () => {
    const { agent, csrf } = await loginAs('admin');
    const r = await ingestInbound({ channel: 'whatsapp', externalUserId: '56955554444', phone: '+56955554444', displayName: 'Titular', externalMessageId: 'w.p1', text: 'hola' });
    await setLeadRut(r.leadId, '12.345.678-5', pool);

    const exp = await agent.get(`/api/privacy/leads/${r.leadId}/export`);
    expect(exp.status).toBe(200);
    expect(exp.headers['content-disposition']).toContain('attachment');
    expect(exp.body.subject).toMatchObject({ fullName: 'Titular', rut: '12.345.678-5' });
    expect(exp.body.messages).toHaveLength(1);

    const noConfirm = await agent.post(`/api/privacy/leads/${r.leadId}/anonymize`).set('X-CSRF-Token', csrf).send({ reason: 'solicitud_titular' });
    expect(noConfirm.status).toBe(400);
    const an = await agent.post(`/api/privacy/leads/${r.leadId}/anonymize`).set('X-CSRF-Token', csrf).send({ reason: 'solicitud_titular', confirm: true });
    expect(an.status).toBe(200);

    const lead = (await pool.query(`SELECT full_name, phone, rut_enc, channel, anonymized_at FROM leads WHERE id = $1`, [r.leadId])).rows[0];
    expect(lead).toMatchObject({ full_name: null, phone: null, rut_enc: null, channel: 'whatsapp' });
    expect(lead.anonymized_at).not.toBeNull();
    expect((await pool.query(`SELECT count(*)::int AS n FROM messages`)).rows[0].n).toBe(0);
    expect((await agent.get(`/api/leads/${r.leadId}`)).status).toBe(404);
    expect((await agent.post(`/api/privacy/leads/${r.leadId}/anonymize`).set('X-CSRF-Token', csrf).send({ reason: 'otro', confirm: true })).status).toBe(409);
  });

  it('anonimiza leads perdidos tras 12 meses (retención)', async () => {
    const old = await captureFormLead({ channel: 'web', kind: 'web', fullName: 'Antiguo', email: 'old@x.cl' });
    const recent = await captureFormLead({ channel: 'web', kind: 'web', fullName: 'Reciente', email: 'new@x.cl' });
    await changeLeadStatusTx(old.leadId, { status: 'perdido', lostReason: 'no_responde' }, { userId: null });
    await changeLeadStatusTx(recent.leadId, { status: 'perdido', lostReason: 'precio' }, { userId: null });
    await pool.query(`UPDATE leads SET status_changed_at = now() - interval '13 months' WHERE id = $1`, [old.leadId]);
    expect(await applyRetentionPolicy()).toBe(1);
    const rows = await pool.query(`SELECT full_name, anonymized_at IS NOT NULL AS anon FROM leads ORDER BY created_at`);
    expect(rows.rows).toEqual([{ full_name: null, anon: true }, { full_name: 'Reciente', anon: false }]);
  });

  it('publica nuevas versiones de la política de privacidad', async () => {
    const { agent, csrf } = await loginAs('admin');
    const body = 'Nueva política de privacidad con cambios relevantes para los pacientes. '.repeat(2);
    expect((await agent.post('/api/privacy/policies').set('X-CSRF-Token', csrf).send({ version: '1.1', title: 'Política v1.1', body })).status).toBe(201);
    expect((await agent.post('/api/privacy/policies').set('X-CSRF-Token', csrf).send({ version: '1.1', title: 'Otra', body })).status).toBe(409);
    const cur = await request(app).get('/api/public/privacy-policy');
    expect(cur.body.version).toBe('1.1');
    expect((await agent.get('/api/privacy/policies')).body.items).toHaveLength(2);
  });

  it('mantención elimina sesiones vencidas', async () => {
    const u = await createUser('admin');
    await pool.query(`INSERT INTO sessions (user_id, token_hash, csrf_token, expires_at) VALUES ($1, 'x', 'y', now() - interval '3 days')`, [u.id]);
    await housekeeping();
    expect((await pool.query(`SELECT count(*)::int AS n FROM sessions`)).rows[0].n).toBe(0);
    expect(codeFor(u.secret)).toHaveLength(6);
  });
});

describe('Dashboard de métricas (RF8, HU14)', () => {
  it('calcula leads por canal, conversión, tiempo de respuesta y motivos de pérdida', async () => {
    const { agent } = await loginAs('admin');
    const a = await ingestInbound({ channel: 'whatsapp', externalUserId: '56900000001', phone: '+56900000001', displayName: 'A', externalMessageId: 'd1', text: 'x', campaign: 'Promo' });
    const b = await ingestInbound({ channel: 'whatsapp', externalUserId: '56900000002', phone: '+56900000002', displayName: 'B', externalMessageId: 'd2', text: 'x' });
    const c = await captureFormLead({ channel: 'instagram', kind: 'lead_ad', submissionId: 'd3', fullName: 'C', phone: '+56900000003', campaign: 'Promo' });
    await changeLeadStatusTx(a.leadId, { status: 'cita_agendada' }, { userId: null });
    await changeLeadStatusTx(b.leadId, { status: 'perdido', lostReason: 'precio' }, { userId: null });
    await pool.query(`UPDATE leads SET first_response_at = first_inbound_at + interval '10 minutes' WHERE id IN ($1, $2)`, [a.leadId, b.leadId]);
    expect(c.leadId).toBeTruthy();

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());
    const r = await agent.get('/api/dashboard').query({ from: today, to: today });
    expect(r.status).toBe(200);
    expect(r.body.totals).toMatchObject({ leads: 3, citas: 1, perdidos: 1, conversion: 33.3, avg_response_min: 10 });
    const wa = r.body.byChannel.find((x: { channel: string }) => x.channel === 'whatsapp');
    expect(wa).toMatchObject({ leads: 2, citas: 1, conversion: 50 });
    expect(r.body.lostReasons).toEqual([{ reason: 'precio', n: 1 }]);
    expect(r.body.byCampaign.filter((x: { campaign: string }) => x.campaign === 'Promo')).toHaveLength(2); // WhatsApp e Instagram

    expect((await agent.get('/api/dashboard').query({ from: today, to: '2000-01-01' })).status).toBe(400);
    const rec = await loginAs('recepcionista');
    expect((await rec.agent.get('/api/dashboard').query({ from: today, to: today })).status).toBe(403);
  });

  it('calcula CPA y ROAS con la inversión registrada, prorrateada por días', async () => {
    const { agent, csrf } = await loginAs('admin');
    const a = await captureFormLead({ channel: 'facebook', kind: 'lead_ad', submissionId: 'm1', fullName: 'A', phone: '+56900000011', campaign: 'Promo FB' });
    await captureFormLead({ channel: 'instagram', kind: 'lead_ad', submissionId: 'm2', fullName: 'B', phone: '+56900000012', campaign: ' promo fb' });
    const c = await captureFormLead({ channel: 'web', kind: 'web', fullName: 'C', phone: '+56900000013', campaign: 'Sin inversión' });
    await changeLeadStatusTx(a.leadId, { status: 'cita_agendada' }, { userId: null });
    await changeLeadStatusTx(c.leadId, { status: 'cita_agendada' }, { userId: null }); // campaña sin inversión: no cuenta

    const rec = await loginAs('recepcionista');
    const patch = await rec.agent.patch(`/api/leads/${a.leadId}`).set('X-CSRF-Token', rec.csrf).send({ treatmentAmount: 450000 });
    expect(patch.status).toBe(200);
    expect(patch.body.lead.treatmentAmount).toBe(450000);
    expect((await rec.agent.get('/api/ad-spend')).status).toBe(403);
    expect((await rec.agent.post('/api/ad-spend').set('X-CSRF-Token', rec.csrf).send({ month: '2026-01', campaign: 'X', amount: 1 })).status).toBe(403);

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Santiago' }).format(new Date());
    const month = today.slice(0, 7);
    const daysInMonth = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).getUTCDate();
    const created = await agent.post('/api/ad-spend').set('X-CSRF-Token', csrf).send({ month, campaign: 'Promo FB', amount: 300000 });
    expect(created.status).toBe(201);
    expect(created.body.item).toMatchObject({ month, campaign: 'Promo FB', amount: 300000 });
    const dup = await agent.post('/api/ad-spend').set('X-CSRF-Token', csrf).send({ month, campaign: 'promo fb ', amount: 1 });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('AD_SPEND_EXISTS');
    expect((await agent.get('/api/ad-spend/campaigns')).body.items).toEqual(expect.arrayContaining(['Promo FB', 'Sin inversión']));

    // Mes completo: la inversión entra entera.
    const full = await agent.get('/api/dashboard').query({ from: `${month}-01`, to: `${month}-${String(daysInMonth).padStart(2, '0')}` });
    expect(full.body.marketing).toMatchObject({ spend: 300000, leads: 2, citas: 1, revenue: 450000, cpa: 300000, roas: 1.5 });
    expect(full.body.marketing.campaigns).toEqual([
      { campaign: 'Promo FB', spend: 300000, leads: 2, citas: 1, revenue: 450000, cpa: 300000, roas: 1.5 },
    ]);

    // Un solo día: se prorratea la inversión mensual.
    const day = await agent.get('/api/dashboard').query({ from: today, to: today });
    expect(day.body.marketing.spend).toBe(Math.round(300000 / daysInMonth));

    // Sin inversión en el período: CPA y ROAS quedan vacíos (no cero).
    await agent.delete(`/api/ad-spend/${created.body.item.id}`).set('X-CSRF-Token', csrf);
    const none = await agent.get('/api/dashboard').query({ from: today, to: today });
    expect(none.body.marketing).toMatchObject({ spend: 0, cpa: null, roas: null, campaigns: [] });
  });
});
