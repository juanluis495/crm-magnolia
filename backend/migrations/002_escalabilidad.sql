-- =====================================================================
-- 002 - Escalabilidad horizontal y adjuntos multimedia
-- Todo sigue en PostgreSQL: bus de eventos en tiempo real (LISTEN/NOTIFY),
-- límites de tasa compartidos, arrendamientos del planificador, sellado
-- asíncrono de la auditoría y almacenamiento cifrado de adjuntos.
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1) Auditoría: sellado ASÍNCRONO de la cadena de hashes.
--    Antes cada inserción tomaba un candado global (cuello de botella con
--    muchas instancias). Ahora la inserción es concurrente y sin candados;
--    un proceso de fondo asigna seq/prev_hash/hash en lotes, en orden.
-- ---------------------------------------------------------------------
DROP TRIGGER audit_log_chain ON audit_log;
DROP FUNCTION audit_log_chain();

CREATE FUNCTION audit_log_before_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Nadie puede insertar un registro "ya sellado" ni con fecha arbitraria.
  NEW.occurred_at := clock_timestamp();
  NEW.seq := NULL;
  NEW.prev_hash := NULL;
  NEW.hash := NULL;
  RETURN NEW;
END $$;

CREATE TRIGGER audit_log_insert BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION audit_log_before_insert();
CREATE INDEX audit_log_unsealed_idx ON audit_log (id) WHERE seq IS NULL;

CREATE OR REPLACE FUNCTION audit_log_protect_rows() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Sellado: solo desde audit_seal(), una sola vez por fila y sin tocar el contenido.
  IF TG_OP = 'UPDATE' AND current_setting('magnolia.audit_seal', true) = 'on' AND OLD.seq IS NULL
     AND (NEW.id, NEW.occurred_at, NEW.user_id, NEW.user_email, NEW.action, NEW.entity_type,
          NEW.entity_id, NEW.ip, NEW.user_agent, NEW.metadata)
         IS NOT DISTINCT FROM
         (OLD.id, OLD.occurred_at, OLD.user_id, OLD.user_email, OLD.action, OLD.entity_type,
          OLD.entity_id, OLD.ip, OLD.user_agent, OLD.metadata) THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND current_setting('magnolia.audit_purge', true) = 'on'
     AND OLD.occurred_at < now() - interval '12 months' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'audit_log es de solo inserción (% bloqueado)', TG_OP USING ERRCODE = 'insufficient_privilege';
END $$;

-- SECURITY DEFINER: el rol de aplicación solo puede EJECUTAR el sellado; sigue sin permiso UPDATE sobre la tabla.
CREATE FUNCTION audit_seal(p_limit integer DEFAULT 1000) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  v_seq  bigint;
  v_hash text;
  r      audit_log;
  n      integer := 0;
BEGIN
  -- Solo compiten los selladores (no las inserciones); candado de transacción => compatible con PgBouncer.
  PERFORM pg_advisory_xact_lock(72727002);
  PERFORM set_config('magnolia.audit_seal', 'on', true);
  SELECT seq, hash INTO v_seq, v_hash FROM audit_log WHERE seq IS NOT NULL ORDER BY seq DESC LIMIT 1;
  v_seq := coalesce(v_seq, 0);
  v_hash := coalesce(v_hash, 'GENESIS');
  FOR r IN SELECT * FROM audit_log WHERE seq IS NULL ORDER BY id LIMIT p_limit FOR UPDATE LOOP
    r.seq := v_seq + 1;
    r.prev_hash := v_hash;
    r.hash := audit_row_digest(r);
    UPDATE audit_log SET seq = r.seq, prev_hash = r.prev_hash, hash = r.hash WHERE id = r.id;
    v_seq := r.seq;
    v_hash := r.hash;
    n := n + 1;
  END LOOP;
  PERFORM set_config('magnolia.audit_seal', 'off', true);
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION audit_seal(integer) FROM PUBLIC;

-- ---------------------------------------------------------------------
-- 2) Estado compartido entre instancias (sin Redis)
-- ---------------------------------------------------------------------
-- Límites de tasa de endpoints sensibles (login, 2FA, formularios públicos). UNLOGGED: sin WAL, datos efímeros.
CREATE UNLOGGED TABLE rate_limits (
  key       text PRIMARY KEY,
  hits      integer NOT NULL,
  reset_at  timestamptz NOT NULL
);
CREATE INDEX rate_limits_reset_idx ON rate_limits (reset_at);

-- Arrendamientos: garantizan que cada tarea programada corra en una sola instancia.
-- (Reemplaza candados de sesión, incompatibles con PgBouncer en modo transacción.)
CREATE TABLE scheduler_leases (
  name        text PRIMARY KEY,
  holder      text NOT NULL,
  expires_at  timestamptz NOT NULL
);

-- Eventos en tiempo real que superan el límite de 8000 bytes de NOTIFY.
CREATE UNLOGGED TABLE realtime_payloads (
  id          bigserial PRIMARY KEY,
  payload     jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Despertar inmediato de los workers al encolar un trabajo (entregado al confirmar la transacción).
CREATE FUNCTION jobs_notify() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('magnolia_jobs', NEW.type);
  RETURN NEW;
END $$;
CREATE TRIGGER jobs_notify AFTER INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION jobs_notify();

-- ---------------------------------------------------------------------
-- 3) Adjuntos multimedia (fotos, audios, documentos de WhatsApp/Meta)
--    Metadatos y contenido separados: los listados nunca cargan binarios.
--    El contenido se guarda CIFRADO (AES-256-GCM) tanto en PostgreSQL como en S3.
-- ---------------------------------------------------------------------
CREATE TABLE media_files (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id    uuid NOT NULL REFERENCES messages (id) ON DELETE CASCADE,
  storage       text NOT NULL CHECK (storage IN ('postgres', 's3')),
  object_key    text,
  content_type  text NOT NULL,
  size_bytes    integer NOT NULL CHECK (size_bytes >= 0),
  sha256        text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX media_files_message_idx ON media_files (message_id);
CREATE INDEX media_files_created_idx ON media_files (created_at);

CREATE TABLE media_blobs (
  media_id  uuid PRIMARY KEY REFERENCES media_files (id) ON DELETE CASCADE,
  data      bytea NOT NULL
);
-- El contenido ya viene cifrado (no comprime): se evita gastar CPU en compresión TOAST.
ALTER TABLE media_blobs ALTER COLUMN data SET STORAGE EXTERNAL;

-- Bandeja de salida para borrar objetos de S3 cuando se elimina un adjunto
-- (incluidas eliminaciones en cascada por anonimización o retención).
CREATE TABLE media_deletions (
  id          bigserial PRIMARY KEY,
  object_key  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION media_files_after_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.storage = 's3' AND OLD.object_key IS NOT NULL THEN
    INSERT INTO media_deletions (object_key) VALUES (OLD.object_key);
  END IF;
  RETURN OLD;
END $$;
CREATE TRIGGER media_files_after_delete AFTER DELETE ON media_files FOR EACH ROW EXECUTE FUNCTION media_files_after_delete();

-- ---------------------------------------------------------------------
-- 4) Índices para paginación por cursor (keyset) y consultas frecuentes
-- ---------------------------------------------------------------------
DROP INDEX conversations_last_idx;
CREATE INDEX conversations_last_idx ON conversations (last_message_at DESC NULLS LAST, id DESC);
DROP INDEX messages_conversation_idx;
CREATE INDEX messages_conversation_idx ON messages (conversation_id, created_at DESC, id DESC);
CREATE INDEX leads_updated_idx ON leads (updated_at DESC);
CREATE INDEX lead_status_history_cita_idx ON lead_status_history (lead_id) WHERE to_status = 'cita_agendada';
CREATE INDEX notifications_unread_idx ON notifications (user_id) WHERE read_at IS NULL;
CREATE INDEX jobs_running_idx ON jobs (locked_at) WHERE status = 'running';

-- ---------------------------------------------------------------------
-- 5) Permisos de mínimo privilegio para las nuevas tablas y funciones
-- ---------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnolia_app') AND current_user <> 'magnolia_app' THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limits, scheduler_leases, realtime_payloads,
          media_files, media_blobs, media_deletions TO magnolia_app;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO magnolia_app;
    GRANT EXECUTE ON FUNCTION audit_seal(integer) TO magnolia_app;
  END IF;
END $$;
