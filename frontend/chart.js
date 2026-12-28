import { formatDrawingPrice } from './drawingTools.js';
import { DASH_PATTERNS, DEFAULT_CUSTOM_POC_OPTIONS, resolveLineStyles } from './lineConfig.js';

const AXIS_WIDTH = 88;
const TIME_HEIGHT = 29;
const DEFAULT_SPACING = 7;
const MIN_SPACING = 1.6;
const MAX_SPACING = 48;
const RIGHT_MARGIN = 28;
const POC_HANDLE_SIZE = 8;
const POC_HANDLE_STEP = POC_HANDLE_SIZE + 2;
const POC_SETTINGS_SIZE = 30;
const POC_SETTINGS_GAP = 3;
const DAY_MS = 86400000;
const DEFAULT_SESSION_ZONE = 'Europe/Rome';
const FONT = '12px "Segoe UI", system-ui, sans-serif';
const COLORS = {
  surface: '#ffffff', band: '#f5f8fc', overlay: '#ffffffdd', grid: '#edf1f5', border: '#dce4ed', text: '#506277',
  up: '#008477', down: '#cb4d59', crosshair: '#71859a', label: '#243447',
};
const priceFormats = new Map();

const formatPrice = (value, digits) => {
  if (!priceFormats.has(digits)) {
    priceFormats.set(digits, new Intl.NumberFormat('it-IT', {
      minimumFractionDigits: digits, maximumFractionDigits: digits,
    }));
  }
  return priceFormats.get(digits).format(value);
};

const formatters = {
  date: new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeZone: 'UTC' }),
  hour: new Intl.DateTimeFormat('it-IT', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Rome',
  }),
  dayTick: new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short', timeZone: 'UTC' }),
  monthTick: new Intl.DateTimeFormat('it-IT', { month: 'short', year: '2-digit', timeZone: 'UTC' }),
  hourTick: new Intl.DateTimeFormat('it-IT', {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Rome',
  }),
  hourDayTick: new Intl.DateTimeFormat('it-IT', {
    day: 'numeric', month: 'short', timeZone: 'Europe/Rome',
  }),
};

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

const sessionDateFormatter = timeZone => new Intl.DateTimeFormat('it-IT', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
});

function calendarBand(time, timeframe) {
  if (timeframe === 'M') {
    const date = new Date(time);
    return date.getUTCFullYear() % 2 !== 0;
  }
  if (timeframe === 'W') {
    const date = new Date(time);
    return (date.getUTCFullYear() * 12 + date.getUTCMonth()) % 2 !== 0;
  }
  // The Unix epoch is Thursday. Shift the week boundary to Monday.
  return Math.floor((time + 3 * DAY_MS) / (7 * DAY_MS)) % 2 !== 0;
}


function hexToRgba(hex, alpha) {
  if (typeof hex !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(hex)) return `rgba(100, 116, 139, ${alpha})`;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// D/W retain market-date labels. Market Data stores modern H timestamps in UTC.
export function candleTime(key) {
  return Date.parse(key.length === 10 ? key : key.replace(' ', 'T') + 'Z');
}

export function weeklyBusinessDate(isoDate) {
  if (typeof isoDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const parsed = new Date(isoDate + 'T00:00:00Z');
  if (!Number.isFinite(parsed.getTime())) return null;
  const weekday = (parsed.getUTCDay() + 6) % 7; // Monday = 0 .. Sunday = 6
  const delta = (4 - weekday + 7) % 7;
  const friday = new Date(parsed.getTime() + delta * 86400000);
  return friday.toISOString().slice(0, 10);
}

export function monthlyBusinessDate(isoDate) {
  if (typeof isoDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const parsed = new Date(isoDate + 'T00:00:00Z');
  if (!Number.isFinite(parsed.getTime())) return null;
  const monthEnd = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth() + 1, 0));
  return monthEnd.toISOString().slice(0, 10);
}

function lowerBound(bars, time) {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].time < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const volumeExtents = new WeakMap();

function volumeExtent(rows) {
  let extent = volumeExtents.get(rows);
  if (extent) return extent;
  let previous = -Infinity;
  let maxVolume = 0;
  let ordered = true;
  for (const [price, volume] of rows) {
    if (!Number.isFinite(price) || price < previous) ordered = false;
    previous = price;
    if (Number.isFinite(volume)) maxVolume = Math.max(maxVolume, volume);
  }
  extent = { maxVolume, ordered };
  volumeExtents.set(rows, extent);
  return extent;
}

function visibleVolumeRows(rows, min, max) {
  // Profile rows are replaced when data changes. For an unordered payload
  // retain its original path rather than treating it as a sorted profile.
  if (!volumeExtent(rows).ordered) return rows;
  if (rows[0][0] > max || rows.at(-1)[0] < min) return [];
  function firstAtOrAbove(price) {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (rows[mid][0] < price) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }
  // Keep the adjacent points so strokes and fills cross the Canvas clip edge.
  const start = Math.max(0, firstAtOrAbove(min) - 1);
  const end = Math.min(rows.length, firstAtOrAbove(max) + 1);
  return start === 0 && end === rows.length ? rows : rows.slice(start, end);
}

function nearestIndex(bars, time, timeframe) {
  const lo = lowerBound(bars, time);
  if (timeframe === 'W' && lo < bars.length && bars[lo].time - time < 7 * 86400000) return lo;
  if (timeframe === 'M' && lo < bars.length && bars[lo].time - time < 32 * 86400000) return lo;
  if (lo === bars.length || (lo > 0 && time - bars[lo - 1].time <= bars[lo].time - time)) return lo - 1;
  return lo;
}

function niceStep(span, count) {
  const rough = span / count;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  return ([1, 2, 2.5, 5, 10].find(step => step * magnitude >= rough) ?? 10) * magnitude;
}

export class CandleChart {
  constructor(container, plot, overlay, { onHover, onNearStart, onAutoScaleChange, pocSettingsLayer, scrollLatestButton, centerLiveButton }) {
    this.container = container;
    this.plot = plot;
    this.overlay = overlay;
    this.ctx = plot.getContext('2d', { alpha: false });
    this.cursorCtx = overlay.getContext('2d');
    this.onHover = onHover;
    this.onNearStart = onNearStart;
    this.onAutoScaleChange = onAutoScaleChange;
    this.pocSettingsLayer = pocSettingsLayer;
    this.scrollLatestButton = scrollLatestButton ?? null;
    this.centerLiveButton = centerLiveButton ?? null;
    for (const [button, onClick] of [
      [this.scrollLatestButton, () => this.scrollToLatest()],
      [this.centerLiveButton, () => this.centerLivePrice()],
    ]) {
      if (!button) continue;
      button.addEventListener('pointerdown', event => event.stopPropagation());
      button.addEventListener('dblclick', event => event.stopPropagation());
      button.addEventListener('pointermove', event => {
        event.stopPropagation();
        if (!this.hover) return;
        this.hover = null;
        this.schedule();
      });
      button.addEventListener('click', onClick);
    }
    pocSettingsLayer.addEventListener('pointerdown', event => event.stopPropagation());
    pocSettingsLayer.addEventListener('pointermove', event => {
      event.stopPropagation();
      if (!this.hover) return;
      this.hover = null;
      this.schedule();
    });
    this.colors = { ...COLORS };
    this.bars = [];
    this.timeBandsVisible = true;
    this.sessionTimeZone = DEFAULT_SESSION_ZONE;
    this.sessionDate = sessionDateFormatter(DEFAULT_SESSION_ZONE);
    this.hourlyDates = new Map();
    this.hourlyShades = new Map();
    this.levels = [];
    this.bidAskLevels = [];
    this.calculatorLevels = [];
    this.onCalculatorDrag = null;
    this.levelsVisible = true;
    this.volumeProfile = null;
    this.customPocs = [];
    this.pocOptions = { poc_all: false, poc_high: false, poc_custom: false };
    this.poccSelected = false;
    this.poccPlacement = null;
    this.onPoccMove = null;
    this.onPoccDelete = null;
    this.onPoccSelect = null;
    this.lineStyles = {};
    this.spacing = DEFAULT_SPACING;
    this.right = 0;
    this.frame = 0;
    this.wheels = [];

    new ResizeObserver(() => this.resize()).observe(container);
    window.addEventListener('resize', () => this.resize());
    container.addEventListener('wheel', event => this.wheel(event), { passive: false });
    container.addEventListener('pointerdown', event => this.pointerDown(event));
    container.addEventListener('pointermove', event => this.pointerMove(event));
    for (const event of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      container.addEventListener(event, pointer => this.pointerUp(pointer));
    }
    container.addEventListener('pointerleave', () => {
      this.hover = null;
      this.schedule();
    });
    container.addEventListener('dblclick', event => {
      if (this.point(event).x >= this.plotWidth) {
        this.setAutoScale(true);
      }
    });
    this.resize();
  }

  isAutoScale() {
    return !this.manualRange;
  }

  setAutoScale(enabled) {
    if (enabled) {
      this.manualRange = null;
    } else if (!this.manualRange && this.range) {
      this.manualRange = { ...this.range };
    }
    this.onAutoScaleChange?.(this.isAutoScale());
    this.schedule(true);
  }

  setTheme() {
    const style = getComputedStyle(document.documentElement);
    for (const key of Object.keys(COLORS)) {
      this.colors[key] = style.getPropertyValue('--chart-' + key).trim() || COLORS[key];
    }
    for (const key of ['entry', 'stop', 'target', 'buy_order', 'reached', 'live']) {
      this.colors[key] = style.getPropertyValue('--level-' + key).trim();
    }
    this.schedule(true);
  }

  setTimeBands(visible) {
    this.timeBandsVisible = visible;
    this.schedule(true);
  }

  setSessionTimeZone(timeZone = DEFAULT_SESSION_ZONE) {
    if (timeZone === this.sessionTimeZone) return;
    try {
      this.sessionDate = sessionDateFormatter(timeZone);
    } catch (error) {
      if (error instanceof RangeError) return;
      throw error;
    }
    this.sessionTimeZone = timeZone;
    this.hourlyDates.clear();
    this.hourlyShades.clear();
    this.updateHourlyBands();
    this.schedule(true);
  }

  updateHourlyBands() {
    if (this.timeframe !== 'H' && this.timeframe !== '4H') return;
    const days = [];
    for (const { time } of this.bars) {
      let day = this.hourlyDates.get(time);
      if (day === undefined) {
        day = this.sessionDate.format(time);
        this.hourlyDates.set(time, day);
      }
      if (day !== days.at(-1)) days.push(day);
    }
    // Preserve the phase of a loaded session when older candles arrive.
    const anchor = Math.max(0, days.findIndex(day => this.hourlyShades.has(day)));
    const anchoredShade = this.hourlyShades.get(days[anchor]) ?? false;
    this.hourlyShades = new Map(days.map((day, index) => [
      day, anchoredShade !== (Math.abs(index - anchor) % 2 === 1),
    ]));
  }

  resize() {
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    const ratio = window.devicePixelRatio || 1;
    if (width === this.width && height === this.height && ratio === this.ratio) return;
    this.width = width;
    this.height = height;
    this.ratio = ratio;
    this.plotWidth = Math.max(0, width - AXIS_WIDTH);
    this.plotHeight = Math.max(0, height - TIME_HEIGHT);
    for (const [canvas, context] of [[this.plot, this.ctx], [this.overlay, this.cursorCtx]]) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      context.setTransform(width ? canvas.width / width : 1, 0, 0, height ? canvas.height / height : 1, 0, 0);
      context.font = FONT;
    }
    this.schedule(true);
  }

  setSeries(bars, timeframe, anchor = null, hasOlderBars = false) {
    this.bars = bars;
    this.hasOlderBars = hasOlderBars;
    this.timeframe = timeframe;
    this.hourlyDates.clear();
    this.hourlyShades.clear();
    this.updateHourlyBands();
    this.spacing = DEFAULT_SPACING;
    const latest = bars.length - 1;
    const at = anchor && bars.length && anchor.time >= bars[0].time && anchor.time <= bars[latest].time
      ? nearestIndex(bars, anchor.time, timeframe) : latest;
    const offset = at === latest ? RIGHT_MARGIN : (1 - anchor.fraction) * this.plotWidth;
    this.right = at + offset / this.spacing;
    this.manualRange = null;
    this.range = null;
    this.hover = null;
    this.drag = null;
    this.wheels.length = 0;
    this.container.style.cursor = '';
    this.onAutoScaleChange?.(true);
    this.schedule(true);
  }

  // Overlay changes preserve time zoom, scrolling and the manual price scale.
  setLevels(levels, visible = true, bidAskLevels = []) {
    this.levels = levels.filter(level => Number.isFinite(level.price) && level.price > 0);
    this.levelsVisible = visible;
    this.bidAskLevels = bidAskLevels;
    this.schedule(true);
  }

  setCalculatorLevels(levels, onDrag = null) {
    this.calculatorLevels = (levels || []).filter(level => Number.isFinite(level.price) && level.price > 0);
    this.onCalculatorDrag = onDrag;
    this.schedule(true);
  }

  setVolumeProfile(profile, options) {
    if (profile !== undefined) this.volumeProfile = profile;
    if (options !== undefined) {
      this.pocOptions = {
        poc_all: Boolean(options.poc_all),
        poc_high: Boolean(options.poc_high),
        poc_custom: Boolean(options.poc_custom),
      };
    }
    if (!this.pocOptions.poc_custom || !this.volumeProfile?.custom_poc_date) {
      this.poccSelected = false;
    }
    this.schedule(true);
  }

  setPoccHandlers({ onMove = null, onDelete = null, onSelect = null } = {}) {
    this.onPoccMove = onMove;
    this.onPoccDelete = onDelete;
    this.onPoccSelect = onSelect;
  }

  selectPoccDate(onSelect) {
    if (onSelect) this.rangeSelection = null;
    this.poccPlacement = onSelect ? { onSelect } : null;
    if (this.pocSettingsLayer) this.pocSettingsLayer.hidden = Boolean(onSelect || this.rangeSelection);
    this.schedule();
  }

  setPoccSelected(selected) {
    const next = Boolean(selected) && this.pocOptions.poc_custom && Boolean(this.volumeProfile?.custom_poc_date);
    if (this.poccSelected === next) return;
    this.poccSelected = next;
    this.onPoccSelect?.(next);
    this.schedule(true);
  }

  setCustomPocs(profiles) {
    this.customPocs = profiles;
    this.schedule(true);
  }

  setPocResizeRanges(ranges, onResize) {
    this.pocResizeRanges = ranges;
    this.onPocResize = onResize;
    this.schedule();
  }

  setPocSettings(ranges, onOpen) {
    this.pocSettingsRanges = ranges;
    this.onPocSettings = onOpen;
    this.schedule(true);
  }

  selectPocRange(onSelect) {
    if (onSelect) this.poccPlacement = null;
    this.rangeSelection = onSelect ? { onSelect } : null;
    if (this.pocSettingsLayer) this.pocSettingsLayer.hidden = Boolean(onSelect || this.poccPlacement);
    this.schedule();
  }

  setLineStyles(styles) {
    this.lineStyles = styles && typeof styles === 'object' ? styles : {};
    this.schedule(true);
  }

  resolvedLineStyles() {
    const theme = typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'dark' ? 'dark' : 'light';
    return resolveLineStyles(this.lineStyles, theme);
  }

  levelSpan(level) {
    if (!level.startDate) return { start: 0, end: this.plotWidth, originX: null };
    const time = candleTime(level.startDate);
    if (!Number.isFinite(time) || !this.bars.length) return null;
    const first = lowerBound(this.bars, time);
    const last = this.bars.length - 1;
    if (first > last) {
      const rawStart = this.xAt(last) + this.spacing / 2;
      const start = Math.max(0, rawStart);
      const end = this.plotWidth;
      const originX = rawStart >= 0 && rawStart <= this.plotWidth ? rawStart : null;
      return start < end ? { start, end, originX } : null;
    }
    const rawStart = this.xAt(first) - this.spacing / 2;
    const start = Math.max(0, rawStart);
    const end = Math.min(this.plotWidth, this.xAt(last) + this.spacing / 2);
    const originX = rawStart >= 0 && rawStart <= this.plotWidth ? rawStart : null;
    return start < end ? { start, end, originX } : null;
  }

  visibleLevels() {
    const base = this.levelsVisible ? [...this.levels, ...this.bidAskLevels] : this.bidAskLevels;
    return this.calculatorLevels?.length ? [...base, ...this.calculatorLevels] : base;
  }

  calculatorLineAt(point) {
    if (!this.calculatorLevels?.length || !this.range || !this.onCalculatorDrag) return null;
    let best = null;
    let bestDist = 9;
    for (const level of this.calculatorLevels) {
      const dist = Math.abs(point.y - this.yAt(level.price));
      if (dist <= bestDist) {
        bestDist = dist;
        best = level;
      }
    }
    return best;
  }

  fitLevels() {
    if (!this.range) return;
    const prices = this.visibleLevels().filter(level => this.levelSpan(level)).map(level => level.price);
    if (!prices.length) return;
    const first = clamp(Math.floor(this.indexAt(0)), 0, this.bars.length - 1);
    const last = clamp(Math.ceil(this.indexAt(this.plotWidth)), first, this.bars.length - 1);
    const candles = this.bars.slice(first, last + 1);
    const min = Math.min(...candles.map(bar => bar.low), ...prices);
    const max = Math.max(...candles.map(bar => bar.high), ...prices);
    const padding = Math.max((max - min) * 0.05, max * 0.00001);
    this.manualRange = { min: min - padding, max: max + padding };
    this.onAutoScaleChange?.(false);
    this.schedule(true);
  }

  prepend(bars, hasOlderBars = false) {
    const added = bars.length - this.bars.length;
    this.bars = bars;
    this.hasOlderBars = hasOlderBars;
    this.right += added;
    this.updateHourlyBands();
    this.schedule(true);
  }

  updateLatest(bars) {
    const pinned = Math.abs(this.right - this.latestRight()) < 0.5;
    this.bars = bars;
    if (pinned) this.right = this.latestRight();
    this.updateHourlyBands();
    this.schedule(true);
  }

  resolveQuoteSessionDate(quote, lastTime) {
    const phase = String(quote.live_session || quote.price_phase || '').trim().toLowerCase();
    let sessionDate = typeof quote.price_session_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(quote.price_session_date)
      ? quote.price_session_date
      : null;
    const isPreMarket = phase === 'pre_market' || phase === 'early' || phase === 'overnight';
    if ((!sessionDate || (isPreMarket && candleTime(sessionDate) <= lastTime)) && typeof quote.price_as_of === 'string') {
      const parsed = new Date(quote.price_as_of);
      if (Number.isFinite(parsed.getTime())) {
        const timeZone = quote.exchangeTimezoneName || this.sessionTimeZone || 'UTC';
        try {
          const asOfDate = new Intl.DateTimeFormat('en-CA', {
            timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
          }).format(parsed);
          if (/^\d{4}-\d{2}-\d{2}$/.test(asOfDate) && (!sessionDate || asOfDate > sessionDate)) {
            sessionDate = asOfDate;
          }
        } catch {
          // Ignore invalid timezone names and keep sessionDate as-is.
        }
      }
    }
    return { sessionDate, phase };
  }

  applyLiveQuote(quote) {
    if (!this.bars.length) return false;
    if (!quote || (quote.price_source !== 'live' && quote.price_source !== 'last_known_quote')) return false;
    const price = Number(quote.current_price);
    if (!Number.isFinite(price) || price <= 0) return false;

    const last = this.bars.at(-1);
    const phaseLabels = { pre_market: 'Pre-market', after_hours: 'After-hours', overnight: 'Overnight', early: 'EARLY' };
    const phase = String(quote.live_session || quote.price_phase || '').trim().toLowerCase();
    const sourceTag = phaseLabels[phase] || 'live';

    const updateProvisional = () => {
      last.close = price;
      last.high = Math.max(last.high, price);
      last.low = Math.min(last.low, price);
      const parts = (last.provisionalSource || '').split('+').filter(Boolean);
      const filtered = parts.filter(part => part !== 'live' && !Object.values(phaseLabels).includes(part));
      filtered.push(sourceTag);
      last.provisionalSource = filtered.join('+');
      this.schedule(true);
      return true;
    };

    if (this.timeframe === 'H' || this.timeframe === '4H') {
      if (!last.provisional) return false;
      const rawAsOf = typeof quote.price_as_of === 'string' ? quote.price_as_of.trim() : '';
      if (!/(Z|[+-]\d{2}:\d{2})$/.test(rawAsOf)) return false;
      const asOf = Date.parse(rawAsOf);
      const windowMs = this.timeframe === '4H' ? 14_400_000 : 3_600_000;
      if (!Number.isFinite(asOf) || asOf < last.time || asOf >= last.time + windowMs) return false;
      return updateProvisional();
    }

    if (this.timeframe !== 'D' && this.timeframe !== 'W' && this.timeframe !== 'M') return false;
    const { sessionDate } = this.resolveQuoteSessionDate(quote, last.time);
    if (!sessionDate) return false;
    const targetDate = this.timeframe === 'W'
      ? weeklyBusinessDate(sessionDate)
      : this.timeframe === 'M'
        ? monthlyBusinessDate(sessionDate)
        : sessionDate;
    if (!targetDate) return false;
    const targetTime = candleTime(targetDate);
    if (!Number.isFinite(targetTime)) return false;

    if (last.provisional && last.time === targetTime) {
      return updateProvisional();
    }

    if (targetTime > last.time) {
      const liveOpen = Number(quote.live_open);
      const open = Number.isFinite(liveOpen) && liveOpen > 0 ? liveOpen : price;
      const wasLatest = Math.abs(this.right - this.latestRight()) < 0.5;
      this.bars.push({
        time: targetTime,
        open,
        high: Math.max(open, price),
        low: Math.min(open, price),
        close: price,
        provisional: true,
        provisionalSource: sourceTag,
        valid: true,
      });
      if (wasLatest) this.right = this.latestRight();
      this.schedule(true);
      return true;
    }

    return false;
  }

  anchor() {
    if (!this.bars.length || Math.abs(this.right - this.latestRight()) < 0.5) return null;
    const x = this.plotWidth / 2;
    return { time: this.bars[this.barAt(x)].time, fraction: 0.5 };
  }

  point(event) {
    const bounds = this.container.getBoundingClientRect();
    return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
  }

  indexAt(x) { return this.right + (x - this.plotWidth) / this.spacing; }
  xAt(index) { return this.plotWidth + (index - this.right) * this.spacing; }
  barAt(x) { return clamp(Math.round(this.indexAt(x)), 0, this.bars.length - 1); }
  drawingPeriodMs() {
    return (this.timeframe === 'H' ? 1 : this.timeframe === '4H' ? 4 : this.timeframe === 'W' ? 168 : this.timeframe === 'M' ? 720 : 24) * 3600000;
  }

  drawingPoint({ x, y }, { allowFuture = true, clampToPlot = true } = {}) {
    const { min, max } = this.range;
    const effectiveX = clampToPlot ? clamp(x, 0, this.plotWidth) : x;
    const effectiveY = clampToPlot ? clamp(y, 0, this.plotHeight) : y;
    const rawIndex = Math.round(this.indexAt(effectiveX));
    let time;
    if (allowFuture && rawIndex > this.bars.length - 1) {
      const steps = rawIndex - (this.bars.length - 1);
      const last = this.bars.at(-1).time;
      if (this.timeframe === 'M') {
        const lastDate = new Date(last);
        time = Date.UTC(lastDate.getUTCFullYear(), lastDate.getUTCMonth() + steps + 1, 0);
      } else {
        time = last + steps * this.drawingPeriodMs();
      }
    } else if (!clampToPlot && rawIndex < 0) {
      const first = this.bars[0].time;
      if (this.timeframe === 'M') {
        const firstDate = new Date(first);
        time = Date.UTC(firstDate.getUTCFullYear(), firstDate.getUTCMonth() + rawIndex + 1, 0);
      } else {
        time = first + rawIndex * this.drawingPeriodMs();
      }
    } else {
      time = this.bars[clamp(rawIndex, 0, this.bars.length - 1)].time;
    }
    return {
      time,
      price: Number(formatDrawingPrice(max - effectiveY / this.plotHeight * (max - min))),
    };
  }

  drawingX(time) {
    if (this.timeframe === 'D') time = Math.floor(time / 86400000) * 86400000;
    if (this.timeframe === 'W') {
      const date = new Date(time);
      const friday = Number.isFinite(date.getTime()) && weeklyBusinessDate(date.toISOString().slice(0, 10));
      if (friday) time = candleTime(friday);
    } else if (this.timeframe === 'M') {
      const date = new Date(time);
      const monthEnd = Number.isFinite(date.getTime()) && monthlyBusinessDate(date.toISOString().slice(0, 10));
      if (monthEnd) time = candleTime(monthEnd);
    }
    const first = this.bars[0].time;
    const last = this.bars.at(-1).time;
    const period = this.drawingPeriodMs();
    if (time < first) return this.xAt((time - first) / period);
    if (time > last) {
      if (this.timeframe === 'M') {
        const lastDate = new Date(last);
        const targetDate = new Date(time);
        const months = (targetDate.getUTCFullYear() - lastDate.getUTCFullYear()) * 12
          + (targetDate.getUTCMonth() - lastDate.getUTCMonth());
        return this.xAt(this.bars.length - 1 + months);
      }
      return this.xAt(this.bars.length - 1 + (time - last) / period);
    }
    return this.xAt(nearestIndex(this.bars, time, this.timeframe));
  }
  latestRight() { return this.bars.length - 1 + RIGHT_MARGIN / this.spacing; }
  scrollToLatest() {
    if (!this.bars.length) return;
    this.wheels.length = 0;
    this.right = this.latestRight();
    this.schedule(true);
  }
  syncScrollLatest() {
    if (!this.scrollLatestButton) return;
    const show = this.bars.length > 0 && Math.abs(this.right - this.latestRight()) > 0.75;
    this.scrollLatestButton.hidden = !show;
  }
  livePrice() {
    const live = this.levels?.find(level => level.kind === 'live' && Number.isFinite(level.price) && level.price > 0);
    if (live) return live.price;
    const last = this.bars.at(-1)?.close;
    return Number.isFinite(last) && last > 0 ? last : null;
  }
  centerLivePrice() {
    const price = this.livePrice();
    const current = this.manualRange ?? this.range;
    if (price === null || !current) return;
    const halfSpan = (current.max - current.min) / 2;
    if (!Number.isFinite(halfSpan) || halfSpan <= 0) return;
    this.wheels.length = 0;
    this.manualRange = { min: price - halfSpan, max: price + halfSpan };
    this.onAutoScaleChange?.(false);
    this.schedule(true);
  }
  syncCenterLive() {
    if (!this.centerLiveButton) return;
    const price = this.livePrice();
    if (price === null || !this.range || !this.plotHeight) {
      this.centerLiveButton.hidden = true;
      return;
    }
    const offset = this.yAt(price) - this.plotHeight / 2;
    if (Math.abs(offset) <= 12) {
      this.centerLiveButton.hidden = true;
      return;
    }
    const direction = offset < 0 ? 'up' : 'down';
    this.centerLiveButton.hidden = false;
    if (this.centerLiveButton.dataset) this.centerLiveButton.dataset.direction = direction;
    const label = direction === 'up'
      ? "Scorri verso l'alto per centrare il prezzo live"
      : 'Scorri verso il basso per centrare il prezzo live';
    this.centerLiveButton.setAttribute?.('aria-label', label);
    this.centerLiveButton.title = label;
  }
  clampRight() {
    const earliest = Math.min(this.latestRight(), this.plotWidth / this.spacing - 0.5);
    // Allow room on the right so zooming out can keep a bar under the pointer.
    const latest = this.bars.length - 1 + Math.max(RIGHT_MARGIN, this.plotWidth - RIGHT_MARGIN) / this.spacing;
    this.right = clamp(this.right, earliest, latest);
  }

  wheel(event) {
    if (!this.bars.length || event.ctrlKey || this.drag?.resize || this.drawingTools?.drag) return;
    const { x, y } = this.point(event);
    if (y >= this.plotHeight) return;
    event.preventDefault();
    const vertical = x >= this.plotWidth;
    const delta = vertical ? event.deltaY : (event.deltaY || event.deltaX);
    if (!delta) return;
    if (!vertical && !this.wheels.length &&
        (delta > 0 ? this.spacing === MIN_SPACING : this.spacing === MAX_SPACING)) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? this.plotHeight : 1;
    this.wheels.push({ vertical, x, y, delta: clamp(delta * unit, -220, 220) });
    this.schedule();
  }

  applyWheels() {
    const { spacing, right, manualRange } = this;
    for (const { vertical, x, y, delta } of this.wheels) {
      if (vertical) {
        if (!this.range) continue;
        const { min, max } = this.manualRange ?? this.range;
        const fraction = clamp(1 - y / this.plotHeight, 0, 1);
        const price = min + (max - min) * fraction;
        const span = (max - min) * Math.exp(delta * 0.0022);
        if (span !== max - min && span > Math.max(Math.abs(price) * 1e-10, 1e-12) && span < Math.max(1, Math.abs(price)) * 1e8) {
          this.manualRange = { min: price - span * fraction, max: price + span * (1 - fraction) };
        }
      } else {
        const nextSpacing = clamp(this.spacing * Math.exp(-delta * 0.0022), MIN_SPACING, MAX_SPACING);
        if (nextSpacing === this.spacing) continue;
        const index = this.indexAt(x);
        this.spacing = nextSpacing;
        this.right = index + (this.plotWidth - x) / this.spacing;
        this.clampRight();
      }
    }
    this.wheels.length = 0;
    if (!manualRange && this.manualRange) this.onAutoScaleChange?.(false);
    return this.spacing !== spacing || this.right !== right || this.manualRange !== manualRange;
  }

  pocHandles() {
    const handles = [];
    const y = this.plotHeight - POC_HANDLE_SIZE / 2 - 2;
    if (this.rangeSelection || y < 0) return handles;
    const resize = this.drag?.resize;
    for (const range of this.pocResizeRanges ?? []) {
      if (range.id !== this.drawingTools?.selected) continue;
      const active = resize?.range.id === range.id ? resize : null;
      const startTime = active?.edge === 'start' ? active.time : range.start;
      const endTime = active?.edge === 'end' ? active.time : range.end;
      const start = lowerBound(this.bars, startTime);
      const end = lowerBound(this.bars, endTime + 1) - 1;
      if (start > end) continue;
      const offset = Math.max(0, POC_HANDLE_STEP - (end - start) * this.spacing) / 2;
      for (const [edge, index, shift] of [['start', start, -offset], ['end', end, offset]]) {
        const time = this.bars[index].time;
        if (edge === 'start' && index === 0 && this.hasOlderBars && startTime < time) continue;
        const x = this.xAt(index);
        if (x >= 0 && x < this.plotWidth) {
          const inset = POC_HANDLE_SIZE / 2 + 1;
          handles.push({ range, edge, time, x: clamp(x + shift, inset, this.plotWidth - inset), y });
        }
      }
    }
    // Keep distinct handles usable when saved ranges share an endpoint.
    const rowEnds = [];
    for (const handle of handles.sort((a, b) => a.x - b.x)) {
      const row = rowEnds.findIndex(end => handle.x - end >= POC_HANDLE_STEP);
      const position = row === -1 ? rowEnds.length : row;
      rowEnds[position] = handle.x;
      handle.y -= position * POC_HANDLE_STEP;
    }
    return handles.filter(handle => handle.y >= POC_HANDLE_SIZE / 2);
  }

  pocHandleAt({ x, y }) {
    let closest;
    let distance = POC_HANDLE_SIZE ** 2;
    for (const handle of this.pocHandles()) {
      if (handle.edge === 'end' && handle.range.extend_to_latest) continue;
      const offset = (handle.x - x) ** 2 + (handle.y - y) ** 2;
      if (offset > distance) continue;
      closest = handle;
      distance = offset;
    }
    return closest;
  }

  pocResizeTime(drag, x) {
    const { range, edge, originTime } = drag.resize;
    const origin = this.xAt(lowerBound(this.bars, originTime));
    const target = this.barAt(clamp(origin + x - drag.x, 0, this.plotWidth - 1));
    const bounded = edge === 'start'
      ? Math.min(target, lowerBound(this.bars, range.end + 1) - 1)
      : Math.max(target, lowerBound(this.bars, range.start));
    return this.bars[bounded].time;
  }

  poccHandle() {
    const marker = this.poccDateMarker();
    if (!marker || !this.bars.length) return null;
    const inset = POC_HANDLE_SIZE / 2 + 1;
    return {
      x: clamp(marker.x, inset, this.plotWidth - inset),
      y: this.plotHeight - POC_HANDLE_SIZE / 2 - 2,
      lineX: marker.x,
      time: this.bars[marker.index].time,
      date: marker.date,
      color: this.resolvedLineStyles().poc_custom.color,
    };
  }

  poccHandleAt({ x, y }) {
    const handle = this.poccHandle();
    if (!handle) return null;
    if ((handle.x - x) ** 2 + (handle.y - y) ** 2 <= POC_HANDLE_SIZE ** 2) return handle;
    if (Math.abs(x - handle.lineX) <= 5 && y >= 0 && y < this.plotHeight) return handle;
    return null;
  }

  poccHitAt({ x, y }) {
    if (!this.pocOptions?.poc_custom || !this.volumeProfile?.custom_poc_date || !this.range) return false;
    const marker = this.poccDateMarker();
    if (marker && Math.abs(x - marker.x) <= 6) return true;
    const startX = this.poccStartX();
    if (startX === null || startX >= this.plotWidth) return false;
    const price = Number(this.volumeProfile?.custom_poc_price);
    if (Number.isFinite(price) && price > 0 && x >= Math.max(0, startX) && Math.abs(y - this.yAt(price)) <= 6) return true;
    return false;
  }

  poccMoveTime(drag, x) {
    const { originTime } = drag.poccMove;
    const origin = this.xAt(lowerBound(this.bars, originTime));
    const target = this.barAt(clamp(origin + x - drag.x, 0, this.plotWidth - 1));
    return this.bars[target].time;
  }

  cancelPocResize() {
    if (!this.drag?.resize && !this.drag?.poccMove) return false;
    this.drag = null;
    this.container.style.cursor = '';
    this.schedule();
    return true;
  }

  pointerDown(event) {
    const { x, y } = this.point(event);
    if (event.target?.closest?.('form') || !this.bars.length || event.button !== 0 || !event.isPrimary
        || x < 0 || y < 0 || x >= this.plotWidth || y >= this.plotHeight) return;
    if (this.poccPlacement) {
      this.drag = { id: event.pointerId, x, y, poccPlacement: this.poccPlacement };
      this.container.setPointerCapture(event.pointerId);
      return;
    }
    if (this.range && this.drawingTools?.pointerDown(event, { x, y })) return;
    const calcLine = !this.rangeSelection && !this.drawingTools?.activeTool ? this.calculatorLineAt({ x, y }) : null;
    if (calcLine) {
      this.drag = { id: event.pointerId, x, y, calcLine };
      this.container.setPointerCapture(event.pointerId);
      this.container.style.cursor = 'ns-resize';
      this.hover = null;
      this.schedule();
      return;
    }
    const resize = this.pocHandleAt({ x, y });
    if (resize) resize.originTime = resize.time;
    const poccMove = !resize && !this.rangeSelection && !this.drawingTools?.activeTool ? this.poccHandleAt({ x, y }) : null;
    if (poccMove) poccMove.originTime = poccMove.time;
    const canClick = Boolean(this.drawingTools && this.range && !resize && !poccMove);
    this.drag = { id: event.pointerId, x, y, selection: this.rangeSelection, resize, poccMove, canClick };
    this.container.setPointerCapture(event.pointerId);
    if (this.drag.selection || poccMove || canClick) return;
    this.container.style.cursor = resize ? 'ew-resize' : 'grabbing';
    this.hover = null;
    this.schedule();
  }

  pointerMove(event) {
    if (!this.bars.length || !event.isPrimary) return;
    const point = this.point(event);
    if (this.drawingTools?.pointerMove(event, point)) return;
    if (this.drag?.id === event.pointerId) {
      if (this.drag.calcLine) {
        const nextPrice = this.priceAt(clamp(point.y, 0, this.plotHeight));
        if (Number.isFinite(nextPrice) && nextPrice > 0) {
          this.onCalculatorDrag?.(this.drag.calcLine.id, nextPrice);
        }
        return;
      }
      if (this.drag.resize) {
        const time = this.pocResizeTime(this.drag, point.x);
        if (time !== this.drag.resize.time) {
          this.drag.resize.time = time;
          this.schedule();
        }
        return;
      }
      if (this.drag.poccMove) {
        if (!this.drag.moved) {
          if (Math.hypot(this.drag.x - point.x, this.drag.y - point.y) < 4) return;
          this.drag.moved = true;
          this.container.style.cursor = 'ew-resize';
          this.hover = null;
        }
        const time = this.poccMoveTime(this.drag, point.x);
        if (time !== this.drag.poccMove.time) {
          this.drag.poccMove.time = time;
          this.schedule();
        }
        return;
      }
      const previousHover = this.hover;
      if (!this.drag.moved) {
        if (Math.hypot(this.drag.x - point.x, this.drag.y - point.y) < 4) return;
        this.drag.moved = true;
        this.drag.selection = null;
        this.drag.poccPlacement = null;
        this.container.style.cursor = 'grabbing';
        this.hover = null;
      }
      const previousRight = this.right;
      const previousRange = this.manualRange;
      this.right += (this.drag.x - point.x) / this.spacing;
      this.drag.x = point.x;
      this.clampRight();
      if (this.manualRange && this.plotHeight > 0 && Number.isFinite(this.drag.y) && point.y !== this.drag.y) {
        const span = this.manualRange.max - this.manualRange.min;
        const deltaPrice = ((point.y - this.drag.y) / this.plotHeight) * span;
        this.manualRange = {
          min: this.manualRange.min + deltaPrice,
          max: this.manualRange.max + deltaPrice,
        };
      }
      this.drag.y = point.y;
      if (this.right !== previousRight || this.manualRange !== previousRange) this.schedule(true);
      else if (previousHover && !this.hover) this.schedule();
      return;
    }
    const inPlot = point.x >= 0 && point.x < this.plotWidth && point.y >= 0 && point.y < this.plotHeight;
    const handle = inPlot && (this.pocHandleAt(point) || (!this.rangeSelection && !this.poccPlacement && !this.drawingTools?.activeTool && this.poccHandleAt(point)));
    const calcHover = inPlot && !handle && !this.rangeSelection && !this.poccPlacement && !this.drawingTools?.activeTool
      && this.calculatorLineAt(point);
    this.hover = inPlot && !handle ? point : null;
    const drawingHandle = inPlot ? this.drawingTools?.handleAt(point) : null;
    this.container.style.cursor = handle ? 'ew-resize'
      : calcHover ? 'ns-resize'
      : inPlot
        ? drawingHandle ? (drawingHandle.cursor || 'grab') : 'crosshair'
        : point.y < this.plotHeight ? 'ns-resize' : '';
    this.schedule();
  }

  pointerUp(event) {
    if (this.drawingTools?.pointerUp(event)) return;
    if (!this.drag || event.pointerId !== this.drag.id) return;
    if (this.drag.calcLine) {
      this.drag = null;
      this.container.style.cursor = '';
      this.schedule();
      return;
    }
    if (this.drag.resize) {
      const { range, edge, originTime } = this.drag.resize;
      const time = event.type === 'pointerup' ? this.pocResizeTime(this.drag, this.point(event).x) : originTime;
      this.cancelPocResize();
      if (time !== originTime) this.onPocResize(range.id, edge, time);
      return;
    }
    if (this.drag.poccMove) {
      const { originTime } = this.drag.poccMove;
      const moved = Boolean(this.drag.moved);
      const time = event.type === 'pointerup' && moved ? this.poccMoveTime(this.drag, this.point(event).x) : originTime;
      this.cancelPocResize();
      if (event.type !== 'pointerup') return;
      if (!moved) {
        this.drawingTools?.select(null);
        this.setPoccSelected(true);
      } else if (time !== originTime) {
        this.onPoccMove?.(time);
      }
      return;
    }
    const { selection, poccPlacement, canClick, moved, x: startX, y: startY } = this.drag;
    this.drag = null;
    this.container.style.cursor = '';
    if (event.type !== 'pointerup' || moved || (selection && selection !== this.rangeSelection)
        || (poccPlacement && poccPlacement !== this.poccPlacement)) return;
    const { x, y } = this.point(event);
    if (x < 0 || y < 0 || x >= this.plotWidth || y >= this.plotHeight) return;
    if (Math.hypot(startX - x, startY - y) >= 4) return;
    if (poccPlacement) {
      const bar = this.bars[Math.round(this.indexAt(x))];
      if (!bar) return;
      this.selectPoccDate(null);
      poccPlacement.onSelect(bar.time);
      this.schedule();
      return;
    }
    if (!selection) {
      if (canClick) {
        this.drawingTools.click({ x, y });
        if (!this.drawingTools.selected && this.poccHitAt({ x, y })) {
          this.setPoccSelected(true);
        } else {
          this.setPoccSelected(false);
        }
      }
      return;
    }
    const bar = this.bars[Math.round(this.indexAt(x))];
    if (!bar) return;
    if (selection.start === undefined) {
      selection.start = bar.time;
      selection.onSelect(bar.time);
    } else {
      const start = Math.min(selection.start, bar.time);
      const end = Math.max(selection.start, bar.time);
      this.selectPocRange(null);
      selection.onSelect(start, end);
    }
    this.schedule();
  }

  schedule(redraw = false) {
    this.dirty ||= redraw;
    if (!this.frame) this.frame = requestAnimationFrame(() => this.render());
  }

  render() {
    this.frame = 0;
    if (!this.plotWidth || !this.plotHeight) return;
    const viewportChanged = this.wheels.length > 0 && this.applyWheels();
    if (this.dirty || viewportChanged) {
      this.dirty = false;
      this.clampRight();
      this.drawPlot();
      this.drawPocSettings();
      this.syncScrollLatest();
      this.syncCenterLive();
    }
    this.drawCursor();
  }

  drawPocSettings() {
    const range = this.pocSettingsRanges?.find(item => item.id === this.drawingTools?.selected);
    const end = range ? lowerBound(this.bars, range.end + 1) - 1 : -1;
    const edge = this.xAt(end) + this.spacing / 2;
    const poc = end >= 0 && this.bars[end].time >= range.start && edge >= 0 && edge < this.plotWidth
      ? { ...range, x: edge } : null;
    const poccSelected = this.poccSelected && this.pocOptions?.poc_custom && this.volumeProfile?.custom_poc_date
      ? {
          isPoccDelete: true,
          x: this.poccDateMarker()?.x ?? (this.plotWidth - POC_SETTINGS_SIZE),
          color: this.resolvedLineStyles().poc_custom.color,
          label: 'Elimina POCC e cancella la data',
        }
      : null;
    const selected = poc ?? this.drawingTools?.settings() ?? poccSelected;
    if (!selected || POC_SETTINGS_GAP + POC_SETTINGS_SIZE + POC_HANDLE_STEP > this.plotHeight) {
      this.pocSettingsButton?.remove();
      this.pocSettingsButton = null;
      return;
    }
    if (!this.pocSettingsButton) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'poc-settings-button';
      const icon = document.createElement('span');
      icon.setAttribute('aria-hidden', 'true');
      button.append(icon);
      button.addEventListener('click', () => {
        if (this.poccSelected && !this.drawingTools?.selected) {
          this.onPoccDelete?.();
        } else {
          this.onPocSettings(this.drawingTools.selected);
        }
      });
      this.pocSettingsButton = button;
      this.pocSettingsLayer.append(button);
    }
    const button = this.pocSettingsButton;
    const left = clamp(selected.x - POC_SETTINGS_SIZE / 2, 0, this.plotWidth - POC_SETTINGS_SIZE);
    button.firstChild.textContent = selected.isPoccDelete ? '✕' : '⚙︎';
    if (selected.isPoccDelete) button.removeAttribute('aria-haspopup');
    else button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-label', selected.label);
    button.title = selected.label;
    button.style.left = `${left}px`;
    button.style.top = `${POC_SETTINGS_GAP}px`;
    button.style.color = selected.color;
  }

  customPocAt(x, y) {
    if (!this.range || !this.customPocs?.length) return null;
    const { ctx, bars, spacing } = this;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.lineWidth = 12;
    ctx.setLineDash([]);
    try {
      for (let index = this.customPocs.length - 1; index >= 0; index--) {
        const poc = this.customPocs[index];
        const start = lowerBound(bars, poc.start);
        const end = lowerBound(bars, poc.end + 1) - 1;
        if (start > end) continue;
        if (x >= this.xAt(start) - spacing / 2 - 6 && x <= this.xAt(end) + spacing / 2 + 6) {
          if (poc.fixed && Number.isFinite(poc.fixedPrice) && Math.abs(y - this.yAt(poc.fixedPrice)) <= 6) {
            return poc.id;
          }
          if (poc.progressive && poc.points.length) {
            ctx.beginPath();
            this.traceProgressivePoc(poc.points, start, end);
            if (ctx.isPointInStroke(x, y)) return poc.id;
          }
        }
        const volume = this.customVolumeGeometry(poc);
        if (!volume) continue;
        const { rows, originX, direction, width, maxVolume, opacity } = volume;
        ctx.beginPath();
        if (opacity > 0 || rows.length === 1) ctx.moveTo(originX, this.yAt(rows[0][0]));
        rows.forEach(([price, amount], index) => {
          const pointX = originX + direction * amount / maxVolume * width;
          if (index === 0 && opacity === 0 && rows.length > 1) ctx.moveTo(pointX, this.yAt(price));
          else ctx.lineTo(pointX, this.yAt(price));
        });
        if (opacity > 0 && rows.length > 1) {
          ctx.lineTo(originX, this.yAt(rows.at(-1)[0]));
          ctx.closePath();
          if (ctx.isPointInPath(x, y)) return poc.id;
        }
        if (ctx.isPointInStroke(x, y)) return poc.id;
      }
      return null;
    } finally {
      ctx.restore();
    }
  }

  drawTimeBands(first, last) {
    if (!this.timeBandsVisible) return;
    const { ctx, bars, spacing, plotWidth, plotHeight, timeframe } = this;
    const boundary = index => clamp(Math.round(this.xAt(index) - spacing / 2), 0, plotWidth);
    const isShaded = index => (timeframe === 'H' || timeframe === '4H')
      ? this.hourlyShades.get(this.hourlyDates.get(bars[index].time))
      : calendarBand(bars[index].time, timeframe);
    ctx.fillStyle = this.colors.band;
    let start = null;
    for (let index = first; index <= last; index++) {
      if (isShaded(index)) {
        start ??= boundary(index);
      } else if (start !== null) {
        ctx.fillRect(start, 0, boundary(index) - start, plotHeight);
        start = null;
      }
    }
    if (start !== null) ctx.fillRect(start, 0, boundary(last + 1) - start, plotHeight);
  }

  drawPlot() {
    const { ctx, width, height, plotWidth, plotHeight, bars } = this;
    ctx.fillStyle = this.colors.surface;
    ctx.fillRect(0, 0, width, height);
    if (!bars.length) return;

    const first = clamp(Math.floor(this.indexAt(0)), 0, bars.length - 1);
    const last = clamp(Math.ceil(this.indexAt(plotWidth)), first, bars.length - 1);
    let low = Infinity;
    let high = -Infinity;
    for (let index = first; index <= last; index += 1) {
      low = Math.min(low, bars[index].low);
      high = Math.max(high, bars[index].high);
    }
    if (this.xAt(bars.length - 1) >= 0 && this.xAt(bars.length - 1) <= plotWidth) {
      for (const { price } of this.bidAskLevels) {
        low = Math.min(low, price);
        high = Math.max(high, price);
      }
    }
    const padding = Math.max((high - low) * 0.09, Math.max(Math.abs(low), Math.abs(high)) * 0.00001, 1e-10);
    this.range = this.manualRange ?? { min: low - padding, max: high + padding };
    this.drawTimeBands(first, last);
    this.drawAxes(first, last);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotWidth, plotHeight);
    ctx.clip();
    this.drawVolumeProfiles();
    const bodyWidth = Math.max(1, Math.floor(this.spacing * 0.72));
    for (let index = first; index <= last; index += 1) {
      const bar = bars[index];
      const x = Math.round(this.xAt(index));
      const top = this.yAt(Math.max(bar.open, bar.close));
      const bottom = this.yAt(Math.min(bar.open, bar.close));
      const color = bar.close >= bar.open ? this.colors.up : this.colors.down;
      const wickTop = Math.floor(this.yAt(bar.high));
      const wickHeight = Math.max(1, Math.ceil(this.yAt(bar.low)) - wickTop);
      const bodyX = x - Math.floor(bodyWidth / 2);
      const bodyY = Math.round(top);
      const bodyHeight = Math.max(1, Math.round(bottom) - bodyY);
      if (bar.provisional) {
        ctx.save();
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.35;
        ctx.fillRect(x, wickTop, 1, wickHeight);
        ctx.fillRect(bodyX, bodyY, bodyWidth, bodyHeight);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 2]);
        if (bodyWidth >= 3 && bodyHeight >= 2) {
          ctx.strokeRect(bodyX + 0.5, bodyY + 0.5, bodyWidth - 1, bodyHeight - 1);
        } else {
          ctx.beginPath();
          ctx.moveTo(x + 0.5, wickTop);
          ctx.lineTo(x + 0.5, wickTop + wickHeight);
          ctx.stroke();
        }
        ctx.restore();
      } else {
        ctx.fillStyle = color;
        ctx.fillRect(x, wickTop, 1, wickHeight);
        ctx.fillRect(bodyX, bodyY, bodyWidth, bodyHeight);
      }
    }
    this.drawCustomPocs(first, last);
    this.drawingTools?.draw(ctx);
    this.drawPochPeak();
    const levels = this.visibleLevels();
    if (levels.length) {
      this.drawLevels(levels);
    }
    ctx.restore();
    if (first < 65) this.onNearStart();
  }

  computeLevelLabels(visible, measureWidth) {
    const LABEL_HEIGHT = 16;
    const HALF = LABEL_HEIGHT / 2;
    const LINE_OFFSET = 2;
    const DIAMOND_RADIUS = 4;
    const { plotWidth, plotHeight } = this;

    const prepared = visible.map(item => {
      const { level } = item;
      const price = formatPrice(level.price, Math.min(12, Math.max(this.digits || 2, 2, 3 - Math.floor(Math.log10(level.price)))));
      const text = [level.label, price, level.detail].filter(Boolean).join(' ');
      const width = measureWidth(text) + 10;
      return { ...item, text, width };
    });

    const isRight = kind => kind === 'bid' || kind === 'ask';
    const isAlert = kind => kind === 'alert_breakout' || kind === 'alert_pull_back';
    const leftItems = prepared.filter(({ level }) => !isRight(level.kind) && !isAlert(level.kind));
    const rightItems = prepared.filter(({ level }) => isRight(level.kind));
    const alertItems = prepared.filter(({ level }) => isAlert(level.kind));

    const placed = [];
    const placedLeft = [];
    let previousLeftY = -Infinity;
    for (const [index, item] of leftItems.entries()) {
      const maxBottom = plotHeight - HALF - (leftItems.length - index - 1) * LABEL_HEIGHT;
      const labelY = Math.max(HALF, previousLeftY + LABEL_HEIGHT, Math.min(item.y, maxBottom));
      previousLeftY = labelY;
      const labelX = clamp(item.span.start + 5, 5, Math.max(5, plotWidth - item.width - 5));
      const box = {
        ...item,
        labelX,
        labelY,
        top: labelY - HALF,
        bottom: labelY + HALF,
        left: labelX,
        right: labelX + item.width,
        height: LABEL_HEIGHT,
      };
      placedLeft.push(box);
      placed.push(box);
    }

    for (const item of rightItems) {
      const preferredY = item.level.kind === 'ask'
        ? item.y - LINE_OFFSET - HALF
        : item.y + LINE_OFFSET + HALF;
      const labelY = clamp(preferredY, HALF, plotHeight - HALF);
      const labelX = Math.max(5, plotWidth - item.width - 5);
      placed.push({
        ...item,
        labelX,
        labelY,
        top: labelY - HALF,
        bottom: labelY + HALF,
        left: labelX,
        right: labelX + item.width,
        height: LABEL_HEIGHT,
      });
    }

    const placedAlerts = [];
    for (const item of alertItems) {
      const labelY = clamp(item.y, HALF, plotHeight - HALF);
      const top = labelY - HALF;
      const bottom = labelY + HALF;
      const anchorLeft = item.span.originX !== null;
      let labelX = anchorLeft
        ? item.span.originX - DIAMOND_RADIUS - 4 - item.width
        : item.span.start + 5;
      const blockers = [...placedLeft, ...placedAlerts];
      let shifted = true;
      while (shifted) {
        shifted = false;
        for (const other of blockers) {
          if (top < other.bottom && bottom > other.top
              && labelX < other.right && labelX + item.width > other.left) {
            if (anchorLeft) {
              const candidate = other.left - item.width - 4;
              if (candidate >= 5 && candidate < labelX) {
                labelX = candidate;
                shifted = true;
              }
            } else {
              labelX = other.right + 4;
              shifted = true;
            }
          }
        }
      }
      labelX = clamp(labelX, 5, Math.max(5, plotWidth - item.width - 5));
      const box = {
        ...item,
        labelX,
        labelY,
        top,
        bottom,
        left: labelX,
        right: labelX + item.width,
        height: LABEL_HEIGHT,
      };
      placedAlerts.push(box);
      placed.push(box);
    }

    return placed;
  }

  drawLevels(levels) {
    const { ctx, plotHeight } = this;
    const styles = this.resolvedLineStyles();
    const entry = levels.find(level => level.isEntry);
    this.drawDateMarker(this.dateMarker(entry?.purchaseDate), styles[entry?.kind]);
    const visible = levels.map(level => ({ level, span: this.levelSpan(level), y: this.yAt(level.price) }))
      .filter(({ span, y }) => span && y >= 0 && y <= plotHeight)
      .sort((a, b) => a.y - b.y);

    // Pass 1: draw lines and start-date diamond markers for Breakout / Pullback.
    for (const { level, span, y } of visible) {
      const style = styles[level.kind];
      const color = style?.color || this.colors[level.kind] || level.color;
      ctx.strokeStyle = color;
      ctx.lineWidth = style?.width ?? 1;
      ctx.setLineDash(style ? (DASH_PATTERNS[style.dash] ?? []) : (level.live ? [2, 4] : [7, 4]));
      ctx.beginPath();
      ctx.moveTo(span.start, y);
      ctx.lineTo(span.end, y);
      ctx.stroke();

      if ((level.kind === 'alert_breakout' || level.kind === 'alert_pull_back') && span.originX !== null) {
        const r = 4;
        const x = span.originX;
        ctx.save();
        ctx.setLineDash([]);
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(x, y - r);
        ctx.lineTo(x + r, y);
        ctx.lineTo(x, y + r);
        ctx.lineTo(x - r, y);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
    }
    ctx.setLineDash([]);
    ctx.lineWidth = 1;

    // Pass 2: draw all labels cleanly above lines.
    const labels = this.computeLevelLabels(visible, text => ctx.measureText(text).width);
    for (const item of labels) {
      const style = styles[item.level.kind];
      const color = style?.color || this.colors[item.level.kind] || item.level.color;
      ctx.fillStyle = this.colors.overlay;
      ctx.fillRect(item.labelX, item.top, item.width, item.height);
      ctx.fillStyle = color;
      ctx.fillText(item.text, item.labelX + 5, item.labelY);
    }
  }

  drawCustomPocs(first, last) {
    const { ctx, bars, spacing } = this;
    for (const profile of this.customPocs) {
      const start = Math.max(first, lowerBound(bars, profile.start));
      const end = Math.min(last, lowerBound(bars, profile.end + 1) - 1);
      if (start > end) continue;
      ctx.save();
      ctx.lineWidth = 2;
      ctx.strokeStyle = profile.color;
      if (profile.progressive && profile.points.length) {
        ctx.beginPath();
        this.traceProgressivePoc(profile.points, start, end);
        ctx.stroke();
      }
      if (profile.fixed && Number.isFinite(profile.fixedPrice)) {
        ctx.setLineDash([6, 4]);
        const y = this.yAt(profile.fixedPrice);
        ctx.beginPath();
        ctx.moveTo(this.xAt(start) - spacing / 2, y);
        ctx.lineTo(this.xAt(end) + spacing / 2, y);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  traceProgressivePoc(points, start, end) {
    const { ctx, bars, spacing } = this;
    let next = lowerBound(points, bars[start].time);
    let price = points[next - 1]?.price;
    let previousY;
    for (let index = start; index <= end; index += 1) {
      while (next < points.length && points[next].time <= bars[index].time) {
        price = points[next++].price;
      }
      if (!Number.isFinite(price)) {
        previousY = undefined;
        continue;
      }
      const x = this.xAt(index);
      const y = this.yAt(price);
      if (previousY === undefined) ctx.moveTo(x - spacing / 2, y);
      else {
        ctx.lineTo(x, previousY);
        ctx.lineTo(x, y);
      }
      previousY = y;
    }
    if (previousY !== undefined) ctx.lineTo(this.xAt(end) + spacing / 2, previousY);
  }

  customVolumeGeometry(poc) {
    const rows = poc.volumeRows;
    if (!poc.show_volume_profile || !rows?.length) return null;
    const opacity = (poc.volume_profile_fill_opacity ?? DEFAULT_CUSTOM_POC_OPTIONS.volume_profile_fill_opacity) / 100;
    if (poc.show_volume_profile_outline === false && opacity === 0) return null;
    const { bars, plotWidth } = this;
    const start = lowerBound(bars, poc.start);
    const end = lowerBound(bars, poc.end + 1) - 1;
    if (start > end) return null;
    const fromEnd = poc.volume_profile_side === 'right';
    const anchor = fromEnd ? end : start;
    if (poc.timeframe === this.timeframe) {
      if (bars[anchor].time !== (fromEnd ? poc.end : poc.start)) return null;
    } else if (!fromEnd && this.hasOlderBars && poc.start < bars[0].time) {
      // The first candle of a projected range may still be in an unloaded history page.
      return null;
    }
    const originX = this.xAt(anchor);
    if (originX < 0 || originX >= plotWidth) return null;
    const { maxVolume } = volumeExtent(rows);
    if (maxVolume <= 0) return null;
    const width = Math.min(plotWidth * 0.18, Math.max(0.5, end - start) * this.spacing);
    return { rows, originX, direction: fromEnd ? -1 : 1, width, maxVolume, opacity };
  }

  drawVolumeProfiles() {
    const profile = this.volumeProfile;
    const opts = this.pocOptions || {};
    const custom = this.customPocs.filter(poc => poc.show_volume_profile && poc.volumeRows?.length);
    if (!custom.length && (!profile || (!opts.poc_all && !opts.poc_high && !opts.poc_custom))) return;
    const allRows = opts.poc_all && Array.isArray(profile?.volume_profile) ? profile.volume_profile : [];
    const highRows = opts.poc_high && Array.isArray(profile?.volume_high_profile) ? profile.volume_high_profile : [];
    const customRows = opts.poc_custom && Array.isArray(profile?.custom_volume_profile) ? profile.custom_volume_profile : [];
    const maxVolume = Math.max(
      allRows.length ? volumeExtent(allRows).maxVolume : 0,
      highRows.length ? volumeExtent(highRows).maxVolume : 0,
      customRows.length ? volumeExtent(customRows).maxVolume : 0,
    );
    const { ctx, plotWidth, plotHeight, range } = this;
    const priceMargin = (range.max - range.min) * 2 / plotHeight;
    const styles = this.resolvedLineStyles();
    const pocStyle = styles.poc_all;
    const pochStyle = styles.poc_high;
    const poccStyle = styles.poc_custom;
    const dark = typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'dark';
    const fillAlpha = dark ? 0.22 : 0.18;

    const drawArea = (rows, originX, direction, width, color, maxVolume, alpha, outline = true) => {
      if (!rows.length || maxVolume <= 0 || (!outline && alpha === 0)) return;
      rows = visibleVolumeRows(rows, range.min - priceMargin, range.max + priceMargin);
      if (!rows.length) return;
      if (alpha > 0) {
        ctx.fillStyle = hexToRgba(color, alpha);
        if (!outline && rows.length === 1) {
          const [price, volume] = rows[0];
          const length = direction * (volume / maxVolume) * width;
          ctx.fillRect(originX, this.yAt(price) - 0.5, length, 1);
          return;
        }
        ctx.beginPath();
        ctx.moveTo(originX, this.yAt(rows[0][0]));
        for (const [price, vol] of rows) {
          ctx.lineTo(originX + direction * (vol / maxVolume) * width, this.yAt(price));
        }
        ctx.lineTo(originX, this.yAt(rows[rows.length - 1][0]));
        ctx.closePath();
        ctx.fill();
      }
      if (!outline) return;

      ctx.beginPath();
      if (rows.length === 1) ctx.moveTo(originX, this.yAt(rows[0][0]));
      rows.forEach(([price, vol], idx) => {
        const x = originX + direction * (vol / maxVolume) * width;
        const y = this.yAt(price);
        if (idx === 0 && rows.length > 1) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.4;
      ctx.stroke();
    };

    const maxWidth = plotWidth * 0.18;
    drawArea(allRows, 0, 1, maxWidth, pocStyle.color, maxVolume, fillAlpha);
    drawArea(highRows, plotWidth, -1, maxWidth, pochStyle.color, maxVolume, fillAlpha);
    const poccStartX = opts.poc_custom ? this.poccStartX() : null;
    if (customRows.length && poccStartX !== null && poccStartX >= 0 && poccStartX < plotWidth) {
      const customMaxVolume = volumeExtent(customRows).maxVolume;
      const customWidth = Math.min(maxWidth, plotWidth - poccStartX);
      drawArea(customRows, poccStartX, 1, customWidth, poccStyle.color, customMaxVolume, fillAlpha);
    }
    for (const poc of custom) {
      const geometry = this.customVolumeGeometry(poc);
      if (!geometry) continue;
      const { rows, originX, direction, width, maxVolume, opacity } = geometry;
      drawArea(rows, originX, direction, width, poc.color, maxVolume, opacity, poc.show_volume_profile_outline);
    }

    const drawPocLine = (price, label, style, alignRight, startX = 0) => {
      if (!Number.isFinite(price) || price <= 0 || startX >= plotWidth) return;
      const y = Math.round(this.yAt(price)) + 0.5;
      if (y < 0 || y > plotHeight) return;
      const lineStart = Math.max(0, startX);
      ctx.save();
      ctx.setLineDash(DASH_PATTERNS[style.dash] ?? []);
      ctx.strokeStyle = style.color;
      ctx.lineWidth = style.width;
      ctx.beginPath();
      ctx.moveTo(lineStart, y);
      ctx.lineTo(plotWidth, y);
      ctx.stroke();
      ctx.setLineDash([]);
      const digits = Math.min(12, Math.max(this.digits || 2, 2));
      const text = `${label} ${formatPrice(price, digits)}`;
      ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
      const tw = ctx.measureText(text).width;
      const boxX = alignRight ? plotWidth - tw - 14 : Math.max(6, lineStart + 6);
      const boxY = Math.max(2, Math.min(plotHeight - 18, y - 16));
      ctx.fillStyle = this.colors.overlay;
      ctx.fillRect(boxX, boxY, tw + 8, 15);
      ctx.fillStyle = style.color;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, boxX + 4, boxY + 8);
      ctx.restore();
    };

    if (opts.poc_all) drawPocLine(Number(profile?.poc_price), 'POC', pocStyle, false);
    if (opts.poc_high) drawPocLine(Number(profile?.poch_price), 'POCH', pochStyle, true);
    if (opts.poc_custom && poccStartX !== null && poccStartX < plotWidth) {
      const style = this.poccSelected ? { ...poccStyle, width: poccStyle.width + 1 } : poccStyle;
      drawPocLine(Number(profile?.custom_poc_price), 'POCC', style, true, poccStartX);
    }
  }

  pochPeakMarker() {
    if (this.pocOptions?.poc_high) return this.dateMarker(this.volumeProfile?.poch_peak_date);
  }

  poccDateMarker() {
    if (this.pocOptions?.poc_custom) return this.dateMarker(this.volumeProfile?.custom_poc_date, true);
  }

  poccStartX() {
    const date = this.volumeProfile?.custom_poc_date;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !this.bars.length) return null;
    const key = this.timeframe === 'W'
      ? weeklyBusinessDate(date)
      : this.timeframe === 'M'
        ? monthlyBusinessDate(date)
        : date;
    const time = key && candleTime(key);
    if (!Number.isFinite(time)) return null;
    const index = lowerBound(this.bars, time);
    const bar = this.bars[index];
    if (!bar) return null;
    if (!index && this.hasOlderBars && bar.time > time) return -1;
    return Math.round(this.xAt(index)) + 0.5;
  }

  dateMarker(date, snapForward = false) {
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    const key = this.timeframe === 'W'
      ? weeklyBusinessDate(date)
      : this.timeframe === 'M'
        ? monthlyBusinessDate(date)
        : date;
    const time = key && candleTime(key);
    if (!Number.isFinite(time)) return;
    const index = lowerBound(this.bars, time);
    const bar = this.bars[index];
    if (!bar) return;
    if (this.timeframe === 'H' || this.timeframe === '4H') {
      // Market Data groups intraday rows by their stored UTC date.
      if (!snapForward && (bar.time >= time + 86_400_000 || (!index && this.hasOlderBars && bar.time > time))) return;
      if (snapForward && !index && this.hasOlderBars && bar.time > time) return;
    } else if (bar.time !== time) {
      if (!snapForward || (!index && this.hasOlderBars && bar.time > time)) return;
    }
    const x = Math.round(this.xAt(index)) + 0.5;
    if (x >= 0 && x < this.plotWidth) return { x, date, index };
  }

  drawPochPeak() {
    const styles = this.resolvedLineStyles();
    const marker = this.pochPeakMarker();
    if (marker) this.drawDateMarker(marker, styles.poc_high);
    const pocc = this.poccDateMarker();
    if (pocc) {
      const style = this.poccSelected ? { ...styles.poc_custom, width: styles.poc_custom.width + 1 } : styles.poc_custom;
      this.drawDateMarker(pocc, style);
    }
  }

  drawDateMarker(marker, style) {
    if (!marker || !style) return;
    const { ctx } = this;
    ctx.save();
    ctx.strokeStyle = style.color;
    ctx.lineWidth = style.width;
    ctx.setLineDash(DASH_PATTERNS[style.dash] ?? []);
    ctx.beginPath();
    ctx.moveTo(marker.x, 0);
    ctx.lineTo(marker.x, this.plotHeight);
    ctx.stroke();
    ctx.restore();
  }

  yAt(price) {
    return (this.range.max - price) / (this.range.max - this.range.min) * this.plotHeight;
  }

  priceAt(y) {
    if (!this.range || !(this.plotHeight > 0)) return null;
    return this.range.max - (y / this.plotHeight) * (this.range.max - this.range.min);
  }

  drawAxes(first, last) {
    const { ctx, plotWidth, plotHeight, range, bars } = this;
    const step = niceStep(range.max - range.min, Math.max(2, Math.floor(plotHeight / 51)));
    const digits = clamp(Math.ceil(-Math.log10(step)), 0, 12);
    const scaled = step * 10 ** digits;
    this.digits = Math.min(12, digits + (Math.abs(scaled - Math.round(scaled)) > 1e-7 ? 1 : 0));
    const firstTick = Math.ceil(range.min / step);
    const lastTick = Math.floor(range.max / step);
    ctx.textBaseline = 'middle';
    for (let tick = firstTick; tick <= lastTick; tick += 1) {
      const price = tick * step;
      const y = Math.round(this.yAt(price));
      if (y < 8 || y > plotHeight - 8) continue;
      ctx.fillStyle = this.colors.grid;
      ctx.fillRect(0, y, plotWidth, 1);
      ctx.fillStyle = this.colors.text;
      ctx.fillText(formatPrice(price, this.digits), plotWidth + 8, y);
    }

    const hop = Math.ceil(110 / this.spacing);
    const formatter = (this.timeframe === 'H' || this.timeframe === '4H')
      ? (hop < 15 ? formatters.hourTick : formatters.hourDayTick)
      : (hop < 21 && this.timeframe === 'D' ? formatters.dayTick : formatters.monthTick);
    let previousLabel = '';
    ctx.textAlign = 'center';
    const tickOffset = (bars.length - 1) % hop;
    for (let index = Math.ceil((first - tickOffset) / hop) * hop + tickOffset; index <= last; index += hop) {
      const x = Math.round(this.xAt(index));
      const label = formatter.format(bars[index].time);
      if (x < 50 || x > plotWidth - 48 || previousLabel === label) continue;
      previousLabel = label;
      ctx.fillStyle = this.colors.grid;
      ctx.fillRect(x, 0, 1, plotHeight);
      ctx.fillStyle = this.colors.text;
      ctx.fillText(label, x, plotHeight + TIME_HEIGHT / 2);
    }
    ctx.textAlign = 'left';
    ctx.fillStyle = this.colors.border;
    ctx.fillRect(plotWidth, 0, 1, plotHeight);
    ctx.fillRect(0, plotHeight, this.width, 1);
  }

  drawCursor() {
    const { cursorCtx: ctx, plotWidth, plotHeight, hover, bars } = this;
    ctx.clearRect(0, 0, this.width, this.height);
    const resize = this.drag?.resize;
    const poccMove = this.drag?.moved ? this.drag?.poccMove : null;
    const index = hover && bars.length && this.range ? Math.round(this.indexAt(hover.x)) : -1;
    const start = this.rangeSelection?.start;
    if (resize) {
      const { range, edge, time } = resize;
      this.drawPocRangePreview(edge === 'start' ? time : range.start, edge === 'end' ? time : range.end);
    } else if (poccMove) {
      const moveIndex = lowerBound(bars, poccMove.time);
      const x = Math.round(this.xAt(moveIndex)) + 0.5;
      if (x >= 0 && x < plotWidth) {
        ctx.save();
        ctx.strokeStyle = this.resolvedLineStyles().poc_custom.color;
        ctx.lineWidth = 2;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, plotHeight);
        ctx.stroke();
        ctx.restore();
      }
    } else if (start !== undefined && bars.length) {
      this.drawPocRangePreview(start, bars[index]?.time ?? start);
    }
    for (const { x, y, range, edge } of this.pocHandles()) {
      const left = Math.round(x - POC_HANDLE_SIZE / 2);
      ctx.fillStyle = this.colors.surface;
      ctx.fillRect(left - 1, y - POC_HANDLE_SIZE / 2 - 1, POC_HANDLE_SIZE + 2, POC_HANDLE_SIZE + 2);
      ctx.fillStyle = range.color;
      if (edge === 'end' && range.extend_to_latest) {
        ctx.strokeStyle = range.color;
        ctx.beginPath();
        ctx.arc(left + 4, y - 2, 2.5, Math.PI, 0);
        ctx.stroke();
        ctx.fillRect(left, y - 2, POC_HANDLE_SIZE, 6);
        continue;
      }
      ctx.fillRect(left, y - POC_HANDLE_SIZE / 2, POC_HANDLE_SIZE, POC_HANDLE_SIZE);
    }
    const poccHandle = this.poccHandle();
    if (poccHandle) {
      const left = Math.round(poccHandle.x - POC_HANDLE_SIZE / 2);
      ctx.fillStyle = this.colors.surface;
      ctx.fillRect(left - 1, poccHandle.y - POC_HANDLE_SIZE / 2 - 1, POC_HANDLE_SIZE + 2, POC_HANDLE_SIZE + 2);
      ctx.fillStyle = poccHandle.color;
      ctx.fillRect(left, poccHandle.y - POC_HANDLE_SIZE / 2, POC_HANDLE_SIZE, POC_HANDLE_SIZE);
    }
    if (resize) {
      this.drawCandleCursor(lowerBound(bars, resize.time));
      return;
    }
    if (poccMove) {
      this.drawCandleCursor(lowerBound(bars, poccMove.time));
      return;
    }
    this.drawingTools?.drawOverlay(ctx, hover);
    if (index < 0 || index >= bars.length || hover.x >= plotWidth || hover.y >= plotHeight) {
      this.onHover(bars.at(-1));
      return;
    }
    this.onHover(bars[index]);
    const peak = this.rangeSelection || this.poccPlacement ? null : this.pochPeakMarker();
    const pocc = this.rangeSelection || this.poccPlacement ? null : this.poccDateMarker();
    const nearPocc = pocc && Math.abs(hover.x - pocc.x) <= 5;
    const nearPeak = !nearPocc && peak && Math.abs(hover.x - peak.x) <= 5;
    this.drawCandleCursor(index, Math.round(hover.y), !nearPeak && !nearPocc);
    if (nearPocc) this.drawDateMarkerTooltip(pocc, hover.y, 'POCC');
    else if (nearPeak) this.drawDateMarkerTooltip(peak, hover.y, 'Massimo di chiusura');
  }

  drawDateMarkerTooltip({ x, date }, cursorY, prefix) {
    const ctx = this.cursorCtx;
    const label = `${prefix} · ${formatters.date.format(candleTime(date))}`;
    const width = ctx.measureText(label).width + 16;
    const left = clamp(x + 10, 0, Math.max(0, this.plotWidth - width));
    const top = clamp(cursorY - 30, 0, Math.max(0, this.plotHeight - 22));
    ctx.save();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = this.colors.label;
    ctx.fillRect(left, top, width, 22);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, left + 8, top + 11);
    ctx.restore();
  }

  drawPocRangePreview(start, end) {
    const firstX = this.xAt(lowerBound(this.bars, Math.min(start, end)));
    const lastX = this.xAt(lowerBound(this.bars, Math.max(start, end) + 1) - 1);
    const left = clamp(firstX - this.spacing / 2, 0, this.plotWidth);
    const right = clamp(lastX + this.spacing / 2, 0, this.plotWidth);
    this.cursorCtx.fillStyle = hexToRgba(this.colors.crosshair, 0.22);
    this.cursorCtx.fillRect(left, 0, right - left, this.plotHeight);
  }

  drawCandleCursor(index, y, showVertical = true) {
    const { cursorCtx: ctx, plotWidth, plotHeight, bars } = this;
    const x = Math.round(this.xAt(index));
    ctx.strokeStyle = this.colors.crosshair;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    if (showVertical) {
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, plotHeight);
    }
    if (y !== undefined) {
      ctx.moveTo(0, y + 0.5);
      ctx.lineTo(plotWidth, y + 0.5);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    const time = ((this.timeframe === 'H' || this.timeframe === '4H') ? formatters.hour : formatters.date).format(bars[index].time);
    const labelWidth = ctx.measureText(time).width + 16;
    const left = clamp(x - labelWidth / 2, 0, Math.max(0, plotWidth - labelWidth));
    ctx.fillStyle = this.colors.label;
    ctx.fillRect(left, plotHeight + 1, labelWidth, TIME_HEIGHT - 1);
    ctx.fillStyle = '#fff';
    ctx.textBaseline = 'middle';
    ctx.fillText(time, left + 8, plotHeight + TIME_HEIGHT / 2);
    if (y === undefined) return;
    const labelY = clamp(y - 10, 0, plotHeight - 20);
    ctx.fillStyle = this.colors.label;
    ctx.fillRect(plotWidth + 1, labelY, AXIS_WIDTH - 1, 20);
    ctx.fillStyle = '#fff';
    const price = this.range.max - (this.range.max - this.range.min) * y / plotHeight;
    const cursorDigits = Math.max(2, this.digits || 2);
    ctx.fillText(formatPrice(price, cursorDigits), plotWidth + 8, labelY + 10);
  }
}
