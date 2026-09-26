import { beforeEach, describe, expect, it } from 'vitest';
import { app, codeFor, createUser, login, pool, request, resetDb } from '../helpers.js';

beforeEach(resetDb);

describe('Autenticación con 2FA obligatorio (RNF2, HU12)', () => {
  it('flujo completo: login -> configurar 2FA -> verificar -> cambiar contraseña -> acceso', async () => {
    const user = await createUser('recepcionista', { totp: false, mustChange: true });
    const agent = request.agent(app);

    const s0 = await agent.get('/api/auth/session');
    expect(s0.body).toEqual({ authenticated: false });

    const l = await agent.post('/api/auth/login').send({ email: user.email.toUpperCase(), password: user.password });
    expect(l.status).toBe(200);
    expect(l.body.stage).toBe('mfa_setup_required');
    const csrf = l.body.csrfToken;
    expect(l.headers['set-cookie'][0]).toMatch(/HttpOnly/i);
    expect(l.headers['set-cookie'][0]).toMatch(/SameSite=Strict/i);

    // Antes del 2FA no hay acceso a la API
    expect((await agent.get('/api/leads')).status).toBe(401);

    const setup = await agent.post('/api/auth/2fa/setup').set('X-CSRF-Token', csrf).send();
    expect(setup.status).toBe(200);
    expect(setup.body.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    const secret = setup.body.secret as string;

    const bad = await agent.post('/api/auth/2fa/verify').set('X-CSRF-Token', csrf).send({ code: '000000' });
    expect(bad.status).toBe(401);

    const ok = await agent.post('/api/auth/2fa/verify').set('X-CSRF-Token', csrf).send({ code: codeFor(secret) });
    expect(ok.status).toBe(200);

    const s1 = await agent.get('/api/auth/session');
    expect(s1.body.stage).toBe('password_change_required');
    expect((await agent.get('/api/leads')).status).toBe(403);

    const weak = await agent.post('/api/auth/change-password').set('X-CSRF-Token', csrf).send({ currentPassword: user.password, newPassword: 'corta' });
    expect(weak.status).toBe(400);
    expect(weak.body.error.code).toBe('WEAK_PASSWORD');

    const cp = await agent
      .post('/api/auth/change-password')
      .set('X-CSRF-Token', csrf)
      .send({ currentPassword: user.password, newPassword: 'Nueva-Clave-Segura-2026' });
    expect(cp.status).toBe(200);

    const s2 = await agent.get('/api/auth/session');
    expect(s2.body.stage).toBe('active');
    expect(s2.body.user.permissions).toContain('inbox:read');
    expect((await agent.get('/api/leads')).status).toBe(200);

    const audit = await pool.query(`SELECT action FROM audit_log WHERE entity_id = $1 ORDER BY seq`, [user.id]);
    const actions = audit.rows.map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(['auth.mfa_enrolled', 'auth.login_success', 'auth.password_changed', 'auth.login_failed']));
  });

  it('mensaje genérico para usuario inexistente o contraseña incorrecta (sin enumeración)', async () => {
    const user = await createUser('admin');
    const a = await request(app).post('/api/auth/login').send({ email: 'noexiste@test.cl', password: 'x' });
    const b = await request(app).post('/api/auth/login').send({ email: user.email, password: 'incorrecta' });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.error.message).toBe(b.body.error.message);
  });

  it('bloquea la cuenta 15 minutos tras 5 intentos fallidos', async () => {
    const user = await createUser('recepcionista');
    for (let i = 1; i <= 4; i++) {
      const r = await request(app).post('/api/auth/login').send({ email: user.email, password: 'mala' });
      expect(r.status).toBe(401);
    }
    const fifth = await request(app).post('/api/auth/login').send({ email: user.email, password: 'mala' });
    expect(fifth.status).toBe(423);
    expect(fifth.body.error.code).toBe('ACCOUNT_LOCKED');
    // Ni siquiera la contraseña correcta funciona mientras está bloqueada
    const good = await request(app).post('/api/auth/login').send({ email: user.email, password: user.password });
    expect(good.status).toBe(423);
    const row = await pool.query(`SELECT locked_until > now() + interval '14 minutes' AS ok FROM users WHERE id = $1`, [user.id]);
    expect(row.rows[0].ok).toBe(true);
  });

  it('los códigos 2FA fallidos también cuentan para el bloqueo', async () => {
    const user = await createUser('admin');
    const agent = request.agent(app);
    const l = await agent.post('/api/auth/login').send({ email: user.email, password: user.password });
    expect(l.body.stage).toBe('mfa_required');
    let last;
    for (let i = 0; i < 5; i++) {
      last = await agent.post('/api/auth/2fa/verify').set('X-CSRF-Token', l.body.csrfToken).send({ code: '111111' });
    }
    expect(last!.status).toBe(423);
  });

  it('impide reutilizar un código 2FA (anti-replay)', async () => {
    const user = await createUser('admin');
    const code = codeFor(user.secret);
    const a1 = request.agent(app);
    const l1 = await a1.post('/api/auth/login').send({ email: user.email, password: user.password });
    expect((await a1.post('/api/auth/2fa/verify').set('X-CSRF-Token', l1.body.csrfToken).send({ code })).status).toBe(200);
    const a2 = request.agent(app);
    const l2 = await a2.post('/api/auth/login').send({ email: user.email, password: user.password });
    expect((await a2.post('/api/auth/2fa/verify').set('X-CSRF-Token', l2.body.csrfToken).send({ code })).status).toBe(401);
  });

  it('exige token CSRF en operaciones que modifican datos', async () => {
    const { agent, csrf } = await login(await createUser('admin'));
    const noToken = await agent.post('/api/quick-replies').send({ shortcut: '/x1', title: 't', body: 'b' });
    expect(noToken.status).toBe(403);
    expect(noToken.body.error.code).toBe('CSRF_INVALID');
    const wrong = await agent.post('/api/quick-replies').set('X-CSRF-Token', 'falso').send({ shortcut: '/x1', title: 't', body: 'b' });
    expect(wrong.status).toBe(403);
    const ok = await agent.post('/api/quick-replies').set('X-CSRF-Token', csrf).send({ shortcut: '/x1', title: 't', body: 'b' });
    expect(ok.status).toBe(201);
  });

  it('rota el token de sesión al verificar el 2FA (evita fijación de sesión)', async () => {
    const user = await createUser('admin');
    const agent = request.agent(app);
    const l = await agent.post('/api/auth/login').send({ email: user.email, password: user.password });
    const before = l.headers['set-cookie'][0].split(';')[0];
    const v = await agent.post('/api/auth/2fa/verify').set('X-CSRF-Token', l.body.csrfToken).send({ code: codeFor(user.secret) });
    const after = v.headers['set-cookie'][0].split(';')[0];
    expect(after).not.toBe(before);
    // El token anterior ya no sirve
    const old = await request(app).get('/api/leads').set('Cookie', before);
    expect(old.status).toBe(401);
  });

  it('logout revoca la sesión en el servidor', async () => {
    const { agent, csrf } = await login(await createUser('admin'));
    expect((await agent.post('/api/auth/logout').set('X-CSRF-Token', csrf)).status).toBe(200);
    expect((await agent.get('/api/leads')).status).toBe(401);
  });

  it('expira la sesión por inactividad', async () => {
    const { agent, user } = await login(await createUser('admin'));
    await pool.query(`UPDATE sessions SET last_seen_at = now() - interval '2 hours' WHERE user_id = $1`, [user.id]);
    const r = await agent.get('/api/leads');
    expect(r.status).toBe(401);
    expect(r.body.error.code).toBe('SESSION_EXPIRED');
  });

  it('un usuario desactivado pierde el acceso de inmediato', async () => {
    const { agent, user } = await login(await createUser('recepcionista'));
    await pool.query(`UPDATE users SET is_active = false WHERE id = $1`, [user.id]);
    expect((await agent.get('/api/leads')).status).toBe(401);
  });

  it('health check', async () => {
    const r = await request(app).get('/api/health');
    expect(r.body.status).toBe('ok');
    expect(r.headers['x-powered-by']).toBeUndefined();
    expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });
});
