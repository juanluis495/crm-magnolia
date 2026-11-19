import { describe, expect, it } from 'vitest';
import { applyPlatformDefaults } from '../../src/config/env.js';

const KEY = Buffer.alloc(32, 7).toString('base64');

describe('Ajustes de plataforma (Render)', () => {
  it('APP_BASE_URL toma RENDER_EXTERNAL_URL solo si no está definida', () => {
    expect(applyPlatformDefaults({ RENDER_EXTERNAL_URL: 'https://crm.onrender.com' }).APP_BASE_URL).toBe('https://crm.onrender.com');
    expect(
      applyPlatformDefaults({ APP_BASE_URL: 'https://crm.magnolia.cl', RENDER_EXTERNAL_URL: 'https://crm.onrender.com' }).APP_BASE_URL,
    ).toBe('https://crm.magnolia.cl');
    expect(applyPlatformDefaults({}).APP_BASE_URL).toBeUndefined();
  });

  it('ENCRYPTION_KEYS acepta una clave sola y la asocia al id activo', () => {
    expect(applyPlatformDefaults({ ENCRYPTION_KEYS: KEY, ENCRYPTION_ACTIVE_KEY_ID: 'k1' }).ENCRYPTION_KEYS).toBe(`k1:${KEY}`);
    // El formato completo no se toca
    expect(applyPlatformDefaults({ ENCRYPTION_KEYS: `k1:${KEY},k2:${KEY}`, ENCRYPTION_ACTIVE_KEY_ID: 'k2' }).ENCRYPTION_KEYS).toBe(
      `k1:${KEY},k2:${KEY}`,
    );
  });
});
