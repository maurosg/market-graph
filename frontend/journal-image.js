const sizeKey = 'market-graph.journal-image-size';
const initialSize = { width: 800, height: 600 };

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
    const url = new URL(src);
    return url.origin === origin && /^\/api\/journal\/[^/]+\/image$/.test(url.pathname);
  } catch {
    return false;
  }
}

/** Open Journal attachments in a Graph dialog with a shared size for all images. */
export function setupJournalImage(origin, onClose) {
  const dialog = document.getElementById('journal-image-dialog');
  const title = document.getElementById('journal-image-title');
  const image = document.getElementById('journal-image');
  const status = document.getElementById('journal-image-status');
  const close = document.getElementById('journal-image-close');
  const grip = document.getElementById('journal-image-resize');
  let savedSize = readSize();
  let drag;

  function apply(size = savedSize) {
    const maxWidth = document.documentElement.clientWidth - 24;
    const maxHeight = document.documentElement.clientHeight - 24;
    const width = Math.min(maxWidth, Math.max(240, size.width));
    const height = Math.min(maxHeight, Math.max(200, size.height));
    dialog.style.width = width + 'px';
    dialog.style.height = height + 'px';
  }

  function remember(startWidth, startHeight) {
    const width = dialog.offsetWidth === startWidth ? savedSize.width : dialog.offsetWidth;
    const height = dialog.offsetHeight === startHeight ? savedSize.height : dialog.offsetHeight;
    if (width === savedSize.width && height === savedSize.height) return;
    savedSize = { width, height };
    try { localStorage.setItem(sizeKey, JSON.stringify(savedSize)); } catch {}
  }

  close.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    drag = undefined;
    image.removeAttribute('src');
    onClose();
  });
  image.addEventListener('load', () => { status.hidden = true; image.hidden = false; });
  image.addEventListener('error', () => {
    image.hidden = true;
    status.textContent = 'Immagine non disponibile.';
    status.hidden = false;
  });

  grip.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    grip.focus();
    grip.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY,
      width: dialog.offsetWidth, height: dialog.offsetHeight };
    event.preventDefault();
  });
  grip.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    // The dialog stays centered, so each edge moves half the change in size.
    apply({ width: drag.width + 2 * (event.clientX - drag.x), height: drag.height + 2 * (event.clientY - drag.y) });
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    grip.addEventListener(type, event => {
      if (drag?.id !== event.pointerId) return;
      if (event.type === 'pointerup') remember(drag.width, drag.height);
      drag = undefined;
      apply();
    });
  }
  grip.addEventListener('keydown', event => {
    const offsets = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] };
    if (!Object.hasOwn(offsets, event.key)) return;
    event.preventDefault();
    const [dx, dy] = offsets[event.key];
    const { offsetWidth: width, offsetHeight: height } = dialog;
    apply({ width: width + dx, height: height + dy });
    remember(width, height);
  });
  window.addEventListener('resize', () => { if (dialog.open) apply(); });

  return message => {
    if (typeof message.image !== 'string' || typeof message.src !== 'string' || !isImageSource(message.src, origin)) return;
    title.textContent = message.image;
    image.alt = message.image;
    image.hidden = true;
    status.textContent = 'Caricamento immagine…';
    status.hidden = false;
    apply();
    if (!dialog.open) dialog.showModal();
    image.src = message.src;
  };
}
