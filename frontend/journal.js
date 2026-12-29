import { setupPanelWidth } from './panel-width.js';
import { setupJournalImage } from './journal-image.js';

const local = ['localhost', '127.0.0.1'].includes(location.hostname);
const origin = local ? `http://${location.hostname}:8093` : 'https://market-journal.zsolver.it';

const normalizeTicker = ticker => ticker?.trim().toUpperCase() ?? '';
/** Keep the embedded Journal in sync with the chart's ticker while it is open. */
export function setupJournal(onChange) {
  const button = document.getElementById('journal-toggle');
  const panel = document.getElementById('journal-panel');
  const applyWidth = setupPanelWidth(panel, 'market-graph.journal-width');
  const status = document.getElementById('journal-status');
  const retry = document.getElementById('journal-retry');
  const signIn = document.getElementById('journal-sign-in');
  let frame;
  let ticker = '';
  let exchange = '';
  let canSelect = false;
  let editorOpen = false;
  let busy = false;
  let pendingNewNote = false;
  let timer;
  const openImage = setupJournalImage(origin, () => {
    frame?.focus();
    frame?.contentWindow.postMessage({ type: 'market-journal:image-closed', ticker }, origin);
  });

  function url(path) {
    const target = new URL(path, origin);
    target.searchParams.set('ticker', ticker);
    if (exchange) target.searchParams.set('exchange', exchange);
    return target;
  }

  function clearFrame() {
    clearTimeout(timer);
    frame?.remove();
    frame = undefined;
    canSelect = false;
    editorOpen = false;
    busy = false;
    pendingNewNote = false;
  }

  function waitForJournal() {
    clearTimeout(timer);
    status.hidden = false;
    status.textContent = 'Caricamento diario…';
    retry.hidden = true;
    signIn.hidden = true;
    timer = setTimeout(() => {
      status.textContent = 'Il diario non risponde.';
      retry.hidden = false;
      signIn.hidden = false;
    }, 4500);
  }

  function mount(composeNew = false) {
    clearFrame();
    pendingNewNote = composeNew;
    waitForJournal();
    frame = document.createElement('iframe');
    frame.title = 'Diario titoli di ' + ticker;
    const target = url('/embed');
    target.searchParams.set('imagePreview', 'parent');
    if (composeNew) target.searchParams.set('compose', 'new');
    frame.src = target;
    panel.append(frame);
  }

  function canLeave(next, nextExchange = '', interactive = true) {
    if (normalizeTicker(next) === ticker && normalizeTicker(nextExchange) === exchange) return true;
    if (!interactive) return !busy && !editorOpen;
    if (busy) {
      status.hidden = false;
      status.textContent = 'Attendi il completamento del salvataggio.';
      return false;
    }
    return !editorOpen || window.confirm('Abbandonare la nota in modifica?');
  }

  function select(symbol, nextExchange = '') {
    const next = normalizeTicker(symbol);
    const cleanExchange = normalizeTicker(nextExchange);
    button.disabled = !next && panel.hidden;
    if (ticker === next && exchange === cleanExchange) return;
    ticker = next;
    exchange = cleanExchange;
    if (panel.hidden) return;
    if (!ticker) {
      clearFrame();
      status.hidden = false;
      status.textContent = 'Seleziona un ticker per vedere le note.';
      retry.hidden = true;
      signIn.hidden = true;
      return;
    }
    signIn.href = url('/');
    if (!canSelect) {
      mount();
      return;
    }
    editorOpen = false;
    busy = false;
    waitForJournal();
    frame.title = 'Diario titoli di ' + ticker;
    frame.contentWindow.postMessage({ type: 'market-journal:select', ticker, exchange }, origin);
  }

  function toggle() {
    if (!panel.hidden) {
      if (!canLeave('')) return;
      clearFrame();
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
    signIn.href = url('/');
    mount();
    frame?.focus();
  }

  function openNewNote() {
    if (!ticker) return;
    if (panel.hidden) {
      panel.hidden = false;
      applyWidth();
      button.setAttribute('aria-expanded', 'true');
      signIn.href = url('/');
      mount(true);
      frame?.focus();
      return;
    }
    if (canSelect && frame) {
      frame.contentWindow.postMessage({ type: 'market-journal:new-note', ticker, exchange }, origin);
      frame.focus();
      return;
    }
    if (frame) {
      pendingNewNote = true;
      frame.focus();
      return;
    }
    signIn.href = url('/');
    mount(true);
    frame?.focus();
  }

  window.addEventListener('message', event => {
    if (!frame || event.origin !== origin || event.source !== frame.contentWindow) return;
    const message = event.data;
    if (message?.type === 'market-journal:selection-ready') {
      canSelect = true;
      const compose = pendingNewNote ? 'new' : undefined;
      pendingNewNote = false;
      frame.contentWindow.postMessage({ type: 'market-journal:select', ticker, exchange, compose }, origin);
    }
    if (message?.ticker !== ticker || (typeof message.exchange === 'string' && message.exchange !== exchange)) return;
    if (message.type === 'market-journal:open-image') openImage(message);
    if (message.type === 'market-journal:open-video') openImage.openVideo(message);
    if (message.type === 'market-journal:changed') onChange?.();
    if (message.type === 'market-journal:close' && !panel.hidden) {
      clearFrame();
      panel.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      button.disabled = !ticker;
    }
    if (message.type === 'market-journal:ready') {
      clearTimeout(timer);
      status.hidden = true;
      retry.hidden = true;
      signIn.hidden = true;
    }
    if (message.type === 'market-journal:editor') {
      editorOpen = message.open === true;
      busy = message.busy === true;
      if (!busy && status.textContent === 'Attendi il completamento del salvataggio.') {
        status.hidden = true;
      }
    }
  });

  button.addEventListener('click', toggle);
  retry.addEventListener('click', () => mount(pendingNewNote));
  window.addEventListener('keydown', event => {
    if (!event.defaultPrevented && event.key === 'Escape' && panel.contains(document.activeElement)) toggle();
  });

  return { select, canLeave, openImage, openVideo: openImage.openVideo, openNewNote };
}
