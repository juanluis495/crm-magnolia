import { env } from '../../config/env.js';
import { pool, queryOne } from '../../db/pool.js';
import { registerJobHandler } from '../../jobs/queue.js';
import { logger } from '../../lib/logger.js';
import { emitToInbox } from '../../realtime/io.js';
import { fetchLeadgen, fetchProfileName } from '../channels/meta.client.js';
import { captureFormLead, ingestInbound } from '../leads/capture.service.js';
import type { MediaRef } from '../media/media.service.js';

/**
 * Traduce los webhooks de Meta al modelo del CRM.
 * - object "whatsapp_business_account": mensajes y estados de WhatsApp Cloud API.
 * - object "page": Messenger (entry.messaging) y Lead Ads (entry.changes, field "leadgen").
 * - object "instagram": mensajes directos de Instagram.
 */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const MEDIA_LABELS: Record<string, string> = {
  image: '[Imagen]',
  audio: '[Audio]',
  video: '[Video]',
  document: '[Documento]',
  sticker: '[Sticker]',
  location: '[Ubicación]',
  contacts: '[Contacto compartido]',
};

/** Campos de formularios que nunca deben capturarse vía Meta (RUT / identificación nacional). */
const SENSITIVE_FIELD = /(^|_)(rut|run|dni|cedula|c[eé]dula|identificaci[oó]n|national_id|documento)(_|$)/i;

function whatsappText(m: Json): string {
  switch (m.type) {
    case 'text':
      return m.text?.body ?? '';
    case 'button':
      return m.button?.text ?? '';
    case 'interactive':
      return m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? '[Respuesta interactiva]';
    case 'reaction':
      return `[Reacción ${m.reaction?.emoji ?? ''}]`;
    default: {
      const label = MEDIA_LABELS[m.type] ?? `[Mensaje ${m.type}]`;
      const caption = m[m.type]?.caption;
      return caption ? `${label} ${caption}` : label;
    }
  }
}

function whatsappCampaign(ref: Json | undefined): { campaign: string | null; detail: Json } {
  if (!ref) return { campaign: null, detail: {} };
  const campaign = ref.headline || (ref.source_id ? `Anuncio ${ref.source_id}` : null);
  return {
    campaign,
    detail: { referral: { source_type: ref.source_type, source_id: ref.source_id, source_url: ref.source_url, headline: ref.headline } },
  };
}

function messengerCampaign(ref: Json | undefined): { campaign: string | null; detail: Json } {
  if (!ref) return { campaign: null, detail: {} };
  const campaign = ref.ads_context_data?.ad_title || ref.ref || (ref.ad_id ? `Anuncio ${ref.ad_id}` : null);
  return { campaign, detail: { referral: { source: ref.source, type: ref.type, ad_id: ref.ad_id, ref: ref.ref } } };
}

/** Adjunto de WhatsApp Cloud API (se descarga con el id de medio). */
function whatsappMedia(m: Json): MediaRef | null {
  if (!['image', 'audio', 'video', 'document', 'sticker'].includes(m.type)) return null;
  const id = m[m.type]?.id;
  if (!id) return null;
  // Ids "sim-" solo los genera el simulador de desarrollo (en producción se rechazan).
  return { source: String(id).startsWith('sim-') ? 'sample' : 'whatsapp', ref: String(id), kind: m.type };
}

/** Primer adjunto de Messenger/Instagram (URL temporal de la CDN de Meta). */
function messengerMedia(msg: Json): MediaRef | null {
  const a = (msg.attachments ?? []).find((x: Json) => ['image', 'audio', 'video', 'file'].includes(x.type) && x.payload?.url);
  return a ? { source: 'url', ref: String(a.payload.url), kind: a.type } : null;
}

const STATUS_ORDER: Record<string, number> = { sent: 1, delivered: 2, read: 3 };

async function updateWhatsappStatus(s: Json): Promise<void> {
  const status = s.status as string;
  if (!['sent', 'delivered', 'read', 'failed'].includes(status)) return;
  const error = status === 'failed' ? (s.errors?.[0]?.title ?? s.errors?.[0]?.message ?? 'Error de entrega') : null;
  // Los estados solo avanzan (sent -> delivered -> read); "failed" siempre se registra.
  const row = await queryOne<{ id: string; conversation_id: string; status: string }>(
    `UPDATE messages SET status = $2, error = CASE WHEN $2 = 'failed' THEN $4 ELSE error END
      WHERE channel = 'whatsapp' AND external_id = $1 AND direction = 'out'
        AND ($2 = 'failed' OR coalesce(array_position(ARRAY['sent', 'delivered', 'read'], status), 0) < $3)
      RETURNING id, conversation_id, status`,
    [String(s.id), status, STATUS_ORDER[status] ?? 0, error],
  );
  if (row) emitToInbox('message:status', { id: row.id, conversationId: row.conversation_id, status: row.status, error });
}

async function handleWhatsapp(payload: Json): Promise<void> {
  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field !== 'messages') continue;
      const value = change.value ?? {};
      const names = new Map<string, string>();
      for (const c of value.contacts ?? []) if (c.wa_id) names.set(c.wa_id, c.profile?.name);
      for (const m of value.messages ?? []) {
        const { campaign, detail } = whatsappCampaign(m.referral);
        await ingestInbound({
          channel: 'whatsapp',
          externalUserId: String(m.from),
          phone: `+${m.from}`,
          displayName: names.get(m.from) ?? null,
          externalMessageId: String(m.id),
          text: whatsappText(m),
          contentType: m.type ?? 'text',
          campaign,
          sourceDetail: detail,
          payload: { timestamp: m.timestamp, type: m.type },
          media: whatsappMedia(m),
        });
      }
      for (const s of value.statuses ?? []) await updateWhatsappStatus(s);
    }
  }
}

async function handleMessaging(channel: 'facebook' | 'instagram', entry: Json): Promise<void> {
  for (const ev of entry.messaging ?? []) {
    const msg = ev.message;
    if (!msg || msg.is_echo || !ev.sender?.id) continue;
    const text =
      msg.text ??
      (msg.attachments?.length
        ? msg.attachments.map((a: Json) => MEDIA_LABELS[a.type] ?? `[${a.type}]`).join(' ')
        : '[Mensaje sin texto]');
    const { campaign, detail } = messengerCampaign(msg.referral ?? ev.referral);
    const senderId = String(ev.sender.id);
    await ingestInbound({
      channel,
      externalUserId: senderId,
      externalMessageId: String(msg.mid),
      text,
      campaign,
      sourceDetail: detail,
      payload: { timestamp: ev.timestamp },
      media: messengerMedia(msg),
      resolveDisplayName: () => fetchProfileName(channel, senderId),
    });
  }
}

async function handleLeadgen(value: Json): Promise<void> {
  const leadgenId = String(value.leadgen_id ?? '');
  if (!leadgenId) return;
  if (env.CHANNELS_MODE !== 'live') {
    logger.warn({ leadgenId }, 'Lead Ad recibido en modo sandbox: no se consulta a Meta');
    return;
  }
  const data = await fetchLeadgen(leadgenId);
  const fields = new Map<string, string>();
  let discarded = false;
  for (const f of data.field_data ?? []) {
    if (SENSITIVE_FIELD.test(f.name)) {
      discarded = true; // Nunca se guarda el valor.
      continue;
    }
    fields.set(f.name.toLowerCase(), f.values?.[0] ?? '');
  }
  const fullName =
    fields.get('full_name') ?? ([fields.get('first_name'), fields.get('last_name')].filter(Boolean).join(' ') || null);
  await captureFormLead({
    channel: data.platform === 'ig' ? 'instagram' : 'facebook',
    kind: 'lead_ad',
    submissionId: leadgenId,
    fullName,
    phone: fields.get('phone_number') ?? fields.get('phone') ?? null,
    email: fields.get('email') ?? null,
    campaign: data.campaign_name ?? data.ad_name ?? null,
    sourceDetail: { leadgen: { form_id: data.form_id, ad_id: data.ad_id, campaign_id: data.campaign_id, adset_name: data.adset_name } },
    discardedSensitiveField: discarded,
  });
}

export async function processMetaPayload(payload: Json): Promise<void> {
  switch (payload?.object) {
    case 'whatsapp_business_account':
      await handleWhatsapp(payload);
      break;
    case 'page':
      for (const entry of payload.entry ?? []) {
        await handleMessaging('facebook', entry);
        for (const change of entry.changes ?? []) if (change.field === 'leadgen') await handleLeadgen(change.value ?? {});
      }
      break;
    case 'instagram':
      for (const entry of payload.entry ?? []) await handleMessaging('instagram', entry);
      break;
    default:
      logger.warn({ object: payload?.object }, 'Webhook de Meta con objeto desconocido');
  }
}

export const WEBHOOK_JOB = 'webhook.process';

/**
 * Procesa un evento almacenado. Corre en la cola de trabajos: si falla, se lanza el
 * error para que la cola reintente con retroceso exponencial (en cualquier worker).
 */
export async function processWebhookEvent(id: string): Promise<void> {
  const ev = await queryOne<{ payload: Json }>(
    `UPDATE webhook_events SET attempts = attempts + 1 WHERE id = $1 AND status <> 'processed' RETURNING payload`,
    [id],
  );
  if (!ev) return;
  try {
    await processMetaPayload(ev.payload);
    await pool.query(`UPDATE webhook_events SET status = 'processed', processed_at = now(), last_error = NULL WHERE id = $1`, [id]);
  } catch (err) {
    await pool.query(`UPDATE webhook_events SET last_error = $2 WHERE id = $1`, [id, (err as Error).message.slice(0, 1000)]);
    throw err;
  }
}

registerJobHandler(WEBHOOK_JOB, {
  run: (payload) => processWebhookEvent(String(payload.eventId)),
  async onFailure(payload, error, willRetry) {
    logger.error({ err: error, eventId: payload.eventId, willRetry }, 'Error procesando webhook de Meta');
    if (!willRetry) await pool.query(`UPDATE webhook_events SET status = 'failed' WHERE id = $1`, [payload.eventId]);
  },
});
