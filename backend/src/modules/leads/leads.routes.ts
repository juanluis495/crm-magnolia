import { Router, type Request } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { withTransaction } from '../../db/pool.js';
import { decrypt } from '../../lib/crypto.js';
import { assertDayRange, dayRangeQuery } from '../../lib/dateRange.js';
import { notFound, unprocessable } from '../../lib/errors.js';
import { formatRut } from '../../lib/rut.js';
import { actorFrom, can, requireAuth, requirePermission } from '../../middleware/auth.js';
import { emitLeadUpdated } from '../../realtime/io.js';
import { auditReq } from '../audit/audit.service.js';
import { createConsentLink, recordInPersonConsent } from '../consent/consent.service.js';
import { findReplyableConversation, sendMessage, startWhatsappConversation } from '../conversations/messaging.service.js';
import { appointmentSchema, getDentalinkOptions, requestDentalinkSync } from '../dentalink/dentalink.service.js';
import { createFollowup } from '../followups/followups.service.js';
import { CHANNELS, INQUIRY_REASONS, LEAD_STATUSES, LOST_REASONS } from './constants.js';
import {
  changeLeadStatusTx,
  createManualLead,
  getLead,
  leadBoard,
  leadTimeline,
  listLeads,
  RUT_AAD,
  toLeadDto,
  updateLead,
  type LeadRow,
} from './leads.service.js';

export const leadsRouter = Router();
leadsRouter.use(requireAuth(), requirePermission('leads:read', 'leads:read_derived'));

/** El odontólogo solo ve leads derivados (cita agendada), en solo lectura y con contacto enmascarado. */
function scopeOf(req: Request) {
  const full = can(req, 'leads:read');
  return { derivedOnly: !full, limited: !full };
}

async function loadAccessibleLead(req: Request, id: string): Promise<LeadRow> {
  const lead = await getLead(id);
  const { derivedOnly } = scopeOf(req);
  if (lead.anonymized_at || (derivedOnly && lead.status !== 'cita_agendada')) throw notFound('Lead no encontrado');
  return lead;
}

const listSchema = z.object({
  status: z.enum(LEAD_STATUSES).optional(),
  channel: z.enum(CHANNELS).optional(),
  q: z.string().trim().max(100).optional(),
  assignedTo: z.uuid().optional(),
  campaign: z.string().trim().max(200).optional(),
  // Rango por fecha de ingreso del lead (días de Chile, ambos incluidos).
  ...dayRangeQuery,
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

leadsRouter.get('/', async (req, res) => {
  const f = listSchema.parse(req.query);
  assertDayRange(f.from, f.to);
  const scope = scopeOf(req);
  const { total, rows } = await listLeads({ ...f, derivedOnly: scope.derivedOnly });
  res.json({ total, items: rows.map((r) => toLeadDto(r, scope)) });
});

leadsRouter.get('/board', requirePermission('leads:read'), async (req, res) => {
  const f = listSchema.omit({ status: true, limit: true, offset: true }).parse(req.query);
  assertDayRange(f.from, f.to);
  const { rows, counts } = await leadBoard(f);
  const columns = Object.fromEntries(LEAD_STATUSES.map((s) => [s, [] as ReturnType<typeof toLeadDto>[]]));
  for (const r of rows) columns[r.status].push(toLeadDto(r));
  res.json({ columns, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])) });
});

const createSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  phone: z.string().trim().max(30).optional().nullable(),
  email: z.string().trim().toLowerCase().email().max(254).optional().nullable(),
  channel: z.enum(CHANNELS),
  campaign: z.string().trim().max(200).optional().nullable(),
  inquiryReason: z.enum(INQUIRY_REASONS).optional().nullable(),
});

leadsRouter.post('/', requirePermission('leads:create'), async (req, res) => {
  const body = createSchema.parse(req.body);
  const lead = await withTransaction(async (db) => {
    const l = await createManualLead(body, req.auth!.userId, db);
    await auditReq(req, 'lead.created', 'lead', l.id, { channel: body.channel }, db);
    return l;
  });
  emitLeadUpdated(lead);
  res.status(201).json({ lead: toLeadDto(lead) });
});

leadsRouter.get('/:id', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const lead = await loadAccessibleLead(req, id);
  await auditReq(req, 'lead.view', 'lead', id);
  res.json({ lead: toLeadDto(lead, scopeOf(req)) });
});

leadsRouter.get('/:id/timeline', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  await loadAccessibleLead(req, id);
  const items = await leadTimeline(id, { includeMessages: true });
  await auditReq(req, 'lead.timeline_view', 'lead', id);
  res.json({ items });
});

const patchSchema = z
  .object({
    fullName: z.string().trim().min(1).max(120).nullable().optional(),
    email: z.string().trim().toLowerCase().email().max(254).nullable().optional(),
    phone: z.string().trim().max(30).nullable().optional(),
    campaign: z.string().trim().max(200).nullable().optional(),
    inquiryReason: z.enum(INQUIRY_REASONS).nullable().optional(),
    assignedTo: z.uuid().nullable().optional(),
    doNotContact: z.boolean().optional(),
    // Monto del tratamiento en pesos chilenos (para el ROAS del dashboard).
    treatmentAmount: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
  })
  .strict();

leadsRouter.patch('/:id', requirePermission('leads:write'), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const patch = patchSchema.parse(req.body);
  const { lead, fields } = await withTransaction(async (db) => {
    const r = await updateLead(id, patch, db);
    // Solo nombres de campos, nunca valores (minimización en auditoría).
    if (r.fields.length) await auditReq(req, 'lead.updated', 'lead', id, { fields: r.fields }, db);
    return r;
  });
  if (fields.length) emitLeadUpdated(lead);
  res.json({ lead: toLeadDto(await getLead(id)) });
});

const statusSchema = z.object({
  status: z.enum(LEAD_STATUSES),
  lostReason: z.enum(LOST_REASONS).nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

leadsRouter.post('/:id/status', requirePermission('leads:write'), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const body = statusSchema.parse(req.body);
  const { changed } = await changeLeadStatusTx(id, body, { userId: req.auth!.userId });
  if (changed) await auditReq(req, 'lead.status_changed', 'lead', id, { to: body.status, lostReason: body.lostReason ?? null });
  res.json({ changed, lead: toLeadDto(await getLead(id)) });
});

/** Revela el RUT completo: solo con permiso explícito y siempre auditado (HU13). */
leadsRouter.post('/:id/reveal-rut', requirePermission('rut:reveal'), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const lead = await loadAccessibleLead(req, id);
  if (!lead.rut_enc) throw notFound('El lead no tiene RUT registrado.');
  await auditReq(req, 'lead.rut_revealed', 'lead', id);
  res.set('Cache-Control', 'no-store');
  res.json({ rut: formatRut(decrypt(lead.rut_enc, RUT_AAD)) });
});

const consentLinkSchema = z.object({ send: z.boolean().default(true) });

leadsRouter.post('/:id/consent-link', requirePermission('consent:send'), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const { send } = consentLinkSchema.parse(req.body ?? {});
  const lead = await loadAccessibleLead(req, id);
  const actor = actorFrom(req);
  const link = await createConsentLink(id, actor);

  let sent = false;
  let reason: string | null = null;
  if (send) {
    const conversationId = await findReplyableConversation(id);
    if (!conversationId) {
      reason = 'El lead no tiene un chat o correo por el cual enviar el enlace. Compártelo por otro medio.';
    } else {
      const firstName = lead.full_name?.split(' ')[0];
      const text =
        `Hola${firstName ? ` ${firstName}` : ''}, para coordinar tu hora en ${env.CLINIC_NAME} necesitamos que completes ` +
        `este formulario seguro de la clínica:\n${link.url}\n\n` +
        `El enlace vence en ${env.CONSENT_LINK_TTL_HOURS} horas. Por tu seguridad, no compartas tu RUT por este chat.`;
      const msg = await sendMessage(conversationId, text, actor, { trusted: true, auditAction: 'consent.link_sent' });
      sent = msg.status !== 'failed';
      if (!sent) reason = msg.error;
    }
  }
  res.json({ url: link.url, expiresAt: link.expiresAt, sent, reason });
});

const inPersonSchema = z.object({
  rut: z.string().trim().min(3).max(15),
  policyVersion: z.string().trim().max(10),
  confirmSigned: z.literal(true, { error: 'Debes confirmar que el paciente firmó el consentimiento.' }),
});

leadsRouter.post('/:id/consent/in-person', requirePermission('consent:record_in_person'), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const body = inPersonSchema.parse(req.body);
  await loadAccessibleLead(req, id);
  await recordInPersonConsent(id, body, actorFrom(req));
  res.json({ lead: toLeadDto(await getLead(id)) });
});

const followupSchema = z.object({
  dueAt: z.coerce.date(),
  note: z.string().trim().min(1).max(500),
  assignedTo: z.uuid().nullable().optional(),
});

leadsRouter.post('/:id/followups', requirePermission('followups:manage'), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const body = followupSchema.parse(req.body);
  const item = await createFollowup(id, body, actorFrom(req));
  res.status(201).json({ item });
});

leadsRouter.post('/:id/dentalink', requirePermission('dentalink:sync'), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const input = appointmentSchema.parse(req.body);
  await loadAccessibleLead(req, id);
  const lead = await requestDentalinkSync(id, input, actorFrom(req));
  res.json({ lead: toLeadDto(lead) });
});

leadsRouter.post('/:id/whatsapp/start', requirePermission('inbox:reply'), async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  await loadAccessibleLead(req, id);
  if (!can(req, 'leads:write')) throw unprocessable('Sin permiso para contactar leads.');
  const conversationId = await startWhatsappConversation(id, actorFrom(req));
  res.json({ conversationId });
});

export const dentalinkRouter = Router();
dentalinkRouter.use(requireAuth(), requirePermission('dentalink:sync'));
dentalinkRouter.get('/options', async (_req, res) => {
  res.json(await getDentalinkOptions());
});
