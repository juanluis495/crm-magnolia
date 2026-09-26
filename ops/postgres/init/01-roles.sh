#!/bin/bash
# Se ejecuta una sola vez, al crear el volumen de datos.
# Crea dos roles con mínimo privilegio:
#   magnolia_owner -> dueño del esquema, ejecuta migraciones
#   magnolia_app   -> usado por la aplicación: solo SELECT/INSERT/UPDATE/DELETE
#                     (no puede alterar tablas ni modificar la auditoría)
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v owner_pw="$MAGNOLIA_OWNER_PASSWORD" \
  -v app_pw="$MAGNOLIA_APP_PASSWORD" \
  -v db="$POSTGRES_DB" <<'EOSQL'
CREATE ROLE magnolia_owner LOGIN PASSWORD :'owner_pw';
CREATE ROLE magnolia_app LOGIN PASSWORD :'app_pw' CONNECTION LIMIT 50;
ALTER DATABASE :"db" OWNER TO magnolia_owner;
ALTER SCHEMA public OWNER TO magnolia_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db" TO magnolia_owner, magnolia_app;
GRANT USAGE ON SCHEMA public TO magnolia_app;
EOSQL
