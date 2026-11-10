import { describe, expect, it } from 'vitest';
import { blindIndex, decrypt, encrypt, needsReencryption, parseKeyring, safeEqual } from '../../src/lib/crypto.js';
import { generateTemporaryPassword, hashPassword, passwordPolicyErrors, verifyPassword } from '../../src/lib/password.js';
import { maskPhone, normalizePhone } from '../../src/lib/phone.js';
import { redactDeep, redactText, requestsRut, RUT_PLACEHOLDER } from '../../src/lib/redact.js';
import { computeDv, findRuts, formatRut, isValidRut, normalizeRut, rutHint } from '../../src/lib/rut.js';
import { base32Decode, base32Encode, currentStep, otpauthUrl, totpAt, verifyTotp } from '../../src/lib/totp.js';
import { hasPermission, permissionsFor } from '../../src/modules/auth/permissions.js';

describe('RUT', () => {
  it('valida el dígito verificador (módulo 11)', () => {
    expect(isValidRut('12.345.678-5')).toBe(true);
    expect(isValidRut('12345678-5')).toBe(true);
    expect(isValidRut('16.543.210-K')).toBe(true);
    expect(isValidRut('16.543.210-k')).toBe(true);
    expect(isValidRut('11.111.111-1')).toBe(true);
    expect(isValidRut('12.345.678-9')).toBe(false);
    expect(isValidRut('abc')).toBe(false);
    expect(isValidRut('123-4')).toBe(false);
  });

  it('calcula DV 0 y K', () => {
    expect(computeDv('16543210')).toBe('K');
    expect(computeDv('12345678')).toBe('5');
  });

  it('normaliza, formatea y enmascara', () => {
    expect(normalizeRut('12.345.678-5')).toBe('12345678-5');
    expect(formatRut('123456785')).toBe('12.345.678-5');
    expect(formatRut('98765433')).toBe('9.876.543-3');
    expect(rutHint('12345678-5')).toBe('••.•••.678-5');
    expect(rutHint('9876543-3')).toBe('•.•••.543-3');
  });

  it('detecta RUT válidos dentro de un texto, pero no teléfonos', () => {
    expect(findRuts('mi rut es 12.345.678-5 gracias')).toHaveLength(1);
    expect(findRuts('rut 12345678-5')).toHaveLength(1);
    expect(findRuts('llámame al +56 9 1234 5678')).toHaveLength(0);
    expect(findRuts('12.345.678-9 no es válido')).toHaveLength(0);
  });
});

describe('Redacción de datos sensibles', () => {
  it('reemplaza el RUT antes de almacenar', () => {
    const r = redactText('Hola, mi RUT es 12.345.678-5 y el de mi hijo 16.543.210-K');
    expect(r.redacted).toBe(true);
    expect(r.text).not.toMatch(/12\.345|16\.543/);
    expect(r.text.split(RUT_PLACEHOLDER)).toHaveLength(3);
  });

  it('deja intacto un texto sin RUT', () => {
    expect(redactText('Hola, quiero una hora')).toEqual({ text: 'Hola, quiero una hora', redacted: false });
  });

  it('redacta recursivamente payloads JSON', () => {
    const r = redactDeep({ a: [{ text: { body: 'rut 12345678-5' } }], n: 1 });
    expect(r.redacted).toBe(true);
    expect(JSON.stringify(r.value)).not.toContain('12345678');
    expect(r.value.n).toBe(1);
  });

  it('detecta solicitudes de RUT en mensajes salientes', () => {
    expect(requestsRut('Por favor envíame tu RUT')).toBe(true);
    expect(requestsRut('Necesitamos tu rut para agendar')).toBe(true);
    expect(requestsRut('¿Cuál es tu RUT?')).toBe(true);
    expect(requestsRut('Por tu seguridad, no compartas tu RUT por este chat.')).toBe(false);
    expect(requestsRut('Hola, ¿cómo estás?')).toBe(false);
  });

  it('bloquea cualquier forma de pedir o mencionar el RUT por redes sociales', () => {
    const blocked = [
      '¿Me puedes enviar tu RUT para dejar la reserva?',
      'Genial. ¿Me pasas tu rut porfa?',
      'Mándame tu rut y te agendo',
      'Tu RUT por favor',
      '¿Me das tu R.U.T.?',
      'No olvides mandarme tu RUT.',
      '¿No me envías tu RUT?',
      'No te preocupes. Escríbeme tu RUT aquí mismo.',
      'Para la ficha necesito tu número de cédula',
      'Me confirmas tu RUN',
      'Te envío un formulario para que registres tu RUT.',
    ];
    for (const text of blocked) expect(requestsRut(text), text).toBe(true);
  });

  it('permite advertencias y textos sin mención del RUT', () => {
    const allowed = [
      'Nunca te pediremos tu RUT por este medio.',
      'No nos envíes tu RUT por aquí: te mandaremos un enlace seguro.',
      '¡Perfecto! Para agendar tu hora te enviaremos un formulario seguro de la clínica. Por tu seguridad, no compartas datos personales como tu RUT por este chat.',
      'Recuerda traer tu cédula de identidad a la cita.',
      'Estamos en la ruta 68, a pasos de tu rutina diaria.',
      'We run a promo this week',
    ];
    for (const text of allowed) expect(requestsRut(text), text).toBe(false);
  });
});

describe('Cifrado AES-256-GCM e índice ciego', () => {
  it('cifra y descifra', () => {
    const c = encrypt('12345678-5', 'leads.rut');
    expect(c.startsWith('k1.')).toBe(true);
    expect(c).not.toContain('12345678');
    expect(decrypt(c, 'leads.rut')).toBe('12345678-5');
  });

  it('usa IV aleatorio (mismo texto => distinto cifrado)', () => {
    expect(encrypt('x', 'a')).not.toBe(encrypt('x', 'a'));
  });

  it('rechaza AAD distinto (cifrado atado a su propósito)', () => {
    const c = encrypt('secreto', 'users.totp_secret');
    expect(() => decrypt(c, 'leads.rut')).toThrow();
  });

  it('detecta manipulación del texto cifrado', () => {
    const c = encrypt('secreto', 'a');
    const parts = c.split('.');
    const ct = Buffer.from(parts[3], 'base64url');
    ct[0] ^= 1;
    parts[3] = ct.toString('base64url');
    expect(() => decrypt(parts.join('.'), 'a')).toThrow();
  });

  it('descifra con claves antiguas del llavero (rotación)', () => {
    expect(needsReencryption('k0.x.y.z')).toBe(true);
    expect(needsReencryption(encrypt('a', 'b'))).toBe(false);
    expect(() => decrypt('zz.a.b.c', 'x')).toThrow(/clave desconocida/);
  });

  it('valida el formato del llavero', () => {
    expect(() => parseKeyring('sinclave')).toThrow();
    expect(() => parseKeyring(`k1:${Buffer.alloc(16).toString('base64')}`)).toThrow(/32 bytes/);
    expect(parseKeyring(`k9:${Buffer.alloc(32).toString('base64')}`).has('k9')).toBe(true);
  });

  it('índice ciego determinista y dependiente del propósito', () => {
    expect(blindIndex('12345678-5', 'rut')).toBe(blindIndex('12345678-5', 'rut'));
    expect(blindIndex('12345678-5', 'rut')).not.toBe(blindIndex('12345678-5', 'email'));
  });

  it('comparación en tiempo constante', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });
});

describe('TOTP (RFC 6238)', () => {
  // Vector de prueba RFC 6238 (SHA1): secreto "12345678901234567890", T=59s => 94287082 (6 dígitos: 287082)
  const secret = base32Encode(Buffer.from('12345678901234567890'));

  it('cumple el vector de prueba del RFC', () => {
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(totpAt(secret, 1)).toBe('287082');
    expect(totpAt(secret, Math.floor(1111111109 / 30))).toBe('081804');
  });

  it('base32 ida y vuelta', () => {
    const buf = Buffer.from([0, 1, 2, 250, 255, 7]);
    expect(base32Decode(base32Encode(buf))).toEqual(buf);
    expect(() => base32Decode('1!')).toThrow();
  });

  it('acepta ±1 paso y rechaza códigos reutilizados', () => {
    const now = Date.now();
    const step = currentStep(now);
    expect(verifyTotp(secret, totpAt(secret, step), null, now)).toBe(step);
    expect(verifyTotp(secret, totpAt(secret, step - 1), null, now)).toBe(step - 1);
    expect(verifyTotp(secret, totpAt(secret, step - 3), null, now)).toBeNull();
    expect(verifyTotp(secret, totpAt(secret, step), step, now)).toBeNull();
    expect(verifyTotp(secret, 'abcdef', null, now)).toBeNull();
  });

  it('genera URL otpauth', () => {
    expect(otpauthUrl('ABC', 'a@b.cl', 'Clínica')).toMatch(/^otpauth:\/\/totp\/.+secret=ABC/);
  });
});

describe('Contraseñas', () => {
  it('aplica la política', () => {
    expect(passwordPolicyErrors('corta')).not.toHaveLength(0);
    expect(passwordPolicyErrors('solominusculas')).not.toHaveLength(0); // 14 caracteres, una sola clase
    expect(passwordPolicyErrors('Magnolia2026!!xx')).not.toHaveLength(0); // palabra de la clínica
    expect(passwordPolicyErrors('Juanito-Perez-99', { email: 'juanito@x.cl' })).not.toHaveLength(0);
    expect(passwordPolicyErrors('aaaaB1!xxxxxxx')).not.toHaveLength(0);
    expect(passwordPolicyErrors('Tr3s-Clases-Ok!')).toHaveLength(0);
    expect(passwordPolicyErrors('frase larga de dieciseis o mas')).toHaveLength(0);
  });

  it('las contraseñas temporales cumplen la política', () => {
    for (let i = 0; i < 20; i++) expect(passwordPolicyErrors(generateTemporaryPassword())).toHaveLength(0);
  });

  it('hash Argon2id y verificación', async () => {
    const h = await hashPassword('Clave-De-Prueba-1');
    expect(h.startsWith('$argon2id$')).toBe(true);
    expect(await verifyPassword(h, 'Clave-De-Prueba-1')).toBe(true);
    expect(await verifyPassword(h, 'otra')).toBe(false);
    expect(await verifyPassword('hash-invalido', 'x')).toBe(false);
  });
});

describe('Teléfonos', () => {
  it('normaliza a E.164 chileno', () => {
    expect(normalizePhone('9 1234 5678')).toBe('+56912345678');
    expect(normalizePhone('+56 9 1234 5678')).toBe('+56912345678');
    expect(normalizePhone('56912345678')).toBe('+56912345678');
    expect(normalizePhone('0056912345678')).toBe('+56912345678');
    expect(normalizePhone('12345678')).toBe('+56912345678');
    expect(normalizePhone('123')).toBeNull();
    expect(normalizePhone(null)).toBeNull();
    expect(normalizePhone('abc')).toBeNull();
  });
  it('enmascara', () => {
    expect(maskPhone('+56912345678')).toBe('+569••••5678');
    expect(maskPhone(null)).toBeNull();
  });
});

describe('RBAC', () => {
  it('asigna mínimo privilegio por rol', () => {
    expect(hasPermission('admin', 'users:manage')).toBe(true);
    expect(hasPermission('recepcionista', 'users:manage')).toBe(false);
    expect(hasPermission('recepcionista', 'rut:reveal')).toBe(false);
    expect(hasPermission('recepcionista', 'inbox:reply')).toBe(true);
    expect(permissionsFor('odontologo')).toEqual(['leads:read_derived']);
  });
});
