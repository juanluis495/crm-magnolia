import { pool, query, queryOne, type Queryable } from '../../db/pool.js';
import { emitToUser } from '../../realtime/io.js';
import { PERMISSIONS, ROLES, hasPermission, type Permission } from '../auth/permissions.js';

export interface NewNotification {
  type: string;
  title: string;
  body?: string | null;
  link?: string | null;
}

export interface NotificationRow {
  id: string;
  type: string;
  title: string;
  body: string | null;
  link: string | null;
  read_at: Date | null;
  created_at: Date;
}

export async function notifyUsers(userIds: string[], n: NewNotification, db: Queryable = pool): Promise<void> {
  const unique = [...new Set(userIds)];
  if (!unique.length) return;
  const rows = await query<NotificationRow & { user_id: string }>(
    `INSERT INTO notifications (user_id, type, title, body, link)
     SELECT u, $2, $3, $4, $5 FROM unnest($1::uuid[]) AS u
     RETURNING id, user_id, type, title, body, link, read_at, created_at`,
    [unique, n.type, n.title, n.body ?? null, n.link ?? null],
    db,
  );
  for (const r of rows) {
    const { user_id, ...payload } = r;
    emitToUser(user_id, 'notification:new', payload);
  }
}

/** Notifica a todos los usuarios activos cuyo rol tenga el permiso indicado. */
export async function notifyPermission(perm: Permission, n: NewNotification, db: Queryable = pool): Promise<void> {
  if (!PERMISSIONS.includes(perm)) return;
  const roles = ROLES.filter((r) => hasPermission(r, perm));
  const users = await query<{ id: string }>(`SELECT id FROM users WHERE is_active AND role = ANY($1)`, [roles], db);
  await notifyUsers(
    users.map((u) => u.id),
    n,
    db,
  );
}

export async function listNotifications(userId: string, limit = 50) {
  const items = await query<NotificationRow>(
    `SELECT id, type, title, body, link, read_at, created_at
       FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [userId, limit],
  );
  const unread = await queryOne<{ n: number }>(
    `SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL`,
    [userId],
  );
  return { items, unread: unread?.n ?? 0 };
}

export async function markRead(userId: string, id: string | 'all'): Promise<void> {
  if (id === 'all') {
    await pool.query(`UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`, [userId]);
  } else {
    await pool.query(`UPDATE notifications SET read_at = now() WHERE id = $1 AND user_id = $2`, [id, userId]);
  }
}
