# CRM Magnolia — Captación omnicanal para Odontología Magnolia

Sistema web que centraliza los leads que llegan por **WhatsApp, Instagram, Facebook y el sitio web**
en una bandeja única, los etiqueta por canal y campaña, gestiona su seguimiento hasta la cita,
registra el **consentimiento y el RUT en un formulario propio cifrado**, deriva paciente y cita a
**Dentalink** vía API REST y mide la conversión por canal. Cumple Ley 19.628 / 21.719, Ley 20.584
y buenas prácticas ISO/IEC 27001 y OWASP.

> **Persistencia 100% PostgreSQL** (por costos): sin MongoDB ni Redis. Los datos variables de
> mensajes y webhooks usan JSONB; las sesiones, la cola de trabajos, el bus de tiempo real entre
> réplicas (LISTEN/NOTIFY), los límites de intentos y los adjuntos cifrados también viven en
> PostgreSQL. **Escala horizontalmente** (N réplicas web + M workers) sin agregar servicios:
> ver [docs/ESCALABILIDAD.md](docs/ESCALABILIDAD.md).

## Funcionalidades (trazabilidad con el informe)

| Req. | Historia | Implementación |
|---|---|---|
| RF1 Omnicanalidad | HU01, HU02 | Bandeja única en tiempo real (WebSocket); respuesta por el canal original (WhatsApp Cloud API, Messenger, Instagram, correo); fotos, audios, videos y PDF que envían los pacientes se descargan, verifican y guardan cifrados |
| RF2 Captura automática | HU04 | Webhooks de Meta (mensajes y Lead Ads) y formulario web → lead creado/actualizado sin digitación; deduplicación por teléfono/correo |
| RF3 Trazabilidad | HU05 | Canal + campaña automáticos (referral de anuncios Click-to-WhatsApp/Messenger, `campaign_name` de Lead Ads, UTM web) |
| RF4 Estados | HU06 | Tablero Kanban (arrastrar y soltar), historial con usuario/fecha, motivo obligatorio al marcar "Perdido" |
| RF5 Dentalink | HU09 | Crea paciente (o reutiliza por RUT) y cita; guarda IDs; reintentos automáticos con retroceso exponencial |
| RF6 Consentimiento y RUT | HU10 | Enlace seguro de un solo uso; versión/fecha/medio del consentimiento; RUT cifrado AES-256-GCM |
| RF7 Seguimientos | HU07 | Recordatorios con notificación en el sistema al vencer |
| RF8 Dashboard | HU14 | Leads por canal, conversión a cita, tiempo de primera respuesta, motivos de pérdida, campañas |
| RF9 Usuarios y roles | HU11 | Administrador / Recepcionista / Odontólogo (RBAC mínimo privilegio) |
| RF10 Respuestas rápidas | HU03 | Escribir `/precio` en la bandeja inserta la plantilla |
| — | HU08 | Odontólogo: historial cronológico del lead derivado (solo lectura) |
| RNF1–RNF3 | HU12, HU13 | 2FA obligatorio, bloqueo tras 5 intentos, auditoría inmutable con cadena de hashes — ver [docs/SEGURIDAD.md](docs/SEGURIDAD.md) |
| RNF7 | — | Respaldo diario cifrado (GnuPG AES-256) con retención y script de restauración |
| RNF5 Disponibilidad, RNF6 Rendimiento | — | Réplicas web + workers sin estado (una réplica caída no interrumpe el servicio), bus LISTEN/NOTIFY (el worker despierta al instante, sin esperar un sondeo), cola SKIP LOCKED, paginación por cursor — ver [docs/ESCALABILIDAD.md](docs/ESCALABILIDAD.md) |
| RNF9 | — | 112 pruebas automatizadas, **88% de cobertura** de líneas en el backend (umbral 70%) |

## Arquitectura

```
 WhatsApp Cloud API ─┐
 Messenger / IG ─────┼─ webhooks firmados (HMAC) ─┐
 Lead Ads ───────────┘                            │
 Sitio web (formulario) ── POST /api/public ──────┤
                                                  ▼
 Navegador (React) ◄── HTTPS + WebSocket ──► Caddy (TLS, balanceo) ──► app (web) × N ──┐
   recepción, admin,                                                  API + socket.io   │ LISTEN/NOTIFY
   odontólogo, paciente                                                                 ▼
   (formulario seguro)                                  worker × M ◄──────────────► PostgreSQL
                                                        cola de trabajos,           (datos, JSONB, sesiones,
                                                        tareas programadas           cola, auditoría, adjuntos)
                                                          │
                                                          ├──► Dentalink API REST
                                                          └──► Meta Graph API / SMTP / S3 (opcional)
```

En desarrollo, un solo proceso (`PROCESS_ROLE=all`) cumple ambos papeles.

| Capa | Tecnología |
|---|---|
| Frontend | React 19, Vite, Tailwind CSS 4, TanStack Query, dnd-kit, Recharts, socket.io-client |
| Backend | Node.js 22+, TypeScript, Express 5, zod, pg, socket.io, Argon2id, pino |
| Base de datos | PostgreSQL 17 (sin extensiones) |
| Infraestructura | Docker Compose, Caddy (HTTPS automático), contenedor de respaldos |

```
backend/
  migrations/          esquema SQL (tablas, triggers de auditoría, permisos)
  src/config           configuración validada al arranque
  src/lib              cifrado, RUT, TOTP, contraseñas, redacción de datos sensibles
  src/middleware       autenticación, CSRF, límites de tasa, errores
  src/modules          auth, users, leads, conversations, channels, webhooks, media, consent,
                       dentalink, followups, dashboard, privacy, audit, quickReplies, simulator
  src/jobs             cola de trabajos, arriendos y tareas programadas (PostgreSQL)
  src/realtime         WebSocket + bus LISTEN/NOTIFY entre réplicas
  src/scripts          check-integrations, reset-2fa
  tests/               pruebas unitarias y de integración (base aislada magnolia_test)
frontend/src/
  auth/ layout/ pages/ components/ lib/ realtime/
ops/                   init de PostgreSQL, Caddy, respaldos, formulario web de ejemplo
docs/SEGURIDAD.md      controles de seguridad y privacidad
docs/ESCALABILIDAD.md  réplicas, workers, PgBouncer, S3/R2, siguientes pasos
docs/Manual_de_uso_CRM_Magnolia.pdf  manual de procedimientos para el personal (fuente editable en docs/manual/)
```

## Solo verlo (Windows)

Con Docker Desktop abierto, haz doble clic en **`ver-crm.cmd`**. Inicia la base de datos, compila
si hace falta y abre http://localhost:3000. Para detenerlo, cierra la ventana negra.

## Puesta en marcha (desarrollo)

Requisitos: **Node.js 22+** y **Docker Desktop**.

```bash
npm install
```
```bash
npm run setup
```
Genera `.env` con secretos aleatorios (claves AES/HMAC, contraseñas de BD y del admin inicial).
Si el puerto 5432 está ocupado, cambia `POSTGRES_PORT` y el puerto en las URLs de `.env`.

```bash
npm run db:up
```
```bash
npm run migrate
```
```bash
npm run seed:demo
```
`seed:demo` carga la política de privacidad, respuestas rápidas, el administrador inicial y datos de
demostración (36 leads, usuarios de recepción y odontología; sus contraseñas temporales se muestran
en la consola). Para una instalación limpia usa `npm run seed`.

En dos terminales:
```bash
npm run dev:backend
```
```bash
npm run dev:frontend
```

Abre http://localhost:5173 e ingresa con `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` de tu `.env`.
En el primer ingreso se exige **configurar la verificación en dos pasos** (Google/Microsoft
Authenticator) y **cambiar la contraseña**.

**Modo sandbox.** Con `CHANNELS_MODE=sandbox` y `DENTALINK_MODE=mock` no se contacta a Meta ni a
Dentalink: los envíos quedan como "simulados" y Dentalink se emula. El menú **Simulador** permite
generar mensajes entrantes con el formato real de los webhooks (incluido el caso de un paciente
que envía su RUT por WhatsApp, que el sistema oculta, y el de una foto adjunta).

Para probar el modo escalado sin Docker (proceso web y worker separados), en lugar de
`dev:backend` usa dos terminales:
```bash
npm run dev:web -w backend
```
```bash
npm run dev:worker -w backend
```

## Pruebas

```bash
npm test
```
```bash
npm run test:coverage
```
Las pruebas crean y destruyen la base `magnolia_test` (necesitan `TEST_ADMIN_DATABASE_URL`, que
`npm run setup` ya deja configurada). Cubren autenticación y 2FA, bloqueo, CSRF, RBAC, webhooks
firmados, idempotencia, redacción de RUT, consentimiento, Dentalink con reintentos, auditoría
inmutable, derechos del titular, retención, métricas, adjuntos (anti-SSRF, tipos, cifrado,
retención), paginación por cursor, contratos de las APIs de Meta y Dentalink, y **escalabilidad**
(dos réplicas web reales intercambiando eventos por el bus, cola con 3 workers concurrentes,
arriendos y límites compartidos).

## Producción

1. Servidor con Docker y un dominio (p. ej. `crm.odontologiamagnolia.cl`) apuntando a él.
2. `npm run setup` en el servidor (o copia un `.env` generado de forma segura) y ajusta:
   - `DOMAIN`, `CHANNELS_MODE=live`, credenciales de Meta, `DENTALINK_MODE=live` y su token.
   - `WEB_FORM_ALLOWED_ORIGINS` (sitio de la clínica) y SMTP.
   - Los datos del responsable para la política de privacidad: `CLINIC_LEGAL_NAME`,
     `CLINIC_RUT`, `CLINIC_ADDRESS` y `PRIVACY_CONTACT_EMAIL`.
3. Verifica las credenciales **antes** de abrir el sistema. Esta verificación solo hace lecturas;
   no envía mensajes ni crea pacientes:
   ```bash
   npm run check:integrations
   ```
   Comprueba PostgreSQL, el número de WhatsApp, la página e Instagram, Dentalink (sucursal, sillón
   y estado configurados), SMTP y el bucket S3. Termina con código 1 si algo falla. En un servidor
   que solo tiene Docker, ejecútala dentro de la imagen:
   ```bash
   docker compose --profile prod run --rm app node dist/scripts/check-integrations.js
   ```
4. Levanta todo:
   ```bash
   docker compose --profile prod up -d --build
   ```
   Servicios:
   - `db`: solo red interna.
   - `migrate`: migraciones y datos base; se ejecuta una vez y termina.
   - `app`: API + frontend, 2 réplicas; contenedor de solo lectura, usuario no root.
   - `worker`: cola de trabajos y tareas programadas.
   - `caddy`: HTTPS automático y balanceo; es el único servicio expuesto.
   - `backup`: respaldo diario cifrado.

   Para escalar: `docker compose --profile prod up -d --scale app=3 --scale worker=2` (detalles en
   [docs/ESCALABILIDAD.md](docs/ESCALABILIDAD.md)).
5. **Política de privacidad**: el sistema publica una plantilla v1.1 conforme a la Ley 21.719
   con los datos del punto 2. Hazla revisar por un abogado y publica la versión aprobada en
   *Privacidad → Nueva versión*.

El backend **se niega a iniciar** en producción si detecta una configuración insegura (cookies no
seguras, URL sin HTTPS, simulador activo, webhooks sin secreto).

### Adjuntos de los pacientes
Las fotos, audios, videos y PDF que llegan por WhatsApp, Instagram o Messenger se descargan en
segundo plano. Luego se verifica su tipo real, se cifran (AES-256-GCM) y se muestran en la bandeja.

| Variable | Por defecto | Uso |
|---|---|---|
| `MEDIA_STORAGE` | `postgres` | `postgres` (sin servicios extra) o `s3` (Cloudflare R2, Backblaze B2, AWS S3, MinIO) |
| `MEDIA_MAX_BYTES` | 10 MB | Tamaño máximo por archivo |
| `MEDIA_RETENTION_DAYS` | 90 | Días que se conservan los adjuntos (0 = sin límite) |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_FORCE_PATH_STYLE` | — | Solo con `MEDIA_STORAGE=s3` |

### Integración con Meta (WhatsApp, Instagram, Facebook)
1. En Meta for Developers crea una app tipo *Business* y agrega **WhatsApp**, **Messenger** e
   **Instagram**; conecta la página de Facebook y la cuenta de Instagram de la clínica.
2. URL de devolución de llamada del webhook: `https://<DOMAIN>/api/webhooks/meta`, con el token de
   verificación `META_VERIFY_TOKEN`. Suscribe los campos `messages` (WhatsApp), `messages` /
   `messaging_referrals` (página e Instagram) y `leadgen` (página).
3. Configura `META_APP_SECRET` (firma HMAC de los webhooks), `META_PAGE_ACCESS_TOKEN`,
   `WHATSAPP_PHONE_NUMBER_ID` y `WHATSAPP_ACCESS_TOKEN` (token de usuario del sistema).
4. Para iniciar conversaciones con leads de formularios, crea y aprueba una plantilla de WhatsApp y
   defínela en `WHATSAPP_FIRST_CONTACT_TEMPLATE`.
5. **Formularios Lead Ads: pide solo nombre, teléfono y correo.** Si incluyen RUT, el sistema
   descarta ese campo y avisa a recepción.

### Integración con Dentalink
Solicita el token de API a Dentalink y configura `DENTALINK_API_TOKEN`,
`DENTALINK_DEFAULT_SUCURSAL_ID`, `DENTALINK_DEFAULT_SILLON_ID` y `DENTALINK_DEFAULT_ESTADO_ID`
(estado inicial de la cita). Los odontólogos, sucursales y sillones se leen de la propia API.

### Formulario del sitio web
Usa [ops/formulario-web-ejemplo.html](ops/formulario-web-ejemplo.html) en el sitio de la clínica y
agrega su dominio a `WEB_FORM_ALLOWED_ORIGINS`.

## Operación

| Tarea | Cómo |
|---|---|
| Respaldo manual | `docker compose --profile prod run --rm backup once` |
| Restaurar | `docker compose --profile prod run --rm --entrypoint restore.sh backup /backups/<archivo>.dump.gpg` |
| Copia externa | Sincroniza `backups/` con almacenamiento externo (bucket con bloqueo de objetos) |
| Usuario perdió su teléfono | Admin: *Usuarios → Reiniciar 2FA*. Si es el único admin: `npm run reset-2fa -- correo@dominio.cl` |
| Rotar clave de cifrado | Agrega `k2:<nueva>` a `ENCRYPTION_KEYS` y cambia `ENCRYPTION_ACTIVE_KEY_ID=k2`; los datos antiguos se siguen descifrando con `k1` |
| Integridad de auditoría | *Auditoría → Verificar integridad* |
| Verificar integraciones (Meta, Dentalink, SMTP, S3) | `npm run check:integrations` |
| Escalar | `docker compose --profile prod up -d --scale app=3 --scale worker=2` |

> **Importante:** guarda `ENCRYPTION_KEYS`, `BLIND_INDEX_KEY` y `BACKUP_PASSPHRASE` en un gestor de
> secretos. Sin ellas no es posible descifrar los RUT ni restaurar respaldos.

## Tareas programadas (sin servicios extra)

Se ejecutan en los procesos `worker` (o en el proceso `all`). Con varios workers, cada tarea
periódica corre en uno solo a la vez gracias a arriendos en PostgreSQL.

| Tarea | Frecuencia |
|---|---|
| Cola de trabajos (webhooks, adjuntos, Dentalink, correos; reintentos con retroceso) | inmediata (NOTIFY) + cada 3 s |
| Sellado de la cadena de auditoría | cada 2 s |
| Recordatorios de seguimientos vencidos | cada 30 s |
| Borrado de adjuntos en S3 | cada minuto |
| Mantención (sesiones, enlaces vencidos, eventos procesados, trabajos colgados) | cada hora |
| Retención: leads perdidos > 12 meses, adjuntos vencidos, auditoría (si se configura) | cada 6 h |
