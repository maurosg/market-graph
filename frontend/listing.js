/** Identify a listing across selection, chart requests and local caches. */
export function listingKey(item) {
  return item ? `${item.ticker}@${item.exchange || ''}` : '';
}

export function seriesKey(item, interval) {
  return JSON.stringify([listingKey(item), interval]);
}

/** Extract a requested ticker and optional exchange from URL hash or query parameters. */
export function parseListingFromUrl(search = '', hash = '') {
  const hashQuery = String(hash || '').replace(/^#/, '').replace(/^\?/, '');
  const searchQuery = String(search || '').replace(/^\?/, '');
  for (const raw of [hashQuery, searchQuery]) {
    if (!raw) continue;
    const params = new URLSearchParams(raw);
    const ticker = (params.get('ticker') || '').trim().toUpperCase();
    if (ticker) {
      const exchange = (params.get('exchange') || '').trim().toUpperCase();
      return { ticker, exchange };
    }
  }
  return null;
}

/** Resolve a requested ticker/exchange against available listings, falling back to ticker-only. */
export function findRequestedListing(items, requested) {
  if (!requested?.ticker || !Array.isArray(items)) return null;
  if (requested.exchange) {
    const exact = items.find(
      item =>
        String(item.ticker || '').trim().toUpperCase() === requested.ticker &&
        String(item.exchange || '').trim().toUpperCase() === requested.exchange,
    );
    if (exact) return exact;
  }
  return items.find(item => String(item.ticker || '').trim().toUpperCase() === requested.ticker) ?? null;
}
