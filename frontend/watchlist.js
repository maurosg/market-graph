import { listingKey } from './listing.js';

const TICKER_BATCH_SIZE = 250;
const DEFAULT_FULL_CANDLE_THRESHOLD_PCT = 80;
const DEFAULT_FULL_CANDLE_ATR_MULTIPLIER = 1.0;

export const ALL_OPEN_UTC = '__all__';
export const NO_OPEN_UTC = '__none__';

export function buildOpenUtcOptions(items) {
  const times = new Set();
  let hasEmpty = false;
  for (const item of items || []) {
    const openUtc = String(item?.open_utc || '').trim();
    if (openUtc) times.add(openUtc);
    else hasEmpty = true;
  }
  const options = [...times].sort().map(value => ({ value, label: value }));
  if (hasEmpty) options.push({ value: NO_OPEN_UTC, label: 'Senza orario' });
  return options;
}

export function matchesOpenUtcFilter(item, selection) {
  if (!selection || selection === ALL_OPEN_UTC) return true;
  const openUtc = String(item?.open_utc || '').trim();
  if (selection === NO_OPEN_UTC) return !openUtc;
  return openUtc === selection;
}

const percent = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: 'exceptZero' });
const candlePercent = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 1 });
const atrRatioFormat = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 1, maximumFractionDigits: 2 });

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

async function fetchPriceBatch(listings, signal) {
  const response = await fetch('/api/ticker-prices', {
    method: 'POST', signal,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ listings }),
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const payload = await response.json();
  if (signal?.aborted) return null;
  return new Map(payload.rows.map(row => [listingKey(row), row]));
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

export function computeFullCandleTrafficLight(
  item,
  alertStatusKeys,
  thresholdPct = DEFAULT_FULL_CANDLE_THRESHOLD_PCT,
  atrMultiplier = DEFAULT_FULL_CANDLE_ATR_MULTIPLIER,
) {
  if (!item || !alertStatusKeys?.size) return null;
  const noteStatus = String(item.latest_note_status || '').trim().toLowerCase();
  if (!noteStatus || !alertStatusKeys.has(noteStatus)) return null;
  const mode = String(item.latest_note_full_candle || '').trim().toUpperCase();
  if (mode !== 'D' && mode !== 'W') {
    return { state: 'empty', title: 'Allarmi attivi · nessuna candela piena selezionata' };
  }
  const prefix = mode === 'D' ? 'daily' : 'weekly';
  const label = mode === 'D' ? 'Candela D' : 'Candela W';
  const pct = item[`${prefix}_close_position_pct`];
  const hasValue = typeof pct === 'number' && Number.isFinite(pct);
  const availableFlag = item[`${prefix}_full_candle_available`];
  const isAvailable = typeof availableFlag === 'boolean' ? availableFlag : hasValue;
  if (!isAvailable) {
    return { state: 'empty', title: `${label} · dati candela non disponibili` };
  }
  const threshold = typeof thresholdPct === 'number' && Number.isFinite(thresholdPct)
    ? thresholdPct : DEFAULT_FULL_CANDLE_THRESHOLD_PCT;
  const atrMult = typeof atrMultiplier === 'number' && Number.isFinite(atrMultiplier)
    ? atrMultiplier : DEFAULT_FULL_CANDLE_ATR_MULTIPLIER;
  const rawBody = item[`${prefix}_bullish_body_pct`];
  const rawAtr = item[`${prefix}_body_atr_ratio`];
  const displayBody = typeof rawBody === 'number' && Number.isFinite(rawBody) ? rawBody : (hasValue ? pct : null);
  const detailParts = [];
  if (displayBody !== null) detailParts.push(`corpo ${candlePercent.format(displayBody)}%`);
  if (typeof rawAtr === 'number' && Number.isFinite(rawAtr)) detailParts.push(`${atrRatioFormat.format(rawAtr)}x ATR`);
  const detail = detailParts.length ? ` (${detailParts.join(' · ')})` : '';
  const thresholdText = `${candlePercent.format(threshold)}%`;
  const atrText = atrMult > 0 ? ` e ≥ ${atrRatioFormat.format(atrMult)}x ATR` : '';
  const isGreen = hasValue && (typeof availableFlag === 'boolean' || pct >= threshold);
  if (isGreen) {
    return { state: 'green', title: `${label}${detail}: piena (≥ ${thresholdText}${atrText})` };
  }
  return { state: 'red', title: `${label}${detail}: non piena (richiesti ≥ ${thresholdText}${atrText})` };
}

export function matchesTrafficLightAlertFilter(
  item,
  price,
  alertStatusKeys,
  mode,
  thresholdPct = DEFAULT_FULL_CANDLE_THRESHOLD_PCT,
  atrMultiplier = DEFAULT_FULL_CANDLE_ATR_MULTIPLIER,
) {
  if (mode === 'none') {
    return Boolean(item) && !matchesTrafficLightAlertFilter(item, null, alertStatusKeys, 'configured', thresholdPct, atrMultiplier);
  }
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
    const fullCandle = computeFullCandleTrafficLight(item, alertStatusKeys, thresholdPct, atrMultiplier);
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
    this.fullCandleAtrMultiplier = DEFAULT_FULL_CANDLE_ATR_MULTIPLIER;
    this.cachedValues = new Map();
    this.status = document.getElementById('watchlist-price-status');
    this.retry = document.getElementById('retry-ticker-prices');
    this.retry.addEventListener('click', () => this.load());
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

  setFullCandleAtrMultiplier(value) {
    const parsed = typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 10
      ? value : DEFAULT_FULL_CANDLE_ATR_MULTIPLIER;
    this.fullCandleAtrMultiplier = parsed;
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
        computeFullCandleTrafficLight(
          item,
          this.alertStatusKeys,
          this.fullCandleThresholdPct,
          this.fullCandleAtrMultiplier,
        ),
      );
    }
  }

  select(items, { pricesReady = false } = {}) {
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
      applyTrafficLight(
        candleLight,
        computeFullCandleTrafficLight(
          item,
          this.alertStatusKeys,
          this.fullCandleThresholdPct,
          this.fullCandleAtrMultiplier,
        ),
      );
      button.append(main, ext, light, thresholdLight, candleLight);
      this.cells.set(key, { main, ext, light, thresholdLight, candleLight });
    }
    this.syncExtColumn();
    if (!pricesReady) void this.load();
  }

  cachePrice(key, prices) {
    const row = prices.get(key);
    const mainTitle = row?.change_mode === 'close'
      ? 'Variazione di chiusura dell’ultima seduta regolare'
      : 'Prezzo live rispetto alla chiusura della precedente seduta di borsa';
    const extLabel = EXT_SESSION_LABELS[row?.ext_session] || 'Fuori mercato';
    const extTitle = `${extLabel} rispetto alla chiusura dell’ultima seduta regolare`;
    const main = formatChangeEntry(row?.change_pct, mainTitle);
    const ext = formatChangeEntry(row?.ext_change_pct, extTitle);
    const price = typeof row?.price === 'number' && Number.isFinite(row.price) ? row.price : null;
    const entry = { main, ext, price };
    if (main || ext || price !== null) this.cachedValues.set(key, entry);
    else this.cachedValues.delete(key);
    return entry;
  }

  /** Share one price pass between the list and the active alert filter. */
  async load(items = this.items, filterController) {
    this.controller?.abort();
    const controller = this.controller = filterController ?? new AbortController();
    const { signal } = controller;
    this.pending = true;
    this.retry.hidden = true;
    this.status.textContent = '';
    try {
      for (let offset = 0; offset < items.length; offset += TICKER_BATCH_SIZE) {
        const batchItems = items.slice(offset, offset + TICKER_BATCH_SIZE);
        const listings = batchItems.filter(item => item.exchange).map(({ ticker, exchange }) => ({ ticker, exchange }));
        if (!listings.length) continue;
        const prices = await fetchPriceBatch(listings, signal);
        if (signal.aborted) return;
        for (const item of listings) {
          const key = listingKey(item);
          const pair = this.cells.get(key);
          const { main, ext, price } = this.cachePrice(key, prices);
          applyCellEntry(pair?.main, main);
          applyCellEntry(pair?.ext, ext);
          const tickerItem = this.itemsByKey.get(key);
          applyTrafficLight(pair?.light, computeTrafficLight(tickerItem, price, this.alertStatusKeys));
          applyTrafficLight(pair?.thresholdLight, computeThresholdTrafficLight(tickerItem, price, this.alertStatusKeys));
          applyTrafficLight(
            pair?.candleLight,
            computeFullCandleTrafficLight(
              tickerItem,
              this.alertStatusKeys,
              this.fullCandleThresholdPct,
              this.fullCandleAtrMultiplier,
            ),
          );
        }
        this.syncExtColumn();
      }
      this.status.textContent = '';
    } catch {
      if (signal.aborted) return;
      if (filterController) throw error;
      this.status.textContent = 'Variazioni live non disponibili o parziali.';
      this.retry.hidden = false;
    } finally {
      if (this.controller === controller) this.pending = false;
    }
  }
}
