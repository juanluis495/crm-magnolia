import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { env } from '../config/env.js';

/**
 * Cifrado de campo con AES-256-GCM (RNF1). Cada valor lleva el id de la clave
 * con que se cifró, lo que permite rotar claves sin re-cifrar todo de golpe.
 *
 * Formato: <keyId>.<iv>.<tag>.<ciphertext>   (base64url)
 *
 * El AAD (additional authenticated data) ata el texto cifrado a su propósito
 * (p. ej. "rut", "totp"): un valor copiado de una columna a otra no descifra.
 */

type Keyring = Map<string, Buffer>;

export function parseKeyring(spec: string): Keyring {
  const ring: Keyring = new Map();
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const idx = part.indexOf(':');
    if (idx <= 0) throw new Error('ENCRYPTION_KEYS debe tener el formato id:base64[,id:base64]');
    const id = part.slice(0, idx);
    const key = Buffer.from(part.slice(idx + 1), 'base64');
    if (!/^[a-zA-Z0-9_-]{1,16}$/.test(id)) throw new Error(`Id de clave inválido: ${id}`);
    if (key.length !== 32) throw new Error(`La clave ${id} debe tener 32 bytes (AES-256)`);
    ring.set(id, key);
  }
  return ring;
}

const keyring = parseKeyring(env.ENCRYPTION_KEYS);
if (!keyring.has(env.ENCRYPTION_ACTIVE_KEY_ID)) {
  throw new Error(`ENCRYPTION_ACTIVE_KEY_ID=${env.ENCRYPTION_ACTIVE_KEY_ID} no existe en ENCRYPTION_KEYS`);
}
const blindKey = Buffer.from(env.BLIND_INDEX_KEY, 'base64');

export function encrypt(plaintext: string, aad: string): string {
  const keyId = env.ENCRYPTION_ACTIVE_KEY_ID;
  const key = keyring.get(keyId)!;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [keyId, iv.toString('base64url'), tag.toString('base64url'), ct.toString('base64url')].join('.');
}

export function decrypt(payload: string, aad: string): string {
  const [keyId, ivB64, tagB64, ctB64] = payload.split('.');
  const key = keyId ? keyring.get(keyId) : undefined;
  if (!key || !ivB64 || !tagB64 || ctB64 === undefined) throw new Error('Texto cifrado inválido o clave desconocida');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64url')), decipher.final()]).toString('utf8');
}

/**
 * Cifrado binario (adjuntos): [largo keyId (1 byte)][keyId][iv 12][tag 16][ciphertext].
 * Mismas claves y rotación que los campos de texto.
 */
export function encryptBuffer(data: Buffer, aad: string): Buffer {
  const keyId = env.ENCRYPTION_ACTIVE_KEY_ID;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyring.get(keyId)!, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ct = Buffer.concat([cipher.update(data), cipher.final()]);
  const id = Buffer.from(keyId, 'utf8');
  return Buffer.concat([Buffer.from([id.length]), id, iv, cipher.getAuthTag(), ct]);
}

export function decryptBuffer(payload: Buffer, aad: string): Buffer {
  const idLen = payload[0] ?? 0;
  const keyId = payload.subarray(1, 1 + idLen).toString('utf8');
  const key = keyring.get(keyId);
  if (!key || payload.length < 1 + idLen + 28) throw new Error('Contenido cifrado inválido o clave desconocida');
  const iv = payload.subarray(1 + idLen, 13 + idLen);
  const tag = payload.subarray(13 + idLen, 29 + idLen);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(payload.subarray(29 + idLen)), decipher.final()]);
}

/** true si el valor fue cifrado con una clave que ya no es la activa (candidato a re-cifrado). */
export function needsReencryption(payload: string): boolean {
  return payload.split('.')[0] !== env.ENCRYPTION_ACTIVE_KEY_ID;
}

/**
 * Índice ciego: HMAC-SHA256 con clave propia. Permite buscar por igualdad
 * (p. ej. RUT) sin almacenar ni descifrar el valor.
 */
export function blindIndex(value: string, purpose: string): string {
  return createHmac('sha256', blindKey).update(`${purpose}:${value}`).digest('hex');
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

export function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export function hmacSha256Hex(secret: string, data: Buffer | string): string {
  return createHmac('sha256', secret).update(data).digest('hex');
}
