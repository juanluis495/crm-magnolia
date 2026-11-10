# Seguridad y privacidad — CRM Magnolia

Este documento describe los controles implementados, su trazabilidad con los requerimientos
del informe (RNF1–RNF3, RF6, RF9, HU10–HU13) y con el marco normativo (Ley 19.628 / 21.719,
Ley 20.584, ISO/IEC 27001:2022, OWASP Top 10 2021).

## 1. Modelo de datos personales

| Dato | Dónde | Protección |
|---|---|---|
| Nombre, teléfono, correo | `leads` | Acceso por rol; enmascarado para odontólogos; auditoría de lectura de ficha |
| **RUT** | `leads.rut_enc` | **AES-256-GCM** en la aplicación (clave fuera de la BD) con AAD `leads.rut`; búsqueda por **índice ciego HMAC-SHA256** (`rut_hash`); pista enmascarada `••.•••.678-5`; revelado completo solo `admin`, auditado |
| Secreto 2FA | `users.totp_secret_enc` | AES-256-GCM con AAD `users.totp_secret` |
| Contraseñas | `users.password_hash` | Argon2id (m=19 MiB, t=2, p=1 — recomendación OWASP) |
| Token de sesión | cookie | Solo `SHA-256(token)` en `sessions`; cookie `HttpOnly`, `SameSite=Strict`, `Secure` y prefijo `__Host-` en producción |
| Token de consentimiento | enlace | Solo `SHA-256(token)`; un solo uso; vence en 72 h |
| Mensajes | `messages` | RUT detectado en texto entrante se **reemplaza antes de guardarse**; minimización: motivo de consulta como categoría cerrada, sin diagnósticos |
| **Adjuntos** (fotos, audios, PDF) | `media_blobs` o bucket S3 | **AES-256-GCM** por archivo (AAD = id del archivo), también en S3: el proveedor nunca ve el contenido; SHA-256 del original; retención `MEDIA_RETENTION_DAYS` (90 días por defecto); se eliminan al anonimizar el lead |
| Eventos crudos de webhooks | `webhook_events` | RUT redactado antes de guardar; se borran a los 30 días (procesados) o 90 días (fallidos) |
| Ficha clínica | — | **No se almacena** (permanece en Dentalink, Ley 20.584) |

## 2. Controles por requerimiento

### RNF1 — Cifrado y RUT fuera de Meta
- TLS 1.2+ en el borde con Caddy (HTTPS automático, HSTS). Cifrado en reposo del disco en el proveedor cloud + AES-256-GCM a nivel de campo.
- Llavero de claves con identificador (`k1.…`) para **rotación** sin reescritura masiva (`ENCRYPTION_KEYS`, `ENCRYPTION_ACTIVE_KEY_ID`).
- **El RUT nunca se pide por Meta**, reforzado por código:
  - Por WhatsApp/Instagram/Facebook se bloquea (`RUT_REQUEST_BLOCKED`) todo mensaje escrito que *pida o mencione* el RUT, en cualquier forma («¿me puedes enviar tu RUT?», «mándame tu rut», «tu RUT por favor», «número de cédula», RUN…). Solo se permiten advertencias al paciente («no compartas tu RUT por este chat»); una pregunta nunca cuenta como advertencia. El mensaje estándar de «Enviar formulario seguro» no pasa por esta regla.
  - Mensajes salientes que *contengan* un RUT se bloquean en todos los canales (`RUT_IN_MESSAGE`).
  - RUT escritos por pacientes en canales de Meta se ocultan antes de persistir (incluido el payload crudo del webhook) y se notifica a recepción.
  - Campos `rut/run/dni/cédula/identificación` de formularios Lead Ads se descartan sin guardarse.
- El RUT solo ingresa por el **formulario propio** (`/consentimiento/:token`) o **presencialmente** (con confirmación de firma).

### RNF2 — Control de acceso
- Contraseña robusta (12+ caracteres, 3 clases o frase de 16+, sin palabras de la clínica ni el correo).
- **2FA TOTP obligatorio** para todos los usuarios (enrolamiento forzado en el primer ingreso), con protección anti-repetición del código.
- **Bloqueo 15 min tras 5 intentos fallidos** (contraseña o 2FA; el contador no se reinicia al acertar solo la contraseña).
- Límites de tasa de login, 2FA y formularios públicos **compartidos entre réplicas** (tabla `rate_limits` en PostgreSQL, incremento atómico): repartir los intentos entre servidores no evade el límite.
- Respuesta idéntica para usuario inexistente/incorrecto (sin enumeración) y tiempo igualado con hash de relleno.
- Rotación del token de sesión al completar el 2FA (anti fijación de sesión). Expiración por inactividad (30 min) y absoluta (12 h). Cambio de contraseña, rol o desactivación **revocan sesiones y sockets al instante**.
- **RBAC con mínimo privilegio** (`backend/src/modules/auth/permissions.ts`):

| Permiso | Admin | Recepcionista | Odontólogo |
|---|:-:|:-:|:-:|
| Bandeja y respuestas | ✔ | ✔ | |
| Leads (todos), estados, seguimientos | ✔ | ✔ | |
| Leads derivados (solo lectura, contacto enmascarado) | ✔ | ✔ | ✔ |
| Enviar formulario seguro / consentimiento presencial | ✔ | ✔ | |
| Derivar a Dentalink | ✔ | ✔ | |
| Revelar RUT completo | ✔ | | |
| Dashboard, usuarios, auditoría, privacidad | ✔ | | |

- La autorización se aplica **en el servidor**; los intentos denegados (HTTP 403) quedan auditados (`access.denied`).
- A nivel de base de datos, la aplicación usa el rol `magnolia_app` (solo DML); las migraciones usan `magnolia_owner`.

### RNF3 — Auditoría
- Tabla `audit_log` con usuario, acción, entidad, fecha, IP y navegador. Registra lecturas de ficha, lectura de RUT, cambios de datos, logins (exitosos y fallidos), bloqueos, consentimientos, exportaciones, anonimizaciones, etc.
- **Solo inserción**: triggers bloquean `UPDATE`, `DELETE` y `TRUNCATE`; además `magnolia_app` no tiene privilegio `UPDATE`/`TRUNCATE`.
- **Cadena de hashes SHA-256** (cada registro incluye el hash del anterior): cualquier alteración, incluso por un superusuario que desactive triggers, se detecta con *Auditoría → Verificar integridad*.
- **Sellado asíncrono**: la inserción no toma un candado global (escala con muchas réplicas); la función `audit_seal()` (SECURITY DEFINER, única vía de escritura de `seq`/`hash`) sella los registros en orden cada 2 segundos. El trigger solo permite esa actualización una vez por fila y sin cambiar su contenido. La fecha del registro la fija la base de datos (`clock_timestamp()`), no la aplicación. En *Auditoría*, un punto ámbar indica un registro aún no sellado.
- Conservación: indefinida por defecto; si se configura `AUDIT_RETENTION_MONTHS`, debe ser ≥ 12.
- La metadata de auditoría **no contiene datos personales** (solo ids y nombres de campos).

### RF6 / HU10 — Consentimiento
Se registra versión y hash SHA-256 del texto de la política, fecha, medio (`formulario_web_propio` / `presencial`), IP y navegador. Las políticas se versionan; una nueva versión no altera la evidencia anterior.

## 3. OWASP Top 10 (2021)

| Riesgo | Mitigación |
|---|---|
| A01 Control de acceso | RBAC en servidor por ruta; alcance por rol en consultas (odontólogo); 403 auditado; CSRF con token sincronizado + SameSite=Strict; validación de `Origin` en WebSocket |
| A02 Fallas criptográficas | AES-256-GCM, Argon2id, HMAC-SHA256, TLS 1.2+, tokens aleatorios de 256 bits almacenados como hash |
| A03 Inyección | 100% consultas parametrizadas (`pg`), validación de entrada con zod, escape de `LIKE`; React escapa la salida (sin `dangerouslySetInnerHTML`) |
| A04 Diseño inseguro | Privacidad desde el diseño (bloqueo/redacción de RUT, minimización, retención), límites de tasa, honeypot, enlaces de un solo uso |
| A05 Configuración | Validación de configuración al arranque (se niega a iniciar en producción con cookies inseguras, simulador activo o sin secretos); Helmet (CSP estricta, `frame-ancestors 'none'`, HSTS, Referrer-Policy, Permissions-Policy); errores sin detalles internos; contenedor `read_only`, sin capacidades, usuario no root |
| A06 Componentes vulnerables | Dependencias mínimas (TOTP y cola implementados sin librerías extra); `npm audit` en CI recomendado |
| A07 Autenticación | 2FA obligatorio, bloqueo, anti-enumeración, sesiones revocables, rotación de token |
| A08 Integridad | Firma **HMAC-SHA256 (`X-Hub-Signature-256`)** obligatoria en webhooks de Meta; auditoría encadenada; respaldos cifrados con verificación |
| A09 Registro y monitoreo | Auditoría + logs estructurados (pino) con **redacción** de cookies, tokens, contraseñas, RUT y query strings |
| A10 SSRF | Solo se contacta a hosts fijos (Graph API, Dentalink); ids externos validados con expresiones regulares antes de construir URLs. Descarga de adjuntos: solo HTTPS y solo dominios de Meta (`fbcdn.net`, `fbsbx.com`, `facebook.com`, `cdninstagram.com`, `whatsapp.net`), sin seguir redirecciones, con tope de tamaño que corta la descarga (`MEDIA_MAX_BYTES`) y tiempo máximo de 30 s |

**Adjuntos (carga de archivos no confiables).** El tipo se determina por los *magic bytes* del
archivo, no por lo que declara el remitente; solo se aceptan imágenes JPEG/PNG/WebP/GIF, audio,
video MP4/3GP y PDF. Se sirven desde `/api/media/:id` con sesión, permiso por rol, registro en
auditoría (`media.view`), `Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff` y
`Cache-Control: no-store`; los PDF se descargan como adjunto (no se renderizan en el origen del CRM).

## 4. Ley 19.628 / 21.719 — derechos del titular

| Derecho | Implementación |
|---|---|
| Información / licitud | Política versionada y consentimiento registrado antes de derivar a Dentalink |
| Acceso y portabilidad | *Ficha → Exportar datos (JSON)* (auditado) |
| Rectificación | Edición de datos de contacto (auditada con nombres de campos) |
| Supresión | *Ficha → Anonimizar* (irreversible; conserva solo datos estadísticos) |
| Oposición | Marca "No contactar": bloquea todo envío de mensajes |
| Retención | Leads "perdidos" se anonimizan automáticamente a los 12 meses |

## 5. Operación segura (checklist de producción)

- [ ] `node scripts/setup-env.mjs` para generar secretos; **nunca** reutilizar los de desarrollo. Guardar `ENCRYPTION_KEYS`, `BLIND_INDEX_KEY` y `BACKUP_PASSPHRASE` en un gestor de secretos: si se pierden, los RUT y respaldos no se pueden descifrar.
- [ ] `DOMAIN` apuntando al servidor; puertos 80/443 abiertos solo hacia Caddy; PostgreSQL nunca expuesto.
- [ ] `CHANNELS_MODE=live` con `META_APP_SECRET` y `META_VERIFY_TOKEN` (≥ 16 caracteres).
- [ ] Copiar `backups/` a un almacenamiento externo (p. ej. bucket con bloqueo de objetos) y **probar la restauración** trimestralmente (RTO 4 h).
- [ ] Cifrado de disco del servidor/volumen activado en el proveedor cloud.
- [ ] Revisar mensualmente *Auditoría* (filtros "Lectura de RUT" y "Accesos denegados") y ejecutar *Verificar integridad*.
- [ ] Plan de respuesta a incidentes (Ley 21.663 como buena práctica): ante una brecha, revocar sesiones (desactivar usuarios), rotar claves, preservar auditoría y notificar según Ley 21.719.

## 6. Riesgos residuales y recomendaciones

- **Política de privacidad**: el sistema publica una plantilla (v1.1) que cubre los deberes de información de la Ley 21.719 con los datos de la clínica (`CLINIC_LEGAL_NAME`, `CLINIC_RUT`, `CLINIC_ADDRESS`, `PRIVACY_CONTACT_EMAIL`). **Debe revisarla un abogado** antes de producción; la versión aprobada se publica desde *Privacidad → Nueva versión* (queda versionada y los consentimientos anteriores conservan su versión).
- Los límites de tasa generales de la API y de webhooks son por réplica (con N réplicas, el límite efectivo es N veces el configurado). Los críticos para seguridad (login, 2FA y formularios públicos) sí son compartidos.
- Entre la inserción y el sellado (≤ 2 s) un registro de auditoría aún no está encadenado. Modificarlo exige privilegios de superusuario, porque la aplicación no tiene `UPDATE`.
- Las integraciones reales con Meta y Dentalink se validaron con pruebas de contrato (formatos de la documentación oficial), no contra las cuentas reales. Antes de producción, ejecutar `npm run check:integrations` con las credenciales reales y hacer una prueba de punta a punta.
- Recomendado antes de salir a producción: pentest externo, análisis estático (SAST) y `npm audit` en el pipeline de CI.
