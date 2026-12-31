import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ALL_OPEN_UTC,
  NO_OPEN_UTC,
  WatchlistPrices,
  buildOpenUtcOptions,
  computeFullCandleTrafficLight,
  matchesOpenUtcFilter,
  matchesTrafficLightAlertFilter,
} from '../frontend/watchlist.js';

test('WatchlistPrices keeps previous changes visible while refreshing, omits loading text and restores cached values across filter changes', async () => {
  const status = { textContent: '' };
  const retry = { hidden: true, addEventListener() {} };
  const makeCell = () => ({
    className: '',
    textContent: '',
    dataset: {},
    title: '',
    setAttribute(name, value) { this[name] = String(value); },
    removeAttribute(name) { if (name === 'title') this.title = ''; },
  });
  const makeButton = listing => ({
    dataset: { listing },
    children: [],
    append(...children) { this.children.push(...children); },
  });

  let buttons = [makeButton('DAN@MIL'), makeButton('DAN@NYSE')];
  const list = { dataset: {}, querySelectorAll: () => buttons };

  const prevDocument = globalThis.document;
  const prevFetch = globalThis.fetch;
  const prevSetInterval = globalThis.setInterval;
  const resolvers = [];

  globalThis.setInterval = () => 0;
  globalThis.document = {
    hidden: false,
    getElementById: id => (id === 'watchlist-price-status' ? status : retry),
    createElement: () => makeCell(),
    addEventListener() {},
  };
  globalThis.fetch = () => new Promise(resolve => {
    resolvers.push(rows => resolve({ ok: true, json: async () => ({ rows }) }));
  });

  try {
    const prices = new WatchlistPrices(list);
    prices.select([{ ticker: 'DAN', exchange: 'MIL' }, { ticker: 'DAN', exchange: 'NYSE' }]);
    assert.equal(status.textContent, '');
    const indicators = buttons[0].children.slice(2);
    assert.deepEqual(indicators.map(cell => cell.className), [
      'ticker-traffic-light ticker-traffic-light-poc',
      'ticker-traffic-light ticker-traffic-light-threshold',
      'ticker-traffic-light ticker-traffic-light-candle',
    ]);
    assert.ok(indicators.every(cell => cell['aria-hidden'] === 'true' && cell.hidden));

    resolvers.shift()([
      { ticker: 'DAN', exchange: 'MIL', change_pct: 1.5, change_mode: 'close' },
      { ticker: 'DAN', exchange: 'NYSE', change_pct: -0.4, change_mode: 'close', ext_change_pct: 0.6, ext_session: 'after_hours' },
    ]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(buttons[0].children[0].textContent, '+1,5%');
    assert.equal(buttons[0].children[1].textContent, '');
    assert.equal(buttons[1].children[0].textContent, '-0,4%');
    assert.equal(buttons[1].children[1].textContent, '+0,6%');
    assert.equal(list.dataset.hasExt, 'true');

    // Refreshing must keep existing percentages visible and never show loading text.
    const refreshPromise = prices.load();
    assert.equal(status.textContent, '');
    assert.equal(buttons[0].children[0].textContent, '+1,5%');
    assert.equal(buttons[1].children[0].textContent, '-0,4%');
    assert.equal(buttons[1].children[1].textContent, '+0,6%');

    // New batch replaces DAN@MIL in place, clears DAN@NYSE, and hides Ext column when no ticker has ext data.
    resolvers.shift()([{ ticker: 'DAN', exchange: 'MIL', change_pct: 2.3, change_mode: 'live' }]);
    await refreshPromise;
    assert.equal(buttons[0].children[0].textContent, '+2,3%');
    assert.equal(buttons[1].children[0].textContent, '');
    assert.equal(buttons[1].children[1].textContent, '');
    assert.equal(list.dataset.hasExt, undefined);

    // Rebuilding DOM on filter change restores cached values immediately while fetching.
    buttons = [makeButton('DAN@MIL')];
    prices.select([{ ticker: 'DAN', exchange: 'MIL' }]);
    assert.equal(status.textContent, '');
    assert.equal(buttons[0].children[0].textContent, '+2,3%');
    resolvers.shift()([{ ticker: 'DAN', exchange: 'MIL', change_pct: 2.8 }]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(buttons[0].children[0].textContent, '+2,8%');
  } finally {
    globalThis.document = prevDocument;
    globalThis.fetch = prevFetch;
    globalThis.setInterval = prevSetInterval;
  }
});

test('computeFullCandleTrafficLight and alert filter handle empty, green and red states for D and W candles', () => {
  const alertStatuses = new Set(['analisi']);

  const inactive = {
    latest_note_status: 'Watchlist',
    latest_note_full_candle: 'D',
    daily_close_position_pct: 95,
    daily_full_candle_available: true,
  };
  assert.equal(computeFullCandleTrafficLight(inactive, alertStatuses, 80, 1.0), null);

  const unconfigured = { latest_note_status: 'Analisi', latest_note_full_candle: '' };
  assert.equal(computeFullCandleTrafficLight(unconfigured, alertStatuses, 80, 1.0).state, 'empty');
  assert.equal(matchesTrafficLightAlertFilter(unconfigured, 100, alertStatuses, 'configured', 80, 1.0), false);
  assert.equal(matchesTrafficLightAlertFilter(unconfigured, null, alertStatuses, 'none', 80, 1.0), true);

  const noNotes = { latest_note_status: '' };
  assert.equal(matchesTrafficLightAlertFilter(noNotes, null, alertStatuses, 'configured', 80, 1.0), false);
  assert.equal(matchesTrafficLightAlertFilter(noNotes, null, alertStatuses, 'none', 80, 1.0), true);

  const dashValue = { latest_note_status: 'Analisi', latest_note_full_candle: '-' };
  assert.equal(computeFullCandleTrafficLight(dashValue, alertStatuses, 80, 1.0).state, 'empty');

  const missingData = {
    latest_note_status: 'Analisi',
    latest_note_full_candle: 'D',
    daily_close_position_pct: null,
    daily_full_candle_available: false,
  };
  assert.equal(computeFullCandleTrafficLight(missingData, alertStatuses, 80, 1.0).state, 'empty');

  const greenDaily = {
    latest_note_status: 'Analisi',
    latest_note_full_candle: 'D',
    daily_close_position_pct: 85.4,
    daily_full_candle_available: true,
    daily_bullish_body_pct: 85.4,
    daily_body_atr_ratio: 1.25,
  };
  assert.equal(computeFullCandleTrafficLight(greenDaily, alertStatuses, 80, 1.0).state, 'green');
  assert.equal(matchesTrafficLightAlertFilter(greenDaily, 100, alertStatuses, 'configured', 80, 1.0), true);
  assert.equal(matchesTrafficLightAlertFilter(greenDaily, null, alertStatuses, 'none', 80, 1.0), false);
  assert.equal(matchesTrafficLightAlertFilter(greenDaily, 100, alertStatuses, 'active', 80, 1.0), true);

  const redWeekly = {
    latest_note_status: 'Analisi',
    latest_note_poc_level: 'POC',
    poc: 90,
    latest_note_full_candle: 'W',
    weekly_close_position_pct: null,
    weekly_full_candle_available: true,
    weekly_bullish_body_pct: 62.0,
    weekly_body_atr_ratio: 0.8,
  };
  assert.equal(computeFullCandleTrafficLight(redWeekly, alertStatuses, 80, 1.0).state, 'red');
  assert.equal(matchesTrafficLightAlertFilter(redWeekly, 100, alertStatuses, 'configured', 80, 1.0), true);
  // Even though POC is green (100 >= 90), a red candle traffic light blocks the active filter.
  assert.equal(matchesTrafficLightAlertFilter(redWeekly, 100, alertStatuses, 'active', 80, 1.0), false);

  const greenWeekly = {
    ...redWeekly,
    weekly_close_position_pct: 92,
    weekly_bullish_body_pct: 92,
    weekly_body_atr_ratio: 1.4,
  };
  assert.equal(computeFullCandleTrafficLight(greenWeekly, alertStatuses, 80, 1.0).state, 'green');
  assert.equal(matchesTrafficLightAlertFilter(greenWeekly, 100, alertStatuses, 'active', 80, 1.0), true);
});

test('buildOpenUtcOptions and matchesOpenUtcFilter sort unique UTC opening times and handle missing calendars', () => {
  const items = [
    { ticker: 'AAPL', exchange: 'NASDAQ', open_utc: '14:30' },
    { ticker: 'ENI', exchange: 'MIL', open_utc: '08:00' },
    { ticker: 'MSFT', exchange: 'NASDAQ', open_utc: '14:30' },
    { ticker: 'EURUSD=X', exchange: 'CCY', open_utc: '' },
  ];
  assert.deepEqual(buildOpenUtcOptions(items), [
    { value: '08:00', label: '08:00' },
    { value: '14:30', label: '14:30' },
    { value: NO_OPEN_UTC, label: 'Senza orario' },
  ]);
  assert.equal(matchesOpenUtcFilter(items[0], ALL_OPEN_UTC), true);
  assert.equal(matchesOpenUtcFilter(items[0], '14:30'), true);
  assert.equal(matchesOpenUtcFilter(items[0], '08:00'), false);
  assert.equal(matchesOpenUtcFilter(items[3], NO_OPEN_UTC), true);
  assert.equal(matchesOpenUtcFilter(items[0], NO_OPEN_UTC), false);
});
