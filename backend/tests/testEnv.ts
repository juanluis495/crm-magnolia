import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Variables de entorno de prueba. Usa una base aislada "magnolia_test" que se
 * recrea en cada ejecución; nunca toca la base de desarrollo.
 */
export function applyTestEnv(): string {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const envFile = path.join(root, '.env');
  if (!process.env.TEST_ADMIN_DATABASE_URL && existsSync(envFile)) process.loadEnvFile(envFile);
  const admin = process.env.TEST_ADMIN_DATABASE_URL;
  if (!admin) throw new Error('Define TEST_ADMIN_DATABASE_URL (superusuario de PostgreSQL) para ejecutar las pruebas.');
  const testUrl = admin.replace(/\/[^/?]*(\?|$)/, '/magnolia_test$1');

  Object.assign(process.env, {
    NODE_ENV: 'test',
    LOG_LEVEL: 'silent',
    DATABASE_URL: testUrl,
    MIGRATION_DATABASE_URL: testUrl,
    DATABASE_SSL: 'false',
    APP_BASE_URL: 'http://localhost:5173',
    WEB_FORM_ALLOWED_ORIGINS: 'https://www.odontologiamagnolia.cl',
    COOKIE_SECURE: 'false',
    ENCRYPTION_KEYS: 'k1:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=,k0:Hx4dHBsaGRgXFhUUExIREA8ODQwLCgkIBwYFBAMCAQA=',
    ENCRYPTION_ACTIVE_KEY_ID: 'k1',
    BLIND_INDEX_KEY: 'ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8=',
    CHANNELS_MODE: 'sandbox',
    DENTALINK_MODE: 'mock',
    META_APP_SECRET: 'test-app-secret',
    META_VERIFY_TOKEN: 'test-verify-token-0123456789',
    SIMULATOR_ENABLED: 'true',
    LOGIN_MAX_ATTEMPTS: '5',
    LOGIN_LOCK_MINUTES: '15',
    RETENTION_LOST_LEAD_MONTHS: '12',
    AUDIT_RETENTION_MONTHS: '0',
    SEED_ADMIN_EMAIL: '',
  });
  delete process.env.SEED_ADMIN_EMAIL;
  return admin;
}
