import { S, saveSettings } from './store.js';
import { $$, setIcon } from './util.js';

export const THEME_COLORS = {
  daylight: '#FAFBF9',
  paper: '#F6EFE2',
  sage: '#E6EDE9',
  nocturne: '#141210',
  dusk: '#11171B',
  oled: '#000000',
};

const LIGHT_THEMES = new Set(['daylight', 'paper', 'sage']);
const DARK_THEMES = new Set(['nocturne', 'dusk', 'oled']);
const VALID_THEMES = new Set(['auto', ...LIGHT_THEMES, ...DARK_THEMES]);

const mq = matchMedia('(prefers-color-scheme: dark)');

let lastLight = 'paper';
let lastDark = 'nocturne';

export function normalizeTheme(t) {
  if (t === 'light') return 'sage';
  if (t === 'dark') return 'nocturne';
  return VALID_THEMES.has(t) ? t : 'auto';
}

export function themePolarity(t) {
  return DARK_THEMES.has(t) ? 'dark' : 'light';
}

function loadLastPrefs() {
  try {
    const ll = normalizeTheme(localStorage.getItem('lorelei-last-light'));
    if (LIGHT_THEMES.has(ll)) lastLight = ll;
    const ld = normalizeTheme(localStorage.getItem('lorelei-last-dark'));
    if (DARK_THEMES.has(ld)) lastDark = ld;
  } catch { /* private mode */ }
}

function rememberPref(theme) {
  if (LIGHT_THEMES.has(theme)) {
    lastLight = theme;
    try { localStorage.setItem('lorelei-last-light', theme); } catch { /* private mode */ }
  } else if (DARK_THEMES.has(theme)) {
    lastDark = theme;
    try { localStorage.setItem('lorelei-last-dark', theme); } catch { /* private mode */ }
  }
}

export function resolvedTheme() {
  const t = normalizeTheme(S.settings.theme);
  if (t === 'auto') return mq.matches ? 'nocturne' : 'paper';
  return t;
}

export function applyTheme() {
  const r = resolvedTheme();
  const pol = themePolarity(r);
  rememberPref(r);
  document.documentElement.dataset.theme = r;
  document.documentElement.dataset.polarity = pol;
  try { localStorage.setItem('lorelei-theme', r); } catch { /* private mode */ }
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.content = THEME_COLORS[r] || THEME_COLORS.sage;
  for (const b of $$('.js-theme')) {
    setIcon(b, pol === 'dark' ? 'sun' : 'moon');
    b.setAttribute('aria-label', pol === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
  }
}

export function setTheme(t) {
  const norm = normalizeTheme(t);
  if (norm !== 'auto') rememberPref(norm);
  saveSettings({ theme: norm });
  applyTheme();
}

export function toggleTheme() {
  const pol = themePolarity(resolvedTheme());
  setTheme(pol === 'dark' ? lastLight : lastDark);
}

loadLastPrefs();
mq.addEventListener('change', () => {
  if (normalizeTheme(S.settings.theme) === 'auto') applyTheme();
});

// Paint cached theme + polarity synchronously before settings load to prevent flash.
try {
  const cached = localStorage.getItem('lorelei-theme');
  const norm = cached ? normalizeTheme(cached) : 'auto';
  const boot = norm === 'auto' ? (mq.matches ? 'nocturne' : 'paper') : norm;
  const pol = themePolarity(boot);
  document.documentElement.dataset.theme = boot;
  document.documentElement.dataset.polarity = pol;
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta && THEME_COLORS[boot]) meta.content = THEME_COLORS[boot];
} catch { /* ignore */ }
