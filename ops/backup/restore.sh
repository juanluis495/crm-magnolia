#!/bin/sh
# Restauración de un respaldo cifrado (RNF7: RTO 4 h). ¡Reemplaza los datos actuales!
#   docker compose --profile prod run --rm --entrypoint restore.sh backup /backups/magnolia-XXXX.dump.gpg
set -eu
set -o pipefail

file="${1:?Indica el archivo de respaldo}"
: "${BACKUP_PASSPHRASE:?Falta BACKUP_PASSPHRASE}"

if [ -f "$file.sha256" ]; then
  sha256sum -c "$file.sha256"
fi

echo "Restaurando $file en la base $PGDATABASE (los datos actuales serán reemplazados)..."
gpg --batch --pinentry-mode loopback --passphrase-fd 3 -d "$file" 3<<EOF | pg_restore --clean --if-exists --single-transaction -d "$PGDATABASE"
$BACKUP_PASSPHRASE
EOF
echo "Restauración completada. Verifica la integridad de la auditoría desde la aplicación (Auditoría > Verificar integridad)."
