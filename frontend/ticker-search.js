import { listingKey } from './listing.js';

const collator = new Intl.Collator('it');
const DEFAULT_LIMIT = 12;

/** Rank and filter all loaded tickers by symbol, exchange or company name. */
export function searchTickers(items, query, limit = DEFAULT_LIMIT) {
  const trimmed = String(query || '').trim();
  if (!trimmed) {
    return { matches: [], exactSymbolMatches: [], total: 0, createSymbol: '' };
  }
  const upper = trimmed.toUpperCase();
  const parts = upper.split(/[\s@·]+/).filter(Boolean);
  const scored = [];

  for (const item of items || []) {
    const sym = String(item.ticker || '').trim().toUpperCase();
    const ex = String(item.exchange || '').trim().toUpperCase();
    const name = String(item.name || '').trim().toUpperCase();
    if (!sym) continue;

    let rank = -1;
    if (parts.length === 1) {
      const token = parts[0];
      if (sym === token) rank = 0;
      else if (sym.startsWith(token)) rank = 1;
      else if (sym.includes(token)) rank = 2;
      else if (name.startsWith(token)) rank = 3;
      else if (name.includes(token)) rank = 4;
    } else if (parts.length === 2) {
      const [symToken, exToken] = parts;
      if (sym === symToken && ex === exToken) rank = 0;
      else if (sym === symToken && ex.startsWith(exToken)) rank = 1;
      else if (sym.startsWith(symToken) && ex.startsWith(exToken)) rank = 2;
      else if (name.includes(upper)) rank = 4;
    } else if (name.includes(upper) || parts.every(token => sym.includes(token) || ex.includes(token) || name.includes(token))) {
      rank = 4;
    }

    if (rank >= 0) scored.push({ item, rank, sym, ex });
  }

  scored.sort((a, b) =>
    a.rank - b.rank ||
    collator.compare(a.sym, b.sym) ||
    collator.compare(a.ex, b.ex),
  );

  const exactSymbolMatches = scored.filter(entry => entry.rank === 0).map(entry => entry.item);
  const matches = scored.slice(0, limit).map(entry => entry.item);
  const createSymbol = parts[0] || '';
  return { matches, exactSymbolMatches, total: scored.length, createSymbol };
}

/** Decide what pressing Enter in the search input should do. */
export function resolveEnterAction(result, activeIndex = -1) {
  if (!result) return { type: 'noop' };
  if (activeIndex >= 0 && activeIndex < result.matches.length) {
    return { type: 'select', item: result.matches[activeIndex] };
  }
  if (result.exactSymbolMatches.length === 1) {
    return { type: 'select', item: result.exactSymbolMatches[0] };
  }
  if (result.exactSymbolMatches.length > 1) {
    return { type: 'disambiguate', matches: result.exactSymbolMatches };
  }
  if (result.matches.length === 1) {
    return { type: 'select', item: result.matches[0] };
  }
  if (result.matches.length === 0 && result.createSymbol) {
    return { type: 'create', symbol: result.createSymbol };
  }
  return { type: 'noop' };
}

/** Wire the topbar global ticker search bar and disambiguation dropdown. */
export function setupTickerSearch({ input, dropdown, getTickers, onSelect, onCreate }) {
  let result = searchTickers([], '');
  let activeIndex = -1;
  let open = false;

  function close({ clear = false } = {}) {
    open = false;
    activeIndex = -1;
    dropdown.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    if (clear) {
      input.value = '';
      result = searchTickers([], '');
    }
  }

  function highlight(nextIndex) {
    const options = dropdown.querySelectorAll('[role="option"]');
    if (!options.length) {
      activeIndex = -1;
      input.removeAttribute('aria-activedescendant');
      return;
    }
    activeIndex = ((nextIndex % options.length) + options.length) % options.length;
    options.forEach((option, index) => {
      const active = index === activeIndex;
      option.setAttribute('aria-selected', String(active));
      if (active) {
        input.setAttribute('aria-activedescendant', option.id);
        option.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function pick(item) {
    if (onSelect(item) !== false) {
      close({ clear: true });
      input.blur();
    }
  }

  function triggerCreate(symbol, askConfirm) {
    if (!symbol) return;
    if (askConfirm && !window.confirm(`Ticker «${symbol}» non trovato. Vuoi inserirlo in Market Ticker?`)) {
      return;
    }
    onCreate(symbol);
    close({ clear: true });
    input.blur();
  }

  function render() {
    const query = input.value;
    result = searchTickers(getTickers(), query);
    activeIndex = -1;
    input.removeAttribute('aria-activedescendant');

    if (!query.trim()) {
      close();
      return;
    }

    const fragment = document.createDocumentFragment();
    if (result.exactSymbolMatches.length > 1) {
      const hint = document.createElement('div');
      hint.className = 'topbar-search-hint';
      hint.textContent = `${result.exactSymbolMatches[0].ticker} è presente su ${result.exactSymbolMatches.length} borse — scegli la borsa:`;
      fragment.append(hint);
    }

    if (result.matches.length) {
      result.matches.forEach((item, index) => {
        const option = document.createElement('button');
        option.type = 'button';
        option.role = 'option';
        option.id = `ticker-search-option-${index}`;
        option.className = 'topbar-search-option';
        option.dataset.listing = listingKey(item);
        option.setAttribute('aria-selected', 'false');

        const head = document.createElement('span');
        head.className = 'topbar-search-main';
        const sym = document.createElement('strong');
        sym.textContent = item.exchange ? `${item.ticker} · ${item.exchange}` : item.ticker;
        head.append(sym);

        const metaParts = [item.currency, item.status].filter(Boolean);
        if (metaParts.length) {
          const meta = document.createElement('span');
          meta.className = 'topbar-search-meta';
          meta.textContent = metaParts.join(' · ');
          head.append(meta);
        }
        option.append(head);

        if (item.name) {
          const name = document.createElement('span');
          name.className = 'topbar-search-name';
          name.textContent = item.name;
          option.append(name);
        }

        option.addEventListener('mousedown', event => event.preventDefault());
        option.addEventListener('click', () => pick(item));
        fragment.append(option);
      });

      if (result.total > result.matches.length) {
        const more = document.createElement('div');
        more.className = 'topbar-search-hint';
        more.textContent = `Altri ${result.total - result.matches.length} risultati — affina la ricerca`;
        fragment.append(more);
      }
    } else {
      const empty = document.createElement('div');
      empty.className = 'topbar-search-hint';
      empty.textContent = `Nessun ticker trovato per «${query.trim().toUpperCase()}».`;
      fragment.append(empty);

      if (result.createSymbol) {
        const action = document.createElement('button');
        action.type = 'button';
        action.className = 'topbar-search-create';
        action.textContent = `+ Inserisci «${result.createSymbol}» in Market Ticker…`;
        action.addEventListener('mousedown', event => event.preventDefault());
        action.addEventListener('click', () => triggerCreate(result.createSymbol, false));
        fragment.append(action);
      }
    }

    dropdown.replaceChildren(fragment);
    dropdown.hidden = false;
    open = true;
    input.setAttribute('aria-expanded', 'true');
  }

  input.addEventListener('input', render);
  input.addEventListener('focus', () => {
    if (input.value.trim()) render();
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      if (open || input.value) {
        event.preventDefault();
        close({ clear: true });
        input.blur();
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      if (!open && input.value.trim()) render();
      if (result.matches.length) {
        event.preventDefault();
        highlight(activeIndex < 0 ? 0 : activeIndex + 1);
      }
      return;
    }
    if (event.key === 'ArrowUp') {
      if (open && result.matches.length) {
        event.preventDefault();
        highlight(activeIndex < 0 ? result.matches.length - 1 : activeIndex - 1);
      }
      return;
    }
    if (event.key === 'Enter') {
      if (!input.value.trim()) return;
      event.preventDefault();
      if (!open) render();
      const action = resolveEnterAction(result, activeIndex);
      if (action.type === 'select') {
        pick(action.item);
      } else if (action.type === 'disambiguate') {
        highlight(0);
      } else if (action.type === 'create') {
        triggerCreate(action.symbol, true);
      }
    }
  });

  document.addEventListener('pointerdown', event => {
    if (open && !input.parentElement.contains(event.target)) {
      close();
    }
  });

  return {
    refresh() {
      if (open && input.value.trim()) render();
    },
    close,
  };
}
