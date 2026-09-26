/**
 * Cliente HTTP del CRM.
 * - Cookies de sesión HttpOnly (el frontend nunca ve el token de sesión).
 * - Envía el token CSRF en X-CSRF-Token para toda operación que modifica datos.
 */

let csrfToken: string | null = null;
let onSessionLost: (() => void) | null = null;

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

export function setSessionLostHandler(fn: () => void): void {
  onSessionLost = fn;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

type Query = Record<string, string | number | boolean | undefined | null>;

interface Options {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  query?: Query;
}

function buildUrl(path: string, query?: Query): string {
  const url = new URL(`/api${path}`, window.location.origin);
  for (const [k, v] of Object.entries(query ?? {})) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  return url.pathname + url.search;
}

async function request(path: string, opts: Options = {}): Promise<Response> {
  const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && csrfToken) headers['X-CSRF-Token'] = csrfToken;

  let res: Response;
  try {
    res = await fetch(buildUrl(path, opts.query), {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      credentials: 'same-origin',
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'No se pudo conectar con el servidor. Revisa tu conexión.');
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string; details?: unknown } };
    const code = data.error?.code ?? 'HTTP_ERROR';
    if (res.status === 401 && ['SESSION_EXPIRED', 'UNAUTHENTICATED', 'MFA_REQUIRED'].includes(code)) onSessionLost?.();
    if (res.status === 403 && code === 'PASSWORD_CHANGE_REQUIRED') onSessionLost?.();
    throw new ApiError(res.status, code, data.error?.message ?? `Error ${res.status}`, data.error?.details);
  }
  return res;
}

export async function api<T = unknown>(path: string, opts: Options = {}): Promise<T> {
  const res = await request(path, opts);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** Descarga un archivo (p. ej. exportación de datos del titular) sin exponerlo en la URL. */
export async function download(path: string, filename: string): Promise<void> {
  const res = await request(path);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    const details = Array.isArray(err.details) ? (err.details as Array<string | { message?: string }>) : [];
    const extra = details
      .map((d) => (typeof d === 'string' ? d : d?.message))
      .filter(Boolean)
      .join(' ');
    return extra ? `${err.message} ${extra}` : err.message;
  }
  return 'Ocurrió un error inesperado.';
}
