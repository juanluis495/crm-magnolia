import type { Permission, Role } from './permissions.js';

export interface AuthContext {
  sessionId: string;
  userId: string;
  email: string;
  fullName: string;
  role: Role;
  permissions: Set<Permission>;
  mfaVerified: boolean;
  totpEnabled: boolean;
  mustChangePassword: boolean;
  csrfToken: string;
}

export interface Actor {
  userId: string | null;
  email?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}
