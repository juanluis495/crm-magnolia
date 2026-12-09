import { z } from 'zod';

/**
 * Configuración validada al arranque. Si falta un secreto obligatorio o tiene
 * un formato inválido, el proceso se detiene antes de aceptar tráfico
 * (fail-fast, OWASP A05 - Security Misconfiguration).
 */

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? def : v === 'true' || v === '1'));

const base64Key32 = z.string().refine((v) => {
  try {
    return Buffer.from(v, 'base64').length === 32;
  } catch {
    return false;
  }
}, 'Debe ser una clave de 32 bytes codificada en base64 (usa npm run gen-keys)');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  CLINIC_NAME: z.string().default('Odontología Magnolia'),

  /**
   * Rol del proceso (escalado horizontal):
   *  - web:    API HTTP + WebSocket (se pueden levantar N réplicas detrás del balanceador)
   *  - worker: cola de trabajos + tareas programadas (webhooks, Dentalink, adjuntos, retención)
   *  - all:    ambos en un solo proceso (desarrollo o instalaciones pequeñas)
   */
  PROCESS_ROLE: z.enum(['all', 'web', 'worker']).default('all'),
  JOB_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),

  DATABASE_URL: z.string().min(1),
  MIGRATION_DATABASE_URL: z.string().optional(),
  /**
   * Conexión DIRECTA a PostgreSQL para LISTEN/NOTIFY (bus en tiempo real y despertar de workers).
   * Necesaria si DATABASE_URL apunta a PgBouncer en modo transacción. Por defecto, DATABASE_URL.
   */
  REALTIME_DATABASE_URL: z.string().optional(),
  DATABASE_SSL: bool(false),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
  /** memory: por instancia; postgres: compartido entre instancias (endpoints sensibles). */
  RATE_LIMIT_STORE: z.enum(['postgres', 'memory']).default('postgres'),

  /** URL pública del frontend; se usa para construir enlaces de consentimiento. */
  APP_BASE_URL: z.string().url().default('http://localhost:5173'),
  /** Orígenes (sitio web de la clínica) autorizados a enviar el formulario de contacto. */
  WEB_FORM_ALLOWED_ORIGINS: z.string().default(''),
  TRUST_PROXY: z.string().default('loopback'),
  COOKIE_SECURE: bool(true),
  SERVE_FRONTEND: bool(false),

  /** Llavero de cifrado AES-256-GCM: "k1:BASE64,k2:BASE64". */
  ENCRYPTION_KEYS: z.string().min(1),
  ENCRYPTION_ACTIVE_KEY_ID: z.string().min(1),
  /** Clave HMAC para índices ciegos (búsqueda por RUT sin descifrar). */
  BLIND_INDEX_KEY: base64Key32,

  SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(240).default(30),
  SESSION_ABSOLUTE_HOURS: z.coerce.number().int().min(1).max(24).default(12),
  LOGIN_MAX_ATTEMPTS: z.coerce.number().int().min(3).max(10).default(5),
  LOGIN_LOCK_MINUTES: z.coerce.number().int().min(5).default(15),

  /** sandbox: los mensajes salientes se registran pero no se envían a Meta/SMTP. */
  CHANNELS_MODE: z.enum(['sandbox', 'live']).default('sandbox'),
  META_GRAPH_VERSION: z.string().default('v21.0'),
  META_APP_SECRET: z.string().default(''),
  META_VERIFY_TOKEN: z.string().default(''),
  META_PAGE_ACCESS_TOKEN: z.string().default(''),
  WHATSAPP_PHONE_NUMBER_ID: z.string().default(''),
  WHATSAPP_ACCESS_TOKEN: z.string().default(''),
  WHATSAPP_FIRST_CONTACT_TEMPLATE: z.string().default(''),
  WHATSAPP_TEMPLATE_LANGUAGE: z.string().default('es'),

  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.coerce.number().int().default(587),
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
  SMTP_FROM: z.string().default(''),

  DENTALINK_MODE: z.enum(['mock', 'live']).default('mock'),
  DENTALINK_API_URL: z.string().url().default('https://api.dentalink.healthatom.com/api/v1'),
  DENTALINK_API_TOKEN: z.string().default(''),
  DENTALINK_DEFAULT_SUCURSAL_ID: z.coerce.number().int().optional(),
  DENTALINK_DEFAULT_SILLON_ID: z.coerce.number().int().optional(),
  DENTALINK_DEFAULT_ESTADO_ID: z.coerce.number().int().default(7),
  DENTALINK_DEFAULT_DURACION: z.coerce.number().int().default(30),
  /** Formato con que se envía el RUT al crear pacientes (la búsqueda prueba ambos). */
  DENTALINK_RUT_FORMAT: z.enum(['plain', 'dots']).default('plain'),

  /** Adjuntos (fotos, audios, documentos). postgres: sin costo extra; s3: cualquier almacenamiento compatible con S3. */
  MEDIA_STORAGE: z.enum(['postgres', 's3']).default('postgres'),
  MEDIA_MAX_BYTES: z.coerce.number().int().min(100_000).max(100_000_000).default(10_000_000),
  /** Días que se conservan los adjuntos (minimización). 0 = sin límite. */
  MEDIA_RETENTION_DAYS: z.coerce.number().int().min(0).default(90),
  S3_ENDPOINT: z.string().url().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_FORCE_PATH_STYLE: bool(false),

  /** Datos del responsable del tratamiento (se insertan en la política de privacidad). */
  CLINIC_LEGAL_NAME: z.string().default('Odontología Magnolia'),
  CLINIC_RUT: z.string().default('[RUT de la clínica]'),
  CLINIC_ADDRESS: z.string().default('[Dirección de la clínica]'),
  PRIVACY_CONTACT_EMAIL: z.string().default('[correo de privacidad]'),

  CONSENT_LINK_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(72),
  RETENTION_LOST_LEAD_MONTHS: z.coerce.number().int().min(1).default(12),
  /** 0 = no purgar nunca. Si se define, debe ser >= 12 (RNF3). */
  AUDIT_RETENTION_MONTHS: z.coerce.number().int().min(0).default(0),

  SIMULATOR_ENABLED: bool(false),

  SEED_ADMIN_EMAIL: z.string().email().optional(),
  SEED_ADMIN_PASSWORD: z.string().optional(),
  SEED_ADMIN_NAME: z.string().default('Administrador'),
  /**
   * Carga los datos de demostración al arrancar (solo con CHANNELS_MODE=sandbox y DENTALINK_MODE=mock
   * y si aún no hay leads). Pensado para una instalación de DEMOSTRACIÓN publicada en internet.
   */
  SEED_DEMO: bool(false),
});

export type Env = z.infer<typeof schema>;

/**
 * Ajustes para plataformas como Render, que generan secretos aleatorios (base64 de 32 bytes)
 * y publican la URL del servicio en RENDER_EXTERNAL_URL:
 *  - APP_BASE_URL toma RENDER_EXTERNAL_URL si no se definió.
 *  - ENCRYPTION_KEYS acepta una clave sola (sin "id:") y la asocia a ENCRYPTION_ACTIVE_KEY_ID.
 */
export function applyPlatformDefaults(raw: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...raw };
  if (!out.APP_BASE_URL && out.RENDER_EXTERNAL_URL) out.APP_BASE_URL = out.RENDER_EXTERNAL_URL;
  const keys = out.ENCRYPTION_KEYS?.trim();
  if (keys && !keys.includes(':') && !keys.includes(',') && out.ENCRYPTION_ACTIVE_KEY_ID) {
    out.ENCRYPTION_KEYS = `${out.ENCRYPTION_ACTIVE_KEY_ID.trim()}:${keys}`;
  }
  return out;
}

function load(): Env {
  // Una variable vacía ("CLAVE=") se trata como no definida: así aplica su valor por defecto
  // (sin esto, z.coerce.number() convertiría "" en 0).
  const raw: Record<string, string | undefined> = Object.fromEntries(
    Object.entries(process.env).filter(([, v]) => v !== undefined && v.trim() !== ''),
  );
  // Banderas de línea de comandos (--role=worker --port=3001): permiten levantar varios
  // procesos con el mismo .env, también en Windows, donde npm no admite "VAR=x comando".
  for (const arg of process.argv.slice(2)) {
    const m = /^--(role|port)=(.+)$/.exec(arg);
    if (m) raw[m[1] === 'role' ? 'PROCESS_ROLE' : 'PORT'] = m[2];
  }
  const parsed = schema.safeParse(applyPlatformDefaults(raw));
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Configuración inválida:\n${detail}`);
  }
  const env = parsed.data;

  if (env.AUDIT_RETENTION_MONTHS !== 0 && env.AUDIT_RETENTION_MONTHS < 12) {
    throw new Error('AUDIT_RETENTION_MONTHS debe ser 0 (sin purga) o al menos 12 meses (RNF3).');
  }
  if (env.MEDIA_STORAGE === 's3' && (!env.S3_BUCKET || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY)) {
    throw new Error('MEDIA_STORAGE=s3 requiere S3_BUCKET, S3_ACCESS_KEY_ID y S3_SECRET_ACCESS_KEY.');
  }

  if (env.NODE_ENV === 'production') {
    const problems: string[] = [];
    if (env.SIMULATOR_ENABLED) problems.push('SIMULATOR_ENABLED no puede estar activo en producción');
    if (!env.COOKIE_SECURE) problems.push('COOKIE_SECURE debe ser true en producción');
    if (!env.APP_BASE_URL.startsWith('https://')) problems.push('APP_BASE_URL debe usar https:// en producción');
    if (env.CHANNELS_MODE === 'live') {
      if (!env.META_APP_SECRET) problems.push('META_APP_SECRET es obligatorio con CHANNELS_MODE=live');
      if (!env.META_VERIFY_TOKEN || env.META_VERIFY_TOKEN.length < 16)
        problems.push('META_VERIFY_TOKEN debe tener al menos 16 caracteres');
    }
    if (env.DENTALINK_MODE === 'live' && !env.DENTALINK_API_TOKEN)
      problems.push('DENTALINK_API_TOKEN es obligatorio con DENTALINK_MODE=live');
    if (problems.length) throw new Error(`Configuración insegura para producción:\n  - ${problems.join('\n  - ')}`);
  }
  return env;
}

export const env = load();

export const webFormOrigins = env.WEB_FORM_ALLOWED_ORIGINS.split(',')
  .map((o) => o.trim())
  .filter(Boolean);
