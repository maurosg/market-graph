import { listingKey } from './listing.js';
const byId = id => document.getElementById(id);
const number = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 10 });
const amount = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signedAmount = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: 'exceptZero' });
const signedPercent = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: 'exceptZero' });
const dateTime = new Intl.DateTimeFormat('it-IT', {
  dateStyle: 'short', timeStyle: 'medium', timeZone: 'Europe/Rome',
});
const sources = { live: 'Live', daily_close: 'Chiusura giornaliera', last_known_quote: 'Ultima quotazione' };
const spreadPercent = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 4 });
const sessions = { early: 'EARLY', overnight: 'Overnight', pre_market: 'Pre-market', after_hours: 'After-hours' };
const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
export const formatSignedAmount = value => signedAmount.format(Math.abs(value) < 0.005 ? 0 : value);
export const formatSignedPercent = value => signedPercent.format(Math.abs(value) < 0.05 ? 0 : value) + '%';

/** Format the source time without inventing a clock time for daily candles. */
export function sourceTime(snapshot) {
  const value = snapshot?.price_as_of;
  if (!value) return 'data/ora non disponibili';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value + ' · ora non disponibile';
  // Only timestamps with an explicit offset have an unambiguous clock time.
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(value)) return 'data/ora non disponibili';
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? dateTime.format(parsed) + ' Europe/Rome' : 'data/ora non disponibili';
}

/** Build presentation rows from Market Position holdings, active IBKR orders and post-purchase sells. */
export function levelRows(payload, currency) {
  const pos = payload.position;
  const hasMatchingPosition = Boolean(pos && pos.currency === currency);
  const rows = [];
  const entryPrice = hasMatchingPosition && positive(Number(pos.average_cost))
    ? Number(pos.average_cost)
    : null;
  const entryQuantity = hasMatchingPosition && positive(Number(pos.quantity))
    ? Number(pos.quantity)
    : null;
  const quote = payload.quote;
  if (positive(quote?.current_price)) {
    const liveLabel = sources[quote.price_source] || 'Prezzo corrente';
    rows.push({
      label: liveLabel, price: quote.current_price,
      quantity: entryQuantity,
      color: '#8044af', live: true, kind: 'live', isEntry: false,
    });
  }
  if (hasMatchingPosition) {
    if (entryPrice !== null) {
      rows.push({
        label: 'Acquisto', price: entryPrice,
        quantity: entryQuantity, color: '#2166b1',
        kind: 'entry', isEntry: true,
        ...(pos.latest_purchase_date ? { purchaseDate: pos.latest_purchase_date } : {}),
      });
    }
    const stopPrice = Number(pos.stop);
    if (positive(stopPrice)) {
      rows.push({
        label: 'Stop loss', price: stopPrice,
        quantity: entryQuantity, color: '#bd3345',
        kind: 'stop', isEntry: false,
      });
    }
    for (const order of payload.active_orders ?? []) {
      const price = positive(Number(order.price)) ? Number(order.price)
        : positive(Number(order.limit)) ? Number(order.limit)
        : positive(Number(order.trigger)) ? Number(order.trigger) : null;
      if (price === null) continue;
      const side = String(order.side || '').toUpperCase();
      const orderType = String(order.type || '').toUpperCase();
      const isBuy = side === 'BUY' || side === 'BOT';
      const qty = positive(Number(order.remaining)) ? Number(order.remaining)
        : positive(Number(order.quantity)) ? Number(order.quantity) : null;
      const label = [isBuy ? 'BUY' : 'SELL', orderType].filter(Boolean).join(' ');
      rows.push({
        label, price,
        quantity: qty,
        color: isBuy ? '#0284c7' : '#008477',
        kind: isBuy ? 'buy_order' : 'target',
        isEntry: false,
      });
    }
    for (const sell of payload.executed_sells ?? []) {
      const price = positive(Number(sell.price)) ? Number(sell.price) : null;
      if (price === null) continue;
      const qty = positive(Number(sell.quantity)) ? Number(sell.quantity) : null;
      const sellDate = String(sell.date || '').trim();
      rows.push({
        label: sellDate ? 'Vendita · ' + sellDate : 'Vendita eseguita',
        price,
        quantity: qty,
        color: '#737b86',
        kind: 'reached',
        isEntry: false,
      });
    }
  }
  const fx = payload.fx;
  const rate = positive(fx?.current_price) ? fx.current_price : null;
  return rows.map(row => {
    const value = row.quantity === null ? null : row.price * row.quantity;
    const euro = currency === 'EUR' ? value : currency === 'USD' && rate && value !== null ? value / rate : null;
    const changePct = row.isEntry || entryPrice === null ? null : ((row.price - entryPrice) / entryPrice) * 100;
    const variation = row.isEntry || entryPrice === null || row.quantity === null
      ? null
      : (row.price - entryPrice) * row.quantity;
    const variationEuro = variation === null
      ? null
      : currency === 'EUR' ? variation : currency === 'USD' && rate ? variation / rate : null;
    return { ...row, value, euro, changePct, variation, variationEuro };
  });
}

/** Convert active Journal prices into dated chart overlays. */
export function noteAlertLevels(alerts) {
  if (!alerts?.date) return [];
  return [
    { kind: 'alert_pull_back', label: 'Pullback', price: alerts.alert_pull_back, startDate: alerts.date },
    { kind: 'alert_breakout', label: 'Breakout', price: alerts.alert_breakout, startDate: alerts.date },
  ].filter(level => positive(level.price));
}

/** Format the two sides and midpoint-based spread of an unexpired IBKR quote. */
export function bidAskOverlay(quote, currency, now = Date.now()) {
  const book = quote?.ibkr?.book;
  const expiresAt = Date.parse(book?.expires_at);
  if (!book || !Number.isFinite(expiresAt) || expiresAt <= now
      || !positive(book.bid) || !positive(book.ask) || book.ask < book.bid) return null;
  const spread = book.ask - book.bid;
  const spreadPct = spread / (book.bid / 2 + book.ask / 2) * 100;
  const levels = [['bid', 'Bid'], ['ask', 'Ask']].map(([kind, label]) => {
    const size = book[kind + '_size'];
    return {
      kind, label, price: book[kind],
      detail: Number.isFinite(size) && size >= 0 ? '× ' + number.format(size) : '',
    };
  });
  return {
    levels, expiresAt,
    summary: 'Spread IBKR ' + number.format(spread) + ' ' + currency
      + ' (' + spreadPercent.format(spreadPct) + '%) · ' + sourceTime(quote),
  };
}

/** Own read-only overlay loading, cancellation, visible-page refresh and controls. */
export class PositionLevels {
  constructor(chart, { onQuoteUpdate, onPositionUpdate } = {}) {
    this.chart = chart;
    this.onQuoteUpdate = onQuoteUpdate;
    this.onPositionUpdate = onPositionUpdate;
    this.lastPayload = null;
    this.visible = true;
    this.rows = [];
    this.noteAlerts = [];
    this.bidAskVisible = false;
    this.bidAskButton = byId('toggle-bid-ask');
    this.bidAskButton.addEventListener('click', () => {
      this.bidAskVisible = !this.bidAskVisible;
      this.updateChart();
    });
    byId('toggle-levels').addEventListener('click', () => {
      this.visible = !this.visible;
      byId('toggle-levels').setAttribute('aria-pressed', String(this.visible));
      this.updateChart();
    });
    byId('fit-levels').addEventListener('click', () => chart.fitLevels());
    byId('refresh-levels').addEventListener('click', () => this.load());
    setInterval(() => {
      if (!document.hidden && !this.pending) this.load();
    }, 60_000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !this.pending) this.load();
    });
  }

  select(item) {
    if (listingKey(this.item) === listingKey(item) && this.item?.currency === item?.currency) return;
    this.controller?.abort();
    this.item = item;
    this.lastPayload = null;
    this.rows = [];
    this.noteAlerts = [];
    this.bidAsk = null;
    this.onPositionUpdate?.(null, item);
    this.updateChart();
    byId('levels-summary').replaceChildren();
    byId('fx-status').textContent = '';
    byId('levels-status').textContent = '';
    this.load();
  }

  updateChart() {
    const chartRows = [...this.rows.filter(row => row.chartOverlay !== false), ...this.noteAlerts];
    clearTimeout(this.bidAskExpiry);
    const book = this.bidAsk?.expiresAt > Date.now() ? this.bidAsk : null;
    const showBook = Boolean(book && this.bidAskVisible);
    this.bidAskButton.disabled = !book;
    this.bidAskButton.setAttribute('aria-pressed', String(showBook));
    this.bidAskButton.title = book ? 'Mostra o nascondi Bid/Ask IBKR' : 'Bid/Ask IBKR non disponibile';
    byId('bid-ask-status').textContent = showBook ? book.summary : '';
    this.chart.setLevels(chartRows, this.visible, showBook ? book.levels : []);
    byId('fit-levels').disabled = (!this.visible || !chartRows.length) && !showBook;
    if (book) this.bidAskExpiry = setTimeout(() => this.updateChart(), Math.max(0, book.expiresAt - Date.now()));
  }

  async load() {
    this.controller?.abort();
    if (!this.item) {
      byId('refresh-levels').disabled = true;
      return;
    }
    const controller = this.controller = new AbortController();
    this.pending = true;
    byId('refresh-levels').disabled = true;
    byId('levels-status').textContent = 'Caricamento livelli e prezzo live…';
    const item = this.item;
    try {
      const params = new URLSearchParams({ ticker: item.ticker });
      if (item.exchange) params.set('exchange', item.exchange);
      const response = await fetch('/api/levels?' + params, {
        signal: controller.signal, headers: { Accept: 'application/json' },
      });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const payload = await response.json();
      if (controller.signal.aborted) return;
      this.lastPayload = payload;
      this.rows = levelRows(payload, item.currency);
      this.noteAlerts = noteAlertLevels(payload.note_alert_levels);
      this.bidAsk = bidAskOverlay(payload.quote, item.currency);
      this.render(payload, item);
      this.onQuoteUpdate?.(payload.quote, item);
      this.onPositionUpdate?.(payload, item);
    } catch {
      if (controller.signal.aborted) return;
      this.rows = [];
      this.noteAlerts = [];
      this.bidAsk = null;
      byId('levels-summary').replaceChildren();
      byId('fx-status').textContent = '';
      byId('levels-status').textContent = 'Livelli e prezzo live non disponibili. Usa Aggiorna livelli e live per riprovare.';
    } finally {
      if (!controller.signal.aborted) {
        this.pending = false;
        byId('refresh-levels').disabled = false;
        this.updateChart();
      }
    }
  }

  render(payload, item) {
    const messages = [];
    if (payload.position_status !== 'ok') messages.push('Market Position non disponibile.');
    else if (!payload.position) messages.push('Nessuna posizione attiva.');
    else if (payload.position.currency !== item.currency) messages.push('Valuta Market Position diversa dal grafico: livelli non visualizzati.');
    else if (!this.rows.some(row => !row.live)) messages.push('Nessun livello configurato in Market Position.');
    if (payload.note_alerts_status === 'unavailable') messages.push('Allarmi del diario non disponibili.');
    const quote = payload.quote;
    if (!positive(quote?.current_price)) messages.push('Prezzo live non disponibile.');
    else {
      messages.push((sources[quote.price_source] || 'Prezzo corrente') + ': ' + sourceTime(quote) + '.');
      if (quote.data_status === 'partial') messages.push('Dati prezzo parziali.');
    }
    if (sessions[quote?.live_session]) messages.push(sessions[quote.live_session] + '.');
    for (const [side, label] of [['bid', 'Bid'], ['ask', 'Ask']]) {
      if (!positive(quote?.[side])) continue;
      const size = quote[side + '_size'];
      messages.push(label + ' ' + number.format(quote[side]) + ' ' + item.currency
        + (positive(size) ? ' · Qtà ' + number.format(size) : '') + '.');
    }
    if (positive(quote?.last_size)) messages.push('Qtà ultimo scambio ' + number.format(quote.last_size) + '.');
    byId('levels-status').textContent = messages.join(' ');
    const fx = payload.fx;
    byId('fx-status').textContent = item.currency === 'USD'
      ? positive(fx?.current_price)
        ? 'Cambio EUR/USD: ' + number.format(fx.current_price) + ' · Aggiornato: ' + sourceTime(fx)
          + (sources[fx.price_source] ? ' (' + sources[fx.price_source] + ')' : '')
          + (fx.data_status === 'partial' ? ' · dati parziali' : '')
        : 'Cambio EUR/USD non disponibile: controvalori in euro non calcolabili.'
      : item.currency !== 'EUR' ? 'Conversione EUR disponibile solo per titoli EUR e USD.' : '';
    const table = document.createElement('table');
    table.setAttribute('aria-label', 'Prezzi, quantità, controvalori e variazioni dei livelli');
    const head = table.createTHead().insertRow();
    const headers = [
      'Livello', 'Prezzo ' + item.currency, 'Qtà', 'Valore ' + item.currency,
      ...(item.currency === 'EUR' ? [] : ['Valore EUR']),
      'Var %', 'Variazione ' + item.currency,
      ...(item.currency === 'EUR' ? [] : ['Variazione EUR']),
    ];
    for (const label of headers) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.textContent = label;
      head.append(th);
    }
    const body = table.createTBody();
    for (const row of this.rows) {
      const tr = body.insertRow();
      tr.style.color = 'var(--level-' + row.kind + ', ' + row.color + ')';
      const cells = [
        row.label, number.format(row.price),
        row.quantity === null ? '—' : number.format(row.quantity),
        row.value === null ? '—' : amount.format(row.value),
      ];
      if (item.currency !== 'EUR') cells.push(row.euro === null ? '—' : amount.format(row.euro));
      cells.push(
        row.isEntry ? '' : row.changePct === null ? '—' : formatSignedPercent(row.changePct),
        row.isEntry ? '' : row.variation === null ? '—' : formatSignedAmount(row.variation),
      );
      if (item.currency !== 'EUR') {
        cells.push(row.isEntry ? '' : row.variationEuro === null ? '—' : formatSignedAmount(row.variationEuro));
      }
      for (const text of cells) tr.insertCell().textContent = text;
      if (row.live) tr.title = 'Controvalore indicativo sulla quantità attuale in Market Position';
    }
    byId('levels-summary').replaceChildren(...(this.rows.length ? [table] : []));
  }
}
