import { candleTime, weeklyBusinessDate } from './chart.js';
import { DEFAULT_CUSTOM_POC_OPTIONS, bindCustomPocOpacity, readCustomPocOptions, writeCustomPocOptions } from './lineConfig.js';
import { DRAWING_LABELS, DrawingTools } from './drawingTools.js';

const byId = id => document.getElementById(id);
const DAY = 86_400_000;
const PROFILE_PAGE_DAYS = { H: 14, D: 365, W: 7 * 365 };
const DRAWING_STYLE = {
  color: '#2563eb', width: 1.5, dash: 'solid', visible: true,
  fill: true, fill_opacity: 20, extend_right: false, font_size: 14,
};
const STYLE_STORAGE = 'market-graph.drawing-styles';
const formatters = {
  date: new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeZone: 'UTC' }),
  hour: new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Rome' }),
};

function candleKey(time, timeframe) {
  const iso = new Date(time).toISOString();
  return timeframe === 'H' ? iso.slice(0, 19).replace('T', ' ') : iso.slice(0, 10);
}

function rangeLabel(drawing) {
  const format = drawing.timeframe === 'H' ? formatters.hour : formatters.date;
  const start = format.format(candleTime(drawing.start));
  const end = format.format(candleTime(drawing.end));
  return `${start}${start === end ? '' : ' – ' + end} (${drawing.timeframe})`;
}

function* pointWindows(drawing, displayTimeframe) {
  let firstDay = candleTime(drawing.start.slice(0, 10)) - (drawing.timeframe === 'W' ? 4 * DAY : 0);
  let lastDay = candleTime(drawing.end.slice(0, 10)) + (drawing.timeframe === 'W' ? 2 * DAY : 0);
  if (displayTimeframe === 'W') {
    firstDay = candleTime(weeklyBusinessDate(candleKey(firstDay, 'D')));
    lastDay = candleTime(weeklyBusinessDate(candleKey(lastDay, 'D')));
  }
  const pastLastDay = lastDay + DAY;
  const pageSize = PROFILE_PAGE_DAYS[displayTimeframe] * DAY;
  if (!drawing.progressive || pastLastDay - firstDay <= pageSize) {
    yield {};
    return;
  }
  // Populate the latest part of the interval first. Every page still uses the original start.
  for (let until = pastLastDay; until > firstDay; until -= pageSize) {
    yield {
      points_from: candleKey(Math.max(firstDay, until - pageSize), 'D'),
      points_until: candleKey(until, 'D'),
    };
  }
}

export class CustomPocs {
  constructor(chart, save, reloadConfig, showObject) {
    this.chart = chart;
    this.save = save;
    this.reloadConfig = reloadConfig;
    this.showObject = showObject;
    this.add = byId('add-custom-poc');
    this.manage = byId('manage-custom-pocs');
    this.dialog = byId('custom-poc-dialog');
    this.list = byId('custom-poc-list');
    this.form = byId('custom-poc-form');
    this.drawingForm = byId('drawing-form');
    this.textEntry = byId('chart-text-entry');
    this.buttons = [...document.querySelectorAll('[data-drawing]')];
    bindCustomPocOpacity(this.form.elements);
    this.retry = byId('retry-custom-poc');
    this.results = new Map();
    this.drawings = [];
    this.styles = {};
    try {
      const saved = JSON.parse(localStorage.getItem(STYLE_STORAGE));
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) this.styles = saved;
    } catch {}
    this.tools = new DrawingTools(chart, {
      onSelect: id => this.focusDrawing(id),
      onChange: drawing => this.saveDrawing(drawing),
      enabled: () => this.configReady && this.seriesReady && !this.saving && this.textEntry.hidden,
    });

    this.add.addEventListener('click', () => this.select());
    this.buttons.forEach(button => button.addEventListener('click', () => this.startDrawing(button.dataset.drawing)));
    this.manage.addEventListener('click', () => this.openList());
    this.retry.addEventListener('click', () => {
      if (this.configFailed) {
        this.reloadConfig();
        return;
      }
      if (this.retrySave) {
        const { patch, drawing, remember } = this.retrySave;
        this.persist(patch, drawing, remember);
        return;
      }
      for (const [key, result] of this.results) {
        if (result.failed) this.results.delete(key);
      }
      this.refresh();
    });
    byId('close-custom-poc').addEventListener('click', () => this.dialog.close());
    byId('cancel-custom-poc').addEventListener('click', () => this.openList());
    byId('cancel-drawing').addEventListener('click', () => this.openList());
    this.textEntry.querySelector('[data-cancel]').addEventListener('click', () => this.stopSelection());
    this.textEntry.addEventListener('submit', event => {
      event.preventDefault();
      const text = this.textEntry.elements.text.value.trim();
      if (!text || !this.pendingText) return;
      const drawing = { ...this.pendingText, text };
      this.stopSelection();
      this.saveDrawing(drawing, true);
    });
    this.dialog.addEventListener('cancel', event => {
      if (this.saving) event.preventDefault();
    });
    this.dialog.addEventListener('close', () => {
      this.editing = null;
    });
    this.form.addEventListener('submit', event => {
      event.preventDefault();
      this.saveDrawing({ ...this.editing, ...readCustomPocOptions(this.form.elements) }, true);
    });
    this.drawingForm.addEventListener('submit', event => {
      event.preventDefault();
      const fields = this.drawingForm.elements;
      const text = fields.text.value.trim();
      if (this.editing.type === 'text' && !text) {
        byId('drawing-save-status').textContent = 'Inserisci il testo.';
        return;
      }
      this.saveDrawing({
        ...this.editing, color: fields.color.value, visible: fields.visible.checked,
        width: fields.width.valueAsNumber, dash: fields.dash.value,
        fill: fields.fill.checked, fill_opacity: fields.fill_opacity.valueAsNumber,
        extend_right: fields.extend_right.checked, text, font_size: fields.font_size.valueAsNumber,
      }, true);
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && (this.selecting || this.tools.drag || !this.textEntry.hidden)) {
        event.preventDefault();
        this.stopSelection();
      }
    });
  }

  setContext(item, timeframe) {
    this.stopSelection();
    if (this.item?.ticker !== item?.ticker || this.timeframe !== timeframe) {
      for (const result of this.results.values()) result.controller.abort();
      this.results.clear();
    }
    if (this.item?.ticker !== item?.ticker) {
      if (this.dialog.open) this.dialog.close();
      this.tools.select(null);
      this.retrySave = null;
    }
    this.item = item;
    this.timeframe = timeframe;
    this.seriesReady = false;
    this.refresh();
  }

  setConfig(drawings, failed = false) {
    this.saveFailed = false;
    this.configReady = Array.isArray(drawings);
    this.configFailed = failed;
    this.drawings = (drawings ?? [])
      .filter(drawing => drawing?.type === 'custom_poc'
        || (Object.hasOwn(DRAWING_LABELS, drawing?.type) && Array.isArray(drawing.points)
          && drawing.points.length === (['segment', 'rectangle'].includes(drawing.type) ? 2 : 1)))
      .map(drawing => ({ ...(drawing.type === 'custom_poc' ? DEFAULT_CUSTOM_POC_OPTIONS : DRAWING_STYLE), ...drawing }));
    this.tools.setItems(this.drawings);
    this.refresh();
  }

  setDefaults(defaults) {
    this.defaults = defaults;
    this.refresh();
  }

  setSeriesReady(ready) {
    this.seriesReady = ready;
    this.refresh();
  }

  select() {
    if (this.add.getAttribute('aria-pressed') === 'true') {
      this.stopSelection();
      return;
    }
    const timeframe = this.timeframe;
    this.stopSelection();
    this.tools.select(null);
    this.selecting = 'Seleziona la prima candela.';
    this.add.setAttribute('aria-pressed', 'true');
    this.chart.selectPocRange((start, end) => {
      if (end === undefined) {
        this.selecting = 'Seleziona la seconda candela. Premi Esc per annullare.';
        this.feedback();
        return;
      }
      this.stopSelection();
      this.saveDrawing({
        type: 'custom_poc',
        id: crypto.randomUUID(),
        timeframe, start: candleKey(start, timeframe), end: candleKey(end, timeframe),
        ...this.defaults, ...this.styles.custom_poc,
      }, true);
    });
    this.feedback();
  }

  stopSelection() {
    this.selecting = null;
    this.add.setAttribute('aria-pressed', 'false');
    this.buttons.forEach(button => button.setAttribute('aria-pressed', 'false'));
    this.textEntry.hidden = true;
    this.pendingText = null;
    this.tools.cancel();
    this.chart.selectPocRange(null);
    this.feedback();
  }

  startDrawing(type) {
    const button = this.buttons.find(button => button.dataset.drawing === type);
    const wasActive = button.getAttribute('aria-pressed') === 'true';
    this.stopSelection();
    if (wasActive) return;
    const style = { ...DRAWING_STYLE, ...this.styles[type] };
    button.setAttribute('aria-pressed', 'true');
    this.selecting = type === 'horizontal' ? 'Seleziona un prezzo.'
      : type === 'text' ? 'Seleziona la posizione del testo.' : 'Seleziona due punti. Premi Esc per annullare.';
    this.tools.insert(type, style, points => {
      const drawing = { ...style, type, points, id: crypto.randomUUID() };
      this.stopSelection();
      if (type !== 'text') {
        this.saveDrawing(drawing, true);
        return;
      }
      const { x, y } = this.tools.screen(points[0]);
      this.pendingText = drawing;
      this.textEntry.elements.text.value = '';
      this.textEntry.hidden = false;
      this.textEntry.style.left = Math.max(0, Math.min(x, this.chart.width - this.textEntry.offsetWidth)) + 'px';
      this.textEntry.style.top = Math.max(0, Math.min(y, this.chart.plotHeight - this.textEntry.offsetHeight)) + 'px';
      this.textEntry.elements.text.focus();
    });
    this.feedback();
  }

  focusDrawing(id, reveal = false) {
    this.tools.select(id);
    const drawing = this.drawings.find(item => item.id === id);
    if (!drawing) return;
    const isPoc = drawing.type === 'custom_poc';
    if (reveal || (isPoc && drawing.timeframe !== this.timeframe)) {
      this.showObject(isPoc ? drawing.timeframe : this.timeframe, isPoc ? candleTime(drawing.start) : drawing.points[0].time);
    }
  }

  openList() {
    if (this.saving) return;
    this.editing = null;
    this.stopSelection();
    byId('custom-poc-title').textContent = 'Oggetti salvati · ' + this.item.ticker;
    this.form.hidden = true;
    this.drawingForm.hidden = true;
    this.list.hidden = false;
    this.renderList();
    if (!this.dialog.open) this.dialog.showModal();
  }

  renderList() {
    this.list.replaceChildren();
    if (!this.drawings.length) {
      this.list.textContent = 'Nessun oggetto salvato.';
      return;
    }
    for (const drawing of this.drawings) {
      const row = document.createElement('div');
      row.className = 'custom-poc-row';
      const swatch = document.createElement('span');
      swatch.className = 'custom-poc-swatch';
      swatch.style.backgroundColor = drawing.color;
      const label = document.createElement('span');
      const modes = [
        drawing.progressive && 'Progressivo',
        drawing.fixed && 'Fisso',
        drawing.show_volume_profile && (drawing.volume_profile_side === 'right'
          ? 'Profilo volumi dalla fine verso sinistra' : 'Profilo volumi dall’inizio verso destra'),
      ].filter(Boolean);
      const isPoc = drawing.type === 'custom_poc';
      label.textContent = [
        isPoc ? 'POC Custom' : DRAWING_LABELS[drawing.type],
        isPoc ? rangeLabel(drawing) : drawing.type === 'text' ? drawing.text : '',
        isPoc && modes.join(' + '), !drawing.visible && 'Nascosto',
      ].filter(Boolean).join(' · ');
      const select = document.createElement('button');
      select.type = 'button';
      select.textContent = 'Seleziona';
      select.disabled = !drawing.visible;
      select.addEventListener('click', () => {
        this.dialog.close();
        this.focusDrawing(drawing.id, true);
      });
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.textContent = 'Modifica';
      edit.addEventListener('click', () => this.openEditor(drawing));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Elimina';
      remove.addEventListener('click', () => {
        if (window.confirm('Eliminare questo oggetto dal grafico?')) {
          this.persist({ remove_drawing: drawing.id });
        }
      });
      row.append(swatch, label, select, edit, remove);
      this.list.append(row);
    }
    const status = document.createElement('p');
    status.id = 'custom-poc-delete-status';
    status.setAttribute('role', 'status');
    status.hidden = true;
    this.list.append(status);
  }

  openEditor(drawing) {
    if (this.saving) return;
    this.editing = drawing;
    const isPoc = drawing.type === 'custom_poc';
    byId('custom-poc-title').textContent = 'Configura ' + (isPoc ? 'POC Custom' : DRAWING_LABELS[drawing.type]);
    if (isPoc) {
      byId('custom-poc-range').textContent = rangeLabel(drawing);
      byId('custom-poc-save-status').textContent = '';
      writeCustomPocOptions(this.form.elements, drawing);
    } else {
      const fields = this.drawingForm.elements;
      for (const key of ['color', 'width', 'dash', 'fill_opacity', 'font_size']) fields[key].value = drawing[key];
      fields.text.value = drawing.text ?? '';
      for (const key of ['visible', 'fill', 'extend_right']) fields[key].checked = drawing[key];
      this.drawingForm.querySelector('[data-stroke]').hidden = drawing.type === 'text';
      this.drawingForm.querySelector('[data-rectangle]').hidden = drawing.type !== 'rectangle';
      this.drawingForm.querySelector('[data-text]').hidden = drawing.type !== 'text';
      byId('drawing-save-status').textContent = '';
    }
    this.list.hidden = true;
    this.form.hidden = !isPoc;
    this.drawingForm.hidden = isPoc;
    if (!this.dialog.open) this.dialog.showModal();
    (isPoc ? this.form : this.drawingForm).elements.color.focus();
  }

  saveDrawing(drawing, remember = false) {
    const key = drawing.type === 'custom_poc' ? 'custom_poc' : 'drawing';
    return this.persist({ [key]: drawing }, drawing, remember);
  }

  async persist(patch, drawing, remember = false) {
    if (this.saving) return;
    const ticker = this.item?.ticker;
    const status = this.dialog.open ? byId(this.editing
      ? this.editing.type === 'custom_poc' ? 'custom-poc-save-status' : 'drawing-save-status'
      : 'custom-poc-delete-status') : null;
    const controls = [...this.dialog.querySelectorAll('button, input, select')].filter(control => !control.disabled);
    this.saving = true;
    this.retrySave = null;
    if (status) {
      status.hidden = false;
      status.textContent = 'Salvataggio…';
    }
    controls.forEach(control => { control.disabled = true; });
    this.refresh();
    try {
      await this.save(patch);
      this.saving = false;
      if (remember) {
        const defaults = drawing.type === 'custom_poc' ? DEFAULT_CUSTOM_POC_OPTIONS : DRAWING_STYLE;
        this.styles[drawing.type] = Object.fromEntries(Object.keys(defaults).map(key => [key, drawing[key]]));
        try { localStorage.setItem(STYLE_STORAGE, JSON.stringify(this.styles)); } catch {}
      }
      if (this.item?.ticker === ticker) {
        if (this.dialog.open) this.openList();
        else if (drawing) this.tools.select(drawing.id);
      }
    } catch (error) {
      if (this.item?.ticker === ticker) {
        const message = error.message || 'Salvataggio non riuscito. Riprova.';
        if (status) status.textContent = message;
        else this.retrySave = { patch, drawing, remember, message };
      }
    } finally {
      this.saving = false;
      controls.forEach(control => { control.disabled = false; });
      this.refresh();
    }
  }

  refresh() {
    const disabled = !this.configReady || !this.seriesReady || this.saving;
    this.add.disabled = disabled || !this.defaults;
    this.buttons.forEach(button => { button.disabled = disabled; });
    this.manage.disabled = !this.configReady || this.saving;
    const active = this.seriesReady
      ? this.drawings.filter(d => d.type === 'custom_poc' && d.visible && (d.progressive || d.fixed || d.show_volume_profile)) : [];
    const displayed = [];
    const keys = new Set();
    for (const drawing of active) {
      const key = JSON.stringify([
        drawing.timeframe, drawing.start, drawing.end, drawing.progressive, drawing.show_volume_profile,
      ]);
      keys.add(key);
      const result = this.results.get(key) ?? this.fetchProfile(key, drawing);
      if (result.data) displayed.push({ ...drawing, ...result.data });
    }
    // Keep requests only for ranges still in use, including after a visibility change.
    for (const [key, result] of this.results) {
      if (!keys.has(key)) {
        result.controller.abort();
        this.results.delete(key);
      }
    }
    this.chart.setCustomPocs(displayed);
    this.feedback();
  }

  fetchProfile(key, drawing) {
    const controller = new AbortController();
    const result = { controller, pending: true };
    this.results.set(key, result);
    this.loadProfile(drawing, result).catch(() => {
      result.failed = true;
    }).finally(() => {
      result.pending = false;
      if (!controller.signal.aborted) this.refresh();
    });
    return result;
  }

  async loadProfile(drawing, result) {
    const { start, end, timeframe, progressive } = drawing;
    const display = this.timeframe;
    const tickSize = Number(this.item.tick_size);
    const path = '/api/custom-poc?' + new URLSearchParams({ ticker: this.item.ticker });
    for (const window of pointWindows(drawing, display)) {
      const { signal } = result.controller;
      const response = await fetch(path, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          start, end, timeframe, progressive, display_timeframe: display, ...window,
          ...(drawing.show_volume_profile && !result.data ? { include_volume_profile: true } : {}),
          ...(tickSize > 0 && Number.isFinite(tickSize) ? { tick_size: tickSize } : {}),
        }),
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      if (signal.aborted) return;
      const points = data.points.map(([time, price]) => ({ time: candleTime(time), price }));
      result.data = {
        start: candleTime(data.start), end: candleTime(data.end),
        points: points.concat(result.data?.points ?? []),
        fixedPrice: data.fixed_price,
        volumeRows: data.volume_profile ?? result.data?.volumeRows ?? [],
      };
      this.refresh();
    }
  }

  feedback() {
    const results = [...this.results.values()];
    const retry = this.configFailed || this.retrySave || results.some(result => result.failed);
    const message = this.selecting || (this.configFailed ? 'Archivio oggetti temporaneamente non disponibile.'
      : this.saving && !this.dialog.open ? 'Salvataggio…'
      : this.retrySave ? this.retrySave.message
      : this.saveFailed ? 'Impossibile salvare le opzioni POC. Premi di nuovo il pulsante per riprovare.'
      : retry ? 'Impossibile calcolare alcuni POC Custom.'
      : results.some(result => result.pending) ? 'Calcolo POC Custom…'
      : results.some(result => result.data.fixedPrice == null) ? 'Dati di volume assenti per alcuni POC Custom.' : '');
    byId('custom-poc-feedback').hidden = !message;
    byId('custom-poc-status').textContent = message;
    this.retry.hidden = !retry || Boolean(this.selecting);
  }

  reportSaveFailure() {
    this.saveFailed = true;
    this.feedback();
  }
}
