import { env } from '../../config/env.js';
import { pool, queryOne, withTransaction, type Queryable } from '../../db/pool.js';
import { randomToken, sha256Hex } from '../../lib/crypto.js';
import { badRequest, notFound, unprocessable } from '../../lib/errors.js';
import { emitLeadUpdated } from '../../realtime/io.js';
import { audit } from '../audit/audit.service.js';
import type { Actor } from '../auth/types.js';
import { setLeadRut } from '../leads/leads.service.js';
import { notifyPermission, notifyUsers } from '../notifications/notifications.service.js';

/**
 * Consentimiento informado y captura segura del RUT (RF6, HU10, RNF1).
 * - El paciente recibe un enlace de UN SOLO USO con vencimiento; solo se guarda el hash del token.
 * - Se registra versión y hash del texto de la política, fecha, medio, IP y navegador.
 * - El RUT se cifra (AES-256-GCM) y se indexa con HMAC para búsquedas.
 */

export interface PolicyRow {
  version: string;
  title: string;
  body: string;
  body_hash: string;
  published_at: Date;
}

export async function currentPolicy(): Promise<PolicyRow> {
  const p = await queryOne<PolicyRow>(
    `SELECT version, title, body, body_hash, published_at FROM privacy_policies WHERE is_current`,
  );
  if (!p) throw unprocessable('No hay una política de privacidad publicada.', 'NO_POLICY');
  return p;
}

export async function createConsentLink(leadId: string, actor: Actor): Promise<{ url: string; expiresAt: Date }> {
  const lead = await queryOne<{ id: string; anonymized_at: Date | null }>(`SELECT id, anonymized_at FROM leads WHERE id = $1`, [leadId]);
  if (!lead || lead.anonymized_at) throw notFound('Lead no encontrado');
  await currentPolicy();

  const token = randomToken(32);
  const row = await withTransaction(async (db) => {
    // Invalida enlaces anteriores no usados: solo el último enlace es válido.
    await db.query(
      `UPDATE consent_requests SET expires_at = now() WHERE lead_id = $1 AND used_at IS NULL AND expires_at > now()`,
      [leadId],
    );
    const r = await queryOne<{ expires_at: Date }>(
      `INSERT INTO consent_requests (lead_id, token_hash, expires_at, created_by)
       VALUES ($1, $2, now() + make_interval(hours => $3), $4) RETURNING expires_at`,
      [leadId, sha256Hex(token), env.CONSENT_LINK_TTL_HOURS, actor.userId],
      db,
    );
    await audit(
      { action: 'consent.link_created', entityType: 'lead', entityId: leadId, userId: actor.userId, userEmail: actor.email, ip: actor.ip, userAgent: actor.userAgent },
      db,
    );
    return r!;
  });
  return { url: `${env.APP_BASE_URL.replace(/\/$/, '')}/consentimiento/${token}`, expiresAt: row.expires_at };
}

interface RequestRow {
  id: string;
  lead_id: string;
  expires_at: Date;
  full_name: string | null;
}

async function findValidRequest(token: string, forUpdate = false, db: Queryable = pool) {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  return queryOne<RequestRow>(
    `SELECT r.id, r.lead_id, r.expires_at, l.full_name
       FROM consent_requests r JOIN leads l ON l.id = r.lead_id
      WHERE r.token_hash = $1 AND r.used_at IS NULL AND r.expires_at > now() AND l.anonymized_at IS NULL
      ${forUpdate ? 'FOR UPDATE OF r' : ''}`,
    [sha256Hex(token)],
    db,
  );
}

/** Datos mínimos para mostrar el formulario público (solo el primer nombre). */
export async function getConsentForm(token: string) {
  const req = await findValidRequest(token);
  if (!req) throw notFound('El enlace no es válido o ya expiró. Solicita uno nuevo a la clínica.');
  const policy = await currentPolicy();
  return {
    clinicName: env.CLINIC_NAME,
    firstName: req.full_name?.split(' ')[0] ?? null,
    expiresAt: req.expires_at,
    policy: { version: policy.version, title: policy.title, body: policy.body },
  };
}

export async function submitConsent(
  token: string,
  input: { rut: string; accept: boolean; policyVersion: string },
  meta: { ip: string | null; userAgent: string | null },
): Promise<void> {
  if (!input.accept) throw badRequest('Debes aceptar la política de privacidad para continuar.', 'CONSENT_NOT_ACCEPTED');
  const { leadId, duplicates } = await withTransaction(async (db) => {
    const req = await findValidRequest(token, true, db);
    if (!req) throw notFound('El enlace no es válido o ya expiró. Solicita uno nuevo a la clínica.');
    const policy = await currentPolicy();
    if (policy.version !== input.policyVersion) {
      throw unprocessable('La política de privacidad fue actualizada. Recarga la página para revisarla.', 'POLICY_CHANGED');
    }
    const dups = await setLeadRut(req.lead_id, input.rut, db);
    await db.query(
      `INSERT INTO consents (lead_id, policy_version, policy_hash, medium, ip, user_agent)
       VALUES ($1, $2, $3, 'formulario_web_propio', $4, $5)`,
      [req.lead_id, policy.version, policy.body_hash, meta.ip, meta.userAgent?.slice(0, 300) ?? null],
    );
    await db.query(`UPDATE leads SET consent_at = now(), consent_version = $2 WHERE id = $1`, [req.lead_id, policy.version]);
    await db.query(`UPDATE consent_requests SET used_at = now() WHERE id = $1`, [req.id]);
    await audit(
      { action: 'consent.accepted', entityType: 'lead', entityId: req.lead_id, metadata: { medium: 'formulario_web_propio', policyVersion: policy.version }, ...meta },
      db,
    );
    return { leadId: req.lead_id, duplicates: dups };
  });
  await afterConsent(leadId, duplicates);
}

export async function recordInPersonConsent(
  leadId: string,
  input: { rut: string; policyVersion: string },
  actor: Actor,
): Promise<void> {
  const duplicates = await withTransaction(async (db) => {
    const lead = await queryOne<{ anonymized_at: Date | null }>(`SELECT anonymized_at FROM leads WHERE id = $1 FOR UPDATE`, [leadId], db);
    if (!lead || lead.anonymized_at) throw notFound('Lead no encontrado');
    const policy = await currentPolicy();
    if (policy.version !== input.policyVersion) {
      throw unprocessable('La versión de la política no coincide con la vigente.', 'POLICY_CHANGED');
    }
    const dups = await setLeadRut(leadId, input.rut, db);
    await db.query(
      `INSERT INTO consents (lead_id, policy_version, policy_hash, medium, recorded_by, ip, user_agent)
       VALUES ($1, $2, $3, 'presencial', $4, $5, $6)`,
      [leadId, policy.version, policy.body_hash, actor.userId, actor.ip, actor.userAgent?.slice(0, 300) ?? null],
    );
    await db.query(`UPDATE leads SET consent_at = now(), consent_version = $2 WHERE id = $1`, [leadId, policy.version]);
    await audit(
      { action: 'consent.recorded_in_person', entityType: 'lead', entityId: leadId, metadata: { policyVersion: policy.version }, userId: actor.userId, userEmail: actor.email, ip: actor.ip, userAgent: actor.userAgent },
      db,
    );
    return dups;
  });
  await afterConsent(leadId, duplicates);
}

async function afterConsent(leadId: string, duplicates: string[]): Promise<void> {
  const lead = await queryOne<{ id: string; status: string; full_name: string | null; assigned_to: string | null }>(
    `SELECT id, status, full_name, assigned_to FROM leads WHERE id = $1`,
    [leadId],
  );
  if (!lead) return;
  emitLeadUpdated(lead);
  const n = {
    type: 'consent.accepted',
    title: 'Paciente completó el formulario seguro',
    body: `${lead.full_name ?? 'Paciente'} aceptó la política y registró su RUT.`,
    link: `/leads/${leadId}`,
  };
  if (lead.assigned_to) await notifyUsers([lead.assigned_to], n);
  else await notifyPermission('leads:write', n);
  if (duplicates.length) {
    await notifyPermission('leads:write', {
      type: 'lead.possible_duplicate',
      title: 'Posible lead duplicado',
      body: `El RUT de ${lead.full_name ?? 'un paciente'} coincide con otro lead. Revisa si corresponde a la misma persona.`,
      link: `/leads/${leadId}`,
    });
  }
}
