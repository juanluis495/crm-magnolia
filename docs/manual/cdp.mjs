// Cliente mínimo del protocolo DevTools (Chrome/Edge) sin dependencias: Node 22+ trae WebSocket.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const HELPERS = `
window.__h = {
  norm(s) { return (s || '').replace(/\\s+/g, ' ').trim(); },
  vis(e) { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none'; },
  all(sel, root) { return [...(root || document).querySelectorAll(sel)].filter((e) => __h.vis(e)); },
  find(spec) {
    const root = spec.within ? __h.find(spec.within) : document;
    if (!root) return null;
    if (spec.label) {
      const l = __h.all('label', root).find((x) => __h.norm(x.innerText).startsWith(spec.label));
      return l ? (l.htmlFor ? document.getElementById(l.htmlFor) : l.querySelector('input,select,textarea')) : null;
    }
    const els = __h.all(spec.css || '*', root);
    if (spec.text === undefined) return els[spec.index || 0] || null;
    const exact = els.filter((e) => __h.norm(e.innerText || e.value || e.getAttribute('aria-label')) === spec.text);
    if (exact.length) return exact[spec.index || 0];
    const partial = els.filter((e) => __h.norm(e.innerText || e.getAttribute('aria-label')).includes(spec.text));
    // el elemento más interno que contiene el texto
    const inner = partial.filter((e) => !partial.some((o) => o !== e && e.contains(o)));
    return inner[spec.index || 0] || null;
  },
  rect(e) { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; },
};`;

export async function launchEdge({ exe, profileDir }) {
  profileDir = path.resolve(profileDir); // Edge no acepta rutas relativas para el perfil
  rmSync(profileDir, { recursive: true, force: true });
  mkdirSync(profileDir, { recursive: true });
  const proc = spawn(
    exe,
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--hide-scrollbars',
      '--disable-features=Translate,msEdgeTranslate,msUndersideButton',
      '--lang=es-CL',
      '--font-render-hinting=none',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  const portFile = path.join(profileDir, 'DevToolsActivePort');
  for (let i = 0; i < 150 && !existsSync(portFile); i++) await sleep(100);
  if (!existsSync(portFile)) throw new Error('Edge no abrió el puerto de depuración');
  const [port, wsPath] = readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
  const ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  return new Browser(ws, proc);
}

class Browser {
  constructor(ws, proc) {
    this.ws = ws;
    this.proc = proc;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Set();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej, method } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) rej(new Error(`${method}: ${msg.error.message}`));
        else res(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) l(msg);
      }
    };
    // Si la conexión se corta, los comandos pendientes fallan en vez de quedar colgados.
    ws.onclose = (ev) => {
      for (const { rej, method } of this.pending.values()) rej(new Error(`${method}: conexión cerrada (${ev.code} ${ev.reason || ''})`));
      this.pending.clear();
    };
    ws.onerror = (ev) => console.error('WebSocket error:', ev.message || ev.type);
  }
  send(method, params = {}, sessionId) {
    const id = ++this.seq;
    this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej, method }));
  }
  /** Cada página en su propio contexto: cookies separadas (un usuario por página). */
  async newPage(opts) {
    const { browserContextId } = await this.send('Target.createBrowserContext', { disposeOnDetach: true });
    const { targetId } = await this.send('Target.createTarget', { url: 'about:blank', browserContextId });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const page = new Page(this, sessionId);
    await page.init(opts);
    return page;
  }
  async close() {
    try {
      await this.send('Browser.close');
    } catch {
      /* ignorar */
    }
    try {
      this.proc.kill();
    } catch {
      /* ignorar */
    }
  }
}

export class Page {
  constructor(browser, sessionId) {
    this.b = browser;
    this.sessionId = sessionId;
  }
  send(method, params) {
    return this.b.send(method, params, this.sessionId);
  }
  async init({ width = 1440, height = 900, dpr = 2, mobile = false, css = '' } = {}) {
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.setViewport(width, height, dpr, mobile);
    await this.send('Emulation.setTimezoneOverride', { timezoneId: 'America/Santiago' });
    await this.send('Emulation.setLocaleOverride', { locale: 'es-CL' });
    const style = `(() => { const add = () => { if (document.getElementById('__shot')) return; const s = document.createElement('style'); s.id = '__shot'; s.textContent = ${JSON.stringify(css)}; (document.head || document.documentElement).appendChild(s); }; if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', add); else add(); })();`;
    await this.send('Page.addScriptToEvaluateOnNewDocument', { source: HELPERS + style });
  }
  setViewport(width, height, dpr = 2, mobile = false) {
    this.viewport = { width, height, dpr, mobile };
    return this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile });
  }
  async goto(url, readyExpr = null) {
    await this.send('Page.navigate', { url });
    await sleep(200);
    await this.waitFor('document.readyState === "complete"');
    if (readyExpr) await this.waitFor(readyExpr);
    await sleep(400);
  }
  async eval(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  async waitFor(expr, timeout = 20000) {
    const t0 = Date.now();
    let last;
    while (Date.now() - t0 < timeout) {
      try {
        if (await this.eval(`!!(${expr})`)) return;
      } catch (e) {
        last = e;
      }
      await sleep(150);
    }
    throw new Error(`Tiempo agotado esperando: ${expr}${last ? ` (${last.message})` : ''}`);
  }
  waitText(text, timeout) {
    return this.waitFor(`document.body && document.body.innerText.includes(${JSON.stringify(text)})`, timeout);
  }
  async rect(spec, { scroll = true } = {}) {
    await this.waitFor(`__h.find(${JSON.stringify(spec)})`);
    return this.eval(`(() => { const e = __h.find(${JSON.stringify(spec)}); ${scroll ? "e.scrollIntoView({ block: 'nearest', inline: 'nearest' });" : ''} return __h.rect(e); })()`);
  }
  async click(spec) {
    const r = await this.rect(spec);
    const x = r.x + r.width / 2;
    const y = r.y + r.height / 2;
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
    await sleep(250);
  }
  async type(spec, text, { clear = true } = {}) {
    await this.rect(spec);
    await this.eval(`(() => { const e = __h.find(${JSON.stringify(spec)}); e.focus(); ${clear ? 'if (e.select) e.select();' : ''} })()`);
    if (clear) await this.key('Backspace');
    await this.send('Input.insertText', { text });
    await sleep(150);
  }
  async select(spec, option) {
    await this.rect(spec);
    const ok = await this.eval(`(() => {
      const e = __h.find(${JSON.stringify(spec)});
      const o = [...e.options].find((x) => x.value === ${JSON.stringify(option)} || __h.norm(x.textContent) === ${JSON.stringify(option)});
      if (!o) return false;
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set;
      setter.call(e, o.value);
      e.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    if (!ok) throw new Error(`Opción no encontrada: ${option}`);
    await sleep(250);
  }
  async key(key) {
    const codes = { Enter: 13, Backspace: 8, Escape: 27, Tab: 9, ArrowDown: 40 };
    const base = { key, code: key, windowsVirtualKeyCode: codes[key] ?? 0 };
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(key === 'Enter' ? { text: '\r' } : {}) });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(150);
  }
  /** Captura la vista o un recorte (coordenadas CSS). */
  async shot(file, clip = null) {
    await sleep(350);
    const params = { format: 'png', captureBeyondViewport: false };
    if (clip) params.clip = { x: Math.max(0, clip.x), y: Math.max(0, clip.y), width: clip.width, height: clip.height, scale: 1 };
    const { data } = await this.send('Page.captureScreenshot', params);
    writeFileSync(file, Buffer.from(data, 'base64'));
    return clip ?? { x: 0, y: 0, width: this.viewport.width, height: this.viewport.height };
  }
  /** Recorte alrededor de un elemento, con margen, limitado a la vista. */
  async clipOf(spec, pad = 16, extra = {}) {
    const r = await this.rect(spec, { scroll: false });
    const x = Math.max(0, r.x - pad);
    const y = Math.max(0, r.y - pad);
    const w = Math.min(this.viewport.width - x, r.width + pad * 2 + (extra.w ?? 0));
    const h = Math.min(this.viewport.height - y, r.height + pad * 2 + (extra.h ?? 0));
    return { x, y, width: Math.round(w), height: Math.round(h) };
  }
  /** PDF entregado por partes (IO.read): evita un único mensaje gigante por el WebSocket. */
  async pdf(file, opts) {
    const { stream } = await this.send('Page.printToPDF', { ...opts, transferMode: 'ReturnAsStream' });
    const chunks = [];
    for (;;) {
      const { data, base64Encoded, eof } = await this.send('IO.read', { handle: stream, size: 1 << 20 });
      chunks.push(Buffer.from(data, base64Encoded ? 'base64' : 'binary'));
      if (eof) break;
    }
    await this.send('IO.close', { handle: stream });
    writeFileSync(file, Buffer.concat(chunks));
  }
}
