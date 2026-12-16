// Unified ⌘K Command Palette: smart URL routing, Library search, Jump & Actions, Webnovels, and Voices.
import { $, h, icon, api, enc, cover, byline, kindLabel, pct, toast, closeSheet, rememberVoice, fillFace } from './util.js';
import { S, saveSettings, go } from './store.js';
import { setTheme } from './theme.js';
import { host } from './host.js';
import { player, R } from './reader.js';
import { openSettings } from './sheets.js';
import { loadLibrary } from './library.js';
import * as offline from './offline.js';

const URL_RE = /^(https?|kataru|lorelei):\/\//i;
const REPO_URL_RE = /(\.json(\?|#|$)|\/opds\b|opds|plugins(\.min)?\.json|catalog\.xml)/i;

const THEMES = [
  { id: 'daylight', label: 'Daylight', sub: 'Crisp editorial white', swatch: '#FAFBF9', icon: 'sun', kw: 'light white crisp clean' },
  { id: 'paper', label: 'Warm Paper', sub: 'Low-glare warm sepia', swatch: '#F6EFE2', icon: 'sun', kw: 'light sepia warm book' },
  { id: 'sage', label: 'Sage', sub: 'Classic river sage', swatch: '#E6EDE9', icon: 'sun', kw: 'light classic green' },
  { id: 'nocturne', label: 'Nocturne', sub: 'Espresso ink & champagne gold', swatch: '#141210', icon: 'moon', kw: 'dark espresso gold amber night kataru' },
  { id: 'dusk', label: 'Dusk', sub: 'Soft midnight slate', swatch: '#11171B', icon: 'moon', kw: 'dark slate night' },
  { id: 'oled', label: 'OLED Black', sub: 'True pitch black for night', swatch: '#000000', icon: 'moon', kw: 'dark black amoled pitch night' },
];

const VIEW_META = {
  extensions: { label: 'Webnovels', sub: 'Browse sources, novels & repos', icon: 'globe2', kw: 'webnovels novels catalogs repos sources extensions' },
  voices: { label: 'Voices', sub: 'Explore, preview & manage voices', icon: 'voice', kw: 'voices voicelab tts narrator' },
  queue: { label: 'Up next', sub: 'Listening queue & autoplay', icon: 'list', kw: 'up next queue playlist' },
  notebook: { label: 'Notes', sub: 'Highlights & margin notes', icon: 'note', kw: 'notes highlights notebook' },
  stats: { label: 'Stats', sub: 'Listening history & streaks', icon: 'chart', kw: 'stats analytics history' },
};

const P = {
  dlg: null,
  input: null,
  clearBtn: null,
  results: null,
  items: [],
  activeIdx: 0,
  userMoved: false,
  lastPointer: { x: -1, y: -1 },
  lastFocus: null,
  debounce: 0,
  searchSeq: 0,
  novels: [],
  novelsLoading: false,
  voices: [],
  voicesLoading: false,
  libFetched: false,
};

function openLibraryDoc(doc) {
  if (!doc || !doc.id) return;
  if (doc.kind === 'audiobook') location.hash = `#/x/listen/${enc(doc.id)}`;
  else go(doc.id);
}

function shortUrl(raw) {
  try {
    const u = new URL(raw);
    const out = `${u.host}${u.pathname}${u.search}`;
    return out.length > 68 ? `${out.slice(0, 66)}…` : out;
  } catch {
    return raw.length > 68 ? `${raw.slice(0, 66)}…` : raw;
  }
}

function extractParam(raw, names) {
  try {
    const u = new URL(raw);
    for (const k of names) {
      const v = u.searchParams.get(k);
      if (v) return v.trim();
    }
  } catch {
    for (const k of names) {
      const m = raw.match(new RegExp(`[?&]${k}=([^&]+)`, 'i'));
      if (m) {
        try { return decodeURIComponent(m[1]).trim(); } catch { return m[1].trim(); }
      }
    }
  }
  return '';
}

async function openPastedUrl(url) {
  const ext = window.LoreleiExtensions;
  if (ext && typeof ext.handleUrlPaste === 'function') {
    await ext.handleUrlPaste(url);
    return;
  }
  toast('Importing link…');
  try {
    const fd = new FormData();
    fd.append('url', url);
    const doc = await api.post('/api/import', fd);
    await loadLibrary();
    if (doc && doc.id) {
      toast(`Added “${doc.title || 'Link'}”`, { action: 'Open', onAction: () => openLibraryDoc(doc), ms: 6000 });
      openLibraryDoc(doc);
    }
  } catch (e) {
    toast((e && e.message) || 'Could not import link');
  }
}

function termScore(term, text) {
  if (!term) return 1;
  if (!text) return 0;
  if (text === term) return 1000;
  if (text.startsWith(term)) return 800 - text.length * 0.05;
  const idx = text.indexOf(term);
  if (idx >= 0) {
    const boundary = idx === 0 || /[\s\-_.:/]/.test(text[idx - 1]);
    return (boundary ? 620 : 480) - idx * 0.5;
  }
  let qi = 0, score = 0, run = 0;
  for (let i = 0; i < text.length && qi < term.length; i++) {
    if (text[i] === term[qi]) {
      qi++;
      run++;
      score += 10 + run * 4 + (i === 0 || /[\s\-_.:/]/.test(text[i - 1]) ? 12 : 0);
    } else {
      run = 0;
    }
  }
  return qi === term.length ? Math.max(1, score - text.length * 0.1) : 0;
}

function fuzzyScore(query, haystack) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return 1;
  const t = String(haystack || '').toLowerCase();
  const terms = q.split(/\s+/).filter(Boolean);
  let total = 0;
  for (const term of terms) {
    const s = termScore(term, t);
    if (!s) return 0;
    total += s;
  }
  return total;
}

function normalizeNovelHits(res) {
  const hits = [];
  const groups = Array.isArray(res)
    ? (res.length && Array.isArray(res[0] && res[0].items) ? res : null)
    : (Array.isArray(res && res.groups) ? res.groups : null);
  if (groups) {
    for (const g of groups) {
      const src = (g && g.source) || {};
      const sourceId = src.id || (g && (g.source_id || g.sourceId)) || '';
      const sourceName = src.name || (g && (g.source_name || g.sourceName)) || sourceId || 'Source';
      for (const it of ((g && g.items) || []).slice(0, 4)) {
        if (!it || !it.title) continue;
        hits.push({ item: it, sourceId, sourceName });
      }
    }
  } else {
    const arr = Array.isArray(res) ? res : (Array.isArray(res && res.items) ? res.items : []);
    for (const entry of arr) {
      if (!entry) continue;
      const item = entry.item || entry;
      const sourceId = entry.sourceId || entry.source_id || (entry.source && entry.source.id) || item.source_id || item.sourceId || '';
      const sourceName = entry.sourceName || entry.source_name || (entry.source && entry.source.name) || sourceId || 'Source';
      if (item && item.title) hits.push({ item, sourceId, sourceName });
    }
  }
  return hits.slice(0, 8);
}

function buildUrlSection(q) {
  if (!URL_RE.test(q)) return null;
  const rows = [];
  if (/^(kataru|lorelei):\/\/add-repo\b/i.test(q)) {
    const target = extractParam(q, ['url', 'repo']);
    rows.push({
      key: `url:add-repo:${target || q}`,
      title: 'Add catalog repository',
      sub: target ? shortUrl(target) : q,
      icon: 'layers',
      badge: 'Repo',
      badgeAccent: true,
      run: () => {
        if (!target) { toast('Missing repository URL in link'); return; }
        location.hash = `#/x/extensions?add_repo=${enc(target)}`;
      },
    });
  } else if (/^(kataru|lorelei):\/\/open\b/i.test(q)) {
    const target = extractParam(q, ['url']);
    rows.push({
      key: `url:open:${target || q}`,
      title: 'Open & listen from link',
      sub: target ? shortUrl(target) : q,
      icon: 'link',
      badge: 'Link',
      badgeAccent: true,
      run: () => { openPastedUrl(target || q); },
    });
  } else {
    rows.push({
      key: `url:paste:${q}`,
      title: 'Open & listen from link',
      sub: shortUrl(q),
      icon: 'link',
      badge: 'Link',
      badgeAccent: true,
      run: () => { openPastedUrl(q); },
    });
    if (REPO_URL_RE.test(q)) {
      rows.push({
        key: `url:repo:${q}`,
        title: 'Add as catalog repository',
        sub: `Install catalog from ${shortUrl(q)}`,
        icon: 'layers',
        badge: 'Repo',
        run: () => { location.hash = `#/x/extensions?add_repo=${enc(q)}`; },
      });
    }
  }
  return { id: 'url', title: 'Smart URL Action', items: rows };
}

function buildLibrarySection(q) {
  const lib = Array.isArray(S.library) ? S.library : [];
  if (!lib.length) return null;
  let picked;
  if (!q) {
    picked = lib.slice(0, 5);
  } else {
    picked = lib
      .map((doc) => {
        const ext = doc.extra && doc.extra.extensions;
        const hay = [
          doc.title,
          doc.author,
          kindLabel(doc.kind),
          doc.kind,
          ext ? 'webnovel novel' : '',
          doc.kind === 'audiobook' ? 'audiobook audio' : '',
          offline.has(doc.id) ? 'offline' : '',
        ].filter(Boolean).join(' ');
        return { doc, score: fuzzyScore(q, hay) };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 8)
      .map((x) => x.doc);
  }
  if (!picked.length) return null;
  const rows = picked.map((doc) => {
    const ext = doc.extra && doc.extra.extensions;
    const newCh = Number(ext && ext.new_chapters) || 0;
    const bits = [byline(doc)];
    if (ext && (ext.loaded || ext.total)) bits.push(`${ext.loaded || 0}/${ext.total || ext.loaded || 0} ch`);
    if (doc.progress > 0) bits.push(pct(doc.progress));
    let badge = '';
    let badgeAccent = false;
    if (newCh > 0) { badge = `+${newCh} new`; badgeAccent = true; }
    else if (ext) badge = 'Webnovel';
    else if (doc.kind === 'audiobook') badge = 'Audiobook';
    else if (offline.has(doc.id)) badge = 'Offline';
    return {
      key: `lib:${doc.id}`,
      title: doc.title || 'Untitled',
      sub: bits.join(' · '),
      lead: () => cover(doc, 'pal__cov'),
      badge,
      badgeAccent,
      run: () => openLibraryDoc(doc),
    };
  });
  return { id: 'library', title: 'Library', items: rows };
}

function buildActionsSection(q) {
  const regViews = new Set(host.items('views').map((v) => v.id));
  const all = [];

  if (R.doc) {
    all.push({
      key: 'act:playback',
      title: player.playing ? 'Pause playback' : 'Resume playback',
      sub: R.doc.title || 'Current document',
      icon: player.playing ? 'pause' : 'play',
      badge: 'Player',
      kw: 'play pause toggle audio listen playback',
      run: () => player.toggle(),
    });
  }

  all.push(
    {
      key: 'go:library',
      title: 'Library',
      sub: 'Your books, articles & webnovels',
      icon: 'book',
      badge: 'Go to',
      kw: 'go jump library home shelf books',
      run: () => { location.hash = '#/library'; },
    },
    {
      key: 'go:discover',
      title: 'Discover',
      sub: 'Free classics, audiobooks & shelves',
      icon: 'search',
      badge: 'Go to',
      kw: 'go jump discover explore classics gutenberg',
      run: () => { location.hash = '#/discover'; },
    },
  );

  for (const id of ['extensions', 'voices', 'queue', 'notebook', 'stats']) {
    if (regViews.size && !regViews.has(id)) continue;
    const meta = VIEW_META[id];
    all.push({
      key: `go:${id}`,
      title: meta.label,
      sub: meta.sub,
      icon: meta.icon,
      badge: 'Go to',
      kw: `go jump ${meta.kw}`,
      run: () => {
        if (id === 'queue' && document.body.dataset.view === 'reader' && window.LoreleiQueue && typeof window.LoreleiQueue.openDrawer === 'function') {
          window.LoreleiQueue.openDrawer();
          return;
        }
        location.hash = `#/x/${id}`;
      },
    });
  }

  all.push(
    {
      key: 'act:file',
      title: 'Add file',
      sub: 'Import EPUB, PDF, DOCX, text, or image',
      icon: 'file',
      badge: 'Action',
      kw: 'add import upload file epub pdf docx book',
      run: () => {
        const inp = $('#fileInput');
        if (location.hash !== '#/library') location.hash = '#/library';
        if (inp) inp.click();
      },
    },
    {
      key: 'act:paste',
      title: 'Paste text',
      sub: 'Listen to copied text or notes',
      icon: 'paste',
      badge: 'Action',
      kw: 'add import paste text note clipboard',
      run: () => {
        const openPaste = () => {
          const form = $('#pasteForm');
          const btn = $('.js-mode[data-mode=paste]');
          if (form && form.hidden && btn) btn.click();
          const area = $('#pasteText');
          if (area) area.focus();
        };
        if (location.hash !== '#/library') {
          location.hash = '#/library';
          setTimeout(openPaste, 80);
        } else {
          openPaste();
        }
      },
    },
    {
      key: 'act:settings',
      title: 'Open Settings',
      sub: 'Default voice, theme, pronunciation & offline copies',
      icon: 'gear',
      badge: 'Action',
      kw: 'settings preferences voice theme pronunciation key',
      run: () => openSettings(),
    },
  );

  const curTheme = S.settings.theme === 'light' ? 'sage' : S.settings.theme === 'dark' ? 'nocturne' : (S.settings.theme || 'auto');
  for (const th of THEMES) {
    all.push({
      key: `theme:${th.id}`,
      title: `Switch theme · ${th.label}`,
      sub: th.sub,
      swatch: th.swatch,
      icon: th.icon,
      badge: curTheme === th.id ? 'Active' : 'Theme',
      badgeAccent: curTheme === th.id,
      kw: `theme switch surface appearance color ${th.label} ${th.id} ${th.kw}`,
      run: () => {
        setTheme(th.id);
        toast(`Theme switched to ${th.label}`);
      },
    });
  }

  let matched;
  if (!q) {
    matched = all;
  } else {
    matched = all
      .map((item) => ({ item, score: fuzzyScore(q, `${item.title} ${item.sub} ${item.kw || ''}`) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.item);
  }
  if (!matched.length) return null;
  return { id: 'actions', title: 'Jump & Actions', items: matched };
}

function buildWebnovelsSection(q) {
  if (q.length < 3 || URL_RE.test(q)) return null;
  if (!P.novelsLoading && !P.novels.length) return null;
  const rows = P.novels.map((hit, idx) => ({
    key: `novel:${hit.sourceId}:${hit.item.url || hit.item.title}:${idx}`,
    title: hit.item.title || 'Untitled novel',
    sub: hit.item.author || 'Webnovel',
    icon: 'globe2',
    badge: hit.sourceName || 'Webnovel',
    run: () => {
      const ext = window.LoreleiExtensions;
      if (ext && typeof ext.openItem === 'function') {
        ext.openItem(hit.item, hit.sourceId);
      } else {
        location.hash = '#/x/extensions';
      }
    },
  }));
  return { id: 'webnovels', title: 'Webnovels', loading: P.novelsLoading, items: rows };
}

function buildVoicesSection(q) {
  if (q.length < 3 || URL_RE.test(q)) return null;
  if (!P.voicesLoading && !P.voices.length) return null;
  const rows = P.voices.map((v) => {
    const isDef = v.id === S.settings.voice;
    const tags = [...(v.lang || []).map((l) => String(l).toUpperCase()), ...(v.tags || []).slice(0, 3)].join(', ');
    return {
      key: `voice:${v.id}`,
      title: v.title || 'Untitled voice',
      sub: tags || (v.description || '').trim() || 'Voice',
      lead: () => fillFace(h('span', { class: 'vc-face pal__face' }), v),
      badge: isDef ? 'Default' : 'Set default',
      badgeAccent: isDef,
      run: async () => {
        await saveSettings({ voice: v.id });
        document.dispatchEvent(new CustomEvent('defaultvoice'));
        toast(`Default voice set to “${v.title || 'Voice'}”`);
      },
    };
  });
  return { id: 'voices', title: 'Voices', loading: P.voicesLoading, items: rows };
}

function renderResults() {
  if (!P.results) return;
  const q = (P.input ? P.input.value : '').trim();
  if (P.clearBtn) P.clearBtn.hidden = !q;

  const prevKey = P.userMoved && P.items[P.activeIdx] ? P.items[P.activeIdx].key : null;

  const sections = [
    buildUrlSection(q),
    buildLibrarySection(q),
    buildActionsSection(q),
    buildWebnovelsSection(q),
    buildVoicesSection(q),
  ].filter(Boolean);

  const flat = [];
  const frag = document.createDocumentFragment();

  for (const sec of sections) {
    const group = h('div', { class: 'pal__group', role: 'group', 'aria-label': sec.title });
    const head = h('div', { class: 'pal__sec' },
      h('span', { text: sec.title }),
      sec.loading ? h('span', { class: 'pal__sec-spin' }, h('span', { class: 'spin' }), 'Searching…') : null);
    group.append(head);

    for (const item of sec.items) {
      const idx = flat.length;
      const id = `palOpt${idx}`;
      flat.push(item);

      let leadEl;
      if (typeof item.lead === 'function') {
        leadEl = item.lead();
      } else if (item.swatch) {
        const sw = h('span', { class: 'pal__swatch', 'aria-hidden': 'true' });
        sw.style.background = item.swatch;
        leadEl = sw;
      } else {
        leadEl = h('span', { class: 'pal__lead', 'aria-hidden': 'true' }, icon(item.icon || 'spark'));
      }

      const row = h('button', {
        class: 'pal__item',
        id,
        type: 'button',
        role: 'option',
        'aria-selected': 'false',
        dataset: { idx: String(idx) },
      },
        leadEl,
        h('span', { class: 'pal__txt' },
          h('span', { class: 'pal__title', text: item.title }),
          item.sub ? h('span', { class: 'pal__sub', text: item.sub }) : null),
        item.badge ? h('span', { class: 'pal__end' },
          h('span', { class: `pal__badge${item.badgeAccent ? ' pal__badge--accent' : ''}`, text: item.badge })) : h('span', { class: 'pal__end' }));

      row.addEventListener('pointermove', (e) => {
        if (Math.abs(e.clientX - P.lastPointer.x) < 3 && Math.abs(e.clientY - P.lastPointer.y) < 3) return;
        P.lastPointer.x = e.clientX;
        P.lastPointer.y = e.clientY;
        if (P.activeIdx !== idx) {
          P.userMoved = true;
          setActive(idx, false);
        }
      });
      row.addEventListener('click', () => runAt(idx));
      group.append(row);
    }
    frag.append(group);
  }

  P.items = flat;
  if (!flat.length && !P.novelsLoading && !P.voicesLoading) {
    frag.append(h('p', { class: 'pal__empty', text: `No matches for “${q}”.` }));
  }
  P.results.replaceChildren(frag);

  let nextIdx = 0;
  if (prevKey) {
    const found = flat.findIndex((it) => it.key === prevKey);
    if (found >= 0) nextIdx = found;
  }
  setActive(flat.length ? Math.min(nextIdx, flat.length - 1) : -1, false);
}

function setActive(idx, scroll = true) {
  P.activeIdx = idx;
  if (!P.results) return;
  const rows = P.results.querySelectorAll('.pal__item');
  rows.forEach((row, i) => {
    const on = i === idx;
    row.classList.toggle('is-active', on);
    row.setAttribute('aria-selected', String(on));
    if (on && scroll) row.scrollIntoView({ block: 'nearest' });
  });
  if (P.input) {
    if (idx >= 0 && rows[idx]) P.input.setAttribute('aria-activedescendant', rows[idx].id);
    else P.input.removeAttribute('aria-activedescendant');
  }
}

function moveActive(delta) {
  const n = P.items.length;
  if (!n) return;
  P.userMoved = true;
  const cur = P.activeIdx < 0 ? 0 : P.activeIdx;
  const next = (cur + delta + n) % n;
  setActive(next, true);
}

function runAt(idx) {
  const item = P.items[idx];
  if (!item) return;
  closePalette(false);
  try {
    const res = item.run && item.run();
    if (res && typeof res.catch === 'function') res.catch((e) => toast((e && e.message) || 'Action failed'));
  } catch (e) {
    toast((e && e.message) || 'Action failed');
  }
}

function scheduleRemoteSearch(raw) {
  clearTimeout(P.debounce);
  const seq = ++P.searchSeq;
  const q = raw.trim();
  if (q.length < 3 || URL_RE.test(q) || !navigator.onLine) {
    P.novels = [];
    P.voices = [];
    P.novelsLoading = false;
    P.voicesLoading = false;
    renderResults();
    return;
  }
  P.debounce = setTimeout(() => {
    if (seq !== P.searchSeq || !P.dlg || !P.dlg.open) return;
    P.novelsLoading = true;
    P.voicesLoading = true;
    renderResults();

    const ext = window.LoreleiExtensions;
    const novelPromise = ext && typeof ext.searchAll === 'function'
      ? Promise.resolve(ext.searchAll(q))
      : api.get(`/api/extensions/search?q=${enc(q)}`);

    novelPromise
      .then((res) => {
        if (seq !== P.searchSeq) return;
        P.novels = normalizeNovelHits(res);
      })
      .catch(() => {
        if (seq !== P.searchSeq) return;
        P.novels = [];
      })
      .finally(() => {
        if (seq !== P.searchSeq) return;
        P.novelsLoading = false;
        renderResults();
      });

    api.get(`/api/voices?q=${enc(q)}&page=1`)
      .then((d) => {
        if (seq !== P.searchSeq) return;
        const items = ((d && d.items) || []).slice(0, 6);
        for (const v of items) rememberVoice(v);
        P.voices = items;
      })
      .catch(() => {
        if (seq !== P.searchSeq) return;
        P.voices = [];
      })
      .finally(() => {
        if (seq !== P.searchSeq) return;
        P.voicesLoading = false;
        renderResults();
      });
  }, 350);
}

async function hydrateLibraryIfNeeded() {
  if ((S.library && S.library.length) || P.libFetched || !navigator.onLine) return;
  P.libFetched = true;
  try {
    const d = await api.get('/api/library');
    if (d && Array.isArray(d.items) && !S.library.length) {
      S.library = d.items;
      if (P.dlg && P.dlg.open) renderResults();
    }
  } catch { /* library optional here */ }
}

function ensurePalette() {
  if (P.dlg && P.dlg.isConnected) return P.dlg;
  const existing = $('#cmdPalette');
  if (existing) {
    P.dlg = existing;
    P.input = $('#palInput');
    P.clearBtn = $('#palClear');
    P.results = $('#palResults');
    return existing;
  }

  const input = h('input', {
    id: 'palInput',
    class: 'pal__input',
    type: 'search',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: 'Search library, webnovels, voices, commands, or paste a URL…',
    role: 'combobox',
    'aria-expanded': 'true',
    'aria-controls': 'palResults',
    'aria-autocomplete': 'list',
    'aria-label': 'Search or run a command',
  });
  const clearBtn = h('button', {
    id: 'palClear',
    class: 'pal__clear',
    type: 'button',
    'aria-label': 'Clear search',
    hidden: true,
  }, icon('x'));
  const results = h('div', { id: 'palResults', class: 'pal__body', role: 'listbox', 'aria-label': 'Results' });
  const foot = h('div', { class: 'pal__foot', 'aria-hidden': 'true' },
    h('span', { class: 'pal__hint' }, h('kbd', { text: '↑' }), h('kbd', { text: '↓' }), 'Navigate'),
    h('span', { class: 'pal__hint' }, h('kbd', { text: '↵' }), 'Open'),
    h('span', { class: 'pal__hint' }, h('kbd', { text: 'Esc' }), 'Close'));

  const dlg = h('dialog', { id: 'cmdPalette', class: 'palette', 'aria-label': 'Command palette' },
    h('div', { class: 'pal__head' },
      h('span', { class: 'pal__ico', 'aria-hidden': 'true' }, icon('search')),
      input,
      clearBtn,
      h('kbd', { class: 'pal__kbd', 'aria-hidden': 'true', text: 'Esc' })),
    results,
    foot);

  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) closePalette();
  });
  dlg.addEventListener('cancel', (e) => {
    e.preventDefault();
    closePalette();
  });
  dlg.addEventListener('close', () => {
    clearTimeout(P.debounce);
    P.searchSeq++;
    P.novelsLoading = false;
    P.voicesLoading = false;
  });

  dlg.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveActive(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveActive(-1); }
    else if (e.key === 'Enter') {
      if (P.activeIdx >= 0 && P.items[P.activeIdx]) {
        e.preventDefault();
        runAt(P.activeIdx);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closePalette();
    }
  });

  input.addEventListener('input', () => {
    P.userMoved = false;
    P.activeIdx = 0;
    renderResults();
    scheduleRemoteSearch(input.value);
  });

  clearBtn.addEventListener('click', () => {
    input.value = '';
    P.userMoved = false;
    P.activeIdx = 0;
    P.novels = [];
    P.voices = [];
    scheduleRemoteSearch('');
    input.focus();
  });

  document.body.append(dlg);
  P.dlg = dlg;
  P.input = input;
  P.clearBtn = clearBtn;
  P.results = results;
  return dlg;
}

export function openPalette(initialQuery = '') {
  const dlg = ensurePalette();
  for (const other of document.querySelectorAll('dialog[open]')) {
    if (other !== dlg) closeSheet(other);
  }
  P.lastFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  P.userMoved = false;
  P.activeIdx = 0;
  P.novels = [];
  P.voices = [];
  P.novelsLoading = false;
  P.voicesLoading = false;
  P.input.value = initialQuery;
  if (!dlg.open) dlg.showModal();
  renderResults();
  if (initialQuery) scheduleRemoteSearch(initialQuery);
  hydrateLibraryIfNeeded();
  requestAnimationFrame(() => {
    P.input.focus();
    P.input.select();
  });
}

export function closePalette(restoreFocus = true) {
  if (!P.dlg || !P.dlg.open) return;
  P.dlg.close();
  if (restoreFocus && P.lastFocus && P.lastFocus.isConnected) {
    try { P.lastFocus.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
  P.lastFocus = null;
}

export function togglePalette() {
  if (P.dlg && P.dlg.open) closePalette();
  else openPalette();
}
