import { listingKey } from './listing.js';

const TICKER_BATCH_SIZE = 250;
const DEFAULT_FULL_CANDLE_THRESHOLD_PCT = 90;

const percent = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: 'exceptZero' });
const candlePercent = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 });
const collator = new Intl.Collator('it');

export const ALL_BROKERS = '__all__';
const PURCHASED_STATUS = 'acquistato';
const BROKER_MARKET_SEPARATOR = '::';
const MARKET_ORDER = { EU: 0, USA: 1, Altro: 2 };

export const isPurchasedStatus = status => String(status || '').trim().toLowerCase() === PURCHASED_STATUS;

export function brokerMarketKey(broker, market) {
  return broker + BROKER_MARKET_SEPARATOR + market;
}

export function buildBrokerMarketOptions(items) {
  const seen = new Map();
  for (const item of items) {
    if (!isPurchasedStatus(item.status)) continue;
    for (const { broker, market } of item.broker_markets || []) {
      const id = broker.toLowerCase() + BROKER_MARKET_SEPARATOR + market;
      if (!seen.has(id)) {
        seen.set(id, { value: brokerMarketKey(broker, market), broker, market, label: `${broker} · ${market}` });
      }
    }
  }
  return [...seen.values()].sort((a, b) =>
    collator.compare(a.broker, b.broker) ||
    (MARKET_ORDER[a.market] ?? 99) - (MARKET_ORDER[b.market] ?? 99) ||
    collator.compare(a.market, b.market),
  );
}

export function matchesBrokerFilter(item, selection) {
  if (selection === ALL_BROKERS) return true;
  const sep = selection.indexOf(BROKER_MARKET_SEPARATOR);
  if (sep < 0) return true;
  const selectedBroker = selection.slice(0, sep).toLowerCase();
  const selectedMarket = selection.slice(sep + BROKER_MARKET_SEPARATOR.length);
  return (item.broker_markets || []).some(({ broker, market }) =>
    broker.toLowerCase() === selectedBroker && market === selectedMarket,
  );
}

const EXT_SESSION_LABELS = {
  pre_market: 'Pre-market',
  after_hours: 'After-hours',
  overnight: 'Overnight',
  early: 'EARLY',
};

function formatChangeEntry(value, title) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.abs(value) < 0.05 ? 0 : value;
  return {
    text: percent.format(rounded === 0 ? 0 : rounded) + '%',
    direction: rounded > 0 ? 'up' : rounded < 0 ? 'down' : 'flat',
    title,
  };
}

function applyCellEntry(cell, entry) {
  if (!cell) return;
  if (!entry) {
    cell.textContent = '';
    delete cell.dataset.direction;
    cell.removeAttribute('title');
    return;
  }
  cell.textContent = entry.text;
  cell.dataset.direction = entry.direction;
  cell.title = entry.title;
}

export function computeTrafficLight(item, price, alertStatusKeys) {
  if (!item || !alertStatusKeys?.size) return null;
  const noteStatus = String(item.latest_note_status || '').trim().toLowerCase();
  if (!noteStatus || !alertStatusKeys.has(noteStatus)) return null;
  const levelKey = String(item.latest_note_poc_level || '').trim().toUpperCase();
  if (!levelKey || !['POC', 'POCC', 'POCH'].includes(levelKey)) {
    return { state: 'empty', title: 'Allarmi attivi · nessun POC selezionato' };
  }
  const target = levelKey === 'POC' ? item.poc : levelKey === 'POCC' ? item.pocc : item.poch;
  if (typeof price !== 'number' || !Number.isFinite(price) || typeof target !== 'number' || !Number.isFinite(target)) {
    return { state: 'empty', title: `Allarmi attivi · ${levelKey} o prezzo non disponibile` };
  }
  if (price < target) {
    return { state: 'red', title: `${levelKey} (${target}): prezzo sotto il livello` };
  }
  return { state: 'green', title: `${levelKey} (${target}): prezzo sopra o uguale al livello` };
}

export function computeThresholdTrafficLight(item, price, alertStatusKeys) {
  if (!item || !alertStatusKeys?.size) return null;
  const noteStatus = String(item.latest_note_status || '').trim().toLowerCase();
  if (!noteStatus || !alertStatusKeys.has(noteStatus)) return null;
  const breakout = typeof item.latest_note_breakout === 'number' && Number.isFinite(item.latest_note_breakout)
    ? item.latest_note_breakout : null;
  const pullBack = typeof item.latest_note_pull_back === 'number' && Number.isFinite(item.latest_note_pull_back)
    ? item.latest_note_pull_back : null;
  if (breakout === null && pullBack === null) {
    return { state: 'empty', title: 'Allarmi attivi · nessun Breakout o Pull back' };
  }
  const parts = [];
  if (breakout !== null) parts.push(`Breakout ${breakout}`);
  if (pullBack !== null) parts.push(`Pull back ${pullBack}`);
  const summary = parts.join(' / ');
  const hasPrice = typeof price === 'number' && Number.isFinite(price);
  const breakoutHit = breakout !== null && hasPrice && price > breakout;
  const historicalPullBackHit = pullBack !== null && Boolean(item.latest_note_pull_back_hit);
  const pullBackHit = historicalPullBackHit || (pullBack !== null && hasPrice && price < pullBack);
  if (breakoutHit || pullBackHit) {
    return { state: 'green', title: `${summary}: soglia raggiunta` };
  }
  if (!hasPrice) {
    return { state: 'empty', title: `${summary} · prezzo non disponibile` };
  }
  return { state: 'red', title: `${summary}: soglia non raggiunta` };
}

export function computeFullCandleTrafficLight(item, alertStatusKeys, thresholdPct = DEFAULT_FULL_CANDLE_THRESHOLD_PCT) {
  if (!item || !alertStatusKeys?.size) return null;
  const noteStatus = String(item.latest_note_status || '').trim().toLowerCase();
  if (!noteStatus || !alertStatusKeys.has(noteStatus)) return null;
  const mode = String(item.latest_note_full_candle || '').trim().toUpperCase();
  if (mode !== 'D' && mode !== 'W') {
    return { state: 'empty', title: 'Allarmi attivi · nessuna candela piena selezionata' };
  }
  const pct = mode === 'D' ? item.daily_close_position_pct : item.weekly_close_position_pct;
  const label = mode === 'D' ? 'Candela D' : 'Candela W';
  if (typeof pct !== 'number' || !Number.isFinite(pct)) {
    return { state: 'empty', title: `${label} · dati candela non disponibili` };
  }
  const threshold = typeof thresholdPct === 'number' && Number.isFinite(thresholdPct)
    ? thresholdPct : DEFAULT_FULL_CANDLE_THRESHOLD_PCT;
  const pctText = `${candlePercent.format(pct)}%`;
  const thresholdText = `${candlePercent.format(threshold)}%`;
  if (pct >= threshold) {
    return { state: 'green', title: `${label} (${pctText}): completamento ≥ ${thresholdText}` };
  }
  return { state: 'red', title: `${label} (${pctText}): completamento < ${thresholdText}` };
}

export function matchesTrafficLightAlertFilter(
  item,
  price,
  alertStatusKeys,
  mode,
  thresholdPct = DEFAULT_FULL_CANDLE_THRESHOLD_PCT,
) {
  if (!item || !alertStatusKeys?.size) return false;
  const noteStatus = String(item.latest_note_status || '').trim().toLowerCase();
  if (!noteStatus || !alertStatusKeys.has(noteStatus)) return false;
  if (mode === 'configured') {
    const levelKey = String(item.latest_note_poc_level || '').trim().toUpperCase();
    const hasPoc = ['POC', 'POCC', 'POCH'].includes(levelKey);
    const hasBreakout = typeof item.latest_note_breakout === 'number' && Number.isFinite(item.latest_note_breakout);
    const hasPullBack = typeof item.latest_note_pull_back === 'number' && Number.isFinite(item.latest_note_pull_back);
    const fullCandle = String(item.latest_note_full_candle || '').trim().toUpperCase();
    const hasFullCandle = fullCandle === 'D' || fullCandle === 'W';
    return hasPoc || hasBreakout || hasPullBack || hasFullCandle;
  }
  if (mode === 'active') {
    const poc = computeTrafficLight(item, price, alertStatusKeys);
    const threshold = computeThresholdTrafficLight(item, price, alertStatusKeys);
    const fullCandle = computeFullCandleTrafficLight(item, alertStatusKeys, thresholdPct);
    if (!poc || !threshold || !fullCandle) return false;
    return (poc.state === 'green' || threshold.state === 'green' || fullCandle.state === 'green')
      && poc.state !== 'red'
      && threshold.state !== 'red'
      && fullCandle.state !== 'red';
  }
  return true;
}

function applyTrafficLight(cell, light) {
  if (!cell) return;
  if (!light) {
    cell.hidden = true;
    delete cell.dataset.state;
    cell.removeAttribute('title');
    return;
  }
  cell.hidden = false;
  cell.dataset.state = light.state;
  cell.title = light.title;
}

/** Refresh visible ticker changes in bounded batches, preserving values while loading. */
export class WatchlistPrices {
  constructor(list) {
    this.list = list;
    this.items = [];
    this.itemsByKey = new Map();
    this.alertStatusKeys = new Set();
    this.fullCandleThresholdPct = DEFAULT_FULL_CANDLE_THRESHOLD_PCT;
    this.cachedValues = new Map();
    this.status = document.getElementById('watchlist-price-status');
    this.retry = document.getElementById('retry-ticker-prices');
    this.retry.addEventListener('click', () => this.load());
    setInterval(() => {
      if (!document.hidden && !this.pending) this.load();
    }, 60_000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !this.pending) this.load();
    });
  }

  syncExtColumn() {
    if (!this.list?.dataset) return;
    let hasExt = false;
    for (const pair of this.cells?.values() || []) {
      if (pair.ext?.textContent) {
        hasExt = true;
        break;
      }
    }
    if (hasExt) this.list.dataset.hasExt = 'true';
    else delete this.list.dataset.hasExt;
  }

  setAlertStatuses(statuses) {
    this.alertStatusKeys = new Set(
      [...(statuses || [])].map(status => String(status || '').trim().toLowerCase()).filter(Boolean),
    );
    this.refreshTrafficLights();
  }

  setFullCandleThreshold(value) {
    const parsed = typeof value === 'number' && Number.isFinite(value) && value >= 1 && value <= 100
      ? value : DEFAULT_FULL_CANDLE_THRESHOLD_PCT;
    this.fullCandleThresholdPct = parsed;
    this.refreshTrafficLights();
  }

  refreshTrafficLights() {
    for (const [key, pair] of this.cells || []) {
      const item = this.itemsByKey.get(key);
      const cached = this.cachedValues.get(key);
      applyTrafficLight(pair.light, computeTrafficLight(item, cached?.price, this.alertStatusKeys));
      applyTrafficLight(pair.thresholdLight, computeThresholdTrafficLight(item, cached?.price, this.alertStatusKeys));
      applyTrafficLight(
        pair.candleLight,
        computeFullCandleTrafficLight(item, this.alertStatusKeys, this.fullCandleThresholdPct),
      );
    }
  }

  select(items) {
    this.items = items;
    this.itemsByKey = new Map(items.map(item => [listingKey(item), item]));
    this.cells = new Map();
    for (const button of this.list.querySelectorAll('button[data-listing]')) {
      const key = button.dataset.listing;
      const main = document.createElement('em');
      main.className = 'ticker-change';
      const ext = document.createElement('em');
      ext.className = 'ticker-ext-change';
      const light = document.createElement('i');
      light.className = 'ticker-traffic-light ticker-traffic-light-poc';
      light.setAttribute('aria-hidden', 'true');
      light.hidden = true;
      const thresholdLight = document.createElement('i');
      thresholdLight.className = 'ticker-traffic-light ticker-traffic-light-threshold';
      thresholdLight.setAttribute('aria-hidden', 'true');
      thresholdLight.hidden = true;
      const candleLight = document.createElement('i');
      candleLight.className = 'ticker-traffic-light ticker-traffic-light-candle';
      candleLight.setAttribute('aria-hidden', 'true');
      candleLight.hidden = true;
      const cached = this.cachedValues.get(key);
      if (cached) {
        applyCellEntry(main, cached.main);
        applyCellEntry(ext, cached.ext);
      }
      const item = this.itemsByKey.get(key);
      applyTrafficLight(light, computeTrafficLight(item, cached?.price, this.alertStatusKeys));
      applyTrafficLight(thresholdLight, computeThresholdTrafficLight(item, cached?.price, this.alertStatusKeys));
      applyTrafficLight(candleLight, computeFullCandleTrafficLight(item, this.alertStatusKeys, this.fullCandleThresholdPct));
      button.append(main, ext, light, thresholdLight, candleLight);
      this.cells.set(key, { main, ext, light, thresholdLight, candleLight });
    }
    this.syncExtColumn();
    this.load();
  }

  async ensurePrices(items, signal) {
    const missing = items.filter(item => {
      if (!item.exchange) return false;
      const cached = this.cachedValues.get(listingKey(item));
      return !(cached && typeof cached.price === 'number' && Number.isFinite(cached.price));
    });
    for (let offset = 0; offset < missing.length; offset += TICKER_BATCH_SIZE) {
      const listings = missing.slice(offset, offset + TICKER_BATCH_SIZE)
        .map(({ ticker, exchange }) => ({ ticker, exchange }));
      const response = await fetch('/api/ticker-prices', {
        method: 'POST', signal,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ listings }),
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const payload = await response.json();
      if (signal?.aborted) return new Map();
      const prices = new Map(payload.rows.map(row => [listingKey(row), row]));
      for (const item of listings) {
        const key = listingKey(item);
        const row = prices.get(key);
        const mainTitle = row?.change_mode === 'close'
          ? 'Variazione di chiusura dell’ultima seduta regolare'
          : 'Prezzo live rispetto alla chiusura della precedente seduta di borsa';
        const extLabel = EXT_SESSION_LABELS[row?.ext_session] || 'Fuori mercato';
        const extTitle = `${extLabel} rispetto alla chiusura dell’ultima seduta regolare`;
        const main = formatChangeEntry(row?.change_pct, mainTitle);
        const ext = formatChangeEntry(row?.ext_change_pct, extTitle);
        const price = typeof row?.price === 'number' && Number.isFinite(row.price) ? row.price : null;
        if (main || ext || price !== null) this.cachedValues.set(key, { main, ext, price });
      }
    }
    return new Map(items.map(item => [listingKey(item), this.cachedValues.get(listingKey(item))?.price ?? null]));
  }

  async load() {
    this.controller?.abort();
    const controller = this.controller = new AbortController();
    this.pending = true;
    this.retry.hidden = true;
    this.status.textContent = '';
    try {
      for (let offset = 0; offset < this.items.length; offset += TICKER_BATCH_SIZE) {
        const batchItems = this.items.slice(offset, offset + TICKER_BATCH_SIZE);
        const listings = batchItems.filter(item => item.exchange).map(({ ticker, exchange }) => ({ ticker, exchange }));
        if (!listings.length) continue;
        const response = await fetch('/api/ticker-prices', {
          method: 'POST', signal: controller.signal,
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ listings }),
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const payload = await response.json();
        if (controller.signal.aborted) return;
        const prices = new Map(payload.rows.map(row => [listingKey(row), row]));
        for (const item of listings) {
          const key = listingKey(item);
          const pair = this.cells.get(key);
          const row = prices.get(key);
          const mainTitle = row?.change_mode === 'close'
            ? 'Variazione di chiusura dell’ultima seduta regolare'
            : 'Prezzo live rispetto alla chiusura della precedente seduta di borsa';
          const extLabel = EXT_SESSION_LABELS[row?.ext_session] || 'Fuori mercato';
          const extTitle = `${extLabel} rispetto alla chiusura dell’ultima seduta regolare`;
          const main = formatChangeEntry(row?.change_pct, mainTitle);
          const ext = formatChangeEntry(row?.ext_change_pct, extTitle);
          const price = typeof row?.price === 'number' && Number.isFinite(row.price) ? row.price : null;
          if (main || ext || price !== null) this.cachedValues.set(key, { main, ext, price });
          else this.cachedValues.delete(key);
          applyCellEntry(pair?.main, main);
          applyCellEntry(pair?.ext, ext);
          const tickerItem = this.itemsByKey.get(key);
          applyTrafficLight(pair?.light, computeTrafficLight(tickerItem, price, this.alertStatusKeys));
          applyTrafficLight(pair?.thresholdLight, computeThresholdTrafficLight(tickerItem, price, this.alertStatusKeys));
          applyTrafficLight(
            pair?.candleLight,
            computeFullCandleTrafficLight(tickerItem, this.alertStatusKeys, this.fullCandleThresholdPct),
          );
        }
        this.syncExtColumn();
      }
      this.status.textContent = '';
    } catch {
      if (controller.signal.aborted) return;
      this.status.textContent = 'Variazioni live non disponibili o parziali.';
      this.retry.hidden = false;
    } finally {
      if (!controller.signal.aborted) this.pending = false;
    }
  }
}

/** Return the matching subset of this watchlist from Journal in bounded batches. */
export async function matchTickerAlerts(items, { status, alert }, signal) {
  const matches = new Set();
  for (let start = 0; start < items.length; start += TICKER_BATCH_SIZE) {
    const batch = items.slice(start, start + TICKER_BATCH_SIZE);
    const listings = batch.filter(item => item.exchange).map(({ ticker, exchange }) => ({ ticker, exchange }));
    const tickers = batch.filter(item => !item.exchange).map(item => item.ticker);
    const response = await fetch('/api/ticker-alerts', {
      method: 'POST',
      signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ tickers, listings, status, mode: alert }),
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const payload = await response.json();
    if (!Array.isArray(payload.tickers)) throw new Error('Invalid alert matches');
    for (const ticker of payload.tickers) matches.add(ticker);
    for (const { ticker, exchange } of payload.listings ?? []) matches.add(`${ticker}@${exchange}`);
  }
  return items.filter(item => {
    const ticker = item.ticker.trim().toUpperCase();
    return matches.has(item.exchange ? `${ticker}@${item.exchange.trim().toUpperCase()}` : ticker);
  });
}
