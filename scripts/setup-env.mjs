#!/usr/bin/env node
// Crea .env a partir de .env.example reemplazando los marcadores por secretos
// aleatorios criptográficamente seguros. No sobrescribe un .env existente.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.join(root, '.env');

if (existsSync(target) && !process.argv.includes('--force')) {
  console.error('.env ya existe. Usa --force para regenerarlo (perderás las claves actuales y los datos cifrados).');
  process.exit(1);
}

const password = () => randomBytes(24).toString('base64url');
const key32 = () => randomBytes(32).toString('base64');

let content = readFileSync(path.join(root, '.env.example'), 'utf8')
  .replace(/__RANDOM_PASSWORD__/g, () => password())
  .replace(/__RANDOM_KEY32__/g, () => key32());

// Expande ${VAR} con los valores ya definidos en el mismo archivo (Node --env-file no lo hace).
const values = {};
for (const line of content.split(/\r?\n/)) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) values[m[1]] = m[2];
}
content = content.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => values[name] ?? '');

writeFileSync(target, content, { mode: 0o600 });
console.log('.env creado con secretos aleatorios.');
console.log(`Usuario admin inicial: ${values.SEED_ADMIN_EMAIL}`);
console.log(`Contraseña admin inicial: ${values.SEED_ADMIN_PASSWORD}  (se pedirá cambiarla en el primer ingreso)`);
