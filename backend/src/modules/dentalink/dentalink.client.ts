import { env } from '../../config/env.js';
import { formatRut, normalizeRut } from '../../lib/rut.js';

/**
 * Cliente de la API REST de Dentalink (https://api.dentalink.healthatom.com/api/v1).
 * Autenticación: cabecera "Authorization: Token <token>". Filtros con el parámetro
 * q en JSON: {"rut":{"eq":"12345678-5"}}. Las respuestas vienen en { data: ... }.
 */

export class DentalinkError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'DentalinkError';
  }
}

export interface NewPatient {
  nombre: string;
  apellidos: string;
  rut: string;
  email?: string | null;
  celular?: string | null;
}

export interface NewAppointment {
  id_paciente: number;
  id_dentista: number;
  id_sucursal: number;
  id_sillon: number;
  id_estado: number;
  fecha: string; // AAAA-MM-DD
  hora_inicio: string; // HH:MM
  duracion: number; // minutos
  comentario?: string;
}

export interface DentalinkOptions {
  dentists: Array<{ id: number; name: string; specialty: string | null }>;
  branches: Array<{ id: number; name: string }>;
  chairs: Array<{ id: number; name: string; branchId: number | null }>;
}

export interface DentalinkClient {
  findPatientByRut(rut: string): Promise<{ id: number } | null>;
  createPatient(p: NewPatient): Promise<{ id: number }>;
  createAppointment(a: NewAppointment): Promise<{ id: number }>;
  listOptions(): Promise<DentalinkOptions>;
}

export class LiveDentalinkClient implements DentalinkClient {
  private async request<T>(method: 'GET' | 'POST', path: string, opts: { body?: unknown; q?: unknown } = {}): Promise<T> {
    const url = new URL(`${env.DENTALINK_API_URL.replace(/\/$/, '')}${path}`);
    if (opts.q) url.searchParams.set('q', JSON.stringify(opts.q));
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Token ${env.DENTALINK_API_TOKEN}`,
          Accept: 'application/json',
          ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new DentalinkError(`No se pudo contactar a Dentalink: ${(err as Error).message}`, 0, true);
    }
    const json = (await res.json().catch(() => ({}))) as { data?: T; error?: { message?: string }; message?: string };
    if (!res.ok) {
      const detail = json.error?.message ?? json.message ?? res.statusText;
      throw new DentalinkError(`Dentalink respondió ${res.status}: ${detail}`, res.status, res.status >= 500 || res.status === 429);
    }
    return json.data as T;
  }

  /** Dentalink puede tener el RUT guardado con o sin puntos: se prueban ambos formatos. */
  async findPatientByRut(rut: string) {
    for (const variant of [...new Set([normalizeRut(rut), formatRut(rut)])]) {
      const data = await this.request<Array<{ id: number }>>('GET', '/pacientes', { q: { rut: { eq: variant } } });
      if (Array.isArray(data) && data.length) return { id: data[0].id };
    }
    return null;
  }

  async createPatient(p: NewPatient) {
    const data = await this.request<{ id: number }>('POST', '/pacientes', {
      body: {
        nombre: p.nombre,
        apellidos: p.apellidos,
        rut: env.DENTALINK_RUT_FORMAT === 'dots' ? formatRut(p.rut) : normalizeRut(p.rut),
        email: p.email ?? undefined,
        celular: p.celular ?? undefined,
      },
    });
    return { id: data.id };
  }

  async createAppointment(a: NewAppointment) {
    const data = await this.request<{ id: number }>('POST', '/citas', { body: a });
    return { id: data.id };
  }

  async listOptions(): Promise<DentalinkOptions> {
    const [dentists, branches, chairs] = await Promise.all([
      this.request<Array<Record<string, unknown>>>('GET', '/dentistas'),
      this.request<Array<Record<string, unknown>>>('GET', '/sucursales'),
      this.request<Array<Record<string, unknown>>>('GET', '/sillones'),
    ]);
    return {
      dentists: (dentists ?? [])
        .filter((d) => d.habilitado !== 0 && d.habilitado !== false)
        .map((d) => ({
          id: Number(d.id),
          name: [d.nombre, d.apellidos].filter(Boolean).join(' '),
          specialty: (d.especialidad as string) ?? null,
        })),
      branches: (branches ?? []).map((b) => ({ id: Number(b.id), name: String(b.nombre ?? `Sucursal ${b.id}`) })),
      chairs: (chairs ?? []).map((c) => ({
        id: Number(c.id),
        name: String(c.nombre ?? `Sillón ${c.id}`),
        branchId: c.id_sucursal ? Number(c.id_sucursal) : null,
      })),
    };
  }
}

/**
 * Simulador para desarrollo y demostraciones (DENTALINK_MODE=mock).
 * Escribir "#fallar" en el comentario provoca un error recuperable para probar los reintentos.
 */
class MockDentalinkClient implements DentalinkClient {
  private patients = new Map<string, number>();
  private nextPatient = 5000;
  private nextAppointment = 90000;

  async findPatientByRut(rut: string) {
    const id = this.patients.get(rut);
    return id ? { id } : null;
  }
  async createPatient(p: NewPatient) {
    const id = this.nextPatient++;
    this.patients.set(p.rut, id);
    return { id };
  }
  async createAppointment(a: NewAppointment) {
    if (a.comentario?.includes('#fallar')) throw new DentalinkError('Dentalink (simulado) no disponible', 503, true);
    return { id: this.nextAppointment++ };
  }
  async listOptions(): Promise<DentalinkOptions> {
    return {
      dentists: [
        { id: 1, name: 'Dra. Camila Rojas', specialty: 'Ortodoncia' },
        { id: 2, name: 'Dr. Felipe Soto', specialty: 'Odontología general' },
        { id: 3, name: 'Dra. Javiera Muñoz', specialty: 'Estética dental' },
      ],
      branches: [{ id: 1, name: 'Magnolia - Casa matriz' }],
      chairs: [
        { id: 1, name: 'Sillón 1', branchId: 1 },
        { id: 2, name: 'Sillón 2', branchId: 1 },
      ],
    };
  }
}

let client: DentalinkClient | null = null;
export function getDentalinkClient(): DentalinkClient {
  client ??= env.DENTALINK_MODE === 'live' ? new LiveDentalinkClient() : new MockDentalinkClient();
  return client;
}

/** Permite inyectar un cliente en pruebas. */
export function setDentalinkClient(c: DentalinkClient | null): void {
  client = c;
}
