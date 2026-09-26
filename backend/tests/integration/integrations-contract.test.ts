import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env.js';
import { ChannelError, fetchLeadgen, fetchProfileName } from '../../src/modules/channels/meta.client.js';
import { sendText, sendWhatsappTemplate } from '../../src/modules/channels/outbound.js';
import { DentalinkError, LiveDentalinkClient } from '../../src/modules/dentalink/dentalink.client.js';
import { processMetaPayload } from '../../src/modules/webhooks/meta.processor.js';
import { pool, resetDb } from '../helpers.js';

/**
 * Pruebas de contrato: verifican que las solicitudes a Dentalink y Meta tengan la forma
 * exacta que exige cada API (URL, cabeceras, campos) y que los errores se clasifiquen
 * bien (reintentable vs. definitivo). Se simula la red con un fetch falso.
 */

interface Call {
  url: URL;
  method: string;
  headers: Headers;
  body: Record<string, unknown> | null;
}

function mockFetch(reply: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const call: Call = {
      url: new URL(String(input)),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    };
    calls.push(call);
    return reply(call);
  });
  return calls;
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

// La suite comparte proceso: se restaura la configuración al terminar este archivo.
const envSnapshot = { ...env };
afterAll(() => Object.assign(env, envSnapshot));

beforeEach(() => {
  env.DENTALINK_API_TOKEN = 'dl-token';
  env.DENTALINK_API_URL = 'https://api.dentalink.healthatom.com/api/v1';
});
afterEach(() => {
  vi.restoreAllMocks();
  env.CHANNELS_MODE = 'sandbox';
  env.DENTALINK_RUT_FORMAT = 'plain';
});

describe('Contrato API Dentalink', () => {
  it('busca paciente por RUT con filtro q JSON y cabecera Token, probando ambos formatos', async () => {
    const calls = mockFetch((c) => (c.url.searchParams.get('q')?.includes('.') ? json({ data: [{ id: 77 }] }) : json({ data: [] })));
    const found = await new LiveDentalinkClient().findPatientByRut('12345678-5');
    expect(found).toEqual({ id: 77 });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url.pathname).toBe('/api/v1/pacientes');
    expect(JSON.parse(calls[0]!.url.searchParams.get('q')!)).toEqual({ rut: { eq: '12345678-5' } });
    expect(JSON.parse(calls[1]!.url.searchParams.get('q')!)).toEqual({ rut: { eq: '12.345.678-5' } });
    expect(calls[0]!.headers.get('authorization')).toBe('Token dl-token');
  });

  it('crea paciente y cita con los campos documentados', async () => {
    const calls = mockFetch((c) => (c.url.pathname.endsWith('/pacientes') ? json({ data: { id: 501 } }, 201) : json({ data: { id: 9001 } }, 201)));
    env.DENTALINK_RUT_FORMAT = 'dots';
    const client = new LiveDentalinkClient();
    await client.createPatient({ nombre: 'Ana', apellidos: 'Soto Pérez', rut: '12345678-5', email: 'ana@x.cl', celular: '+56911112222' });
    await client.createAppointment({
      id_paciente: 501,
      id_dentista: 3,
      id_sucursal: 1,
      id_sillon: 2,
      id_estado: 7,
      fecha: '2026-10-05',
      hora_inicio: '10:30',
      duracion: 30,
      comentario: 'Derivado desde CRM',
    });
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.body).toEqual({ nombre: 'Ana', apellidos: 'Soto Pérez', rut: '12.345.678-5', email: 'ana@x.cl', celular: '+56911112222' });
    expect(calls[0]!.headers.get('content-type')).toBe('application/json');
    expect(calls[1]!.url.pathname).toBe('/api/v1/citas');
    expect(calls[1]!.body).toMatchObject({ id_paciente: 501, id_dentista: 3, id_sucursal: 1, id_sillon: 2, id_estado: 7, fecha: '2026-10-05', hora_inicio: '10:30', duracion: 30 });
  });

  it('clasifica errores: 5xx/429/red reintentables, 4xx definitivos', async () => {
    const client = new LiveDentalinkClient();
    mockFetch(() => json({ error: { message: 'mantención' } }, 503));
    await expect(client.createAppointment({} as never)).rejects.toMatchObject({ retryable: true, status: 503 });
    vi.restoreAllMocks();
    mockFetch(() => json({ error: { message: 'Horario no disponible' } }, 422));
    const err = (await client.createAppointment({} as never).catch((e) => e)) as DentalinkError;
    expect(err.retryable).toBe(false);
    expect(err.message).toContain('Horario no disponible');
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('ECONNRESET'));
    await expect(client.findPatientByRut('12345678-5')).rejects.toMatchObject({ retryable: true });
  });

  it('normaliza odontólogos, sucursales y sillones', async () => {
    mockFetch((c) => {
      if (c.url.pathname.endsWith('/dentistas')) return json({ data: [{ id: 1, nombre: 'Camila', apellidos: 'Rojas', especialidad: 'Ortodoncia', habilitado: 1 }, { id: 2, nombre: 'X', habilitado: 0 }] });
      if (c.url.pathname.endsWith('/sucursales')) return json({ data: [{ id: 4, nombre: 'Providencia' }] });
      return json({ data: [{ id: 9, nombre: 'Sillón A', id_sucursal: 4 }] });
    });
    const o = await new LiveDentalinkClient().listOptions();
    expect(o).toEqual({
      dentists: [{ id: 1, name: 'Camila Rojas', specialty: 'Ortodoncia' }],
      branches: [{ id: 4, name: 'Providencia' }],
      chairs: [{ id: 9, name: 'Sillón A', branchId: 4 }],
    });
  });
});

describe('Contrato Meta Graph API', () => {
  beforeEach(() => {
    env.CHANNELS_MODE = 'live';
    env.WHATSAPP_ACCESS_TOKEN = 'wa-token';
    env.WHATSAPP_PHONE_NUMBER_ID = '1098765';
    env.META_PAGE_ACCESS_TOKEN = 'page-token';
    env.WHATSAPP_FIRST_CONTACT_TEMPLATE = 'primer_contacto';
  });

  it('WhatsApp: POST /{phone_number_id}/messages con token en cabecera', async () => {
    const calls = mockFetch(() => json({ messages: [{ id: 'wamid.OUT1' }] }));
    const r = await sendText({ channel: 'whatsapp', kind: 'chat', externalId: '56911112222' }, 'Hola');
    expect(r).toEqual({ externalId: 'wamid.OUT1', status: 'sent' });
    expect(calls[0]!.url.pathname).toBe(`/${env.META_GRAPH_VERSION}/1098765/messages`);
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer wa-token');
    expect(calls[0]!.url.search).toBe('');
    expect(calls[0]!.body).toEqual({ messaging_product: 'whatsapp', recipient_type: 'individual', to: '56911112222', type: 'text', text: { body: 'Hola', preview_url: true } });
  });

  it('WhatsApp: plantilla de primer contacto con parámetro de nombre', async () => {
    const calls = mockFetch(() => json({ messages: [{ id: 'wamid.T1' }] }));
    await sendWhatsappTemplate('+56911112222', 'Ana');
    expect(calls[0]!.body).toMatchObject({
      to: '56911112222',
      type: 'template',
      template: { name: 'primer_contacto', language: { code: 'es' }, components: [{ type: 'body', parameters: [{ type: 'text', text: 'Ana' }] }] },
    });
  });

  it('Messenger e Instagram: POST /me/messages con messaging_type RESPONSE', async () => {
    const calls = mockFetch(() => json({ message_id: 'm_1' }));
    await sendText({ channel: 'instagram', kind: 'chat', externalId: 'IGSID1' }, 'Hola IG');
    expect(calls[0]!.url.pathname).toBe(`/${env.META_GRAPH_VERSION}/me/messages`);
    expect(calls[0]!.headers.get('authorization')).toBe('Bearer page-token');
    expect(calls[0]!.body).toEqual({ recipient: { id: 'IGSID1' }, messaging_type: 'RESPONSE', message: { text: 'Hola IG' } });
  });

  it('traduce el error 131047 (ventana de 24 h) y marca 5xx como reintentable', async () => {
    mockFetch(() => json({ error: { message: 'Re-engagement message', code: 131047 } }, 400));
    const e1 = (await sendText({ channel: 'whatsapp', kind: 'chat', externalId: '1' }, 'x').catch((e) => e)) as ChannelError;
    expect(e1.message).toMatch(/24 h/);
    expect(e1.retryable).toBe(false);
    vi.restoreAllMocks();
    mockFetch(() => json({ error: { message: 'boom' } }, 500));
    const e2 = (await sendText({ channel: 'facebook', kind: 'chat', externalId: '1' }, 'x').catch((e) => e)) as ChannelError;
    expect(e2.retryable).toBe(true);
  });

  it('Lead Ads: consulta el lead y DESCARTA el campo RUT del formulario', async () => {
    await resetDb();
    const calls = mockFetch(() =>
      json({
        id: '555',
        platform: 'ig',
        campaign_name: 'Evaluación gratis',
        form_id: 'F1',
        field_data: [
          { name: 'full_name', values: ['Luis Araya'] },
          { name: 'phone_number', values: ['+56977776666'] },
          { name: 'email', values: ['luis@x.cl'] },
          { name: 'rut', values: ['12.345.678-5'] },
        ],
      }),
    );
    await processMetaPayload({ object: 'page', entry: [{ id: 'P', changes: [{ field: 'leadgen', value: { leadgen_id: '555' } }] }] });
    expect(calls[0]!.url.pathname).toBe(`/${env.META_GRAPH_VERSION}/555`);
    expect(calls[0]!.url.searchParams.get('fields')).toContain('field_data');
    const lead = (await pool.query(`SELECT full_name, phone, email, channel, campaign, rut_enc FROM leads`)).rows[0];
    expect(lead).toEqual({ full_name: 'Luis Araya', phone: '+56977776666', email: 'luis@x.cl', channel: 'instagram', campaign: 'Evaluación gratis', rut_enc: null });
    const all = await pool.query(`SELECT string_agg(body, ' ') AS t FROM messages`);
    expect(all.rows[0].t).not.toContain('12.345.678');
    expect(all.rows[0].t).toContain('DESCARTADO');
  });

  it('valida ids antes de construir URLs y obtiene nombres de perfil', async () => {
    expect(() => fetchLeadgen('../../me')).toThrow();
    const calls = mockFetch(() => json({ first_name: 'Ana', last_name: 'Soto' }));
    expect(await fetchProfileName('facebook', 'PSID123')).toBe('Ana Soto');
    expect(calls[0]!.url.searchParams.get('fields')).toBe('first_name,last_name');
    expect(await fetchProfileName('facebook', '../x')).toBeNull();
  });
});
