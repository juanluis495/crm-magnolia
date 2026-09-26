export const CHANNELS = ['whatsapp', 'instagram', 'facebook', 'web'] as const;
export type Channel = (typeof CHANNELS)[number];

export const CHANNEL_LABELS: Record<Channel, string> = {
  whatsapp: 'WhatsApp',
  instagram: 'Instagram',
  facebook: 'Facebook',
  web: 'Sitio web',
};

export const LEAD_STATUSES = ['nuevo', 'contactado', 'cita_agendada', 'perdido'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];

export const LOST_REASONS = [
  'precio',
  'no_responde',
  'eligio_otra_clinica',
  'fuera_de_cobertura',
  'no_interesado',
  'otro',
] as const;
export type LostReason = (typeof LOST_REASONS)[number];

/** Motivo de consulta como categoría cerrada (minimización: no se registran diagnósticos). */
export const INQUIRY_REASONS = ['ortodoncia', 'evaluacion', 'limpieza', 'estetica', 'implantes', 'urgencia', 'otro'] as const;
export type InquiryReason = (typeof INQUIRY_REASONS)[number];

export const META_CHANNELS: readonly Channel[] = ['whatsapp', 'instagram', 'facebook'];
