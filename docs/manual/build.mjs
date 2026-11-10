// Arma el manual: numera capítulos, secciones y figuras, agrega las marcas numeradas sobre las
// capturas, genera el índice y calcula los números de página reales en dos pasadas (Edge → PDF).
// Uso (desde docs/manual): node build.mjs . ../Manual_de_uso_CRM_Magnolia.pdf
// Requiere Microsoft Edge. Las capturas están en img/ y las marcas numeradas en marks.json.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { launchEdge, sleep } from './cdp.mjs';

const DIR = process.argv[2];
const OUT = process.argv[3];
const state = { marks: JSON.parse(readFileSync(`${DIR}/marks.json`, 'utf8')) };
const src = readFileSync(`${DIR}/manual.src.html`, 'utf8');

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const strip = (s) => s.replace(/<[^>]+>/g, '').trim();

// ---------- capítulos y secciones ----------
const toc = [];
let ch = 0;
let sec = 0;
let body = src.replace(/<h([12])( class="([^"]*)")?( data-label="([^"]*)")?>([\s\S]*?)<\/h\1>/g, (m, lvl, _c, cls = '', _l, label, inner) => {
  if (lvl === '1') {
    if (cls.includes('front')) {
      const id = inner.includes('Índice') ? 'indice' : 'control';
      return `<h1 class="front" id="${id}">${inner}</h1>`;
    }
    if (cls.includes('annex')) {
      const id = label.toLowerCase().replace(/\s+/g, '-');
      toc.push({ lvl: 1, id, num: label.replace('Anexo ', ''), title: strip(inner), prefix: 'Anexo ' });
      sec = -1;
      return `<h1 class="chapter" id="${id}"><span class="n">${label}</span>${inner}</h1>`;
    }
    ch++;
    sec = 0;
    const id = `cap-${ch}`;
    toc.push({ lvl: 1, id, num: String(ch), title: strip(inner) });
    return `<h1 class="chapter" id="${id}"><span class="n">Capítulo ${ch}</span>${inner}</h1>`;
  }
  if (sec < 0) return m; // sin numeración dentro de anexos
  sec++;
  const id = `sec-${ch}-${sec}`;
  toc.push({ lvl: 2, id, num: `${ch}.${sec}`, title: strip(inner) });
  return `<h2 id="${id}"><span class="n">${ch}.${sec}</span>${inner}</h2>`;
});

// ---------- procedimientos ----------
const procs = [...body.matchAll(/<section class="proc" id="(p-\d+)" data-toc="([^"]+)">/g)].map((m) => ({ id: m[1], code: m[1].toUpperCase(), title: m[2] }));

// ---------- figuras ----------
const LEGEND = new Set(['tablero', 'metricas']);
const ANCHOR = { 'tablero:5': 'right', 'bandeja:7': 'left' };
let figN = 0;
const figNum = {};
body = body.replace(/<figure id="fig-([\w-]+)" data-img="([\w-]+)"( data-marks="([\w-]+)")?([^>]*)>([\s\S]*?)<\/figure>/g, (m, id, img, _dm, marksName, rest, inner) => {
  figN++;
  figNum[id] = figN;
  let overlay = '';
  let legend = '';
  const mk = marksName ? state.marks[marksName] : null;
  if (marksName && !mk) throw new Error(`Faltan marcas para ${marksName}`);
  if (mk) {
    const W = mk.width;
    const H = mk.height;
    const pct = (v, t) => `${((v / t) * 100).toFixed(3)}%`;
    for (const r of mk.marks) {
      const x = r.x + 3;
      const y = r.y + 3;
      const w = Math.max(8, r.w - 6);
      const h = Math.max(8, r.h - 6);
      overlay += `<span class="mk-box" style="left:${pct(x, W)};top:${pct(y, H)};width:${pct(w, W)};height:${pct(h, H)}"></span>`;
      const mode = ANCHOR[`${marksName}:${r.n}`] ?? (r.x < 16 || r.y < 16 ? 'inner' : 'corner');
      let cx = r.x;
      let cy = r.y;
      if (mode === 'right') [cx, cy] = [r.x + r.w, r.y + r.h / 2];
      if (mode === 'left') [cx, cy] = [r.x - 18, r.y + r.h / 2];
      if (mode === 'inner') [cx, cy] = [r.x + r.w / 2, r.y + Math.min(r.h / 2, 300)];
      cx = Math.min(Math.max(cx, 18), W - 18);
      cy = Math.min(Math.max(cy, 18), H - 18);
      overlay += `<span class="mk-num" style="left:${pct(cx, W)};top:${pct(cy, H)}">${r.n}</span>`;
    }
    if (LEGEND.has(marksName)) {
      legend = `<ol class="legend">${mk.marks.map((r) => `<li><span class="dot">${r.n}</span>${esc(r.label)}</li>`).join('')}</ol>`;
    }
  }
  const cap = inner.replace('<figcaption>', `<figcaption><b>Figura ${figN}.</b> `);
  return `<figure id="fig-${id}"${rest}><div class="frame"><img src="img/${img}.png" alt="">${overlay}</div>${legend}${cap}</figure>`;
});

// ---------- índice ----------
function tocHtml(pages) {
  const pg = (id) => (pages ? (pages[id] ?? '') : '00');
  const items = [];
  let open = false;
  for (const t of toc) {
    if (t.lvl === 1) {
      if (open) items.push('</ul></li>');
      const num = t.prefix ? `${t.prefix}${t.num}` : t.num;
      items.push(`<li class="l1"><a href="#${t.id}"><span class="num">${num}</span><span>${esc(t.title)}</span><span class="dots"></span><span class="pg">${pg(t.id)}</span></a><ul class="toc">`);
      open = true;
    } else {
      items.push(`<li class="l2"><a href="#${t.id}"><span class="num">${t.num}</span><span>${esc(t.title)}</span><span class="dots"></span><span class="pg">${pg(t.id)}</span></a></li>`);
    }
  }
  if (open) items.push('</ul></li>');
  const procItems = procs
    .map((p) => `<li class="l2"><a href="#${p.id}"><span class="num">${p.code}</span><span>${esc(p.title)}</span><span class="dots"></span><span class="pg">${pg(p.id)}</span></a></li>`)
    .join('');
  return `<ul class="toc">${items.join('')}</ul>
<h3 style="margin-top:14pt">Índice de procedimientos</h3><ul class="toc proc-toc">${procItems}</ul>`;
}

// ---------- PDF: páginas de cada destino ----------
function pdfDestPages(buf) {
  const s = buf.toString('latin1');
  const objs = new Map();
  for (const m of s.matchAll(/(\d+) 0 obj\b([\s\S]*?)\bendobj/g)) objs.set(Number(m[1]), m[2]);
  const catalog = [...objs.values()].find((b) => /\/Type\s*\/Catalog/.test(b));
  if (!catalog) throw new Error('PDF sin catálogo');
  const order = [];
  const walk = (num) => {
    const b = objs.get(num) ?? '';
    const kids = /\/Kids\s*\[([^\]]*)\]/.exec(b);
    if (/\/Type\s*\/Pages\b/.test(b) && kids) for (const k of kids[1].matchAll(/(\d+)\s+0\s+R/g)) walk(Number(k[1]));
    else order.push(num);
  };
  walk(Number(/\/Pages\s+(\d+)\s+0\s+R/.exec(catalog)[1]));
  const pageOf = new Map(order.map((n, i) => [n, i + 1]));
  const out = {};
  const destsRef = /\/Dests\s+(\d+)\s+0\s+R/.exec(catalog);
  const destsBody = destsRef ? objs.get(Number(destsRef[1])) : (/\/Dests\s*(<<[\s\S]*?>>)/.exec(catalog)?.[1] ?? '');
  for (const d of (destsBody ?? '').matchAll(/\/([^\s/[\]<>()]+)\s*\[\s*(\d+)\s+0\s+R/g)) {
    const name = d[1].replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    out[name] = pageOf.get(Number(d[2]));
  }
  return { pages: out, total: order.length };
}

// ---------- render ----------
const b = await launchEdge({ exe: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', profileDir: `${DIR}/edge-profile-pdf` });
const htmlPath = `${DIR}/manual.html`;
async function render(pages, file) {
  writeFileSync(htmlPath, body.replace('<!--TOC-->', tocHtml(pages)));
  const p = await b.newPage({ width: 1200, height: 900, dpr: 1 });
  await p.goto(pathToFileURL(htmlPath).href);
  await p.eval(`document.fonts.ready.then(() => Promise.all([...document.images].map((i) => i.complete ? 1 : new Promise((r) => { i.onload = i.onerror = r; }))))`);
  await sleep(500);
  await p.pdf(file, {
    printBackground: true,
    preferCSSPageSize: true,
    generateTaggedPDF: true,
    generateDocumentOutline: true,
    displayHeaderFooter: false,
  });
  return readFileSync(file);
}
try {
  const pass1 = await render(null, `${DIR}/pass1.pdf`);
  const { pages, total } = pdfDestPages(pass1);
  const missing = [...toc.map((t) => t.id), ...procs.map((p) => p.id)].filter((id) => !pages[id]);
  console.log(`pasada 1: ${total} páginas, ${Object.keys(pages).length} destinos${missing.length ? `, faltan: ${missing.join(', ')}` : ''}`);
  const pass2 = await render(pages, OUT);
  const check = pdfDestPages(pass2);
  const moved = Object.keys(pages).filter((k) => check.pages[k] !== pages[k]);
  console.log(`final: ${check.total} páginas${moved.length ? ` — ¡cambiaron: ${moved.join(', ')}!` : ', números de página verificados'}; ${figN} figuras; ${procs.length} procedimientos; ${(pass2.length / 1048576).toFixed(1)} MB`);
} finally {
  await b.close();
}
process.exit(0);
