import { pool, query, queryOne, type Queryable } from '../../db/pool.js';
import { cursorTimeSql, decodeCursor, encodeCursor } from '../../lib/cursor.js';
import { dayRangeConditions } from '../../lib/dateRange.js';
import { notFound } from '../../lib/errors.js';
import type { Channel } from '../leads/constants.js';

export interface ConversationSummary {
  id: string;
  leadId: string;
  channel: Channel;
  identityKind: 'chat' | 'form' | 'email';
  lastMessageAt: Date | null;
  lastMessagePreview: string | null;
  lastInboundAt: Date | null;
  unreadCount: number;
  lead: {
    fullName: string | null;
    phone: string | null;
    status: string;
    campaign: string | null;
    doNotContact: boolean;
  };
}

const SUMMARY_SELECT = `
  SELECT c.id, c.lead_id, c.channel, ci.kind AS identity_kind, c.last_message_at, c.last_message_preview,
         c.last_inbound_at, c.unread_count,
         l.full_name, l.phone, l.status, l.campaign, l.do_not_contact,
         ${cursorTimeSql('c.last_message_at')} AS cursor_t
    FROM conversations c
    JOIN contact_identities ci ON ci.id = c.identity_id
    JOIN leads l ON l.id = c.lead_id`;

type SummaryRow = {
  id: string;
  lead_id: string;
  channel: Channel;
  identity_kind: 'chat' | 'form' | 'email';
  last_message_at: Date | null;
  last_message_preview: string | null;
  last_inbound_at: Date | null;
  unread_count: number;
  full_name: string | null;
  phone: string | null;
  status: string;
  campaign: string | null;
  do_not_contact: boolean;
  cursor_t: string | null;
};

function toSummary(r: SummaryRow): ConversationSummary {
  return {
    id: r.id,
    leadId: r.lead_id,
    channel: r.channel,
    identityKind: r.identity_kind,
    lastMessageAt: r.last_message_at,
    lastMessagePreview: r.last_message_preview,
    lastInboundAt: r.last_inbound_at,
    unreadCount: r.unread_count,
    lead: {
      fullName: r.full_name,
      phone: r.phone,
      status: r.status,
      campaign: r.campaign,
      doNotContact: r.do_not_contact,
    },
  };
}

export async function getConversationSummary(id: string, db: Queryable = pool): Promise<ConversationSummary> {
  const row = await queryOne<SummaryRow>(`${SUMMARY_SELECT} WHERE c.id = $1`, [id], db);
  if (!row) throw notFound('Conversación no encontrada');
  return toSummary(row);
}

export async function listConversations(f: {
  channel?: Channel;
  q?: string;
  unreadOnly?: boolean;
  leadId?: string;
  /** Días "AAAA-MM-DD" (hora de Chile) sobre la fecha del último mensaje. */
  from?: string;
  to?: string;
  limit: number;
  cursor?: string;
}): Promise<{ items: ConversationSummary[]; nextCursor: string | null }> {
  const where: string[] = ['l.anonymized_at IS NULL'];
  const params: unknown[] = [];
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (f.channel) where.push(`c.channel = ${p(f.channel)}`);
  if (f.unreadOnly) where.push('c.unread_count > 0');
  if (f.leadId) where.push(`c.lead_id = ${p(f.leadId)}`);
  where.push(...dayRangeConditions('c.last_message_at', f, p));
  const cursor = decodeCursor(f.cursor);
  // Keyset: usa el índice (last_message_at DESC, id DESC); costo constante por página.
  if (cursor) where.push(`(c.last_message_at, c.id) < (${p(cursor.t)}::timestamptz, ${p(cursor.id)}::uuid)`);
  if (f.q) {
    const like = `%${f.q.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(`(l.full_name ILIKE ${p(like)} OR l.phone ILIKE ${p(like)} OR l.email ILIKE ${p(like)})`);
  }
  const rows = await query<SummaryRow>(
    `${SUMMARY_SELECT} WHERE ${where.join(' AND ')}
      ORDER BY c.last_message_at DESC NULLS LAST, c.id DESC LIMIT ${p(f.limit + 1)}`,
    params,
  );
  const page = rows.slice(0, f.limit);
  const last = page[page.length - 1];
  const nextCursor = rows.length > f.limit && last?.cursor_t ? encodeCursor(last.cursor_t, last.id) : null;
  return { items: page.map(toSummary), nextCursor };
}

export interface MessageDto {
  id: string;
  conversationId: string;
  direction: 'in' | 'out' | 'system';
  channel: Channel;
  contentType: string;
  body: string;
  status: string;
  error: string | null;
  redacted: boolean;
  sentBy: string | null;
  sentByName: string | null;
  createdAt: Date;
  /** Adjunto: estado de descarga y, si está guardado, su id para /api/media/:id. */
  media: MessageMedia | null;
}

export interface MessageMedia {
  kind: string;
  status: string;
  mediaId: string | null;
  contentType: string | null;
  sizeBytes: number | null;
}

export const MESSAGE_SELECT = `
  SELECT m.id, m.conversation_id, m.direction, m.channel, m.content_type, m.body, m.status, m.error,
         m.redacted, m.sent_by, u.full_name AS sent_by_name, m.created_at, m.payload->'media' AS media,
         ${cursorTimeSql('m.created_at')} AS cursor_t
    FROM messages m LEFT JOIN users u ON u.id = m.sent_by`;

export function toMessageDto(r: Record<string, unknown>): MessageDto {
  return {
    id: r.id as string,
    conversationId: r.conversation_id as string,
    direction: r.direction as MessageDto['direction'],
    channel: r.channel as Channel,
    contentType: r.content_type as string,
    body: r.body as string,
    status: r.status as string,
    error: (r.error as string) ?? null,
    redacted: r.redacted as boolean,
    sentBy: (r.sent_by as string) ?? null,
    sentByName: (r.sent_by_name as string) ?? null,
    createdAt: r.created_at as Date,
    media: toMedia(r.media),
  };
}

function toMedia(raw: unknown): MessageMedia | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  return {
    kind: String(m.kind ?? 'file'),
    status: String(m.status ?? 'pending'),
    mediaId: (m.mediaId as string) ?? null,
    contentType: (m.contentType as string) ?? null,
    sizeBytes: typeof m.sizeBytes === 'number' ? m.sizeBytes : null,
  };
}

export async function getMessage(id: string, db: Queryable = pool): Promise<MessageDto> {
  const row = await queryOne(`${MESSAGE_SELECT} WHERE m.id = $1`, [id], db);
  if (!row) throw notFound('Mensaje no encontrado');
  return toMessageDto(row);
}

/** Página de mensajes (más recientes primero en la consulta; se devuelven en orden cronológico). */
export async function listMessages(
  conversationId: string,
  limit: number,
  rawCursor?: string,
): Promise<{ items: MessageDto[]; olderCursor: string | null }> {
  const cursor = decodeCursor(rawCursor);
  const rows = await query(
    `${MESSAGE_SELECT}
      WHERE m.conversation_id = $1
        AND ($2::timestamptz IS NULL OR (m.created_at, m.id) < ($2::timestamptz, $3::uuid))
      ORDER BY m.created_at DESC, m.id DESC LIMIT $4`,
    [conversationId, cursor?.t ?? null, cursor?.id ?? null, limit + 1],
  );
  const page = rows.slice(0, limit);
  const oldest = page[page.length - 1];
  const olderCursor = rows.length > limit && oldest ? encodeCursor(oldest.cursor_t as string, oldest.id as string) : null;
  return { items: page.map(toMessageDto).reverse(), olderCursor };
}

export function preview(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > 120 ? `${oneLine.slice(0, 117)}...` : oneLine;
}
