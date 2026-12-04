import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ALL_BROKERS,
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
    { ticker: 'AAPL', status: 'Acquistato', market: 'USA', currency: 'USD', broker_markets: [{ broker: 'IBKR', market: 'USA' }, { broker: 'Directa', market: 'USA' }] },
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
  const aapl = { ticker: 'AAPL', status: 'Acquistato', market: 'USA', broker_markets: [{ broker: 'IBKR', market: 'USA' }, { broker: 'Directa', market: 'USA' }] };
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
