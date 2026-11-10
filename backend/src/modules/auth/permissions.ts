/**
 * RBAC con principio de mínimo privilegio (RNF2, HU11).
 * Cada rol recibe solo los permisos que su función requiere.
 */

export const ROLES = ['admin', 'recepcionista', 'odontologo'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'inbox:read',
  'inbox:reply',
  'leads:read', // todos los leads
  'leads:read_derived', // solo leads derivados a cita (odontólogo, solo lectura)
  'leads:create',
  'leads:write',
  'rut:reveal',
  'consent:send',
  'consent:record_in_person',
  'followups:manage',
  'dentalink:sync',
  'dashboard:read',
  'marketing:manage', // inversión publicitaria (CPA / ROAS)
  'users:manage',
  'quick_replies:use',
  'quick_replies:manage',
  'audit:read',
  'privacy:manage',
  'simulator:use',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const ROLE_PERMISSIONS: Record<Role, readonly Permission[]> = {
  admin: PERMISSIONS,
  recepcionista: [
    'inbox:read',
    'inbox:reply',
    'leads:read',
    'leads:create',
    'leads:write',
    'consent:send',
    'consent:record_in_person',
    'followups:manage',
    'dentalink:sync',
    'quick_replies:use',
  ],
  odontologo: ['leads:read_derived'],
};

export function permissionsFor(role: Role): Permission[] {
  return [...ROLE_PERMISSIONS[role]];
}

export function hasPermission(role: Role, perm: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(perm);
}

export const ROLE_LABELS: Record<Role, string> = {
  admin: 'Administrador',
  recepcionista: 'Recepcionista',
  odontologo: 'Odontólogo',
};
