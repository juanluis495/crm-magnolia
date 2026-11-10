-- =====================================================================
-- Inversión publicitaria e ingresos por paciente: base para CPA y ROAS
-- en el dashboard de métricas.
--   CPA  = inversión / citas agendadas de las campañas con inversión
--   ROAS = ingresos (monto de tratamiento) / inversión
-- Montos en pesos chilenos (enteros, sin decimales).
-- =====================================================================

-- Monto del tratamiento aceptado o pagado por el paciente (lo registra recepción).
ALTER TABLE leads
  ADD COLUMN treatment_amount integer CHECK (treatment_amount BETWEEN 0 AND 1000000000);

-- Inversión mensual por campaña (ingreso manual del administrador). La campaña se
-- compara con leads.campaign sin distinguir mayúsculas ni espacios en los extremos.
CREATE TABLE ad_spend (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  month       date NOT NULL CHECK (month = date_trunc('month', month)::date),
  campaign    text NOT NULL CHECK (length(campaign) BETWEEN 1 AND 200),
  amount      integer NOT NULL CHECK (amount BETWEEN 0 AND 1000000000),
  created_by  uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ad_spend_month_campaign_idx ON ad_spend (month, lower(btrim(campaign)));
CREATE TRIGGER ad_spend_updated_at BEFORE UPDATE ON ad_spend FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE INDEX leads_campaign_key_idx ON leads (lower(btrim(campaign))) WHERE campaign IS NOT NULL;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'magnolia_app') AND current_user <> 'magnolia_app' THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON ad_spend TO magnolia_app;
  END IF;
END $$;
