import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ALL_BROKERS,
  WatchlistPrices,
  brokerMarketKey,
  buildBrokerMarketOptions,
  isPurchasedStatus,
  matchesBrokerFilter,
} from '../frontend/watchlist.js';

test('isPurchasedStatus matches only Acquistato regardless of case or spaces', () => {
  assert.equal(isPurchasedStatus('Acquistato'), true);
  assert.equal(isPurchasedStatus('  acquistato '), true);
  assert.equal(isPurchasedStatus('__all__'), false);
  assert.equal(isPurchasedStatus('Watchlist'), false);
  assert.equal(isPurchasedStatus(''), false);
});

test('buildBrokerMarketOptions includes only populated broker+market pairs for Acquistato without aggregate broker entries', () => {
  const items = [
    { ticker: 'DAN', exchange: 'NYSE', status: 'Acquistato', market: 'USA', currency: 'USD', broker_markets: [{ broker: 'IBKR', market: 'USA' }, { broker: 'Directa', market: 'USA' }] },
    { ticker: 'ENI.MI', status: 'Acquistato', market: 'EU', currency: 'EUR', broker_markets: [{ broker: 'Directa', market: 'EU' }] },
    { ticker: 'MSFT', status: 'Watchlist', market: 'USA', currency: 'USD', broker_markets: [{ broker: 'IBKR', market: 'USA' }] },
    { ticker: 'SAP.DE', status: 'Watchlist', market: 'EU', currency: 'EUR', broker_markets: [{ broker: 'IBKR', market: 'EU' }] },
  ];
  const options = buildBrokerMarketOptions(items);
  assert.deepEqual(
    options.map(option => option.label),
    ['Directa · EU', 'Directa · USA', 'IBKR · USA'],
  );
  assert.equal(options.some(option => option.label.includes('Tutti')), false);
});

test('matchesBrokerFilter filters strictly by both broker and market region', () => {
  const aapl = { ticker: 'DAN', exchange: 'NYSE', status: 'Acquistato', market: 'USA', broker_markets: [{ broker: 'IBKR', market: 'USA' }, { broker: 'Directa', market: 'USA' }] };
  const eni = { ticker: 'ENI.MI', status: 'Acquistato', market: 'EU', broker_markets: [{ broker: 'Directa', market: 'EU' }] };
  const sap = { ticker: 'SAP.DE', status: 'Acquistato', currency: 'EUR', broker_markets: [{ broker: 'IBKR', market: 'Altro' }] };

  assert.equal(matchesBrokerFilter(aapl, ALL_BROKERS), true);
  assert.equal(matchesBrokerFilter(aapl, brokerMarketKey('Directa', 'USA')), true);
  assert.equal(matchesBrokerFilter(aapl, brokerMarketKey('Directa', 'EU')), false);
  assert.equal(matchesBrokerFilter(eni, brokerMarketKey('Directa', 'EU')), true);
  assert.equal(matchesBrokerFilter(eni, brokerMarketKey('IBKR', 'EU')), false);
  assert.equal(matchesBrokerFilter(sap, brokerMarketKey('IBKR', 'EU')), false);
  assert.equal(matchesBrokerFilter(sap, brokerMarketKey('IBKR', 'Altro')), true);
});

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
