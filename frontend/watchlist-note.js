import { parseYouTubeUrl } from './youtube.js';

const SHOW_NOTE_KEY = 'market-graph.show-latest-note';
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const SVG_NS = 'http://www.w3.org/2000/svg';

function alertClass(active, hit) {
  if (!active || hit === null || hit === undefined) return '';
  return hit ? 'watchlist-note-alert-green' : 'watchlist-note-alert-red';
}

function createIconButton(svgPaths, title, onClick) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'watchlist-note-icon-btn';
  button.title = title;
  button.setAttribute('aria-label', title);

  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('viewBox', '0 0 24 24');
  for (const spec of svgPaths) {
    const el = document.createElementNS(SVG_NS, spec.tag);
    for (const [k, v] of Object.entries(spec.attrs)) el.setAttribute(k, v);
    svg.append(el);
  }
  button.append(svg);
  button.addEventListener('click', onClick);
  return button;
}

function createAlertChip(text, hitClass = '') {
  const chip = document.createElement('span');
  chip.className = hitClass ? `watchlist-note-chip ${hitClass}` : 'watchlist-note-chip';
  chip.textContent = text;
  return chip;
}

/** Display the latest Journal note in compact read-only mode below the watchlist when enabled. */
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

    const metaRow = document.createElement('div');
    metaRow.className = 'watchlist-note-meta';

    const statusBadge = document.createElement('span');
    statusBadge.className = 'watchlist-note-status';
    statusBadge.textContent = note.status || '–';
    if (statusColor && HEX_COLOR.test(statusColor)) {
      statusBadge.style.backgroundColor = statusColor;
    }
    metaRow.append(statusBadge);

    const mediaActions = document.createElement('div');
    mediaActions.className = 'watchlist-note-media';

    if (note.image && note.id) {
      mediaActions.append(createIconButton(
        [
          { tag: 'rect', attrs: { x: '3', y: '3', width: '18', height: '18', rx: '2' } },
          { tag: 'circle', attrs: { cx: '8.5', cy: '8.5', r: '1.5' } },
          { tag: 'path', attrs: { d: 'm21 15-5-5L5 21' } },
        ],
        `Apri immagine ${note.image}`,
        () => {
          openImage?.({
            ticker,
            image: String(note.image),
            src: `/api/notes/${encodeURIComponent(String(note.id))}/image`,
          });
        },
      ));
    }

    const parsedVideo = parseYouTubeUrl(note.video_url);
    if (parsedVideo) {
      mediaActions.append(createIconButton(
        [
          { tag: 'rect', attrs: { x: '2.5', y: '4.5', width: '19', height: '15', rx: '3' } },
          { tag: 'polygon', attrs: { points: '10,8.5 16,12 10,15.5', fill: 'currentColor', stroke: 'none' } },
        ],
        `Apri ${parsedVideo.label}`,
        () => {
          openVideo?.({
            ticker,
            url: parsedVideo.watchUrl,
            embedUrl: parsedVideo.embedUrl,
            label: parsedVideo.label,
          });
        },
      ));
    }

    if (mediaActions.childElementCount > 0) metaRow.append(mediaActions);
    article.append(metaRow);

    if (note.note) {
      const text = document.createElement('p');
      text.className = 'watchlist-note-text';
      text.textContent = String(note.note);
      article.append(text);
    }

    const alerts = document.createElement('div');
    alerts.className = 'watchlist-note-alerts';

    const pocLevel = String(note.alert_poc_level || '').trim().toUpperCase();
    if (pocLevel) {
      alerts.append(createAlertChip(`Alert ${pocLevel}`, alertClass(true, note.alert_poc_hit)));
    }

    const fullCandle = String(note.alert_full_candle || '').trim().toUpperCase();
    if (fullCandle === 'D' || fullCandle === 'W') {
      alerts.append(createAlertChip(`Candela ${fullCandle} Piena`));
    }

    if (note.alert_breakout !== null && note.alert_breakout !== undefined && note.alert_breakout !== '') {
      alerts.append(createAlertChip(`Breakout ${note.alert_breakout}`, alertClass(true, note.alert_breakout_hit)));
    }

    if (note.alert_pull_back !== null && note.alert_pull_back !== undefined && note.alert_pull_back !== '') {
      alerts.append(createAlertChip(`Pull back ${note.alert_pull_back}`, alertClass(true, note.alert_pull_back_hit)));
    }

    if (alerts.childElementCount > 0) article.append(alerts);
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
