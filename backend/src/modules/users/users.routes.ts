import { Router } from 'express';
import { z } from 'zod';
import { query, queryOne, withTransaction } from '../../db/pool.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { generateTemporaryPassword, hashPassword } from '../../lib/password.js';
import { requireAuth, requirePermission } from '../../middleware/auth.js';
import { disconnectUser } from '../../realtime/io.js';
import { auditReq } from '../audit/audit.service.js';
import { resetSecondFactor } from '../auth/auth.service.js';
import { ROLE_LABELS, ROLES } from '../auth/permissions.js';
import { revokeUserSessions } from '../auth/session.service.js';

/** Gestión de usuarios y roles (RF9, HU11). Solo administradores. */
export const usersRouter = Router();
usersRouter.use(requireAuth(), requirePermission('users:manage'));

const USER_COLUMNS = `id, email, full_name, role, is_active, totp_enabled, must_change_password,
  last_login_at, created_at, (locked_until IS NOT NULL AND locked_until > now()) AS locked`;

function toDto(u: Record<string, unknown>) {
  return {
    id: u.id,
    email: u.email,
    fullName: u.full_name,
    role: u.role,
    roleLabel: ROLE_LABELS[u.role as keyof typeof ROLE_LABELS],
    isActive: u.is_active,
    totpEnabled: u.totp_enabled,
    mustChangePassword: u.must_change_password,
    locked: u.locked,
    lastLoginAt: u.last_login_at,
    createdAt: u.created_at,
  };
}

usersRouter.get('/', async (_req, res) => {
  const rows = await query(`SELECT ${USER_COLUMNS} FROM users ORDER BY is_active DESC, full_name`);
  res.json({ items: rows.map(toDto) });
});

const createSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  fullName: z.string().trim().min(2).max(120),
  role: z.enum(ROLES),
});

usersRouter.post('/', async (req, res) => {
  const body = createSchema.parse(req.body);
  const exists = await queryOne(`SELECT 1 FROM users WHERE email = $1`, [body.email]);
  if (exists) throw conflict('Ya existe un usuario con ese correo.', 'EMAIL_TAKEN');
  const temporaryPassword = generateTemporaryPassword();
  const row = await withTransaction(async (db) => {
    const u = await queryOne(
      `INSERT INTO users (email, full_name, role, password_hash, must_change_password)
       VALUES ($1, $2, $3, $4, true) RETURNING ${USER_COLUMNS}`,
      [body.email, body.fullName, body.role, await hashPassword(temporaryPassword)],
      db,
    );
    await auditReq(req, 'user.created', 'user', u!.id as string, { role: body.role }, db);
    return u!;
  });
  // La contraseña temporal se muestra UNA sola vez; el usuario debe cambiarla y configurar 2FA al ingresar.
  res.status(201).json({ user: toDto(row), temporaryPassword });
});

const updateSchema = z
  .object({
    fullName: z.string().trim().min(2).max(120).optional(),
    role: z.enum(ROLES).optional(),
    isActive: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, 'Sin cambios');

async function assertNotLastAdmin(userId: string): Promise<void> {
  const row = await queryOne<{ n: number }>(
    `SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND is_active AND id <> $1`,
    [userId],
  );
  if ((row?.n ?? 0) === 0) throw badRequest('Debe existir al menos un administrador activo.', 'LAST_ADMIN');
}

usersRouter.patch('/:id', async (req, res) => {
  const body = updateSchema.parse(req.body);
  const id = z.uuid().parse(req.params.id);
  const current = await queryOne<{ role: string; is_active: boolean }>(`SELECT role, is_active FROM users WHERE id = $1`, [id]);
  if (!current) throw notFound('Usuario no encontrado');

  const demoting = current.role === 'admin' && body.role !== undefined && body.role !== 'admin';
  const deactivating = current.role === 'admin' && body.isActive === false;
  if (demoting || deactivating) await assertNotLastAdmin(id);

  const row = await withTransaction(async (db) => {
    const u = await queryOne(
      `UPDATE users SET full_name = coalesce($2, full_name), role = coalesce($3, role),
              is_active = coalesce($4, is_active)
        WHERE id = $1 RETURNING ${USER_COLUMNS}`,
      [id, body.fullName ?? null, body.role ?? null, body.isActive ?? null],
      db,
    );
    const changed = Object.keys(body);
    // Cambios de rol o desactivación invalidan inmediatamente las sesiones abiertas.
    if (body.role !== undefined && body.role !== current.role) await revokeUserSessions(id, undefined, db);
    if (body.isActive === false) await revokeUserSessions(id, undefined, db);
    await auditReq(req, 'user.updated', 'user', id, { fields: changed, role: body.role, isActive: body.isActive }, db);
    return u!;
  });
  if ((body.role && body.role !== current.role) || body.isActive === false) disconnectUser(id);
  res.json({ user: toDto(row) });
});

usersRouter.post('/:id/reset-password', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const temporaryPassword = generateTemporaryPassword();
  await withTransaction(async (db) => {
    const r = await db.query(
      `UPDATE users SET password_hash = $2, must_change_password = true, failed_attempts = 0, locked_until = NULL
        WHERE id = $1`,
      [id, await hashPassword(temporaryPassword)],
    );
    if (r.rowCount !== 1) throw notFound('Usuario no encontrado');
    await revokeUserSessions(id, undefined, db);
    await auditReq(req, 'user.password_reset', 'user', id, {}, db);
  });
  disconnectUser(id);
  res.json({ temporaryPassword });
});

usersRouter.post('/:id/reset-2fa', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const exists = await queryOne(`SELECT 1 FROM users WHERE id = $1`, [id]);
  if (!exists) throw notFound('Usuario no encontrado');
  await resetSecondFactor(id);
  await auditReq(req, 'user.2fa_reset', 'user', id);
  res.json({ ok: true });
});

usersRouter.post('/:id/unlock', async (req, res) => {
  const id = z.uuid().parse(req.params.id);
  const r = await queryOne(`UPDATE users SET failed_attempts = 0, locked_until = NULL WHERE id = $1 RETURNING id`, [id]);
  if (!r) throw notFound('Usuario no encontrado');
  await auditReq(req, 'user.unlocked', 'user', id);
  res.json({ ok: true });
});

/** Lista mínima de usuarios activos para asignar leads/seguimientos (sin permisos de admin). */
export const staffRouter = Router();
staffRouter.use(requireAuth(), requirePermission('leads:write', 'followups:manage'));
staffRouter.get('/', async (_req, res) => {
  const rows = await query<{ id: string; full_name: string; role: string }>(
    `SELECT id, full_name, role FROM users WHERE is_active AND role IN ('admin', 'recepcionista') ORDER BY full_name`,
  );
  res.json({ items: rows.map((r) => ({ id: r.id, fullName: r.full_name, role: r.role })) });
});
