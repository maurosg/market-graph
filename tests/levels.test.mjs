import assert from 'node:assert/strict';
import test from 'node:test';
import { formatSignedAmount, formatSignedPercent, levelRows, sourceTime } from '../frontend/levels.js';

const payload = {
  position: { currency: 'USD', entry_price: '100.25', entry_quantity: 10, latest_purchase_date: '2026-10-12',
    stop_price: '90', stop_quantity: 5, stop_reached: true,
    profit_1_price: '120', profit_1_quantity: 3, profit_1_reached: true,
    profit_2_price: '140', profit_2_quantity: null },
  quote: { current_price: 110, price_source: 'live' },
  fx: { current_price: 1.25, price_source: 'last_known_quote', price_as_of: '2026-11-30T10:00:00Z' },
};

test('Decimal wire prices, per-level quantities, reached flags and USD/EUR conversion', () => {
  const rows = levelRows(payload, 'USD');
  assert.equal(rows.length, 5);
  assert.equal(rows[0].value, 1002.5);
  assert.equal(rows[0].purchaseDate, '2026-10-12');
  assert.equal(rows[1].purchaseDate, undefined);
  assert.equal(rows[0].euro, 802);
  assert.equal(rows[1].value, 450);
  assert.equal(rows[1].color, '#737b86');
  assert.match(rows[2].label, /raggiunto/);
  assert.equal(rows[3].quantity, null);
  assert.equal(rows[3].euro, null);
  assert.equal(rows[4].value, 1100);
});

test('missing FX retains USD and missing plan retains current price without quantity', () => {
  const rows = levelRows({ ...payload, fx: null }, 'USD');
  assert.equal(rows[0].value, 1002.5);
  assert.equal(rows[0].euro, null);
  const live = levelRows({ ...payload, position: null }, 'USD');
  assert.equal(live.length, 1);
  assert.equal(live[0].value, null);
});

test('mismatched currencies never overlay plan prices on a different price axis', () => {
  const rows = levelRows(payload, 'EUR');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].quantity, null);
  assert.equal(rows[0].purchaseDate, undefined);
});

test('EUR needs no FX; other currencies never pretend to be EUR', () => {
  const position = { ...payload.position, currency: 'EUR' };
  assert.equal(levelRows({ ...payload, position, fx: null }, 'EUR')[0].euro, 1002.5);
  assert.equal(levelRows({ ...payload, position: { ...position, currency: 'GBP' } }, 'GBP')[0].euro, null);
});

test('source time preserves date-only candles and handles absent and ambiguous times', () => {
  assert.match(sourceTime({ price_as_of: '2026-11-30' }), /ora non disponibile/);
  assert.match(sourceTime(payload.fx), /11:00:00 Europe\/Rome/);
  assert.match(sourceTime({ price_as_of: '2026-11-30T10:00:00' }), /non disponibili/);
  assert.match(sourceTime(null), /non disponibili/);
});

test('variations, percentages and EUR conversions leave entry empty and keep +/- signs', () => {
  const rows = levelRows(payload, 'USD');
  assert.equal(rows[0].isEntry, true);
  assert.equal(rows[0].changePct, null);
  assert.equal(rows[0].variation, null);
  assert.equal(rows[0].variationEuro, null);

  // Stop loss: (90 - 100.25) * 5 = -51.25 USD, / 1.25 = -41 EUR
  assert.equal(rows[1].isEntry, false);
  assert.ok(Math.abs(rows[1].changePct - ((90 - 100.25) / 100.25) * 100) < 1e-9);
  assert.equal(rows[1].variation, -51.25);
  assert.equal(rows[1].variationEuro, -41);

  // TP1: (120 - 100.25) * 3 = +59.25 USD, / 1.25 = +47.4 EUR
  assert.equal(rows[2].variation, 59.25);
  assert.equal(rows[2].variationEuro, 47.4);

  // TP2: no quantity -> changePct present, monetary variation null
  assert.ok(Math.abs(rows[3].changePct - ((140 - 100.25) / 100.25) * 100) < 1e-9);
  assert.equal(rows[3].variation, null);
  assert.equal(rows[3].variationEuro, null);

  // Live: (110 - 100.25) * 10 = +97.5 USD, / 1.25 = +78 EUR
  assert.equal(rows[4].variation, 97.5);
  assert.equal(rows[4].variationEuro, 78);

  assert.equal(formatSignedAmount(97.5), '+97,50');
  assert.equal(formatSignedAmount(-51.25), '-51,25');
  assert.equal(formatSignedAmount(0), '0,00');
  assert.equal(formatSignedPercent(19.7007), '+19,7%');
  assert.equal(formatSignedPercent(-10.2244), '-10,2%');
  assert.equal(formatSignedPercent(0), '0,0%');
});
