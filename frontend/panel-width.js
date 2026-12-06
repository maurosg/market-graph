/** Restore and save a side panel's desktop width. */
export function setupPanelWidth(panel, widthKey) {
  const grip = panel.querySelector('[role=separator]');
  const workspace = panel.closest('.workspace');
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
      panel.style.removeProperty('--panel-width');
    } else {
      const clamped = Math.round(Math.max(minWidth, Math.min(maxWidth(), width)));
      panel.style.setProperty('--panel-width', clamped + 'px');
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
