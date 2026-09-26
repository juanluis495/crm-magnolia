import { env } from '../../config/env.js';

/**
 * Cliente mínimo de Meta Graph API (WhatsApp Cloud API, Messenger, Instagram, Lead Ads).
 * Los tokens viajan en la cabecera Authorization, nunca en la URL (evita que queden en logs de proxies).
 */

export class ChannelError extends Error {
  constructor(
    message: string,
    public readonly retryable: boolean,
    public readonly metaCode?: number,
  ) {
    super(message);
    this.name = 'ChannelError';
  }
}

const GRAPH = 'https://graph.facebook.com';

export async function graphRequest<T>(
  method: 'GET' | 'POST',
  path: string,
  opts: { token: string; body?: unknown; query?: Record<string, string> },
): Promise<T> {
  if (!opts.token) throw new ChannelError('Credenciales de Meta no configuradas.', false);
  const url = new URL(`${GRAPH}/${env.META_GRAPH_VERSION}${path}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${opts.token}`,
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    throw new ChannelError(`No se pudo contactar a Meta: ${(err as Error).message}`, true);
  }
  const json = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: number } } & T;
  if (!res.ok) {
    const code = json.error?.code;
    // 131047: fuera de la ventana de 24 h de WhatsApp; 10/200: permisos.
    const msg =
      code === 131047
        ? 'Pasaron más de 24 h desde el último mensaje del paciente: WhatsApp solo permite enviar plantillas aprobadas.'
        : `Meta respondió ${res.status}: ${json.error?.message ?? 'error desconocido'}`;
    throw new ChannelError(msg, res.status >= 500 || res.status === 429, code);
  }
  return json;
}

export interface LeadgenData {
  id: string;
  created_time?: string;
  field_data?: Array<{ name: string; values: string[] }>;
  ad_id?: string;
  ad_name?: string;
  adset_name?: string;
  campaign_id?: string;
  campaign_name?: string;
  form_id?: string;
  platform?: string;
}

export function fetchLeadgen(leadgenId: string): Promise<LeadgenData> {
  if (!/^\d{1,30}$/.test(leadgenId)) throw new ChannelError('leadgen_id inválido', false);
  return graphRequest<LeadgenData>('GET', `/${leadgenId}`, {
    token: env.META_PAGE_ACCESS_TOKEN,
    query: { fields: 'created_time,field_data,ad_id,ad_name,adset_name,campaign_id,campaign_name,form_id,platform' },
  });
}

/** Nombre de perfil de Messenger/Instagram (mejor esfuerzo; nunca bloquea la captura). */
export async function fetchProfileName(channel: 'facebook' | 'instagram', userId: string): Promise<string | null> {
  if (env.CHANNELS_MODE !== 'live' || !/^[\w-]{1,64}$/.test(userId)) return null;
  try {
    if (channel === 'facebook') {
      const p = await graphRequest<{ first_name?: string; last_name?: string }>('GET', `/${userId}`, {
        token: env.META_PAGE_ACCESS_TOKEN,
        query: { fields: 'first_name,last_name' },
      });
      return [p.first_name, p.last_name].filter(Boolean).join(' ') || null;
    }
    const p = await graphRequest<{ name?: string; username?: string }>('GET', `/${userId}`, {
      token: env.META_PAGE_ACCESS_TOKEN,
      query: { fields: 'name,username' },
    });
    return p.name || p.username || null;
  } catch {
    return null;
  }
}
