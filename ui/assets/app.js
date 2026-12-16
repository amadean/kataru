// Kataru: router, theme, drag and drop, service worker, command palette, feature host.
import { $, $$, h, toast, wireSheets, closeSheet, api, enc } from './util.js';
import { S, loadSettings } from './store.js';
import * as store from './store.js';
import { applyTheme, toggleTheme } from './theme.js';
import { loadLibrary, wireImport, wireDiscover, wireLibraryView, showDiscover, importFiles, flushDeletes } from './library.js';
import * as reader from './reader.js';
import { openReader, leaveReader, saveProgress, R } from './reader.js';
import { onReaderKey } from './controls.js';
import { wireSheetUI, openSettings } from './sheets.js';
import { host, emit, loadFeatures, renderBlocks, renderButtons, popover } from './host.js';
import { initOffline } from './offline.js';
import { openPalette, togglePalette } from './palette.js';

const views = { library: $('#library'), discover: $('#discover'), reader: $('#reader'), x: $('#xview') };
const SEC_ICONS = { queue: 'list', notebook: 'note', stats: 'chart' };
let current = '';

function secondaryViews() {
  return host.items('views').filter((v) => v.nav && v.secondary);
}

function paintNavActive() {
  for (const t of $$('.tab, .bnav__b[data-tab]')) {
    if (t.dataset.tab === current) t.setAttribute('aria-current', 'page');
    else t.removeAttribute('aria-current');
  }
  const sec = secondaryViews();
  const onSec = sec.some((v) => `x:${v.id}` === current);
  for (const btn of [$('#navMoreBtn'), $('#bnavMoreBtn')]) {
    if (!btn) continue;
    btn.hidden = sec.length === 0;
    btn.classList.toggle('is-active', onSec);
    if (onSec) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  }
}

function setAddOpen(open) {
  const panel = $('#importPanel'), scrim = $('#importScrim');
  if (!panel) return;
  panel.classList.toggle('is-open', !!open);
  if (scrim) scrim.hidden = !open;
}

function wireAddPanel() {
  for (const id of ['#addFab', '#addOpenBtn', '#emptyAddBtn']) {
    const b = $(id);
    if (b) b.addEventListener('click', () => setAddOpen(!$('#importPanel')?.classList.contains('is-open')));
  }
  const close = $('#addCloseBtn');
  if (close) close.addEventListener('click', () => setAddOpen(false));
  const scrim = $('#importScrim');
  if (scrim) scrim.addEventListener('click', () => setAddOpen(false));
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && $('#importPanel')?.classList.contains('is-open')) setAddOpen(false);
  });
  document.addEventListener('kataru:imported', () => setAddOpen(false));
}

function paintTabs() {
  const tabs = $('#tabs');
  if (tabs) {
    for (const a of $$('.tab[data-feat]', tabs)) a.remove();
    for (const v of host.items('views')) {
      if (v.nav && !v.secondary) {
        tabs.append(h('a', { class: 'tab', href: `#/x/${v.id}`, dataset: { tab: `x:${v.id}`, feat: v.id }, text: v.nav }));
      }
    }
  }
  paintNavActive();
}

function wireNavChrome() {
  const cmdKbd = $('#cmdKbd');
  if (cmdKbd) {
    const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
    cmdKbd.textContent = isMac ? '⌘K' : 'Ctrl K';
  }
  const cmdTrigger = $('#cmdTrigger');
  if (cmdTrigger) cmdTrigger.addEventListener('click', () => openPalette());
  for (const moreBtn of [$('#navMoreBtn'), $('#bnavMoreBtn')]) {
    if (!moreBtn) continue;
    moreBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const sec = secondaryViews();
      if (!sec.length) return;
      const items = sec.map((v) => ({
        label: v.nav,
        icon: `x:${v.id}` === current ? 'check' : (v.icon || SEC_ICONS[v.id] || 'layers'),
        run: () => { location.hash = `#/x/${v.id}`; },
      }));
      popover(moreBtn, items, { label: 'More sections' });
    });
  }
  wireAddPanel();
}

async function route() {
  const hash = location.hash || '#/library';
  const qIdx = hash.indexOf('?');
  const baseHash = qIdx >= 0 ? hash.slice(0, qIdx) : hash;
  const rawQuery = qIdx >= 0 ? hash.slice(qIdx + 1) : '';
  // PWA shortcuts: /#/continue picks up the last book, /#/add opens the link field.
  if (baseHash === '#/continue') {
    let target = '#/library';
    try {
      const d = await api.get('/api/library');
      const items = (d && d.items) || [];
      const pick = items.find((x) => (x.progress || 0) < 0.995 && ((x.position && x.position.updated) || x.opened)) || items[0];
      if (pick) target = pick.kind === 'audiobook' ? `#/x/listen/${enc(pick.id)}` : `#/read/${enc(pick.id)}`;
    } catch { /* the library itself will explain */ }
    location.hash = target;
    return;
  }
  if (baseHash === '#/add') {
    location.hash = '#/library';
    setTimeout(() => { setAddOpen(true); const b = $('.js-mode[data-mode=link]'); if (b) b.click(); }, 350);
    return;
  }
  const m = baseHash.match(/^#\/read\/(.+)$/);
  const x = baseHash.match(/^#\/x\/([\w-]+)(?:\/(.*))?$/);
  const name = m ? 'reader' : x ? 'x' : baseHash.startsWith('#/discover') ? 'discover' : 'library';
  let params = '';
  if (x && x[2]) {
    try { params = decodeURIComponent(x[2]); } catch { params = x[2]; }
  }
  for (const d of $$('dialog[open]')) closeSheet(d);
  if (name !== 'reader') leaveReader();
  const key = x ? `x:${x[1]}` : name;
  const changed = key !== current; current = key;
  for (const [k, v] of Object.entries(views)) v.hidden = k !== name;
  $('#homebar').hidden = name === 'reader';
  const bnav = $('#bnav');
  if (bnav) bnav.hidden = name === 'reader';
  setAddOpen(false);
  document.body.dataset.view = name;
  paintNavActive();
  emit('route', { name, key, params, query: rawQuery });
  if (name === 'reader') {
    let docId = m[1];
    try { docId = decodeURIComponent(m[1]); } catch { /* keep raw */ }
    await openReader(docId);
    return;
  }
  if (changed) window.scrollTo({ top: 0 });
  if (name === 'x') {
    const v = host.items('views').find((it) => it.id === x[1]);
    document.title = `${(v && v.title) || 'Kataru'} · Kataru`;
    const box = $('#xview');
    if (!v) { box.replaceChildren(h('p', { class: 'muted', text: 'This page is not available.' })); return; }
    box.replaceChildren();
    try { await v.render(box, params, rawQuery); } catch (e) { box.replaceChildren(h('p', { class: 'import__err', text: e.message })); }
    return;
  }
  if (name === 'library') { document.title = 'Kataru'; await loadLibrary(); renderBlocks($('#featLibrary'), 'librarySections', {}); }
  else { document.title = 'Discover · Kataru'; showDiscover(); renderBlocks($('#featDiscover'), 'discoverSections', {}); }
}

function wireDrop() {
  const drop = $('#drop');
  let depth = 0;
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; drop.hidden = false; });
  addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth) drop.hidden = true; });
  addEventListener('drop', async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); depth = 0; drop.hidden = true;
    const files = [...e.dataTransfer.files]; if (!files.length) return;
    if (current !== 'library') location.hash = '#/library';
    await importFiles(files);
  });
}

function wireKeys() {
  addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
      if ($('#onboarding')) return;
      e.preventDefault();
      togglePalette();
      return;
    }
    if (e.defaultPrevented) return;
    if (e.key === 'Escape' && !$('#toast').hidden) $('#toast').hidden = true;
    if (document.querySelector('dialog[open]')) return;
    const t = e.target;
    const inField = !!(t && t.closest('input, textarea, select, [contenteditable]'));
    if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !inField && current !== 'reader') {
      if ($('#onboarding')) return;
      e.preventDefault();
      openPalette();
      return;
    }
    if (current !== 'reader') return;
    if (t && (inField || (t.closest('button, a') && (e.key === ' ' || e.key === 'Enter')))) {
      if (!(t.id === 'play' && e.key === ' ')) return;
    }
    onReaderKey(e);
  });
}

// Feature slots that live in static places render whenever the slot changes or the app context does.
function paintStaticSlots() {
  const ctx = { doc: R.doc };
  renderButtons($('#featImport'), 'importButtons', {}, 'key key--wide');
  renderButtons($('#featReaderButtons'), 'readerButtons', ctx);
  renderButtons($('#featTray'), 'trayButtons', ctx, 'key chip');
  paintTabs();
}

async function init() {
  // Inside the Tauri app: the bridge first (it rewrites file URLs and knows the data dir),
  // then the first-run key card. In a browser both steps are no-ops.
  if (window.LoreleiBridge) {
    try { await window.LoreleiBridge.boot(); } catch (e) { console.warn('bridge boot failed', e); } // eslint-disable-line no-console
    // The scripted run starts before the first-run card, because it drives that card.
    if (window.LoreleiBridge.selftest) window.LoreleiBridge.maybeSelftest();
    const ready = await window.LoreleiBridge.gate();
    if (!ready) return;   // the first-run card is still up
  }
  wireSheets(); wireSheetUI(); wireImport(); wireLibraryView(); wireDiscover(); wireDrop(); wireKeys(); wireNavChrome();
  for (const b of $$('.js-theme')) b.addEventListener('click', toggleTheme);
  for (const b of $$('.js-settings')) b.addEventListener('click', () => { for (const d of $$('dialog[open]')) closeSheet(d); openSettings(); });
  try { await loadSettings(); } catch (e) { toast(`Settings unavailable: ${e.message}`); }
  applyTheme();
  host.player = reader.player; host.reader = reader; host.store = store;
  await loadFeatures();
  paintStaticSlots();
  host.bus.addEventListener('slots', paintStaticSlots);
  reader.bus.addEventListener('opened', paintStaticSlots);
  for (const t of ['opened', 'chapter', 'para', 'marks']) reader.bus.addEventListener(t, (e) => emit(t, { ...e.detail, doc: R.doc }));
  addEventListener('hashchange', route);
  addEventListener('pagehide', () => { flushDeletes(); if (R.doc && (R.active || reader.player.playing)) saveProgress(true); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && R.doc && (R.active || reader.player.playing)) saveProgress(true); });
  await route();
  if (!window.LoreleiBridge && 'serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('/sw.js').catch(() => {});
  initOffline();
  void S;
}
init();
