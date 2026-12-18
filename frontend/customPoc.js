import { listingKey } from './listing.js';
import { candleTime, monthlyBusinessDate, weeklyBusinessDate } from './chart.js';
import { DEFAULT_CUSTOM_POC_OPTIONS, bindCustomPocOpacity, readCustomPocOptions, writeCustomPocOptions } from './lineConfig.js';
import { DRAWING_LABELS, DrawingTools, drawingPointCount, formatDrawingPrice, formatMeasureLabel } from './drawingTools.js';

const byId = id => document.getElementById(id);
const DAY = 86_400_000;
const PROFILE_PAGE_DAYS = { H: 14, D: 365, W: 7 * 365, M: 30 * 365 };
const DRAWING_STYLE = {
  color: '#2563eb', width: 1.5, dash: 'solid', visible: true,
  fill: true, fill_opacity: 20, extend_right: false, show_price_delta: false, font_size: 14,
  show_base: true, show_up: true, show_down: true,
  base_color: '#ef4444', up_color: '#2563eb', down_color: '#2563eb',
  up_dev: 2, down_dev: 2, show_pearson_r: true,
};
const REGRESSION_DEFAULT_STYLE = { ...DRAWING_STYLE, dash: 'dashed', fill_opacity: 15 };
const STYLE_STORAGE = 'market-graph.drawing-styles';
const POC_STYLE = { ...DEFAULT_CUSTOM_POC_OPTIONS, extend_to_latest: false };
const formatters = {
  date: new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeZone: 'UTC' }),
  hour: new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Rome' }),
};

function candleKey(time, timeframe) {
  const iso = new Date(time).toISOString();
  return (timeframe === 'H' || timeframe === '4H') ? iso.slice(0, 19).replace('T', ' ') : iso.slice(0, 10);
}

function inputKey(value, timeframe) {
  if (timeframe === 'W') return weeklyBusinessDate(value);
  if (timeframe === 'M') return monthlyBusinessDate(value);
  if (timeframe === 'H' || timeframe === '4H') return value.replace('T', ' ') + (value.length === 16 ? ':00' : '');
  return value;
}

function rangeLabel(drawing) {
  const format = (drawing.timeframe === 'H' || drawing.timeframe === '4H') ? formatters.hour : formatters.date;
  const start = format.format(candleTime(drawing.start));
  const end = format.format(candleTime(drawing.end));
  const interval = start === end ? start : start + ' – ' + end;
  return `${interval} (${drawing.timeframe})${drawing.extend_to_latest ? ' · Fine automatica' : ''}`;
}

function* pointWindows(drawing, displayTimeframe) {
  let firstDay = drawing.timeframe === 'M'
    ? candleTime(drawing.start.slice(0, 8) + '01')
    : candleTime(drawing.start.slice(0, 10)) - (drawing.timeframe === 'W' ? 4 * DAY : 0);
  let lastDay = candleTime(drawing.end.slice(0, 10)) + (drawing.timeframe === 'W' ? 2 * DAY : 0);
  if (displayTimeframe === 'W') {
    firstDay = candleTime(weeklyBusinessDate(candleKey(firstDay, 'D')));
    lastDay = candleTime(weeklyBusinessDate(candleKey(lastDay, 'D')));
  } else if (displayTimeframe === 'M') {
    firstDay = candleTime(monthlyBusinessDate(candleKey(firstDay, 'D')));
    lastDay = candleTime(monthlyBusinessDate(candleKey(lastDay, 'D')));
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
  constructor(chart, save, reloadConfig, readLatest, showObject) {
    this.chart = chart;
    this.save = save;
    this.reloadConfig = reloadConfig;
    this.showObject = showObject;
    this.readLatest = readLatest;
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
    this.latestKeys = new Map();
    this.drawings = [];
    this.styles = {};
    try {
      const saved = JSON.parse(localStorage.getItem(STYLE_STORAGE));
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) this.styles = saved;
    } catch {}
    this.tools = new DrawingTools(chart, {
      onSelect: id => this.focusDrawing(id),
      onSelectionChange: () => this.updatePocHandles(),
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
      this.refreshLatest();
    });
    byId('close-custom-poc').addEventListener('click', () => this.dialog.close());
    byId('cancel-custom-poc').addEventListener('click', () => this.dialog.close());
    byId('cancel-drawing').addEventListener('click', () => this.dialog.close());
    for (const button of this.dialog.querySelectorAll('[data-delete-object]')) {
      button.addEventListener('click', () => this.deleteDrawing(this.editing));
    }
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
      this.saveEditor();
    });
    this.drawingForm.addEventListener('submit', event => {
      event.preventDefault();
      const fields = this.drawingForm.elements;
      const text = fields.text.value.trim();
      if (this.editing.type === 'text' && !text) {
        byId('drawing-save-status').textContent = 'Inserisci il testo.';
        return;
      }
      const points = this.readCoordinates();
      if (!points) return;
      this.saveDrawing({
        ...this.editing, points, color: fields.color.value, visible: fields.visible.checked,
        width: fields.width.valueAsNumber, dash: fields.dash.value,
        fill: fields.fill.checked, fill_opacity: fields.fill_opacity.valueAsNumber,
        extend_right: fields.extend_right.checked, show_price_delta: fields.show_price_delta.checked,
        show_base: fields.show_base.checked, show_up: fields.show_up.checked, show_down: fields.show_down.checked,
        base_color: fields.base_color.value, up_color: fields.up_color.value, down_color: fields.down_color.value,
        up_dev: fields.up_dev.valueAsNumber, down_dev: fields.down_dev.valueAsNumber,
        show_pearson_r: fields.show_pearson_r.checked,
        text, font_size: fields.font_size.valueAsNumber,
      }, true);
    });
    this.drawingForm.elements.extend_right.addEventListener('change', () => {
      const fields = this.drawingForm.elements;
      if (fields.extend_right.checked) this.manualDrawingEnd = fields.time_1.value;
      else fields.time_1.value = this.manualDrawingEnd;
      this.syncDrawingEnd();
      this.refreshLatest();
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
      if (event.key === 'Delete') {
        this.deleteSelectedDrawing(event);
      } else if (event.key === 'Escape' && (this.selecting || this.tools.drag || !this.textEntry.hidden)) {
        event.preventDefault();
        this.stopSelection();
      } else if (event.key === 'Escape' && this.chart.cancelPocResize()) {
        event.preventDefault();
      } else if (event.key === 'Escape' && !this.dialog.open
          && this.drawings.some(item => item.id === this.tools.selected && item.type === 'custom_poc')) {
        event.preventDefault();
        this.tools.select(null);
      }
    });
  }

  setContext(item, timeframe, refreshHistory = false) {
    this.stopSelection();
    this.latestRequest?.abort();
    this.latestRequest = null;
    this.latestFailed = false;
    if (refreshHistory || listingKey(this.item) !== listingKey(item) || this.timeframe !== timeframe) {
      for (const result of this.results.values()) result.controller.abort();
      this.results.clear();
    }
    if (listingKey(this.item) !== listingKey(item)) {
      if (this.dialog.open) this.dialog.close();
      this.tools.select(null);
      this.retrySave = null;
      this.latestKeys.clear();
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
          && drawing.points.length === drawingPointCount(drawing.type)))
      .map(drawing => ({
        ...(drawing.type === 'custom_poc' ? POC_STYLE : drawing.type === 'regression' ? REGRESSION_DEFAULT_STYLE : DRAWING_STYLE),
        ...drawing,
      }));
    this.tools.setItems(this.drawings);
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
    if (this.editing?.type === 'custom_poc' && this.form.elements.extend_to_latest.checked) intervals.add(this.editing.timeframe);
    if (this.seriesReady && this.drawings.some(d => d.type === 'rectangle' && d.visible && d.extend_right)) {
      intervals.add(this.timeframe);
    }
    if (this.seriesReady && this.editing?.type === 'rectangle' && this.drawingForm.elements.extend_right.checked) {
      intervals.add(this.timeframe);
    }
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
    this.syncDrawingEnd();
    if (this.dialog.open && !this.editing && !this.saving) this.renderList();
    this.refresh();
  }

  effectiveDrawing(drawing) {
    if (!drawing.extend_to_latest) return drawing;
    return { ...drawing, end: this.latestKeys.get(drawing.timeframe) ?? drawing.end };
  }

  select() {
    if (this.saving) return;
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
        ...POC_STYLE, ...this.defaults, ...this.styles.custom_poc,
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
    this.updatePocHandles();
    this.feedback();
  }

  startDrawing(type) {
    const button = this.buttons.find(button => button.dataset.drawing === type);
    const wasActive = button.getAttribute('aria-pressed') === 'true';
    this.stopSelection();
    if (wasActive) return;
    const baseStyle = type === 'regression' ? REGRESSION_DEFAULT_STYLE : DRAWING_STYLE;
    const style = { ...baseStyle, ...this.styles[type] };
    button.setAttribute('aria-pressed', 'true');
    this.selecting = type === 'horizontal' ? 'Seleziona un prezzo.'
      : type === 'text' ? 'Seleziona la posizione del testo.'
      : type === 'arc' ? 'Seleziona il primo estremo dell’arco. Premi Esc per annullare.'
      : type === 'regression' ? 'Seleziona la prima candela della regressione. Premi Esc per annullare.'
      : 'Seleziona due punti. Premi Esc per annullare.';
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
    }, step => {
      if (type === 'arc') {
        this.selecting = step === 1
          ? 'Seleziona il secondo estremo orizzontale. Premi Esc per annullare.'
          : 'Seleziona l’altezza dell’arco. Premi Esc per annullare.';
        this.feedback();
      } else if (type === 'regression') {
        this.selecting = 'Seleziona la candela finale della regressione. Premi Esc per annullare.';
        this.feedback();
      }
    });
    this.chart.pocSettingsLayer.hidden = true;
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
    const instructions = document.createElement('p');
    instructions.textContent = 'Seleziona un oggetto per mostrare i punti da trascinare sul grafico. Puoi trascinare direttamente il testo. '
      + 'Per modificare le date di un POC Custom, selezionalo nel suo timeframe originale e trascina le maniglie in basso.';
    this.list.append(instructions);
    for (const drawing of this.drawings) {
      const row = document.createElement('div');
      row.className = 'custom-poc-row';
      const swatch = document.createElement('span');
      swatch.className = 'custom-poc-swatch';
      swatch.style.backgroundColor = drawing.type === 'regression' ? (drawing.up_color ?? drawing.color) : drawing.color;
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
        isPoc ? rangeLabel(this.effectiveDrawing(drawing))
          : drawing.type === 'text' ? drawing.text
            : drawing.type === 'measure' ? formatMeasureLabel(drawing, this.chart.digits) : '',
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
      remove.addEventListener('click', () => this.deleteDrawing(drawing));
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
    this.tools.select(drawing.id);
    const isPoc = drawing.type === 'custom_poc';
    byId('custom-poc-title').textContent = 'Configura ' + (isPoc ? 'POC Custom' : DRAWING_LABELS[drawing.type]);
    if (isPoc) {
      const hourly = drawing.timeframe === 'H' || drawing.timeframe === '4H';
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
    } else {
      const fields = this.drawingForm.elements;
      for (const key of ['color', 'width', 'dash', 'fill_opacity', 'font_size', 'base_color', 'up_color', 'down_color', 'up_dev', 'down_dev']) {
        fields[key].value = drawing[key];
      }
      fields.text.value = drawing.text ?? '';
      for (const key of ['visible', 'fill', 'extend_right', 'show_price_delta', 'show_base', 'show_up', 'show_down', 'show_pearson_r']) {
        fields[key].checked = Boolean(drawing[key]);
      }
      this.writeCoordinates(drawing);
      this.drawingForm.querySelector('[data-color]').hidden = drawing.type === 'regression';
      this.drawingForm.querySelector('[data-stroke]').hidden = drawing.type === 'text';
      this.drawingForm.querySelector('[data-measure]').hidden = drawing.type !== 'measure';
      this.drawingForm.querySelector('[data-fill]').hidden = !['rectangle', 'arc', 'regression'].includes(drawing.type);
      this.drawingForm.querySelector('[data-extend]').hidden = !['rectangle', 'regression'].includes(drawing.type);
      this.drawingForm.querySelector('[data-extend-label]').textContent = drawing.type === 'regression'
        ? 'Estendi linee a destra' : 'Estendi all’ultima candela';
      this.drawingForm.querySelector('[data-regression]').hidden = drawing.type !== 'regression';
      this.drawingForm.querySelector('[data-text]').hidden = drawing.type !== 'text';
      byId('drawing-save-status').textContent = '';
    }
    this.list.hidden = true;
    this.form.hidden = !isPoc;
    this.drawingForm.hidden = isPoc;
    if (!this.dialog.open) this.dialog.showModal();
    (isPoc ? this.form : this.drawingForm).elements.color.focus();
  }

  openFromChart(id) {
    const drawing = this.drawings.find(item => item.id === id);
    if (!drawing || this.saving) return;
    this.openEditor(drawing);
  }

  writeCoordinates(drawing) {
    const fields = this.drawingForm.elements;
    const horizontal = drawing.type === 'horizontal';
    const isRegression = drawing.type === 'regression';
    const isArc = drawing.type === 'arc';
    const timeLabel = this.drawingForm.querySelector('[data-time]');
    timeLabel.hidden = horizontal;
    fields.time_0.disabled = horizontal;
    timeLabel.querySelector('span').textContent = drawing.points.length >= 2 ? 'Data primo punto (UTC)' : 'Data ancoraggio (UTC)';
    const price0Wrap = this.drawingForm.querySelector('[data-price-0]');
    price0Wrap.hidden = isRegression;
    fields.price_0.disabled = isRegression;
    this.drawingForm.querySelector('[data-price-label]').textContent = isArc
      ? 'Prezzo base (orizzontale)' : drawing.points.length >= 2 ? 'Prezzo primo punto' : 'Prezzo';
    const second = this.drawingForm.querySelector('[data-point="1"]');
    second.disabled = second.hidden = drawing.points.length < 2;
    fields.time_1.disabled = false;
    const price1Wrap = this.drawingForm.querySelector('[data-price-1]');
    price1Wrap.hidden = isRegression || isArc;
    fields.price_1.disabled = isRegression || isArc;
    this.drawingForm.querySelector('[data-end-label]').textContent = 'Data (UTC)';
    const third = this.drawingForm.querySelector('[data-point="2"]');
    third.disabled = third.hidden = !isArc;
    drawing.points.forEach((point, index) => {
      if (fields['time_' + index]) fields['time_' + index].value = new Date(point.time).toISOString().slice(0, -1);
      if (fields['price_' + index]) fields['price_' + index].value = formatDrawingPrice(point.price);
    });
    this.manualDrawingEnd = fields.time_1.value;
    this.syncDrawingEnd();
  }

  syncDrawingEnd() {
    if (this.editing?.type !== 'rectangle' || this.saving) return;
    const fields = this.drawingForm.elements;
    const automatic = fields.extend_right.checked;
    fields.time_1.disabled = automatic;
    const latest = this.chart.bars.at(-1)?.time;
    if (automatic && latest !== undefined) fields.time_1.value = new Date(latest).toISOString().slice(0, -1);
    this.drawingForm.querySelector('[data-end-label]').textContent = automatic ? 'Data automatica (UTC)' : 'Data (UTC)';
  }

  readCoordinates() {
    const { type, points } = this.editing;
    const fields = this.drawingForm.elements;
    const result = points.map((point, index) => {
      if (type === 'arc' && index === 1) {
        return { time: fields.time_1.valueAsNumber, price: fields.price_0.valueAsNumber };
      }
      if (type === 'arc' && index === 2) {
        return { time: Math.round((fields.time_0.valueAsNumber + fields.time_1.valueAsNumber) / 2), price: fields.price_2.valueAsNumber };
      }
      if (type === 'regression') {
        return { time: fields['time_' + index].valueAsNumber, price: point.price };
      }
      return {
        time: type === 'horizontal' ? point.time : fields['time_' + index].valueAsNumber,
        price: fields['price_' + index].valueAsNumber,
      };
    });
    const automatic = type === 'rectangle' && fields.extend_right.checked;
    const status = byId('drawing-save-status');
    if (result.some(({ time, price }) => !Number.isFinite(time) || !Number.isFinite(price))) {
      status.textContent = 'Inserisci date e prezzi validi.';
      return null;
    }
    if (automatic) {
      if (result[0].time > result[1].time) {
        status.textContent = 'Il primo punto deve precedere o coincidere con l’ultima candela.';
        return null;
      }
      const manualTime = this.manualDrawingEnd ? Date.parse(this.manualDrawingEnd + 'Z') : points[1].time;
      result[1].time = Math.max(manualTime, result[0].time);
    }
    return result;
  }

  syncEditorEnd() {
    if (this.editing?.type !== 'custom_poc' || this.saving) return;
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
    this.saveDrawing({
      ...this.editing, ...readCustomPocOptions(fields),
      start, end, extend_to_latest: fields.extend_to_latest.checked,
    }, true);
  }

  saveDrawing(drawing, remember = false) {
    const key = drawing.type === 'custom_poc' ? 'custom_poc' : 'drawing';
    if (key === 'drawing') {
      drawing = {
        ...drawing,
        points: drawing.points.map(point => ({ ...point, price: Number(formatDrawingPrice(point.price)) })),
      };
    }
    return this.persist({ [key]: drawing }, drawing, remember);
  }

  deleteSelectedDrawing(event) {
    if (!this.tools.selected || !this.tools.enabled() || this.selecting || this.tools.drag || this.chart.drag
        || event.defaultPrevented || event.repeat || event.isComposing
        || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
        || event.target.isContentEditable || event.target.closest?.('input, textarea, select, [role="textbox"]')
        || document.querySelector('dialog[open]')) return;

    const drawing = this.drawings.find(item => item.id === this.tools.selected && item.visible);
    if (!drawing) return;
    event.preventDefault();
    this.deleteDrawing(drawing);
  }

  deleteDrawing(drawing) {
    if (!drawing || this.saving || !window.confirm('Eliminare questo oggetto dal grafico?')) return;
    return this.persist({ remove_drawing: drawing.id });
  }

  async persist(patch, drawing, remember = false) {
    if (this.saving) return;
    const listing = listingKey(this.item);
    const status = this.dialog.open ? byId(this.editing
      ? this.editing.type === 'custom_poc' ? 'custom-poc-save-status' : 'drawing-save-status'
      : 'custom-poc-delete-status') : null;
    const controls = [...this.dialog.querySelectorAll('button, input, select')].filter(control => !control.disabled);
    this.saving = true;
    this.retrySave = null;
    if (status) {
      status.hidden = false;
      status.textContent = patch.remove_drawing ? 'Cancellazione…' : 'Salvataggio…';
    }
    controls.forEach(control => { control.disabled = true; });
    this.refresh();
    try {
      await this.save(patch);
      this.saving = false;
      if (remember) {
        const defaults = drawing.type === 'custom_poc' ? POC_STYLE : DRAWING_STYLE;
        this.styles[drawing.type] = Object.fromEntries(Object.keys(defaults).map(key => [key, drawing[key]]));
        try { localStorage.setItem(STYLE_STORAGE, JSON.stringify(this.styles)); } catch {}
      }
      if (listingKey(this.item) === listing) {
        if (drawing) this.tools.select(drawing.id);
        if (this.dialog.open) {
          if (drawing || this.editing) this.dialog.close();
          else this.openList();
        }
      }
    } catch (error) {
      if (listingKey(this.item) === listing) {
        const message = error.message || 'Salvataggio non riuscito. Riprova.';
        if (status) status.textContent = message;
        else this.retrySave = { patch, drawing, remember, message };
      }
    } finally {
      this.saving = false;
      controls.forEach(control => { control.disabled = false; });
      this.syncEditorEnd();
      this.syncDrawingEnd();
      this.refresh();
    }
  }

  resize(id, edge, time) {
    const saved = this.drawings.find(item => item.id === id);
    if (this.saving || !saved || saved.timeframe !== this.timeframe) return;
    const drawing = this.effectiveDrawing(saved);
    this.saveDrawing({ ...drawing, [edge]: candleKey(time, drawing.timeframe) });
  }

  refresh() {
    const disabled = !this.configReady || !this.seriesReady || this.saving;
    this.add.disabled = disabled || !this.defaults;
    this.buttons.forEach(button => { button.disabled = disabled; });
    this.manage.disabled = !this.configReady || this.saving;
    const active = this.seriesReady
      ? this.drawings.filter(d => d.type === 'custom_poc' && d.visible && (d.progressive || d.fixed || d.show_volume_profile))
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
    this.updatePocHandles();
    this.feedback();
  }

  updatePocHandles() {
    const editable = this.saving || !this.seriesReady || this.selecting ? [] : this.drawings
      .filter(d => d.id === this.tools.selected && d.type === 'custom_poc' && d.visible && d.timeframe === this.timeframe)
      .map(d => this.effectiveDrawing(d)).filter(d => d.start <= d.end);
    this.chart.setPocResizeRanges(editable.map(({ id, color, start, end, extend_to_latest }) => ({
      id, color, start: candleTime(start), end: candleTime(end), extend_to_latest,
    })), (id, edge, time) => this.resize(id, edge, time));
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
    const path = '/api/custom-poc?' + new URLSearchParams({ ticker: this.item.ticker, exchange: this.item.exchange || '' });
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
    const retry = this.configFailed || this.retrySave || this.latestFailed || results.some(result => result.failed);
    const message = this.selecting || (this.configFailed ? 'Archivio oggetti temporaneamente non disponibile.'
      : this.saving && !this.dialog.open ? 'Salvataggio…'
      : this.retrySave ? this.retrySave.message
      : this.saveFailed ? 'Impossibile salvare le opzioni POC. Premi di nuovo il pulsante per riprovare.'
      : this.latestFailed ? 'Impossibile aggiornare gli oggetti con fine automatica.'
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
