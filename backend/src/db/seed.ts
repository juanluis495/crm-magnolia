import { env } from '../config/env.js';
import { sha256Hex } from '../lib/crypto.js';
import { generateTemporaryPassword, hashPassword, passwordPolicyErrors } from '../lib/password.js';
import { computeDv, formatRut } from '../lib/rut.js';
import { pool, query, queryOne, withTransaction } from './pool.js';

/**
 * Datos iniciales (idempotente):
 *   npm run seed        -> política de privacidad (plantilla), respuestas rápidas y administrador inicial
 *   npm run seed:demo   -> además, usuarios y leads de demostración (solo sandbox/mock)
 */

const QUICK_REPLIES = [
  {
    shortcut: '/precio',
    title: 'Precios de evaluación',
    body: 'La evaluación de ortodoncia tiene un valor de $XX.XXX e incluye diagnóstico y plan de tratamiento. ¿Te gustaría agendar una hora?',
  },
  {
    shortcut: '/horario',
    title: 'Horario de atención',
    body: 'Atendemos de lunes a viernes de 9:00 a 19:00 hrs y sábados de 9:00 a 13:00 hrs.',
  },
  {
    shortcut: '/ubicacion',
    title: 'Ubicación',
    body: 'Estamos en Av. Ejemplo 1234, oficina 56, Providencia (a pasos del metro). ¡Te esperamos!',
  },
  {
    shortcut: '/agendar',
    title: 'Invitar a agendar',
    body: '¡Perfecto! Para agendar tu hora te enviaremos un formulario seguro de la clínica. Por tu seguridad, no compartas datos personales como tu RUT por este chat.',
  },
];

/** Hash del texto base v1.0 original: si la política vigente sigue siendo ese texto sin editar, se actualiza a la plantilla nueva. */
const STOCK_POLICY_HASHES = new Set(['6665b6f6c9ee207b30915270af9e3849e0001e48eb07832180332294da4237ca']);
const POLICY_TEMPLATE_VERSION = '1.1';

/**
 * Plantilla de política de privacidad conforme a los deberes de información de la
 * Ley N° 19.628 modificada por la Ley N° 21.719. Los datos del responsable se toman
 * de la configuración (CLINIC_LEGAL_NAME, CLINIC_RUT, CLINIC_ADDRESS, PRIVACY_CONTACT_EMAIL).
 * IMPORTANTE: es una base técnica; debe ser validada por la asesoría legal de la clínica.
 */
function policyTemplate(): string {
  return `1. Responsable del tratamiento
${env.CLINIC_LEGAL_NAME}, RUT ${env.CLINIC_RUT}, con domicilio en ${env.CLINIC_ADDRESS} (en adelante, "la Clínica"), es responsable del tratamiento de los datos personales que usted entrega en este formulario y a través de nuestros canales de contacto (WhatsApp, Instagram, Facebook y sitio web). Contacto para asuntos de privacidad: ${env.PRIVACY_CONTACT_EMAIL}.

2. Datos que tratamos y finalidades
a) Nombre, teléfono y correo electrónico: responder sus consultas, coordinar, confirmar y recordar su hora.
b) RUT: únicamente para registrarle como paciente en nuestro software clínico al agendar su atención. La Clínica solo solicita el RUT en este formulario seguro o de forma presencial; nunca por WhatsApp, Instagram ni Facebook. Si usted lo envía por esos medios, el sistema lo oculta automáticamente.
c) Canal y campaña publicitaria por la que nos contactó: estadísticas internas para evaluar nuestros canales de atención. No se usa para perfilarle ni para decisiones automatizadas.
d) Mensajes y archivos que usted nos envíe: atender su consulta. Le pedimos no enviar información médica, exámenes ni fotografías clínicas por estos canales. Los archivos adjuntos se almacenan cifrados y ${env.MEDIA_RETENTION_DAYS ? `se eliminan a los ${env.MEDIA_RETENTION_DAYS} días` : 'se eliminan cuando se anonimiza su registro de contacto (ver sección de conservación)'}.
La Clínica no registra diagnósticos ni información clínica en este sistema de contacto. Su ficha clínica se gestiona en el software clínico conforme a la Ley N° 20.584 sobre derechos y deberes de los pacientes.

3. Base de licitud
El tratamiento se funda en su consentimiento libre, previo, informado, inequívoco y específico, que usted otorga al aceptar esta política. Entregar su RUT es necesario para registrarle como paciente; si no lo entrega, podremos responder sus consultas, pero no agendar su atención en línea.

4. Destinatarios y encargados
- Proveedor del software clínico (Dentalink / HealthAtom), como encargado del tratamiento, solo para crear su registro de paciente y su cita.
- Proveedores de infraestructura tecnológica (alojamiento y respaldos cifrados), como encargados sujetos a obligaciones de confidencialidad y seguridad.
- Meta Platforms (WhatsApp, Instagram, Facebook) trata los mensajes que usted envía por sus plataformas según sus propias políticas de privacidad.
La Clínica no vende ni cede sus datos a terceros con fines comerciales. Si los servidores de nuestros proveedores se encuentran fuera de Chile, la transferencia se realiza con garantías adecuadas de protección.

5. Conservación
Si no concreta una atención, sus datos de contacto se anonimizan a los ${env.RETENTION_LOST_LEAD_MONTHS} meses. Si se convierte en paciente, los datos se conservan conforme a la normativa sanitaria aplicable a la ficha clínica.

6. Seguridad
Sus datos se transmiten cifrados (HTTPS/TLS) y su RUT se almacena cifrado (AES-256). El acceso está limitado por rol al personal autorizado, con verificación en dos pasos, y cada acceso a sus datos queda registrado. Ante una vulneración de seguridad que le afecte, se lo comunicaremos y notificaremos a la autoridad según la ley.

7. Sus derechos
Usted puede ejercer en cualquier momento, de forma gratuita, sus derechos de acceso, rectificación, supresión, oposición, portabilidad y bloqueo, y revocar su consentimiento, escribiendo a ${env.PRIVACY_CONTACT_EMAIL} o presencialmente en la Clínica. Responderemos dentro del plazo legal. La revocación no afecta la licitud del tratamiento previo. Si considera que no hemos respondido adecuadamente, puede reclamar ante la Agencia de Protección de Datos Personales.

8. Cambios a esta política
Cualquier cambio se publicará con una nueva versión. Registramos la versión que usted aceptó y la fecha de su aceptación.

(Texto base preparado por el equipo del proyecto. Debe ser revisado y aprobado por la asesoría legal de la Clínica antes de su uso con pacientes.)`;
}

async function seedPolicy(): Promise<void> {
  const body = policyTemplate();
  const current = await queryOne<{ version: string; body_hash: string }>(`SELECT version, body_hash FROM privacy_policies WHERE is_current`);
  if (current && !STOCK_POLICY_HASHES.has(current.body_hash)) return; // la clínica ya publicó su propia versión: no se toca
  if (current?.version === POLICY_TEMPLATE_VERSION) return;
  await withTransaction(async (db) => {
    await db.query(`UPDATE privacy_policies SET is_current = false WHERE is_current`);
    await db.query(
      `INSERT INTO privacy_policies (version, title, body, body_hash, is_current)
       VALUES ($1, 'Política de privacidad y tratamiento de datos personales', $2, $3, true)
       ON CONFLICT (version) DO UPDATE SET is_current = true`,
      [POLICY_TEMPLATE_VERSION, body, sha256Hex(body)],
    );
    await db.query(
      `INSERT INTO audit_log (action, entity_type, entity_id, user_email, metadata) VALUES ('privacy.policy_published', 'privacy_policy', $1, 'seed', '{"via":"seed"}')`,
      [POLICY_TEMPLATE_VERSION],
    );
  });
  console.log(`Política de privacidad v${POLICY_TEMPLATE_VERSION} publicada (plantilla base).`);
}

async function seedQuickReplies(): Promise<void> {
  for (const q of QUICK_REPLIES) {
    await pool.query(
      `INSERT INTO quick_replies (shortcut, title, body) VALUES ($1, $2, $3) ON CONFLICT (shortcut) DO NOTHING`,
      [q.shortcut, q.title, q.body],
    );
  }
}

async function seedAdmin(): Promise<{ id: string; email: string } | null> {
  const any = await queryOne(`SELECT 1 FROM users LIMIT 1`);
  if (any) {
    return queryOne<{ id: string; email: string }>(`SELECT id, email FROM users WHERE role = 'admin' AND is_active ORDER BY created_at LIMIT 1`);
  }
  if (!env.SEED_ADMIN_EMAIL || !env.SEED_ADMIN_PASSWORD) {
    console.log('No hay usuarios y faltan SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD: no se creó administrador.');
    return null;
  }
  const errors = passwordPolicyErrors(env.SEED_ADMIN_PASSWORD, { email: env.SEED_ADMIN_EMAIL });
  if (errors.length) throw new Error(`SEED_ADMIN_PASSWORD no cumple la política: ${errors.join(' ')}`);
  const row = await queryOne<{ id: string; email: string }>(
    `INSERT INTO users (email, full_name, role, password_hash, must_change_password)
     VALUES ($1, $2, 'admin', $3, true) RETURNING id, email`,
    [env.SEED_ADMIN_EMAIL.toLowerCase(), env.SEED_ADMIN_NAME, await hashPassword(env.SEED_ADMIN_PASSWORD)],
  );
  await pool.query(`INSERT INTO audit_log (action, entity_type, entity_id, user_email, metadata) VALUES ('user.created', 'user', $1, 'seed', '{"role":"admin","via":"seed"}')`, [row!.id]);
  console.log(`Administrador creado: ${row!.email} (deberá cambiar la contraseña y configurar 2FA al ingresar).`);
  return row;
}

// ---------------------------------------------------------------------------
// Datos de demostración
// ---------------------------------------------------------------------------

const FIRST = ['Valentina', 'Joaquín', 'Catalina', 'Matías', 'Fernanda', 'Ignacio', 'Daniela', 'Sofía', 'Tomás', 'Antonia', 'Benjamín', 'Isidora', 'Martina', 'Vicente', 'Josefa', 'Agustín', 'Florencia', 'Cristóbal', 'Emilia', 'Diego', 'Trinidad', 'Maximiliano', 'Constanza', 'Sebastián'];
const LAST = ['Pérez', 'Morales', 'Fuentes', 'González', 'Castillo', 'Rojas', 'Soto', 'Herrera', 'Vergara', 'Reyes', 'Silva', 'Paredes', 'Muñoz', 'Contreras', 'Sepúlveda', 'Araya', 'Espinoza', 'Tapia', 'Navarro', 'Carrasco'];
const CAMPAIGNS: Record<string, Array<string | null>> = {
  // Con este orden, las citas demo (WhatsApp) vienen de campañas con inversión: el dashboard muestra CPA y ROAS.
  whatsapp: ['Brackets Septiembre', null, 'Evaluación gratis Octubre', null, 'Brackets Septiembre'],
  instagram: ['Ortodoncia invisible IG', 'Evaluación gratis Octubre', null],
  facebook: ['Evaluación gratis Octubre', 'Blanqueamiento FB', null],
  web: ['google-limpieza', null],
};
const TEXTS = [
  'Hola, quería saber el valor de los brackets',
  'Buenas tardes, ¿atienden los sábados?',
  '¿Cuánto cuesta la ortodoncia invisible?',
  'Hola! Me interesa una evaluación',
  'Quisiera agendar una limpieza',
  '¿Tienen convenio con Fonasa o Isapre?',
  'Vi su anuncio, ¿sigue vigente la promoción?',
  '¿Dónde están ubicados?',
];

function pick<T>(arr: T[], i: number): T {
  return arr[i % arr.length];
}

async function seedDemo(admin: { id: string; email: string }): Promise<void> {
  // En producción solo con SEED_DEMO=true explícito (instalación de demostración publicada).
  if ((env.NODE_ENV === 'production' && !env.SEED_DEMO) || env.CHANNELS_MODE !== 'sandbox' || env.DENTALINK_MODE !== 'mock') {
    throw new Error('Los datos demo solo se cargan con CHANNELS_MODE=sandbox y DENTALINK_MODE=mock (y en producción, con SEED_DEMO=true).');
  }
  const exists = await queryOne(`SELECT 1 FROM leads LIMIT 1`);
  if (exists) {
    console.log('Ya existen leads: se omiten los datos demo.');
    return;
  }

  // Import diferido: estos servicios registran manejadores y usan la configuración completa.
  const { captureFormLead, ingestInbound } = await import('../modules/leads/capture.service.js');
  const { sendMessage } = await import('../modules/conversations/messaging.service.js');
  const { changeLeadStatusTx } = await import('../modules/leads/leads.service.js');
  const { createConsentLink, submitConsent } = await import('../modules/consent/consent.service.js');
  const { requestDentalinkSync } = await import('../modules/dentalink/dentalink.service.js');
  const { createFollowup } = await import('../modules/followups/followups.service.js');

  const actor = { userId: admin.id, email: admin.email, ip: '127.0.0.1', userAgent: 'seed' };

  // Usuarios de demostración
  const staff: Array<{ email: string; name: string; role: string }> = [
    { email: 'recepcion@magnolia.cl', name: 'Carolina Recepción', role: 'recepcionista' },
    { email: 'odontologa@magnolia.cl', name: 'Dra. Camila Rojas', role: 'odontologo' },
  ];
  console.log('\nUsuarios demo (contraseñas temporales, se pedirá cambiarlas y configurar 2FA):');
  for (const s of staff) {
    const pwd = generateTemporaryPassword();
    await pool.query(
      `INSERT INTO users (email, full_name, role, password_hash, must_change_password) VALUES ($1, $2, $3, $4, true)
       ON CONFLICT (email) DO NOTHING`,
      [s.email, s.name, s.role, await hashPassword(pwd)],
    );
    console.log(`  ${s.role.padEnd(14)} ${s.email.padEnd(26)} ${pwd}`);
  }

  const channels = ['whatsapp', 'instagram', 'facebook', 'web', 'whatsapp', 'instagram'] as const;
  const created: Array<{ leadId: string; conversationId: string; daysAgo: number; replied: boolean; responseMin: number }> = [];

  for (let i = 0; i < 36; i++) {
    const channel = channels[i % channels.length];
    const name = `${pick(FIRST, i)} ${pick(LAST, i * 7 + 3)}`;
    const phoneDigits = `569${String(40000000 + i * 104729).slice(0, 8)}`;
    const campaign = pick(CAMPAIGNS[channel], i);
    const text = i === 7 ? 'Hola, les dejo mis datos para agendar: mi rut es 12.345.678-5' : pick(TEXTS, i);
    let r;
    if (channel === 'web') {
      r = await captureFormLead({ channel, kind: 'web', fullName: name, phone: `+${phoneDigits}`, email: `${name.split(' ')[0].toLowerCase()}.demo${i}@example.com`, message: text, campaign });
    } else if (i % 5 === 1 && channel !== 'whatsapp') {
      r = await captureFormLead({ channel, kind: 'lead_ad', submissionId: `demo${i}`, fullName: name, phone: `+${phoneDigits}`, email: `lead${i}@example.com`, campaign: campaign ?? 'Evaluación gratis Octubre' });
    } else {
      r = await ingestInbound({
        channel,
        externalUserId: channel === 'whatsapp' ? phoneDigits : `demo-${channel}-${i}`,
        phone: channel === 'whatsapp' ? `+${phoneDigits}` : null,
        displayName: name,
        externalMessageId: `demo.${i}`,
        text,
        campaign,
      });
    }
    const replied = i % 4 !== 0;
    if (replied) {
      await sendMessage(r.conversationId, pick(['¡Hola! Gracias por escribirnos 😊 ¿En qué te podemos ayudar?', 'Hola, con gusto te ayudamos. ¿Qué tratamiento te interesa?', '¡Hola! Sí, atendemos de lunes a sábado.'], i), actor).catch(() => undefined);
    }
    created.push({ leadId: r.leadId, conversationId: r.conversationId, daysAgo: (i * 11) % 30, replied, responseMin: 3 + ((i * 37) % 180) });
  }

  // Estados variados
  const lostReasons = ['precio', 'no_responde', 'eligio_otra_clinica', 'no_interesado'] as const;
  for (let i = 0; i < created.length; i++) {
    const c = created[i];
    if (i % 6 === 2) await changeLeadStatusTx(c.leadId, { status: 'perdido', lostReason: pick([...lostReasons], i), note: null }, { userId: admin.id });
    if (i % 6 === 4 && c.replied) {
      // Flujo completo: consentimiento + RUT por formulario seguro -> cita en Dentalink (simulado)
      const { url } = await createConsentLink(c.leadId, actor);
      const token = url.split('/').pop()!;
      const rutBody = String(15_000_000 + i * 123_457);
      const rut = formatRut(rutBody + computeDv(rutBody));
      try {
        const policy = await queryOne<{ version: string }>(`SELECT version FROM privacy_policies WHERE is_current`);
        await submitConsent(token, { rut, accept: true, policyVersion: policy!.version }, { ip: '127.0.0.1', userAgent: 'seed' });
        const [nombre, ...apellidos] = ((await queryOne<{ full_name: string }>(`SELECT full_name FROM leads WHERE id = $1`, [c.leadId]))?.full_name ?? 'Paciente Demo').split(' ');
        const d = new Date(Date.now() + ((i % 10) + 1) * 86_400_000);
        await requestDentalinkSync(
          c.leadId,
          { nombre, apellidos: apellidos.join(' ') || 'Demo', fecha: d.toISOString().slice(0, 10), horaInicio: pick(['09:30', '11:00', '15:30', '17:00'], i), duracion: 30, idDentista: (i % 3) + 1, idSucursal: 1, idSillon: 1 },
          actor,
        );
      } catch (err) {
        console.warn(`  (demo) no se pudo completar el flujo de consentimiento: ${(err as Error).message}`);
      }
    }
    if (i % 6 === 1 && c.replied) {
      await createFollowup(c.leadId, { dueAt: new Date(Date.now() + ((i % 3) - 1) * 3_600_000 + 120_000), note: 'Llamar para confirmar interés en evaluación' }, actor).catch(() => undefined);
    }
  }

  // Distribuye las fechas en los últimos 30 días para que el dashboard muestre tendencias.
  for (const c of created) {
    const shift = `${c.daysAgo} days`;
    await pool.query(
      `UPDATE leads SET created_at = created_at - $2::interval,
              first_inbound_at = first_inbound_at - $2::interval,
              first_response_at = CASE WHEN first_response_at IS NOT NULL
                                       THEN least(now(), first_inbound_at - $2::interval + make_interval(mins => $3)) END,
              status_changed_at = status_changed_at - ($2::interval / 2)
        WHERE id = $1`,
      [c.leadId, shift, c.responseMin],
    );
    await pool.query(`UPDATE lead_status_history SET changed_at = changed_at - ($2::interval / 2) WHERE lead_id = $1`, [c.leadId, shift]);
    await pool.query(
      `UPDATE messages SET created_at = least(now(), created_at - $2::interval + CASE WHEN direction = 'out' THEN make_interval(mins => $3) ELSE interval '0' END)
        WHERE conversation_id IN (SELECT id FROM conversations WHERE lead_id = $1)`,
      [c.leadId, shift, c.responseMin],
    );
    await pool.query(
      `UPDATE conversations c SET last_message_at = m.max_at, last_inbound_at = m.max_in
         FROM (SELECT conversation_id, max(created_at) AS max_at, max(created_at) FILTER (WHERE direction = 'in') AS max_in
                 FROM messages GROUP BY conversation_id) m
        WHERE m.conversation_id = c.id AND c.lead_id = $1`,
      [c.leadId],
    );
  }
  // Los más recientes quedan sin leer, como en una bandeja real.
  await pool.query(`UPDATE conversations SET unread_count = 0 WHERE last_message_at < now() - interval '3 days'`);
  const total = await query(`SELECT status, count(*)::int AS n FROM leads GROUP BY status ORDER BY status`);
  console.log('\nLeads demo creados:', total.map((t) => `${t.status}=${t.n}`).join(', '));
}

/**
 * Inversión publicitaria (mes actual y anterior) y montos de tratamiento de ejemplo para que el
 * dashboard muestre CPA y ROAS. Idempotente: se omite si ya hay inversión registrada.
 */
async function seedDemoMarketing(admin: { id: string }): Promise<void> {
  if (await queryOne(`SELECT 1 FROM ad_spend LIMIT 1`)) {
    console.log('Ya existe inversión publicitaria: se omite la de demostración.');
    return;
  }
  const MONTHLY: Record<string, number> = {
    'evaluación gratis octubre': 180_000,
    'ortodoncia invisible ig': 250_000,
    'brackets septiembre': 120_000,
    'blanqueamiento fb': 90_000,
    'google-limpieza': 60_000,
  };
  // Solo campañas que tienen leads, para no mostrar inversión sin resultados en la demo.
  const campaigns = await query<{ campaign: string }>(
    `SELECT DISTINCT ON (lower(btrim(campaign))) btrim(campaign) AS campaign FROM leads WHERE campaign IS NOT NULL ORDER BY lower(btrim(campaign))`,
  );
  const monthly = campaigns.map((c) => [c.campaign, MONTHLY[c.campaign.toLowerCase()] ?? 100_000] as const);
  for (const monthsAgo of [0, 1]) {
    for (const [campaign, amount] of monthly) {
      await pool.query(
        `INSERT INTO ad_spend (month, campaign, amount, created_by)
         VALUES (date_trunc('month', (now() AT TIME ZONE 'America/Santiago') - make_interval(months => $1))::date, $2, $3, $4)`,
        [monthsAgo, campaign, amount, admin.id],
      );
    }
  }
  const updated = await pool.query(
    `UPDATE leads SET treatment_amount = CASE inquiry_reason
                                           WHEN 'ortodoncia' THEN 1200000
                                           WHEN 'implantes' THEN 950000
                                           WHEN 'estetica' THEN 250000
                                           WHEN 'urgencia' THEN 60000
                                           WHEN 'limpieza' THEN 45000
                                           WHEN 'evaluacion' THEN 35000
                                           ELSE CASE WHEN campaign ILIKE '%brackets%' OR campaign ILIKE '%ortodoncia%' THEN 1200000
                                                     ELSE 180000 END END
      WHERE status = 'cita_agendada' AND treatment_amount IS NULL AND anonymized_at IS NULL`,
  );
  console.log(`Inversión publicitaria demo: ${monthly.length} campañas × 2 meses; monto de tratamiento en ${updated.rowCount} citas.`);
}

async function main() {
  const demo = process.argv.includes('--demo') || env.SEED_DEMO;
  await seedPolicy();
  await seedQuickReplies();
  const admin = await seedAdmin();
  if (demo) {
    if (!admin) throw new Error('Se necesita un administrador para cargar datos demo.');
    await seedDemo(admin); // valida el entorno (sandbox/mock) antes de cualquier dato demo
    await seedDemoMarketing(admin);
  }
  console.log('Seed completado.');
}

main()
  .then(() => pool.end())
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error(err.message);
    await pool.end().catch(() => undefined);
    process.exit(1);
  });
