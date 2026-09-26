import { useQueryClient } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api, setCsrfToken, setSessionLostHandler } from '../lib/api';
import type { Permission, SessionResponse, SessionUser, Stage } from '../lib/types';

interface AuthState {
  loading: boolean;
  stage: Stage | 'anonymous';
  user: SessionUser | null;
  email: string | null;
  config: SessionResponse['config'] | null;
  refresh: () => Promise<void>;
  login: (email: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  can: (perm: Permission) => boolean;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const [loading, setLoading] = useState(true);
  const [session, setSession] = useState<SessionResponse>({ authenticated: false });

  const refresh = useCallback(async () => {
    try {
      const s = await api<SessionResponse>('/auth/session');
      setCsrfToken(s.csrfToken ?? null);
      setSession(s);
    } catch {
      setSession({ authenticated: false });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    setSessionLostHandler(() => void refresh());
    void refresh();
  }, [refresh]);

  const login = useCallback(
    async (email: string, password: string) => {
      const r = await api<{ stage: Stage; csrfToken: string }>('/auth/login', { body: { email, password } });
      setCsrfToken(r.csrfToken);
      await refresh();
    },
    [refresh],
  );

  const logout = useCallback(async () => {
    try {
      await api('/auth/logout', { method: 'POST' });
    } finally {
      setCsrfToken(null);
      qc.clear();
      setSession({ authenticated: false });
    }
  }, [qc]);

  const value = useMemo<AuthState>(() => {
    const full = session.user && 'permissions' in session.user ? (session.user as SessionUser) : null;
    const perms = new Set(full?.permissions ?? []);
    return {
      loading,
      stage: session.authenticated && session.stage ? session.stage : 'anonymous',
      user: full,
      email: session.user?.email ?? null,
      config: session.config ?? null,
      refresh,
      login,
      logout,
      can: (p) => perms.has(p),
    };
  }, [loading, session, refresh, login, logout]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth fuera de AuthProvider');
  return ctx;
}
