import request from 'supertest';
import type TestAgent from 'supertest/lib/agent.js';
import { createApp } from '../src/app.js';
import { pool, queryOne } from '../src/db/pool.js';
import { encrypt, hmacSha256Hex, sha256Hex } from '../src/lib/crypto.js';
import { hashPassword } from '../src/lib/password.js';
import { currentStep, generateTotpSecret, totpAt } from '../src/lib/totp.js';
import type { Role } from '../src/modules/auth/permissions.js';
import '../src/modules/dentalink/dentalink.service.js';

export const app = createApp();

const TABLES = [
  'notifications', 'followups', 'consents', 'consent_requests', 'messages', 'conversations', 'contact_identities',
  'lead_status_history', 'leads', 'webhook_events', 'jobs', 'quick_replies', 'sessions', 'users', 'privacy_policies',
  'ad_spend',
];

export const POLICY_BODY = 'Política de privacidad de prueba. '.repeat(5);

/** Limpia todas las tablas excepto audit_log (que es de solo inserción por diseño). */
export async function resetDb(): Promise<void> {
  await pool.query(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`);
  await pool.query(
    `INSERT INTO privacy_policies (version, title, body, body_hash, is_current) VALUES ('1.0', 'Política', $1, $2, true)`,
    [POLICY_BODY, sha256Hex(POLICY_BODY)],
  );
}

export interface TestUser {
  id: string;
  email: string;
  password: string;
  secret: string;
  role: Role;
}

let counter = 0;
export async function createUser(role: Role, opts: { totp?: boolean; mustChange?: boolean } = {}): Promise<TestUser> {
  counter++;
  const email = `${role}${counter}@test.cl`;
  const password = `Clave-Segura-${counter}-Xy!`;
  const secret = generateTotpSecret();
  const totp = opts.totp ?? true;
  const row = await queryOne<{ id: string }>(
    `INSERT INTO users (email, full_name, role, password_hash, must_change_password, totp_secret_enc, totp_enabled)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [email, `Usuario ${role} ${counter}`, role, await hashPassword(password), opts.mustChange ?? false, totp ? encrypt(secret, 'users.totp_secret') : null, totp],
  );
  return { id: row!.id, email, password, secret, role };
}

export function codeFor(secret: string, offsetSteps = 0): string {
  return totpAt(secret, currentStep() + offsetSteps);
}

export interface LoggedIn {
  agent: TestAgent;
  csrf: string;
  user: TestUser;
}

/** Inicia sesión completa (contraseña + 2FA) y devuelve un agente con la cookie y el token CSRF. */
export async function login(user: TestUser): Promise<LoggedIn> {
  // Permite reutilizar el mismo código TOTP en distintas pruebas (el anti-replay se prueba aparte).
  await pool.query(`UPDATE users SET totp_last_step = NULL WHERE id = $1`, [user.id]);
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/login').send({ email: user.email, password: user.password });
  if (res.status !== 200) throw new Error(`login falló: ${res.status} ${JSON.stringify(res.body)}`);
  const csrf = res.body.csrfToken as string;
  const v = await agent.post('/api/auth/2fa/verify').set('X-CSRF-Token', csrf).send({ code: codeFor(user.secret) });
  if (v.status !== 200) throw new Error(`2FA falló: ${v.status} ${JSON.stringify(v.body)}`);
  return { agent, csrf, user };
}

export async function loginAs(role: Role): Promise<LoggedIn> {
  return login(await createUser(role));
}

export function signMeta(body: string): string {
  return `sha256=${hmacSha256Hex('test-app-secret', Buffer.from(body))}`;
}

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 5000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('waitFor: tiempo agotado');
}

export function whatsappPayload(opts: { from: string; name: string; id: string; text: string; headline?: string }) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: 'WABA',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              contacts: [{ wa_id: opts.from, profile: { name: opts.name } }],
              messages: [
                {
                  from: opts.from,
                  id: opts.id,
                  timestamp: '1700000000',
                  type: 'text',
                  text: { body: opts.text },
                  ...(opts.headline ? { referral: { source_type: 'ad', source_id: '123', headline: opts.headline } } : {}),
                },
              ],
            },
          },
        ],
      },
    ],
  };
}

export { pool, request };
