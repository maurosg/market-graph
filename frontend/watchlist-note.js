import { parseYouTubeUrl } from './youtube.js';

const SHOW_NOTE_KEY = 'market-graph.show-latest-note';
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

function alertClass(active, hit) {
  if (!active || hit === null || hit === undefined) return '';
  return hit ? 'watchlist-note-alert-green' : 'watchlist-note-alert-red';
}

function addDetail(dl, label, valueNodeOrText, valueClass = '', fullWidth = false) {
  const box = document.createElement('div');
  if (fullWidth) box.className = 'watchlist-note-full';
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  if (valueClass) dd.className = valueClass;
  if (typeof valueNodeOrText === 'string') dd.textContent = valueNodeOrText;
  else dd.append(valueNodeOrText);
  box.append(dt, dd);
  dl.append(box);
}

/** Display the latest Journal note in read-only mode below the watchlist when enabled. */
export function setupWatchlistNote(openImage, openNewNote, openVideo) {
  const toggleButton = document.getElementById('show-latest-note');
  const container = document.getElementById('watchlist-note');
  if (!toggleButton || !container) return { select() {}, refresh() {} };

  let enabled = true;
  try {
    enabled = localStorage.getItem(SHOW_NOTE_KEY) !== 'false';
  } catch {
    enabled = true;
  }
  toggleButton.setAttribute('aria-pressed', String(enabled));

  let ticker = '';
  let exchange = '';
  let controller = null;
  let requestSeq = 0;

  function createAddButton() {
    const addButton = document.createElement('button');
    addButton.type = 'button';
    addButton.className = 'watchlist-note-add';
    addButton.textContent = '+';
    addButton.title = 'Nuova nota';
    addButton.setAttribute('aria-label', 'Nuova nota');
    addButton.addEventListener('click', () => openNewNote?.());
    return addButton;
  }

  function renderStatus(message, showAdd = false) {
    container.replaceChildren();
    if (showAdd) {
      const header = document.createElement('div');
      header.className = 'watchlist-note-header';
      const p = document.createElement('p');
      p.className = 'watchlist-note-empty';
      p.textContent = message;
      header.append(p, createAddButton());
      container.append(header);
      return;
    }
    const p = document.createElement('p');
    p.className = 'watchlist-note-empty';
    p.textContent = message;
    container.append(p);
  }

  function renderNote(note, statusColor) {
    container.replaceChildren();
    if (!note) {
      renderStatus('Nessuna nota per questo titolo.', true);
      return;
    }

    const article = document.createElement('article');
    article.className = 'watchlist-note-entry';

    const header = document.createElement('div');
    header.className = 'watchlist-note-header';
    const time = document.createElement('time');
    time.textContent = note.date ? String(note.date) : '';
    header.append(time, createAddButton());
    article.append(header);

    if (note.note) {
      const text = document.createElement('p');
      text.className = 'watchlist-note-text';
      text.textContent = String(note.note);
      article.append(text);
    }

    const dl = document.createElement('dl');
    dl.className = 'watchlist-note-details';

    const statusBadge = document.createElement('span');
    statusBadge.className = 'watchlist-note-status';
    statusBadge.textContent = note.status || '–';
    if (statusColor && HEX_COLOR.test(statusColor)) {
      statusBadge.style.backgroundColor = statusColor;
    }
    addDetail(dl, 'Status', statusBadge);

    if (note.image && note.id) {
      const imgBtn = document.createElement('button');
      imgBtn.type = 'button';
      imgBtn.className = 'watchlist-note-image-link';
      imgBtn.title = `Apri immagine ${note.image}`;
      imgBtn.textContent = String(note.image);
      imgBtn.addEventListener('click', () => {
        openImage?.({
          ticker,
          image: String(note.image),
          src: `/api/notes/${encodeURIComponent(String(note.id))}/image`,
        });
      });
      addDetail(dl, 'Image', imgBtn);
    } else {
      addDetail(dl, 'Image', '–');
    }

    const pocLevel = String(note.alert_poc_level || '');
    addDetail(dl, 'Alert POC', pocLevel || '-', alertClass(Boolean(pocLevel), note.alert_poc_hit));

    const fullCandle = String(note.alert_full_candle || '');
    addDetail(dl, 'Candela piena', fullCandle || '-');

    const hasBreakout = note.alert_breakout !== null && note.alert_breakout !== undefined;
    addDetail(
      dl,
      'Breakout',
      hasBreakout ? String(note.alert_breakout) : '–',
      alertClass(hasBreakout, note.alert_breakout_hit),
    );

    const hasPullBack = note.alert_pull_back !== null && note.alert_pull_back !== undefined;
    addDetail(
      dl,
      'Pull back',
      hasPullBack ? String(note.alert_pull_back) : '–',
      alertClass(hasPullBack, note.alert_pull_back_hit),
    );

    const parsedVideo = parseYouTubeUrl(note.video_url);
    if (parsedVideo) {
      const videoBtn = document.createElement('button');
      videoBtn.type = 'button';
      videoBtn.className = 'watchlist-note-image-link';
      videoBtn.title = `Apri ${parsedVideo.label}`;
      videoBtn.textContent = `▶ ${parsedVideo.label}`;
      videoBtn.addEventListener('click', () => {
        openVideo?.({
          ticker,
          url: parsedVideo.watchUrl,
          embedUrl: parsedVideo.embedUrl,
          label: parsedVideo.label,
        });
      });
      addDetail(dl, 'Video', videoBtn, '', true);
    } else {
      addDetail(dl, 'Video', '–', '', true);
    }

    article.append(dl);
    container.append(article);
  }

  async function load() {
    controller?.abort();
    controller = null;
    if (!enabled || !ticker) {
      container.hidden = true;
      container.replaceChildren();
      return;
    }
    container.hidden = false;
    const seq = ++requestSeq;
    controller = new AbortController();
    const params = new URLSearchParams({ ticker });
    if (exchange) params.set('exchange', exchange);
    try {
      const response = await fetch(`/api/latest-note?${params}`, { signal: controller.signal });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const data = await response.json();
      if (seq !== requestSeq || !enabled) return;
      renderNote(data.note ?? null, data.status_color ?? null);
    } catch (error) {
      if (error?.name === 'AbortError' || seq !== requestSeq || !enabled) return;
      renderStatus('Ultima nota non disponibile.');
    }
  }

  toggleButton.addEventListener('click', () => {
    enabled = !enabled;
    toggleButton.setAttribute('aria-pressed', String(enabled));
    try {
      localStorage.setItem(SHOW_NOTE_KEY, String(enabled));
    } catch {
      // Storage is optional.
    }
    void load();
  });

  return {
    select(nextTicker = '', nextExchange = '') {
      const cleanTicker = String(nextTicker || '').trim().toUpperCase();
      const cleanExchange = String(nextExchange || '').trim().toUpperCase();
      if (cleanTicker === ticker && cleanExchange === exchange && !container.hidden === enabled) {
        return;
      }
      ticker = cleanTicker;
      exchange = cleanExchange;
      void load();
    },
    refresh() {
      if (enabled && ticker) void load();
    },
  };
}
