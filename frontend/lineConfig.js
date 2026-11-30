export const LINE_DEFINITIONS = [
  { key: 'entry', label: 'Acquisto', light: '#2166b1', dark: '#81b8fa', width: 1, dash: 'dashed' },
  { key: 'stop', label: 'Stop loss', light: '#bd3345', dark: '#ff8897', width: 1, dash: 'dashed' },
  { key: 'target', label: 'Target (TP1–TP3)', light: '#008477', dark: '#67dac2', width: 1, dash: 'dashed' },
  { key: 'reached', label: 'Livello raggiunto', light: '#737b86', dark: '#a4adba', width: 1, dash: 'dashed' },
  { key: 'live', label: 'Prezzo live', light: '#8044af', dark: '#c49aff', width: 1, dash: 'dotted' },
  { key: 'poc_all', label: 'POC (tutto orizzonte)', light: '#64748b', dark: '#94a3b8', width: 1.5, dash: 'solid' },
  { key: 'poc_high', label: 'POCH (dal massimo)', light: '#c2410c', dark: '#fb923c', width: 1.5, dash: 'solid' },
];

export const DASH_PATTERNS = {
  solid: [],
  dashed: [7, 4],
  dotted: [2, 4],
  dashdot: [8, 4, 2, 4],
};

const DASH_LABELS = [
  ['solid', 'Continua'],
  ['dashed', 'Tratteggiata'],
  ['dotted', 'Punteggiata'],
  ['dashdot', 'Tratto-punto'],
];

const WIDTH_OPTIONS = [1, 1.5, 2, 2.5, 3, 4];
const TABLE_LEVEL_KEYS = ['entry', 'stop', 'target', 'reached', 'live'];

export function resolveLineStyles(customStyles = {}, theme = 'light') {
  const dark = theme === 'dark';
  const resolved = {};
  for (const def of LINE_DEFINITIONS) {
    const custom = customStyles?.[def.key];
    const color = typeof custom?.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(custom.color)
      ? custom.color
      : (dark ? def.dark : def.light);
    const width = typeof custom?.width === 'number' && Number.isFinite(custom.width) && custom.width >= 0.5 && custom.width <= 5
      ? custom.width
      : def.width;
    const dash = typeof custom?.dash === 'string' && Object.hasOwn(DASH_PATTERNS, custom.dash)
      ? custom.dash
      : def.dash;
    resolved[def.key] = { color, width, dash };
  }
  return resolved;
}

export function applyTableLevelColors(customStyles = {}) {
  const root = document.documentElement;
  for (const key of TABLE_LEVEL_KEYS) {
    const color = customStyles?.[key]?.color;
    if (typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color)) {
      root.style.setProperty('--level-' + key, color);
    } else {
      root.style.removeProperty('--level-' + key);
    }
  }
}

export function setupLineConfigDialog(chart) {
  const byId = id => document.getElementById(id);
  const openBtn = byId('config-toggle');
  const dialog = byId('config-dialog');
  const closeBtn = byId('config-close');
  const resetBtn = byId('config-reset');
  const saveBtn = byId('config-save');
  const body = byId('config-lines-body');
  const status = byId('config-status');
  if (!openBtn || !dialog || !body) return;

  let savedStyles = {};
  let draftStyles = {};

  const currentTheme = () => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';

  function applyStyles(styles) {
    applyTableLevelColors(styles);
    chart.setLineStyles(styles);
  }

  function renderRows() {
    const resolved = resolveLineStyles(draftStyles, currentTheme());
    body.replaceChildren();
    for (const def of LINE_DEFINITIONS) {
      const style = resolved[def.key];
      const tr = body.insertRow();
      tr.insertCell().textContent = def.label;

      const colorInput = document.createElement('input');
      colorInput.type = 'color';
      colorInput.value = style.color;
      colorInput.setAttribute('aria-label', 'Colore ' + def.label);
      colorInput.addEventListener('input', () => {
        draftStyles[def.key] = { ...resolved[def.key], ...draftStyles[def.key], color: colorInput.value };
        applyStyles(draftStyles);
      });
      tr.insertCell().append(colorInput);

      const widthSelect = document.createElement('select');
      widthSelect.setAttribute('aria-label', 'Spessore ' + def.label);
      for (const w of WIDTH_OPTIONS) {
        const opt = new Option(String(w).replace('.', ',') + ' px', String(w));
        if (Math.abs(style.width - w) < 0.01) opt.selected = true;
        widthSelect.append(opt);
      }
      widthSelect.addEventListener('change', () => {
        draftStyles[def.key] = { ...resolved[def.key], ...draftStyles[def.key], width: Number(widthSelect.value) };
        applyStyles(draftStyles);
      });
      tr.insertCell().append(widthSelect);

      const dashSelect = document.createElement('select');
      dashSelect.setAttribute('aria-label', 'Tratto ' + def.label);
      for (const [value, label] of DASH_LABELS) {
        const opt = new Option(label, value);
        if (style.dash === value) opt.selected = true;
        dashSelect.append(opt);
      }
      dashSelect.addEventListener('change', () => {
        draftStyles[def.key] = { ...resolved[def.key], ...draftStyles[def.key], dash: dashSelect.value };
        applyStyles(draftStyles);
      });
      tr.insertCell().append(dashSelect);
    }
  }

  async function loadGlobalConfig() {
    try {
      const response = await fetch('/api/global-config', { headers: { Accept: 'application/json' } });
      if (!response.ok) return;
      const data = await response.json();
      savedStyles = data.line_styles && typeof data.line_styles === 'object' ? data.line_styles : {};
      draftStyles = structuredClone(savedStyles);
      applyStyles(savedStyles);
    } catch {
      // Fall back to defaults if unavailable.
    }
  }

  async function persistStyles(styles) {
    status.textContent = 'Salvataggio…';
    saveBtn.disabled = true;
    try {
      const response = await fetch('/api/global-config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ schema_version: 1, line_styles: styles }),
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      savedStyles = data.line_styles && typeof data.line_styles === 'object' ? data.line_styles : {};
      draftStyles = structuredClone(savedStyles);
      applyStyles(savedStyles);
      status.textContent = '';
      return true;
    } catch {
      status.textContent = 'Errore durante il salvataggio.';
      return false;
    } finally {
      saveBtn.disabled = false;
    }
  }

  openBtn.addEventListener('click', () => {
    draftStyles = structuredClone(savedStyles);
    status.textContent = '';
    renderRows();
    dialog.showModal();
  });

  const cancel = () => {
    draftStyles = structuredClone(savedStyles);
    applyStyles(savedStyles);
    dialog.close();
  };

  closeBtn?.addEventListener('click', cancel);
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    cancel();
  });

  resetBtn?.addEventListener('click', () => {
    draftStyles = {};
    applyStyles(draftStyles);
    renderRows();
    status.textContent = 'Predefiniti ripristinati (premi Salva per confermare).';
  });

  saveBtn?.addEventListener('click', async () => {
    if (await persistStyles(draftStyles)) dialog.close();
  });

  loadGlobalConfig();
}
