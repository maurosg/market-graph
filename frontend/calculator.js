import { listingKey } from './listing.js';

const percentFormat = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const deltaPercentFormat = new Intl.NumberFormat('it-IT', {
  minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: 'exceptZero',
});
const rrFormat = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Compute percentage price change relative to entry price (1 decimal display). */
export function computePriceDeltaPct(price, entryPrice) {
  if (!positive(price) || !positive(entryPrice)) return null;
  return ((price - entryPrice) / entryPrice) * 100;
}

/** Serialize calculator plan to the server chart_config.options.calculator schema. */
export function serializeCalculatorPlan(plan) {
  return {
    entry_price: positive(plan?.entryPrice) ? plan.entryPrice : null,
    entry_qty: parsePositiveInt(plan?.entryQty),
    stop_price: positive(plan?.stopPrice) ? plan.stopPrice : null,
    tps: [0, 1, 2].map(i => ({
      price: positive(plan?.tps?.[i]?.price) ? plan.tps[i].price : null,
      qty: parsePositiveInt(plan?.tps?.[i]?.qty),
    })),
  };
}

/** Deserialize server-saved chart_config.options.calculator into a calculator plan. */
export function deserializeCalculatorPlan(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const plan = {
    entryPrice: parsePositiveNumber(raw.entry_price),
    entryQty: parsePositiveInt(raw.entry_qty),
    stopPrice: parsePositiveNumber(raw.stop_price),
    tps: [0, 1, 2].map(i => ({
      price: parsePositiveNumber(raw.tps?.[i]?.price),
      qty: parsePositiveInt(raw.tps?.[i]?.qty),
    })),
  };
  const hasAny = plan.entryPrice !== null || plan.entryQty !== null || plan.stopPrice !== null
    || plan.tps.some(tp => tp.price !== null || tp.qty !== null);
  return hasAny ? plan : null;
}

const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function parsePositiveNumber(raw) {
  if (raw == null) return null;
  const text = String(raw).trim().replace(',', '.');
  if (!text) return null;
  const num = Number(text);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function parsePositiveInt(raw) {
  const num = parsePositiveNumber(raw);
  return num !== null && Number.isSafeInteger(num) ? num : null;
}

/** Round a dragged chart price to the ticker's tick size (or 2 decimals). */
export function roundPriceForTick(price, tickSize) {
  if (!positive(price)) return null;
  const step = positive(Number(tickSize)) ? Number(tickSize) : 0.01;
  const snapped = Math.max(step, Math.round(price / step) * step);
  const decimals = Math.min(6, Math.max(0, Math.ceil(-Math.log10(step) - 1e-9)));
  return Number(snapped.toFixed(decimals));
}

function formatInputPrice(price, tickSize) {
  if (!positive(price)) return '';
  const step = positive(Number(tickSize)) ? Number(tickSize) : 0.01;
  const decimals = Math.min(6, Math.max(2, Math.ceil(-Math.log10(step) - 1e-9)));
  return String(Number(price.toFixed(decimals)));
}

/** Extract entry, stop and up to 3 active SELL LMT targets from a /api/levels payload.
 *
 * When no open position exists, falls back to the current live or previous-close quote
 * as the default entry price.
 */
export function extractPositionPlan(payload, currency) {
  const quotePrice = positive(Number(payload?.quote?.current_price))
    ? Number(payload.quote.current_price)
    : null;
  const empty = {
    entryPrice: quotePrice,
    entryQty: null,
    stopPrice: null,
    tps: [
      { price: null, qty: null },
      { price: null, qty: null },
      { price: null, qty: null },
    ],
  };
  const pos = payload?.position;
  if (!pos || (currency && pos.currency && pos.currency !== currency)) return empty;

  const entryPrice = positive(Number(pos.average_cost)) ? Number(pos.average_cost) : quotePrice;
  const entryQty = parsePositiveInt(pos.quantity);
  const stopPrice = positive(Number(pos.stop)) ? Number(pos.stop) : null;

  const sellOrders = (payload.active_orders || [])
    .filter(order => String(order.side || '').toUpperCase() === 'SELL' && String(order.type || '').toUpperCase() === 'LMT')
    .map(order => ({
      id: Number(order.id) || 0,
      price: positive(Number(order.limit)) ? Number(order.limit) : positive(Number(order.price)) ? Number(order.price) : null,
      qty: parsePositiveInt(order.remaining) ?? parsePositiveInt(order.quantity),
    }))
    .filter(order => order.price !== null && order.qty !== null)
    .sort((a, b) => a.price - b.price || a.id - b.id)
    .slice(0, 3);

  const tps = [0, 1, 2].map(i => ({
    price: sellOrders[i]?.price ?? null,
    qty: sellOrders[i]?.qty ?? null,
  }));

  return { entryPrice, entryQty, stopPrice, tps };
}

/** Compute Market Position risk % (portfolio), individual TP RRs, weighted RR and max qty. */
export function computeCalculatorMetrics(plan, settings = {}, currency = '') {
  const cur = String(currency || '').trim().toUpperCase();
  const portfolio = cur === 'EUR'
    ? parsePositiveNumber(settings.portfolio_value_eur)
    : cur === 'USD'
      ? parsePositiveNumber(settings.portfolio_value_usd)
      : null;
  const maxRiskFraction = parsePositiveNumber(settings.max_risk_fraction);
  const targetRiskReward = parsePositiveNumber(settings.target_risk_reward);

  const { entryPrice, entryQty, stopPrice, tps = [] } = plan;
  const risk = positive(entryPrice) && positive(stopPrice) && stopPrice < entryPrice
    ? entryPrice - stopPrice
    : null;
  const budget = portfolio !== null && maxRiskFraction !== null ? portfolio * maxRiskFraction : null;
  const recommendedQty = risk !== null && budget !== null ? Math.floor(budget / risk) : null;
  const loss = risk !== null && positive(entryQty) ? risk * entryQty : null;
  const lossFraction = loss !== null && portfolio !== null ? loss / portfolio : null;
  const riskWithinLimit = lossFraction !== null && maxRiskFraction !== null
    ? lossFraction <= maxRiskFraction
    : null;

  const targetRrs = [0, 1, 2].map(i => {
    const tp = tps[i];
    if (risk === null || !positive(tp?.price) || tp.price <= entryPrice) return null;
    return (tp.price - entryPrice) / risk;
  });
  const targetMeets = targetRrs.map(rr =>
    rr !== null && targetRiskReward !== null ? rr >= targetRiskReward : null,
  );

  let weightedRewardSum = 0;
  let weightedQtySum = 0;
  for (let i = 0; i < 3; i += 1) {
    const tp = tps[i];
    if (risk !== null && positive(tp?.price) && tp.price > entryPrice && positive(tp?.qty)) {
      weightedRewardSum += (tp.price - entryPrice) * tp.qty;
      weightedQtySum += tp.qty;
    }
  }
  const weightedRr = risk !== null && weightedQtySum > 0
    ? (weightedRewardSum / weightedQtySum) / risk
    : null;
  const rrMeetsTarget = weightedRr !== null && targetRiskReward !== null
    ? weightedRr >= targetRiskReward
    : null;
  const stopDeltaPct = computePriceDeltaPct(stopPrice, entryPrice);
  const targetDeltaPcts = [0, 1, 2].map(i => computePriceDeltaPct(tps[i]?.price, entryPrice));

  return {
    portfolio,
    maxRiskFraction,
    targetRiskReward,
    risk,
    recommendedQty,
    lossFraction,
    riskWithinLimit,
    stopDeltaPct,
    targetDeltaPcts,
    targetRrs,
    targetMeets,
    weightedRr,
    rrMeetsTarget,
  };
}

/** Convert the current calculator plan into draggable thick chart overlay lines. */
export function buildCalculatorChartLevels(plan, metrics) {
  const levels = [];
  if (positive(plan.entryPrice)) {
    levels.push({
      id: 'entry',
      kind: 'calc_entry',
      label: 'Calc Acquisto',
      price: plan.entryPrice,
      detail: positive(plan.entryQty) ? `× ${plan.entryQty}` : '',
    });
  }
  if (positive(plan.stopPrice)) {
    const stopDetail = metrics?.lossFraction != null
      ? `−${percentFormat.format(metrics.lossFraction * 100)}%`
      : '';
    levels.push({
      id: 'stop',
      kind: 'calc_stop',
      label: 'Calc Stop',
      price: plan.stopPrice,
      detail: stopDetail,
    });
  }
  for (let i = 0; i < 3; i += 1) {
    const tp = plan.tps?.[i];
    if (!positive(tp?.price)) continue;
    const rr = metrics?.targetRrs?.[i];
    const parts = [];
    if (positive(tp.qty)) parts.push(`× ${tp.qty}`);
    if (rr != null) parts.push(`RR ${rrFormat.format(rr)}`);
    levels.push({
      id: `tp${i + 1}`,
      kind: 'calc_target',
      label: `Calc TP${i + 1}`,
      price: tp.price,
      detail: parts.join(' · '),
    });
  }
  return levels;
}

/** Wire the compact movable position calculator popup with bidirectional chart lines. */
export function setupCalculator(chart, { onStopSaved, onSavePlan } = {}) {
  const byId = id => document.getElementById(id);
  const toggleBtn = byId('calculator-toggle');
  const panel = byId('calculator-panel');
  const header = byId('calculator-header');
  const titleEl = byId('calculator-title');
  const resetBtn = byId('calculator-reset');
  const closeBtn = byId('calculator-close');
  const maxQtyBtn = byId('calc-max-qty');
  const saveStopBtn = byId('calc-save-stop');
  const stopLossPctEl = byId('calc-stop-loss-pct');
  const stopDeltaPctEl = byId('calc-stop-delta-pct');
  const avgRrEl = byId('calc-avg-rr');
  const noteEl = byId('calc-note');

  const inputs = {
    entryQty: byId('calc-entry-qty'),
    entryPrice: byId('calc-entry-price'),
    stopPrice: byId('calc-stop-price'),
    tp1Qty: byId('calc-tp1-qty'),
    tp1Price: byId('calc-tp1-price'),
    tp2Qty: byId('calc-tp2-qty'),
    tp2Price: byId('calc-tp2-price'),
    tp3Qty: byId('calc-tp3-qty'),
    tp3Price: byId('calc-tp3-price'),
  };
  const tpRrEls = [byId('calc-tp1-rr'), byId('calc-tp2-rr'), byId('calc-tp3-rr')];
  const tpDeltaEls = [byId('calc-tp1-delta-pct'), byId('calc-tp2-delta-pct'), byId('calc-tp3-delta-pct')];

  let open = false;
  let currentItem = null;
  let currentPayload = null;
  let savedPlan = null;
  let dirty = false;
  let editSeq = 0;
  let settings = null;
  let settingsLoading = false;
  const savingListings = new Set();
  let feedback = null;
  let positioned = false;
  let pos = { x: 16, y: 88 };

  const isSavingCurrent = () => Boolean(currentItem && savingListings.has(listingKey(currentItem)));

  async function ensureSettings() {
    if (settings?.status === 'ok' || settingsLoading) return;
    settingsLoading = true;
    try {
      const response = await fetch('/api/calculator-settings', { headers: { Accept: 'application/json' } });
      if (response.ok) settings = await response.json();
    } catch {
      // Keep calculator usable even when Market Config thresholds are temporarily unavailable.
    } finally {
      settingsLoading = false;
      if (open) recalculate();
    }
  }

  function readPlan() {
    return {
      entryQty: parsePositiveInt(inputs.entryQty.value),
      entryPrice: parsePositiveNumber(inputs.entryPrice.value),
      stopPrice: parsePositiveNumber(inputs.stopPrice.value),
      tps: [
        { qty: parsePositiveInt(inputs.tp1Qty.value), price: parsePositiveNumber(inputs.tp1Price.value) },
        { qty: parsePositiveInt(inputs.tp2Qty.value), price: parsePositiveNumber(inputs.tp2Price.value) },
        { qty: parsePositiveInt(inputs.tp3Qty.value), price: parsePositiveNumber(inputs.tp3Price.value) },
      ],
    };
  }

  function writePlan(plan) {
    const tick = currentItem?.tick_size;
    inputs.entryQty.value = plan.entryQty != null ? String(plan.entryQty) : '';
    inputs.entryPrice.value = formatInputPrice(plan.entryPrice, tick);
    inputs.stopPrice.value = formatInputPrice(plan.stopPrice, tick);
    inputs.tp1Qty.value = plan.tps[0]?.qty != null ? String(plan.tps[0].qty) : '';
    inputs.tp1Price.value = formatInputPrice(plan.tps[0]?.price, tick);
    inputs.tp2Qty.value = plan.tps[1]?.qty != null ? String(plan.tps[1].qty) : '';
    inputs.tp2Price.value = formatInputPrice(plan.tps[1]?.price, tick);
    inputs.tp3Qty.value = plan.tps[2]?.qty != null ? String(plan.tps[2].qty) : '';
    inputs.tp3Price.value = formatInputPrice(plan.tps[2]?.price, tick);
  }

  function setBadgeState(element, ok) {
    element.dataset.state = ok == null ? 'neutral' : ok ? 'ok' : 'bad';
  }

  function handleChartDrag(lineId, rawPrice) {
    const snapped = roundPriceForTick(rawPrice, currentItem?.tick_size);
    if (!positive(snapped)) return;
    const formatted = formatInputPrice(snapped, currentItem?.tick_size);
    const map = {
      entry: inputs.entryPrice,
      stop: inputs.stopPrice,
      tp1: inputs.tp1Price,
      tp2: inputs.tp2Price,
      tp3: inputs.tp3Price,
    };
    const input = map[lineId];
    if (!input) return;
    input.value = formatted;
    dirty = true;
    editSeq += 1;
    feedback = null;
    recalculate();
  }

  function formatDeltaCell(element, pct) {
    if (!element) return;
    if (pct == null || !Number.isFinite(pct)) {
      element.textContent = '—';
      element.dataset.state = 'neutral';
      return;
    }
    const clean = Math.abs(pct) < 0.05 ? 0 : pct;
    element.textContent = `${deltaPercentFormat.format(clean)}%`;
    element.dataset.state = clean > 0 ? 'ok' : clean < 0 ? 'bad' : 'neutral';
  }

  function plansEqual(a, b) {
    return JSON.stringify(serializeCalculatorPlan(a)) === JSON.stringify(serializeCalculatorPlan(b));
  }

  function positionWithChangedStop(plan) {
    const activePos = currentPayload?.position && currentPayload.position.currency === currentItem?.currency
      ? currentPayload.position
      : null;
    const savedStop = positive(Number(activePos?.stop)) ? Number(activePos.stop) : null;
    const hasStopChange = Boolean(activePos?.account && activePos?.conid)
      && positive(plan.stopPrice)
      && (savedStop === null || Math.abs(plan.stopPrice - savedStop) > 1e-9);
    return hasStopChange ? activePos : null;
  }

  function recalculate() {
    const plan = readPlan();
    const metrics = computeCalculatorMetrics(plan, settings || {}, currentItem?.currency);

    formatDeltaCell(stopDeltaPctEl, metrics.stopDeltaPct);
    if (metrics.lossFraction != null) {
      stopLossPctEl.textContent = `−${percentFormat.format(metrics.lossFraction * 100)}%`;
      stopLossPctEl.title = metrics.maxRiskFraction != null
        ? `Perdita allo stop su portafoglio (soglia max ${percentFormat.format(metrics.maxRiskFraction * 100)}%)`
        : 'Perdita allo stop su portafoglio';
    } else {
      stopLossPctEl.textContent = '—';
      stopLossPctEl.removeAttribute('title');
    }
    setBadgeState(stopLossPctEl, metrics.riskWithinLimit);

    for (let i = 0; i < 3; i += 1) {
      formatDeltaCell(tpDeltaEls[i], metrics.targetDeltaPcts[i]);
      const rr = metrics.targetRrs[i];
      tpRrEls[i].textContent = rr != null ? rrFormat.format(rr) : '—';
      setBadgeState(tpRrEls[i], metrics.targetMeets[i]);
    }

    if (metrics.weightedRr != null) {
      avgRrEl.textContent = rrFormat.format(metrics.weightedRr);
      avgRrEl.title = metrics.targetRiskReward != null
        ? `RR medio ponderato (obiettivo ${rrFormat.format(metrics.targetRiskReward)})`
        : 'RR medio ponderato';
    } else {
      avgRrEl.textContent = '—';
      avgRrEl.removeAttribute('title');
    }
    setBadgeState(avgRrEl, metrics.rrMeetsTarget);

    maxQtyBtn.disabled = !(metrics.recommendedQty > 0);
    maxQtyBtn.title = metrics.recommendedQty > 0
      ? `Imposta quantità massima consentita (${metrics.recommendedQty})`
      : 'Inserisci acquisto e stop per calcolare la quantità massima';

    const hasStopChange = Boolean(positionWithChangedStop(plan));
    const hasAnyValue = plan.entryPrice !== null || plan.entryQty !== null || plan.stopPrice !== null
      || plan.tps.some(tp => tp.price !== null || tp.qty !== null);
    const hasPlanChange = hasAnyValue && (!savedPlan || !plansEqual(plan, savedPlan));
    const canSave = Boolean(currentItem?.exchange) && (hasPlanChange || hasStopChange);
    const saving = isSavingCurrent();
    saveStopBtn.disabled = saving || !canSave;
    saveStopBtn.classList.toggle('is-saving', saving);
    saveStopBtn.setAttribute('aria-busy', String(saving));
    saveStopBtn.title = saving
      ? 'Salvataggio in corso…'
      : hasStopChange
        ? 'Salva simulazione per il ticker e aggiorna stop loss in Market Position'
        : hasPlanChange
          ? 'Salva valori calcolatrice per questo ticker'
          : 'Valori calcolatrice già salvati';

    if (feedback) {
      noteEl.textContent = feedback.text;
      noteEl.dataset.state = feedback.state;
      noteEl.hidden = false;
    } else if (plan.entryPrice != null && plan.stopPrice != null && plan.stopPrice >= plan.entryPrice) {
      noteEl.textContent = 'Stop ≥ acquisto: rischio e RR non calcolabili.';
      delete noteEl.dataset.state;
      noteEl.hidden = false;
    } else if (currentItem && !['EUR', 'USD'].includes(String(currentItem.currency || '').toUpperCase())) {
      noteEl.textContent = 'Soglia portafoglio disponibile solo per EUR e USD.';
      delete noteEl.dataset.state;
      noteEl.hidden = false;
    } else if (settings && (metrics.portfolio == null || metrics.maxRiskFraction == null)) {
      noteEl.textContent = 'Soglie portafoglio/rischio non configurate in Position.';
      delete noteEl.dataset.state;
      noteEl.hidden = false;
    } else {
      noteEl.textContent = '';
      delete noteEl.dataset.state;
      noteEl.hidden = true;
    }

    if (open) {
      chart.setCalculatorLevels(buildCalculatorChartLevels(plan, metrics), handleChartDrag);
    }
  }

  function applyPosition(force = false) {
    if (!force && dirty) return;
    const basePlan = extractPositionPlan(currentPayload, currentItem?.currency);
    const plan = savedPlan
      ? {
          ...savedPlan,
          entryPrice: savedPlan.entryPrice ?? basePlan.entryPrice,
        }
      : basePlan;
    writePlan(plan);
    dirty = false;
    recalculate();
  }

  function placePanel(x, y) {
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    const width = panel.offsetWidth || 300;
    const height = panel.offsetHeight || 260;
    pos = {
      x: Math.round(clamp(x, 6, Math.max(6, vw - Math.min(width, vw - 12) - 6))),
      y: Math.round(clamp(y, 42, Math.max(42, vh - Math.min(height, vh - 48) - 6))),
    };
    panel.style.left = pos.x + 'px';
    panel.style.top = pos.y + 'px';
  }

  function updateHeading() {
    titleEl.textContent = currentItem
      ? `Calcolatrice · ${currentItem.ticker}${currentItem.currency ? ' (' + currentItem.currency + ')' : ''}`
      : 'Calcolatrice';
  }

  function setOpen(next) {
    if (next === open) return;
    if (next && !currentItem) return;
    open = next;
    panel.hidden = !open;
    toggleBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      updateHeading();
      if (!positioned) {
        const chartRect = document.getElementById('chart')?.getBoundingClientRect();
        placePanel((chartRect?.left ?? 12) + 12, (chartRect?.top ?? 80) + 12);
        positioned = true;
      } else {
        placePanel(pos.x, pos.y);
      }
      applyPosition(false);
      void ensureSettings();
      inputs.entryPrice.focus();
    } else {
      chart.setCalculatorLevels([]);
      toggleBtn.focus();
    }
  }

  toggleBtn.addEventListener('click', () => setOpen(!open));
  closeBtn.addEventListener('click', () => setOpen(false));
  resetBtn.addEventListener('click', async () => {
    const resetKey = listingKey(currentItem);
    if (!resetKey) return;
    const hadSaved = Boolean(savedPlan);
    const resetEditSeq = ++editSeq;
    if (hadSaved && onSavePlan && currentItem?.exchange) {
      try {
        await onSavePlan({ clear_calculator: true });
      } catch {
        // Continue local reset even if clearing remote draft fails.
      }
      if (listingKey(currentItem) !== resetKey) return;
      savedPlan = null;
      if (editSeq !== resetEditSeq) {
        recalculate();
        return;
      }
    }
    const basePlan = extractPositionPlan(currentPayload, currentItem?.currency);
    const hasPos = Boolean(currentPayload?.position && currentPayload.position.currency === currentItem?.currency);
    if (hadSaved || (hasPos && dirty)) {
      writePlan(basePlan);
      dirty = false;
    } else {
      writePlan({ ...extractPositionPlan(null), entryPrice: basePlan.entryPrice });
      dirty = true;
    }
    feedback = null;
    recalculate();
  });
  maxQtyBtn.addEventListener('click', () => {
    const metrics = computeCalculatorMetrics(readPlan(), settings || {}, currentItem?.currency);
    if (!(metrics.recommendedQty > 0)) return;
    inputs.entryQty.value = String(metrics.recommendedQty);
    dirty = true;
    editSeq += 1;
    feedback = null;
    recalculate();
  });

  saveStopBtn.addEventListener('click', async () => {
    const saveKey = listingKey(currentItem);
    if (!saveKey || savingListings.has(saveKey) || !currentItem?.exchange) return;
    const plan = readPlan();
    const activePos = positionWithChangedStop(plan);
    const saveEditSeq = editSeq;
    savingListings.add(saveKey);
    feedback = null;
    recalculate();
    try {
      const serialized = serializeCalculatorPlan(plan);
      if (onSavePlan) {
        await onSavePlan({ calculator: serialized });
      }
      if (listingKey(currentItem) === saveKey) {
        savedPlan = deserializeCalculatorPlan(serialized);
        if (editSeq === saveEditSeq) dirty = false;
      }
      if (activePos) {
        const response = await fetch('/api/position-stop', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ account: activePos.account, conid: Number(activePos.conid), price: plan.stopPrice }),
        });
        if (!response.ok) {
          let detail = 'Salvataggio stop non riuscito.';
          try {
            const body = await response.json();
            if (typeof body?.detail === 'string') detail = body.detail;
          } catch {}
          throw new Error(detail);
        }
        activePos.stop = String(plan.stopPrice);
        if (listingKey(currentItem) === saveKey) {
          feedback = { text: 'Valori salvati e stop aggiornato.', state: 'ok' };
          onStopSaved?.();
        }
      } else if (listingKey(currentItem) === saveKey) {
        feedback = { text: 'Valori calcolatrice salvati.', state: 'ok' };
      }
    } catch (error) {
      if (listingKey(currentItem) === saveKey) {
        feedback = { text: error instanceof Error ? error.message : 'Salvataggio non riuscito.', state: 'bad' };
      }
    } finally {
      savingListings.delete(saveKey);
      if (listingKey(currentItem) === saveKey) recalculate();
    }
  });

  for (const input of Object.values(inputs)) {
    input.addEventListener('input', () => {
      dirty = true;
      editSeq += 1;
      feedback = null;
      recalculate();
    });
  }

  header.addEventListener('pointerdown', event => {
    if (event.button !== 0 || event.target.closest('button')) return;
    const startX = event.clientX;
    const startY = event.clientY;
    const origin = { ...pos };
    const pointerId = event.pointerId;
    header.setPointerCapture(pointerId);
    event.preventDefault();

    function move(moveEvent) {
      if (moveEvent.pointerId !== pointerId) return;
      placePanel(origin.x + moveEvent.clientX - startX, origin.y + moveEvent.clientY - startY);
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

  window.addEventListener('resize', () => {
    if (open) placePanel(pos.x, pos.y);
  });

  return {
    select(item) {
      const changed = listingKey(currentItem) !== listingKey(item);
      currentItem = item || null;
      toggleBtn.disabled = !currentItem && !open;
      if (!changed) return;
      editSeq += 1;
      currentPayload = null;
      savedPlan = null;
      dirty = false;
      feedback = null;
      updateHeading();
      if (!currentItem) {
        if (open) setOpen(false);
        return;
      }
      if (open) applyPosition(true);
    },
    setSavedPlan(raw, item) {
      if (!item || listingKey(item) !== listingKey(currentItem)) return;
      savedPlan = deserializeCalculatorPlan(raw);
      if (open && !dirty) applyPosition(true);
    },
    updatePosition(payload, item) {
      if (!item || listingKey(item) !== listingKey(currentItem)) return;
      currentPayload = payload;
      if (open && !dirty) applyPosition(true);
    },
  };
}
