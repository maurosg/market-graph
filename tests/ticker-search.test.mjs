import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveEnterAction, searchTickers } from '../frontend/ticker-search.js';

const SAMPLE = [
  { ticker: 'ABT', exchange: 'MIL', name: 'Abbott Laboratories', currency: 'EUR', status: 'Watchlist' },
  { ticker: 'ABT', exchange: 'NYSE', name: 'Abbott Laboratories', currency: 'USD', status: 'Acquistato' },
  { ticker: 'ABBV', exchange: 'NYSE', name: 'AbbVie Inc.', currency: 'USD', status: 'Watchlist' },
  { ticker: 'NVDA', exchange: 'NASDAQ', name: 'NVIDIA Corporation', currency: 'USD', status: 'Da acquistare' },
  { ticker: 'DXCM', exchange: 'NASDAQ', name: 'DexCom, Inc.', currency: 'USD', status: 'Acquistato' },
];

test('searchTickers returns exact single-exchange match first and resolves Enter to select', () => {
  const result = searchTickers(SAMPLE, 'nvda');
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].ticker, 'NVDA');
  assert.equal(result.matches[0].exchange, 'NASDAQ');
  assert.equal(result.exactSymbolMatches.length, 1);

  const action = resolveEnterAction(result, -1);
  assert.equal(action.type, 'select');
  assert.equal(action.item.ticker, 'NVDA');
  assert.equal(action.item.exchange, 'NASDAQ');
});

test('searchTickers detects multi-exchange collision and requires disambiguation on Enter', () => {
  const result = searchTickers(SAMPLE, 'abt');
  assert.deepEqual(
    result.exactSymbolMatches.map(item => `${item.ticker}@${item.exchange}`),
    ['ABT@MIL', 'ABT@NYSE'],
  );

  const enterWithoutChoice = resolveEnterAction(result, -1);
  assert.equal(enterWithoutChoice.type, 'disambiguate');
  assert.equal(enterWithoutChoice.matches.length, 2);

  const enterWithChoice = resolveEnterAction(result, 1);
  assert.equal(enterWithChoice.type, 'select');
  assert.equal(enterWithChoice.item.exchange, 'NYSE');
});

test('searchTickers supports ticker + exchange query to disambiguate directly', () => {
  const result = searchTickers(SAMPLE, 'abt mil');
  assert.equal(result.exactSymbolMatches.length, 1);
  assert.equal(result.exactSymbolMatches[0].exchange, 'MIL');

  const action = resolveEnterAction(result, -1);
  assert.equal(action.type, 'select');
  assert.equal(action.item.ticker, 'ABT');
  assert.equal(action.item.exchange, 'MIL');
});

test('searchTickers matches by company name and selects unique match on Enter', () => {
  const result = searchTickers(SAMPLE, 'dexcom');
  assert.equal(result.matches.length, 1);
  assert.equal(result.matches[0].ticker, 'DXCM');

  const action = resolveEnterAction(result, -1);
  assert.equal(action.type, 'select');
  assert.equal(action.item.ticker, 'DXCM');
});

test('searchTickers returns create action when symbol is not found', () => {
  const result = searchTickers(SAMPLE, '  pltr  ');
  assert.equal(result.matches.length, 0);
  assert.equal(result.createSymbol, 'PLTR');

  const action = resolveEnterAction(result, -1);
  assert.deepEqual(action, { type: 'create', symbol: 'PLTR' });
});

test('searchTickers returns empty noop for blank query', () => {
  const result = searchTickers(SAMPLE, '   ');
  assert.equal(result.matches.length, 0);
  assert.equal(result.createSymbol, '');
  assert.deepEqual(resolveEnterAction(result, -1), { type: 'noop' });
});
