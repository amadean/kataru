// Library (continue card, cover grid/list stack, import, delete with undo) and Discover.
import { $, h, icon, api, enc, cover, tcover, byline, kindIcon, docLeft, fmtMin, pct, toast } from './util.js';
import { S, getDoc, forgetDoc, go } from './store.js';
import { host, emit, popover } from './host.js';
import * as offline from './offline.js';

const pendingDelete = new Map();
const LIB_VIEW_KEY = 'lorelei-lib-view';
const AMBIENT_HUES = ['#1D5C4B', '#2F6670', '#3B5C78', '#6B5738', '#466B55', '#5F4E73', '#7A4E42', '#2E625B'];
let libViewWired = false;

function openDoc(doc) {
  if (!doc || !doc.id) return;
  if (doc.kind === 'audiobook') location.hash = `#/x/listen/${enc(doc.id)}`;
  else go(doc.id);
}

// ---------- library grid / list view switcher ----------
function getLibView() {
  try {
    const v = localStorage.getItem(LIB_VIEW_KEY);
    return v === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

export function setLibView(view) {
  const v = view === 'list' ? 'list' : 'grid';
  const lib = $('#library');
  if (lib) lib.dataset.libView = v;
  const stack = $('#stack');
  if (stack) {
    stack.classList.toggle('stack--grid', v === 'grid');
    stack.classList.toggle('stack--list', v === 'list');
  }
  const toggle = $('#libViewToggle');
  if (toggle) {
    for (const b of toggle.querySelectorAll('[data-view]')) {
      b.setAttribute('aria-checked', String(b.dataset.view === v));
    }
  }
  try { localStorage.setItem(LIB_VIEW_KEY, v); } catch { /* private mode */ }
  emit('libview', { view: v });
}

export function wireLibraryView() {
  setLibView(getLibView());
  if (libViewWired) return;
  libViewWired = true;
  const toggle = $('#libViewToggle');
  if (!toggle) return;
  toggle.addEventListener('click', (e) => {
    const b = e.target.closest('[data-view]');
    if (!b) return;
    setLibView(b.dataset.view);
  });
}

// ---------- ambient cover hue extractor ----------
function fallbackTint(id) {
  let x = 0;
  for (const c of String(id || 'lorelei')) x = (x * 31 + c.charCodeAt(0)) | 0;
  return AMBIENT_HUES[Math.abs(x) % AMBIENT_HUES.length];
}

function extractCoverTint(img, fallbackId) {
  const fb = fallbackTint(fallbackId);
  if (!img || img.tagName !== 'IMG' || !img.naturalWidth || !img.naturalHeight) return fb;
  try {
    const cv = document.createElement('canvas');
    cv.width = 16; cv.height = 16;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    if (!ctx) return fb;
    ctx.drawImage(img, 0, 0, 16, 16);
    const d = ctx.getImageData(0, 0, 16, 16).data;
    let r = 0, g = 0, b = 0, w = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 128) continue;
      const pr = d[i], pg = d[i + 1], pb = d[i + 2];
      const mx = Math.max(pr, pg, pb), mn = Math.min(pr, pg, pb);
      const sat = mx ? (mx - mn) / mx : 0;
      const lum = (pr * 0.299 + pg * 0.587 + pb * 0.114) / 255;
      const wt = 0.25 + sat * 2.5 + (lum > 0.12 && lum < 0.88 ? 0.6 : 0);
      r += pr * wt; g += pg * wt; b += pb * wt; w += wt;
    }
    return w ? `rgb(${Math.round(r / w)}, ${Math.round(g / w)}, ${Math.round(b / w)})` : fb;
  } catch {
    return fb;
  }
}

export async function loadLibrary() {
  if (!navigator.onLine) {
    try { S.library = JSON.parse(localStorage.getItem('lorelei:library') || '[]'); } catch { S.library = []; }
    renderLibrary();
    return;
  }
  try {
    const d = await api.get('/api/library');
    S.library = (d && d.items) || [];
    try { localStorage.setItem('lorelei:library', JSON.stringify(S.library)); } catch { /* private mode */ }
  } catch (e) {
    let cached = [];
    try { cached = JSON.parse(localStorage.getItem('lorelei:library') || '[]'); } catch { cached = []; }
    if (!cached.length) {
      $('#stack').replaceChildren(h('li', { class: 'import__err small', text: e.message }));
      return;
    }
    S.library = cached;
  }
  renderLibrary();
}

export function renderLibrary() {
  const items = S.library.filter((d) => !pendingDelete.has(d.id));
  $('#library').classList.toggle('is-empty', !items.length);
  $('#empty').hidden = items.length > 0;
  $('#shelfCount').textContent = items.length ? String(items.length) : '';
  const frag = document.createDocumentFragment();
  for (const doc of items) frag.append(slipFor(doc));
  $('#stack').replaceChildren(frag);
  renderResume(items);
  emit('library', { items });
}

function bar(progress) {
  const i = h('i'); i.style.width = pct(progress);
  return h('div', { class: 'line', role: 'progressbar', 'aria-label': 'Listened', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': Math.floor((progress || 0) * 100) }, i);
}

function badgesFor(doc) {
  const ext = doc.extra && doc.extra.extensions;
  const newCh = Number(ext && ext.new_chapters) || 0;
  const loaded = Number(ext && ext.loaded) || 0;
  const total = Number(ext && ext.total) || 0;
  const tl = ext && ext.translate_lang ? String(ext.translate_lang).toUpperCase() : '';
  const pills = [];
  if (newCh > 0) {
    pills.push(h('span', { class: 'slip__badge slip__badge--new', title: `${newCh} new chapter${newCh === 1 ? '' : 's'}` }, `+${newCh} new`));
  }
  if (ext && (loaded || total)) {
    pills.push(h('span', { class: 'slip__badge slip__badge--ch', title: `${loaded} of ${total || loaded} chapters loaded` }, `${loaded}/${total || loaded} ch`));
  }
  if (tl) {
    pills.push(h('span', { class: 'slip__badge slip__badge--tl', title: `Auto-translating to ${tl}` }, `TL → ${tl}`));
  }
  if (offline.has(doc.id)) {
    pills.push(h('span', { class: 'slip__badge slip__badge--off slip__off', title: 'Saved for offline' }, icon('download'), 'Offline'));
  }
  return pills.length ? h('div', { class: 'slip__badges' }, ...pills) : null;
}

function artFor(doc) {
  const wrap = h('div', { class: 'slip__art' }, cover(doc));
  const p = Number(doc.progress) || 0;
  if (p > 0.004) {
    const fill = h('i');
    fill.style.width = pct(p);
    wrap.append(h('div', { class: 'slip__art-prog', 'aria-hidden': 'true' }, fill));
  }
  return wrap;
}

function slipFor(doc) {
  const left = docLeft(doc);
  const acts = host.items('libraryDocActions', { doc });
  const del = acts.length
    ? h('button', { class: 'key slip__del', type: 'button', 'aria-label': `Actions for ${doc.title}`, 'aria-haspopup': 'menu', onclick: (e) => {
      e.stopPropagation();
      popover(e.currentTarget, [...acts.map((it) => ({ label: it.label, icon: it.icon, run: () => it.run({ doc }) })),
        { label: 'Remove from library', icon: 'trash', run: () => removeDoc(doc) }], { label: `Actions for ${doc.title}` });
    } }, icon('dots'))
    : h('button', { class: 'key slip__del', type: 'button', 'aria-label': `Remove ${doc.title}`, onclick: (e) => { e.stopPropagation(); removeDoc(doc); } }, icon('trash'));
  return h('li', { class: 'slip', dataset: { id: doc.id } },
    h('button', { class: 'slip__btn', type: 'button', 'aria-label': `Open ${doc.title}`, onclick: () => openDoc(doc) }),
    artFor(doc),
    h('div', { class: 'slip__body' },
      h('p', { class: 'slip__title', text: doc.title || 'Untitled' }),
      h('p', { class: 'slip__by' }, icon(kindIcon(doc.kind)), h('span', { text: byline(doc) })),
      badgesFor(doc),
      bar(doc.progress),
      h('p', { class: 'slip__meta small muted', text: `${left.big} · ${left.small}` })),
    h('div', { class: 'slip__end' }, h('p', { class: 'slip__left' }, h('b', { text: left.big }), left.small), del));
}

let resumeSeq = 0;
async function renderResume(items) {
  const seq = ++resumeSeq;
  const wrap = $('#resumeWrap'), box = $('#resume');
  const pick = items.find((d) => (d.progress || 0) < 0.995 && ((d.position && d.position.updated) || d.opened));
  if (!pick) { wrap.hidden = true; box.replaceChildren(); return; }
  wrap.hidden = false;
  const started = (pick.progress || 0) > 0 || (pick.position && pick.position.seg > 0);
  const quote = h('p', { class: 'hold__quote' }); quote.hidden = true;
  const cov = cover(pick);
  const hold = h('article', { class: 'hold' },
    h('div', { class: 'hold__top' }, cov,
      h('div', { class: 'hold__meta' },
        h('span', { class: 'hold__eyebrow', text: started ? 'Continue listening' : 'Up next' }),
        h('p', { class: 'hold__title', text: pick.title || 'Untitled' }),
        h('p', { class: 'hold__by small muted', text: byline(pick) }))),
    quote,
    h('div', { class: 'hold__where' },
      h('span', { text: started ? `${pct(pick.progress)} listened` : 'Not started' }),
      h('span', { text: `${fmtMin(pick.minutes_left)} left` })),
    bar(pick.progress),
    h('a', { class: 'key key--ink key--wide hold__go', href: pick.kind === 'audiobook' ? `#/x/listen/${enc(pick.id)}` : `#/read/${enc(pick.id)}`, 'aria-label': `${started ? 'Resume' : 'Start listening to'} ${pick.title || 'Untitled'}` }, icon('play', 'ico ico--fill'), h('span', { class: 'hold__go-l', text: started ? 'Resume' : 'Listen' })));
  hold.style.setProperty('--ambient', fallbackTint(pick.id));
  const applyTint = () => { if (hold.isConnected) hold.style.setProperty('--ambient', extractCoverTint(cov, pick.id)); };
  if (cov.tagName === 'IMG') {
    if (cov.complete && cov.naturalWidth) applyTint();
    else cov.addEventListener('load', applyTint, { once: true });
  }
  box.replaceChildren(h('h2', { class: 'h2 hold__h', text: 'Continue' }), hold);
  try {
    const d = await getDoc(pick.id);
    if (seq !== resumeSeq || !quote.isConnected) return;
    const s = d.segments[(pick.position && pick.position.seg) || 0];
    if (s && d.paras[s.para]) {
      quote.textContent = `“${d.paras[s.para].text.slice(s.o, s.o + s.n).trim()}”`;
      quote.hidden = false;
    }
  } catch { /* quote is optional */ }
}

// ---------- delete with undo ----------
function removeDoc(doc) {
  const timer = setTimeout(() => commitDelete(doc.id), 6000);
  pendingDelete.set(doc.id, timer);
  renderLibrary();
  toast(`Removed “${doc.title}”`, { action: 'Undo', ms: 6000, onAction: () => { clearTimeout(timer); pendingDelete.delete(doc.id); renderLibrary(); } });
}
async function commitDelete(id, keepalive = false) {
  pendingDelete.delete(id);
  try {
    await api.del(`/api/docs/${enc(id)}`, keepalive ? { keepalive: true } : undefined);
    S.library = S.library.filter((d) => d.id !== id);
    forgetDoc(id);
  } catch (e) { toast(e.message); loadLibrary(); }
}
export function flushDeletes() { for (const [id, t] of pendingDelete) { clearTimeout(t); commitDelete(id, true); } }

// ---------- import ----------
export async function doImport(fd, label) {
  const busy = $('#importBusy'), err = $('#importErr');
  err.hidden = true; busy.hidden = false;
  $('#importBusyText').textContent = `Adding ${label}`;
  try {
    const doc = await api.post('/api/import', fd);
    await loadLibrary();
    document.dispatchEvent(new CustomEvent('kataru:imported', { detail: { doc } }));
    toast(`Added “${doc.title}”`, { action: 'Open', onAction: () => openDoc(doc), ms: 6000 });
    return doc;
  } catch (e) {
    err.textContent = e.message; err.hidden = false;
    return null;
  } finally { busy.hidden = true; }
}
export async function importFiles(files) {
  for (const f of files) { const fd = new FormData(); fd.append('file', f, f.name); await doImport(fd, f.name); }
}

export function wireImport() {
  const forms = { link: $('#linkForm'), paste: $('#pasteForm') };
  for (const b of document.querySelectorAll('.js-mode')) {
    b.addEventListener('click', () => {
      const panel = $('#importPanel');
      if (panel && !panel.classList.contains('is-open')) {
        panel.classList.add('is-open');
        const scrim = $('#importScrim');
        if (scrim && window.matchMedia && window.matchMedia('(max-width: 860px)').matches) scrim.hidden = false;
      }
      const m = b.dataset.mode, open = forms[m].hidden;
      for (const [k, f] of Object.entries(forms)) f.hidden = !(k === m && open);
      for (const x of document.querySelectorAll('.js-mode')) x.setAttribute('aria-expanded', String(x === b && open));
      if (open) (m === 'link' ? $('#linkInput') : $('#pasteText')).focus();
    });
  }
  $('#fileInput').addEventListener('change', async (e) => { const fs = [...e.target.files]; e.target.value = ''; await importFiles(fs); });
  forms.link.addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('#linkInput').value.trim(); if (!url) return;
    const fd = new FormData(); fd.append('url', url);
    if (await doImport(fd, 'the link')) { $('#linkInput').value = ''; forms.link.hidden = true; }
  });
  forms.paste.addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = $('#pasteText').value; if (!text.trim()) return;
    const fd = new FormData(); fd.append('text', text);
    const title = $('#pasteTitle').value.trim(); if (title) fd.append('title', title);
    if (await doImport(fd, 'your text')) { $('#pasteText').value = ''; $('#pasteTitle').value = ''; forms.paste.hidden = true; }
  });
}

// ---------- discover ----------
const D = { q: '', page: 1, next: null, searched: false };

function hideDiscoverResults() {
  D.searched = false;
  D.q = '';
  D.next = null;
  const list = $('#discoverList'), note = $('#discoverNote'), more = $('#discoverMore');
  if (list) { list.hidden = true; list.replaceChildren(); }
  if (note) note.hidden = true;
  if (more) more.hidden = true;
}

export function showDiscover() {
  const q = ($('#discoverQ') && $('#discoverQ').value.trim()) || '';
  if (!D.searched && !q) hideDiscoverResults();
}

async function searchDiscover(q, page) {
  const list = $('#discoverList'), note = $('#discoverNote'), more = $('#discoverMore');
  D.q = q; D.page = page; D.searched = true;
  if (note) {
    note.textContent = q
      ? `Public-domain books from Project Gutenberg for “${q}”. Tap one to add it and start reading.`
      : 'Public-domain books from Project Gutenberg. Tap one to add it and start reading.';
    note.hidden = false;
  }
  if (list) list.hidden = false;
  if (page === 1 && list) list.replaceChildren(h('li', { class: 'sheet-msg' }, h('span', { class: 'spin' }), 'Looking for books'));
  if (more) more.disabled = true;
  try {
    const d = await api.get(`/api/discover?q=${enc(q)}&page=${page}`);
    if (page === 1 && list) list.replaceChildren();
    for (const b of (d && d.items) || []) if (list) list.append(bookSlip(b));
    D.next = d && d.next;
    if (more) more.hidden = !D.next;
    if (list && !list.children.length) list.append(h('li', { class: 'sheet-msg', text: q ? `No free books match “${q}”.` : 'No books to show right now.' }));
  } catch (e) {
    if (page === 1 && list) list.replaceChildren();
    if (list) list.append(h('li', { class: 'sheet-msg' }, h('span', { text: e.message }), h('button', { class: 'key chip', type: 'button', onclick: () => searchDiscover(q, page) }, 'Retry')));
  } finally { if (more) more.disabled = false; }
}

function inLibrary(gid) {
  const re = new RegExp(`/ebooks/${gid}(\\D|$)`);
  return S.library.find((d) => re.test(d.source || ''));
}
function bookSlip(b) {
  const have = inLibrary(b.gid);
  const end = h('span', { class: 'slip__add' }, have ? icon('check') : icon('plus'), have ? 'In library' : 'Add');
  const li = h('li', { class: 'slip', dataset: { gid: b.gid } },
    h('button', { class: 'slip__btn', type: 'button', 'aria-label': have ? `Open ${b.title}` : `Add ${b.title} and open it` }),
    tcover({ id: `g${b.gid}`, title: b.title, author: b.author, kind: 'gutenberg' }),
    h('div', { class: 'slip__body' }, h('p', { class: 'slip__title', text: b.title }), h('p', { class: 'slip__by' }, h('span', { text: b.author || 'Unknown author' }))),
    end);
  li.firstChild.addEventListener('click', () => (have ? openDoc(have) : addBook(b, li, end)));
  return li;
}
async function addBook(b, li, end) {
  const before = [...end.childNodes];
  li.classList.add('is-busy');
  end.replaceChildren(h('span', { class: 'spin' }), 'Adding');
  try {
    const doc = await api.post('/api/discover/add', { gid: b.gid });
    await loadLibrary();
    openDoc(doc);
  } catch (e) {
    toast(e.message);
    end.replaceChildren(...before);
  } finally { li.classList.remove('is-busy'); }
}
export function wireDiscover() {
  let t = 0;
  $('#discoverForm').addEventListener('submit', (e) => {
    e.preventDefault();
    clearTimeout(t);
    const q = $('#discoverQ').value.trim();
    if (!q) { hideDiscoverResults(); return; }
    searchDiscover(q, 1);
  });
  $('#discoverQ').addEventListener('input', () => {
    clearTimeout(t);
    const q = $('#discoverQ').value.trim();
    if (!q) { hideDiscoverResults(); return; }
    t = setTimeout(() => {
      const cur = $('#discoverQ').value.trim();
      if (cur) searchDiscover(cur, 1);
    }, 450);
  });
  $('#discoverMore').addEventListener('click', () => searchDiscover(D.q, typeof D.next === 'number' ? D.next : D.page + 1));
}

// A downloaded document gets an offline mark on its slip; the list refreshes when that changes.
offline.bus.addEventListener('change', () => { if (S.library.length) renderLibrary(); });
