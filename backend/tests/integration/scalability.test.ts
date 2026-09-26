import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { io as ioClient, type Socket } from 'socket.io-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { HOLDER, releaseLease, tryAcquireLease, withLease } from '../../src/jobs/leases.js';
import { enqueue, registerJobHandler, workQueue } from '../../src/jobs/queue.js';
import { PostgresRateLimitStore } from '../../src/middleware/pgRateLimitStore.js';
import { audit, sealAuditLog, verifyAuditChain } from '../../src/modules/audit/audit.service.js';
import { createSession, elevateSession } from '../../src/modules/auth/session.service.js';
import type { Listener } from '../../src/realtime/bus.js';
import { attachBus, createRealtimeServer, disconnectUser, emitToInbox, emitToUser } from '../../src/realtime/io.js';
import { createUser, pool, resetDb } from '../helpers.js';

beforeEach(resetDb);

/** Levanta una "réplica" web independiente (servidor HTTP + socket.io + bus PostgreSQL). */
async function startReplica() {
  const httpServer = http.createServer();
  const srv = createRealtimeServer(httpServer);
  const bus: Listener = await attachBus(srv);
  await new Promise<void>((r) => httpServer.listen(0, '127.0.0.1', r));
  const port = (httpServer.address() as AddressInfo).port;
  return {
    port,
    async close() {
      await bus.close();
      await srv.close();
    },
  };
}

async function connectAs(port: number, userId: string): Promise<Socket> {
  const { sessionId } = await createSession(userId, { ip: null, userAgent: 'test' });
  const token = await elevateSession(sessionId);
  const socket = ioClient(`http://127.0.0.1:${port}`, {
    path: '/socket.io',
    transports: ['websocket'],
    extraHeaders: { cookie: `mg_sid=${token}`, origin: 'http://localhost:5173' },
    reconnection: false,
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('connect_error', reject);
  });
  return socket;
}

function nextEvent<T>(socket: Socket, event: string, timeoutMs = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`sin evento ${event}`)), timeoutMs);
    socket.once(event, (data: T) => {
      clearTimeout(t);
      resolve(data);
    });
  });
}

describe('Tiempo real con varias réplicas (bus PostgreSQL LISTEN/NOTIFY)', () => {
  let a: Awaited<ReturnType<typeof startReplica>>;
  let b: Awaited<ReturnType<typeof startReplica>>;

  beforeAll(async () => {
    a = await startReplica();
    b = await startReplica();
  });
  afterAll(async () => {
    await a.close();
    await b.close();
  });

  it('un evento publicado desde cualquier proceso llega a clientes conectados a OTRA réplica', async () => {
    const user = await createUser('recepcionista');
    const onA = await connectAs(a.port, user.id);
    const onB = await connectAs(b.port, user.id);
    await new Promise((r) => setTimeout(r, 300)); // LISTEN activo en ambas réplicas
    const gotA = nextEvent<{ hello: string }>(onA, 'message:new');
    const gotB = nextEvent<{ hello: string }>(onB, 'message:new');
    emitToInbox('message:new', { hello: 'mundo' });
    expect(await gotA).toEqual({ hello: 'mundo' });
    expect(await gotB).toEqual({ hello: 'mundo' });
    onA.close();
    onB.close();
  });

  it('entrega eventos que superan el límite de 8000 bytes de NOTIFY', async () => {
    const user = await createUser('admin');
    const s = await connectAs(b.port, user.id);
    await new Promise((r) => setTimeout(r, 300));
    const big = 'x'.repeat(20_000);
    const got = nextEvent<{ big: string }>(s, 'notification:new');
    emitToUser(user.id, 'notification:new', { big });
    expect((await got).big).toHaveLength(20_000);
    s.close();
  });

  it('solo recibe la bandeja quien tiene permiso (el odontólogo no)', async () => {
    const dentist = await createUser('odontologo');
    const s = await connectAs(a.port, dentist.id);
    await new Promise((r) => setTimeout(r, 300));
    let received = false;
    s.on('message:new', () => (received = true));
    emitToInbox('message:new', { x: 1 });
    await new Promise((r) => setTimeout(r, 500));
    expect(received).toBe(false);
    s.close();
  });

  it('desactivar un usuario cierra sus sockets en todas las réplicas', async () => {
    const user = await createUser('recepcionista');
    const s = await connectAs(b.port, user.id);
    await new Promise((r) => setTimeout(r, 300));
    const closed = nextEvent<string>(s, 'disconnect');
    disconnectUser(user.id);
    expect(await closed).toBe('io server disconnect');
  });

  it('rechaza conexiones sin sesión válida o desde otro origen', async () => {
    const bad = ioClient(`http://127.0.0.1:${a.port}`, { transports: ['websocket'], extraHeaders: { cookie: 'mg_sid=falso' }, reconnection: false });
    await expect(nextEvent(bad, 'connect_error')).resolves.toBeTruthy();
    bad.close();
    const user = await createUser('admin');
    const { sessionId } = await createSession(user.id, { ip: null, userAgent: 't' });
    const token = await elevateSession(sessionId);
    const evil = ioClient(`http://127.0.0.1:${a.port}`, { transports: ['websocket'], extraHeaders: { cookie: `mg_sid=${token}`, origin: 'https://evil.example' }, reconnection: false });
    await expect(nextEvent(evil, 'connect_error')).resolves.toBeTruthy();
    evil.close();
  });
});

describe('Cola de trabajos distribuida', () => {
  it('varios workers en paralelo procesan cada trabajo exactamente una vez', async () => {
    const seen: string[] = [];
    registerJobHandler('test.contar', {
      async run(payload) {
        await new Promise((r) => setTimeout(r, 5));
        seen.push(String(payload.n));
      },
    });
    for (let i = 0; i < 40; i++) await enqueue('test.contar', { n: i });
    // Tres "instancias" compitiendo, cada una con 4 carriles.
    const counts = await Promise.all([workQueue(100, 4), workQueue(100, 4), workQueue(100, 4)]);
    expect(counts.reduce((x, y) => x + y, 0)).toBe(40);
    expect(new Set(seen).size).toBe(40);
    expect(seen).toHaveLength(40);
  });
});

describe('Arrendamientos del planificador', () => {
  it('una tarea solo corre en una instancia a la vez y el arrendamiento expira', async () => {
    await pool.query(`INSERT INTO scheduler_leases (name, holder, expires_at) VALUES ('t1', 'otra-instancia', now() + interval '1 minute')`);
    expect(await tryAcquireLease('t1', 60_000)).toBe(false);
    expect(await withLease('t1', 60_000, async () => undefined)).toBe(false);
    await pool.query(`UPDATE scheduler_leases SET expires_at = now() - interval '1 second' WHERE name = 't1'`);
    expect(await tryAcquireLease('t1', 60_000)).toBe(true);
    expect((await pool.query(`SELECT holder FROM scheduler_leases WHERE name = 't1'`)).rows[0].holder).toBe(HOLDER);
    await releaseLease('t1');
    let ran = false;
    expect(await withLease('t2', 60_000, async () => (ran = true))).toBe(true);
    expect(ran).toBe(true);
  });
});

describe('Límite de tasa compartido (PostgreSQL)', () => {
  it('cuenta intentos de forma global y reinicia la ventana', async () => {
    const store = new PostgresRateLimitStore('login');
    store.init({ windowMs: 60_000 } as never);
    expect((await store.increment('1.2.3.4|a@b.cl')).totalHits).toBe(1);
    expect((await store.increment('1.2.3.4|a@b.cl')).totalHits).toBe(2);
    // Otra "réplica" con su propia instancia del almacén ve el mismo contador.
    const other = new PostgresRateLimitStore('login');
    other.init({ windowMs: 60_000 } as never);
    expect((await other.increment('1.2.3.4|a@b.cl')).totalHits).toBe(3);
    await other.decrement('1.2.3.4|a@b.cl');
    expect((await store.get('1.2.3.4|a@b.cl'))?.totalHits).toBe(2);
    await pool.query(`UPDATE rate_limits SET reset_at = now() - interval '1 second'`);
    expect(await store.get('1.2.3.4|a@b.cl')).toBeUndefined();
    expect((await store.increment('1.2.3.4|a@b.cl')).totalHits).toBe(1);
    await store.resetKey('1.2.3.4|a@b.cl');
    expect(await store.get('1.2.3.4|a@b.cl')).toBeUndefined();
  });
});

describe('Auditoría con sellado asíncrono', () => {
  it('inserciones concurrentes sin candados; el sellado mantiene la cadena íntegra', async () => {
    await sealAuditLog();
    await Promise.all(Array.from({ length: 60 }, (_, i) => audit({ action: 'test.concurrente', metadata: { i } })));
    const pending = await pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE seq IS NULL`);
    expect(pending.rows[0].n).toBeGreaterThanOrEqual(60);
    expect(await sealAuditLog(25)).toBeGreaterThanOrEqual(60); // en lotes
    const v = await verifyAuditChain();
    expect(v).toMatchObject({ ok: true, pending: 0 });
    // No se puede insertar un registro "ya sellado" ni re-sellar uno existente.
    await pool.query(`INSERT INTO audit_log (action, seq, hash) VALUES ('test.falso', 999999, 'abc')`);
    const fake = await pool.query(`SELECT seq, hash FROM audit_log WHERE action = 'test.falso'`);
    expect(fake.rows[0]).toEqual({ seq: null, hash: null });
    await expect(pool.query(`UPDATE audit_log SET hash = 'x' WHERE seq = 1`)).rejects.toThrow(/solo inserción/);
  });
});
