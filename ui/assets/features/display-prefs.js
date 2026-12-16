// Local mirror of the server's step tables (src-tauri/src/plugins/display.rs).
// It only exists so the very first paint, before /api/display/prefs answers, already
// has the reader's own settings instead of a flash of default type or surface.
export const DEFAULTS = {
  size: 3, line: 3, para: 1, measure: 3,
  align: 'left', font: 'ui', hl: 'mark', color: 'mark', surface: 'auto',
  focus: false, listen: false,
};

export const LOCAL_OPTIONS = {
  size: [{ v: 1, label: 'Small', value: 17 }, { v: 2, label: 'Compact', value: 18 }, { v: 3, label: 'Normal', value: 19 },
    { v: 4, label: 'Large', value: 21 }, { v: 5, label: 'Largest', value: 23 }],
  line: [{ v: 1, label: 'Tight', value: 1.45 }, { v: 2, label: 'Snug', value: 1.55 }, { v: 3, label: 'Normal', value: 1.66 },
    { v: 4, label: 'Loose', value: 1.85 }, { v: 5, label: 'Loosest', value: 2.05 }],
  para: [{ v: 1, label: 'Tight', value: 6 }, { v: 2, label: 'Normal', value: 12 }, { v: 3, label: 'Wide', value: 20 },
    { v: 4, label: 'Widest', value: 30 }],
  measure: [{ v: 1, label: 'Narrow', value: 560 }, { v: 2, label: 'Normal', value: 640 }, { v: 3, label: 'Wide', value: 720 },
    { v: 4, label: 'Full', value: 880 }],
  align: ['left', 'justify'],
  font: ['ui', 'book'],
  hl: ['mark', 'underline', 'sentence', 'none'],
  color: ['mark', 'accent', 'ink'],
  surface: ['auto', 'daylight', 'paper', 'sage', 'nocturne', 'dusk', 'oled'],
  focus: [false, true],
  listen: [false, true],
};

export const SURFACES = [
  { id: 'auto', label: 'Auto', polarity: null, bg: null, ink: null, accent: null },
  { id: 'daylight', label: 'Daylight', polarity: 'light', bg: '#FAFBF9', ink: '#131A17', accent: '#1B5E4B' },
  { id: 'paper', label: 'Paper', polarity: 'light', bg: '#F6EFE2', ink: '#2B2116', accent: '#235A49' },
  { id: 'sage', label: 'Sage', polarity: 'light', bg: '#E6EDE9', ink: '#0F3329', accent: '#1D5C4B' },
  { id: 'nocturne', label: 'Nocturne', polarity: 'dark', bg: '#141210', ink: '#F2EAE0', accent: '#EAB564' },
  { id: 'dusk', label: 'Dusk', polarity: 'dark', bg: '#11171B', ink: '#DCE3E0', accent: '#8DD0DC' },
  { id: 'oled', label: 'OLED', polarity: 'dark', bg: '#000000', ink: '#D9E0DD', accent: '#9BD9E4' },
];

export const SURFACE_POLARITY = {
  daylight: 'light',
  paper: 'light',
  sage: 'light',
  nocturne: 'dark',
  dusk: 'dark',
  oled: 'dark',
};

export function stepValue(key, step, opts = LOCAL_OPTIONS) {
  const table = (opts && opts[key]) || LOCAL_OPTIONS[key];
  const i = Math.min(table.length, Math.max(1, Number(step) || 1)) - 1;
  return table[i].value;
}

export function applyDisplayPrefs(p = DEFAULTS, opts = LOCAL_OPTIONS, root = document.documentElement) {
  const prefs = { ...DEFAULTS, ...(p || {}) };
  const surface = Object.prototype.hasOwnProperty.call(SURFACE_POLARITY, prefs.surface) ? prefs.surface : 'auto';
  prefs.surface = surface;
  root.style.setProperty('--rd-size', `${stepValue('size', prefs.size, opts)}px`);
  root.style.setProperty('--rd-lh', String(stepValue('line', prefs.line, opts)));
  root.style.setProperty('--rd-gap', `${stepValue('para', prefs.para, opts)}px`);
  root.style.setProperty('--rd-measure', `${stepValue('measure', prefs.measure, opts)}px`);
  root.dataset.rdAlign = prefs.align;
  root.dataset.rdFont = prefs.font;
  root.dataset.rdHl = prefs.hl;
  root.dataset.rdColor = prefs.color;
  root.dataset.rdSurface = surface;
  const polarity = SURFACE_POLARITY[surface];
  if (polarity) root.dataset.readerPolarity = polarity;
  else delete root.dataset.readerPolarity;
  root.classList.toggle('rd-focus', !!prefs.focus);
  root.classList.toggle('rd-listen', !!prefs.listen);
  return prefs;
}
