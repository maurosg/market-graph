import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildCalculatorChartLevels,
  computeCalculatorMetrics,
  computePriceDeltaPct,
  deserializeCalculatorPlan,
  extractPositionPlan,
  roundPriceForTick,
  serializeCalculatorPlan,
} from '../frontend/calculator.js';

const SETTINGS = {
  portfolio_value_eur: 20000,
  portfolio_value_usd: 25000,
  max_risk_fraction: 0.02,
  target_risk_reward: 2.0,
};

test('extractPositionPlan prefills entry, stop and up to 3 active SELL LMT orders sorted by price', () => {
  const payload = {
    position: { currency: 'USD', average_cost: 100, quantity: 50, stop: 92 },
    active_orders: [
      { id: 4, side: 'SELL', type: 'LMT', limit: 130, remaining: 10 },
      { id: 1, side: 'BUY', type: 'LMT', limit: 95, remaining: 20 },
      { id: 2, side: 'SELL', type: 'LMT', limit: 112, remaining: 20 },
      { id: 3, side: 'SELL', type: 'LMT', limit: 120, remaining: 15 },
      { id: 5, side: 'SELL', type: 'LMT', limit: 140, remaining: 5 },
    ],
  };
  const plan = extractPositionPlan(payload, 'USD');
  assert.equal(plan.entryPrice, 100);
  assert.equal(plan.entryQty, 50);
  assert.equal(plan.stopPrice, 92);
  assert.deepEqual(plan.tps, [
    { price: 112, qty: 20 },
    { price: 120, qty: 15 },
    { price: 130, qty: 10 },
  ]);
});

test('computeCalculatorMetrics calculates portfolio stop loss %, per-TP RR, weighted RR and threshold flags', () => {
  const plan = {
    entryPrice: 100,
    entryQty: 50,
    stopPrice: 92, // risk = 8, loss = 400 / 25000 = 1.6% <= 2%
    tps: [
      { price: 112, qty: 20 }, // RR 1.5 (< 2.0)
      { price: 120, qty: 20 }, // RR 2.5 (>= 2.0)
      { price: 132, qty: 10 }, // RR 4.0 (>= 2.0)
    ],
  };
  const metrics = computeCalculatorMetrics(plan, SETTINGS, 'USD');
  assert.equal(metrics.lossFraction, 400 / 25000);
  assert.equal(metrics.riskWithinLimit, true);
  assert.equal(metrics.recommendedQty, 62); // floor(25000 * 0.02 / 8) = 62
  assert.deepEqual(metrics.targetRrs, [1.5, 2.5, 4]);
  assert.deepEqual(metrics.targetMeets, [false, true, true]);
  // Weighted RR: (12*20 + 20*20 + 32*10) / 50 / 8 = 960 / 400 = 2.4
  assert.equal(metrics.weightedRr, 2.4);
  assert.equal(metrics.rrMeetsTarget, true);
});

test('computeCalculatorMetrics flags stop loss over limit and handles stop >= entry safely', () => {
  const overLimit = computeCalculatorMetrics(
    { entryPrice: 100, entryQty: 100, stopPrice: 92, tps: [{ price: 108, qty: 100 }, {}, {}] },
    SETTINGS,
    'USD',
  );
  assert.equal(overLimit.riskWithinLimit, false); // 800 / 25000 = 3.2% > 2%
  assert.equal(overLimit.rrMeetsTarget, false); // RR 1.0 < 2.0

  const invalidStop = computeCalculatorMetrics(
    { entryPrice: 100, entryQty: 50, stopPrice: 105, tps: [{ price: 120, qty: 50 }, {}, {}] },
    SETTINGS,
    'USD',
  );
  assert.equal(invalidStop.risk, null);
  assert.equal(invalidStop.lossFraction, null);
  assert.equal(invalidStop.weightedRr, null);
  assert.deepEqual(invalidStop.targetRrs, [null, null, null]);
});

test('buildCalculatorChartLevels emits thick calculator lines only for positive prices', () => {
  const plan = {
    entryPrice: 100,
    entryQty: 50,
    stopPrice: 92,
    tps: [{ price: 120, qty: 25 }, { price: null, qty: null }, { price: 132, qty: 25 }],
  };
  const metrics = computeCalculatorMetrics(plan, SETTINGS, 'USD');
  const levels = buildCalculatorChartLevels(plan, metrics);
  assert.deepEqual(levels.map(l => [l.id, l.kind, l.price]), [
    ['entry', 'calc_entry', 100],
    ['stop', 'calc_stop', 92],
    ['tp1', 'calc_target', 120],
    ['tp3', 'calc_target', 132],
  ]);
});

test('roundPriceForTick snaps dragged prices to tick_size or 2 decimals', () => {
  assert.equal(roundPriceForTick(123.456, 0.01), 123.46);
  assert.equal(roundPriceForTick(12.347, 0.005), 12.345);
  assert.equal(roundPriceForTick(99.994, null), 99.99);
});

test('extractPositionPlan falls back to quote current_price when no open position exists', () => {
  const fromLive = extractPositionPlan({ position: null, quote: { current_price: 42.75, price_source: 'live' } }, 'USD');
  assert.equal(fromLive.entryPrice, 42.75);
  assert.equal(fromLive.entryQty, null);
  assert.equal(fromLive.stopPrice, null);

  const fromClose = extractPositionPlan({ position: null, quote: { current_price: 18.5, price_source: 'daily_close' } }, 'EUR');
  assert.equal(fromClose.entryPrice, 18.5);
});

test('computePriceDeltaPct and calculator metrics expose SL and TP percentage changes vs entry', () => {
  assert.equal(computePriceDeltaPct(92, 100), -8);
  assert.equal(computePriceDeltaPct(115, 100), 15);
  assert.equal(computePriceDeltaPct(null, 100), null);
  assert.equal(computePriceDeltaPct(100, null), null);

  const metrics = computeCalculatorMetrics(
    { entryPrice: 100, entryQty: 50, stopPrice: 92, tps: [{ price: 112, qty: 20 }, { price: 125, qty: 30 }, {}] },
    SETTINGS,
    'USD',
  );
  assert.equal(metrics.stopDeltaPct, -8);
  assert.deepEqual(metrics.targetDeltaPcts, [12, 25, null]);
});

test('serializeCalculatorPlan and deserializeCalculatorPlan round-trip server chart_config payload', () => {
  const plan = {
    entryPrice: 100.5,
    entryQty: 40,
    stopPrice: 94.2,
    tps: [{ price: 115, qty: 20 }, { price: 125, qty: 20 }, { price: null, qty: null }],
  };
  const wire = serializeCalculatorPlan(plan);
  assert.deepEqual(wire, {
    entry_price: 100.5,
    entry_qty: 40,
    stop_price: 94.2,
    tps: [{ price: 115, qty: 20 }, { price: 125, qty: 20 }, { price: null, qty: null }],
  });
  assert.deepEqual(deserializeCalculatorPlan(wire), plan);
  assert.equal(deserializeCalculatorPlan(serializeCalculatorPlan({ tps: [] })), null);
});
