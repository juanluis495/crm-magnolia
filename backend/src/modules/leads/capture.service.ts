import type { PoolClient } from 'pg';
import { queryOne, withTransaction } from '../../db/pool.js';
import { randomToken } from '../../lib/crypto.js';
import { logger } from '../../lib/logger.js';
import { normalizePhone } from '../../lib/phone.js';
import { RUT_PLACEHOLDER, redactText } from '../../lib/redact.js';
import { enqueue } from '../../jobs/queue.js';
import { emitLeadUpdated, emitToInbox } from '../../realtime/io.js';
import { getConversationSummary, getMessage, preview } from '../conversations/conversations.service.js';
import { MEDIA_JOB, type MediaRef } from '../media/media.service.js';
import { notifyPermission } from '../notifications/notifications.service.js';
import { CHANNEL_LABELS, type Channel, type InquiryReason } from './constants.js';
import type { LeadRow } from './leads.service.js';

/**
 * Captura automática de leads (RF2, RF3, HU04, HU05).
 * - Deduplica por identidad del canal, luego por teléfono y luego por correo.
 * - Etiqueta canal y campaña de origen en la primera captura.
 * - Idempotente frente a reintentos de webhooks (índice único por id externo).
 * - Minimización: los RUT escritos en canales de Meta se ocultan antes de guardar.
 */

export interface InboundMessage {
  channel: Channel;
  externalUserId: string;
  phone?: string | null;
  displayName?: string | null;
  externalMessageId: string;
  text: string;
  contentType?: string;
  campaign?: string | null;
  sourceDetail?: Record<string, unknown>;
  payload?: Record<string, unknown>;
  /** Adjunto (foto, audio, documento): se descarga en segundo plano. */
  media?: MediaRef | null;
  /** Se llama solo si hay que crear el lead (p. ej. para pedir el nombre de perfil a Meta). */
  resolveDisplayName?: () => Promise<string | null>;
}

export interface CaptureResult {
  leadId: string;
  conversationId: string;
  messageId: string | null;
  duplicate: boolean;
  leadCreated: boolean;
  redacted: boolean;
}

const REDACTION_NOTICE =
  'El sistema ocultó un RUT enviado por este canal. Por política de privacidad, el RUT solo se recibe en el formulario seguro de la clínica o de forma presencial.';

async function findOrCreateIdentity(
  db: PoolClient,
  args: {
    channel: Channel;
    kind: 'chat' | 'form' | 'email';
    externalId: string;
    displayName: string | null;
    phone: string | null;
    email: string | null;
    campaign: string | null;
    sourceDetail: Record<string, unknown>;
    inquiryReason?: InquiryReason | null;
    resolveDisplayName?: () => Promise<string | null>;
  },
): Promise<{ identityId: string; lead: LeadRow; leadCreated: boolean }> {
  const existing = await queryOne<{ id: string; lead_id: string }>(
    `SELECT id, lead_id FROM contact_identities WHERE channel = $1 AND external_id = $2`,
    [args.channel, args.externalId],
    db,
  );
  if (existing) {
    const lead = await queryOne<LeadRow>(`SELECT * FROM leads WHERE id = $1`, [existing.lead_id], db);
    return { identityId: existing.id, lead: lead!, leadCreated: false };
  }

  let lead: LeadRow | null = null;
  if (args.phone) {
    lead = await queryOne<LeadRow>(`SELECT * FROM leads WHERE phone = $1 AND anonymized_at IS NULL`, [args.phone], db);
  }
  if (!lead && args.email) {
    lead = await queryOne<LeadRow>(
      `SELECT * FROM leads WHERE email = $1 AND anonymized_at IS NULL ORDER BY created_at DESC LIMIT 1`,
      [args.email],
      db,
    );
  }

  let leadCreated = false;
  if (!lead) {
    const name = args.displayName ?? (args.resolveDisplayName ? await args.resolveDisplayName().catch(() => null) : null);
    // ON CONFLICT cubre la carrera de dos webhooks simultáneos del mismo teléfono.
    lead = await queryOne<LeadRow>(
      `INSERT INTO leads (full_name, phone, email, channel, campaign, source_detail, inquiry_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (phone) WHERE phone IS NOT NULL DO UPDATE SET updated_at = now()
       RETURNING *, (xmax = 0) AS inserted`,
      [name?.slice(0, 120) ?? null, args.phone, args.email, args.channel, args.campaign?.slice(0, 200) ?? null, args.sourceDetail, args.inquiryReason ?? null],
      db,
    );
    leadCreated = Boolean((lead as unknown as { inserted: boolean }).inserted);
    if (leadCreated) {
      await db.query(
        `INSERT INTO lead_status_history (lead_id, from_status, to_status, automatic, note)
         VALUES ($1, NULL, 'nuevo', true, $2)`,
        [lead!.id, `Capturado automáticamente desde ${CHANNEL_LABELS[args.channel]}`],
      );
    }
  } else {
    // Completa solo los datos faltantes; nunca sobrescribe lo que la recepción ya corrigió.
    lead = await queryOne<LeadRow>(
      `UPDATE leads SET full_name = coalesce(full_name, $2), phone = coalesce(phone, $3), email = coalesce(email, $4),
              campaign = coalesce(campaign, $5), inquiry_reason = coalesce(inquiry_reason, $6)
        WHERE id = $1 RETURNING *`,
      [lead.id, args.displayName?.slice(0, 120) ?? null, args.phone, args.email, args.campaign?.slice(0, 200) ?? null, args.inquiryReason ?? null],
      db,
    );
  }

  const identity = await queryOne<{ id: string }>(
    `INSERT INTO contact_identities (lead_id, channel, kind, external_id, display_name)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (channel, external_id) DO UPDATE SET display_name = coalesce(contact_identities.display_name, EXCLUDED.display_name)
     RETURNING id`,
    [lead!.id, args.channel, args.kind, args.externalId, args.displayName],
    db,
  );
  return { identityId: identity!.id, lead: lead!, leadCreated };
}

async function upsertConversation(db: PoolClient, leadId: string, identityId: string, channel: Channel): Promise<string> {
  const row = await queryOne<{ id: string }>(
    `INSERT INTO conversations (lead_id, identity_id, channel) VALUES ($1, $2, $3)
     ON CONFLICT (identity_id) DO UPDATE SET lead_id = conversations.lead_id
     RETURNING id`,
    [leadId, identityId, channel],
    db,
  );
  return row!.id;
}

async function insertInbound(
  db: PoolClient,
  conversationId: string,
  channel: Channel,
  externalId: string,
  body: string,
  contentType: string,
  payload: Record<string, unknown>,
  redacted: boolean,
): Promise<string | null> {
  const row = await queryOne<{ id: string }>(
    `INSERT INTO messages (conversation_id, direction, channel, external_id, content_type, body, payload, status, redacted)
     VALUES ($1, 'in', $2, $3, $4, $5, $6, 'received', $7)
     ON CONFLICT (channel, external_id) WHERE external_id IS NOT NULL DO NOTHING
     RETURNING id`,
    [conversationId, channel, externalId, contentType, body.slice(0, 8000), payload, redacted],
    db,
  );
  if (!row) return null;
  await db.query(
    `UPDATE conversations
        SET last_message_at = now(), last_inbound_at = now(), last_message_preview = $2, unread_count = unread_count + 1
      WHERE id = $1`,
    [conversationId, preview(body)],
  );
  return row.id;
}

async function insertSystemNote(db: PoolClient, conversationId: string, channel: Channel, text: string): Promise<void> {
  await db.query(
    `INSERT INTO messages (conversation_id, direction, channel, body, status) VALUES ($1, 'system', $2, $3, 'note')`,
    [conversationId, channel, text],
  );
}

async function afterCapture(result: CaptureResult, channel: Channel, leadName: string | null): Promise<void> {
  if (result.duplicate || !result.messageId) return;
  try {
    const [conversation, message] = await Promise.all([
      getConversationSummary(result.conversationId),
      getMessage(result.messageId),
    ]);
    emitToInbox('message:new', { conversation, message });
    if (result.leadCreated) {
      emitLeadUpdated({ id: result.leadId, status: 'nuevo' });
      await notifyPermission('inbox:read', {
        type: 'lead.new',
        title: `Nuevo lead desde ${CHANNEL_LABELS[channel]}`,
        body: leadName ?? 'Sin nombre',
        link: `/bandeja?c=${result.conversationId}`,
      });
    }
    if (result.redacted) {
      await notifyPermission('inbox:read', {
        type: 'privacy.redacted',
        title: 'Se ocultó un RUT recibido por redes sociales',
        body: 'Envía el formulario seguro al paciente para registrar su RUT.',
        link: `/bandeja?c=${result.conversationId}`,
      });
    }
  } catch (err) {
    logger.error({ err }, 'Error notificando captura de lead');
  }
}

/** Mensaje entrante de WhatsApp / Instagram / Facebook Messenger. */
export async function ingestInbound(msg: InboundMessage): Promise<CaptureResult> {
  const red = redactText(msg.text);
  const redacted = red.redacted || msg.text.includes(RUT_PLACEHOLDER);
  const phone = normalizePhone(msg.phone);

  const [result, leadName] = await withTransaction(async (db): Promise<[CaptureResult, string | null]> => {
    const { identityId, lead, leadCreated } = await findOrCreateIdentity(db, {
      channel: msg.channel,
      kind: 'chat',
      externalId: msg.externalUserId,
      displayName: msg.displayName ?? null,
      phone,
      email: null,
      campaign: msg.campaign ?? null,
      sourceDetail: msg.sourceDetail ?? {},
      resolveDisplayName: msg.resolveDisplayName,
    });
    const conversationId = await upsertConversation(db, lead.id, identityId, msg.channel);
    const messageId = await insertInbound(
      db,
      conversationId,
      msg.channel,
      msg.externalMessageId,
      red.text,
      msg.contentType ?? 'text',
      msg.media ? { ...(msg.payload ?? {}), media: { status: 'pending', kind: msg.media.kind } } : (msg.payload ?? {}),
      redacted,
    );
    if (!messageId) {
      return [{ leadId: lead.id, conversationId, messageId: null, duplicate: true, leadCreated: false, redacted: false }, null];
    }
    await db.query(`UPDATE leads SET first_inbound_at = coalesce(first_inbound_at, now()) WHERE id = $1`, [lead.id]);
    // Misma transacción: si el mensaje se guarda, su descarga queda encolada (sin pérdidas ni duplicados).
    if (msg.media) await enqueue(MEDIA_JOB, { messageId, ref: msg.media }, { maxAttempts: 5 }, db);
    if (redacted) await insertSystemNote(db, conversationId, msg.channel, REDACTION_NOTICE);
    return [{ leadId: lead.id, conversationId, messageId, duplicate: false, leadCreated, redacted }, lead.full_name];
  });

  await afterCapture(result, msg.channel, leadName);
  return result;
}

export interface FormLeadInput {
  channel: Channel;
  kind: 'web' | 'lead_ad';
  /** Id externo único del envío (leadgen_id de Meta o id generado para la web). */
  submissionId?: string;
  fullName?: string | null;
  phone?: string | null;
  email?: string | null;
  message?: string | null;
  campaign?: string | null;
  inquiryReason?: InquiryReason | null;
  sourceDetail?: Record<string, unknown>;
  /** true si el formulario traía un campo RUT que fue descartado. */
  discardedSensitiveField?: boolean;
}

/** Formularios: web propia o Lead Ads de Meta (RF2, HU04). */
export async function captureFormLead(input: FormLeadInput): Promise<CaptureResult> {
  const phone = normalizePhone(input.phone);
  const email = input.email?.trim().toLowerCase() || null;
  const submissionId = input.submissionId ?? randomToken(12);
  const red = redactText(input.message ?? '');
  const redacted = red.redacted || Boolean(input.discardedSensitiveField);

  // Web: la identidad es el correo (se responde por email). Lead Ads: una identidad por envío.
  const identity =
    input.kind === 'web'
      ? { kind: (email ? 'email' : 'form') as 'email' | 'form', externalId: `web:${email ?? phone ?? submissionId}` }
      : { kind: 'form' as const, externalId: `leadgen:${submissionId}` };

  const header =
    input.kind === 'web'
      ? 'Formulario de contacto del sitio web'
      : `Formulario de ${CHANNEL_LABELS[input.channel]}${input.campaign ? ` · ${input.campaign}` : ''}`;
  const lines = [
    header,
    input.fullName ? `Nombre: ${input.fullName}` : null,
    phone ? `Teléfono: ${phone}` : null,
    email ? `Correo: ${email}` : null,
    red.text ? `Mensaje: ${red.text}` : null,
  ].filter(Boolean);
  const body = lines.join('\n');

  const result = await withTransaction(async (db) => {
    const { identityId, lead, leadCreated } = await findOrCreateIdentity(db, {
      channel: input.channel,
      kind: identity.kind,
      externalId: identity.externalId,
      displayName: input.fullName?.trim() || null,
      phone,
      email,
      campaign: input.campaign ?? null,
      sourceDetail: { form: input.kind, ...(input.sourceDetail ?? {}) },
      inquiryReason: input.inquiryReason ?? null,
    });
    const conversationId = await upsertConversation(db, lead.id, identityId, input.channel);
    const messageId = await insertInbound(
      db,
      conversationId,
      input.channel,
      `${input.kind}:${submissionId}`,
      body,
      'form',
      { form: input.kind },
      redacted,
    );
    if (!messageId) {
      return { leadId: lead.id, conversationId, messageId: null, duplicate: true, leadCreated: false, redacted: false };
    }
    await db.query(`UPDATE leads SET first_inbound_at = coalesce(first_inbound_at, now()) WHERE id = $1`, [lead.id]);
    if (input.discardedSensitiveField) {
      await insertSystemNote(
        db,
        conversationId,
        input.channel,
        'El formulario incluía un campo de RUT o identificación que fue DESCARTADO. Revisa la configuración del formulario en Meta: solo debe pedir nombre, teléfono y correo.',
      );
    } else if (red.redacted) {
      await insertSystemNote(db, conversationId, input.channel, REDACTION_NOTICE);
    }
    return { leadId: lead.id, conversationId, messageId, duplicate: false, leadCreated, redacted };
  });

  await afterCapture(result, input.channel, input.fullName ?? null);
  return result;
}
