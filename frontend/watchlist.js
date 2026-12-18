const TICKER_BATCH_SIZE = 250;

const percent = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: 'exceptZero' });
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

/** Refresh visible ticker changes in bounded batches, preserving values while loading. */
export class WatchlistPrices {
  constructor(list) {
    this.list = list;
    this.items = [];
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

  select(items) {
    this.items = items;
    this.cells = new Map();
    for (const button of this.list.querySelectorAll('button[data-ticker]')) {
      const main = document.createElement('em');
      main.className = 'ticker-change';
      const ext = document.createElement('em');
      ext.className = 'ticker-ext-change';
      const cached = this.cachedValues.get(button.dataset.ticker);
      if (cached) {
        applyCellEntry(main, cached.main);
        applyCellEntry(ext, cached.ext);
      }
      button.append(main, ext);
      this.cells.set(button.dataset.ticker, { main, ext });
    }
    this.syncExtColumn();
    this.load();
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
        const batchTickers = batchItems.map(item => item.ticker);
        const exchanges = Object.fromEntries(
          batchItems.filter(item => item.exchange).map(item => [item.ticker, item.exchange]),
        );
        const response = await fetch('/api/ticker-prices', {
          method: 'POST', signal: controller.signal,
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify(Object.keys(exchanges).length ? { tickers: batchTickers, exchanges } : { tickers: batchTickers }),
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const payload = await response.json();
        if (controller.signal.aborted) return;
        const rowsByTicker = new Map(payload.rows.map(row => [row.ticker, row]));
        for (const ticker of batchTickers) {
          const pair = this.cells.get(ticker);
          const row = rowsByTicker.get(ticker);
          const mainTitle = row?.change_mode === 'close'
            ? 'Variazione di chiusura dell’ultima seduta regolare'
            : 'Prezzo live rispetto alla chiusura della precedente seduta di borsa';
          const extLabel = EXT_SESSION_LABELS[row?.ext_session] || 'Fuori mercato';
          const extTitle = `${extLabel} rispetto alla chiusura dell’ultima seduta regolare`;
          const main = formatChangeEntry(row?.change_pct, mainTitle);
          const ext = formatChangeEntry(row?.ext_change_pct, extTitle);
          if (main || ext) this.cachedValues.set(ticker, { main, ext });
          else this.cachedValues.delete(ticker);
          applyCellEntry(pair?.main, main);
          applyCellEntry(pair?.ext, ext);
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
