// Webnovels & Extensions: audio-first 3-tier catalog & webnovel extension system for Lorelei.
//
// Tier 1: Universal OPDS 1.2 / 2.0 catalogs (Standard Ebooks, Calibre, Kavita, Komga...).
// Tier 2: Declarative JSON sources executed natively in Rust (Royal Road, Scribble Hub, custom JSON).
// Tier 3: LNReader `plugins.min.json` JS bundles run inside an isolated sandboxed Web Worker
//         whose ONLY network access goes through Rust's domain-scoped SSRF proxy (`/api/extensions/proxy`).
//
// Streamlined listening flow:
//   * 1-tap "Listen now": fetches Chapter 1 (or any chosen chapter #) immediately, opens Reader
//     with autoplay, and quietly streams the next chapters ahead in the background.
//   * Private WTR-Lab mode: optional per-novel on-the-fly chapter translation via your AI endpoint.
//   * Commute offline batching: +10 / +25 / +50 chapters + offline audio pre-voicing into SQLite.
//   * 1-tap deep-link repo install (`lorelei://add-repo?url=...` & `#/x/extensions?add_repo=...`).
//   * Start at any chapter / Jump to any chapter inside the Reader TOC (loads on demand).
//   * Unified All-sources search + paste any novel or repo URL directly in the search bar or ⌘K.

const API = '/api/extensions';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SHELF_TTL_MS = 5 * 60 * 1000;
const SILENT_SYNC_STALE_SEC = 6 * 3600;
const POPULAR_HINTS = [
  'royalroad', 'scribblehub', 'novelfire', 'novelbin', 'readnovelfull', 'ranobes',
  'wtr-lab', 'wtrlab', 'lightnovelpub', 'lightnovelworld', 'freewebnovel', 'boxnovel',
  'novelbuddy', 'novelfull', 'allnovel', 'wuxiaworld',
];
const TRANSLATE_LANGS = [
  ['', 'Off'],
  ['en', 'English (en)'],
  ['es', 'Spanish (es)'],
  ['fr', 'French (fr)'],
  ['de', 'German (de)'],
  ['pt', 'Portuguese (pt)'],
  ['ja', 'Japanese (ja)'],
  ['zh', 'Chinese (zh)'],
  ['ko', 'Korean (ko)'],
  ['ru', 'Russian (ru)'],
  ['ar', 'Arabic (ar)'],
  ['hi', 'Hindi (hi)'],
  ['id', 'Indonesian (id)'],
  ['vi', 'Vietnamese (vi)'],
];

// ---------------------------------------------------------------- Sandboxed LNReader Worker Runtime

// Built as a blob Worker: zero DOM, zero window, zero localStorage, zero __TAURI_INTERNALS__,
// and all native network APIs nulled before plugin code runs.
const WORKER_PREAMBLE = `'use strict';
const __post = self.postMessage.bind(self);
// Strip direct network & script-loading capabilities so plugin code can ONLY fetch via Rust proxy.
try { self.fetch = undefined; } catch {}
try { self.XMLHttpRequest = undefined; } catch {}
try { self.WebSocket = undefined; } catch {}
try { self.EventSource = undefined; } catch {}
try { self.importScripts = undefined; } catch {}

const __pending = new Map();
let __reqSeq = 1;

function __proxyFetch(url, init) {
  return new Promise((resolve, reject) => {
    const id = __reqSeq++;
    const timer = setTimeout(() => { __pending.delete(id); reject(new Error('Network request timed out')); }, 25000);
    __pending.set(id, {
      resolve: (res) => { clearTimeout(timer); resolve(res); },
      reject: (err) => { clearTimeout(timer); reject(err); },
    });
    const opts = init || {};
    const headers = {};
    if (opts.headers && typeof opts.headers === 'object') {
      if (typeof opts.headers.forEach === 'function') opts.headers.forEach((v, k) => { headers[k] = String(v); });
      else for (const k of Object.keys(opts.headers)) headers[k] = String(opts.headers[k]);
    }
    __post({
      kind: 'fetch',
      reqId: id,
      url: String(url),
      method: String(opts.method || 'GET').toUpperCase(),
      headers,
      body: opts.body != null ? String(opts.body) : null,
    });
  });
}

async function fetchApi(url, init) {
  const r = await __proxyFetch(url, init);
  const body = String(r.body || '');
  return {
    ok: r.status >= 200 && r.status < 300,
    status: r.status,
    url: r.url || String(url),
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? (r.content_type || '') : null) },
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}
async function fetchText(url, init) { const r = await fetchApi(url, init); return r.text(); }

// ---- Lightweight pure-JS HTML parser + Cheerio-compatible CSS selector engine ----
const VOID_TAGS = new Set(['area','base','br','col','embed','hr','img','input','link','meta','param','source','track','wbr']);
function decodeEnt(s) {
  return String(s || '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    const map = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '\\u2013', mdash: '\\u2014', lsquo: '\\u2018', rsquo: '\\u2019', ldquo: '\\u201c', rdquo: '\\u201d', hellip: '\\u2026' };
    return map[code] || m;
  });
}
function escapeHtml(s) { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function escapeAttr(s) { return escapeHtml(s).replace(/"/g, '&quot;'); }

function parseHtml(html) {
  const root = { type: 'root', tag: '', attrs: {}, children: [], parent: null };
  const stack = [root];
  const src = String(html || '');
  const len = src.length;
  let i = 0;
  const pushText = (txt) => {
    if (!txt) return;
    const parent = stack[stack.length - 1];
    parent.children.push({ type: 'text', text: decodeEnt(txt), parent });
  };
  while (i < len) {
    const lt = src.indexOf('<', i);
    if (lt < 0) { pushText(src.slice(i)); break; }
    if (lt > i) pushText(src.slice(i, lt));
    if (src.startsWith('<!--', lt)) {
      const end = src.indexOf('-->', lt + 4);
      i = end < 0 ? len : end + 3;
      continue;
    }
    if (src.startsWith('<!', lt) || src.startsWith('<?', lt)) {
      const end = src.indexOf('>', lt + 2);
      i = end < 0 ? len : end + 1;
      continue;
    }
    const gt = src.indexOf('>', lt + 1);
    if (gt < 0) { pushText(src.slice(lt)); break; }
    const raw = src.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!raw) continue;
    if (raw[0] === '/') {
      const closeTag = raw.slice(1).trim().toLowerCase().split(/\\s/)[0];
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k].tag === closeTag) { stack.length = k; break; }
      }
      continue;
    }
    const selfClose = raw.endsWith('/');
    const body = selfClose ? raw.slice(0, -1).trim() : raw;
    const sp = body.search(/\\s/);
    const tag = (sp < 0 ? body : body.slice(0, sp)).toLowerCase();
    const attrStr = sp < 0 ? '' : body.slice(sp + 1);
    const attrs = {};
    const re = /([a-zA-Z0-9_:\\-]+)(?:\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+)))?/g;
    let m;
    while ((m = re.exec(attrStr))) {
      attrs[m[1].toLowerCase()] = decodeEnt(m[2] ?? m[3] ?? m[4] ?? '');
    }
    const parent = stack[stack.length - 1];
    const el = { type: 'tag', tag, attrs, children: [], parent };
    parent.children.push(el);
    if (tag === 'script' || tag === 'style') {
      const closeRe = new RegExp('</' + tag + '\\\\s*>', 'i');
      const rest = src.slice(i);
      const cm = closeRe.exec(rest);
      if (cm) {
        if (cm.index > 0) el.children.push({ type: 'text', text: rest.slice(0, cm.index), parent: el });
        i += cm.index + cm[0].length;
      }
      continue;
    }
    if (!selfClose && !VOID_TAGS.has(tag)) stack.push(el);
  }
  return root;
}

function nodeText(n) {
  if (!n) return '';
  if (n.type === 'text') return n.text || '';
  if (n.tag === 'script' || n.tag === 'style') return '';
  return (n.children || []).map(nodeText).join('');
}
function nodeOuterHtml(n) {
  if (!n) return '';
  if (n.type === 'text') return escapeHtml(n.text);
  if (n.type === 'root') return (n.children || []).map(nodeOuterHtml).join('');
  let s = '<' + n.tag;
  for (const k of Object.keys(n.attrs || {})) s += ' ' + k + '="' + escapeAttr(n.attrs[k]) + '"';
  s += '>';
  if (VOID_TAGS.has(n.tag)) return s;
  s += (n.children || []).map(nodeOuterHtml).join('');
  return s + '</' + n.tag + '>';
}
function nodeInnerHtml(n) { return n && n.children ? n.children.map(nodeOuterHtml).join('') : ''; }

function matchSimple(el, part) {
  if (!el || el.type !== 'tag') return false;
  let rest = part.trim();
  if (!rest || rest === '*') return true;
  const notMatch = rest.match(/:not\\(([^)]+)\\)/);
  if (notMatch) {
    if (matchSimple(el, notMatch[1])) return false;
    rest = rest.replace(notMatch[0], '');
  }
  const pseudo = [];
  rest = rest.replace(/:([a-z-]+)(?:\\(([^)]*)\\))?/g, (_, p, arg) => { pseudo.push([p, arg || '']); return ''; });
  const attrChecks = [];
  rest = rest.replace(/\\[([^\\]]+)\\]/g, (_, expr) => { attrChecks.push(expr); return ''; });
  const tagM = rest.match(/^[a-zA-Z0-9_-]+/);
  if (tagM) {
    if (el.tag !== tagM[0].toLowerCase()) return false;
    rest = rest.slice(tagM[0].length);
  }
  const idM = rest.match(/#([a-zA-Z0-9_-]+)/);
  if (idM && (el.attrs.id || '') !== idM[1]) return false;
  const clsRe = /\\.([a-zA-Z0-9_-]+)/g;
  const classes = String(el.attrs.class || '').split(/\\s+/).filter(Boolean);
  let cm;
  while ((cm = clsRe.exec(rest))) {
    if (!classes.includes(cm[1])) return false;
  }
  for (const expr of attrChecks) {
    const am = expr.match(/^([^=~*^$|\\s]+)(?:([*^$|~]?=)(?:"([^"]*)"|'([^']*)'|([^\\s]+)))?$/);
    if (!am) continue;
    const k = am[1].toLowerCase();
    if (!(k in el.attrs)) return false;
    if (am[2]) {
      const want = am[3] ?? am[4] ?? am[5] ?? '';
      const val = String(el.attrs[k] || '');
      if (am[2] === '=' && val !== want) return false;
      if (am[2] === '*=' && !val.includes(want)) return false;
      if (am[2] === '^=' && !val.startsWith(want)) return false;
      if (am[2] === '$=' && !val.endsWith(want)) return false;
      if (am[2] === '~=' && !val.split(/\\s+/).includes(want)) return false;
    }
  }
  for (const [p, arg] of pseudo) {
    const sibs = el.parent ? el.parent.children.filter((c) => c.type === 'tag') : [el];
    const idx = sibs.indexOf(el);
    if (p === 'first-child' && idx !== 0) return false;
    if (p === 'last-child' && idx !== sibs.length - 1) return false;
    if (p === 'nth-child') {
      const n = parseInt(arg, 10);
      if (Number.isFinite(n) && idx + 1 !== n) return false;
    }
  }
  return true;
}

function querySingle(roots, sel) {
  const tokens = sel.trim().replace(/\\s*>\\s*/g, ' > ').split(/\\s+/).filter(Boolean);
  if (!tokens.length) return [];
  const collectDesc = (node, out) => {
    for (const c of node.children || []) {
      if (c.type === 'tag') { out.push(c); collectDesc(c, out); }
    }
  };
  let cur = [];
  for (const r of roots) collectDesc(r, cur);
  let first = tokens[0];
  let direct = false;
  if (first === '>') { direct = true; tokens.shift(); first = tokens[0]; }
  if (!first) return [];
  if (direct) {
    cur = [];
    for (const r of roots) for (const c of r.children || []) if (c.type === 'tag') cur.push(c);
  }
  cur = cur.filter((el) => matchSimple(el, first));
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i] === '>') { direct = true; continue; }
    const part = tokens[i];
    const next = [];
    const seen = new Set();
    for (const el of cur) {
      const cands = [];
      if (direct) {
        for (const c of el.children || []) if (c.type === 'tag') cands.push(c);
      } else collectDesc(el, cands);
      for (const c of cands) {
        if (!seen.has(c) && matchSimple(c, part)) { seen.add(c); next.push(c); }
      }
    }
    direct = false;
    cur = next;
  }
  return cur;
}

function queryAll(roots, selector) {
  const out = [];
  const seen = new Set();
  for (const part of String(selector || '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    for (const el of querySingle(roots, trimmed)) {
      if (!seen.has(el)) { seen.add(el); out.push(el); }
    }
  }
  return out;
}

function cheerioLoad(html) {
  const root = parseHtml(html);
  function wrap(nodes) {
    const arr = Array.isArray(nodes) ? nodes.filter(Boolean) : nodes ? [nodes] : [];
    const obj = {
      length: arr.length,
      get: (i) => (i == null ? arr.slice() : arr[i < 0 ? arr.length + i : i]),
      toArray: () => arr.slice(),
      eq: (i) => wrap(arr[i < 0 ? arr.length + i : i]),
      first: () => wrap(arr[0]),
      last: () => wrap(arr[arr.length - 1]),
      find: (s) => wrap(queryAll(arr, s)),
      filter: (s) => wrap(typeof s === 'function' ? arr.filter((n, i) => s.call(n, i, n)) : arr.filter((n) => matchSimple(n, s))),
      is: (s) => arr.some((n) => matchSimple(n, s)),
      each: (fn) => { arr.forEach((n, i) => fn.call(n, i, n)); return obj; },
      map: (fn) => wrap(arr.map((n, i) => fn.call(n, i, n)).filter((x) => x != null)),
      text: () => arr.map(nodeText).join(''),
      html: () => (arr[0] ? nodeInnerHtml(arr[0]) : null),
      attr: (k, v) => {
        if (!arr[0] || !arr[0].attrs) return undefined;
        const kl = String(k).toLowerCase();
        if (v !== undefined) { arr[0].attrs[kl] = String(v); return obj; }
        return arr[0].attrs[kl];
      },
      data: (k) => (arr[0] && arr[0].attrs ? arr[0].attrs['data-' + String(k).toLowerCase()] : undefined),
      children: (s) => {
        const kids = arr.flatMap((n) => (n.children || []).filter((c) => c.type === 'tag'));
        return wrap(s ? kids.filter((c) => matchSimple(c, s)) : kids);
      },
      parent: () => wrap(arr.map((n) => n.parent).filter((p) => p && p.type === 'tag')),
      closest: (s) => {
        const res = [];
        for (const n of arr) {
          let p = n;
          while (p && p.type === 'tag') { if (matchSimple(p, s)) { res.push(p); break; } p = p.parent; }
        }
        return wrap(res);
      },
      next: () => wrap(arr.map((n) => {
        if (!n.parent) return null;
        const sibs = n.parent.children.filter((c) => c.type === 'tag');
        return sibs[sibs.indexOf(n) + 1] || null;
      })),
      prev: () => wrap(arr.map((n) => {
        if (!n.parent) return null;
        const sibs = n.parent.children.filter((c) => c.type === 'tag');
        return sibs[sibs.indexOf(n) - 1] || null;
      })),
      remove: () => {
        for (const n of arr) {
          if (n.parent && n.parent.children) {
            const idx = n.parent.children.indexOf(n);
            if (idx >= 0) n.parent.children.splice(idx, 1);
          }
        }
        return obj;
      },
      [Symbol.iterator]: () => arr[Symbol.iterator](),
    };
    for (let i = 0; i < arr.length; i++) obj[i] = arr[i];
    return obj;
  }
  function $(sel, ctx) {
    if (!sel) return wrap([]);
    if (typeof sel === 'string') {
      const base = ctx ? (typeof ctx === 'string' ? queryAll([root], ctx) : (ctx.toArray ? ctx.toArray() : [ctx])) : [root];
      return wrap(queryAll(base, sel));
    }
    if (sel.toArray) return sel;
    return wrap(sel);
  }
  $.html = (el) => (el ? (el.toArray ? el.toArray().map(nodeOuterHtml).join('') : nodeOuterHtml(el)) : nodeInnerHtml(root));
  $.text = (el) => (el ? $(el).text() : nodeText(root));
  $.root = () => wrap([root]);
  return $;
}

class HtmlParser2 {
  constructor(cbs) { this.cbs = cbs || {}; this.buf = ''; }
  write(chunk) { this.buf += String(chunk || ''); }
  end() {
    const walk = (n) => {
      if (n.type === 'text') { if (this.cbs.ontext) this.cbs.ontext(n.text); return; }
      if (n.type === 'tag') {
        if (this.cbs.onopentag) this.cbs.onopentag(n.tag, n.attrs || {});
        for (const c of n.children || []) walk(c);
        if (this.cbs.onclosetag) this.cbs.onclosetag(n.tag);
        return;
      }
      for (const c of n.children || []) walk(c);
    };
    walk(parseHtml(this.buf));
    if (this.cbs.onend) this.cbs.onend();
  }
}

const __libs = {
  cheerio: { load: cheerioLoad, default: { load: cheerioLoad } },
  htmlparser2: { Parser: HtmlParser2 },
  '@libs/fetch': { fetchApi, fetchText, fetchProto: fetchApi },
  '@libs/defaultCover': { defaultCover: '' },
  '@libs/isAbsoluteUrl': { isUrlAbsolute: (u) => /^https?:\\/\\//i.test(String(u || '')) },
  '@libs/storage': { storage: { get: () => null, set: () => {}, delete: () => {} }, localStorage: { get: () => null, set: () => {} } },
  '@libs/novelStatus': { NovelStatus: { Unknown: 'Unknown', Ongoing: 'Ongoing', Completed: 'Completed', Licensed: 'Licensed', PublishingFinished: 'Publishing Finished', Cancelled: 'Cancelled', OnHiatus: 'On Hiatus' } },
  '@libs/filterInputs': { FilterTypes: { TextInput: 'Text', Picker: 'Picker', CheckboxGroup: 'Checkbox', Switch: 'Switch', ExcludableCheckboxGroup: 'XCheckbox' } },
  dayjs: Object.assign((d) => ({ format: () => String(d || ''), toISOString: () => new Date().toISOString() }), { extend: () => {} }),
};

function require(name) {
  if (name in __libs) return __libs[name];
  for (const k of Object.keys(__libs)) {
    if (name.endsWith(k)) return __libs[k];
  }
  return {};
}
const module = { exports: {} };
const exports = module.exports;
`;

const WORKER_EPILOGUE = `
const __plugin = (module.exports && (module.exports.default || module.exports)) || exports.default || exports;
function __abs(u) {
  const s = String(u || '').trim();
  if (!s) return '';
  if (/^https?:\\/\\//i.test(s)) return s;
  const site = String((__plugin && __plugin.site) || '').replace(/\\/+$/, '');
  if (!site) return s;
  return s.startsWith('/') ? site + s : site + '/' + s;
}
function __normNovels(list) {
  return (Array.isArray(list) ? list : []).map((n) => ({
    title: String(n.name || n.title || '').trim(),
    url: __abs(n.path || n.url || ''),
    path: String(n.path || n.url || ''),
    cover: __abs(n.cover || ''),
    author: String(n.author || ''),
    summary: String(n.summary || ''),
  })).filter((n) => n.title && n.url);
}
self.onmessage = async (ev) => {
  const msg = ev.data || {};
  if (msg.kind === 'fetchResult') {
    const p = __pending.get(msg.reqId);
    if (!p) return;
    __pending.delete(msg.reqId);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg.res);
    return;
  }
  if (msg.kind === 'call') {
    try {
      let data = null;
      if (msg.fn === 'popular') {
        const res = await __plugin.popularNovels(msg.page || 1, { showLatestNovels: false, filters: {} });
        data = { items: __normNovels(res), has_next: Array.isArray(res) && res.length >= 8 };
      } else if (msg.fn === 'search') {
        const res = await __plugin.searchNovels(String(msg.q || ''), msg.page || 1);
        data = { items: __normNovels(res), has_next: Array.isArray(res) && res.length >= 8 };
      } else if (msg.fn === 'novel') {
        const rawPath = String(msg.path || msg.url || '');
        const rel = (__plugin.site && rawPath.startsWith(__plugin.site)) ? rawPath.slice(__plugin.site.length).replace(/^\\//, '') : rawPath;
        let res;
        try { res = await __plugin.parseNovel(rel); }
        catch { res = await __plugin.parseNovel(rawPath); }
        const chapters = (Array.isArray(res && res.chapters) ? res.chapters : []).map((c, i) => ({
          index: i,
          title: String(c.name || c.title || ('Chapter ' + (i + 1))).trim(),
          url: __abs(c.path || c.url || ''),
          path: String(c.path || c.url || ''),
        })).filter((c) => c.url);
        data = {
          title: String((res && (res.name || res.title)) || 'Untitled').trim(),
          url: __abs((res && (res.path || res.url)) || rawPath),
          author: String((res && res.author) || '').trim(),
          cover: __abs((res && res.cover) || ''),
          summary: String((res && res.summary) || '').trim(),
          status: String((res && res.status) || '').trim(),
          chapters,
        };
      } else if (msg.fn === 'chapter') {
        const rawPath = String(msg.path || msg.url || '');
        const rel = (__plugin.site && rawPath.startsWith(__plugin.site)) ? rawPath.slice(__plugin.site.length).replace(/^\\//, '') : rawPath;
        let html;
        try { html = await __plugin.parseChapter(rel); }
        catch { html = await __plugin.parseChapter(rawPath); }
        data = { html: String(html || '') };
      }
      __post({ kind: 'reply', callId: msg.callId, data });
    } catch (err) {
      __post({ kind: 'reply', callId: msg.callId, error: String((err && err.message) || err || 'Plugin failed') });
    }
  }
};
__post({ kind: 'ready' });
`;

// ---------------------------------------------------------------- Feature Module

export default function init(host) {
  const { h, icon, toast, makeSheet, openSheet, closeSheet, tcover } = host.ui;
  const { api, enc } = host;

  const S = {
    tab: 'browse',       // 'browse' | 'novels' | 'repos'
    sources: [],
    repos: [],
    novels: [],
    cookies: [],
    activeSource: 'all', // 'all' | specific source_id
    searchQ: '',
    globalMode: false,
    page: 1,
    nextUrl: '',
    hasNext: false,
    loading: false,
    error: '',
    items: [],
    groups: [],
    shelves: [],         // [{ source, items, error }] when activeSource === 'all' && !searchQ
    shelfCache: new Map(), // sourceId -> { items, at }
    metaLoaded: false,
    box: null,
    autoStreaming: new Map(), // docId -> in-flight Promise
    coverCache: new Map(),
    workers: new Map(),
    silentSyncDone: false,
  };

  // ---- Sandboxed LNReader JS Worker Pool ----

  async function getWorker(sourceId) {
    if (S.workers.has(sourceId)) return S.workers.get(sourceId);
    const sc = await api.get(`${API}/sources/${enc(sourceId)}/script`);
    const blob = new Blob([
      WORKER_PREAMBLE,
      '\n(function(module, exports, require) {\n',
      sc.code,
      '\n})(module, exports, require);\n',
      WORKER_EPILOGUE,
    ], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url);
    const entry = { worker, url, calls: new Map(), callSeq: 1 };
    entry.ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Plugin worker failed to start.')), 8000);
      worker.addEventListener('message', (ev) => {
        if (ev.data && ev.data.kind === 'ready') { clearTimeout(t); resolve(); }
      }, { once: true });
      worker.addEventListener('error', (e) => {
        clearTimeout(t);
        reject(new Error(e.message || 'Plugin script error.'));
      }, { once: true });
    });
    worker.addEventListener('message', async (ev) => {
      const m = ev.data || {};
      if (m.kind === 'fetch') {
        try {
          const res = await api.post(`${API}/proxy`, {
            source_id: sourceId,
            url: m.url,
            method: m.method,
            headers: m.headers,
            body: m.body,
          });
          worker.postMessage({ kind: 'fetchResult', reqId: m.reqId, res });
        } catch (err) {
          worker.postMessage({ kind: 'fetchResult', reqId: m.reqId, error: err.message || 'Proxy error' });
        }
      } else if (m.kind === 'reply') {
        const c = entry.calls.get(m.callId);
        if (!c) return;
        entry.calls.delete(m.callId);
        if (m.error) c.reject(new Error(m.error));
        else c.resolve(m.data);
      }
    });
    S.workers.set(sourceId, entry);
    try { await entry.ready; }
    catch (e) { dropWorker(sourceId); throw e; }
    return entry;
  }

  function dropWorker(sourceId) {
    const e = S.workers.get(sourceId);
    if (!e) return;
    try { e.worker.terminate(); } catch { /* ignore */ }
    URL.revokeObjectURL(e.url);
    S.workers.delete(sourceId);
  }

  async function callWorker(sourceId, fn, payload = {}) {
    const entry = await getWorker(sourceId);
    const callId = entry.callSeq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        entry.calls.delete(callId);
        reject(new Error('Source took too long to respond.'));
      }, 30000);
      entry.calls.set(callId, {
        resolve: (d) => { clearTimeout(timer); resolve(d); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      entry.worker.postMessage({ kind: 'call', callId, fn, ...payload });
    });
  }

  // ---- Helpers ----

  const findSource = (id) => S.sources.find((s) => s.id === id) || null;
  const kindLabel = (k) => (k === 'opds' ? 'OPDS' : k === 'lnreader' ? 'Plugin' : 'Built-in');
  const normUrl = (u) => String(u || '').trim().replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase();
  const isHttpUrl = (s) => /^https?:\/\/\S+/i.test(String(s || '').trim());
  const findLibraryNovel = (url) => {
    const want = normUrl(url);
    if (!want) return null;
    return S.novels.find((n) => normUrl(n.novel_url) === want) || null;
  };
  const langLabel = (code) => ({
    all: 'All languages', en: 'English', ja: 'Japanese', zh: 'Chinese', ko: 'Korean',
    es: 'Spanish', fr: 'French', pt: 'Portuguese', ru: 'Russian', id: 'Indonesian',
    ar: 'Arabic', vi: 'Vietnamese', de: 'German', tr: 'Turkish', hi: 'Hindi',
  }[code] || String(code || '').toUpperCase());

  function makeTranslateSelect(currentVal = '') {
    const cur = String(currentVal || '').trim().toLowerCase();
    const sel = h('select', { class: 'well ext__select', 'aria-label': 'Auto-translate chapters' },
      ...TRANSLATE_LANGS.map(([code, label]) =>
        h('option', { value: code, text: label, selected: code === cur })));
    sel.value = cur;
    return sel;
  }

  function clearHashQuery() {
    const hStr = location.hash || '#/x/extensions';
    const qAt = hStr.indexOf('?');
    if (qAt < 0) return;
    const cleanHash = hStr.slice(0, qAt);
    try {
      history.replaceState(null, '', location.pathname + location.search + cleanHash);
    } catch {
      location.hash = cleanHash;
    }
  }

  async function copyText(str) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(str);
        return true;
      }
    } catch { /* fallback below */ }
    try {
      const ta = h('textarea', { value: str, readonly: true, style: 'position:fixed;opacity:0;pointer-events:none' });
      ta.value = str;
      document.body.append(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function coverEl(item, sourceId, cls = 'ext__cover') {
    const fallback = tcover({ id: item.url || item.title, title: item.title, author: item.author, kind: 'webnovel' }, cls);
    if (!item.cover) return fallback;
    const box = fallback;
    const key = `${sourceId}:${item.cover}`;
    queueMicrotask(async () => {
      try {
        let localUrl = S.coverCache.get(key);
        if (!localUrl) {
          const r = await api.get(`${API}/cover?source=${enc(sourceId || '')}&url=${enc(item.cover)}`);
          localUrl = r && r.url;
          if (localUrl) S.coverCache.set(key, localUrl);
        }
        if (!localUrl || !box.isConnected) return;
        const img = h('img', { class: cls, src: localUrl, alt: `Cover of ${item.title}`, loading: 'lazy', decoding: 'async' });
        img.addEventListener('error', () => img.replaceWith(fallback), { once: true });
        box.replaceWith(img);
      } catch { /* keep typographic cover */ }
    });
    return box;
  }

  async function waitJob(jobId, onDetail, maxPolls = 240) {
    for (let i = 0; i < maxPolls; i++) {
      const j = await api.get(`/api/jobs/${enc(jobId)}`);
      if (onDetail) onDetail(j);
      if (j.status === 'done') return String(j.result || '');
      if (j.status === 'error') throw new Error(j.detail || 'That task did not finish.');
      await sleep(500);
    }
    throw new Error('That task took too long.');
  }

  async function loadAllMeta() {
    const [sr, rp, nv, ck] = await Promise.all([
      api.get(`${API}/sources`).catch(() => ({ sources: [] })),
      api.get(`${API}/repos`).catch(() => ({ repos: [] })),
      api.get(`${API}/novels`).catch(() => ({ novels: [] })),
      api.get(`${API}/cookies`).catch(() => ({ cookies: [] })),
    ]);
    S.sources = sr.sources || [];
    S.repos = rp.repos || [];
    S.novels = nv.novels || [];
    S.cookies = ck.cookies || [];
    S.metaLoaded = true;
    if (S.activeSource !== 'all' && !S.sources.some((s) => s.id === S.activeSource && s.enabled)) {
      S.activeSource = 'all';
    }
  }

  async function ensureMeta() {
    if (!S.metaLoaded) await loadAllMeta();
  }

  function openAndPlay(docId, { chap = null } = {}) {
    if (host.reader && host.reader.requestAutoplay) {
      host.reader.requestAutoplay(docId, { chap });
    }
    host.store.go(docId);
  }

  async function fetchPopularForSource(src, { page = 1, useCache = true } = {}) {
    if (page === 1 && useCache) {
      const hit = S.shelfCache.get(src.id);
      if (hit && Date.now() - hit.at < SHELF_TTL_MS) return { items: hit.items, has_next: hit.has_next, next_url: hit.next_url };
    }
    let d;
    if (src.kind === 'lnreader') {
      d = await callWorker(src.id, 'popular', { page });
    } else {
      d = await api.get(`${API}/browse/${enc(src.id)}?mode=popular&page=${page}`);
    }
    const items = d.items || [];
    if (page === 1) {
      S.shelfCache.set(src.id, { items, has_next: !!d.has_next, next_url: d.next_url || '', at: Date.now() });
    }
    return { items, has_next: !!d.has_next, next_url: d.next_url || '' };
  }

  // ---- Browse, Unified Shelves & Global Search ----

  async function runAllShelves() {
    const enabled = S.sources.filter((s) => s.enabled);
    if (!enabled.length) { S.shelves = []; S.loading = false; paint(); return; }
    S.loading = true;
    S.globalMode = false;
    S.error = '';
    paint();
    // Show webnovel sources first, OPDS catalogs after, max 4 shelves at once to keep load snappy.
    const ordered = [
      ...enabled.filter((s) => s.kind !== 'opds'),
      ...enabled.filter((s) => s.kind === 'opds'),
    ].slice(0, 4);
    try {
      S.shelves = await Promise.all(ordered.map(async (src) => {
        try {
          const r = await fetchPopularForSource(src, { page: 1, useCache: true });
          return { source: src, items: r.items, error: '' };
        } catch (e) {
          return { source: src, items: [], error: e.message };
        }
      }));
    } finally {
      S.loading = false;
      paint();
    }
  }

  async function runBrowse({ page = 1, navUrl = '' } = {}) {
    if (S.activeSource === 'all') {
      if (S.searchQ.trim()) return runGlobalSearch();
      return runAllShelves();
    }
    const src = findSource(S.activeSource);
    if (!src) { S.items = []; paint(); return; }
    S.loading = true;
    S.globalMode = false;
    S.page = page;
    S.error = '';
    paint();
    try {
      let d;
      if (src.kind === 'lnreader') {
        d = S.searchQ.trim()
          ? await callWorker(src.id, 'search', { q: S.searchQ.trim(), page })
          : await fetchPopularForSource(src, { page, useCache: page === 1 });
      } else if (!S.searchQ.trim() && !navUrl && page === 1) {
        d = await fetchPopularForSource(src, { page: 1, useCache: true });
      } else {
        const params = new URLSearchParams();
        params.set('mode', S.searchQ.trim() ? 'search' : 'popular');
        if (S.searchQ.trim()) params.set('q', S.searchQ.trim());
        params.set('page', String(page));
        if (navUrl) params.set('url', navUrl);
        d = await api.get(`${API}/browse/${enc(src.id)}?${params.toString()}`);
      }
      S.items = d.items || [];
      S.nextUrl = d.next_url || '';
      S.hasNext = !!d.has_next;
    } catch (e) {
      S.items = [];
      S.error = e.message;
    } finally {
      S.loading = false;
      paint();
    }
  }

  // Stateless cross-source search (shared by Browse global search & ⌘K Command Palette).
  async function searchAll(rawQ) {
    const q = String(rawQ || '').trim();
    if (!q) return { query: '', groups: [] };
    await ensureMeta();
    const rustPromise = api.get(`${API}/search?q=${enc(q)}`).then((r) => r.groups || []).catch(() => []);
    const lnSources = S.sources.filter((s) => s.enabled && s.kind === 'lnreader');
    const lnPromises = lnSources.map(async (src) => {
      try {
        const r = await callWorker(src.id, 'search', { q, page: 1 });
        return { source: src, items: r.items || [], error: null };
      } catch (e) {
        return { source: src, items: [], error: e.message };
      }
    });
    const [rustGroups, lnGroups] = await Promise.all([rustPromise, Promise.all(lnPromises)]);
    const all = [...rustGroups, ...lnGroups];
    all.sort((a, b) => ((b.items && b.items.length) ? 1 : 0) - ((a.items && a.items.length) ? 1 : 0));
    return { query: q, groups: all };
  }

  async function runGlobalSearch() {
    const q = S.searchQ.trim();
    if (!q) { return runBrowse({ page: 1 }); }
    S.loading = true;
    S.globalMode = true;
    S.groups = [];
    S.error = '';
    paint();
    try {
      const res = await searchAll(q);
      S.groups = res.groups || [];
    } catch (e) {
      S.error = e.message;
    } finally {
      S.loading = false;
      paint();
    }
  }

  // ---- Deep-Link 1-Tap Repo Install & Smart URL Paste Resolver ----

  function openDeepLinkRepoSheet(repoUrl) {
    const sheet = makeSheet('extDeepLinkSheet', 'Add catalog repository', { small: true });
    sheet.head.textContent = 'Add catalog repository';
    let hostLabel = '';
    try { hostLabel = new URL(repoUrl).host; } catch { hostLabel = repoUrl; }
    const errEl = h('p', { class: 'small import__err', hidden: true });
    const addBtn = h('button', { class: 'key key--ink key--wide', type: 'button' },
      icon('plus'), h('span', { text: 'Add catalog repository' }));
    const cancelBtn = h('button', {
      class: 'key key--wide', type: 'button', text: 'Cancel',
      onclick: () => { clearHashQuery(); closeSheet(sheet.el); },
    });

    addBtn.addEventListener('click', async () => {
      addBtn.disabled = true;
      cancelBtn.disabled = true;
      errEl.hidden = true;
      addBtn.textContent = 'Adding catalog…';
      try {
        const added = await api.post(`${API}/repos`, { url: repoUrl });
        await loadAllMeta();
        clearHashQuery();
        closeSheet(sheet.el);
        toast(`Added ${added.repo.name} (${added.repo.count} sources)`);
        S.tab = added.repo.kind === 'opds' ? 'browse' : 'repos';
        paint();
        openRepoCatalog(added.repo);
      } catch (e) {
        errEl.textContent = e.message || 'Could not add that repository.';
        errEl.hidden = false;
        addBtn.disabled = false;
        cancelBtn.disabled = false;
        addBtn.replaceChildren(icon('plus'), h('span', { text: 'Add catalog repository' }));
      }
    });

    sheet.body.replaceChildren(
      h('p', { class: 'small muted', text: 'Confirm adding this third-party webnovel or OPDS catalog repository to Kataru:' }),
      h('p', { class: 'ext__row-title' },
        h('span', { text: hostLabel || 'Repository' }),
        h('span', { class: 'ext__badge', text: '1-tap link' })),
      h('p', { class: 'ext__deeplink-url', text: repoUrl }),
      errEl,
      h('div', { class: 'ext__foot' }, addBtn, cancelBtn));
    openSheet(sheet.el);
  }

  async function handleUrlPaste(rawUrl) {
    const url = String(rawUrl || '').trim();
    if (!url) return;
    if (/^(kataru|lorelei):\/\//i.test(url)) {
      try {
        const parsed = new URL(url.replace(/^(kataru|lorelei):\/\//i, 'https://'));
        const hName = (parsed.hostname || '').toLowerCase();
        if (hName === 'add-repo' || hName === 'add_repo' || hName === 'repo') {
          const target = (parsed.searchParams.get('url') || parsed.searchParams.get('repo') || '').trim();
          if (isHttpUrl(target)) { openDeepLinkRepoSheet(target); return; }
        } else if (hName === 'open') {
          const target = (parsed.searchParams.get('url') || '').trim();
          if (isHttpUrl(target)) return handleUrlPaste(target);
        }
      } catch { /* fall through */ }
    }
    await ensureMeta();
    try {
      const res = await api.post(`${API}/resolve-url`, { url });
      if (res.kind === 'repo') {
        toast('Adding catalog repository…');
        const added = await api.post(`${API}/repos`, { url });
        await loadAllMeta();
        toast(`Added ${added.repo.name} (${added.repo.count} sources)`);
        if (added.repo.kind !== 'opds') {
          openRepoCatalog(added.repo);
        } else {
          S.tab = 'browse';
          paint();
        }
        return;
      }
      if (res.kind === 'source' && res.source) {
        openItem({ title: 'Loading novel…', url: res.url }, res.source.id);
        return;
      }
      if (res.kind === 'disabled_source' && res.source) {
        await api.patch(`${API}/sources/${enc(res.source.id)}`, { enabled: true });
        await loadAllMeta();
        toast(`Enabled ${res.source.name}`);
        openItem({ title: 'Loading novel…', url: res.url }, res.source.id);
        return;
      }
      if (res.kind === 'installable') {
        const sheet = makeSheet('extInstallOpenSheet', `Open with ${res.name}?`, { small: true });
        sheet.head.textContent = `Install ${res.name}?`;
        const goBtn = h('button', { class: 'key key--ink key--wide', type: 'button' }, icon('download'), h('span', { text: `Install ${res.name} & open novel` }));
        goBtn.addEventListener('click', async () => {
          goBtn.disabled = true;
          goBtn.textContent = `Installing ${res.name}…`;
          try {
            const inst = await api.post(`${API}/sources/install`, { repo_id: res.repo_id, source_id: res.source_id });
            await loadAllMeta();
            closeSheet(sheet.el);
            openItem({ title: 'Loading novel…', url: res.url }, inst.source.id);
          } catch (e) {
            toast(e.message);
            goBtn.disabled = false;
            goBtn.textContent = `Install ${res.name} & open novel`;
          }
        });
        sheet.body.replaceChildren(
          h('p', { class: 'small muted', text: `This link matches "${res.name}" in your added repository. Install it to stream chapters and listen immediately.` }),
          goBtn);
        openSheet(sheet.el);
        return;
      }
      if (res.existing_doc_id && res.kind === 'web') {
        openAndPlay(res.existing_doc_id);
        return;
      }
      // Fallback: import any generic webpage/chapter via Lorelei's built-in URL importer
      toast('Importing link…');
      const fd = new FormData();
      fd.append('url', url);
      const imp = await api.post('/api/import', fd);
      const docId = (imp && imp.id) || (imp && imp.doc && imp.doc.id);
      if (docId) {
        openAndPlay(docId);
      } else {
        toast('Imported link to your library');
      }
    } catch (e) {
      toast(e.message);
    }
  }

  function openPasteLinkDialog() {
    const sheet = makeSheet('extPasteSheet', 'Listen from any link', { small: true });
    sheet.head.textContent = 'Listen from any link';
    const inp = h('input', { class: 'well', type: 'url', placeholder: 'https://www.royalroad.com/fiction/… or repo URL', 'aria-label': 'Novel or repository URL' });
    const go = h('button', { class: 'key key--ink key--wide', type: 'submit' }, icon('play', 'ico ico--fill'), h('span', { text: 'Open & listen' }));
    const form = h('form', {
      class: 'ext',
      onsubmit: async (e) => {
        e.preventDefault();
        const u = inp.value.trim();
        if (!u) return;
        closeSheet(sheet.el);
        await handleUrlPaste(u);
      },
    },
      h('p', { class: 'small muted', text: 'Paste a webnovel page, any webpage, an OPDS feed, or an LNReader plugins.min.json URL.' }),
      inp,
      go);
    sheet.body.replaceChildren(form);
    openSheet(sheet.el);
    setTimeout(() => inp.focus(), 60);
  }

  // ---- Instant 1-Tap Listen & On-Demand Chapter Jump ----

  async function startListening(detail, src, { startIndex = 0, stripTl = true, stripStats = false, autoQueue = true, translateLang = '', onStatus, sheetEl } = {}) {
    const existing = findLibraryNovel(detail.url);
    if (existing) {
      if (sheetEl) closeSheet(sheetEl);
      if (startIndex > 0) {
        await jumpToNovelChapter(existing.doc_id, startIndex, { onStatus });
      } else {
        openAndPlay(existing.doc_id);
      }
      return existing.doc_id;
    }

    const total = detail.chapters.length;
    const idx = Math.max(0, Math.min(startIndex, Math.max(0, total - 1)));
    const ch = detail.chapters[idx];
    if (onStatus) onStatus(translateLang ? `Opening & translating ${ch ? ch.title : `Chapter ${idx + 1}`}…` : `Opening ${ch ? ch.title : `Chapter ${idx + 1}`}…`);

    let docId;
    if (src.kind === 'lnreader') {
      const r = await callWorker(src.id, 'chapter', { url: ch.url, path: ch.path || ch.url });
      if (!r || !r.html) throw new Error('That chapter returned no readable text.');
      if (onStatus) onStatus(translateLang ? 'Translating & starting audio…' : 'Starting audio…');
      const saved = await api.post(`${API}/novels/add`, {
        source_id: src.id,
        novel_url: detail.url,
        title: detail.title,
        author: detail.author,
        cover: detail.cover,
        status: detail.status,
        chapters: detail.chapters,
        initial_html: [{ index: idx, title: ch.title, html: r.html }],
        tts_strip_tl: stripTl,
        tts_strip_stats: stripStats,
        auto_queue: autoQueue,
        translate_lang: translateLang || '',
      });
      docId = saved.doc_id || (saved.doc && saved.doc.id);
    } else {
      const saved = await api.post(`${API}/novels/add`, {
        source_id: src.id,
        url: detail.url,
        title: detail.title,
        author: detail.author,
        cover: detail.cover,
        status: detail.status,
        chapters: detail.chapters,
        initial_chapters: 1,
        start_index: idx,
        fast: true,
        tts_strip_tl: stripTl,
        tts_strip_stats: stripStats,
        auto_queue: autoQueue,
        translate_lang: translateLang || '',
      });
      docId = saved.doc_id || (saved.doc && saved.doc.id);
    }

    if (!docId) throw new Error('Could not save this novel.');
    if (sheetEl) closeSheet(sheetEl);

    // Jump straight into Reader and start audio immediately!
    openAndPlay(docId, { chap: 0 });

    // Silently prefetch the next 4 chapters ahead in the background while Chapter 1 speaks.
    loadAllMeta().then(() => {
      if (idx + 1 < total) {
        loadMoreForDoc(docId, { count: 4, fromIndex: idx + 1, silent: true }).catch(() => {});
      }
      paint();
    }).catch(() => {});

    return docId;
  }

  async function jumpToNovelChapter(docId, tocIndex, { onStatus, closeEl } = {}) {
    await ensureMeta();
    const nv = await api.get(`${API}/novels/${enc(docId)}`);
    const chapters = nv.chapters || [];
    const idx = Math.max(0, Math.min(tocIndex, Math.max(0, chapters.length - 1)));
    const ch = chapters[idx];
    if (!ch) throw new Error('Chapter not found.');

    let docChap = ch.loaded ? ch.doc_chap : null;
    if (docChap == null) {
      const src = findSource(nv.source_id);
      if (!src) throw new Error('Source not installed. Migrate this novel to another source.');
      if (onStatus) onStatus(`Loading ${ch.title}…`);
      if (src.kind === 'lnreader') {
        const r = await callWorker(src.id, 'chapter', { url: ch.url, path: ch.url });
        if (!r || !r.html) throw new Error('That chapter returned no readable text.');
        const lm = await api.post(`${API}/novels/${enc(docId)}/load-more`, {
          chapters_html: [{ index: ch.index, title: ch.title, html: r.html }],
        });
        docChap = lm.doc_chap;
      } else {
        const lm = await api.post(`${API}/novels/${enc(docId)}/load-more`, {
          count: 1,
          from_index: idx,
          fast: true,
        });
        docChap = lm.doc_chap;
      }
    }

    if (closeEl) closeSheet(closeEl);

    const R = host.reader && host.reader.R;
    if (R && R.id === docId && R.doc) {
      if (host.reader.appendReload) await host.reader.appendReload(docId);
      if (docChap != null && host.reader.jumpToChapter) {
        host.reader.jumpToChapter(docChap, { play: true });
      }
    } else {
      openAndPlay(docId, { chap: docChap });
    }

    // Quietly prefetch the next 4 chapters sequentially after the jumped chapter!
    if (idx + 1 < chapters.length) {
      loadMoreForDoc(docId, { count: 4, fromIndex: idx + 1, silent: true }).catch(() => {});
    }
    loadAllMeta().then(paint).catch(() => {});
    return docChap;
  }

  // ---- Novel Listen Sheet ----

  async function openItem(item, sourceId) {
    await ensureMeta();
    const src = findSource(sourceId);
    if (!src) return;
    if (src.kind === 'opds' && item.is_nav) {
      S.activeSource = sourceId;
      S.tab = 'browse';
      S.pendingNavUrl = item.url;
      if (location.hash !== '#/x/extensions') {
        location.hash = '#/x/extensions';
      } else {
        runBrowse({ page: 1, navUrl: item.url });
      }
      return;
    }
    const sheet = makeSheet('extNovelSheet', item.title || 'Novel');
    sheet.head.textContent = item.title || 'Novel';
    sheet.body.replaceChildren(h('p', { class: 'small muted ext__wait' }, h('span', { class: 'spin' }), 'Loading chapters…'));
    openSheet(sheet.el);

    if (src.kind === 'opds') {
      const addBtn = h('button', { class: 'key key--ink key--wide', type: 'button' }, icon('play', 'ico ico--fill'), h('span', { text: 'Download & listen now' }));
      addBtn.addEventListener('click', async () => {
        addBtn.disabled = true;
        addBtn.textContent = 'Downloading…';
        try {
          const r = await api.post(`${API}/novels/add`, {
            source_id: src.id, acquisition_url: item.acquisition_url || item.url, title: item.title,
          });
          closeSheet(sheet.el);
          openAndPlay(r.doc.id);
        } catch (e) {
          toast(e.message);
          addBtn.disabled = false;
          addBtn.replaceChildren(icon('play', 'ico ico--fill'), h('span', { text: 'Download & listen now' }));
        }
      });
      sheet.body.replaceChildren(
        h('div', { class: 'ext__detail' },
          coverEl(item, src.id),
          h('div', { class: 'ext__detail-meta' },
            h('p', { class: 'small muted', text: [item.author, src.name].filter(Boolean).join(' · ') }),
            item.summary ? h('p', { class: 'ext__detail-summary', text: item.summary }) : null,
            addBtn)));
      return;
    }

    let detail;
    try {
      if (src.kind === 'lnreader') {
        detail = await callWorker(src.id, 'novel', { url: item.url, path: item.path || item.url });
      } else {
        const d = await api.get(`${API}/novel/${enc(src.id)}?url=${enc(item.url)}`);
        detail = d.novel;
      }
    } catch (e) {
      const openSite = window.LoreleiBridge && item.url
        ? h('button', { class: 'key', type: 'button', text: 'Open site in browser', onclick: () => window.LoreleiBridge.openExternal(item.url).catch(() => {}) })
        : null;
      sheet.body.replaceChildren(h('p', { class: 'import__err small', text: e.message }), openSite);
      return;
    }

    sheet.head.textContent = detail.title || item.title || 'Novel';
    const existing = findLibraryNovel(detail.url);
    const total = (detail.chapters || []).length;

    const trSelect = makeTranslateSelect('');
    const stripTl = h('input', { class: 'switch', type: 'checkbox', checked: true });
    const stripStats = h('input', { class: 'switch', type: 'checkbox', checked: false });
    const autoQueue = h('input', { class: 'switch', type: 'checkbox', checked: true });
    const prog = h('p', { class: 'small muted', hidden: true });

    let startNum = 1;
    const chInput = h('input', {
      class: 'well', type: 'number', min: '1', max: String(Math.max(1, total)), value: '1',
      'aria-label': 'Start at chapter number',
    });

    const playLabel = h('span', {
      text: existing ? `Continue listening (${existing.loaded_count}/${existing.total_count} ch)` : 'Listen now · Ch. 1',
    });
    const playBtn = h('button', { class: 'key key--ink', type: 'button', disabled: !total },
      icon('play', 'ico ico--fill'), playLabel);

    const setBusy = (msg) => {
      playBtn.disabled = true;
      prog.hidden = false;
      prog.classList.remove('import__err');
      prog.textContent = msg;
    };
    const setErr = (msg) => {
      playBtn.disabled = false;
      prog.hidden = false;
      prog.classList.add('import__err');
      prog.textContent = msg;
    };

    const launchAt = async (zeroIdx) => {
      if (!total) return;
      try {
        setBusy(`Loading chapter ${zeroIdx + 1}…`);
        if (existing) {
          await jumpToNovelChapter(existing.doc_id, zeroIdx, { onStatus: setBusy, closeEl: sheet.el });
        } else {
          await startListening(detail, src, {
            startIndex: zeroIdx,
            stripTl: stripTl.checked,
            stripStats: stripStats.checked,
            autoQueue: autoQueue.checked,
            translateLang: trSelect.value,
            onStatus: setBusy,
            sheetEl: sheet.el,
          });
        }
      } catch (e) {
        setErr(e.message);
      }
    };

    chInput.addEventListener('input', () => {
      const n = Math.max(1, Math.min(total || 1, parseInt(chInput.value, 10) || 1));
      startNum = n;
      if (!existing) playLabel.textContent = n === 1 ? 'Listen now · Ch. 1' : `Listen from Ch. ${n}`;
    });

    playBtn.addEventListener('click', () => {
      if (existing) {
        closeSheet(sheet.el);
        openAndPlay(existing.doc_id);
      } else {
        launchAt(startNum - 1);
      }
    });

    const jumpGoBtn = h('button', { class: 'key', type: 'button', text: existing ? 'Jump & play' : 'Go', disabled: !total });
    jumpGoBtn.addEventListener('click', () => {
      const n = Math.max(1, Math.min(total || 1, parseInt(chInput.value, 10) || 1));
      launchAt(n - 1);
    });

    const ctaBox = h('div', { class: 'ext__cta' },
      h('div', { class: 'ext__cta-main' }, playBtn),
      total > 1 ? h('div', { class: 'ext__jump' },
        h('span', { text: existing ? 'Jump to chapter' : 'Already reading elsewhere? Start at ch.' }),
        chInput,
        h('span', { text: `of ${total}` }),
        jumpGoBtn) : null,
      prog);

    const cleanupDetails = h('details', { class: 'ext__adv' },
      h('summary', { text: 'Audio cleanup, auto-translate & auto-queue' }),
      h('div', { class: 'ext__adv-body' },
        h('label', { class: 'row' }, h('span', {}, 'Auto-translate chapters', h('span', { class: 'small muted', text: 'Translate chapters on the fly with your AI model' })), trSelect),
        h('label', { class: 'row' }, h('span', {}, 'Strip translator & Patreon notes', h('span', { class: 'small muted', text: 'Removes site watermarks and plugs' })), stripTl),
        h('label', { class: 'row' }, h('span', {}, 'Skip LitRPG stat boxes aloud', h('span', { class: 'small muted', text: 'Visible on screen, skipped by voice' })), stripStats),
        h('label', { class: 'row' }, h('span', {}, 'Auto-queue new chapters', h('span', { class: 'small muted', text: 'Adds releases to Up next' })), autoQueue)));

    // Filterable, clickable chapter list (tapping any chapter plays from it immediately!)
    let rev = false;
    let chFilter = '';
    let showLimit = 100;
    const tocFilter = h('input', { class: 'well', type: 'search', placeholder: 'Filter chapters by title or #…', 'aria-label': 'Filter chapters' });
    const revBtn = h('button', { class: 'key', type: 'button', text: 'Newest first' });
    const tocList = h('ol', { class: 'ext__chapters' });

    const drawToc = () => {
      const q = chFilter.toLowerCase();
      let list = detail.chapters || [];
      if (rev) list = [...list].reverse();
      if (q) {
        list = list.filter((c) => c.title.toLowerCase().includes(q) || String(c.index + 1).includes(q));
      }
      const frag = document.createDocumentFragment();
      for (const c of list.slice(0, showLimit)) {
        const btn = h('button', { class: 'ext__ch-btn', type: 'button' },
          h('span', { class: 'ext__ch-title', text: c.title }),
          h('span', { class: 'ext__ch-state', text: `▶ #${c.index + 1}` }));
        btn.addEventListener('click', () => launchAt(c.index));
        frag.append(h('li', { class: 'ext__ch' }, btn));
      }
      if (list.length > showLimit) {
        const more = h('button', { class: 'key key--wide', type: 'button', text: `Show more (${list.length - showLimit} remaining)` });
        more.addEventListener('click', () => { showLimit += 150; drawToc(); });
        frag.append(h('li', { class: 'ext__ch' }, more));
      }
      if (!list.length) {
        frag.append(h('li', { class: 'small muted', text: 'No matching chapters.' }));
      }
      tocList.replaceChildren(frag);
    };
    tocFilter.addEventListener('input', () => { chFilter = tocFilter.value.trim(); showLimit = 100; drawToc(); });
    revBtn.addEventListener('click', () => { rev = !rev; revBtn.textContent = rev ? 'Ch. 1 first' : 'Newest first'; drawToc(); });
    drawToc();

    sheet.body.replaceChildren(
      h('div', { class: 'ext__detail' },
        coverEl({ ...detail, url: detail.url }, src.id),
        h('div', { class: 'ext__detail-meta' },
          h('p', { class: 'small muted', text: [detail.author, detail.status, `${total} chapters`, src.name].filter(Boolean).join(' · ') }),
          detail.summary ? h('p', { class: 'ext__detail-summary', text: detail.summary }) : null)),
      ctaBox,
      !existing ? cleanupDetails : null,
      h('div', { class: 'ext__toc-bar' }, tocFilter, revBtn),
      tocList);
  }

  // ---- Background Stream, Batch Commute Offline, Pre-Voice, Sync & Migrate ----

  function loadMoreForDoc(docId, { count = 5, fromIndex = null, fast = false, silent = false, onStatus = null } = {}) {
    if (S.autoStreaming.has(docId)) return S.autoStreaming.get(docId);
    const p = (async () => {
      try {
        await ensureMeta();
        const nv = await api.get(`${API}/novels/${enc(docId)}`);
        const src = findSource(nv.source_id);
        if (!src) throw new Error('Source not installed. Migrate this novel to another source.');
        const startFrom = fromIndex != null ? fromIndex : (nv.next_index ?? 0);
        const unloaded = (nv.chapters || []).filter((c) => !c.loaded && c.index >= startFrom).slice(0, count);
        if (!unloaded.length) {
          if (onStatus) onStatus('All available chapters are already loaded.');
          if (!silent) toast('All available chapters are already loaded');
          return { added: 0, doc_chap: null };
        }

        if (src.kind === 'lnreader') {
          let totalAdded = 0;
          let firstChap = null;
          const totalTarget = unloaded.length;
          // Chunk LNReader worker downloads in loops of 5 chapters with live progress updates.
          for (let offset = 0; offset < totalTarget; offset += 5) {
            const slice = unloaded.slice(offset, offset + 5);
            const htmls = [];
            for (let j = 0; j < slice.length; j++) {
              const ch = slice[j];
              if (onStatus) onStatus(`Downloading chapter ${offset + j + 1} of ${totalTarget}…`);
              try {
                const r = await callWorker(src.id, 'chapter', { url: ch.url, path: ch.url });
                if (r && r.html) htmls.push({ index: ch.index, title: ch.title, html: r.html });
              } catch { /* skip single failed chapter */ }
              if (j + 1 < slice.length && totalTarget > 1) await sleep(200);
            }
            if (htmls.length) {
              if (onStatus) onStatus(`Saving chapters (${Math.min(offset + slice.length, totalTarget)}/${totalTarget})…`);
              const r = await api.post(`${API}/novels/${enc(docId)}/load-more`, { chapters_html: htmls });
              totalAdded += r.added || 0;
              if (firstChap == null && r.doc_chap != null) firstChap = r.doc_chap;
              if (r.added && host.reader && host.reader.appendReload) {
                await host.reader.appendReload(docId).catch(() => {});
              }
            }
          }
          if (onStatus) onStatus(totalAdded ? `Loaded ${totalAdded} chapter${totalAdded === 1 ? '' : 's'}.` : 'Could not fetch those chapters.');
          if (!silent && totalAdded) toast(`Loaded ${totalAdded} more chapter${totalAdded === 1 ? '' : 's'}`);
          loadAllMeta().then(paint).catch(() => {});
          return { added: totalAdded, doc_chap: firstChap };
        }

        const payload = { count: unloaded.length };
        if (fromIndex != null) payload.from_index = fromIndex;
        if (fast && unloaded.length === 1) payload.fast = true;
        if (onStatus) onStatus(`Loading ${unloaded.length} chapter${unloaded.length === 1 ? '' : 's'}…`);
        const r = await api.post(`${API}/novels/${enc(docId)}/load-more`, payload);
        let summary = '';
        if (r.job) {
          summary = await waitJob(r.job, (j) => {
            if (onStatus && j && j.detail) onStatus(j.detail);
          }, count > 10 ? 1200 : 300);
        }
        if (host.reader && host.reader.appendReload) await host.reader.appendReload(docId).catch(() => {});
        if (onStatus) onStatus(summary || `Loaded ${unloaded.length} chapter${unloaded.length === 1 ? '' : 's'}.`);
        if (!silent) toast(summary || `Loaded ${unloaded.length} more chapter${unloaded.length === 1 ? '' : 's'}`);
        loadAllMeta().then(paint).catch(() => {});
        return { added: r.added ?? unloaded.length, doc_chap: r.doc_chap ?? null };
      } catch (e) {
        if (onStatus) onStatus(e.message || 'Download failed.');
        if (!silent) toast(e.message);
        return { added: 0, doc_chap: null };
      } finally {
        S.autoStreaming.delete(docId);
      }
    })();
    S.autoStreaming.set(docId, p);
    return p;
  }

  async function prevoiceDoc(docId, { chapters = 10, onStatus = null } = {}) {
    try {
      if (onStatus) onStatus('Starting offline audio cache…');
      const r = await api.post(`${API}/novels/${enc(docId)}/prevoice`, { chapters });
      if (!r || !r.job) {
        if (onStatus) onStatus('Offline audio cache up to date.');
        toast('Offline audio ready');
        return;
      }
      const summary = await waitJob(r.job, (j) => {
        if (onStatus && j && j.detail) {
          const p = Math.round((j.progress || 0) * 100);
          onStatus(`${j.detail} (${p}%)`);
        }
      }, 1800);
      if (onStatus) onStatus(summary || 'Audio cached offline.');
      toast(summary || 'Audio cached for offline listening');
    } catch (e) {
      if (onStatus) onStatus(e.message || 'Could not cache audio offline.');
      toast(e.message || 'Could not cache audio offline.');
    }
  }

  function makeCommuteBatchRow(docId, { loadedCount = 0, totalCount = 0, onDone = null } = {}) {
    const remaining = Math.max(0, totalCount - loadedCount);
    const statusEl = h('p', { class: 'small muted ext__batch-status', hidden: true });
    const btns = [];
    const setStatus = (msg) => {
      statusEl.hidden = !msg;
      statusEl.textContent = msg || '';
    };
    const setDisabled = (busy) => {
      for (const b of btns) b.disabled = busy || (b.dataset.needMore === '1' && remaining <= 0);
    };

    for (const n of [10, 25, 50]) {
      const b = h('button', {
        class: 'key', type: 'button', text: `+${n} ch`,
        disabled: remaining <= 0, dataset: { needMore: '1' },
      });
      b.addEventListener('click', async () => {
        setDisabled(true);
        await loadMoreForDoc(docId, { count: n, onStatus: setStatus });
        if (onDone) await onDone();
        else setDisabled(false);
      });
      btns.push(b);
    }

    const voiceBtn = h('button', { class: 'key', type: 'button', title: 'Synthesize and cache the next 10 loaded chapters locally' },
      icon('headphones'), h('span', { text: 'Cache audio offline' }));
    voiceBtn.addEventListener('click', async () => {
      setDisabled(true);
      await prevoiceDoc(docId, { chapters: 10, onStatus: setStatus });
      setDisabled(false);
    });
    btns.push(voiceBtn);

    return h('div', { class: 'ext__batch' },
      h('div', { class: 'ext__batch-btns' }, ...btns),
      statusEl);
  }

  async function syncDoc(docId) {
    try {
      await ensureMeta();
      const nv = await api.get(`${API}/novels/${enc(docId)}`);
      const src = findSource(nv.source_id);
      if (!src) throw new Error('Source not installed.');
      let res;
      if (src.kind === 'lnreader') {
        const d = await callWorker(src.id, 'novel', { url: nv.novel_url, path: nv.novel_url });
        res = await api.post(`${API}/novels/${enc(docId)}/sync`, { chapters: d.chapters });
      } else {
        res = await api.post(`${API}/novels/${enc(docId)}/sync`, {});
      }
      await loadAllMeta();
      paint();
      toast(res.added ? `Found ${res.added} new chapter${res.added === 1 ? '' : 's'}${res.queued ? ' · queued' : ''}` : 'Already up to date');
    } catch (e) {
      toast(e.message);
    }
  }

  async function openMigrateSheet(nv) {
    await ensureMeta();
    const sheet = makeSheet('extMigrateSheet', `Migrate “${nv.title}”`);
    sheet.head.textContent = `Migrate “${nv.title}”`;
    sheet.body.replaceChildren(h('p', { class: 'small muted ext__wait' }, h('span', { class: 'spin' }), 'Searching other enabled sources…'));
    openSheet(sheet.el);

    const others = S.sources.filter((s) => s.enabled && s.kind !== 'opds' && s.id !== nv.source_id);
    if (!others.length) {
      sheet.body.replaceChildren(h('p', { class: 'small muted', text: 'Add or enable another webnovel source first to migrate this novel.' }));
      return;
    }
    const hits = [];
    await Promise.all(others.map(async (src) => {
      try {
        const r = src.kind === 'lnreader'
          ? await callWorker(src.id, 'search', { q: nv.title, page: 1 })
          : await api.get(`${API}/browse/${enc(src.id)}?mode=search&q=${enc(nv.title)}&page=1`);
        for (const it of (r.items || []).slice(0, 4)) hits.push({ src, item: it });
      } catch { /* ignore failing source */ }
    }));

    if (!hits.length) {
      sheet.body.replaceChildren(h('p', { class: 'small muted', text: 'No matching novels found on other enabled sources.' }));
      return;
    }
    const list = h('ul', { class: 'ext__list' }, ...hits.map(({ src, item }) => {
      const btn = h('button', { class: 'key key--ink', type: 'button', text: 'Use this source' });
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        btn.textContent = 'Migrating…';
        try {
          const payload = { new_source_id: src.id, new_novel_url: item.url };
          if (src.kind === 'lnreader') {
            const det = await callWorker(src.id, 'novel', { url: item.url, path: item.path || item.url });
            payload.new_chapters = det.chapters;
          }
          await api.post(`${API}/novels/${enc(nv.doc_id)}/migrate`, payload);
          await loadAllMeta();
          closeSheet(sheet.el);
          toast(`Migrated to ${src.name} (progress & voice cast kept)`);
          paint();
        } catch (e) {
          toast(e.message);
          btn.disabled = false;
          btn.textContent = 'Use this source';
        }
      });
      return h('li', { class: 'ext__row' },
        h('div', { class: 'ext__row-main' },
          h('p', { class: 'ext__row-title' }, h('span', { text: item.title }), h('span', { class: 'ext__badge', text: src.name })),
          h('p', { class: 'small muted', text: item.author || item.url })),
        h('div', { class: 'ext__row-acts' }, btn));
    }));
    sheet.body.replaceChildren(
      h('p', { class: 'small muted', text: 'Your loaded chapters, listening position, bookmarks, notes, and voice cast stay intact.' }),
      list);
  }

  // ---- Reader TOC Tab & Novel Controls Sheet ----

  async function renderReaderTocTab(container, doc, closeDialogEl) {
    container.replaceChildren(h('p', { class: 'small muted ext__wait' }, h('span', { class: 'spin' }), 'Loading all chapters…'));
    let nv;
    try { nv = await api.get(`${API}/novels/${enc(doc.id)}`); }
    catch (e) { container.replaceChildren(h('p', { class: 'import__err small', text: e.message })); return; }

    const chapters = nv.chapters || [];
    const curDocChap = host.reader && host.reader.R ? host.reader.R.chap : -1;
    let rev = false;
    let q = '';
    let limit = 120;

    const statusLine = h('p', { class: 'small muted ext__row-title' },
      h('span', { text: `${nv.loaded_count} of ${nv.total_count} chapters loaded · tap any chapter to jump & play` }),
      nv.translate_lang ? h('span', { class: 'ext__badge ext__badge--tl', text: `TL → ${String(nv.translate_lang).toUpperCase()}` }) : null);
    const jumpNum = h('input', { class: 'well', type: 'number', min: '1', max: String(Math.max(1, chapters.length)), placeholder: 'Ch. #', style: 'max-width:90px', 'aria-label': 'Jump to chapter number' });
    const jumpBtn = h('button', { class: 'key key--ink', type: 'button', text: 'Jump' });
    const filterInp = h('input', { class: 'well', type: 'search', placeholder: 'Filter chapters…', 'aria-label': 'Filter all chapters' });
    const revBtn = h('button', { class: 'key', type: 'button', text: 'Newest' });
    const listEl = h('ol', { class: 'ext__chapters' });

    const goIdx = async (idx) => {
      try {
        statusLine.textContent = `Loading chapter ${idx + 1}…`;
        await jumpToNovelChapter(doc.id, idx, {
          onStatus: (m) => { statusLine.textContent = m; },
          closeEl: closeDialogEl,
        });
      } catch (e) {
        toast(e.message);
        statusLine.textContent = e.message;
      }
    };

    jumpBtn.addEventListener('click', () => {
      const n = parseInt(jumpNum.value, 10);
      if (Number.isFinite(n) && n >= 1) goIdx(Math.min(chapters.length - 1, n - 1));
    });
    jumpNum.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); jumpBtn.click(); } });

    const draw = () => {
      const ql = q.toLowerCase();
      let list = rev ? [...chapters].reverse() : chapters;
      if (ql) list = list.filter((c) => c.title.toLowerCase().includes(ql) || String(c.index + 1).includes(ql));
      const frag = document.createDocumentFragment();
      for (const c of list.slice(0, limit)) {
        const isCurrent = c.loaded && c.doc_chap === curDocChap;
        const btn = h('button', { class: 'ext__ch-btn', type: 'button', 'aria-current': String(isCurrent) },
          h('span', { class: 'ext__ch-title', text: `${c.index + 1}. ${c.title}` }),
          h('span', {
            class: `ext__ch-state${c.loaded ? ' ext__ch-state--loaded' : ''}`,
            text: isCurrent ? 'Now playing' : c.loaded ? 'Loaded' : 'Tap to play',
          }));
        btn.addEventListener('click', () => goIdx(c.index));
        frag.append(h('li', { class: 'ext__ch' }, btn));
      }
      if (list.length > limit) {
        const more = h('button', { class: 'key key--wide', type: 'button', text: `Show more (${list.length - limit} remaining)` });
        more.addEventListener('click', () => { limit += 150; draw(); });
        frag.append(h('li', { class: 'ext__ch' }, more));
      }
      if (!list.length) frag.append(h('li', { class: 'small muted', text: 'No chapters match.' }));
      listEl.replaceChildren(frag);
    };

    filterInp.addEventListener('input', () => { q = filterInp.value.trim(); limit = 120; draw(); });
    revBtn.addEventListener('click', () => { rev = !rev; revBtn.textContent = rev ? 'Ch. 1' : 'Newest'; draw(); });
    draw();

    container.replaceChildren(
      h('div', { class: 'ext' },
        statusLine,
        h('div', { class: 'ext__toc-bar' }, jumpNum, jumpBtn, filterInp, revBtn),
        listEl));
  }

  async function openNovelControls(doc) {
    const sheet = makeSheet('extDocSheet', 'Webnovel settings & chapters');
    sheet.body.replaceChildren(h('p', { class: 'small muted ext__wait' }, h('span', { class: 'spin' }), 'Loading'));
    openSheet(sheet.el);
    let nv;
    try { nv = await api.get(`${API}/novels/${enc(doc.id)}`); }
    catch (e) { sheet.body.replaceChildren(h('p', { class: 'import__err small', text: e.message })); return; }

    const trSelect = makeTranslateSelect(nv.translate_lang || '');
    const stripTl = h('input', { class: 'switch', type: 'checkbox', checked: !!nv.tts_strip_tl });
    const stripStats = h('input', { class: 'switch', type: 'checkbox', checked: !!nv.tts_strip_stats });
    const autoQueue = h('input', { class: 'switch', type: 'checkbox', checked: !!nv.auto_queue });
    const saveOpts = async () => {
      try {
        await api.patch(`${API}/novels/${enc(doc.id)}`, {
          tts_strip_tl: stripTl.checked,
          tts_strip_stats: stripStats.checked,
          auto_queue: autoQueue.checked,
          translate_lang: trSelect.value,
        });
        loadAllMeta().then(paint).catch(() => {});
        toast('Updated webnovel settings');
      } catch (e) { toast(e.message); }
    };
    trSelect.addEventListener('change', saveOpts);
    stripTl.addEventListener('change', saveOpts);
    stripStats.addEventListener('change', saveOpts);
    autoQueue.addEventListener('change', saveOpts);

    const syncBtn = h('button', { class: 'key', type: 'button', text: 'Check updates' });
    syncBtn.addEventListener('click', async () => {
      syncBtn.disabled = true;
      await syncDoc(doc.id);
      openNovelControls(doc);
    });
    const migBtn = h('button', { class: 'key', type: 'button', text: 'Switch source' });
    migBtn.addEventListener('click', () => { closeSheet(sheet.el); openMigrateSheet(nv); });

    const batchRow = makeCommuteBatchRow(doc.id, {
      loadedCount: nv.loaded_count,
      totalCount: nv.total_count,
      onDone: () => openNovelControls(doc),
    });

    const tocWrap = h('div');
    sheet.body.replaceChildren(
      h('div', { class: 'ext__foot' }, syncBtn, migBtn),
      batchRow,
      h('div', { class: 'ext__adv-body' },
        h('label', { class: 'row' }, h('span', {}, 'Auto-translate chapters', h('span', { class: 'small muted', text: 'Applies to newly streamed chapters' })), trSelect),
        h('label', { class: 'row' }, h('span', {}, 'Strip translator & Patreon notes'), stripTl),
        h('label', { class: 'row' }, h('span', {}, 'Skip LitRPG stat boxes aloud'), stripStats),
        h('label', { class: 'row' }, h('span', {}, 'Auto-queue new chapters'), autoQueue)),
      h('h3', { class: 'h3', text: 'Jump to any chapter' }),
      tocWrap);
    renderReaderTocTab(tocWrap, doc, sheet.el);
  }

  // ---- Repo Plugin Picker (Language Chips + Multi-Select + Quick-Install Pack) ----

  async function openRepoCatalog(repo) {
    const sheet = makeSheet('extRepoCatalog', repo.name || 'Add sources');
    sheet.head.textContent = repo.name || 'Add sources';
    let q = '';
    let activeLang = 'en';
    let firstLoad = true;
    const selected = new Set();
    let currentItems = [];

    const search = h('input', { class: 'well', type: 'search', placeholder: 'Filter sources by name or website…' });
    const langBar = h('div', { class: 'ext__chips' });
    const batchBar = h('div', { class: 'ext__foot' });
    const listBox = h('ul', { class: 'ext__list' });

    const installBatch = async (ids, labelBtn) => {
      if (!ids.length) return;
      if (labelBtn) { labelBtn.disabled = true; labelBtn.textContent = `Installing ${ids.length}…`; }
      try {
        for (const id of ids) dropWorker(`${repo.id}:${id}`);
        const r = await api.post(`${API}/sources/install-batch`, { repo_id: repo.id, source_ids: ids });
        const ok = (r.installed || []).length;
        const bad = (r.failed || []).length;
        selected.clear();
        await loadAllMeta();
        toast(bad ? `Installed ${ok} (${bad} failed)` : `Installed ${ok} source${ok === 1 ? '' : 's'} — ready to search!`);
        draw();
        paint();
      } catch (e) {
        toast(e.message);
        draw();
      }
    };

    const paintBatchBar = () => {
      const uninstalled = currentItems.filter((it) => !it.installed);
      // Rank well-known popular sources first for Quick-install
      const ranked = [...uninstalled].sort((a, b) => {
        const ka = `${a.id} ${a.name} ${a.site}`.toLowerCase();
        const kb = `${b.id} ${b.name} ${b.site}`.toLowerCase();
        const sa = POPULAR_HINTS.findIndex((hHint) => ka.includes(hHint));
        const sb = POPULAR_HINTS.findIndex((hHint) => kb.includes(hHint));
        return (sa < 0 ? 999 : sa) - (sb < 0 ? 999 : sb);
      });
      const quickIds = ranked.slice(0, 6).map((x) => x.id);

      const selBtn = selected.size
        ? h('button', { class: 'key key--ink', type: 'button', text: `Install selected (${selected.size})` })
        : null;
      if (selBtn) selBtn.addEventListener('click', () => installBatch([...selected], selBtn));

      const quickBtn = !selected.size && quickIds.length > 1
        ? h('button', { class: 'key key--ink', type: 'button' }, icon('spark'), h('span', { text: `Quick-install top ${quickIds.length}` }))
        : null;
      if (quickBtn) quickBtn.addEventListener('click', () => installBatch(quickIds, quickBtn));

      const doneBtn = h('button', { class: 'key', type: 'button', text: 'Done & browse', onclick: () => { closeSheet(sheet.el); S.tab = 'browse'; S.activeSource = 'all'; paint(); runAllShelves(); } });
      batchBar.replaceChildren(...[selBtn, quickBtn, doneBtn].filter(Boolean));
    };

    const draw = async () => {
      listBox.replaceChildren(h('li', { class: 'small muted ext__wait' }, h('span', { class: 'spin' }), 'Loading sources…'));
      try {
        const d = await api.get(`${API}/repos/${enc(repo.id)}/catalog?q=${enc(q)}&lang=${enc(activeLang)}`);
        const langs = d.langs || [];
        if (firstLoad && activeLang === 'en' && !langs.some((l) => l.code === 'en')) {
          activeLang = 'all';
          firstLoad = false;
          return draw();
        }
        firstLoad = false;

        // Language chips (English, All, + top 6 others)
        const langChips = [
          ...langs.slice(0, 1).filter((l) => l.code === 'en'),
          { code: 'all', count: langs.reduce((a, b) => a + b.count, 0) },
          ...langs.filter((l) => l.code !== 'en').slice(0, 6),
        ];
        langBar.replaceChildren(...langChips.map((l) => h('button', {
          class: 'key chip ext__chip', type: 'button', 'aria-pressed': String(activeLang === l.code),
          text: `${langLabel(l.code)} (${l.count})`,
          onclick: () => { activeLang = l.code; draw(); },
        })));

        currentItems = d.items || [];
        paintBatchBar();

        if (!currentItems.length) {
          listBox.replaceChildren(h('li', { class: 'small muted', text: 'No sources match this filter.' }));
          return;
        }
        const frag = document.createDocumentFragment();
        for (const it of currentItems.slice(0, 120)) {
          const chk = h('input', {
            type: 'checkbox',
            checked: selected.has(it.id),
            disabled: it.installed && !it.update_available,
            'aria-label': `Select ${it.name}`,
          });
          chk.addEventListener('change', () => {
            if (chk.checked) selected.add(it.id); else selected.delete(it.id);
            paintBatchBar();
          });
          const btn = h('button', {
            class: `key ${it.installed && !it.update_available ? '' : 'key--ink'}`,
            type: 'button',
            text: it.installed ? (it.update_available ? 'Update' : 'Installed') : 'Install',
            disabled: it.installed && !it.update_available,
          });
          btn.addEventListener('click', async () => {
            btn.disabled = true;
            btn.textContent = 'Installing…';
            try {
              dropWorker(it.full_id);
              await api.post(`${API}/sources/install`, { repo_id: repo.id, source_id: it.id });
              await loadAllMeta();
              toast(`Installed ${it.name}`);
              draw();
              paint();
            } catch (e) {
              toast(e.message);
              btn.disabled = false;
              btn.textContent = 'Install';
            }
          });
          frag.append(h('li', { class: 'ext__pick-row' },
            chk,
            h('div', { class: 'ext__row-main' },
              h('p', { class: 'ext__row-title' },
                h('span', { text: it.name }),
                h('span', { class: 'ext__badge', text: `${it.lang} · v${it.version}` })),
              h('p', { class: 'small muted', text: it.site || it.id })),
            btn));
        }
        listBox.replaceChildren(frag);
      } catch (e) {
        listBox.replaceChildren(h('li', { class: 'import__err small', text: e.message }));
      }
    };

    let t = 0;
    search.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { q = search.value.trim(); draw(); }, 180); });
    sheet.body.replaceChildren(search, langBar, batchBar, listBox);
    openSheet(sheet.el);
    draw();
  }

  // ---- Cards & Main View Tabs ----

  function cardFor(item, sourceId) {
    const inLib = !item.is_nav && findLibraryNovel(item.url);
    const covWrap = h('span', { class: 'ext__cover-wrap' },
      coverEl(item, sourceId),
      inLib ? h('span', { class: 'ext__inlib', text: 'In library' }) : null);
    const btn = h('button', { class: 'ext__card-btn', type: 'button', 'aria-label': item.title },
      covWrap,
      h('span', { class: 'ext__card-t', text: item.title }),
      h('span', { class: 'ext__card-a small muted', text: item.is_nav ? 'Folder / Shelf' : (item.author || '') }));
    btn.addEventListener('click', () => openItem(item, sourceId));
    return h('li', { class: 'ext__card' }, btn);
  }

  function renderBrowseTab() {
    const enabled = S.sources.filter((s) => s.enabled);

    // Unified Omni-Bar (Search all sources OR paste any novel/repo URL)
    const qInput = h('input', {
      class: 'well', type: 'search', value: S.searchQ,
      placeholder: 'Search all sources or paste any novel link…',
      'aria-label': 'Search webnovels or paste a link',
    });
    const goBtn = h('button', { class: 'key key--ink', type: 'submit', text: isHttpUrl(S.searchQ) ? 'Open link' : 'Search' });
    qInput.addEventListener('input', () => {
      goBtn.textContent = isHttpUrl(qInput.value) || /^(kataru|lorelei):\/\//i.test(qInput.value.trim()) ? 'Open link' : 'Search';
    });
    const form = h('form', {
      class: 'ext__omni',
      onsubmit: (e) => {
        e.preventDefault();
        const val = qInput.value.trim();
        if (isHttpUrl(val) || /^(kataru|lorelei):\/\//i.test(val)) {
          qInput.value = '';
          goBtn.textContent = 'Search';
          handleUrlPaste(val);
          return;
        }
        S.searchQ = val;
        if (!val) {
          runBrowse({ page: 1 });
        } else if (S.activeSource === 'all') {
          runGlobalSearch();
        } else {
          runBrowse({ page: 1 });
        }
      },
    },
      h('div', { class: 'ext__omni-wrap' },
        h('span', { class: 'ext__omni-ico', 'aria-hidden': 'true' }, icon('search')),
        qInput),
      goBtn,
      S.searchQ ? h('button', {
        class: 'key', type: 'button', text: 'Clear',
        onclick: () => { S.searchQ = ''; runBrowse({ page: 1 }); },
      }) : null);

    // Source Filter Chips (All + each enabled source + "+ Add sources")
    const chips = h('div', { class: 'ext__chips', role: 'group', 'aria-label': 'Filter by source' },
      h('button', {
        class: 'key chip ext__chip', type: 'button', 'aria-pressed': String(S.activeSource === 'all'),
        text: 'All sources',
        onclick: () => { S.activeSource = 'all'; runBrowse({ page: 1 }); },
      }),
      ...enabled.map((s) => h('button', {
        class: 'key chip ext__chip', type: 'button', 'aria-pressed': String(S.activeSource === s.id),
        text: s.name,
        onclick: () => { S.activeSource = s.id; runBrowse({ page: 1 }); },
      })),
      h('button', {
        class: 'key chip ext__chip ext__chip--add', type: 'button',
        onclick: () => { S.tab = 'repos'; paint(); },
      }, icon('plus'), h('span', { text: 'Add sources' })));

    const out = h('div', { class: 'ext' }, form, chips);

    if (!enabled.length) {
      out.append(h('div', { class: 'ext__callout' },
        h('p', { class: 'small muted', text: 'No sources enabled yet. Enable a built-in source or add an LNReader plugin repository to browse and listen.' }),
        h('div', { class: 'ext__foot' },
          h('button', { class: 'key key--ink', type: 'button', text: 'Add sources', onclick: () => { S.tab = 'repos'; paint(); } }))));
      return out;
    }

    if (S.loading) {
      out.append(h('p', { class: 'small muted ext__wait' }, h('span', { class: 'spin' }),
        S.globalMode ? 'Searching all enabled sources…' : 'Loading novels…'));
      return out;
    }
    if (S.error) {
      out.append(h('p', { class: 'import__err small', text: S.error }));
    }

    // Unified search results across all sources
    if (S.globalMode) {
      if (!S.groups.length) {
        out.append(h('p', { class: 'small muted', text: 'No results found.' }));
        return out;
      }
      for (const g of S.groups) {
        const items = g.items || [];
        const grid = h('ol', { class: 'ext__grid' }, ...items.slice(0, 12).map((it) => cardFor(it, g.source.id)));
        out.append(h('section', { class: 'ext__group' },
          h('div', { class: 'ext__group-head' },
            h('h3', { class: 'h3', text: g.source.name }),
            h('span', { class: 'small muted', text: g.error ? g.error : `${items.length} found` })),
          items.length ? grid : null));
      }
      return out;
    }

    // Default "All sources" view: horizontal cover rails (like Spotify / Explore)
    if (S.activeSource === 'all') {
      const shelves = h('div', { class: 'ext__shelves' });
      for (const sh of S.shelves) {
        const seeAll = h('button', {
          class: 'key chip', type: 'button', text: 'See all',
          onclick: () => { S.activeSource = sh.source.id; runBrowse({ page: 1 }); },
        });
        const rail = sh.items.length
          ? h('ol', { class: 'ext__rail' }, ...sh.items.slice(0, 16).map((it) => cardFor(it, sh.source.id)))
          : h('p', { class: 'small muted', text: sh.error || 'No titles available right now.' });
        shelves.append(h('section', { class: 'ext__shelf' },
          h('div', { class: 'ext__shelf-head' },
            h('h3', { class: 'h3', text: sh.source.name }),
            seeAll),
          rail));
      }
      out.append(shelves);
      return out;
    }

    // Single source grid view
    if (S.items.length) {
      const frag = document.createDocumentFragment();
      for (const it of S.items) frag.append(cardFor(it, S.activeSource));
      out.append(h('ol', { class: 'ext__grid' }, frag));
      const foot = h('div', { class: 'ext__foot' });
      if (S.page > 1) foot.append(h('button', { class: 'key', type: 'button', text: 'Previous', onclick: () => runBrowse({ page: S.page - 1 }) }));
      if (S.hasNext) foot.append(h('button', { class: 'key', type: 'button', text: 'Next page', onclick: () => runBrowse({ page: S.page + 1, navUrl: S.nextUrl }) }));
      if (S.searchQ.trim()) foot.append(h('button', { class: 'key', type: 'button', text: 'Search all sources instead', onclick: () => { S.activeSource = 'all'; runGlobalSearch(); } }));
      if (foot.childNodes.length) out.append(foot);
    } else if (!S.error) {
      out.append(h('p', { class: 'small muted', text: 'No titles shown yet. Try searching above or switch sources.' }));
    }
    return out;
  }

  function renderNovelsTab() {
    if (!S.novels.length) {
      return h('div', { class: 'ext' },
        h('div', { class: 'ext__callout' },
          h('h3', { class: 'h3', text: 'No webnovels started yet' }),
          h('p', { class: 'small muted', text: 'Pick any novel in Browse or paste a link — Kataru starts speaking in one tap and streams upcoming chapters automatically.' }),
          h('div', { class: 'ext__foot' },
            h('button', { class: 'key key--ink', type: 'button', text: 'Browse webnovels', onclick: () => { S.tab = 'browse'; paint(); runBrowse({ page: 1 }); } }),
            h('button', { class: 'key', type: 'button', text: 'Paste a novel link', onclick: openPasteLinkDialog }))));
    }

    const syncAll = h('button', { class: 'key', type: 'button', text: 'Check all for new chapters' });
    syncAll.addEventListener('click', async () => {
      syncAll.disabled = true;
      for (const nv of S.novels) await syncDoc(nv.doc_id);
      syncAll.disabled = false;
    });

    const list = h('ul', { class: 'ext__list' }, ...S.novels.map((nv) => {
      const tlCode = String(nv.translate_lang || '').trim();
      const newCount = Number(nv.new_chapters) || 0;
      const batchRow = makeCommuteBatchRow(nv.doc_id, {
        loadedCount: nv.loaded_count,
        totalCount: nv.total_count,
        onDone: async () => { await loadAllMeta(); paint(); },
      });
      return h('li', { class: 'ext__row ext__row--novel' },
        h('div', { class: 'ext__row-main' },
          h('p', { class: 'ext__row-title' },
            h('span', { text: nv.title }),
            h('span', { class: 'ext__badge', text: `${nv.loaded_count} / ${nv.total_count} ch` }),
            tlCode ? h('span', { class: 'ext__badge ext__badge--tl', text: `TL → ${tlCode.toUpperCase()}` }) : null,
            newCount > 0 ? h('span', { class: 'ext__badge ext__badge--new', text: `+${newCount} new` }) : null),
          h('p', { class: 'small muted', text: [nv.author, nv.source_name, nv.status].filter(Boolean).join(' · ') })),
        h('div', { class: 'ext__row-acts' },
          h('button', { class: 'key key--ink', type: 'button', onclick: () => openAndPlay(nv.doc_id) }, icon('play', 'ico ico--fill'), h('span', { text: 'Listen' })),
          h('button', { class: 'key', type: 'button', text: 'Sync', onclick: () => syncDoc(nv.doc_id) }),
          h('button', { class: 'key', type: 'button', text: 'Settings', onclick: () => openNovelControls({ id: nv.doc_id, title: nv.title }) }),
          h('button', { class: 'key', type: 'button', text: 'Switch source', onclick: () => openMigrateSheet(nv) })),
        batchRow);
    }));

    return h('div', { class: 'ext' }, h('div', { class: 'ext__foot' }, syncAll), list);
  }

  function renderReposTab() {
    const repoUrl = h('input', { class: 'well', type: 'url', placeholder: 'Paste LNReader plugins.min.json or OPDS URL…', 'aria-label': 'Repository or OPDS URL' });
    const addRepoBtn = h('button', { class: 'key key--ink', type: 'submit', text: 'Add catalog' });
    const repoForm = h('form', {
      class: 'ext__bar',
      onsubmit: async (e) => {
        e.preventDefault();
        const url = repoUrl.value.trim();
        if (!url) return;
        addRepoBtn.disabled = true;
        try {
          const r = await api.post(`${API}/repos`, { url });
          repoUrl.value = '';
          await loadAllMeta();
          toast(`Added ${r.repo.name} (${r.repo.count} sources)`);
          paint();
          if (r.repo.kind !== 'opds') openRepoCatalog(r.repo);
        } catch (err) { toast(err.message); }
        finally { addRepoBtn.disabled = false; }
      },
    }, repoUrl, addRepoBtn);

    const repoList = h('ul', { class: 'ext__list' },
      ...(S.repos.length ? S.repos.map((r) => h('li', { class: 'ext__row' },
        h('div', { class: 'ext__row-main' },
          h('p', { class: 'ext__row-title' }, h('span', { text: r.name }), h('span', { class: `ext__badge ext__badge--${r.kind}`, text: `${r.count} sources` })),
          h('p', { class: 'small muted', text: r.url })),
        h('div', { class: 'ext__row-acts' },
          r.kind !== 'opds' ? h('button', { class: 'key key--ink', type: 'button', text: 'Pick sources', onclick: () => openRepoCatalog(r) }) : null,
          h('button', {
            class: 'key', type: 'button', title: 'Copy kataru:// 1-tap install link',
            onclick: async () => {
              const link = `kataru://add-repo?url=${encodeURIComponent(r.url)}`;
              const ok = await copyText(link);
              toast(ok ? 'Copied 1-tap link to clipboard' : link);
            },
          }, icon('link'), h('span', { text: 'Copy 1-tap link' })),
          h('button', { class: 'key', type: 'button', text: 'Refresh', onclick: async () => {
            try { const u = await api.post(`${API}/repos/${enc(r.id)}/refresh`, {}); await loadAllMeta(); toast(`Refreshed (${u.count} sources)`); paint(); }
            catch (err) { toast(err.message); }
          } }),
          h('button', { class: 'key key--icon', type: 'button', 'aria-label': `Remove ${r.name}`, onclick: async () => {
            try { await api.del(`${API}/repos/${enc(r.id)}`); await loadAllMeta(); toast('Catalog removed'); paint(); }
            catch (err) { toast(err.message); }
          } }, icon('trash')))))
        : [h('li', { class: 'small muted', text: 'Add any community LNReader plugins.min.json URL for hundreds of webnovel sites, or connect your Calibre / Kavita / Komga OPDS feed for Light Novel EPUBs.' })]));

    const srcList = h('ul', { class: 'ext__list' }, ...S.sources.map((s) => {
      const sw = h('input', { class: 'switch', type: 'checkbox', checked: !!s.enabled, 'aria-label': `Enable ${s.name}` });
      sw.addEventListener('change', async () => {
        try {
          await api.patch(`${API}/sources/${enc(s.id)}`, { enabled: sw.checked });
          S.shelfCache.delete(s.id);
          await loadAllMeta();
          paint();
        } catch (err) { toast(err.message); sw.checked = !sw.checked; }
      });
      const rm = !s.builtin ? h('button', { class: 'key key--icon', type: 'button', 'aria-label': `Remove ${s.name}`, onclick: async () => {
        dropWorker(s.id);
        S.shelfCache.delete(s.id);
        try { await api.del(`${API}/sources/${enc(s.id)}`); await loadAllMeta(); toast(`Removed ${s.name}`); paint(); }
        catch (err) { toast(err.message); }
      } }, icon('trash')) : null;
      return h('li', { class: 'ext__row' },
        h('div', { class: 'ext__row-main' },
          h('p', { class: 'ext__row-title' },
            h('span', { text: s.name }),
            h('span', { class: `ext__badge ext__badge--${s.kind}`, text: kindLabel(s.kind) })),
          h('p', { class: 'small muted', text: s.site || s.id })),
        h('div', { class: 'ext__row-acts' }, sw, rm));
    }));

    // Power-user tools neatly tucked inside a collapsed Advanced drawer
    const specArea = h('textarea', { class: 'well ext__area', placeholder: '{"id":"my-site","name":"My Site","site":"https://...","novel":{"chapter_item":"..."},"chapter":{"content":"..."}}' });
    const addJsonBtn = h('button', { class: 'key', type: 'button', text: 'Install JSON source' });
    addJsonBtn.addEventListener('click', async () => {
      try {
        const spec = JSON.parse(specArea.value);
        await api.post(`${API}/sources/install`, { spec });
        specArea.value = '';
        await loadAllMeta();
        toast(`Installed ${spec.name}`);
        paint();
      } catch (err) { toast(err.message); }
    });

    const ckHost = h('input', { class: 'well', type: 'text', placeholder: 'Site host (e.g. www.royalroad.com)' });
    const ckVal = h('input', { class: 'well', type: 'password', placeholder: 'Cookie header value' });
    const ckForm = h('form', {
      class: 'ext__bar',
      onsubmit: async (e) => {
        e.preventDefault();
        try {
          await api.put(`${API}/cookies`, { host: ckHost.value.trim(), cookie: ckVal.value.trim() });
          ckHost.value = ''; ckVal.value = '';
          await loadAllMeta();
          toast('Saved host cookie');
          paint();
        } catch (err) { toast(err.message); }
      },
    }, ckHost, ckVal, h('button', { class: 'key', type: 'submit', text: 'Save cookie' }));
    const ckList = h('ul', { class: 'ext__list' },
      ...S.cookies.map((c) => h('li', { class: 'ext__row' },
        h('div', { class: 'ext__row-main' }, h('p', { class: 'ext__row-title', text: c.host }), h('p', { class: 'small muted', text: `${c.length} bytes stored` })),
        h('div', { class: 'ext__row-acts' }, h('button', { class: 'key key--icon', type: 'button', 'aria-label': `Delete cookie for ${c.host}`, onclick: async () => {
          await api.del(`${API}/cookies?host=${enc(c.host)}`);
          await loadAllMeta();
          paint();
        } }, icon('trash'))))));

    const advanced = h('details', { class: 'ext__adv' },
      h('summary', { text: 'Advanced (custom JSON sources & login cookies)' }),
      h('div', { class: 'ext__adv-body' },
        h('div', { class: 'ext__section' },
          h('h3', { class: 'h3', text: 'Custom declarative JSON source' }),
          h('p', { class: 'small muted', text: 'Zero-code CSS selector source executed natively in Rust.' }),
          specArea, h('div', { class: 'ext__foot' }, addJsonBtn)),
        h('div', { class: 'ext__section' },
          h('h3', { class: 'h3', text: 'Host session cookies' }),
          h('p', { class: 'small muted', text: 'Optional cookies for sites requiring login or browser verification.' }),
          ckForm, ckList)));

    return h('div', { class: 'ext' },
      h('section', { class: 'ext__section' },
        h('h3', { class: 'h3', text: 'Add novel catalogs & OPDS feeds' }),
        repoForm, repoList),
      h('section', { class: 'ext__section' },
        h('h3', { class: 'h3', text: 'Active sources' }),
        srcList),
      advanced);
  }

  function paint() {
    if (!S.box || !S.box.isConnected) return;
    const tabBtn = (id, label) => h('button', {
      class: 'key chip ext__chip', type: 'button', 'aria-pressed': String(S.tab === id), text: label,
      onclick: () => {
        S.tab = id;
        paint();
        if (id === 'browse' && !S.shelves.length && !S.items.length && !S.globalMode) runBrowse({ page: 1 });
      },
    });
    const head = h('header', { class: 'ext__head' },
      h('div', {},
        h('h2', { class: 'h2', text: 'Webnovels' }),
        h('p', { class: 'small muted', text: 'Search, paste any link, or tap a cover to start listening immediately.' })),
      h('div', { class: 'ext__tabs', role: 'tablist' },
        tabBtn('browse', 'Browse'),
        tabBtn('novels', `My Novels (${S.novels.length})`),
        tabBtn('repos', `Sources (${S.sources.filter((s) => s.enabled).length})`)));

    const content = S.tab === 'repos' ? renderReposTab() : S.tab === 'novels' ? renderNovelsTab() : renderBrowseTab();
    S.box.replaceChildren(h('div', { class: 'ext' }, head, content));
  }

  async function renderView(box, params, query) {
    void params;
    S.box = box;
    box.replaceChildren(h('p', { class: 'small muted ext__wait' }, h('span', { class: 'spin' }), 'Loading webnovels…'));
    await loadAllMeta();
    paint();

    const rawQuery = typeof query === 'string' && query
      ? query
      : (location.hash.includes('?') ? location.hash.slice(location.hash.indexOf('?') + 1) : '');
    if (rawQuery) {
      const qs = new URLSearchParams(rawQuery);
      const addRepo = (qs.get('add_repo') || qs.get('repo') || '').trim();
      const openUrl = (qs.get('open_url') || '').trim();
      if (addRepo && isHttpUrl(addRepo)) {
        openDeepLinkRepoSheet(addRepo);
      } else if (openUrl && isHttpUrl(openUrl)) {
        clearHashQuery();
        handleUrlPaste(openUrl);
      }
    }

    if (S.pendingNavUrl) {
      const navUrl = S.pendingNavUrl;
      S.pendingNavUrl = '';
      runBrowse({ page: 1, navUrl });
      return;
    }
    if (S.tab === 'browse' && !S.shelves.length && !S.items.length && !S.globalMode) {
      runBrowse({ page: 1 });
    }
  }

  // ---- Discover Home Cover Rail ----

  async function renderDiscoverShelf(box) {
    const head = h('div', { class: 'ext__discover-head' },
      h('div', {},
        h('h3', { class: 'h3', text: 'Webnovels to listen to' }),
        h('p', { class: 'small muted', text: 'Tap any cover to start playing — chapters stream ahead automatically.' })),
      h('div', { class: 'ext__discover-acts' },
        h('button', { class: 'key chip', type: 'button', onclick: openPasteLinkDialog }, icon('link'), h('span', { text: 'Paste link' })),
        h('a', { class: 'key key--ink chip', href: '#/x/extensions' }, icon('globe2'), h('span', { text: 'Browse all' }))));

    const railHost = h('div', {}, h('p', { class: 'small muted ext__wait' }, h('span', { class: 'spin' }), 'Loading popular webnovels…'));
    box.replaceChildren(h('section', { class: 'ext__discover-wrap' }, head, railHost));

    try {
      await ensureMeta();
      const first = S.sources.find((s) => s.enabled && s.kind !== 'opds') || S.sources.find((s) => s.enabled);
      if (!first) {
        railHost.replaceChildren(h('p', { class: 'small muted', text: 'Open Browse all to add webnovel sources.' }));
        return;
      }
      const r = await fetchPopularForSource(first, { page: 1, useCache: true });
      if (!railHost.isConnected) return;
      if (r.items && r.items.length) {
        railHost.replaceChildren(h('ol', { class: 'ext__rail' }, ...r.items.slice(0, 14).map((it) => cardFor(it, first.id))));
      } else {
        railHost.replaceChildren(h('p', { class: 'small muted', text: 'Open Browse all to search or add more sources.' }));
      }
    } catch {
      if (railHost.isConnected) {
        railHost.replaceChildren(h('p', { class: 'small muted', text: 'Open Browse all to search webnovels or paste any novel link.' }));
      }
    }
  }

  // ---- Rate-Limited Silent Update Checker & Unread Badge Clearing ----

  async function runSilentUpdateCheck() {
    await sleep(1800);
    await ensureMeta();
    const jsonIds = new Set(S.sources.filter((s) => s.enabled && s.kind === 'json').map((s) => s.id));
    if (!jsonIds.size || !S.novels.length) return;
    const nowSec = Date.now() / 1000;
    const stale = S.novels
      .filter((nv) => jsonIds.has(nv.source_id) && (nowSec - (Number(nv.last_checked) || 0) > SILENT_SYNC_STALE_SEC))
      .slice(0, 3);
    if (!stale.length) return;

    let totalAdded = 0;
    const titles = [];
    for (let i = 0; i < stale.length; i++) {
      const nv = stale[i];
      try {
        const res = await api.post(`${API}/novels/${enc(nv.doc_id)}/sync`, {});
        if (res && res.added > 0) {
          totalAdded += res.added;
          titles.push(nv.title);
        }
      } catch { /* silent background check never disturbs listening */ }
      if (i + 1 < stale.length) await sleep(600);
    }
    if (totalAdded > 0) {
      await loadAllMeta().catch(() => {});
      paint();
      const msg = titles.length === 1
        ? `${titles[0]}: +${totalAdded} new chapter${totalAdded === 1 ? '' : 's'}`
        : `${totalAdded} new chapters across ${titles.length} webnovels`;
      toast(msg, {
        action: 'My Novels',
        onAction: () => { S.tab = 'novels'; location.hash = '#/x/extensions'; },
        ms: 6000,
      });
    }
  }

  host.bus.addEventListener('library', () => {
    if (S.silentSyncDone) return;
    S.silentSyncDone = true;
    runSilentUpdateCheck().catch(() => {});
  });

  host.bus.addEventListener('opened', (e) => {
    const doc = e && e.detail && e.detail.doc;
    const ext = doc && doc.extra && doc.extra.extensions;
    if (!doc || !doc.id || !ext || !(Number(ext.new_chapters) > 0)) return;
    ext.new_chapters = 0;
    api.post(`${API}/novels/${enc(doc.id)}/seen`, {})
      .then(() => {
        const nv = S.novels.find((n) => n.doc_id === doc.id);
        if (nv) nv.new_chapters = 0;
      })
      .catch(() => {});
  });

  // ---- Reader Auto-Stream & Zero-Gap Binge Continuation ----

  host.bus.addEventListener('chapter', async (e) => {
    const doc = e && e.detail && e.detail.doc;
    const ext = doc && doc.extra && doc.extra.extensions;
    if (!ext || !doc.id) return;
    const R = host.reader && host.reader.R;
    if (!R || R.id !== doc.id) return;
    const loaded = Number(ext.loaded) || R.chapters.length;
    const total = Number(ext.total) || loaded;
    if (loaded < total && R.chap >= Math.max(0, R.chapters.length - 2)) {
      const r = await loadMoreForDoc(doc.id, { count: 5, silent: true });
      if (r.added > 0) toast(`Streamed ${r.added} more chapter${r.added === 1 ? '' : 's'} ahead`);
    }
  });

  if (host.player) {
    host.player.addEventListener('finished', async () => {
      const R = host.reader && host.reader.R;
      const doc = R && R.doc;
      const ext = doc && doc.extra && doc.extra.extensions;
      if (!ext || !doc.id) return;
      const docId = doc.id;
      const prevChaps = R.chapters.length;
      const loaded = Number(ext.loaded) || prevChaps;
      const total = Number(ext.total) || loaded;
      if (loaded >= total) return;
      toast('Streaming next chapter…');
      if (S.autoStreaming.has(docId)) {
        await S.autoStreaming.get(docId);
        if (R.id === docId && R.chapters.length > prevChaps && host.reader.jumpToChapter) {
          host.reader.jumpToChapter(prevChaps, { play: true });
          return;
        }
      }
      const r = await loadMoreForDoc(docId, { count: 1, fast: true, silent: true });
      const nextChap = r.doc_chap != null ? r.doc_chap : (R.chapters.length > prevChaps ? prevChaps : null);
      if (r.added > 0 && nextChap != null && host.reader.jumpToChapter && R.id === docId) {
        host.reader.jumpToChapter(nextChap, { play: true });
        loadMoreForDoc(docId, { count: 4, silent: true }).catch(() => {});
      }
    });
  }

  // ---- Command Palette Bridge ----

  if (typeof window !== 'undefined') {
    window.LoreleiExtensions = { handleUrlPaste, openItem, searchAll };
  }

  // ---- Registrations ----

  host.add('views', {
    id: 'extensions', title: 'Webnovels', nav: 'Webnovels', order: 28,
    render: (box, params, query) => renderView(box, params, query),
  });

  host.add('discoverSections', {
    id: 'extensions-entry', order: 5,
    render: (box) => renderDiscoverShelf(box),
  });

  host.add('tocTabs', {
    id: 'extensions-all-chapters',
    label: 'All chapters',
    order: 15,
    when: ({ doc }) => !!(doc && doc.extra && doc.extra.extensions),
    render: (box, { doc }) => renderReaderTocTab(box, doc, document.getElementById('tocSheet')),
  });

  host.add('docActions', {
    id: 'extensions-novel', label: 'Webnovel chapters & cleanup', icon: 'layers', order: 32,
    sub: ({ doc }) => {
      const ext = doc && doc.extra && doc.extra.extensions;
      return ext ? `${ext.loaded || 0} of ${ext.total || 0} chapters loaded` : '';
    },
    when: ({ doc }) => !!(doc && doc.extra && doc.extra.extensions),
    run: ({ doc }) => openNovelControls(doc),
  });

  host.add('libraryDocActions', {
    id: 'extensions-batch10', label: 'Download next 10 chapters', icon: 'download', order: 30,
    when: ({ doc }) => !!(doc && doc.extra && doc.extra.extensions),
    run: ({ doc }) => loadMoreForDoc(doc.id, { count: 10 }),
  });

  host.add('libraryDocActions', {
    id: 'extensions-sync', label: 'Check for new chapters', icon: 'retry', order: 31,
    when: ({ doc }) => !!(doc && doc.extra && doc.extra.extensions),
    run: ({ doc }) => syncDoc(doc.id),
  });

  host.add('libraryDocActions', {
    id: 'extensions-settings', label: 'Webnovel settings & source', icon: 'layers', order: 32,
    when: ({ doc }) => !!(doc && doc.extra && doc.extra.extensions),
    run: ({ doc }) => openNovelControls(doc),
  });

  addEventListener('pagehide', () => {
    for (const id of [...S.workers.keys()]) dropWorker(id);
  });
}
