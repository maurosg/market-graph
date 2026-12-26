import test from 'node:test';
import assert from 'node:assert/strict';
import { findRequestedListing, parseListingFromUrl } from '../frontend/listing.js';

test('parseListingFromUrl prefers hash parameters and falls back to search query', () => {
  assert.deepEqual(
    parseListingFromUrl('?ticker=msft&exchange=nasdaq', '#ticker=aapl&exchange=nasdaq'),
    { ticker: 'AAPL', exchange: 'NASDAQ' },
  );
  assert.deepEqual(
    parseListingFromUrl('?ticker=eni.mi&exchange=mil', ''),
    { ticker: 'ENI.MI', exchange: 'MIL' },
  );
  assert.deepEqual(
    parseListingFromUrl('', '#ticker=spy'),
    { ticker: 'SPY', exchange: '' },
  );
  assert.equal(parseListingFromUrl('', ''), null);
});

test('findRequestedListing matches exact ticker and exchange before falling back to ticker only', () => {
  const listings = [
    { ticker: 'ABC', exchange: 'MIL' },
    { ticker: 'ABC', exchange: 'NYSE' },
    { ticker: 'AAPL', exchange: 'NASDAQ' },
  ];
  assert.deepEqual(
    findRequestedListing(listings, { ticker: 'ABC', exchange: 'NYSE' }),
    { ticker: 'ABC', exchange: 'NYSE' },
  );
  assert.deepEqual(
    findRequestedListing(listings, { ticker: 'ABC', exchange: 'UNKNOWN' }),
    { ticker: 'ABC', exchange: 'MIL' },
  );
  assert.deepEqual(
    findRequestedListing(listings, { ticker: 'AAPL', exchange: '' }),
    { ticker: 'AAPL', exchange: 'NASDAQ' },
  );
  assert.equal(findRequestedListing(listings, { ticker: 'MISSING', exchange: '' }), null);
});
