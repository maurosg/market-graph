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
  setupCalculator,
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

function createCalculatorDom() {
  const makeEl = (id) => {
    const listeners = new Map();
    const classes = new Set();
    return {
      id,
      value: '',
      textContent: '',
      title: '',
      hidden: id === 'calculator-panel' || id === 'calc-note',
      disabled: false,
      dataset: {},
      style: {},
      offsetWidth: 284,
      offsetHeight: 240,
      attrs: {},
      classList: {
        toggle(name, force) {
          if (force) classes.add(name);
          else classes.delete(name);
        },
        contains(name) { return classes.has(name); },
      },
      setAttribute(name, value) { this.attrs[name] = String(value); },
      removeAttribute(name) { delete this.attrs[name]; },
      focus() {},
      getBoundingClientRect() { return { left: 10, top: 80, width: 600, height: 400 }; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        const results = [];
        for (const fn of listeners.get(type) || []) results.push(fn(event));
        return Promise.all(results);
      },
    };
  };

  const ids = [
    'calculator-toggle', 'calculator-panel', 'calculator-header', 'calculator-title',
    'calculator-close', 'calculator-reset', 'calc-max-qty', 'calc-save-stop',
    'calc-stop-delta-pct', 'calc-stop-loss-pct', 'calc-avg-rr', 'calc-note',
    'calc-entry-qty', 'calc-entry-price', 'calc-stop-price',
    'calc-tp1-qty', 'calc-tp1-price', 'calc-tp2-qty', 'calc-tp2-price',
    'calc-tp3-qty', 'calc-tp3-price',
    'calc-tp1-rr', 'calc-tp2-rr', 'calc-tp3-rr',
    'calc-tp1-delta-pct', 'calc-tp2-delta-pct', 'calc-tp3-delta-pct',
    'chart',
  ];
  const elements = new Map(ids.map(id => [id, makeEl(id)]));
  return {
    elements,
    document: {
      documentElement: { clientWidth: 1200, clientHeight: 800 },
      getElementById: id => elements.get(id) ?? null,
    },
    window: {
      addEventListener() {},
      removeEventListener() {},
    },
  };
}

test('setupCalculator binds save results to the originating ticker and preserves concurrent edits', async () => {
  const dom = createCalculatorDom();
  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  const prevFetch = globalThis.fetch;

  const planResolvers = [];
  const stopResolvers = [];
  let stopSavedCalls = 0;

  globalThis.document = dom.document;
  globalThis.window = dom.window;
  globalThis.fetch = (url) => {
    if (url === '/api/calculator-settings') {
      return Promise.resolve({ ok: true, json: async () => ({ status: 'ok', ...SETTINGS }) });
    }
    if (url === '/api/position-stop') {
      return new Promise(resolve => {
        stopResolvers.push(() => resolve({ ok: true, json: async () => ({ status: 'ok' }) }));
      });
    }
    throw new Error('Unexpected fetch: ' + url);
  };

  try {
    const chart = { setCalculatorLevels() {} };
    const calc = setupCalculator(chart, {
      onSavePlan: () => new Promise(resolve => { planResolvers.push(resolve); }),
      onStopSaved: () => { stopSavedCalls += 1; },
    });

    const itemA = { ticker: 'AAA', exchange: 'NASDAQ', currency: 'USD', tick_size: 0.01 };
    const itemB = { ticker: 'BBB', exchange: 'NYSE', currency: 'USD', tick_size: 0.01 };
    const payloadA = { position: { account: 'U1', conid: 101, currency: 'USD', quantity: 50, average_cost: 100, stop: 90 }, active_orders: [] };
    const payloadB = { position: { account: 'U1', conid: 202, currency: 'USD', quantity: 40, average_cost: 80, stop: 75 }, active_orders: [] };

    calc.select(itemA);
    calc.updatePosition(payloadA, itemA);
    await dom.elements.get('calculator-toggle').dispatch('click');
    assert.equal(dom.elements.get('calc-stop-price').value, '90');

    // Edit stop on A to 91 and start saving.
    dom.elements.get('calc-stop-price').value = '91';
    await dom.elements.get('calc-stop-price').dispatch('input');
    const savePromiseA = dom.elements.get('calc-save-stop').dispatch('click');
    assert.equal(planResolvers.length, 1);

    // Switch to B before A's save resolves.
    calc.select(itemB);
    calc.updatePosition(payloadB, itemB);
    assert.equal(dom.elements.get('calc-stop-price').value, '75');

    // Resolve A's save while B is active.
    planResolvers.shift()();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stopResolvers.length, 1);
    stopResolvers.shift()();
    await savePromiseA;

    // Close and reopen calculator on B: B must keep stop 75.00, never A's 91.
    await dom.elements.get('calculator-close').dispatch('click');
    await dom.elements.get('calculator-toggle').dispatch('click');
    assert.equal(dom.elements.get('calc-stop-price').value, '75');
    assert.equal(dom.elements.get('calc-note').textContent, '');
    assert.equal(stopSavedCalls, 0);

    // Concurrent edit on the same ticker (B): edit 76 -> save -> edit 77 before save resolves.
    dom.elements.get('calc-stop-price').value = '76';
    await dom.elements.get('calc-stop-price').dispatch('input');
    const savePromiseB = dom.elements.get('calc-save-stop').dispatch('click');
    dom.elements.get('calc-stop-price').value = '77';
    await dom.elements.get('calc-stop-price').dispatch('input');

    planResolvers.shift()();
    await new Promise(resolve => setImmediate(resolve));
    stopResolvers.shift()();
    await savePromiseB;

    // A late position reload for B must not clobber the user's in-progress edit (77).
    calc.updatePosition(payloadB, itemB);
    assert.equal(dom.elements.get('calc-stop-price').value, '77');
    assert.equal(stopSavedCalls, 1);
  } finally {
    globalThis.document = prevDocument;
    globalThis.window = prevWindow;
    globalThis.fetch = prevFetch;
  }
});
