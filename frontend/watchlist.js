const percent = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: 'exceptZero' });
const collator = new Intl.Collator('it');

export const ALL_BROKERS = '__all__';
const PURCHASED_STATUS = 'acquistato';
const BROKER_MARKET_SEPARATOR = '::';
const MARKET_ORDER = { EU: 0, USA: 1, Altro: 2 };
const EU_SUFFIXES = ['.MI', '.DE', '.L', '.PA', '.AS', '.BR', '.MC', '.SW', '.VI', '.CO', '.ST', '.OL', '.HE', '.LS', '.IR', '.F', '.WA', '.AT'];
const EU_CURRENCIES = new Set(['EUR', 'GBP', 'GBX', 'CHF', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF']);

export const isPurchasedStatus = status => String(status || '').trim().toLowerCase() === PURCHASED_STATUS;

export function tickerMarket(item) {
  const explicit = String(item?.market || '').trim().toUpperCase();
  if (explicit === 'EU' || explicit === 'USA') return explicit;
  const symbol = String(item?.ticker || '').trim().toUpperCase();
  if (EU_SUFFIXES.some(suffix => symbol.endsWith(suffix))) return 'EU';
  const currency = String(item?.currency || '').trim().toUpperCase();
  if (EU_CURRENCIES.has(currency)) return 'EU';
  if (currency === 'USD') return 'USA';
  return 'Altro';
}

export function brokerMarketKey(broker, market) {
  return broker + BROKER_MARKET_SEPARATOR + market;
}

export function buildBrokerMarketOptions(items) {
  const seen = new Map();
  for (const item of items) {
    if (!isPurchasedStatus(item.status)) continue;
    const market = tickerMarket(item);
    for (const rawBroker of item.brokers || []) {
      const broker = String(rawBroker || '').trim();
      if (!broker) continue;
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
  return tickerMarket(item) === selectedMarket &&
    (item.brokers || []).some(name => String(name || '').trim().toLowerCase() === selectedBroker);
}

/** Refresh visible ticker changes in bounded batches, clearing closed/stale results. */
export class WatchlistPrices {
  constructor(list) {
    this.list = list;
    this.items = [];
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
    for (const cell of this.cells?.values() || []) {
      cell.textContent = '';
      cell.removeAttribute('title');
    }
    this.status.textContent = this.items.length ? 'Caricamento variazioni…' : '';
    try {
      for (let offset = 0; offset < this.items.length; offset += 250) {
        const response = await fetch('/api/ticker-prices', {
          method: 'POST', signal: controller.signal,
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ tickers: this.items.slice(offset, offset + 250).map(item => item.ticker) }),
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const payload = await response.json();
        if (controller.signal.aborted) return;
        for (const row of payload.rows) {
          const cell = this.cells.get(row.ticker);
          if (!cell || typeof row.change_pct !== 'number' || !Number.isFinite(row.change_pct)) continue;
          const rounded = Math.abs(row.change_pct) < 0.05 ? 0 : row.change_pct;
          cell.textContent = percent.format(rounded === 0 ? 0 : rounded) + '%';
          cell.dataset.direction = rounded > 0 ? 'up' : rounded < 0 ? 'down' : 'flat';
          cell.title = 'Prezzo live rispetto alla chiusura della precedente seduta di borsa';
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
