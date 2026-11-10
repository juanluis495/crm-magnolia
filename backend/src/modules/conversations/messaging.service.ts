import { env } from '../../config/env.js';
import { queryOne, withTransaction } from '../../db/pool.js';
import { badRequest, notFound, unprocessable } from '../../lib/errors.js';
import { requestsRut } from '../../lib/redact.js';
import { findRuts } from '../../lib/rut.js';
import { emitLeadUpdated, emitToInbox } from '../../realtime/io.js';
import { audit } from '../audit/audit.service.js';
import type { Actor } from '../auth/types.js';
import { ChannelError } from '../channels/meta.client.js';
import { sendText, sendWhatsappTemplate, type OutboundResult } from '../channels/outbound.js';
import { META_CHANNELS, type Channel } from '../leads/constants.js';
import { changeLeadStatus } from '../leads/leads.service.js';
import { getConversationSummary, getMessage, preview, type MessageDto } from './conversations.service.js';

interface ConversationContext {
  id: string;
  channel: Channel;
  lead_id: string;
  last_inbound_at: Date | null;
  kind: 'chat' | 'form' | 'email';
  external_id: string;
  email: string | null;
  do_not_contact: boolean;
  anonymized_at: Date | null;
}

const WHATSAPP_WINDOW_MS = 24 * 3600 * 1000;

async function loadContext(conversationId: string): Promise<ConversationContext> {
  const ctx = await queryOne<ConversationContext>(
    `SELECT c.id, c.channel, c.lead_id, c.last_inbound_at, ci.kind, ci.external_id, l.email, l.do_not_contact, l.anonymized_at
       FROM conversations c
       JOIN contact_identities ci ON ci.id = c.identity_id
       JOIN leads l ON l.id = c.lead_id
      WHERE c.id = $1`,
    [conversationId],
  );
  if (!ctx || ctx.anonymized_at) throw notFound('Conversación no encontrada');
  return ctx;
}

/**
 * Reglas de privacidad aplicadas ANTES de enviar (privacidad desde el diseño):
 * - Nunca se envía un RUT en texto claro por ningún canal.
 * - Por WhatsApp/Instagram/Facebook no se puede solicitar el RUT (política de Meta y Ley 21.719):
 *   debe usarse el formulario seguro.
 */
export function assertMessageAllowed(channel: Channel, body: string): void {
  if (findRuts(body).length) {
    throw unprocessable('El mensaje contiene un RUT. Por seguridad no se envían RUT por canales de mensajería.', 'RUT_IN_MESSAGE');
  }
  if (META_CHANNELS.includes(channel) && requestsRut(body)) {
    throw unprocessable(
      'Por WhatsApp, Instagram y Facebook no se solicita ni se menciona el RUT. Usa «Enviar formulario seguro» para que el paciente lo ingrese de forma protegida.',
      'RUT_REQUEST_BLOCKED',
    );
  }
}

export async function sendMessage(
  conversationId: string,
  rawBody: string,
  actor: Actor,
  opts: { trusted?: boolean; auditAction?: string } = {},
): Promise<MessageDto> {
  const body = rawBody.trim();
  if (!body) throw badRequest('El mensaje está vacío.');
  if (body.length > 4000) throw badRequest('El mensaje es demasiado largo (máx. 4000 caracteres).');

  const ctx = await loadContext(conversationId);
  if (ctx.do_not_contact) {
    throw unprocessable('El paciente solicitó no ser contactado (derecho de oposición).', 'DO_NOT_CONTACT');
  }
  if (ctx.kind === 'form') {
    throw unprocessable(
      'Este lead llegó por un formulario y no tiene chat abierto. Usa "Iniciar WhatsApp" o contáctalo por teléfono.',
      'FORM_LEAD_NO_REPLY',
    );
  }
  if (!opts.trusted) assertMessageAllowed(ctx.channel, body);
  if (
    ctx.channel === 'whatsapp' &&
    env.CHANNELS_MODE === 'live' &&
    (!ctx.last_inbound_at || Date.now() - ctx.last_inbound_at.getTime() > WHATSAPP_WINDOW_MS)
  ) {
    throw unprocessable(
      'Pasaron más de 24 h desde el último mensaje del paciente: WhatsApp solo permite plantillas aprobadas.',
      'WHATSAPP_WINDOW_CLOSED',
    );
  }

  let result: OutboundResult | null = null;
  let error: string | null = null;
  try {
    result = await sendText({ channel: ctx.channel, kind: ctx.kind, externalId: ctx.external_id, email: ctx.email }, body);
  } catch (err) {
    if (!(err instanceof ChannelError)) throw err;
    error = err.message;
  }

  const { messageId, leadChanged } = await withTransaction(async (db) => {
    const msg = await queryOne<{ id: string }>(
      `INSERT INTO messages (conversation_id, direction, channel, external_id, body, status, error, sent_by)
       VALUES ($1, 'out', $2, $3, $4, $5, $6, $7) RETURNING id`,
      [conversationId, ctx.channel, result?.externalId ?? null, body, result?.status ?? 'failed', error, actor.userId],
      db,
    );
    await db.query(`UPDATE conversations SET last_message_at = now(), last_message_preview = $2 WHERE id = $1`, [
      conversationId,
      preview(body),
    ]);
    let changed = null;
    if (result) {
      await db.query(`UPDATE leads SET first_response_at = coalesce(first_response_at, now()) WHERE id = $1`, [ctx.lead_id]);
      // Automatización: la primera respuesta mueve el lead de "nuevo" a "contactado".
      const lead = await queryOne<{ status: string }>(`SELECT status FROM leads WHERE id = $1`, [ctx.lead_id], db);
      if (lead?.status === 'nuevo') {
        const r = await changeLeadStatus(
          ctx.lead_id,
          { status: 'contactado', note: 'Automático: primera respuesta enviada' },
          { userId: actor.userId, automatic: true },
          db,
        );
        if (r.changed) changed = r.lead;
      }
    }
    await audit(
      {
        action: opts.auditAction ?? (result ? 'message.sent' : 'message.failed'),
        entityType: 'conversation',
        entityId: conversationId,
        metadata: { channel: ctx.channel, status: result?.status ?? 'failed' },
        userId: actor.userId,
        userEmail: actor.email,
        ip: actor.ip,
        userAgent: actor.userAgent,
      },
      db,
    );
    return { messageId: msg!.id, leadChanged: changed };
  });

  const [message, conversation] = await Promise.all([getMessage(messageId), getConversationSummary(conversationId)]);
  emitToInbox('message:new', { conversation, message });
  if (leadChanged) emitLeadUpdated(leadChanged);
  return message;
}

/** Busca la conversación de chat más reciente del lead por la que se le puede escribir. */
export async function findReplyableConversation(leadId: string): Promise<string | null> {
  const row = await queryOne<{ id: string }>(
    `SELECT c.id FROM conversations c JOIN contact_identities ci ON ci.id = c.identity_id
      WHERE c.lead_id = $1 AND ci.kind IN ('chat', 'email')
      ORDER BY c.last_inbound_at DESC NULLS LAST LIMIT 1`,
    [leadId],
  );
  return row?.id ?? null;
}

/**
 * Inicia una conversación de WhatsApp con un lead que llegó por formulario
 * (Lead Ads / web) usando una plantilla aprobada.
 */
export async function startWhatsappConversation(leadId: string, actor: Actor): Promise<string> {
  const lead = await queryOne<{ phone: string | null; full_name: string | null; do_not_contact: boolean; anonymized_at: Date | null }>(
    `SELECT phone, full_name, do_not_contact, anonymized_at FROM leads WHERE id = $1`,
    [leadId],
  );
  if (!lead || lead.anonymized_at) throw notFound('Lead no encontrado');
  if (lead.do_not_contact) throw unprocessable('El paciente solicitó no ser contactado.', 'DO_NOT_CONTACT');
  if (!lead.phone) throw unprocessable('El lead no tiene teléfono registrado.', 'NO_PHONE');

  const waId = lead.phone.replace(/^\+/, '');
  let error: string | null = null;
  let result: OutboundResult | null = null;
  try {
    result = await sendWhatsappTemplate(lead.phone, lead.full_name?.split(' ')[0] ?? null);
  } catch (err) {
    if (!(err instanceof ChannelError)) throw err;
    error = err.message;
  }
  if (!result) throw unprocessable(error ?? 'No se pudo enviar la plantilla.', 'TEMPLATE_FAILED');

  const conversationId = await withTransaction(async (db) => {
    const identity = await queryOne<{ id: string }>(
      `INSERT INTO contact_identities (lead_id, channel, kind, external_id, display_name)
       VALUES ($1, 'whatsapp', 'chat', $2, $3)
       ON CONFLICT (channel, external_id) DO UPDATE SET lead_id = contact_identities.lead_id
       RETURNING id`,
      [leadId, waId, lead.full_name],
      db,
    );
    const conv = await queryOne<{ id: string }>(
      `INSERT INTO conversations (lead_id, identity_id, channel) VALUES ($1, $2, 'whatsapp')
       ON CONFLICT (identity_id) DO UPDATE SET lead_id = conversations.lead_id RETURNING id`,
      [leadId, identity!.id],
      db,
    );
    const body = `[Plantilla de primer contacto: ${env.WHATSAPP_FIRST_CONTACT_TEMPLATE || 'primer_contacto'}]`;
    await db.query(
      `INSERT INTO messages (conversation_id, direction, channel, external_id, content_type, body, status, sent_by)
       VALUES ($1, 'out', 'whatsapp', $2, 'template', $3, $4, $5)`,
      [conv!.id, result!.externalId, body, result!.status, actor.userId],
    );
    await db.query(`UPDATE conversations SET last_message_at = now(), last_message_preview = $2 WHERE id = $1`, [conv!.id, body]);
    await db.query(`UPDATE leads SET first_response_at = coalesce(first_response_at, now()) WHERE id = $1`, [leadId]);
    const lead2 = await queryOne<{ status: string }>(`SELECT status FROM leads WHERE id = $1`, [leadId], db);
    if (lead2?.status === 'nuevo') {
      await changeLeadStatus(leadId, { status: 'contactado', note: 'Automático: plantilla de WhatsApp enviada' }, { userId: actor.userId, automatic: true }, db);
    }
    await audit({ action: 'message.template_sent', entityType: 'lead', entityId: leadId, userId: actor.userId, userEmail: actor.email, ip: actor.ip, userAgent: actor.userAgent }, db);
    return conv!.id;
  });
  emitLeadUpdated({ id: leadId, status: 'contactado' });
  return conversationId;
}
