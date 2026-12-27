export const LINE_DEFINITIONS = [
  { key: 'entry', label: 'Acquisto', light: '#2166b1', dark: '#81b8fa', width: 1, dash: 'dashed' },
  { key: 'stop', label: 'Stop loss', light: '#bd3345', dark: '#ff8897', width: 1, dash: 'dashed' },
  { key: 'target', label: 'Ordini attivi SELL', light: '#008477', dark: '#67dac2', width: 1, dash: 'dashed' },
  { key: 'buy_order', label: 'Ordini attivi BUY', light: '#0284c7', dark: '#38bdf8', width: 1, dash: 'dashed' },
  { key: 'reached', label: 'Vendite eseguite', light: '#737b86', dark: '#a4adba', width: 1, dash: 'dashed' },
  { key: 'live', label: 'Prezzo live', light: '#8044af', dark: '#c49aff', width: 1, dash: 'dotted' },
  { key: 'alert_pull_back', label: 'Pullback', light: '#bd3345', dark: '#ff596e', width: 1, dash: 'dotted' },
  { key: 'alert_breakout', label: 'Breakout', light: '#bd3345', dark: '#ff596e', width: 1, dash: 'dotted' },
  { key: 'poc_all', label: 'POC (tutto orizzonte)', light: '#64748b', dark: '#94a3b8', width: 1.5, dash: 'solid' },
  { key: 'poc_high', label: 'POCH (dal massimo)', light: '#c2410c', dark: '#fb923c', width: 1.5, dash: 'solid' },
  { key: 'poc_custom', label: 'POCC (custom)', light: '#7e22ce', dark: '#c084fc', width: 1.5, dash: 'solid' },
  { key: 'bid', label: 'Bid IBKR', light: '#0369a1', dark: '#7dd3fc', width: 1, dash: 'dashed' },
  { key: 'ask', label: 'Ask IBKR', light: '#a16207', dark: '#facc15', width: 1, dash: 'dashed' },
  { key: 'calc_entry', label: 'Calcolatrice · Acquisto', light: '#1d4ed8', dark: '#60a5fa', width: 3, dash: 'solid' },
  { key: 'calc_stop', label: 'Calcolatrice · Stop loss', light: '#dc2626', dark: '#f87171', width: 3, dash: 'solid' },
  { key: 'calc_target', label: 'Calcolatrice · Take profit', light: '#059669', dark: '#34d399', width: 3, dash: 'solid' },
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
const TABLE_LEVEL_KEYS = ['entry', 'stop', 'target', 'buy_order', 'reached', 'live'];

export const DEFAULT_CUSTOM_POC_OPTIONS = Object.freeze({
  color: '#7c3aed', progressive: true, fixed: false, visible: true,
  show_volume_profile: false, show_volume_profile_outline: true, volume_profile_fill_opacity: 20,
  volume_profile_side: 'left',
});

function showCustomPocOpacity(controls) {
  const slider = controls.volume_profile_fill_opacity;
  const percentage = slider.value + '%';
  controls.volume_profile_fill_opacity_value.value = percentage;
  slider.setAttribute('aria-valuetext', percentage);
}

export function bindCustomPocOpacity(controls) {
  controls.volume_profile_fill_opacity.addEventListener('input', () => showCustomPocOpacity(controls));
}

export function readCustomPocOptions(controls) {
  return {
    color: controls.color.value,
    progressive: controls.progressive.checked,
    fixed: controls.fixed.checked,
    visible: controls.visible.checked,
    show_volume_profile: controls.show_volume_profile.checked,
    show_volume_profile_outline: controls.show_volume_profile_outline.checked,
    volume_profile_fill_opacity: controls.volume_profile_fill_opacity.valueAsNumber,
    volume_profile_side: controls.volume_profile_side.value,
  };
}

export function writeCustomPocOptions(controls, options) {
  controls.color.value = options.color;
  controls.progressive.checked = options.progressive;
  controls.fixed.checked = options.fixed;
  controls.visible.checked = options.visible;
  controls.show_volume_profile.checked = options.show_volume_profile;
  controls.show_volume_profile_outline.checked = options.show_volume_profile_outline;
  controls.volume_profile_fill_opacity.value = options.volume_profile_fill_opacity;
  showCustomPocOpacity(controls);
  controls.volume_profile_side.value = options.volume_profile_side;
}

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

export function setupLineConfigDialog(chart, onCustomPocDefaults) {
  const byId = id => document.getElementById(id);
  const openBtn = byId('config-toggle');
  const dialog = byId('config-dialog');
  const closeBtn = byId('config-close');
  const resetBtn = byId('config-reset');
  const saveBtn = byId('config-save');
  const body = byId('config-lines-body');
  const bands = byId('show-time-bands');
  const defaultControls = byId('custom-poc-defaults')?.elements;
  const status = byId('config-status');
  if (!openBtn || !dialog || !body || !bands || !defaultControls) return;
  bindCustomPocOpacity(defaultControls);

  let savedStyles = {};
  let draftStyles = {};
  let savedDefaults = DEFAULT_CUSTOM_POC_OPTIONS;
  const bandsKey = 'market-graph.show-time-bands';
  let savedBands = true;
  try { savedBands = localStorage.getItem(bandsKey) !== 'false'; } catch {}
  chart.setTimeBands(savedBands);
  bands.addEventListener('change', () => chart.setTimeBands(bands.checked));

  const currentTheme = () => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';

  function applyStyles(styles) {
    applyTableLevelColors(styles);
    chart.setLineStyles(styles);
  }

  function applyGlobalConfig(data) {
    savedStyles = data.line_styles && typeof data.line_styles === 'object' ? data.line_styles : {};
    draftStyles = structuredClone(savedStyles);
    savedDefaults = { ...DEFAULT_CUSTOM_POC_OPTIONS, ...data.custom_poc_defaults };
    applyStyles(savedStyles);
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
      const response = await fetch('/api/global-config', {
        headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) return;
      applyGlobalConfig(await response.json());
    } catch {
      // Fall back to defaults if unavailable.
    } finally {
      onCustomPocDefaults?.(savedDefaults);
    }
  }

  async function persistStyles(styles) {
    status.textContent = 'Salvataggio…';
    saveBtn.disabled = true;
    try {
      const response = await fetch('/api/global-config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          schema_version: 1,
          line_styles: styles,
          custom_poc_defaults: readCustomPocOptions(defaultControls),
        }),
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      applyGlobalConfig(await response.json());
      onCustomPocDefaults?.(savedDefaults);
      status.textContent = '';
      return true;
    } catch {
      status.textContent = 'Errore durante il salvataggio.';
      return false;
    } finally {
      saveBtn.disabled = false;
    }
  }

  const initialLoad = loadGlobalConfig();
  openBtn.addEventListener('click', async () => {
    await initialLoad;
    if (dialog.open) return;
    draftStyles = structuredClone(savedStyles);
    bands.checked = savedBands;
    status.textContent = '';
    renderRows();
    writeCustomPocOptions(defaultControls, savedDefaults);
    dialog.showModal();
  });

  const cancel = () => {
    draftStyles = structuredClone(savedStyles);
    applyStyles(savedStyles);
    chart.setTimeBands(savedBands);
    dialog.close();
  };

  closeBtn?.addEventListener('click', cancel);
  dialog.addEventListener('cancel', event => {
    event.preventDefault();
    cancel();
  });

  resetBtn?.addEventListener('click', () => {
    draftStyles = {};
    bands.checked = true;
    chart.setTimeBands(true);
    applyStyles(draftStyles);
    renderRows();
    writeCustomPocOptions(defaultControls, DEFAULT_CUSTOM_POC_OPTIONS);
    status.textContent = 'Predefiniti ripristinati (premi Salva per confermare).';
  });

  saveBtn?.addEventListener('click', async () => {
    const showBands = bands.checked;
    const defaultsChanged = Object.entries(readCustomPocOptions(defaultControls))
      .some(([key, value]) => value !== savedDefaults[key]);
    const stylesChanged = JSON.stringify(draftStyles) !== JSON.stringify(savedStyles);
    if ((defaultsChanged || stylesChanged) && !(await persistStyles(draftStyles))) return;
    savedBands = showBands;
    chart.setTimeBands(savedBands);
    try { localStorage.setItem(bandsKey, String(savedBands)); } catch {}
    dialog.close();
  });
}
