import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { workQueue } from '../../src/jobs/queue.js';
import { DentalinkError, setDentalinkClient, type DentalinkClient } from '../../src/modules/dentalink/dentalink.client.js';
import { ingestInbound } from '../../src/modules/leads/capture.service.js';
import { app, loginAs, pool, request, resetDb, type LoggedIn } from '../helpers.js';

beforeEach(resetDb);
afterEach(() => setDentalinkClient(null));

async function leadWithChat() {
  return ingestInbound({
    channel: 'instagram',
    externalUserId: 'igsid-consent',
    displayName: 'Antonia Reyes',
    externalMessageId: 'ig.consent.1',
    text: 'Hola, quiero agendar',
  });
}

async function sendConsentLink(s: LoggedIn, leadId: string) {
  const r = await s.agent.post(`/api/leads/${leadId}/consent-link`).set('X-CSRF-Token', s.csrf).send({ send: true });
  expect(r.status).toBe(200);
  return r.body as { url: string; sent: boolean };
}

const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
const appointment = (extra: Record<string, unknown> = {}) => ({
  nombre: 'Antonia',
  apellidos: 'Reyes',
  fecha: tomorrow(),
  horaInicio: '10:30',
  duracion: 30,
  idDentista: 1,
  idSucursal: 1,
  idSillon: 1,
  ...extra,
});

describe('Consentimiento y RUT en formulario propio (RF6, HU10)', () => {
  it('envía enlace seguro por el chat, registra consentimiento y cifra el RUT', async () => {
    const rec = await loginAs('recepcionista');
    const { leadId, conversationId } = await leadWithChat();
    const link = await sendConsentLink(rec, leadId);
    expect(link.sent).toBe(true);
    const token = link.url.split('/').pop()!;

    // El mensaje enviado incluye el enlace y la advertencia; no pide el RUT por chat
    const out = await pool.query(`SELECT body FROM messages WHERE conversation_id = $1 AND direction = 'out'`, [conversationId]);
    expect(out.rows[0].body).toContain(link.url);

    // El token nunca se guarda en claro
    const stored = await pool.query(`SELECT token_hash FROM consent_requests`);
    expect(stored.rows[0].token_hash).not.toBe(token);

    const form = await request(app).get(`/api/public/consent/${token}`);
    expect(form.status).toBe(200);
    expect(form.body).toMatchObject({ firstName: 'Antonia', policy: { version: '1.0' } });
    expect(form.headers['cache-control']).toContain('no-store');

    const invalidRut = await request(app).post(`/api/public/consent/${token}`).send({ rut: '12.345.678-9', accept: true, policyVersion: '1.0' });
    expect(invalidRut.status).toBe(400);
    const notAccepted = await request(app).post(`/api/public/consent/${token}`).send({ rut: '12.345.678-5', accept: false, policyVersion: '1.0' });
    expect(notAccepted.status).toBe(400);

    const ok = await request(app).post(`/api/public/consent/${token}`).send({ rut: '12.345.678-5', accept: true, policyVersion: '1.0' });
    expect(ok.status).toBe(200);

    const lead = (await pool.query(`SELECT rut_enc, rut_hint, consent_version FROM leads WHERE id = $1`, [leadId])).rows[0];
    expect(lead.rut_enc).toMatch(/^k1\./);
    expect(lead.rut_enc).not.toContain('12345678');
    expect(lead.rut_hint).toBe('••.•••.678-5');
    expect(lead.consent_version).toBe('1.0');
    const consent = (await pool.query(`SELECT medium, policy_version, ip FROM consents WHERE lead_id = $1`, [leadId])).rows[0];
    expect(consent).toMatchObject({ medium: 'formulario_web_propio', policy_version: '1.0' });

    // Enlace de un solo uso
    expect((await request(app).get(`/api/public/consent/${token}`)).status).toBe(404);
    expect((await request(app).post(`/api/public/consent/${token}`).send({ rut: '12.345.678-5', accept: true, policyVersion: '1.0' })).status).toBe(404);
  });

  it('un enlace nuevo invalida el anterior; enlaces inválidos dan 404 genérico', async () => {
    const rec = await loginAs('recepcionista');
    const { leadId } = await leadWithChat();
    const first = (await sendConsentLink(rec, leadId)).url.split('/').pop()!;
    await sendConsentLink(rec, leadId);
    expect((await request(app).get(`/api/public/consent/${first}`)).status).toBe(404);
    expect((await request(app).get('/api/public/consent/no-valido')).status).toBe(404);
  });

  it('registra consentimiento presencial', async () => {
    const rec = await loginAs('recepcionista');
    const { leadId } = await leadWithChat();
    const noConfirm = await rec.agent.post(`/api/leads/${leadId}/consent/in-person`).set('X-CSRF-Token', rec.csrf).send({ rut: '11.111.111-1', policyVersion: '1.0' });
    expect(noConfirm.status).toBe(400);
    const r = await rec.agent
      .post(`/api/leads/${leadId}/consent/in-person`)
      .set('X-CSRF-Token', rec.csrf)
      .send({ rut: '11.111.111-1', policyVersion: '1.0', confirmSigned: true });
    expect(r.status).toBe(200);
    expect(r.body.lead).toMatchObject({ hasRut: true, rutHint: '••.•••.111-1', consentVersion: '1.0' });
    expect(r.body.lead.rut).toBeUndefined();
  });

  it('solo el administrador revela el RUT completo y queda auditado (HU13)', async () => {
    const admin = await loginAs('admin');
    const rec = await loginAs('recepcionista');
    const { leadId } = await leadWithChat();
    await rec.agent.post(`/api/leads/${leadId}/consent/in-person`).set('X-CSRF-Token', rec.csrf).send({ rut: '16543210-k', policyVersion: '1.0', confirmSigned: true });

    const denied = await rec.agent.post(`/api/leads/${leadId}/reveal-rut`).set('X-CSRF-Token', rec.csrf);
    expect(denied.status).toBe(403);
    const r = await admin.agent.post(`/api/leads/${leadId}/reveal-rut`).set('X-CSRF-Token', admin.csrf);
    expect(r.body.rut).toBe('16.543.210-K');
    const a = await pool.query(`SELECT user_id, ip FROM audit_log WHERE action = 'lead.rut_revealed' AND entity_id = $1`, [leadId]);
    expect(a.rows[0].user_id).toBe(admin.user.id);
    expect(a.rows[0].ip).not.toBeNull();
  });
});

describe('Derivación a Dentalink (RF5, HU09)', () => {
  async function readyLead(rec: LoggedIn) {
    const { leadId } = await leadWithChat();
    await rec.agent.post(`/api/leads/${leadId}/consent/in-person`).set('X-CSRF-Token', rec.csrf).send({ rut: '12.345.678-5', policyVersion: '1.0', confirmSigned: true });
    return leadId;
  }

  it('exige consentimiento y RUT antes de derivar', async () => {
    const rec = await loginAs('recepcionista');
    const { leadId } = await leadWithChat();
    const r = await rec.agent.post(`/api/leads/${leadId}/dentalink`).set('X-CSRF-Token', rec.csrf).send(appointment());
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('CONSENT_REQUIRED');
  });

  it('crea paciente y cita, guarda los IDs y mueve el lead a "cita agendada"', async () => {
    const rec = await loginAs('recepcionista');
    const leadId = await readyLead(rec);
    const opts = await rec.agent.get('/api/dentalink/options');
    expect(opts.body.dentists.length).toBeGreaterThan(0);

    const past = await rec.agent.post(`/api/leads/${leadId}/dentalink`).set('X-CSRF-Token', rec.csrf).send(appointment({ fecha: '2020-01-01' }));
    expect(past.status).toBe(400);

    const r = await rec.agent.post(`/api/leads/${leadId}/dentalink`).set('X-CSRF-Token', rec.csrf).send(appointment());
    expect(r.status).toBe(200);
    expect(r.body.lead.status).toBe('cita_agendada');
    expect(r.body.lead.dentalink).toMatchObject({ status: 'sincronizado' });
    expect(r.body.lead.dentalink.patientId).toBeTruthy();
    expect(r.body.lead.dentalink.appointmentId).toBeTruthy();
    expect(r.body.lead.appointmentAt).toBeTruthy();

    const again = await rec.agent.post(`/api/leads/${leadId}/dentalink`).set('X-CSRF-Token', rec.csrf).send(appointment());
    expect(again.status).toBe(409);
  });

  it('si la API falla temporalmente, muestra el error y reintenta sin duplicar el paciente', async () => {
    let calls = 0;
    const created: string[] = [];
    const flaky: DentalinkClient = {
      findPatientByRut: async () => null,
      createPatient: async (p) => {
        created.push(p.rut);
        return { id: 501 };
      },
      createAppointment: async () => {
        calls++;
        if (calls === 1) throw new DentalinkError('Dentalink respondió 503', 503, true);
        return { id: 9001 };
      },
      listOptions: async () => ({ dentists: [], branches: [], chairs: [] }),
    };
    setDentalinkClient(flaky);
    const rec = await loginAs('recepcionista');
    const leadId = await readyLead(rec);
    const r = await rec.agent.post(`/api/leads/${leadId}/dentalink`).set('X-CSRF-Token', rec.csrf).send(appointment());
    expect(r.body.lead.dentalink.status).toBe('pendiente');
    expect(r.body.lead.dentalink.error).toMatch(/reintentar/);

    await pool.query(`UPDATE jobs SET run_at = now() WHERE status = 'pending'`);
    await workQueue();
    const lead = (await pool.query(`SELECT status, dentalink_status, dentalink_patient_id, dentalink_appointment_id FROM leads WHERE id = $1`, [leadId])).rows[0];
    expect(lead).toEqual({ status: 'cita_agendada', dentalink_status: 'sincronizado', dentalink_patient_id: '501', dentalink_appointment_id: '9001' });
    expect(created).toHaveLength(1); // el reintento reutilizó el paciente
  });

  it('un error de validación (4xx) no se reintenta y notifica al usuario', async () => {
    setDentalinkClient({
      findPatientByRut: async () => ({ id: 7 }),
      createPatient: async () => ({ id: 7 }),
      createAppointment: async () => {
        throw new DentalinkError('Dentalink respondió 422: horario no disponible', 422, false);
      },
      listOptions: async () => ({ dentists: [], branches: [], chairs: [] }),
    });
    const rec = await loginAs('recepcionista');
    const leadId = await readyLead(rec);
    const r = await rec.agent.post(`/api/leads/${leadId}/dentalink`).set('X-CSRF-Token', rec.csrf).send(appointment());
    expect(r.body.lead.dentalink).toMatchObject({ status: 'error', error: 'Dentalink respondió 422: horario no disponible' });
    const n = await rec.agent.get('/api/notifications');
    expect(n.body.items.some((i: { type: string }) => i.type === 'dentalink.failed')).toBe(true);
  });
});
