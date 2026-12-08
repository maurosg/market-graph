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

/** Refresh visible ticker changes in bounded batches, clearing closed/stale results. */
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

  select(items) {
    this.items = items;
    this.cells = new Map();
    for (const button of this.list.querySelectorAll('button[data-ticker]')) {
      const cell = document.createElement('em');
      cell.className = 'ticker-change';
      const cached = this.cachedValues.get(button.dataset.ticker);
      if (cached) {
        cell.textContent = cached.text;
        cell.dataset.direction = cached.direction;
        cell.title = cached.title;
      }
      button.append(cell);
      this.cells.set(button.dataset.ticker, cell);
    }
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
        const batchTickers = this.items.slice(offset, offset + TICKER_BATCH_SIZE).map(item => item.ticker);
        const response = await fetch('/api/ticker-prices', {
          method: 'POST', signal: controller.signal,
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ tickers: batchTickers }),
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const payload = await response.json();
        if (controller.signal.aborted) return;
        const updated = new Set();
        for (const row of payload.rows) {
          const cell = this.cells.get(row.ticker);
          if (!cell || typeof row.change_pct !== 'number' || !Number.isFinite(row.change_pct)) continue;
          const rounded = Math.abs(row.change_pct) < 0.05 ? 0 : row.change_pct;
          const entry = {
            text: percent.format(rounded === 0 ? 0 : rounded) + '%',
            direction: rounded > 0 ? 'up' : rounded < 0 ? 'down' : 'flat',
            title: 'Prezzo live rispetto alla chiusura della precedente seduta di borsa',
          };
          cell.textContent = entry.text;
          cell.dataset.direction = entry.direction;
          cell.title = entry.title;
          this.cachedValues.set(row.ticker, entry);
          updated.add(row.ticker);
        }
        for (const ticker of batchTickers) {
          if (updated.has(ticker)) continue;
          this.cachedValues.delete(ticker);
          const cell = this.cells.get(ticker);
          if (!cell) continue;
          cell.textContent = '';
          delete cell.dataset.direction;
          cell.removeAttribute('title');
        }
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
    const tickers = items.slice(start, start + TICKER_BATCH_SIZE).map(item => item.ticker);
    const response = await fetch('/api/ticker-alerts', {
      method: 'POST',
      signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({ tickers, status, mode: alert }),
    });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const payload = await response.json();
    if (!Array.isArray(payload.tickers)) throw new Error('Invalid alert matches');
    for (const ticker of payload.tickers) matches.add(ticker);
  }
  return items.filter(item => matches.has(item.ticker.trim().toUpperCase()));
}
