import { findRequestedListing, listingKey, parseListingFromUrl, seriesKey } from './listing.js';
import { CandleChart, candleTime } from './chart.js';
import { CustomPocs } from './customPoc.js';
import { PositionLevels } from './levels.js';
import { setupLineConfigDialog } from './lineConfig.js';
import { setupPreferences } from './preferences.js';
import {
  ALL_OPEN_UTC,
  WatchlistPrices,
  buildOpenUtcOptions,
  matchesOpenUtcFilter,
  matchesTrafficLightAlertFilter,
} from './watchlist.js';
import { setupJournal } from './journal.js';
import { setupWatchlistNote } from './watchlist-note.js';
import { marketTickerNewUrl, setupTickerPanel } from './ticker-panel.js';
import { setupTickerSearch } from './ticker-search.js';
import { setupCalculator } from './calculator.js';

const byId = id => document.getElementById(id);
const tickerList = byId('ticker-list');
const statusFilter = byId('status-filter');
const openUtcFilter = byId('open-utc-filter');
const alertFilter = byId('alert-filter');
const pocAllButton = byId('toggle-poc-all');
const pocHighButton = byId('toggle-poc-high');
const pocCustomButton = byId('toggle-poc-custom');
const autoScaleButton = byId('toggle-auto-scale');
const timeframeButtons = document.querySelectorAll('[data-timeframe]');
const dateFormats = {
  date: new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeZone: 'UTC' }),
  hour: new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Rome' }),
  updatedAt: new Intl.DateTimeFormat('it-IT', {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false, timeZone: 'Europe/Rome',
  }),
};
const numberFormat = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 10 });
const collator = new Intl.Collator('it');
const CACHE_AGE = 120_000;
const MAX_CACHED_SERIES = 12;
const cache = new Map();
const profileCache = new Map();
const sessionTimeZones = new WeakMap();
const STORAGE_KEY = 'market-graph.selection';
const ALL_STATUSES = '__all__';

const emptyChartConfig = () => ({ schema_version: 1, options: { poc_all: false, poc_high: false, poc_custom: false }, drawings: [] });

let saved = {};
try {
  saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
} catch {
  // The chart remains usable when storage is unavailable.
}
const isIntraday = tf => tf === 'H' || tf === '4H';
let timeframe = ['H', '4H', 'D', 'W', 'M'].includes(saved.timeframe) ? saved.timeframe : 'D';
let tickers = [];
let visibleTickers = [];
let alertStatuses = new Set();
let appliedFilters = { status: ALL_STATUSES, openUtc: ALL_OPEN_UTC, alert: 'all' };
let filterRequest;
let failedFilter;
let selected;
let active;
let loadController;
let configController;
let loadedConfigListing = null;
let chartConfig = emptyChartConfig();
const chartWrites = new Map();
let poccPlacing = false;
let poccSaving = false;
let requestedAnchor;
let hoverBar;

function poccIsoDateFromBarTime(time, tf) {
  if (tf === 'W') return new Date(time - 4 * 86_400_000).toISOString().slice(0, 10);
  const d = new Date(time);
  if (tf === 'M') return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString().slice(0, 10);
  return d.toISOString().slice(0, 10);
}

function setPoccFeedback(message) {
  const feedback = byId('custom-poc-feedback');
  const status = byId('custom-poc-status');
  const retry = byId('retry-custom-poc');
  if (!feedback || !status) return;
  feedback.hidden = !message;
  status.textContent = message;
  if (retry) retry.hidden = true;
}

function cancelPoccPlacement() {
  if (!poccPlacing) return;
  poccPlacing = false;
  chart.selectPoccDate(null);
  setPoccFeedback('');
  syncPocButtons();
}

function syncAutoScale(enabled) {
  autoScaleButton.setAttribute('aria-pressed', String(enabled));
  autoScaleButton.setAttribute(
    'aria-label',
    enabled ? 'Disattiva adattamento automatico del grafico' : 'Attiva adattamento automatico del grafico',
  );
  autoScaleButton.title = enabled
    ? 'Adattamento automatico attivo (clicca per spostare il grafico liberamente)'
    : 'Adattamento automatico disattivo (trascina il grafico liberamente; clicca per riattivare)';
}

const chart = new CandleChart(byId('chart'), byId('plot'), byId('crosshair'), {
  onHover: showCandle,
  onNearStart: loadOlder,
  onAutoScaleChange: syncAutoScale,
  pocSettingsLayer: byId('poc-settings'),
  scrollLatestButton: byId('scroll-latest'),
  centerLiveButton: byId('center-live'),
});
const customPocs = new CustomPocs(chart, saveChartPatch, () => loadChartConfig(selected, true), readLatestCandle, (interval, time) => {
  if (active && interval === timeframe && time >= chart.bars[0]?.time && time <= chart.bars.at(-1)?.time) {
    const x = chart.drawingX(time);
    if (x >= 0 && x < chart.plotWidth) return;
  }
  timeframe = interval;
  selectSeries({ time, fraction: 0.5 });
});

const calculator = setupCalculator(chart, {
  onStopSaved: () => positionLevels.load(),
  onSavePlan: patch => saveChartPatch(patch),
});
const positionLevels = new PositionLevels(chart, {
  onQuoteUpdate: handleQuoteUpdate,
  onPositionUpdate: (payload, item) => calculator.updatePosition(payload, item),
});
setupPreferences(chart);
setupLineConfigDialog(chart, defaults => customPocs.setDefaults(defaults));
const watchlistPrices = new WatchlistPrices(tickerList);
let watchlistNote;
const journal = setupJournal(() => {
  positionLevels.load();
  watchlistNote?.refresh();
  void refreshTickers(true);
});
watchlistNote = setupWatchlistNote(journal.openImage, journal.openNewNote, journal.openVideo);

const tickerPanel = setupTickerPanel(refreshImportedHistory);
const tickerSearch = setupTickerSearch({
  input: byId('ticker-search'),
  dropdown: byId('ticker-search-results'),
  getTickers: () => tickers,
  onSelect: item => { void selectListingFromSearch(item); },
  onCreate: symbol => {
    lastTickersLoadAt = 0;
    window.open(marketTickerNewUrl(symbol), '_blank', 'noopener');
  },
});

function remember() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      timeframe, ...appliedFilters, ticker: selected?.ticker, exchange: selected?.exchange,
    }));
  } catch {
    // Storage is optional.
  }
}

function formatProvisionalSource(source) {
  if (!source) return 'Provvisoria';
  const label = String(source).split('+').map(part => (part === 'live' ? 'Live' : part)).join(' + ');
  return 'Provvisoria (' + label + ')';
}

function showUpdatedAt(timestamp) {
  const element = byId('chart-updated-at');
  if (!Number.isFinite(timestamp)) {
    element.textContent = '';
    element.removeAttribute('title');
    return;
  }
  element.textContent = dateFormats.updatedAt.format(timestamp).replace(', ', ' ');
  element.title = 'Ultimo aggiornamento dati (Europe/Rome)';
}

function handleQuoteUpdate(quote, item) {
  if (!item || listingKey(selected) !== listingKey(item)) return;
  showUpdatedAt(Date.now());
  if (quote?.exchangeTimezoneName) {
    sessionTimeZones.set(selected, quote.exchangeTimezoneName);
    chart.setSessionTimeZone(quote.exchangeTimezoneName);
  }
  if (!active || listingKey(active.item) !== listingKey(item)) return;
  if (isIntraday(active.interval)) {
    if (chart.applyLiveQuote(quote)) {
      const latest = active.series.bars.at(-1);
      if (latest && (hoverBar === latest || !hoverBar)) {
        showCandle(latest, true);
      }
    }
    return;
  }
  if (active.interval !== 'D' && active.interval !== 'W' && active.interval !== 'M') return;
  const request = active;
  const latest = request.series.bars.at(-1);
  request.hasIbkr = request.hasIbkr || Boolean(quote?.ibkr || latest?.provisionalSource?.split('+').includes('IBKR'));
  if (request.hasIbkr) {
    refreshIbkrCandles(request);
    return;
  }
  if (chart.applyLiveQuote(quote)) {
    const latest = active.series.bars.at(-1);
    if (latest && (hoverBar === latest || !hoverBar)) {
      showCandle(latest, true);
    }
  }
}

const HOURLY_PROVISIONAL_RETRY_MS = [2_000, 5_000, 10_000];
let hourlyRetryTimer = null;

function clearHourlyRetry() {
  if (hourlyRetryTimer !== null) {
    clearTimeout(hourlyRetryTimer);
    hourlyRetryTimer = null;
  }
}

function scheduleHourlyProvisionalRetry(request, attempt = 0) {
  clearHourlyRetry();
  if (
    request !== active
    || request.signal.aborted
    || !isIntraday(request.interval)
    || request.series.hourlyIbkr === false
    || request.series.bars.at(-1)?.provisional
    || attempt >= HOURLY_PROVISIONAL_RETRY_MS.length
  ) {
    return;
  }
  hourlyRetryTimer = setTimeout(() => {
    hourlyRetryTimer = null;
    if (document.hidden || request !== active || request.signal.aborted || request.series.hourlyIbkr === false) return;
    refreshIbkrCandles(request, () => {
      if (request === active && !request.signal.aborted && !request.series.bars.at(-1)?.provisional) {
        scheduleHourlyProvisionalRetry(request, attempt + 1);
      }
    });
  }, HOURLY_PROVISIONAL_RETRY_MS[attempt]);
}

function refreshIbkrCandles(request, onDone = null) {
  if (request.refreshingIbkr) return;
  request.refreshingIbkr = true;
  void readLatestCandle(request.item, request.interval, request.signal, true).catch(() => {
    // Keep the displayed candles until history can be read again.
  }).finally(() => {
    request.refreshingIbkr = false;
    onDone?.();
  });
}

function refreshHourlyCandles() {
  if (!document.hidden && isIntraday(active?.interval) && active.series.hourlyIbkr !== false) {
    refreshIbkrCandles(active);
  }
}

function showCandle(bar, force = false) {
  if (!force && bar === hoverBar) return;
  hoverBar = bar;
  const details = byId('candle-details');
  if (!bar) {
    details.textContent = '';
    return;
  }
  const date = (isIntraday(timeframe) ? dateFormats.hour : dateFormats.date).format(bar.time);
  const values = [['A', bar.open], ['M', bar.high], ['m', bar.low], ['C', bar.close]];
  const suffix = bar.provisional ? '  ·  ' + formatProvisionalSource(bar.provisionalSource) : '';
  details.textContent = date + '  ·  ' + values.map(([label, value]) => label + ' ' + numberFormat.format(value)).join('   ') + suffix;
  details.title = bar.provisional
    ? 'Apertura, massimo, minimo e chiusura (candela provvisoria in formazione)'
    : 'Apertura, massimo, minimo e chiusura';
}

function showMessage(area, message = '', retry = false) {
  byId(area + '-status').textContent = message;
  byId('retry-' + area).hidden = !retry;
  const wrapper = byId(area + '-message');
  if (wrapper) wrapper.hidden = !message;
}

function displayTimeframe() {
  timeframeButtons.forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.timeframe === timeframe));
  });
  byId('chart-unit').textContent = [selected?.currency, isIntraday(timeframe) ? 'Europe/Rome' : '']
    .filter(Boolean).join(' · ');
}

async function getJson(path, signal) {
  const response = await fetch(path, { signal, headers: { Accept: 'application/json' } });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

async function getCandles(ticker, interval, signal, before, limit, includeProvisional = true, exchange = '') {
  const params = new URLSearchParams({ ticker, timeframe: interval, limit: String(limit) });
  if (exchange) params.set('exchange', exchange);
  if (before) params.set('before', before);
  if (!includeProvisional) params.set('include_provisional', 'false');
  const payload = await getJson('/api/candles?' + params, signal);
  const provisional = new Map((payload.provisional_hours || []).map(bar => [bar.datetime, bar.source]));
  if (payload.provisional) provisional.set(payload.provisional.datetime, payload.provisional.source);
  const bars = payload.candles.map(([key, open, high, low, close]) => ({
    time: candleTime(key),
    open: Number(open),
    high: Number(high),
    low: Number(low),
    close: Number(close),
    provisional: provisional.has(key),
    provisionalSource: provisional.get(key) ?? null,
    valid: [open, high, low, close].every(value => value != null && value !== ''),
  })).filter(bar => bar.valid && [bar.time, bar.open, bar.high, bar.low, bar.close].every(Number.isFinite));
  return { bars, before: payload.before, hourlyIbkr: payload.hourly_ibkr };
}

function sameCandle(left, right) {
  return right && ['open', 'high', 'low', 'close', 'provisionalSource']
    .every(field => left[field] === right[field]);
}

async function readLatestCandle(item, interval, signal, refreshProvisional = false) {
  const request = active;
  const displayed = request?.item === item && request.interval === interval;
  const elapsedHours = displayed ? Math.ceil((Date.now() - request.series.loadedAt) / 3_600_000) : 0;
  const limit = displayed ? Math.max(2, Math.min(480, elapsedHours + 2)) : 1;
  const includeProvisional = !isIntraday(interval) || refreshProvisional;
  const { bars, hourlyIbkr } = await getCandles(item.ticker, interval, signal, null, limit, includeProvisional, item.exchange || '');
  const latest = bars.at(-1);
  if (!displayed || signal.aborted || request !== active) return latest?.time;
  const { series } = request;
  if (isIntraday(interval) && includeProvisional) series.hourlyIbkr = hourlyIbkr;
  if (!latest) return undefined;
  const previous = series.bars.at(-1);
  series.loadedAt = Date.now();
  showUpdatedAt(series.loadedAt);
  if (isIntraday(interval)) {
    const firstRefreshed = series.bars.findIndex(bar => bar.time >= bars[0].time);
    const start = firstRefreshed < 0 ? series.bars.length : firstRefreshed;
    const tail = new Map(series.bars.slice(start).map(bar => [bar.time, bar]));
    const changed = bars.filter(bar => {
      const current = tail.get(bar.time);
      return (!current || current.provisional || !bar.provisional) && !sameCandle(bar, current);
    });
    if (changed.length) {
      for (const bar of changed) tail.set(bar.time, bar);
      series.bars = series.bars.slice(0, start).concat([...tail.values()].sort((a, b) => a.time - b.time));
      chart.updateLatest(series.bars);
      if (!previous) {
        showMessage('chart');
        customPocs.setSeriesReady(true);
      }
      if (!hoverBar) showCandle(series.bars.at(-1), true);
      else if (tail.has(hoverBar.time)) showCandle(tail.get(hoverBar.time), true);
    }
    return latest.time;
  }
  const sameProvisional = latest.time === previous?.time && previous.provisional;
  const changed = sameProvisional && !sameCandle(latest, previous);
  if (!previous || latest.time > previous.time
      || (sameProvisional && (!latest.provisional || (refreshProvisional && changed)))) {
    const first = bars[0].time;
    series.bars = series.bars.filter(bar => bar.time < first).concat(bars);
    chart.updateLatest(series.bars);
    if (!hoverBar || hoverBar === previous) showCandle(latest, true);
  }
  return latest.time;
}

function putCache(key, series) {
  cache.delete(key);
  cache.set(key, series);
  if (cache.size > MAX_CACHED_SERIES) cache.delete(cache.keys().next().value);
}

function syncPocButtons() {
  const disabled = !selected || loadedConfigListing !== listingKey(selected) || chartWrites.has(listingKey(selected));
  pocAllButton.disabled = disabled;
  pocHighButton.disabled = disabled;
  pocCustomButton.disabled = disabled || poccSaving;
  const allOn = Boolean(chartConfig.options?.poc_all);
  const highOn = Boolean(chartConfig.options?.poc_high);
  const customOn = Boolean(chartConfig.options?.poc_custom) || poccPlacing;
  const hasCustomDate = Boolean(selected?.custom_poc_date);
  pocAllButton.setAttribute('aria-pressed', String(allOn));
  pocAllButton.setAttribute('aria-label', (allOn ? 'Disattiva' : 'Attiva') + " Volume Profile e POC su tutto l'orizzonte");
  pocHighButton.setAttribute('aria-pressed', String(highOn));
  pocHighButton.setAttribute('aria-label', (highOn ? 'Disattiva' : 'Attiva') + ' Volume Profile e POC dal massimo ad oggi');
  pocCustomButton.setAttribute('aria-pressed', String(customOn));
  pocCustomButton.setAttribute(
    'aria-label',
    poccPlacing
      ? 'Annulla posizionamento POCC'
      : customOn
        ? 'Disattiva Volume Profile e POCC da data custom'
        : hasCustomDate
          ? 'Attiva Volume Profile e POCC da data custom'
          : 'Imposta data di inizio POCC sul grafico',
  );
  pocCustomButton.title = hasCustomDate
    ? `Volume Profile e POCC dal ${selected.custom_poc_date}`
    : 'Imposta data di inizio POCC sul grafico';
}

async function ensureVolumeProfile(item) {
  if (!item) return;
  const signal = loadController?.signal;
  const customDate = String(item.custom_poc_date || '').trim();
  const cached = profileCache.get(listingKey(item));
  if (cached && cached.customPocDate === customDate && Date.now() - cached.loadedAt <= CACHE_AGE) {
    chart.setVolumeProfile(cached.data, chartConfig.options);
    return;
  }
  const params = new URLSearchParams({ ticker: item.ticker });
  if (item.exchange) params.set('exchange', item.exchange);
  if (Number.isFinite(Number(item.tick_size)) && Number(item.tick_size) > 0) {
    params.set('tick_size', String(item.tick_size));
  }
  if (customDate) params.set('custom_poc_date', customDate);
  try {
    const data = await getJson('/api/volume-profile?' + params, signal);
    if (signal?.aborted || listingKey(selected) !== listingKey(item)) return;
    profileCache.set(listingKey(item), { data, loadedAt: Date.now(), customPocDate: customDate });
    chart.setVolumeProfile(data, chartConfig.options);
  } catch {
    // Profile overlay is optional and must not block candles.
  }
}

function applyChartConfig(remote) {
  chartConfig = {
    schema_version: remote.schema_version || 1,
    options: { poc_all: false, poc_high: false, poc_custom: false, ...(remote.options || {}) },
    drawings: Array.isArray(remote.drawings) ? remote.drawings : [],
  };
  syncPocButtons();
  customPocs.setConfig(chartConfig.drawings);
  calculator.setSavedPlan(chartConfig.options.calculator ?? null, selected);
  chart.setVolumeProfile(undefined, chartConfig.options);
}

async function loadChartConfig(item, retry = false) {
  if (!retry && item && loadedConfigListing === listingKey(item)) {
    if (chartConfig.options.poc_all || chartConfig.options.poc_high || chartConfig.options.poc_custom) {
      ensureVolumeProfile(item);
    }
    return;
  }
  cancelPoccPlacement();
  configController?.abort();
  loadedConfigListing = null;
  chartConfig = emptyChartConfig();
  customPocs.setConfig(null);
  syncPocButtons();
  chart.setVolumeProfile(null, chartConfig.options);
  if (!item?.exchange) return;
  const controller = configController = new AbortController();
  try {
    await chartWrites.get(listingKey(item))?.catch(() => {});
    if (controller.signal.aborted) return;
    const cfgParams = new URLSearchParams({ ticker: item.ticker });
    if (item.exchange) cfgParams.set('exchange', item.exchange);
    const remote = await getJson('/api/chart-config?' + cfgParams, controller.signal);
    if (controller.signal.aborted || listingKey(selected) !== listingKey(item)) return;
    loadedConfigListing = listingKey(item);
    applyChartConfig(remote);
    if (chartConfig.options.poc_all || chartConfig.options.poc_high || chartConfig.options.poc_custom) {
      await ensureVolumeProfile(item);
    }
  } catch {
    if (!controller.signal.aborted) customPocs.setConfig(null, true);
  }
}

async function saveChartPatch(patch) {
  const item = selected;
  const controller = configController;
  if (!item || loadedConfigListing !== listingKey(item)) throw new Error('Configurazione del ticker non disponibile.');
  const cfgParams = new URLSearchParams({ ticker: item.ticker });
  if (item.exchange) cfgParams.set('exchange', item.exchange);
  const path = '/api/chart-config?' + cfgParams;
  const previous = chartWrites.get(listingKey(item));
  const write = (async () => {
    await previous?.catch(() => {});
    const response = await fetch(path, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(patch),
    });
    if (response.status === 409) throw new Error((await response.json()).detail);
    if (!response.ok) throw new Error('Salvataggio non riuscito. Riprova.');
    return response.json();
  })();
  chartWrites.set(listingKey(item), write);
  syncPocButtons();
  try {
    const remote = await write;
    if (configController === controller && listingKey(selected) === listingKey(item)) applyChartConfig(remote);
  } finally {
    if (chartWrites.get(listingKey(item)) === write) chartWrites.delete(listingKey(item));
    syncPocButtons();
  }
}

async function togglePoc(key) {
  const item = selected;
  if (!item) return;
  try {
    await saveChartPatch({ [key]: !chartConfig.options[key] });
    if (selected === item && (chartConfig.options.poc_all || chartConfig.options.poc_high || chartConfig.options.poc_custom)) {
      ensureVolumeProfile(item);
    }
  } catch {
    if (selected === item) customPocs.reportSaveFailure();
  }
}

async function savePoccDate(dateStr) {
  const item = selected;
  if (!item || !item.exchange || poccSaving) return;
  const targetKey = listingKey(item);
  poccSaving = true;
  syncPocButtons();
  setPoccFeedback(dateStr ? 'Salvataggio e calcolo POCC…' : 'Cancellazione POCC…');
  try {
    const tickSize = Number(item.tick_size);
    const response = await fetch('/api/pocc', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        ticker: item.ticker,
        exchange: item.exchange,
        custom_poc_date: dateStr,
        tick_size: Number.isFinite(tickSize) && tickSize > 0 ? tickSize : null,
      }),
    });
    if (!response.ok) {
      let detail = 'Salvataggio POCC non riuscito.';
      try {
        const body = await response.json();
        if (typeof body?.detail === 'string') detail = body.detail;
      } catch {
        // Keep fallback error message.
      }
      throw new Error(detail);
    }
    const result = await response.json();
    const savedDate = String(result.custom_poc_date || '').trim();
    const savedPocc = typeof result.profile?.custom_poc_price === 'number' ? result.profile.custom_poc_price : null;
    item.custom_poc_date = savedDate;
    item.pocc = savedDate ? savedPocc : null;
    for (const row of tickers) {
      if (listingKey(row) === targetKey) {
        row.custom_poc_date = savedDate;
        row.pocc = savedDate ? savedPocc : null;
      }
    }
    watchlistPrices.refreshTrafficLights();
    profileCache.set(targetKey, { data: result.profile, loadedAt: Date.now(), customPocDate: savedDate });
    if (listingKey(selected) === targetKey) {
      const wantVisible = Boolean(savedDate);
      if (Boolean(chartConfig.options.poc_custom) !== wantVisible) {
        await saveChartPatch({ poc_custom: wantVisible });
      }
      if (!wantVisible) chart.setPoccSelected(false);
      chart.setVolumeProfile(result.profile, chartConfig.options);
      setPoccFeedback('');
    }
  } catch (error) {
    if (listingKey(selected) === targetKey) {
      setPoccFeedback(error instanceof Error ? error.message : 'Errore salvataggio POCC.');
    }
  } finally {
    poccSaving = false;
    syncPocButtons();
  }
}

async function togglePocCustom() {
  const item = selected;
  if (!item || poccSaving) return;
  if (poccPlacing) {
    cancelPoccPlacement();
    return;
  }
  if (chartConfig.options.poc_custom) {
    chart.setPoccSelected(false);
    await togglePoc('poc_custom');
    return;
  }
  if (String(item.custom_poc_date || '').trim()) {
    await togglePoc('poc_custom');
    return;
  }
  poccPlacing = true;
  syncPocButtons();
  setPoccFeedback('Clicca una candela sul grafico per impostare la data di inizio del POCC (Esc per annullare).');
  chart.selectPoccDate(time => {
    poccPlacing = false;
    syncPocButtons();
    void savePoccDate(poccIsoDateFromBarTime(time, timeframe));
  });
}

function refreshImportedHistory(ticker, exchange) {
  const affected = tickers.filter(item => item.ticker === ticker && (!exchange || item.exchange === exchange));
  for (const item of affected) {
    for (const interval of ['H', '4H', 'D', 'W', 'M']) cache.delete(seriesKey(item, interval));
    profileCache.delete(listingKey(item));
  }
  if (!affected.some(item => listingKey(item) === listingKey(selected))) return;
  chart.setVolumeProfile(undefined, chartConfig.options);
  void selectSeries(active ? chart.anchor() : requestedAnchor, true);
}

async function selectSeries(anchor = null, refreshHistory = false) {
  requestedAnchor = anchor;
  loadController?.abort();
  loadController = new AbortController();
  const { signal } = loadController;
  const item = selected;
  journal.select(item?.ticker, item?.exchange || '');
  watchlistNote.select(item?.ticker, item?.exchange || '');
  tickerPanel.select(item?.ticker, item?.exchange);
  calculator.select(item);
  positionLevels.select(item);
  customPocs.setContext(item, timeframe, refreshHistory);
  loadChartConfig(item);
  const interval = timeframe;
  active = null;
  clearHourlyRetry();
  showMessage('history');
  showCandle(undefined);
  showUpdatedAt(null);
  chart.setSeries([], interval);
  chart.setSessionTimeZone(sessionTimeZones.get(item));
  byId('symbol').textContent = item?.exchange ? `${item.ticker} · ${item.exchange}` : item?.ticker ?? '—';
  byId('instrument-name').textContent = item?.name ?? '';
  displayTimeframe();
  remember();

  if (!item) {
    const message = tickers.length
      ? 'Nessun ticker per lo stato selezionato.'
      : 'Carica un ticker e il relativo storico in Market per visualizzare il grafico.';
    showMessage('chart', message);
    return;
  }

  const key = seriesKey(item, interval);
  let series = cache.get(key);
  const fromCache = Boolean(series && Date.now() - series.loadedAt <= CACHE_AGE);
  try {
    if (!fromCache) {
      showMessage('chart', 'Caricamento storico…');
      const page = await getCandles(item.ticker, interval, signal, null, 480, true, item.exchange || '');
      if (signal.aborted) return;
      series = { ...page, loadedAt: Date.now() };
      putCache(key, series);
    }
    if (anchor && series.before && !(series.bars[0]?.time <= anchor.time)) {
      showMessage('chart', 'Caricamento della data selezionata…');
      while (series.before && !(series.bars[0]?.time <= anchor.time)) {
        const page = await getCandles(item.ticker, interval, signal, series.before, 3000, true, item.exchange || '');
        if (signal.aborted) return;
        mergePage(series, page);
      }
    }
    putCache(key, series);
    active = { item, interval, signal, series, pending: false, failed: false };
    showUpdatedAt(series.loadedAt);
    chart.setSeries(series.bars, interval, anchor, Boolean(series.before));
    customPocs.setSeriesReady(Boolean(series.bars.length));
    showMessage('chart', series.bars.length ? '' : 'Storico ' + interval + ' non disponibile per ' + item.ticker + '.');
    if (isIntraday(interval) && series.hourlyIbkr !== false) {
      if (fromCache) {
        refreshIbkrCandles(active, () => scheduleHourlyProvisionalRetry(active, 0));
      } else if (!series.bars.at(-1)?.provisional) {
        scheduleHourlyProvisionalRetry(active, 0);
      }
    }
  } catch {
    if (!signal.aborted) showMessage('chart', 'Impossibile caricare lo storico.', true);
  }
}

function mergePage(series, page) {
  const first = series.bars[0]?.time ?? Infinity;
  series.bars = [...page.bars.filter(bar => bar.time < first), ...series.bars];
  series.before = page.before === series.before ? null : page.before;
}

async function loadOlder(retry = false) {
  const request = active;
  if (!request || !request.series.before || request.pending || (request.failed && !retry)) return;
  const { item, interval, signal, series } = request;
  request.pending = true;
  request.failed = false;
  showMessage('history', 'Caricamento candele precedenti…');
  try {
    const page = await getCandles(item.ticker, interval, signal, series.before, 900, true, item.exchange || '');
    if (signal.aborted) return;
    mergePage(series, page);
    chart.prepend(series.bars, Boolean(series.before));
    showMessage('history');
  } catch {
    if (signal.aborted) return;
    request.failed = true;
    showMessage('history', 'Impossibile caricare le candele precedenti.', true);
  } finally {
    request.pending = false;
  }
}

function statusScopedTickers(status) {
  return tickers.filter(item => status === ALL_STATUSES || item.status === status);
}

function normalizeWatchlistFilters({ status, openUtc = ALL_OPEN_UTC, alert }) {
  const validOpenUtc = new Set([ALL_OPEN_UTC, ...buildOpenUtcOptions(statusScopedTickers(status)).map(opt => opt.value)]);
  return {
    status,
    openUtc: validOpenUtc.has(openUtc) ? openUtc : ALL_OPEN_UTC,
    alert: alertStatuses.has(status) && ['configured', 'active', 'none'].includes(alert) ? alert : 'all',
  };
}

function displayWatchlistFilters({ status, openUtc, alert }) {
  statusFilter.value = status;
  const openOptions = buildOpenUtcOptions(statusScopedTickers(status));
  openUtcFilter.replaceChildren(
    new Option('Tutti', ALL_OPEN_UTC),
    ...openOptions.map(option => new Option(option.label, option.value)),
  );
  openUtcFilter.value = openUtc;
  openUtcFilter.disabled = statusFilter.disabled || !openOptions.length;
  alertFilter.value = alert;
  alertFilter.disabled = statusFilter.disabled || !alertStatuses.has(status);
  byId('alert-filter-field').hidden = !alertStatuses.has(status);
}

function showWatchlistState() {
  if (!tickers.length) showMessage('ticker', 'L’anagrafica Market è vuota.', true);
  else showMessage('ticker', visibleTickers.length ? '' : 'Nessun ticker per i filtri selezionati.');
}

async function applyWatchlistFilters(preferredListing, requested = {
  status: statusFilter.value, openUtc: openUtcFilter.value, alert: alertFilter.value,
}, automatic = false, allowHiddenPreferred = automatic) {
  // Retry a failed periodic read, but preserve a failed user selection for explicit retry.
  const recovering = failedFilter === appliedFilters;
  if (automatic && (filterRequest || (failedFilter && !recovering))) return;
  filterRequest?.abort();
  filterRequest = null;
  failedFilter = null;
  const filters = normalizeWatchlistFilters(requested);
  displayWatchlistFilters(filters);

  const initialSelection = selected;
  let visible = statusScopedTickers(filters.status).filter(item =>
    matchesOpenUtcFilter(item, filters.openUtc),
  );
  if (filters.alert === 'none' && visible.length) {
    visible = visible.filter(item =>
      matchesTrafficLightAlertFilter(item, null, watchlistPrices.alertStatusKeys, 'none'),
    );
  } else if (filters.alert !== 'all' && visible.length) {
    visible = visible.filter(item =>
      matchesTrafficLightAlertFilter(item, null, watchlistPrices.alertStatusKeys, 'configured'),
    );
    if (filters.alert === 'active') {
      const controller = filterRequest = new AbortController();
      if (!automatic) showMessage('ticker', 'Caricamento allarmi…');
      try {
        // Include configured listings that were below their threshold on the previous tick.
        await watchlistPrices.load(visible, controller);
        if (controller.signal.aborted) return;
        visible = visible.filter(item =>
          matchesTrafficLightAlertFilter(
            item,
            watchlistPrices.cachedValues.get(listingKey(item))?.price ?? null,
            watchlistPrices.alertStatusKeys,
            'active',
            watchlistPrices.fullCandleThresholdPct,
            watchlistPrices.fullCandleAtrMultiplier,
          ),
        );
      } catch {
        if (controller.signal.aborted) return;
        displayWatchlistFilters(appliedFilters);
        failedFilter = automatic ? appliedFilters : filters;
        showMessage('ticker', 'Allarmi non disponibili. Elenco ticker non aggiornato.', true);
        if (!selected) showMessage('chart', 'Seleziona un ticker o riprova il filtro Allarmi.');
        return;
      } finally {
        if (filterRequest === controller) filterRequest = null;
      }
    }
  }

  const preferred = selected === initialSelection ? preferredListing : listingKey(selected);
  const next = visible.find(item => listingKey(item) === preferred)
    ?? (allowHiddenPreferred && preferred ? tickers.find(item => listingKey(item) === preferred) : undefined)
    ?? visible[0];
  if (!journal.canLeave(next?.ticker, next?.exchange, !automatic)) {
    displayWatchlistFilters(appliedFilters);
    showWatchlistState();
    return;
  }
  appliedFilters = filters;
  if (automatic && visible.length === visibleTickers.length && visible.every((item, index) =>
    listingKey(item) === listingKey(visibleTickers[index])
    && item.status === visibleTickers[index].status
    && item.name === visibleTickers[index].name)) {
    visibleTickers = visible;
    watchlistPrices.items = visible;
    watchlistPrices.itemsByKey = new Map(visible.map(item => [listingKey(item), item]));
    watchlistPrices.refreshTrafficLights();
    if (next) selected = next;
    if (recovering) showWatchlistState();
    return;
  }
  visibleTickers = visible;
  const scrollTop = automatic ? tickerList.scrollTop : 0;
  const fragment = document.createDocumentFragment();
  for (const item of visible) {
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.listing = listingKey(item);
    button.dataset.ticker = item.ticker;
    button.setAttribute('aria-pressed', String(item === next));
    const symbol = document.createElement('strong');
    symbol.textContent = item.ticker;
    if (item.exchange) symbol.title = `${item.ticker} · ${item.exchange}`;
    button.append(symbol);
    if (item.name) {
      const name = document.createElement('span');
      name.textContent = item.name;
      button.append(name);
    }
    row.append(button);
    fragment.append(row);
  }
  tickerList.replaceChildren(fragment);
  watchlistPrices.select(visible, { pricesReady: filters.alert === 'active' });
  tickerList.scrollTop = scrollTop;
  byId('ticker-count').textContent = String(visible.length);
  showWatchlistState();
  const sameSelection = listingKey(next) === listingKey(selected);
  selected = next;
  if (!sameSelection || !active) {
    selectSeries();
  } else {
    remember();
  }
}

const TICKERS_REFRESH_COOLDOWN = 30_000;
let lastTickersLoadAt = 0;
let tickersRefreshInFlight = false;

function syncTickersPayload(payload) {
  tickers = payload.tickers.filter(item => item.ticker && item.exchange).sort((a, b) =>
    collator.compare(a.ticker, b.ticker) || collator.compare(a.exchange, b.exchange));
  const statuses = [...payload.statuses];
  alertStatuses = new Set(payload.alert_statuses ?? []);
  watchlistPrices.setAlertStatuses(alertStatuses);
  watchlistPrices.setFullCandleThreshold(payload.full_candle_threshold_pct);
  watchlistPrices.setFullCandleAtrMultiplier(payload.full_candle_atr_multiplier);
  const populated = new Set(tickers.map(item => item.status));
  if (populated.has('')) statuses.push('');
  statusFilter.replaceChildren(
    new Option('Tutti', ALL_STATUSES),
    ...statuses.map(status => new Option(status || 'Senza stato', status)),
  );
  statusFilter.disabled = !tickers.length;
  lastTickersLoadAt = Date.now();
  tickerSearch.refresh();
  return { populated, statuses };
}

async function refreshTickers(force = false) {
  if (tickersRefreshInFlight || !tickers.length) return;
  if (!force && (document.hidden || Date.now() - lastTickersLoadAt < TICKERS_REFRESH_COOLDOWN)) return;
  tickersRefreshInFlight = true;
  try {
    const payload = await getJson('/api/tickers');
    const { populated } = syncTickersPayload(payload);
    const nextStatus = appliedFilters.status === ALL_STATUSES || populated.has(appliedFilters.status)
      ? appliedFilters.status : ALL_STATUSES;
    await applyWatchlistFilters(listingKey(selected), { ...appliedFilters, status: nextStatus }, true);
  } catch {
    // Keep the existing watchlist visible when a background refresh fails.
  } finally {
    tickersRefreshInFlight = false;
  }
}

async function loadTickers() {
  showMessage('ticker', 'Caricamento ticker…');
  showMessage('chart', 'Caricamento ticker…');
  try {
    const payload = await getJson('/api/tickers');
    const { populated, statuses } = syncTickersPayload(payload);
    const status = [saved.status, ...statuses]
      .find(value => value === ALL_STATUSES || populated.has(value))
      ?? ALL_STATUSES;
    appliedFilters = normalizeWatchlistFilters({ status, openUtc: ALL_OPEN_UTC, alert: 'all' });
    const legacyMatches = tickers.filter(item => item.ticker === saved.ticker);
    const previous = saved.exchange ? saved : legacyMatches.length === 1 ? legacyMatches[0] : undefined;
    const requested = findRequestedListing(tickers, parseListingFromUrl(window.location.search, window.location.hash));
    await applyWatchlistFilters(
      listingKey(requested ?? selected ?? previous),
      { ...appliedFilters, openUtc: saved.openUtc, alert: saved.alert },
      false,
      Boolean(requested),
    );
    tickerList.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
  } catch {
    showMessage('ticker', 'Impossibile caricare i ticker.', true);
    showMessage('chart', 'Elenco ticker non disponibile.');
  }
}

function selectListing(item) {
  if (!item) return false;
  if (listingKey(selected) === listingKey(item)) return true;
  if (!journal.canLeave(item.ticker, item.exchange)) return false;
  tickerList.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
  const visibleButton = [...tickerList.querySelectorAll('button[data-listing]')]
    .find(button => button.dataset.listing === listingKey(item));
  if (visibleButton) {
    visibleButton.setAttribute('aria-pressed', 'true');
    visibleButton.scrollIntoView({ block: 'nearest' });
  }
  selected = item;
  selectSeries();
  return true;
}

async function selectListingFromSearch(item) {
  if (!item) return false;
  const key = listingKey(item);
  if (listingKey(selected) !== key && !journal.canLeave(item.ticker, item.exchange)) return false;

  const hasStatusOption = [...statusFilter.options].some(option => option.value === item.status);
  const targetStatus = hasStatusOption ? item.status : ALL_STATUSES;
  let targetAlert = 'all';
  if (alertStatuses.has(targetStatus) && appliedFilters.alert !== 'all') {
    const cachedPrice = appliedFilters.alert === 'active'
      ? (watchlistPrices.cachedValues.get(key)?.price ?? null) : null;
    if (matchesTrafficLightAlertFilter(
      item,
      cachedPrice,
      watchlistPrices.alertStatusKeys,
      appliedFilters.alert,
      watchlistPrices.fullCandleThresholdPct,
      watchlistPrices.fullCandleAtrMultiplier,
    )) {
      targetAlert = appliedFilters.alert;
    }
  }
  const targetOpenUtc = appliedFilters.status === targetStatus && matchesOpenUtcFilter(item, appliedFilters.openUtc)
    ? appliedFilters.openUtc : ALL_OPEN_UTC;
  const targetFilters = normalizeWatchlistFilters({
    status: targetStatus,
    openUtc: targetOpenUtc,
    alert: targetAlert,
  });

  const needsFilterUpdate = appliedFilters.status !== targetFilters.status
    || appliedFilters.openUtc !== targetFilters.openUtc
    || appliedFilters.alert !== targetFilters.alert
    || !visibleTickers.some(row => listingKey(row) === key);

  if (needsFilterUpdate) {
    await applyWatchlistFilters(key, targetFilters, false, false);
  } else {
    selectListing(item);
  }
  tickerList.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: 'center' });
  return true;
}

function selectListingFromHash() {
  const requested = parseListingFromUrl('', window.location.hash);
  if (!requested) return;
  const item = findRequestedListing(tickers, requested);
  if (item) {
    selectListing(item);
    return;
  }
  if (tickers.length) {
    void refreshTickers(true).then(() => {
      const refreshed = findRequestedListing(tickers, requested);
      if (refreshed) selectListing(refreshed);
    });
  }
}

window.addEventListener('hashchange', selectListingFromHash);
tickerList.addEventListener('click', event => {
  const button = event.target.closest('button[data-listing]');
  if (!button) return;
  const item = tickers.find(row => listingKey(row) === button.dataset.listing);
  selectListing(item);
});
statusFilter.addEventListener('change', () => void applyWatchlistFilters(listingKey(selected), {
  status: statusFilter.value, openUtc: ALL_OPEN_UTC, alert: alertFilter.value,
}));
for (const filter of [openUtcFilter, alertFilter]) {
  filter.addEventListener('change', () => void applyWatchlistFilters(listingKey(selected)));
}
// One clock for the active chart. Returning to the page starts a fresh minute.
let refreshTimer;
function refreshVisibleChart(returning = false) {
  if (document.hidden) return;
  if (returning) void refreshTickers(false);
  if (appliedFilters.alert === 'active') {
    // A ticker refresh already reapplies the filter with current prices.
    if (!tickersRefreshInFlight) void applyWatchlistFilters(listingKey(selected), appliedFilters, true);
  } else if (!watchlistPrices.pending && !filterRequest) {
    void watchlistPrices.load();
  }
  if (!positionLevels.pending) void positionLevels.load();
  void customPocs.refreshLatest();
  refreshHourlyCandles();
}
function resetRefreshTimer() {
  clearInterval(refreshTimer);
  if (!document.hidden) refreshTimer = setInterval(refreshVisibleChart, 60_000);
}
document.addEventListener('visibilitychange', () => {
  resetRefreshTimer();
  if (!document.hidden) refreshVisibleChart(true);
});
resetRefreshTimer();
pocAllButton.addEventListener('click', () => togglePoc('poc_all'));
pocHighButton.addEventListener('click', () => togglePoc('poc_high'));
pocCustomButton.addEventListener('click', () => void togglePocCustom());
chart.setPoccHandlers({
  onMove: time => void savePoccDate(poccIsoDateFromBarTime(time, timeframe)),
  onDelete: () => void savePoccDate(''),
});
window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && poccPlacing) {
    event.preventDefault();
    cancelPoccPlacement();
    return;
  }
  if ((event.key !== 'Delete' && event.key !== 'Backspace') || !chart.poccSelected || poccSaving
      || event.defaultPrevented || event.repeat || event.isComposing
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey
      || event.target.isContentEditable || event.target.closest?.('input, textarea, select, [role="textbox"]')
      || document.querySelector('dialog[open]')) {
    return;
  }
  event.preventDefault();
  void savePoccDate('');
});
autoScaleButton.addEventListener('click', () => chart.setAutoScale(!chart.isAutoScale()));
timeframeButtons.forEach(button => button.addEventListener('click', () => {
  if (timeframe === button.dataset.timeframe) return;
  const anchor = active ? chart.anchor() : requestedAnchor;
  timeframe = button.dataset.timeframe;
  displayTimeframe();
  if (!statusFilter.disabled) selectSeries(anchor);
}));
byId('retry-ticker').addEventListener('click', () => {
  if (failedFilter) void applyWatchlistFilters(listingKey(selected), failedFilter);
  else void loadTickers();
});
byId('retry-chart').addEventListener('click', () => selectSeries(requestedAnchor));
byId('retry-history').addEventListener('click', () => loadOlder(true));
displayTimeframe();
loadTickers();
