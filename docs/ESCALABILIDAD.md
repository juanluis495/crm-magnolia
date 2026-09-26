# Escalabilidad — CRM Magnolia

El sistema escala **horizontalmente usando solo PostgreSQL** (sin Redis, sin MongoDB, sin colas
externas). Todo el estado compartido vive en la base de datos, por lo que los procesos Node no
guardan estado y se pueden agregar o quitar en caliente.

## 1. Roles de proceso

Una misma imagen, tres modos (`PROCESS_ROLE`, o la bandera `--role=` al iniciar):

| Rol | Qué hace | Cómo escala |
|---|---|---|
| `web` | API REST + WebSocket (Socket.IO) + frontend | N réplicas detrás de Caddy |
| `worker` | Cola de trabajos + tareas programadas | N workers se reparten los trabajos |
| `all` | Ambos (valor por defecto) | Desarrollo o instalación pequeña en un solo proceso |

En `docker-compose.yml` (perfil `prod`):

```
                ┌──────────── Caddy (TLS, balanceo por DNS, afinidad por cookie) ────────────┐
                ▼                          ▼                          ▼
          app (web) #1              app (web) #2      …       app (web) #N
                │  LISTEN/NOTIFY           │                          │
                └──────────────┬───────────┴──────────────────────────┘
                               ▼
                          PostgreSQL  ◄──── worker #1 … worker #M  (cola SKIP LOCKED + arriendos)
                               ▲
                     migrate (una vez, antes de todo)
```

```bash
docker compose --profile prod up -d --build
```
```bash
docker compose --profile prod up -d --scale app=3 --scale worker=2
```

O con variables en `.env`: `WEB_REPLICAS=3`, `WORKER_REPLICAS=2`.

- **`migrate`** es un servicio de una sola ejecución: aplica migraciones y el seed idempotente, y
  termina. `app` y `worker` esperan a que finalice con éxito, así varias réplicas nunca migran al
  mismo tiempo. Además, el migrador toma un candado consultivo, por si se ejecuta a mano.
- **Caddy** descubre las réplicas de `app` por el DNS de Docker cada 5 s (`dynamic a`). Al
  escalar, las nuevas réplicas entran al balanceo sin reiniciar nada. Si una réplica no responde,
  reintenta en otra (`lb_try_duration`).
- **Afinidad por cookie** (`magnolia_lb`): solo importa si un navegador no puede abrir WebSocket y
  cae a *long-polling*, que exige que un mismo cliente llegue siempre a la misma réplica.

En desarrollo se puede probar lo mismo sin Docker, en dos terminales:

```bash
npm run dev:web -w backend
```
```bash
npm run dev:worker -w backend
```

## 2. Qué hace posible escalar

### Tiempo real entre réplicas: bus LISTEN/NOTIFY
Un evento generado en cualquier proceso (por ejemplo, un worker que procesó un webhook) se publica
con `pg_notify('magnolia_realtime', …)`. Cada réplica web lo escucha con una conexión dedicada y lo
reenvía a sus sockets, según sala y permisos (`inbox`, `leads`, `leads:derived`, `user:<id>`,
`session:<id>`). Así funcionan:
- Mensajes nuevos, cambios de estado y notificaciones, sin importar la réplica del usuario.
- **Cierre de sesión remoto**: al desactivar un usuario o reiniciar su 2FA, se cortan sus sockets
  en todas las réplicas.

Los mensajes de más de ~7,9 KB (límite de NOTIFY: 8 KB) se guardan en la tabla UNLOGGED
`realtime_payloads`, y por NOTIFY viaja solo su id. `src/realtime/bus.ts` reconecta con retroceso
exponencial si se cae la conexión de escucha.

### Cola de trabajos distribuida
- `SELECT … FOR UPDATE SKIP LOCKED`: N workers × `JOB_CONCURRENCY` carriles toman trabajos
  distintos, sin bloquearse entre sí.
- Un trigger emite `NOTIFY magnolia_jobs` al encolar, y los workers despiertan de inmediato (sin
  esperar el sondeo de 3 s).
- Reintentos con retroceso exponencial (30 s, 60 s, 120 s…), máximo 5 intentos.
- Un trabajo que queda en `running` más de 10 minutos (worker caído) vuelve a `pending`.
- Pasan por la cola: **webhooks de Meta** (la API responde 200 a Meta al instante y el
  procesamiento es asíncrono), **descarga de adjuntos**, **derivaciones a Dentalink** y **correos**.

### Tareas programadas únicas: arriendos
`scheduler_leases` garantiza que las tareas periódicas (sellado de auditoría, recordatorios,
mantención, retención, borrado en S3) se ejecuten **en un solo worker a la vez**. Si ese worker
muere, otro retoma la tarea al vencer el arriendo. No usa `pg_advisory_lock` de sesión, por lo que
funciona detrás de PgBouncer.

| Tarea | Frecuencia |
|---|---|
| Cola de trabajos (todos los workers) | inmediata por NOTIFY + sondeo cada 3 s |
| Sellado de la cadena de auditoría | cada 2 s |
| Recordatorios de seguimientos vencidos | cada 30 s |
| Borrado de adjuntos en S3 | cada minuto |
| Mantención (sesiones, enlaces, eventos, trabajos colgados, límites de tasa) | cada hora |
| Retención (leads perdidos > 12 meses, adjuntos, auditoría antigua) | cada 6 h |

### Límites de intentos compartidos
Los límites críticos para la seguridad (login, 2FA y formularios públicos) usan la tabla UNLOGGED
`rate_limits`, con un UPSERT atómico. Así, el bloqueo es el mismo aunque el atacante reparta sus
intentos entre réplicas. Los límites gruesos (API general y webhooks) son por réplica: con N
réplicas, el límite efectivo es N veces el configurado, lo que sigue siendo razonable.

### Auditoría sin cuello de botella
Insertar en `audit_log` ya no toma un candado global: cada fila entra "sin sellar" (`seq` NULL).
La tarea de sellado (`audit_seal()`, SECURITY DEFINER) le asigna `seq`, `prev_hash` y `hash` en
orden, por lotes. *Verificar integridad* sella lo pendiente antes de verificar y hace todo el
cálculo en SQL, en una sola consulta. La tabla sigue siendo de solo inserción: el trigger solo
permite la actualización de sellado, una vez y sin cambiar el contenido.

### Paginación por cursor (keyset)
La bandeja, los mensajes y la auditoría paginan con `(fecha, id) < cursor`, con índices
compuestos. El costo de cada página es constante aunque haya millones de filas (sin `OFFSET` ni
`COUNT(*)`). El cursor conserva la fecha con precisión de microsegundos, para no saltar filas
creadas en el mismo milisegundo.

### Adjuntos
- `MEDIA_STORAGE=postgres` (por defecto): los archivos se guardan cifrados (AES-256-GCM) en
  `media_blobs`, sin servicios extra.
- `MEDIA_STORAGE=s3`: sirve con cualquier almacenamiento compatible con S3. **Cloudflare R2** no
  cobra egreso; también sirven Backblaze B2, AWS S3 o MinIO. Se configura con `S3_ENDPOINT`,
  `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` y `S3_FORCE_PATH_STYLE`.
  Los objetos se suben ya cifrados por la aplicación: el proveedor nunca ve el contenido.
- Se puede cambiar de `postgres` a `s3` en cualquier momento: cada archivo recuerda dónde está
  guardado, así que los antiguos se siguen leyendo desde PostgreSQL y los nuevos van a S3.
- Recomendado cuando los adjuntos superen unos pocos GB, porque además reduce el tamaño de los
  respaldos de la base.

## 3. Conexiones a PostgreSQL y PgBouncer

Cada proceso abre como máximo `DATABASE_POOL_MAX` conexiones (10 por defecto), más 1 dedicada a
LISTEN. Con 2 web + 1 worker se usan unas 35 conexiones; el compose fija `max_connections=200`.

Con muchas réplicas (más de 10 procesos), conviene poner **PgBouncer en modo transacción** entre
la aplicación y PostgreSQL:

| Variable | Apunta a | Por qué |
|---|---|---|
| `DATABASE_URL` | PgBouncer | Consultas normales (compatibles con modo transacción) |
| `REALTIME_DATABASE_URL` | PostgreSQL directo | `LISTEN` necesita una sesión persistente |
| `MIGRATION_DATABASE_URL` | PostgreSQL directo | El migrador usa un candado consultivo de sesión |

`pgbouncer.ini` mínimo:

```ini
[pgbouncer]
pool_mode = transaction
max_client_conn = 1000
default_pool_size = 20
; node-postgres envía statement_timeout al conectar; PgBouncer debe ignorarlo.
ignore_startup_parameters = extra_float_digits,statement_timeout
```

Como PgBouncer ignora el `statement_timeout` del cliente, hay que fijarlo en el rol:

```sql
ALTER ROLE magnolia_app SET statement_timeout = '15s';
```

Ya es compatible con el modo transacción:
- Sin `pg_advisory_lock` de sesión: los arriendos son filas y el sellado usa
  `pg_advisory_xact_lock`.
- `SET LOCAL` solo dentro de transacciones.
- Sin sentencias preparadas con nombre.

## 4. Siguientes pasos cuando el volumen lo justifique

| Señal | Acción |
|---|---|
| CPU de PostgreSQL alta por lecturas del tablero/métricas | Réplica de lectura con streaming para el dashboard |
| `messages` o `audit_log` con decenas de millones de filas | Particionar por mes (`PARTITION BY RANGE (created_at)`). La cadena de auditoría usa `seq`, no depende de la partición |
| Adjuntos > algunos GB | `MEDIA_STORAGE=s3` (R2) |
| Muchas réplicas / conexiones | PgBouncer (sección 3) |
| Varios servidores | Mismo compose por servidor + PostgreSQL gestionado; Caddy o el balanceador del proveedor delante. No requiere cambios de código: el estado ya es compartido |

Para el volumen de una clínica (cientos a miles de leads al mes), una instalación de 2 réplicas
web + 1 worker en un VPS de 2 vCPU / 4 GB tiene margen de sobra. Incluso un solo proceso `all`
funciona bien.

## 5. Cómo se verifica

`backend/tests/integration/scalability.test.ts` levanta **dos réplicas web reales** conectadas
por el bus y comprueba:
- Que un evento emitido en una réplica llega a los sockets de la otra, incluidos los mensajes
  grandes.
- Que las salas por permiso se respetan entre réplicas.
- Que `disconnectUser` corta los sockets en ambas réplicas.
- La cola distribuida: 40 trabajos × 3 workers, sin duplicados.
- Los arriendos exclusivos, el límite de intentos compartido y el sellado asíncrono de la
  auditoría.
