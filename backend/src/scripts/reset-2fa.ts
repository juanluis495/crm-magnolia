/**
 * Procedimiento de emergencia: reinicia el 2FA de un usuario cuando no hay
 * otro administrador disponible (p. ej. el único admin perdió su teléfono).
 * Requiere acceso al servidor; queda registrado en la auditoría.
 *
 *   npm run reset-2fa -- correo@magnolia.cl
 */
import { pool, queryOne } from '../db/pool.js';
import { audit } from '../modules/audit/audit.service.js';
import { resetSecondFactor } from '../modules/auth/auth.service.js';

async function main() {
  const email = process.argv[2]?.trim().toLowerCase();
  if (!email) throw new Error('Uso: npm run reset-2fa -- correo@dominio.cl');
  const user = await queryOne<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [email]);
  if (!user) throw new Error('Usuario no encontrado.');
  await resetSecondFactor(user.id);
  await audit({ action: 'user.2fa_reset', entityType: 'user', entityId: user.id, userEmail: 'cli', metadata: { via: 'cli' } });
  console.log(`2FA reiniciado para ${email}. Deberá configurarlo nuevamente al iniciar sesión.`);
}

main()
  .then(() => pool.end())
  .catch(async (err) => {
    console.error(err.message);
    await pool.end().catch(() => undefined);
    process.exit(1);
  });
