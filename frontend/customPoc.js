import { candleTime, weeklyBusinessDate } from './chart.js';
import { DEFAULT_CUSTOM_POC_OPTIONS, bindCustomPocOpacity, readCustomPocOptions, writeCustomPocOptions } from './lineConfig.js';

const byId = id => document.getElementById(id);
const DAY = 86_400_000;
const PROFILE_PAGE_DAYS = { H: 14, D: 365, W: 7 * 365 };
const formatters = {
  date: new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeZone: 'UTC' }),
  hour: new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Rome' }),
};

function candleKey(time, timeframe) {
  const iso = new Date(time).toISOString();
  return timeframe === 'H' ? iso.slice(0, 19).replace('T', ' ') : iso.slice(0, 10);
}

function inputKey(value, timeframe) {
  if (timeframe === 'W') return weeklyBusinessDate(value);
  if (timeframe === 'H') return value.replace('T', ' ') + (value.length === 16 ? ':00' : '');
  return value;
}

function rangeLabel(drawing) {
  const format = drawing.timeframe === 'H' ? formatters.hour : formatters.date;
  const start = format.format(candleTime(drawing.start));
  const end = format.format(candleTime(drawing.end));
  const interval = start === end ? start : start + ' – ' + end;
  return `${interval} (${drawing.timeframe})${drawing.extend_to_latest ? ' · Fine automatica' : ''}`;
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
  constructor(chart, save, reloadConfig, readLatest) {
    this.chart = chart;
    this.save = save;
    this.reloadConfig = reloadConfig;
    this.readLatest = readLatest;
    this.add = byId('add-custom-poc');
    this.manage = byId('manage-custom-pocs');
    this.dialog = byId('custom-poc-dialog');
    this.list = byId('custom-poc-list');
    this.form = byId('custom-poc-form');
    bindCustomPocOpacity(this.form.elements);
    this.retry = byId('retry-custom-poc');
    this.results = new Map();
    this.latestKeys = new Map();
    this.drawings = [];

    this.add.addEventListener('click', () => this.select());
    this.manage.addEventListener('click', () => this.openList());
    this.retry.addEventListener('click', () => {
      if (this.configFailed) {
        this.reloadConfig();
        return;
      }
      for (const [key, result] of this.results) {
        if (result.failed) this.results.delete(key);
      }
      this.refresh();
      this.refreshLatest();
    });
    byId('close-custom-poc').addEventListener('click', () => this.dialog.close());
    byId('cancel-custom-poc').addEventListener('click', () => this.openList());
    this.dialog.addEventListener('cancel', event => {
      if (this.saving) event.preventDefault();
    });
    this.dialog.addEventListener('close', () => {
      this.editing = null;
    });
    this.form.addEventListener('submit', event => {
      event.preventDefault();
      this.saveEditor();
    });
    this.form.elements.extend_to_latest.addEventListener('change', () => {
      this.syncEditorEnd();
      this.refreshLatest();
    });
    setInterval(() => {
      if (!document.hidden) this.refreshLatest();
    }, 60_000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) this.refreshLatest();
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && this.selecting) {
        event.preventDefault();
        this.stopSelection();
      } else if (event.key === 'Escape' && this.chart.cancelPocResize()) {
        event.preventDefault();
      }
    });
  }

  setContext(item, timeframe) {
    this.stopSelection();
    this.latestRequest?.abort();
    this.latestRequest = null;
    this.latestFailed = false;
    if (this.item?.ticker !== item?.ticker || this.timeframe !== timeframe) {
      for (const result of this.results.values()) result.controller.abort();
      this.results.clear();
    }
    if (this.item?.ticker !== item?.ticker) {
      this.latestKeys.clear();
      if (this.dialog.open) this.dialog.close();
    }
    this.item = item;
    this.timeframe = timeframe;
    this.seriesReady = false;
    this.refresh();
  }

  setConfig(drawings, failed = false) {
    this.saveFailed = false;
    this.resizeError = '';
    this.configReady = Array.isArray(drawings);
    this.configFailed = failed;
    this.drawings = (drawings ?? []).filter(drawing => drawing?.type === 'custom_poc')
      .map(drawing => ({ ...DEFAULT_CUSTOM_POC_OPTIONS, ...drawing }));
    this.refresh();
    this.refreshLatest();
  }

  setDefaults(defaults) {
    this.defaults = defaults;
    this.refresh();
  }

  setSeriesReady(ready) {
    this.seriesReady = ready;
    const bar = this.chart.bars.at(-1);
    if (ready && bar) this.latestKeys.set(this.timeframe, candleKey(bar.time, this.timeframe));
    this.refresh();
    this.refreshLatest();
  }

  async refreshLatest() {
    if (!this.item || this.latestRequest || (!this.seriesReady && !this.editing)) return;
    const intervals = new Set(this.drawings.filter(d => d.extend_to_latest).map(d => d.timeframe));
    if (this.editing && this.form.elements.extend_to_latest.checked) intervals.add(this.editing.timeframe);
    if (!intervals.size) {
      this.latestFailed = false;
      this.feedback();
      return;
    }
    if (this.seriesReady) intervals.add(this.timeframe);
    const controller = this.latestRequest = new AbortController();
    const { signal } = controller;
    const results = await Promise.allSettled([...intervals].map(async interval => {
      const time = await this.readLatest(this.item, interval, signal);
      if (!signal.aborted && time !== undefined) this.latestKeys.set(interval, candleKey(time, interval));
    }));
    if (signal.aborted) return;
    this.latestRequest = null;
    this.latestFailed = results.some(result => result.status === 'rejected');
    this.syncEditorEnd();
    if (this.dialog.open && !this.editing && !this.saving) this.renderList();
    this.refresh();
  }

  effectiveDrawing(drawing) {
    if (!drawing.extend_to_latest) return drawing;
    return { ...drawing, end: this.latestKeys.get(drawing.timeframe) ?? drawing.end };
  }

  select() {
    if (this.saving) return;
    if (this.selecting) {
      this.stopSelection();
      return;
    }
    const timeframe = this.timeframe;
    this.manageBeforeEdit = false;
    this.selecting = 'Seleziona la prima candela.';
    this.add.setAttribute('aria-pressed', 'true');
    this.chart.selectPocRange((start, end) => {
      if (end === undefined) {
        this.selecting = 'Seleziona la seconda candela. Premi Esc per annullare.';
        this.feedback();
        return;
      }
      this.stopSelection();
      this.openEditor({
        type: 'custom_poc',
        id: crypto.randomUUID(),
        timeframe, start: candleKey(start, timeframe), end: candleKey(end, timeframe),
        ...this.defaults,
      });
    });
    this.feedback();
  }

  stopSelection() {
    this.selecting = null;
    this.add.setAttribute('aria-pressed', 'false');
    this.chart.selectPocRange(null);
    this.feedback();
  }

  openList() {
    if (this.saving) return;
    if (!this.manageBeforeEdit && this.editing) {
      this.dialog.close();
      return;
    }
    this.manageBeforeEdit = true;
    this.editing = null;
    this.stopSelection();
    byId('custom-poc-title').textContent = 'POC salvati · ' + this.item.ticker;
    this.form.hidden = true;
    this.list.hidden = false;
    this.renderList();
    if (!this.dialog.open) this.dialog.showModal();
  }

  renderList() {
    this.list.replaceChildren();
    if (!this.drawings.length) {
      this.list.textContent = 'Nessun POC Custom salvato.';
      return;
    }
    const instructions = document.createElement('p');
    instructions.textContent = 'Puoi aprire le proprietà anche dall’ingranaggio sul grafico. Nel timeframe originale, trascina le maniglie in basso per spostare le date.';
    this.list.append(instructions);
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
      label.textContent = [
        rangeLabel(this.effectiveDrawing(drawing)), modes.join(' + ') || 'Nessuna visualizzazione attiva', !drawing.visible && 'Nascosto',
      ].filter(Boolean).join(' · ');
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.textContent = 'Modifica';
      edit.addEventListener('click', () => this.openEditor(drawing));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = 'Elimina';
      remove.addEventListener('click', () => {
        if (window.confirm('Eliminare il POC del ' + rangeLabel(drawing) + '?')) {
          this.persist({ remove_custom_poc: drawing.id });
        }
      });
      row.append(swatch, label, edit, remove);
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
    byId('custom-poc-title').textContent = 'Configura POC Custom';
    const hourly = drawing.timeframe === 'H';
    byId('custom-poc-range').textContent = hourly ? 'Orario · date e ore in UTC'
      : drawing.timeframe === 'W' ? 'Settimanale · le date indicano il venerdì della settimana' : 'Giornaliero';
    byId('custom-poc-save-status').textContent = '';
    const fields = this.form.elements;
    for (const edge of ['start', 'end']) {
      const field = fields[edge];
      field.type = hourly ? 'datetime-local' : 'date';
      field.step = hourly ? '1' : 'any';
      field.value = drawing[edge].replace(' ', 'T');
    }
    fields.extend_to_latest.checked = Boolean(drawing.extend_to_latest);
    this.syncEditorEnd();
    writeCustomPocOptions(fields, drawing);
    this.list.hidden = true;
    this.form.hidden = false;
    if (!this.dialog.open) this.dialog.showModal();
    this.form.elements.color.focus();
  }

  openFromChart(id) {
    const drawing = this.drawings.find(item => item.id === id);
    if (!drawing || this.saving) return;
    this.manageBeforeEdit = false;
    this.openEditor(drawing);
  }

  syncEditorEnd() {
    if (!this.editing || this.saving) return;
    const { end, extend_to_latest: automatic } = this.form.elements;
    end.disabled = automatic.checked;
    const latest = this.latestKeys.get(this.editing.timeframe);
    if (automatic.checked && latest) end.value = latest.replace(' ', 'T');
  }

  saveEditor() {
    const fields = this.form.elements;
    const { timeframe } = this.editing;
    const start = inputKey(fields.start.value, timeframe);
    const end = inputKey(fields.end.value, timeframe);
    if (!start || !end || start > end) {
      byId('custom-poc-save-status').textContent = 'La data di inizio deve precedere o coincidere con la fine.';
      return;
    }
    this.persist({ custom_poc: {
      ...this.editing, ...readCustomPocOptions(fields),
      start, end, extend_to_latest: fields.extend_to_latest.checked,
    } });
  }

  async persist(patch) {
    if (this.saving) return;
    const status = byId(this.editing ? 'custom-poc-save-status' : 'custom-poc-delete-status');
    const controls = this.dialog.querySelectorAll('button, input, select');
    this.saving = true;
    status.hidden = false;
    status.textContent = 'Salvataggio…';
    controls.forEach(control => { control.disabled = true; });
    try {
      await this.save(patch);
      this.saving = false;
      if (this.dialog.open) this.openList();
    } catch (error) {
      status.textContent = error.message || 'Salvataggio non riuscito. Riprova.';
    } finally {
      this.saving = false;
      controls.forEach(control => { control.disabled = false; });
      this.syncEditorEnd();
    }
  }

  async resize(id, edge, time) {
    const saved = this.drawings.find(item => item.id === id);
    if (this.saving || !saved || saved.timeframe !== this.timeframe) return;
    const drawing = this.effectiveDrawing(saved);
    const ticker = this.item.ticker;
    this.saving = true;
    this.resizing = true;
    this.resizeError = '';
    this.refresh();
    try {
      await this.save({ custom_poc: { ...drawing, [edge]: candleKey(time, drawing.timeframe) } });
    } catch (error) {
      if (this.item?.ticker === ticker) this.resizeError = error.message || 'Salvataggio non riuscito. Riprova.';
    } finally {
      this.resizing = this.saving = false;
      this.refresh();
    }
  }

  refresh() {
    this.add.disabled = !this.configReady || !this.seriesReady || !this.defaults;
    this.manage.disabled = !this.configReady;
    const active = this.seriesReady
      ? this.drawings.filter(d => d.visible && (d.progressive || d.fixed || d.show_volume_profile))
        .map(d => this.effectiveDrawing(d)).filter(d => d.start <= d.end) : [];
    const displayed = [];
    const settings = [];
    const keys = new Set();
    for (const drawing of active) {
      const key = JSON.stringify([
        drawing.timeframe, drawing.start, drawing.end, drawing.progressive, drawing.show_volume_profile,
      ]);
      keys.add(key);
      const result = this.results.get(key) ?? this.fetchProfile(key, drawing);
      if (result.data) displayed.push({ ...drawing, ...result.data });
      const bounds = drawing.timeframe === this.timeframe
        ? { start: candleTime(drawing.start), end: candleTime(drawing.end) }
        : result.data;
      if (bounds) settings.push({
        id: drawing.id, color: drawing.color, start: bounds.start, end: bounds.end,
        label: 'Configura POC custom · ' + rangeLabel(drawing),
      });
    }
    // Keep requests only for ranges still in use, including after a visibility change.
    for (const [key, result] of this.results) {
      if (!keys.has(key)) {
        result.controller.abort();
        this.results.delete(key);
      }
    }
    this.chart.setCustomPocs(displayed);
    this.chart.setPocSettings(settings, id => this.openFromChart(id));
    const editable = this.resizing ? [] : active.filter(drawing => drawing.timeframe === this.timeframe);
    this.chart.setPocResizeRanges(editable.map(({ id, color, start, end, extend_to_latest }) => ({
      id, color, start: candleTime(start), end: candleTime(end), extend_to_latest,
    })), (id, edge, time) => this.resize(id, edge, time));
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
    const retry = this.configFailed || this.latestFailed || results.some(result => result.failed);
    const message = this.selecting || (this.configFailed ? 'Archivio POC temporaneamente non disponibile.'
      : this.resizing ? 'Salvataggio intervallo POC Custom…'
      : this.resizeError ? this.resizeError
      : this.saveFailed ? 'Impossibile salvare le opzioni POC. Premi di nuovo il pulsante per riprovare.'
      : this.latestFailed ? 'Impossibile aggiornare la fine automatica di alcuni POC Custom.'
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
