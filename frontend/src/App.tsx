import { lazy, Suspense, type ReactNode } from 'react';
import { Link, Navigate, Route, Routes } from 'react-router';
import { useAuth } from './auth/AuthContext';
import { ForcedPasswordChange, LoginScreen, MfaScreen } from './auth/AuthScreens';
import { EmptyState, Spinner } from './components/ui';
import { AppLayout } from './layout/AppLayout';
import type { Permission } from './lib/types';
import { AccountPage } from './pages/AccountPage';
import { AdSpendPage } from './pages/AdSpendPage';
import { AuditPage } from './pages/AuditPage';
import { ConsentPage } from './pages/ConsentPage';
import { FollowupsPage } from './pages/FollowupsPage';
import { InboxPage } from './pages/InboxPage';
import { LeadDetailPage } from './pages/LeadDetailPage';
import { LeadsPage } from './pages/LeadsPage';
import { PrivacyPage } from './pages/PrivacyPage';
import { QuickRepliesPage } from './pages/QuickRepliesPage';
import { SimulatorPage } from './pages/SimulatorPage';
import { UsersPage } from './pages/UsersPage';

// El dashboard incluye la librería de gráficos: se carga solo cuando se visita.
const DashboardPage = lazy(() => import('./pages/DashboardPage').then((m) => ({ default: m.DashboardPage })));

/** Protección de rutas en el cliente (la autorización real la aplica el backend con RBAC). */
function RequirePerm({ perm, children }: { perm: Permission; children: ReactNode }) {
  const { can } = useAuth();
  if (!can(perm)) {
    return (
      <div className="p-6">
        <EmptyState title="Sin acceso">
          Tu rol no tiene permiso para ver esta sección.{' '}
          <Link to="/" className="text-brand-700 hover:underline">
            Volver al inicio
          </Link>
        </EmptyState>
      </div>
    );
  }
  return <>{children}</>;
}

function Home() {
  const { can } = useAuth();
  return <Navigate to={can('inbox:read') ? '/bandeja' : '/leads'} replace />;
}

function AuthenticatedApp() {
  const { config, can } = useAuth();
  return (
    <Routes>
      <Route element={<AppLayout />}>
        <Route index element={<Home />} />
        <Route path="bandeja" element={<RequirePerm perm="inbox:read"><InboxPage /></RequirePerm>} />
        <Route path="leads" element={can('leads:read') ? <LeadsPage /> : <RequirePerm perm="leads:read_derived"><LeadsPage /></RequirePerm>} />
        <Route path="leads/:id" element={<LeadDetailPage />} />
        <Route path="seguimientos" element={<RequirePerm perm="followups:manage"><FollowupsPage /></RequirePerm>} />
        <Route path="dashboard" element={<RequirePerm perm="dashboard:read"><Suspense fallback={<Spinner className="py-20" />}><DashboardPage /></Suspense></RequirePerm>} />
        <Route path="inversion" element={<RequirePerm perm="marketing:manage"><AdSpendPage /></RequirePerm>} />
        <Route path="usuarios" element={<RequirePerm perm="users:manage"><UsersPage /></RequirePerm>} />
        <Route path="respuestas-rapidas" element={<RequirePerm perm="quick_replies:manage"><QuickRepliesPage /></RequirePerm>} />
        <Route path="privacidad" element={<RequirePerm perm="privacy:manage"><PrivacyPage /></RequirePerm>} />
        <Route path="auditoria" element={<RequirePerm perm="audit:read"><AuditPage /></RequirePerm>} />
        {config?.simulatorEnabled && <Route path="simulador" element={<RequirePerm perm="simulator:use"><SimulatorPage /></RequirePerm>} />}
        <Route path="cuenta" element={<AccountPage />} />
        <Route path="*" element={<div className="p-6"><EmptyState title="Página no encontrada" /></div>} />
      </Route>
    </Routes>
  );
}

function AuthGate() {
  const { loading, stage } = useAuth();
  if (loading) return <Spinner className="h-full" />;
  switch (stage) {
    case 'anonymous':
      return <LoginScreen />;
    case 'mfa_setup_required':
      return <MfaScreen setup />;
    case 'mfa_required':
      return <MfaScreen setup={false} />;
    case 'password_change_required':
      return <ForcedPasswordChange />;
    default:
      return <AuthenticatedApp />;
  }
}

export function App() {
  return (
    <Routes>
      {/* Ruta pública: formulario seguro de consentimiento para pacientes */}
      <Route path="/consentimiento/:token" element={<ConsentPage />} />
      <Route path="*" element={<AuthGate />} />
    </Routes>
  );
}
