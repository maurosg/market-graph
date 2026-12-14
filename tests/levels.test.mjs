import assert from 'node:assert/strict';
import test from 'node:test';
import { formatSignedAmount, formatSignedPercent, levelRows, sourceTime } from '../frontend/levels.js';

const payload = {
  position: {
    currency: 'USD',
    average_cost: '100.25',
    quantity: '7',
    latest_purchase_date: '2026-10-12',
    stop: '90',
  },
  active_orders: [
    { id: '1', side: 'BUY', type: 'LMT', remaining: '5', limit: '95', price: '95' },
    { id: '2', side: 'SELL', type: 'LMT', remaining: '2', limit: '120', price: '120' },
    { id: '3', side: 'SELL', type: 'LMT', remaining: '2', limit: '130', price: '130' },
    { id: '4', side: 'SELL', type: 'LMT', remaining: '2', limit: '140', price: '140' },
    { id: '5', side: 'SELL', type: 'LMT', remaining: '1', limit: '150', price: '150' },
  ],
  executed_sells: [
    { id: 'e1', date: '2026-10-15', price: '115', quantity: '3', source: 'flex' },
  ],
  quote: { current_price: 110, price_source: 'live' },
  fx: { current_price: 1.25, price_source: 'last_known_quote', price_as_of: '2026-11-30T10:00:00Z' },
};

test('Market Position renders Live, entry, stop, all BUY/SELL active orders (>3, no TP labels) and post-purchase sells', () => {
  const rows = levelRows(payload, 'USD');
  // Live + Entry + Stop + 5 active orders + 1 executed sell = 9 rows (no separate Live residua)
  assert.equal(rows.length, 9);
  assert.equal(rows[0].label, 'Live');
  assert.equal(rows[0].quantity, 7);
  assert.equal(rows[0].value, 770);
  assert.equal(rows[0].euro, 616);

  // Entry
  assert.equal(rows[1].label, 'Acquisto');
  assert.equal(rows[1].value, 701.75);
  assert.equal(rows[1].purchaseDate, '2026-10-12');
  assert.equal(rows[1].euro, 561.4);

  // Stop
  assert.equal(rows[2].label, 'Stop loss');
  assert.equal(rows[2].quantity, 7);
  assert.equal(rows[2].value, 630);
  assert.equal(rows[2].purchaseDate, undefined);

  // Active BUY order
  assert.equal(rows[3].label, 'BUY LMT');
  assert.equal(rows[3].kind, 'buy_order');
  assert.equal(rows[3].quantity, 5);
  assert.equal(rows[3].price, 95);

  // 4 Active SELL orders (> 3, no TP1/TP2/TP3 naming)
  for (let idx = 4; idx <= 7; idx++) {
    assert.equal(rows[idx].label, 'SELL LMT');
    assert.equal(rows[idx].kind, 'target');
    assert.doesNotMatch(rows[idx].label, /TP/);
  }
  assert.equal(rows[7].price, 150);

  // Executed sell after latest purchase date
  assert.equal(rows[8].label, 'Vendita · 2026-10-15');
  assert.equal(rows[8].kind, 'reached');
  assert.equal(rows[8].color, '#737b86');
  assert.equal(rows[8].price, 115);
  assert.equal(rows[8].quantity, 3);
});

test('missing FX retains USD and missing position retains current price without quantity', () => {
  const rows = levelRows({ ...payload, fx: null }, 'USD');
  assert.equal(rows[1].value, 701.75);
  assert.equal(rows[1].euro, null);
  const live = levelRows({ ...payload, position: null, active_orders: [], executed_sells: [] }, 'USD');
  assert.equal(live.length, 1);
  assert.equal(live[0].value, null);
});

test('mismatched currencies never overlay position prices on a different price axis', () => {
  const rows = levelRows(payload, 'EUR');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].quantity, null);
  assert.equal(rows[0].purchaseDate, undefined);
});

test('EUR needs no FX; other currencies never pretend to be EUR', () => {
  const position = { ...payload.position, currency: 'EUR' };
  assert.equal(levelRows({ ...payload, position, fx: null }, 'EUR')[1].euro, 701.75);
  assert.equal(levelRows({ ...payload, position: { ...position, currency: 'GBP' } }, 'GBP')[1].euro, null);
});

test('source time preserves date-only candles and handles absent and ambiguous times', () => {
  assert.match(sourceTime({ price_as_of: '2026-11-30' }), /ora non disponibile/);
  assert.match(sourceTime(payload.fx), /11:00:00 Europe\/Rome/);
  assert.match(sourceTime({ price_as_of: '2026-11-30T10:00:00' }), /non disponibili/);
  assert.match(sourceTime(null), /non disponibili/);
});

test('variations, percentages and EUR conversions leave entry empty and keep +/- signs', () => {
  const rows = levelRows(payload, 'USD');
  // Live: (110 - 100.25) * 7 = +68.25 USD, / 1.25 = +54.6 EUR
  assert.equal(rows[0].variation, 68.25);
  assert.equal(rows[0].variationEuro, 54.6);

  // Entry
  assert.equal(rows[1].isEntry, true);
  assert.equal(rows[1].changePct, null);
  assert.equal(rows[1].variation, null);
  assert.equal(rows[1].variationEuro, null);

  // Stop loss: (90 - 100.25) * 7 = -71.75 USD, / 1.25 = -57.4 EUR
  assert.equal(rows[2].isEntry, false);
  assert.ok(Math.abs(rows[2].changePct - ((90 - 100.25) / 100.25) * 100) < 1e-9);
  assert.equal(rows[2].variation, -71.75);
  assert.equal(rows[2].variationEuro, -57.4);

  // Active SELL LMT @ 120, qty 2: (120 - 100.25) * 2 = +39.5 USD
  assert.equal(rows[4].variation, 39.5);
  assert.equal(rows[4].variationEuro, 31.6);

  assert.equal(formatSignedAmount(97.5), '+97,50');
  assert.equal(formatSignedAmount(-51.25), '-51,25');
  assert.equal(formatSignedAmount(0), '0,00');
  assert.equal(formatSignedPercent(19.7007), '+19,7%');
  assert.equal(formatSignedPercent(-10.2244), '-10,2%');
  assert.equal(formatSignedPercent(0), '0,0%');
});
