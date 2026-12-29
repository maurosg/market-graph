import { isYouTubeEmbedUrl, parseYouTubeUrl } from './youtube.js';

const sizeKey = 'market-graph.journal-image-size';
const initialSize = { width: 800, height: 600 };
const MIN_WIDTH = 280;
const MIN_HEIGHT = 260;
const VIEWPORT_MARGIN = 8;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function clampZoom(value) {
  return clamp(Math.round(value * 100) / 100, MIN_ZOOM, MAX_ZOOM);
}

/** Resize a floating window rect along any of the 8 edges/corners within viewport bounds. */
export function resizeWindowRect(startRect, dir, dx, dy, viewportWidth, viewportHeight, minWidth = MIN_WIDTH, minHeight = MIN_HEIGHT) {
  const maxAvailW = Math.max(1, viewportWidth - 2 * VIEWPORT_MARGIN);
  const maxAvailH = Math.max(1, viewportHeight - 2 * VIEWPORT_MARGIN);
  const effMinW = Math.min(minWidth, maxAvailW);
  const effMinH = Math.min(minHeight, maxAvailH);

  let { x, y, width, height } = startRect;
  if (dir.includes('e')) {
    const maxW = Math.max(effMinW, viewportWidth - VIEWPORT_MARGIN - startRect.x);
    width = clamp(startRect.width + dx, effMinW, maxW);
  }
  if (dir.includes('w')) {
    const right = startRect.x + startRect.width;
    x = clamp(startRect.x + dx, VIEWPORT_MARGIN, right - effMinW);
    width = right - x;
  }
  if (dir.includes('s')) {
    const maxH = Math.max(effMinH, viewportHeight - VIEWPORT_MARGIN - startRect.y);
    height = clamp(startRect.height + dy, effMinH, maxH);
  }
  if (dir.includes('n')) {
    const bottom = startRect.y + startRect.height;
    y = clamp(startRect.y + dy, VIEWPORT_MARGIN, bottom - effMinH);
    height = bottom - y;
  }
  return { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) };
}

/** Compute aspect-ratio-preserving image dimensions inside a viewport for a given zoom factor. */
export function computeZoomedImageSize(naturalWidth, naturalHeight, viewportWidth, viewportHeight, zoom) {
  if (!(naturalWidth > 0 && naturalHeight > 0 && viewportWidth > 0 && viewportHeight > 0)) return null;
  const availW = Math.max(1, viewportWidth - 16);
  const availH = Math.max(1, viewportHeight - 16);
  const fitScale = Math.min(availW / naturalWidth, availH / naturalHeight);
  return {
    width: Math.max(1, Math.round(naturalWidth * fitScale * zoom)),
    height: Math.max(1, Math.round(naturalHeight * fitScale * zoom)),
  };
}

function readSize() {
  try {
    const size = JSON.parse(localStorage.getItem(sizeKey));
    if ([size?.width, size?.height].every(value => Number.isFinite(value) && value > 0)) return size;
  } catch {
    // Invalid or unavailable storage falls back to the initial size.
  }
  return initialSize;
}

function isImageSource(src, origin) {
  if (/^data:image\/(?:png|jpeg|webp);base64,/i.test(src)) return true;
  try {
    const url = new URL(src, location.origin);
    return (url.origin === origin && /^\/api\/journal\/[^/]+\/image$/.test(url.pathname))
      || (url.origin === location.origin && /^\/api\/notes\/[^/]+\/image$/.test(url.pathname));
  } catch {
    return false;
  }
}

/** Open Journal attachments in a movable, 8-way resizable floating window with zoom controls. */
export function setupJournalImage(origin, onClose) {
  const backdrop = document.getElementById('journal-image-backdrop');
  const dialog = document.getElementById('journal-image-dialog');
  const header = document.getElementById('journal-image-header');
  const title = document.getElementById('journal-image-title');
  const subtitle = document.getElementById('journal-image-subtitle');
  const body = document.getElementById('journal-image-body');
  const image = document.getElementById('journal-image');
  let video = document.getElementById('journal-video');
  const videoExternal = document.getElementById('journal-video-external');
  const status = document.getElementById('journal-image-status');
  const zoomOutButton = document.getElementById('journal-image-zoom-out');
  const zoomResetButton = document.getElementById('journal-image-zoom-reset');
  const zoomInButton = document.getElementById('journal-image-zoom-in');
  const closeButton = document.getElementById('journal-image-close');

  let savedSize = readSize();
  let rect = { x: 16, y: 16, width: savedSize.width, height: savedSize.height };
  let zoom = 1;
  let naturalSize = null;
  let open = false;

  function applyRect(nextRect) {
    rect = nextRect;
    dialog.style.left = rect.x + 'px';
    dialog.style.top = rect.y + 'px';
    dialog.style.width = rect.width + 'px';
    dialog.style.height = rect.height + 'px';
    applyZoomStyle();
  }

  function centeredRect(size = savedSize) {
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const availW = Math.max(1, vw - 32);
    const availH = Math.max(1, vh - 32);
    const width = Math.min(availW, Math.max(Math.min(MIN_WIDTH, availW), size.width));
    const height = Math.min(availH, Math.max(Math.min(MIN_HEIGHT, availH), size.height));
    return {
      x: Math.max(16, Math.round((vw - width) / 2)),
      y: Math.max(16, Math.round((vh - height) / 2)),
      width: Math.round(width),
      height: Math.round(height),
    };
  }

  function rememberSize(width, height) {
    if (width === savedSize.width && height === savedSize.height) return;
    savedSize = { width, height };
    try { localStorage.setItem(sizeKey, JSON.stringify(savedSize)); } catch {}
  }

  function applyZoomStyle() {
    zoomOutButton.disabled = zoom <= MIN_ZOOM;
    zoomInButton.disabled = zoom >= MAX_ZOOM;
    zoomResetButton.textContent = `${Math.round(zoom * 100)}%`;
    body.classList.toggle('is-zoomed', zoom > 1);

    if (zoom === 1 || !naturalSize) {
      image.style.width = '';
      image.style.height = '';
      image.style.maxWidth = '';
      image.style.maxHeight = '';
      return;
    }
    const scaled = computeZoomedImageSize(
      naturalSize.width,
      naturalSize.height,
      body.clientWidth,
      body.clientHeight,
      zoom,
    );
    if (!scaled) return;
    image.style.width = scaled.width + 'px';
    image.style.height = scaled.height + 'px';
    image.style.maxWidth = 'none';
    image.style.maxHeight = 'none';
  }

  function setZoom(nextZoom) {
    zoom = clampZoom(nextZoom);
    applyZoomStyle();
    if (zoom <= 1) body.scrollTo(0, 0);
  }

  function closeWindow() {
    if (!open) return;
    open = false;
    backdrop.hidden = true;
    zoom = 1;
    naturalSize = null;
    image.removeAttribute('src');
    if (video) {
      video.hidden = true;
      video.src = 'about:blank';
    }
    if (videoExternal) videoExternal.hidden = true;
    body.classList.remove('is-video');
    applyZoomStyle();
    onClose();
  }

  closeButton.addEventListener('click', closeWindow);
  zoomOutButton.addEventListener('click', () => setZoom(zoom - ZOOM_STEP));
  zoomResetButton.addEventListener('click', () => setZoom(1));
  zoomInButton.addEventListener('click', () => setZoom(zoom + ZOOM_STEP));

  document.addEventListener('keydown', event => {
    if (!open) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeWindow();
    }
  });

  image.addEventListener('load', () => {
    naturalSize = { width: image.naturalWidth, height: image.naturalHeight };
    status.hidden = true;
    image.hidden = false;
    applyZoomStyle();
  });
  image.addEventListener('error', () => {
    image.hidden = true;
    status.textContent = 'Immagine non disponibile.';
    status.hidden = false;
  });

  header.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    if (event.target.closest('button, a, input, select, textarea')) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const startRect = { ...rect };
    const pointerId = event.pointerId;
    header.setPointerCapture(pointerId);
    event.preventDefault();

    function move(moveEvent) {
      if (moveEvent.pointerId !== pointerId) return;
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;
      applyRect({
        ...startRect,
        x: Math.round(clamp(startRect.x + moveEvent.clientX - startX, -startRect.width + 80, vw - 48)),
        y: Math.round(clamp(startRect.y + moveEvent.clientY - startY, 0, vh - 48)),
      });
    }
    function stop(stopEvent) {
      if (stopEvent.pointerId !== pointerId) return;
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  });

  for (const handle of dialog.querySelectorAll('[data-resize]')) {
    const dir = handle.dataset.resize;
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const startX = event.clientX;
      const startY = event.clientY;
      const startRect = { ...rect };
      const pointerId = event.pointerId;
      let latest = startRect;
      handle.setPointerCapture(pointerId);

      function move(moveEvent) {
        if (moveEvent.pointerId !== pointerId) return;
        latest = resizeWindowRect(
          startRect,
          dir,
          moveEvent.clientX - startX,
          moveEvent.clientY - startY,
          document.documentElement.clientWidth,
          document.documentElement.clientHeight,
        );
        applyRect(latest);
      }
      function stop(stopEvent) {
        if (stopEvent.pointerId !== pointerId) return;
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', stop);
        window.removeEventListener('pointercancel', stop);
        if (latest.width !== startRect.width || latest.height !== startRect.height) {
          rememberSize(latest.width, latest.height);
        }
      }
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', stop);
      window.addEventListener('pointercancel', stop);
    });
  }

  body.addEventListener('pointerdown', event => {
    if (event.button !== 0 || zoom <= 1) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const startLeft = body.scrollLeft;
    const startTop = body.scrollTop;
    const pointerId = event.pointerId;
    body.setPointerCapture(pointerId);
    body.classList.add('is-panning');
    event.preventDefault();

    function move(moveEvent) {
      if (moveEvent.pointerId !== pointerId) return;
      body.scrollLeft = startLeft - (moveEvent.clientX - startX);
      body.scrollTop = startTop - (moveEvent.clientY - startY);
    }
    function stop(stopEvent) {
      if (stopEvent.pointerId !== pointerId) return;
      body.classList.remove('is-panning');
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
    }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
  });

  body.addEventListener('wheel', event => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    setZoom(zoom + (event.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP));
  }, { passive: false });

  window.addEventListener('resize', () => {
    if (!open) return;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const width = Math.min(Math.max(1, vw - 2 * VIEWPORT_MARGIN), rect.width);
    const height = Math.min(Math.max(1, vh - 2 * VIEWPORT_MARGIN), rect.height);
    const x = clamp(rect.x, VIEWPORT_MARGIN, Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN));
    const y = clamp(rect.y, VIEWPORT_MARGIN, Math.max(VIEWPORT_MARGIN, vh - height - VIEWPORT_MARGIN));
    applyRect({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });
  });

  function openImage(message) {
    if (typeof message.image !== 'string' || typeof message.src !== 'string' || !isImageSource(message.src, origin)) return;
    const symbol = typeof message.ticker === 'string' ? message.ticker.trim().toUpperCase() : '';
    title.textContent = symbol || message.image;
    subtitle.textContent = symbol ? message.image : '';
    if (video) {
      video.hidden = true;
      video.src = 'about:blank';
    }
    if (videoExternal) videoExternal.hidden = true;
    body.classList.remove('is-video');
    zoomOutButton.hidden = false;
    zoomResetButton.hidden = false;
    zoomInButton.hidden = false;
    image.alt = symbol ? `Nota ${symbol} ${message.image}` : message.image;
    image.hidden = true;
    status.textContent = 'Caricamento immagine…';
    status.hidden = false;
    zoom = 1;
    naturalSize = null;
    open = true;
    backdrop.hidden = false;
    applyRect(centeredRect());
    closeButton.focus();
    image.src = message.src;
  }

  function openVideo(message) {
    if (!video) {
      video = document.createElement('iframe');
      video.id = 'journal-video';
      video.className = 'journal-video-frame';
      video.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
      video.allowFullscreen = true;
      body.append(video);
    }
    const embedUrl = typeof message.embedUrl === 'string' && isYouTubeEmbedUrl(message.embedUrl)
      ? message.embedUrl
      : parseYouTubeUrl(message.url)?.embedUrl;
    if (!embedUrl) return;
    const symbol = typeof message.ticker === 'string' ? message.ticker.trim().toUpperCase() : '';
    const label = typeof message.label === 'string' && message.label.trim() ? message.label.trim() : 'Video YouTube';
    const watchUrl = parseYouTubeUrl(message.url)?.watchUrl;
    title.textContent = symbol || label;
    subtitle.textContent = symbol ? label : '';
    image.hidden = true;
    image.removeAttribute('src');
    status.hidden = true;
    zoomOutButton.hidden = true;
    zoomResetButton.hidden = true;
    zoomInButton.hidden = true;
    if (videoExternal) {
      if (watchUrl) {
        videoExternal.href = watchUrl;
        videoExternal.hidden = false;
      } else {
        videoExternal.hidden = true;
      }
    }
    body.classList.add('is-video');
    video.title = symbol ? `Video ${symbol} ${label}` : label;
    video.src = embedUrl;
    video.hidden = false;
    zoom = 1;
    naturalSize = null;
    open = true;
    backdrop.hidden = false;
    applyRect(centeredRect());
    closeButton.focus();
  }

  openImage.openVideo = openVideo;
  return openImage;
}
