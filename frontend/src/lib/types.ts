export type Channel = 'whatsapp' | 'instagram' | 'facebook' | 'web';
export type LeadStatus = 'nuevo' | 'contactado' | 'cita_agendada' | 'perdido';
export type LostReason = 'precio' | 'no_responde' | 'eligio_otra_clinica' | 'fuera_de_cobertura' | 'no_interesado' | 'otro';
export type InquiryReason = 'ortodoncia' | 'evaluacion' | 'limpieza' | 'estetica' | 'implantes' | 'urgencia' | 'otro';
export type Role = 'admin' | 'recepcionista' | 'odontologo';
export type Permission =
  | 'inbox:read'
  | 'inbox:reply'
  | 'leads:read'
  | 'leads:read_derived'
  | 'leads:create'
  | 'leads:write'
  | 'rut:reveal'
  | 'consent:send'
  | 'consent:record_in_person'
  | 'followups:manage'
  | 'dentalink:sync'
  | 'dashboard:read'
  | 'marketing:manage'
  | 'users:manage'
  | 'quick_replies:use'
  | 'quick_replies:manage'
  | 'audit:read'
  | 'privacy:manage'
  | 'simulator:use';

export interface SessionUser {
  id: string;
  email: string;
  fullName: string;
  role: Role;
  roleLabel: string;
  permissions: Permission[];
}

export type Stage = 'mfa_required' | 'mfa_setup_required' | 'password_change_required' | 'active';

export interface SessionResponse {
  authenticated: boolean;
  stage?: Stage;
  csrfToken?: string;
  user?: SessionUser | { email: string };
  config?: {
    clinicName: string;
    simulatorEnabled: boolean;
    channelsMode: 'sandbox' | 'live';
    dentalinkMode: 'mock' | 'live';
    idleMinutes: number;
  };
}

/** Inversión publicitaria mensual de una campaña (month = "AAAA-MM", amount en CLP). */
export interface AdSpend {
  id: string;
  month: string;
  campaign: string;
  amount: number;
  updatedAt: string;
  createdByName: string | null;
}

export interface Lead {
  id: string;
  fullName: string | null;
  phone: string | null;
  email: string | null;
  rutHint: string | null;
  hasRut: boolean;
  channel: Channel;
  campaign: string | null;
  inquiryReason: InquiryReason | null;
  status: LeadStatus;
  lostReason: LostReason | null;
  lostNote: string | null;
  statusChangedAt: string;
  assignedTo: string | null;
  assignedToName: string | null;
  consentAt: string | null;
  consentVersion: string | null;
  doNotContact: boolean;
  appointmentAt: string | null;
  /** Monto del tratamiento en pesos chilenos (para el ROAS). */
  treatmentAmount: number | null;
  dentalink: {
    status: 'pendiente' | 'sincronizado' | 'error' | null;
    patientId: string | null;
    appointmentId: string | null;
    error: string | null;
    syncedAt: string | null;
  };
  firstInboundAt: string | null;
  firstResponseAt: string | null;
  anonymizedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationSummary {
  id: string;
  leadId: string;
  channel: Channel;
  identityKind: 'chat' | 'form' | 'email';
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  lastInboundAt: string | null;
  unreadCount: number;
  lead: { fullName: string | null; phone: string | null; status: LeadStatus; campaign: string | null; doNotContact: boolean };
}

export interface Message {
  id: string;
  conversationId: string;
  direction: 'in' | 'out' | 'system';
  channel: Channel;
  contentType: string;
  body: string;
  status: 'received' | 'sent' | 'delivered' | 'read' | 'failed' | 'simulated' | 'note';
  error: string | null;
  redacted: boolean;
  sentBy: string | null;
  sentByName: string | null;
  createdAt: string;
  media: MessageMedia | null;
}

export interface MessageMedia {
  kind: string;
  status: 'pending' | 'stored' | 'too_large' | 'unsupported' | 'failed' | 'unavailable' | 'expired';
  mediaId: string | null;
  contentType: string | null;
  sizeBytes: number | null;
}

export interface QuickReply {
  id: string;
  shortcut: string;
  title: string;
  body: string;
  isActive: boolean;
}

export interface Notification {
  id: string;
  type: string;
  title: string;
  body: string | null;
  link: string | null;
  read_at: string | null;
  created_at: string;
}

export interface Followup {
  id: string;
  leadId: string;
  leadName: string | null;
  leadChannel: Channel;
  leadStatus: LeadStatus;
  assignedTo: string | null;
  assignedToName: string | null;
  dueAt: string;
  note: string;
  status: 'pendiente' | 'completado' | 'cancelado';
  overdue: boolean;
  createdAt: string;
  createdByName: string | null;
}

export interface TimelineItem {
  kind: 'status' | 'message' | 'followup' | 'consent';
  at: string;
  id: string;
  data: Record<string, unknown>;
}

export interface StaffMember {
  id: string;
  fullName: string;
  role: Role;
}
