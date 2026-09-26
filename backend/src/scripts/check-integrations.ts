/**
 * Verificación de integraciones con operaciones de SOLO LECTURA (no envía mensajes
 * ni crea pacientes). Úsalo al cargar credenciales reales o en el despliegue:
 *
 *   npm run check:integrations
 *
 * Termina con código 1 si alguna integración configurada falla.
 */
import nodemailer from 'nodemailer';
import { env } from '../config/env.js';
import { pool, queryOne } from '../db/pool.js';
import { graphRequest } from '../modules/channels/meta.client.js';
import { LiveDentalinkClient } from '../modules/dentalink/dentalink.client.js';

type Result = { name: string; status: 'ok' | 'fail' | 'skip' | 'warn'; detail: string };
const results: Result[] = [];

async function check(name: string, enabled: boolean, skipReason: string, fn: () => Promise<string>): Promise<void> {
  if (!enabled) {
    results.push({ name, status: 'skip', detail: skipReason });
    return;
  }
  try {
    results.push({ name, status: 'ok', detail: await fn() });
  } catch (err) {
    results.push({ name, status: 'fail', detail: (err as Error).message });
  }
}

async function main() {
  await check('PostgreSQL', true, '', async () => {
    const m = await queryOne<{ n: number; last: string }>(`SELECT count(*)::int AS n, max(name) AS last FROM schema_migrations`);
    const v = await queryOne<{ v: string }>(`SELECT current_setting('server_version') AS v`);
    return `v${v?.v}, ${m?.n} migraciones (última: ${m?.last})`;
  });

  await check('Webhook de Meta', env.CHANNELS_MODE === 'live' || Boolean(env.META_APP_SECRET), 'se configura al pasar a CHANNELS_MODE=live', async () => {
    const problems: string[] = [];
    if (!env.META_APP_SECRET) problems.push('falta META_APP_SECRET');
    if (env.META_VERIFY_TOKEN.length < 16) problems.push('META_VERIFY_TOKEN debe tener 16+ caracteres');
    if (problems.length) throw new Error(problems.join('; '));
    return `URL de callback: ${env.APP_BASE_URL.replace(/\/$/, '')}/api/webhooks/meta`;
  });

  await check('WhatsApp Cloud API', Boolean(env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID), 'sin WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID', async () => {
    const r = await graphRequest<{ display_phone_number?: string; verified_name?: string; quality_rating?: string }>(
      'GET',
      `/${env.WHATSAPP_PHONE_NUMBER_ID}`,
      { token: env.WHATSAPP_ACCESS_TOKEN, query: { fields: 'display_phone_number,verified_name,quality_rating' } },
    );
    const template = env.WHATSAPP_FIRST_CONTACT_TEMPLATE ? `plantilla "${env.WHATSAPP_FIRST_CONTACT_TEMPLATE}"` : 'SIN plantilla de primer contacto';
    return `${r.verified_name ?? '?'} (${r.display_phone_number ?? '?'}), calidad ${r.quality_rating ?? '?'}, ${template}`;
  });

  await check('Página de Facebook / Instagram', Boolean(env.META_PAGE_ACCESS_TOKEN), 'sin META_PAGE_ACCESS_TOKEN', async () => {
    const r = await graphRequest<{ id: string; name?: string; instagram_business_account?: { id: string; username?: string } }>(
      'GET',
      '/me',
      { token: env.META_PAGE_ACCESS_TOKEN, query: { fields: 'id,name,instagram_business_account{id,username}' } },
    );
    const ig = r.instagram_business_account ? `Instagram @${r.instagram_business_account.username ?? r.instagram_business_account.id}` : 'SIN cuenta de Instagram vinculada';
    return `Página "${r.name ?? r.id}", ${ig}`;
  });

  await check('Dentalink', Boolean(env.DENTALINK_API_TOKEN), 'sin DENTALINK_API_TOKEN (modo simulado)', async () => {
    const o = await new LiveDentalinkClient().listOptions();
    const warnings: string[] = [];
    if (env.DENTALINK_DEFAULT_SUCURSAL_ID && !o.branches.some((b) => b.id === env.DENTALINK_DEFAULT_SUCURSAL_ID)) warnings.push('DENTALINK_DEFAULT_SUCURSAL_ID no existe');
    if (env.DENTALINK_DEFAULT_SILLON_ID && !o.chairs.some((c) => c.id === env.DENTALINK_DEFAULT_SILLON_ID)) warnings.push('DENTALINK_DEFAULT_SILLON_ID no existe');
    if (warnings.length) throw new Error(warnings.join('; '));
    return `${o.dentists.length} odontólogos, ${o.branches.length} sucursales, ${o.chairs.length} sillones`;
  });

  await check('Correo SMTP (canal web)', Boolean(env.SMTP_HOST), 'sin SMTP_HOST', async () => {
    const t = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      requireTLS: env.SMTP_PORT !== 465,
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS } : undefined,
    });
    await t.verify();
    return `${env.SMTP_HOST}:${env.SMTP_PORT} autenticado, remitente ${env.SMTP_FROM || '(falta SMTP_FROM)'}`;
  });

  await check('Almacenamiento S3 de adjuntos', env.MEDIA_STORAGE === 's3', 'MEDIA_STORAGE=postgres', async () => {
    const { S3Client, HeadBucketCommand } = await import('@aws-sdk/client-s3');
    const c = new S3Client({
      region: env.S3_REGION,
      endpoint: env.S3_ENDPOINT,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      credentials: { accessKeyId: env.S3_ACCESS_KEY_ID!, secretAccessKey: env.S3_SECRET_ACCESS_KEY! },
    });
    await c.send(new HeadBucketCommand({ Bucket: env.S3_BUCKET }));
    return `bucket ${env.S3_BUCKET} accesible`;
  });

  if (env.CHANNELS_MODE !== 'live') results.push({ name: 'Modo de canales', status: 'warn', detail: 'CHANNELS_MODE=sandbox: los mensajes no se envían a Meta' });
  if (env.DENTALINK_MODE !== 'live') results.push({ name: 'Modo Dentalink', status: 'warn', detail: 'DENTALINK_MODE=mock: las citas no se crean en Dentalink' });

  const icon = { ok: '✔', fail: '✖', skip: '—', warn: '!' };
  console.log('\nVerificación de integraciones — CRM Magnolia\n');
  for (const r of results) console.log(`  ${icon[r.status]} ${r.name.padEnd(32)} ${r.detail}`);
  console.log('');
  return results.some((r) => r.status === 'fail') ? 1 : 0;
}

main()
  .then(async (code) => {
    await pool.end();
    process.exit(code);
  })
  .catch(async (err) => {
    console.error(err.message);
    await pool.end().catch(() => undefined);
    process.exit(1);
  });
