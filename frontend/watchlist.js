const percent = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: 'exceptZero' });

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
