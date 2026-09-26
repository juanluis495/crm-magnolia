#!/bin/sh
# Respaldo cifrado de PostgreSQL (RNF7: diario, RPO 24 h).
#   pg_dump (formato custom) -> GnuPG simétrico AES-256 (con verificación de integridad MDC) -> /backups
# Uso:
#   backup.sh          bucle: un respaldo cada BACKUP_INTERVAL_SECONDS (por defecto 24 h)
#   backup.sh once     un solo respaldo
set -eu
set -o pipefail

: "${BACKUP_PASSPHRASE:?Falta BACKUP_PASSPHRASE}"
INTERVAL="${BACKUP_INTERVAL_SECONDS:-86400}"
RETENTION="${BACKUP_RETENTION_DAYS:-30}"
DIR="${BACKUP_DIR:-/backups}"

run_backup() {
  ts="$(date -u +%Y%m%dT%H%M%SZ)"
  out="$DIR/magnolia-$ts.dump.gpg"
  # Se conservan dueños y GRANT: al restaurar, el rol de aplicación mantiene exactamente sus permisos mínimos.
  pg_dump --format=custom \
    | gpg --batch --yes --pinentry-mode loopback --symmetric --cipher-algo AES256 \
          --s2k-digest-algo SHA512 --s2k-count 65011712 --passphrase-fd 3 -o "$out.tmp" 3<<EOF
$BACKUP_PASSPHRASE
EOF
  mv "$out.tmp" "$out"
  sha256sum "$out" > "$out.sha256"
  find "$DIR" -name 'magnolia-*.dump.gpg*' -mtime +"$RETENTION" -delete
  echo "$(date -u +%FT%TZ) Respaldo creado: $out ($(du -h "$out" | cut -f1))"
}

if [ "${1:-}" = "once" ]; then
  run_backup
  exit 0
fi

while true; do
  run_backup || echo "$(date -u +%FT%TZ) ERROR: el respaldo falló" >&2
  sleep "$INTERVAL"
done
