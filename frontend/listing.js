/** Identify a listing across selection, chart requests and local caches. */
export function listingKey(item) {
  return item ? `${item.ticker}@${item.exchange || ''}` : '';
}

export function seriesKey(item, interval) {
  return JSON.stringify([listingKey(item), interval]);
}
