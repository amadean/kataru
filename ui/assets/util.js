// Small shared helpers. All document text goes through textContent, never innerHTML.
const NS = 'http://www.w3.org/2000/svg';
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export function icon(name, cls = 'ico') {
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(NS, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

export function setIcon(btn, name) {
  const use = btn.querySelector('use');
  if (use) use.setAttribute('href', '#i-' + name);
}

// ---------- API (same origin only) ----------
function errText(data, r) {
  const d = data && (data.detail ?? data.error);
  if (typeof d === 'string') return d;
  if (Array.isArray(d)) return d.map((x) => x.msg || JSON.stringify(x)).join('; ');
  if (d) return JSON.stringify(d);
  return `${r.status} ${r.statusText || 'Request failed'}`;
}
async function req(method, url, body, opts = {}) {
  // Inside the Tauri app the Rust side serves this same contract (ui/assets/bridge.js).
  if (typeof window !== 'undefined' && window.LoreleiBridge) return window.LoreleiBridge.request(method, url, body, opts);
  const init = { method, headers: {}, ...opts };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
  let r;
  try { r = await fetch(url, init); }
  catch (e) { if (e.name === 'AbortError') throw e; throw new Error('Kataru is not reachable. Check the connection and try again.'); }
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json().catch(() => null) : await r.text().catch(() => null);
  if (!r.ok) { const e = new Error(errText(data, r)); e.status = r.status; e.data = data; throw e; }
  return data;
}
export const api = {
  get: (u, o) => req('GET', u, undefined, o),
  put: (u, b, o) => req('PUT', u, b, o),
  post: (u, b, o) => req('POST', u, b, o),
  patch: (u, b) => req('PATCH', u, b),
  del: (u, o) => req('DELETE', u, undefined, o),
};
export const enc = encodeURIComponent;

// ---------- formatting ----------
export const KIND = {
  epub: ['Book', 'book'], pdf: ['PDF', 'file'], docx: ['Document', 'file'], txt: ['Text', 'file'], md: ['Text', 'file'],
  html: ['Web page', 'link'], url: ['Article', 'link'], image: ['Image', 'file'], paste: ['Note', 'paste'],
  podcast: ['Conversation', 'chat'], audiobook: ['Audiobook', 'headphones'],
  webnovel: ['Webnovel', 'globe2'], gutenberg: ['Classic', 'book'],
};
export const kindLabel = (k) => (KIND[k] || ['Document'])[0];
export const kindIcon = (k) => (KIND[k] || ['', 'file'])[1];

export function byline(doc) {
  const k = kindLabel(doc.kind);
  const a = (doc.author || '').trim();
  return a && a.toLowerCase() !== k.toLowerCase() ? `${k} · ${a}` : k;
}

export function fmtMin(min) {
  const m = Math.max(0, Math.round(min || 0));
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  const hh = Math.floor(m / 60), mm = m % 60;
  return mm ? `${hh} h ${mm} min` : `${hh} h`;
}
// Started but under 1% reads "<1%", never a contradictory "0%" next to a moving bar.
export const pct = (x) => {
  const v = Math.min(1, Math.max(0, x || 0));
  return v > 0 && v < 0.01 ? '<1%' : `${Math.floor(v * 100)}%`;
};

export function docLeft(doc) {
  if ((doc.progress || 0) >= 0.995) return { big: 'Finished', small: `${fmtMin(doc.minutes)} in all` };
  if (!doc.progress) return { big: 'New', small: `${fmtMin(doc.minutes_left ?? doc.minutes)} to listen` };
  return { big: pct(doc.progress), small: `${fmtMin(doc.minutes_left)} left` };
}

// ---------- languages ----------
export const LANG = {
  en: 'English', zh: 'Chinese', ja: 'Japanese', ko: 'Korean', hi: 'Hindi', bn: 'Bengali', pa: 'Punjabi',
  gu: 'Gujarati', or: 'Odia', ta: 'Tamil', te: 'Telugu', kn: 'Kannada', ml: 'Malayalam', si: 'Sinhala',
  th: 'Thai', lo: 'Lao', my: 'Burmese', ka: 'Georgian', hy: 'Armenian', he: 'Hebrew', ar: 'Arabic',
  fa: 'Persian', ur: 'Urdu', ru: 'Russian', el: 'Greek', am: 'Amharic', es: 'Spanish', fr: 'French',
  de: 'German', pt: 'Portuguese', it: 'Italian', nl: 'Dutch', id: 'Indonesian', tr: 'Turkish',
};
export const langName = (code) => LANG[String(code || '').toLowerCase()] || String(code || '').toUpperCase();

// ---------- covers ----------
// Studio clothbound & nocturnal poster palettes: [top, bottom, accent-tint]
const POSTER_PALETTES = [
  ['#3B2D22', '#1C1510', '#EAB564'], // Nocturne Espresso & Gold
  ['#2A233E', '#141020', '#B5A6F0'], // Twilight Plum
  ['#1A3B36', '#0D1F1C', '#7DD3C4'], // Deep Rhine Jade
  ['#1E3346', '#0E1A26', '#89C4EC'], // Midnight Marine
  ['#472729', '#211112', '#E59B9E'], // Crimson Velvet
  ['#3D3520', '#1D190F', '#DFC47B'], // Antique Brass
  ['#25372C', '#111B15', '#8FD1A9'], // Forest Moss
  ['#36283B', '#19121C', '#D2A6E0'], // Dusk Orchid
  ['#23363C', '#101B1F', '#86C9D8'], // Slate Fjord
];
const KIND_PALETTE = {
  epub: 2, pdf: 5, docx: 3, txt: 6, md: 6, html: 8, url: 8,
  image: 7, paste: 0, podcast: 2, audiobook: 3, gutenberg: 5, webnovel: 0,
};
function hash(s) {
  let x = 2166136261;
  for (const c of String(s || '')) {
    x ^= c.charCodeAt(0);
    x = Math.imul(x, 16777619);
  }
  return x >>> 0;
}

export function cover(doc, cls = 'cover') {
  if (doc.cover) {
    const img = h('img', { class: cls, src: doc.cover, alt: '', loading: 'lazy', decoding: 'async' });
    img.addEventListener('error', () => img.replaceWith(tcover(doc, cls)), { once: true });
    return img;
  }
  return tcover(doc, cls);
}
export function tcover(doc, cls = 'cover') {
  const n = hash(`${doc.title || ''}|${doc.id || ''}`);
  const idx = n % POSTER_PALETTES.length;
  const [c1, c2, cHi] = POSTER_PALETTES[idx];
  const el = h('div', { class: `${cls} tcover`, 'aria-hidden': 'true' });
  el.style.setProperty('--tc-bg', c1);
  el.style.setProperty('--tc-bg2', c2);
  el.style.setProperty('--tc-hi', cHi);
  const title = doc.title || 'Untitled', L = title.length;
  el.style.setProperty('--tc-fs', L <= 16 ? '16.5cqi' : L <= 34 ? '14cqi' : L <= 60 ? '11.5cqi' : '10cqi');
  el.append(h('span', { class: 'tcover__t', text: title }));
  const foot = h('span', { class: 'tcover__foot' }, h('span', { class: 'tcover__rule' }));
  if (doc.kind === 'podcast') {
    const w = h('span', { class: 'tcover__waves' });
    for (let i = 0; i < 6; i++) { const b = h('i'); b.style.height = `${30 + ((n >> i) % 7) * 10}%`; w.append(b); }
    foot.append(w);
  } else if (doc.author) {
    foot.append(h('span', { class: 'tcover__a', text: doc.author }));
  }
  el.append(foot);
  return el;
}

// ---------- voices ----------
const voiceCache = new Map();
function voiceStore() {
  try { return JSON.parse(localStorage.getItem('lorelei:voices') || '{}'); } catch { return {}; }
}
export function getVoice(id) {
  if (!id) return Promise.resolve(null);
  if (!voiceCache.has(id)) {
    if (!navigator.onLine) {
      const hit = voiceStore()[id];
      return Promise.resolve(hit ? { id, title: hit.title, cover: hit.cover || null } : { id, title: 'Voice' });
    }
    voiceCache.set(id, api.get(`/api/voices/${enc(id)}`)
      .then((v) => { rememberVoice(v); return v; })
      .catch(() => ({ id, title: 'Voice' })));
  }
  return voiceCache.get(id);
}
export function rememberVoice(v) {
  if (!v || !v.id) return;
  voiceCache.set(v.id, Promise.resolve(v));
  try {
    const all = voiceStore();
    all[v.id] = { title: v.title || '', cover: v.cover || '' };
    localStorage.setItem('lorelei:voices', JSON.stringify(all));
  } catch { /* private mode */ }
}
export function fillFace(el, v) {
  el.replaceChildren();
  el.textContent = ((v && v.title) || '?').trim().charAt(0).toUpperCase();
  if (v && v.cover && /^https:\/\/[^/]*fish\.audio\//.test(v.cover)) {
    const img = h('img', { src: v.cover, alt: '', loading: 'lazy', decoding: 'async' });
    img.addEventListener('error', () => img.remove(), { once: true });
    el.append(img);
  }
  return el;
}

// ---------- toast ----------
let toastTimer = 0;
export function toast(text, { action, onAction, ms = 4000 } = {}) {
  const t = $('#toast'), b = $('#toastAct');
  clearTimeout(toastTimer);
  $('#toastText').textContent = text;
  b.hidden = !action;
  b.textContent = action || '';
  b.onclick = action ? () => { t.hidden = true; onAction && onAction(); } : null;
  t.hidden = false;
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

// ---------- sheets ----------
export function openSheet(d) {
  if (!d.open) d.showModal();
}
export function closeSheet(d) { if (d.open) d.close(); }
export function wireSheets() {
  for (const d of $$('dialog.sheet')) {
    d.addEventListener('click', (e) => {
      if (e.target === d) d.close();
      if (e.target.closest('.js-close')) d.close();
    });
  }
}
export function pressable(el) {
  const down = () => el.classList.add('is-down');
  const up = () => el.classList.remove('is-down');
  el.addEventListener('pointerdown', down);
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) el.addEventListener(ev, up);
  return () => { down(); setTimeout(up, 110); };
}
