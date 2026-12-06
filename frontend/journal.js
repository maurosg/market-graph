import { setupJournalImage } from './journal-image.js';

const local = ['localhost', '127.0.0.1'].includes(location.hostname);
const origin = local ? `http://${location.hostname}:8093` : 'https://market-journal.zsolver.it';

const normalizeTicker = ticker => ticker?.trim().toUpperCase() ?? '';
const widthKey = 'market-graph.journal-width';

function setupPanelWidth(panel) {
  const grip = document.getElementById('journal-resize');
  const workspace = panel.parentElement;
  const wide = matchMedia('(min-width: 701px)');
  const minWidth = 330;
  const maxWidth = () => Math.floor(workspace.clientWidth / 2);
  let savedWidth;
  let drag;

  try {
    const width = Number(localStorage.getItem(widthKey));
    if (Number.isFinite(width) && width > 0) savedWidth = width;
  } catch {
    // The panel remains resizable when storage is unavailable.
  }

  function apply(width = savedWidth) {
    if (panel.hidden || !wide.matches) return;
    if (width === undefined) {
      workspace.style.removeProperty('--journal-width');
    } else {
      const clamped = Math.round(Math.max(minWidth, Math.min(maxWidth(), width)));
      workspace.style.setProperty('--journal-width', clamped + 'px');
    }
    const currentWidth = panel.offsetWidth;
    grip.setAttribute('aria-valuemin', String(minWidth));
    grip.setAttribute('aria-valuemax', String(maxWidth()));
    grip.setAttribute('aria-valuenow', String(currentWidth));
    grip.setAttribute('aria-valuetext', currentWidth + ' pixel');
  }

  function save() {
    savedWidth = panel.offsetWidth;
    try { localStorage.setItem(widthKey, String(savedWidth)); } catch {}
  }

  grip.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    grip.focus();
    grip.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, width: panel.offsetWidth };
    panel.classList.add('is-resizing');
    event.preventDefault();
  });
  grip.addEventListener('pointermove', event => {
    if (drag?.id === event.pointerId) apply(drag.width + drag.x - event.clientX);
  });
  function endDrag(event) {
    if (drag?.id !== event.pointerId) return;
    const startWidth = drag.width;
    drag = undefined;
    panel.classList.remove('is-resizing');
    if (event.type === 'pointerup' && wide.matches && panel.offsetWidth !== startWidth) save();
    apply();
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    grip.addEventListener(type, endDrag);
  }
  grip.addEventListener('keydown', event => {
    const width = panel.offsetWidth;
    const targets = { ArrowLeft: width + 20, ArrowRight: width - 20, Home: minWidth, End: maxWidth() };
    if (!Object.hasOwn(targets, event.key)) return;
    event.preventDefault();
    apply(targets[event.key]);
    if (panel.offsetWidth !== width) save();
  });
  window.addEventListener('resize', () => apply());
  return apply;
}

/** Keep the embedded Journal in sync with the chart's ticker while it is open. */
export function setupJournal(onChange) {
  const button = document.getElementById('journal-toggle');
  const panel = document.getElementById('journal-panel');
  const applyWidth = setupPanelWidth(panel);
  const heading = document.getElementById('journal-heading');
  const close = document.getElementById('journal-close');
  const status = document.getElementById('journal-status');
  const retry = document.getElementById('journal-retry');
  const signIn = document.getElementById('journal-sign-in');
  let frame;
  let ticker = '';
  let canSelect = false;
  let editorOpen = false;
  let busy = false;
  let timer;
  const openImage = setupJournalImage(origin, () => {
    frame?.focus();
    frame?.contentWindow.postMessage({ type: 'market-journal:image-closed', ticker }, origin);
  });

  function url(path) {
    const target = new URL(path, origin);
    target.searchParams.set('ticker', ticker);
    return target;
  }

  function clearFrame() {
    clearTimeout(timer);
    frame?.remove();
    frame = undefined;
    canSelect = false;
    editorOpen = false;
    busy = false;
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

  function mount() {
    clearFrame();
    waitForJournal();
    frame = document.createElement('iframe');
    frame.title = 'Diario titoli di ' + ticker;
    const target = url('/embed');
    target.searchParams.set('imagePreview', 'parent');
    frame.src = target;
    panel.append(frame);
  }

  function canLeave(next, interactive = true) {
    if (next === ticker) return true;
    if (!interactive) return !busy && !editorOpen;
    if (busy) {
      status.hidden = false;
      status.textContent = 'Attendi il completamento del salvataggio.';
      return false;
    }
    return !editorOpen || window.confirm('Abbandonare la nota in modifica?');
  }

  function select(symbol) {
    const next = normalizeTicker(symbol);
    button.disabled = !next && panel.hidden;
    if (ticker === next) return;
    ticker = next;
    if (panel.hidden) return;
    heading.textContent = ticker ? 'Diario titoli · ' + ticker : 'Diario titoli';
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
    frame.contentWindow.postMessage({ type: 'market-journal:select', ticker }, origin);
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
    heading.textContent = 'Diario titoli · ' + ticker;
    signIn.href = url('/');
    mount();
    close.focus();
  }

  window.addEventListener('message', event => {
    if (!frame || event.origin !== origin || event.source !== frame.contentWindow) return;
    const message = event.data;
    if (message?.type === 'market-journal:selection-ready') {
      canSelect = true;
      frame.contentWindow.postMessage({ type: 'market-journal:select', ticker }, origin);
    }
    if (message?.ticker !== ticker) return;
    if (message.type === 'market-journal:open-image') openImage(message);
    if (message.type === 'market-journal:changed') onChange?.();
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
  close.addEventListener('click', toggle);
  retry.addEventListener('click', mount);
  window.addEventListener('keydown', event => {
    if (!event.defaultPrevented && event.key === 'Escape' && panel.contains(document.activeElement)) toggle();
  });

  return { select, canLeave: (symbol, interactive) => canLeave(normalizeTicker(symbol), interactive) };
}
