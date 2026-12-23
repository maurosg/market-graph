import { setupPanelWidth } from './panel-width.js';

const local = ['localhost', '127.0.0.1'].includes(location.hostname);
const origin = local ? `http://${location.hostname}:8094` : 'https://market-ticker.zsolver.it';

/** Build the Market Ticker URL to open the new-ticker form prefilled with a symbol. */
export function marketTickerNewUrl(symbol = '') {
  const params = new URLSearchParams({ mode: 'new' });
  const clean = String(symbol || '').trim().toUpperCase();
  if (clean) params.set('ticker', clean);
  return `${origin}/?${params}`;
}

/** Show the Market Ticker detail for the selected chart symbol. */
export function setupTickerPanel(onHistoryUpdated) {
  const button = document.getElementById('ticker-info-toggle');
  const panel = document.getElementById('ticker-info-panel');
  const heading = document.getElementById('ticker-info-heading');
  const close = document.getElementById('ticker-info-close');
  const status = document.getElementById('ticker-info-status');
  const retry = document.getElementById('ticker-info-retry');
  const signIn = document.getElementById('ticker-info-sign-in');
  const applyWidth = setupPanelWidth(panel, 'market-graph.ticker-info-width');
  let ticker = '';
  let exchange = '';
  let frame;
  let ready = false;
  let timer;

  function clearFrame() {
    clearTimeout(timer);
    frame?.remove();
    frame = undefined;
    ready = false;
  }

  function showStatus(message, failed = false) {
    status.textContent = message;
    status.hidden = !message;
    retry.hidden = !failed;
    signIn.hidden = !failed;
  }

  function mount() {
    clearFrame();
    showStatus('Caricamento informazioni titolo…');
    timer = setTimeout(() => showStatus('Market Ticker non risponde.', true), 4500);
    frame = document.createElement('iframe');
    frame.title = heading.textContent;
    frame.src = origin + '/embed?' + new URLSearchParams({ ticker, exchange, mode: 'info' });
    panel.append(frame);
  }

  function updatePanel() {
    heading.textContent = ticker ? 'Informazioni titolo · ' + ticker : 'Informazioni titolo';
    if (!ticker) {
      if (frame) frame.hidden = true;
      showStatus('Seleziona un ticker per vedere le informazioni.');
      return;
    }
    signIn.href = origin + '/?' + new URLSearchParams({ ticker, exchange });
    if (!ready) {
      mount();
      return;
    }
    frame.hidden = false;
    showStatus('');
    frame.title = heading.textContent;
    frame.contentWindow.postMessage({ type: 'market-ticker:select', ticker, exchange }, origin);
  }

  function toggle() {
    if (!panel.hidden) {
      if (!ready) clearFrame();
      panel.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      button.disabled = !ticker;
      if (ticker) button.focus();
      return;
    }
    if (!ticker) return;
    panel.hidden = false;
    applyWidth();
    button.setAttribute('aria-expanded', 'true');
    updatePanel();
    close.focus();
  }

  window.addEventListener('message', event => {
    if (!frame || event.origin !== origin || event.source !== frame.contentWindow) return;
    const message = event.data;
    if (message?.type === 'market-ticker:selection-ready') {
      ready = true;
      clearTimeout(timer);
      if (ticker) showStatus('');
    }
    if (message?.type === 'market-ticker:history-updated' &&
        typeof message.ticker === 'string' && message.ticker.length <= 128) {
      onHistoryUpdated(message.ticker, typeof message.exchange === 'string' ? message.exchange : '');
    }
  });

  button.addEventListener('click', toggle);
  close.addEventListener('click', toggle);
  retry.addEventListener('click', mount);
  panel.addEventListener('keydown', event => {
    if (!event.defaultPrevented && event.key === 'Escape') toggle();
  });

  return {
    select(symbol = '', venue = '') {
      button.disabled = !symbol && panel.hidden;
      const nextExchange = venue.trim().toUpperCase();
      if (symbol === ticker && exchange === nextExchange) return;
      ticker = symbol;
      exchange = nextExchange;
      if (!panel.hidden) updatePanel();
    },
  };
}
