-- =====================================================================
-- CRM Magnolia - Esquema inicial
-- Persistencia 100% PostgreSQL (sin MongoDB ni Redis): los datos
-- variables de mensajes/webhooks se guardan en JSONB, la cola de trabajos
-- y las sesiones también viven aquí. No requiere extensiones.
-- =====================================================================

CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------------
-- Usuarios, sesiones (RF9, RNF2)
-- ---------------------------------------------------------------------
CREATE TABLE users (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email                 text NOT NULL CHECK (email = lower(email) AND length(email) <= 254),
  full_name             text NOT NULL CHECK (length(full_name) BETWEEN 1 AND 120),
  role                  text NOT NULL CHECK (role IN ('admin', 'recepcionista', 'odontologo')),
  password_hash         text NOT NULL,
  must_change_password  boolean NOT NULL DEFAULT true,
  totp_secret_enc       text,
  totp_enabled          boolean NOT NULL DEFAULT false,
  totp_last_step        bigint,
  failed_attempts       integer NOT NULL DEFAULT 0,
  locked_until          timestamptz,
  is_active             boolean NOT NULL DEFAULT true,
  last_login_at         timestamptz,
  password_changed_at   timestamptz NOT NULL DEFAULT now(),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_uq ON users (email);
CREATE TRIGGER users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- El token de sesión nunca se guarda en claro: solo su SHA-256.
CREATE TABLE sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash    text NOT NULL UNIQUE,
  csrf_token    text NOT NULL,
  mfa_verified  boolean NOT NULL DEFAULT false,
  ip            inet,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz
);
CREATE INDEX sessions_user_idx ON sessions (user_id) WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------
-- Leads (RF2, RF3, RF4, RF5, RF6)
-- ---------------------------------------------------------------------
CREATE TABLE leads (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name                 text CHECK (length(full_name) <= 120),
  phone                     text CHECK (phone ~ '^\+[0-9]{8,15}$'),
  email                     text CHECK (email = lower(email) AND length(email) <= 254),
  -- RUT: cifrado AES-256-GCM en la aplicación + índice ciego HMAC + pista enmascarada.
  rut_enc                   text,
  rut_hash                  text,
  rut_hint                  text,
  channel                   text NOT NULL CHECK (channel IN ('whatsapp', 'instagram', 'facebook', 'web')),
  campaign                  text CHECK (length(campaign) <= 200),
  source_detail             jsonb NOT NULL DEFAULT '{}'::jsonb,
  inquiry_reason            text CHECK (inquiry_reason IN
                              ('ortodoncia', 'evaluacion', 'limpieza', 'estetica', 'implantes', 'urgencia', 'otro')),
  status                    text NOT NULL DEFAULT 'nuevo'
                              CHECK (status IN ('nuevo', 'contactado', 'cita_agendada', 'perdido')),
  lost_reason               text CHECK (lost_reason IN
                              ('precio', 'no_responde', 'eligio_otra_clinica', 'fuera_de_cobertura', 'no_interesado', 'otro')),
  lost_note                 text CHECK (length(lost_note) <= 500),
  status_changed_at         timestamptz NOT NULL DEFAULT now(),
  assigned_to               uuid REFERENCES users (id) ON DELETE SET NULL,
  consent_at                timestamptz,
  consent_version           text,
  do_not_contact            boolean NOT NULL DEFAULT false,
  appointment_at            timestamptz,
  dentalink_patient_id      text,
  dentalink_appointment_id  text,
  dentalink_status          text CHECK (dentalink_status IN ('pendiente', 'sincronizado', 'error')),
  dentalink_error           text,
  dentalink_synced_at       timestamptz,
  first_inbound_at          timestamptz,
  first_response_at         timestamptz,
  anonymized_at             timestamptz,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT leads_lost_requires_reason CHECK (status <> 'perdido' OR lost_reason IS NOT NULL)
);
CREATE UNIQUE INDEX leads_phone_uq ON leads (phone) WHERE phone IS NOT NULL;
CREATE INDEX leads_email_idx ON leads (email) WHERE email IS NOT NULL;
CREATE INDEX leads_rut_hash_idx ON leads (rut_hash) WHERE rut_hash IS NOT NULL;
CREATE INDEX leads_status_idx ON leads (status, status_changed_at DESC);
CREATE INDEX leads_channel_created_idx ON leads (channel, created_at);
CREATE INDEX leads_created_idx ON leads (created_at);
CREATE TRIGGER leads_updated_at BEFORE UPDATE ON leads FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE lead_status_history (
  id           bigserial PRIMARY KEY,
  lead_id      uuid NOT NULL REFERENCES leads (id) ON DELETE CASCADE,
  from_status  text,
  to_status    text NOT NULL,
  lost_reason  text,
  note         text CHECK (length(note) <= 500),
  changed_by   uuid REFERENCES users (id) ON DELETE SET NULL,
  automatic    boolean NOT NULL DEFAULT false,
  changed_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX lead_status_history_lead_idx ON lead_status_history (lead_id, changed_at);
CREATE INDEX lead_status_history_to_idx ON lead_status_history (to_status, changed_at);

-- Identidades de contacto por canal (teléfono WhatsApp, PSID de Messenger, IGSID, correo web...).
CREATE TABLE contact_identities (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id       uuid NOT NULL REFERENCES leads (id) ON DELETE CASCADE,
  channel       text NOT NULL CHECK (channel IN ('whatsapp', 'instagram', 'facebook', 'web')),
  kind          text NOT NULL DEFAULT 'chat' CHECK (kind IN ('chat', 'form', 'email')),
  external_id   text NOT NULL,
  display_name  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel, external_id)
);
CREATE INDEX contact_identities_lead_idx ON contact_identities (lead_id);

-- ---------------------------------------------------------------------
-- Bandeja omnicanal (RF1)
-- ---------------------------------------------------------------------
CREATE TABLE conversations (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id               uuid NOT NULL REFERENCES leads (id) ON DELETE CASCADE,
  identity_id           uuid NOT NULL UNIQUE REFERENCES contact_identities (id) ON DELETE CASCADE,
  channel               text NOT NULL,
  last_message_at       timestamptz,
  last_message_preview  text,
  last_inbound_at       timestamptz,
  unread_count          integer NOT NULL DEFAULT 0,
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_last_idx ON conversations (last_message_at DESC NULLS LAST);
CREATE INDEX conversations_lead_idx ON conversations (lead_id);

-- payload (JSONB) reemplaza a MongoDB para metadatos variables de cada canal.
CREATE TABLE messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
  direction        text NOT NULL CHECK (direction IN ('in', 'out', 'system')),
  channel          text NOT NULL,
  external_id      text,
  content_type     text NOT NULL DEFAULT 'text',
  body             text NOT NULL CHECK (length(body) <= 8000),
  payload          jsonb NOT NULL DEFAULT '{}'::jsonb,
  status           text NOT NULL
                     CHECK (status IN ('received', 'sent', 'delivered', 'read', 'failed', 'simulated', 'note')),
  error            text,
  redacted         boolean NOT NULL DEFAULT false,
  sent_by          uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX messages_external_uq ON messages (channel, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX messages_conversation_idx ON messages (conversation_id, created_at);
CREATE INDEX messages_payload_gin ON messages USING gin (payload jsonb_path_ops);

-- Eventos de webhooks recibidos (ya redactados), para reintento e idempotencia.
CREATE TABLE webhook_events (
  id            bigserial PRIMARY KEY,
  source        text NOT NULL,
  payload       jsonb NOT NULL,
  payload_hash  text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processed', 'failed')),
  attempts      integer NOT NULL DEFAULT 0,
  last_error    text,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  UNIQUE (source, payload_hash)
);
CREATE INDEX webhook_events_pending_idx ON webhook_events (received_at) WHERE status = 'pending';

-- ---------------------------------------------------------------------
-- Seguimientos, notificaciones, respuestas rápidas (RF7, RF10)
-- ---------------------------------------------------------------------
CREATE TABLE followups (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id       uuid NOT NULL REFERENCES leads (id) ON DELETE CASCADE,
  assigned_to   uuid REFERENCES users (id) ON DELETE SET NULL,
  due_at        timestamptz NOT NULL,
  note          text NOT NULL CHECK (length(note) BETWEEN 1 AND 500),
  status        text NOT NULL DEFAULT 'pendiente' CHECK (status IN ('pendiente', 'completado', 'cancelado')),
  notified_at   timestamptz,
  completed_at  timestamptz,
  created_by    uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX followups_due_idx ON followups (due_at) WHERE status = 'pendiente';
CREATE INDEX followups_lead_idx ON followups (lead_id);

CREATE TABLE notifications (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  type        text NOT NULL,
  title       text NOT NULL,
  body        text,
  link        text,
  read_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);

CREATE TABLE quick_replies (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shortcut    text NOT NULL UNIQUE CHECK (shortcut ~ '^/[a-z0-9_-]{2,30}$'),
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
  body        text NOT NULL CHECK (length(body) BETWEEN 1 AND 2000),
  is_active   boolean NOT NULL DEFAULT true,
  created_by  uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER quick_replies_updated_at BEFORE UPDATE ON quick_replies FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------
-- Privacidad y consentimiento (RF6, Ley 19.628 / 21.719)
-- ---------------------------------------------------------------------
CREATE TABLE privacy_policies (
  version       text PRIMARY KEY CHECK (version ~ '^[0-9]+\.[0-9]+$'),
  title         text NOT NULL,
  body          text NOT NULL,
  body_hash     text NOT NULL,
  is_current    boolean NOT NULL DEFAULT false,
  published_at  timestamptz NOT NULL DEFAULT now(),
  published_by  uuid REFERENCES users (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX privacy_policies_current_uq ON privacy_policies (is_current) WHERE is_current;

-- Enlace de un solo uso para el formulario propio; solo se guarda el hash del token.
CREATE TABLE consent_requests (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id     uuid NOT NULL REFERENCES leads (id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_by  uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consent_requests_lead_idx ON consent_requests (lead_id);

CREATE TABLE consents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id         uuid NOT NULL REFERENCES leads (id) ON DELETE CASCADE,
  policy_version  text NOT NULL REFERENCES privacy_policies (version),
  policy_hash     text NOT NULL,
  medium          text NOT NULL CHECK (medium IN ('formulario_web_propio', 'presencial')),
  recorded_by     uuid REFERENCES users (id) ON DELETE SET NULL,
  ip              inet,
  user_agent      text,
  accepted_at     timestamptz NOT NULL DEFAULT now(),
  revoked_at      timestamptz,
  revoked_reason  text
);
CREATE INDEX consents_lead_idx ON consents (lead_id);

-- ---------------------------------------------------------------------
-- Cola de trabajos en PostgreSQL (reintentos Dentalink, webhooks)
-- ---------------------------------------------------------------------
CREATE TABLE jobs (
  id            bigserial PRIMARY KEY,
  type          text NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
  attempts      integer NOT NULL DEFAULT 0,
  max_attempts  integer NOT NULL DEFAULT 5,
  run_at        timestamptz NOT NULL DEFAULT now(),
  locked_at     timestamptz,
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_ready_idx ON jobs (run_at) WHERE status = 'pending';
CREATE TRIGGER jobs_updated_at BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------
-- Auditoría (RNF3): solo inserción + cadena de hashes (evidencia de manipulación)
-- ---------------------------------------------------------------------
CREATE TABLE audit_log (
  id           bigserial PRIMARY KEY,
  seq          bigint UNIQUE,
  occurred_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  user_id      uuid,
  user_email   text,
  action       text NOT NULL,
  entity_type  text,
  entity_id    text,
  ip           inet,
  user_agent   text,
  metadata     jsonb NOT NULL DEFAULT '{}'::jsonb,
  prev_hash    text,
  hash         text
);
CREATE INDEX audit_log_occurred_idx ON audit_log (occurred_at DESC);
CREATE INDEX audit_log_user_idx ON audit_log (user_id, occurred_at DESC);
CREATE INDEX audit_log_entity_idx ON audit_log (entity_type, entity_id);
CREATE INDEX audit_log_action_idx ON audit_log (action, occurred_at DESC);

CREATE FUNCTION audit_row_digest(r audit_log) RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(concat_ws('|',
    r.seq::text,
    coalesce(r.prev_hash, ''),
    to_char(r.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
    coalesce(r.user_id::text, ''),
    coalesce(r.user_email, ''),
    r.action,
    coalesce(r.entity_type, ''),
    coalesce(r.entity_id, ''),
    coalesce(host(r.ip), ''),
    coalesce(r.user_agent, ''),
    r.metadata::text
  ), 'UTF8')), 'hex')
$$;

CREATE FUNCTION audit_log_chain() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_seq  bigint;
  v_hash text;
BEGIN
  -- Serializa las inserciones para que la cadena sea lineal.
  PERFORM pg_advisory_xact_lock(72727002);
  SELECT seq, hash INTO v_seq, v_hash FROM audit_log WHERE seq IS NOT NULL ORDER BY seq DESC LIMIT 1;
  NEW.seq := coalesce(v_seq, 0) + 1;
  NEW.prev_hash := coalesce(v_hash, 'GENESIS');
  NEW.occurred_at := clock_timestamp();
  NEW.hash := audit_row_digest(NEW);
  RETURN NEW;
END $$;

CREATE FUNCTION audit_log_protect_rows() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Única excepción: purga de registros con más de 12 meses, explícitamente habilitada en la transacción.
  IF TG_OP = 'DELETE' AND current_setting('magnolia.audit_purge', true) = 'on'
     AND OLD.occurred_at < now() - interval '12 months' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'audit_log es de solo inserción (% bloqueado)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE FUNCTION audit_log_protect_truncate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log es de solo inserción (TRUNCATE bloqueado)' USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE TRIGGER audit_log_chain BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_chain();
CREATE TRIGGER audit_log_immutable BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_protect_rows();
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log FOR EACH STATEMENT EXECUTE FUNCTION audit_log_protect_truncate();

-- ---------------------------------------------------------------------
-- Mínimo privilegio: si existe el rol de aplicación (ver ops/postgres),
-- solo recibe DML; no puede alterar el esquema ni modificar la auditoría.
-- ---------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnolia_app') AND current_user <> 'magnolia_app' THEN
    GRANT USAGE ON SCHEMA public TO magnolia_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO magnolia_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO magnolia_app;
    REVOKE UPDATE, TRUNCATE ON audit_log FROM magnolia_app;
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON schema_migrations FROM magnolia_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO magnolia_app;
    ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO magnolia_app;
  END IF;
END $$;
