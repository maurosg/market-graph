import { DASH_PATTERNS } from './lineConfig.js';

export const DRAWING_LABELS = {
  measure: 'Misura',
  segment: 'Linea generica',
  horizontal: 'Linea orizzontale',
  rectangle: 'Rettangolo',
  regression: 'Regression Trend',
  arc: 'Arco',
  text: 'Testo',
};

export function drawingPointCount(type) {
  if (type === 'arc') return 3;
  if (type === 'measure' || type === 'segment' || type === 'rectangle' || type === 'regression') return 2;
  return 1;
}

export function computeRegressionTrend(bars, startTime, endTime) {
  if (!Array.isArray(bars) || bars.length < 2) return null;
  const t0 = Math.min(startTime, endTime);
  const t1 = Math.max(startTime, endTime);
  let startIndex = -1;
  let endIndex = -1;
  for (let i = 0; i < bars.length; i++) {
    const t = bars[i].time;
    if (t >= t0 && startIndex === -1) startIndex = i;
    if (t <= t1) endIndex = i;
  }
  if (startIndex < 0 || endIndex <= startIndex) return null;
  const n = endIndex - startIndex + 1;
  let sumX = 0;
  let sumY = 0;
  for (let k = 0; k < n; k++) {
    const y = bars[startIndex + k].close;
    if (!Number.isFinite(y)) return null;
    sumX += k;
    sumY += y;
  }
  const meanX = sumX / n;
  const meanY = sumY / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let k = 0; k < n; k++) {
    const dx = k - meanX;
    const dy = bars[startIndex + k].close - meanY;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  let rss = 0;
  for (let k = 0; k < n; k++) {
    const err = bars[startIndex + k].close - (intercept + slope * k);
    rss += err * err;
  }
  const sigma = Math.sqrt(rss / n);
  const pearsonR = syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
  return {
    startIndex,
    endIndex,
    count: n,
    slope,
    intercept,
    sigma,
    pearsonR,
    startTime: bars[startIndex].time,
    endTime: bars[endIndex].time,
    startPrice: intercept,
    endPrice: intercept + slope * (n - 1),
  };
}

const POINT_TOLERANCE = 8;

export const formatDrawingPrice = new Intl.NumberFormat('en-US', {
  useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: 2,
}).format;

const formatMeasurePercent = new Intl.NumberFormat('it-IT', {
  minimumFractionDigits: 1, maximumFractionDigits: 1,
}).format;

export function formatMeasureLabel(item, digits = 2) {
  const [start, end] = item.points ?? [];
  if (!start || !end || !Number.isFinite(start.price) || !Number.isFinite(end.price)) return '';
  const delta = end.price - start.price;
  const rawPct = start.price > 0 ? (delta / start.price) * 100 : null;
  const pct = rawPct !== null && Math.abs(rawPct) < 0.05 ? 0 : rawPct;
  const pctText = pct === null ? '—' : `${pct > 0 ? '+' : ''}${formatMeasurePercent(pct)}%`;
  if (!item.show_price_delta) return pctText;
  const precision = Math.min(6, Math.max(digits || 2, 2));
  const cleanDelta = Math.abs(delta) < Math.pow(10, -precision) / 2 ? 0 : delta;
  const deltaText = new Intl.NumberFormat('it-IT', {
    minimumFractionDigits: precision, maximumFractionDigits: precision,
  }).format(cleanDelta);
  return `${pctText} (${cleanDelta > 0 ? '+' : ''}${deltaText})`;
}

function segmentDistance(point, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  const u = length ? Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / length)) : 0;
  return Math.hypot(point.x - a.x - u * dx, point.y - a.y - u * dy);
}

export class DrawingTools {
  constructor(chart, { onSelect, onSelectionChange, onChange, enabled }) {
    this.chart = chart;
    this.onSelect = onSelect;
    this.onSelectionChange = onSelectionChange;
    this.onChange = onChange;
    this.enabled = enabled;
    this.items = [];
    chart.drawingTools = this;
  }

  setItems(items) {
    this.items = items;
    if (!items.some(item => item.id === this.selected)) this.selected = null;
    this.chart.schedule(true);
  }

  select(id) {
    this.selected = id;
    this.onSelectionChange?.();
    this.chart.schedule(true);
  }

  insert(type, style, onInsert, onStep) {
    this.mode = { type, style, onInsert, onStep, points: [] };
    this.select(null);
  }

  cancel() {
    if (this.drag) this.chart.container.style.cursor = '';
    this.mode = null;
    this.drag = null;
    this.pending = null;
    this.chart.schedule(true);
  }

  screen(point) {
    return { x: this.chart.drawingX(point.time), y: this.chart.yAt(point.price) };
  }

  regressionGeometry(item) {
    const chart = this.chart;
    if (!item.points || item.points.length < 2) return null;
    const reg = computeRegressionTrend(chart.bars, item.points[0].time, item.points[1].time);
    if (!reg) return null;
    const x0 = chart.xAt(reg.startIndex);
    const x1 = chart.xAt(reg.endIndex);
    const base0 = reg.startPrice;
    const base1 = reg.endPrice;
    const extended = Boolean(item.extend_right) && x1 > x0 && x1 < chart.plotWidth;
    const xEnd = extended ? chart.plotWidth : x1;
    const baseEnd = extended ? base0 + (base1 - base0) * ((xEnd - x0) / (x1 - x0)) : base1;
    const upDev = Number.isFinite(item.up_dev) ? item.up_dev : 2;
    const downDev = Number.isFinite(item.down_dev) ? item.down_dev : 2;
    return {
      reg, x0, x1, xEnd,
      yBase0: chart.yAt(base0),
      yBase1: chart.yAt(base1),
      yBaseEnd: chart.yAt(baseEnd),
      yUp0: chart.yAt(base0 + upDev * reg.sigma),
      yUpEnd: chart.yAt(baseEnd + upDev * reg.sigma),
      yDown0: chart.yAt(base0 - downDev * reg.sigma),
      yDownEnd: chart.yAt(baseEnd - downDev * reg.sigma),
    };
  }

  arcGeometry(item) {
    if (!item.points || item.points.length < 2) return null;
    const a = this.screen(item.points[0]);
    const bRaw = this.screen(item.points[1]);
    const b = { x: bRaw.x, y: a.y };
    const cx = (a.x + b.x) / 2;
    const cy = a.y;
    const rx = Math.abs(b.x - a.x) / 2;
    if (item.points.length < 3) {
      return { a, b, apex: null, cx, cy, rx, ry: 0, dir: -1 };
    }
    const cRaw = this.screen(item.points[2]);
    const apex = { x: cx, y: cRaw.y };
    const ry = Math.abs(apex.y - cy);
    const dir = apex.y < cy ? -1 : 1;
    return { a, b, apex, cx, cy, rx, ry, dir };
  }

  handles(item) {
    const chart = this.chart;
    if (item.type === 'regression') {
      const g = this.regressionGeometry(item);
      if (g) {
        const swapped = item.points[0].time > item.points[1].time;
        const p0 = { x: g.x0, y: g.yBase0 };
        const p1 = { x: g.x1, y: g.yBase1 };
        return swapped ? [p1, p0] : [p0, p1];
      }
    }
    if (item.type === 'arc') {
      const g = this.arcGeometry(item);
      if (g) return g.apex ? [g.a, g.b, g.apex] : [g.a, g.b];
    }
    const points = item.points.map(point => this.screen(point));
    if (item.type === 'horizontal' && (points[0].x < 0 || points[0].x >= chart.plotWidth)) {
      points[0].x = chart.plotWidth / 2;
    }
    if (item.type === 'rectangle' && item.extend_right) {
      points[item.points[0].time > item.points[1].time ? 0 : 1].x = chart.xAt(chart.bars.length - 1);
    }
    return points;
  }

  inPlot({ x, y }) {
    return x >= 0 && x < this.chart.plotWidth && y >= 0 && y < this.chart.plotHeight;
  }

  grips(item) {
    const anchors = this.handles(item);
    const indices = item.type === 'rectangle' ? [[0, 0], [1, 1], [0, 1], [1, 0]]
      : item.type === 'arc' ? [[0, 0], [1, 1], [2, 2]]
      : (item.type === 'segment' || item.type === 'measure' || item.type === 'regression') ? [[0, 0], [1, 1]] : [[0, 0]];
    return indices.map(([xIndex, yIndex]) => ({
      item, xIndex, yIndex, anchor: { x: anchors[xIndex].x, y: anchors[yIndex].y },
    })).filter(({ anchor }) => this.inPlot(anchor));
  }

  selectedDrawing() {
    return this.items.find(entry => entry.id === this.selected && entry.visible && entry.type !== 'custom_poc');
  }

  hitAt(point) {
    return this.items.findLast(entry => entry.visible && entry.type !== 'custom_poc' && this.hit(entry, point));
  }

  handleAt(point) {
    if (!this.enabled() || this.mode || this.chart.rangeSelection || !this.chart.range) return null;
    const selected = this.selectedDrawing();
    let closest = null;
    let distance = POINT_TOLERANCE;
    for (const grip of selected ? this.grips(selected) : []) {
      const offset = Math.hypot(grip.anchor.x - point.x, grip.anchor.y - point.y);
      if (offset > distance) continue;
      closest = grip;
      distance = offset;
    }
    if (closest) return closest;

    if (selected?.type === 'rectangle') {
      const [a, b] = this.handles(selected);
      const leftIndex = a.x <= b.x ? 0 : 1;
      const rightIndex = 1 - leftIndex;
      const topIndex = a.y <= b.y ? 0 : 1;
      const bottomIndex = 1 - topIndex;
      const left = Math.min(a.x, b.x);
      const right = Math.max(a.x, b.x);
      const top = Math.min(a.y, b.y);
      const bottom = Math.max(a.y, b.y);
      const edgeTolerance = 6;
      if (point.x >= left - edgeTolerance && point.x <= right + edgeTolerance
          && point.y >= top - edgeTolerance && point.y <= bottom + edgeTolerance) {
        const edges = [];
        if (point.x >= left && point.x <= right) {
          const dt = Math.abs(point.y - top);
          if (dt <= edgeTolerance) edges.push({ dist: dt, handle: { item: selected, mode: 'edge-y', yIndex: topIndex, anchor: { x: point.x, y: top }, cursor: 'ns-resize' } });
          const db = Math.abs(point.y - bottom);
          if (db <= edgeTolerance) edges.push({ dist: db, handle: { item: selected, mode: 'edge-y', yIndex: bottomIndex, anchor: { x: point.x, y: bottom }, cursor: 'ns-resize' } });
        }
        if (point.y >= top && point.y <= bottom) {
          const dl = Math.abs(point.x - left);
          if (dl <= edgeTolerance) edges.push({ dist: dl, handle: { item: selected, mode: 'edge-x', xIndex: leftIndex, anchor: { x: left, y: point.y }, cursor: 'ew-resize' } });
          const dr = Math.abs(point.x - right);
          if (!selected.extend_right && dr <= edgeTolerance) {
            edges.push({ dist: dr, handle: { item: selected, mode: 'edge-x', xIndex: rightIndex, anchor: { x: right, y: point.y }, cursor: 'ew-resize' } });
          }
        }
        if (edges.length) {
          edges.sort((first, second) => first.dist - second.dist);
          return edges[0].handle;
        }
        if (point.x > left && point.x < right && point.y > top && point.y < bottom) {
          return { item: selected, mode: 'move', anchors: [a, b], cursor: 'grab' };
        }
      }
    }

    const item = this.hitAt(point);
    if (item?.type !== 'text' && !(item?.type === 'horizontal' && item === selected)) return null;
    return { item, xIndex: 0, yIndex: 0, anchor: this.handles(item)[0] };
  }

  pointerDown(event, point) {
    const handle = this.handleAt(point);
    if (!handle) return false;
    this.drag = { ...handle, original: point, pointerId: event.pointerId };
    this.chart.container.setPointerCapture(event.pointerId);
    this.chart.hover = null;
    if (handle.item.id !== this.selected) this.onSelect(handle.item.id);
    this.chart.schedule();
    return true;
  }

  pointerMove(event, point) {
    const drag = this.drag;
    if (drag?.pointerId !== event.pointerId) return false;
    if (!drag.draft && Math.hypot(point.x - drag.original.x, point.y - drag.original.y) < 3) return true;
    const { item, mode, xIndex, yIndex, anchor, anchors, original } = drag;
    const deltaX = point.x - original.x;
    const deltaY = point.y - original.y;
    const points = [...item.points];
    if (mode === 'move' && item.type === 'rectangle') {
      const right = points[0].time > points[1].time ? 0 : 1;
      const extended = Boolean(item.extend_right);
      const moved0 = this.chart.drawingPoint({ x: anchors[0].x + deltaX, y: anchors[0].y + deltaY }, { allowFuture: true, clampToPlot: false });
      const moved1 = this.chart.drawingPoint({ x: anchors[1].x + deltaX, y: anchors[1].y + deltaY }, { allowFuture: true, clampToPlot: false });
      points[0] = {
        time: (extended && right === 0) || deltaX === 0 ? points[0].time : moved0.time,
        price: deltaY === 0 ? points[0].price : moved0.price,
      };
      points[1] = {
        time: (extended && right === 1) || deltaX === 0 ? points[1].time : moved1.time,
        price: deltaY === 0 ? points[1].price : moved1.price,
      };
      if (extended && points[1 - right].time > points[right].time) {
        points[right] = { ...points[right], time: points[1 - right].time };
      }
    } else if (mode === 'edge-y' && item.type === 'rectangle') {
      const next = this.chart.drawingPoint({ x: anchor.x, y: anchor.y + deltaY }, { allowFuture: true });
      if (deltaY !== 0) points[yIndex] = { ...points[yIndex], price: next.price };
    } else if (mode === 'edge-x' && item.type === 'rectangle') {
      const next = this.chart.drawingPoint({ x: anchor.x + deltaX, y: anchor.y }, { allowFuture: true });
      const right = points[0].time > points[1].time ? 0 : 1;
      const extended = Boolean(item.extend_right);
      if (deltaX !== 0 && !(extended && xIndex === right)) {
        points[xIndex] = { ...points[xIndex], time: next.time };
        if (extended && xIndex !== right && points[xIndex].time > points[right].time) {
          points[right] = { ...points[right], time: points[xIndex].time };
          if (right === 0) points.reverse();
        }
      }
    } else {
      const next = this.chart.drawingPoint({
        x: anchor.x + deltaX,
        y: anchor.y + deltaY,
      }, { allowFuture: item.type !== 'regression' });
      if (item.type === 'arc') {
        if (xIndex === 2) {
          if (deltaY !== 0) {
            points[2] = { time: Math.round((points[0].time + points[1].time) / 2), price: next.price };
          }
        } else {
          if (deltaX !== 0) points[xIndex] = { ...points[xIndex], time: next.time };
          if (deltaY !== 0) {
            points[0] = { ...points[0], price: next.price };
            points[1] = { ...points[1], price: next.price };
          }
          points[2] = { ...points[2], time: Math.round((points[0].time + points[1].time) / 2) };
        }
      } else {
        const right = points[0].time > (points[1]?.time ?? Infinity) ? 0 : 1;
        const extended = item.type === 'rectangle' && item.extend_right;
        const priceOnly = item.type === 'horizontal' || (extended && xIndex === right);
        if (deltaY !== 0) points[yIndex] = { ...points[yIndex], price: next.price };
        if (!priceOnly && deltaX !== 0) points[xIndex] = { ...points[xIndex], time: next.time };
        if (extended && xIndex !== right && points[xIndex].time > points[right].time) {
          points[right] = { ...points[right], time: points[xIndex].time };
          if (right === 0) points.reverse();
        }
      }
    }
    drag.draft = { ...item, points };
    this.chart.container.style.cursor = mode === 'edge-y' ? 'ns-resize' : mode === 'edge-x' ? 'ew-resize' : 'grabbing';
    this.chart.schedule(true);
    return true;
  }

  pointerUp(event) {
    if (this.drag?.pointerId !== event.pointerId) return false;
    if (event.type === 'pointerup') this.pointerMove(event, this.chart.point(event));
    const { draft, item } = this.drag;
    this.drag = null;
    this.chart.container.style.cursor = '';
    if (event.type === 'pointerup' && draft?.points.some((point, index) =>
      point.time !== item.points[index].time || point.price !== item.points[index].price)) {
      this.pending = draft;
      this.onChange(draft).finally(() => {
        if (this.pending === draft) this.pending = null;
        this.chart.schedule(true);
      });
    }
    this.chart.schedule(true);
    return true;
  }

  click(point) {
    if (!this.enabled()) return;
    if (this.mode) {
      const { type, points, onInsert, onStep } = this.mode;
      const clicked = this.chart.drawingPoint(point, { allowFuture: type !== 'regression' });
      if (type === 'arc') {
        if (points.length === 0) {
          points.push(clicked);
        } else if (points.length === 1) {
          points.push({ time: clicked.time, price: points[0].price });
        } else {
          points.push({ time: Math.round((points[0].time + points[1].time) / 2), price: clicked.price });
        }
      } else {
        points.push(clicked);
      }
      if (points.length >= drawingPointCount(type)) {
        this.mode = null;
        onInsert(points);
      } else {
        onStep?.(points.length);
      }
      this.chart.schedule();
      return;
    }
    this.onSelect(this.hitAt(point)?.id ?? this.chart.customPocAt(point.x, point.y));
  }

  measureLabelBox(ctx, item, a, b) {
    const text = formatMeasureLabel(item, this.chart.digits);
    if (!text) return null;
    ctx.save();
    ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
    const textWidth = ctx.measureText(text).width;
    ctx.restore();
    const boxWidth = textWidth + 10;
    const boxHeight = 18;
    const preferRight = b.x + 8 + boxWidth <= this.chart.plotWidth - 4;
    const x = Math.max(4, Math.min(this.chart.plotWidth - boxWidth - 4, preferRight ? b.x + 8 : b.x - boxWidth - 8));
    const y = Math.max(4, Math.min(this.chart.plotHeight - boxHeight - 4, (a.y + b.y) / 2 - boxHeight / 2));
    return { text, x, y, width: boxWidth, height: boxHeight };
  }

  hit(item, point) {
    const chart = this.chart;
    const [a, b] = this.handles(item);
    if (item.type === 'horizontal') return Math.abs(a.y - point.y) <= 7;
    if (item.type === 'segment') return segmentDistance(point, a, b) <= 7;
    if (item.type === 'measure') {
      const baseEnd = { x: b.x, y: a.y };
      const topStart = { x: a.x, y: b.y };
      if (segmentDistance(point, baseEnd, b) <= 7
          || segmentDistance(point, a, baseEnd) <= 7
          || segmentDistance(point, topStart, b) <= 7) return true;
      const box = this.measureLabelBox(chart.ctx, item, a, b);
      return Boolean(box && point.x >= box.x - 4 && point.x <= box.x + box.width + 4
        && point.y >= box.y - 4 && point.y <= box.y + box.height + 4);
    }
    if (item.type === 'rectangle') {
      const left = Math.min(a.x, b.x), right = Math.max(a.x, b.x);
      const top = Math.min(a.y, b.y), bottom = Math.max(a.y, b.y);
      if (point.x < left - 6 || point.x > right + 6 || point.y < top - 6 || point.y > bottom + 6) return false;
      return item.fill || Math.min(Math.abs(point.x - left), Math.abs(point.x - right),
        Math.abs(point.y - top), Math.abs(point.y - bottom)) <= 6;
    }
    if (item.type === 'regression') {
      const g = this.regressionGeometry(item);
      if (!g) return segmentDistance(point, a, b) <= 7;
      if (item.show_base !== false && segmentDistance(point, { x: g.x0, y: g.yBase0 }, { x: g.xEnd, y: g.yBaseEnd }) <= 7) return true;
      if (item.show_up !== false && segmentDistance(point, { x: g.x0, y: g.yUp0 }, { x: g.xEnd, y: g.yUpEnd }) <= 7) return true;
      if (item.show_down !== false && segmentDistance(point, { x: g.x0, y: g.yDown0 }, { x: g.xEnd, y: g.yDownEnd }) <= 7) return true;
      if (item.fill !== false && point.x >= Math.min(g.x0, g.xEnd) && point.x <= Math.max(g.x0, g.xEnd) && g.xEnd !== g.x0) {
        const u = (point.x - g.x0) / (g.xEnd - g.x0);
        const yUp = g.yUp0 + (g.yUpEnd - g.yUp0) * u;
        const yDown = g.yDown0 + (g.yDownEnd - g.yDown0) * u;
        return point.y >= Math.min(yUp, yDown) - 4 && point.y <= Math.max(yUp, yDown) + 4;
      }
      return false;
    }
    if (item.type === 'arc') {
      const g = this.arcGeometry(item);
      if (!g) return false;
      if (!g.apex || g.ry < 0.5 || g.rx < 0.5) return segmentDistance(point, g.a, g.b) <= 7;
      const steps = 24;
      let prev = { x: g.cx - g.rx, y: g.cy };
      for (let i = 1; i <= steps; i++) {
        const theta = (Math.PI * i) / steps;
        const curr = {
          x: g.cx - g.rx * Math.cos(theta),
          y: g.cy + g.dir * g.ry * Math.sin(theta),
        };
        if (segmentDistance(point, prev, curr) <= 7) return true;
        prev = curr;
      }
      if (item.fill) {
        const dx = (point.x - g.cx) / g.rx;
        const dy = (point.y - g.cy) / g.ry;
        const sameSide = g.dir < 0 ? point.y <= g.cy : point.y >= g.cy;
        if (sameSide && dx * dx + dy * dy <= 1) return true;
      }
      return false;
    }
    const ctx = chart.ctx;
    ctx.save();
    ctx.font = this.font(item);
    const width = ctx.measureText(item.text).width;
    ctx.restore();
    return point.x >= a.x - 6 && point.x <= a.x + width + 10 && Math.abs(point.y - a.y) <= item.font_size / 2 + 5;
  }

  settings() {
    const chart = this.chart;
    const item = this.selectedDrawing();
    if (!item || this.mode || !chart.range || !chart.bars.length) return null;
    const pts = this.handles(item);
    const horizontal = item.type === 'horizontal';
    const xs = pts.map(p => p.x);
    const ys = pts.map(p => p.y);
    const left = horizontal ? 0 : Math.min(...xs);
    const right = horizontal ? chart.plotWidth : Math.max(...xs);
    const top = Math.min(...ys);
    const bottom = Math.max(...ys);
    if (right < 0 || left >= chart.plotWidth || bottom < 0 || top >= chart.plotHeight) return null;
    return {
      id: item.id, color: item.type === 'regression' ? (item.up_color ?? item.color) : item.color,
      x: horizontal ? chart.plotWidth / 2 : Math.min(right, chart.plotWidth - 1),
      label: 'Configura ' + DRAWING_LABELS[item.type].toLowerCase(),
    };
  }

  font(item) {
    return `${item.font_size}px "Segoe UI", system-ui, sans-serif`;
  }

  drawItem(ctx, item) {
    const [a, b] = this.handles(item);
    ctx.save();
    ctx.strokeStyle = ctx.fillStyle = item.color;
    ctx.lineWidth = item.width;
    ctx.setLineDash(DASH_PATTERNS[item.dash] ?? []);
    if (item.type === 'text') {
      ctx.font = this.font(item);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(item.text, a.x + 5, a.y);
    } else if (item.type === 'measure') {
      const guideX0 = a.x, guideX1 = b.x;
      if (Math.abs(guideX1 - guideX0) > 0.5) {
        ctx.save();
        ctx.lineWidth = 1;
        ctx.globalAlpha = 0.5;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(guideX0, a.y);
        ctx.lineTo(guideX1, a.y);
        ctx.moveTo(guideX0, b.y);
        ctx.lineTo(guideX1, b.y);
        ctx.stroke();
        ctx.restore();
      }
      ctx.beginPath();
      ctx.moveTo(b.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
      const dy = b.y - a.y;
      if (Math.abs(dy) >= 4) {
        const dir = dy > 0 ? 1 : -1;
        const head = Math.min(8, Math.abs(dy) * 0.45);
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(b.x - head * 0.65, b.y - dir * head);
        ctx.lineTo(b.x, b.y);
        ctx.lineTo(b.x + head * 0.65, b.y - dir * head);
        ctx.stroke();
      }
      const box = this.measureLabelBox(ctx, item, a, b);
      if (box) {
        ctx.setLineDash([]);
        ctx.fillStyle = this.chart.colors.overlay;
        ctx.fillRect(box.x, box.y, box.width, box.height);
        ctx.lineWidth = 1;
        ctx.strokeStyle = item.color;
        ctx.strokeRect(box.x + 0.5, box.y + 0.5, box.width - 1, box.height - 1);
        ctx.fillStyle = item.color;
        ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(box.text, box.x + 5, box.y + box.height / 2);
      }
    } else if (item.type === 'rectangle') {
      const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
      const width = Math.abs(b.x - a.x), height = Math.abs(b.y - a.y);
      if (item.fill) {
        ctx.globalAlpha = item.fill_opacity / 100;
        ctx.fillRect(x, y, width, height);
        ctx.globalAlpha = 1;
      }
      ctx.strokeRect(x, y, width, height);
    } else if (item.type === 'regression') {
      const g = this.regressionGeometry(item);
      if (!g) {
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      } else {
        const baseColor = item.base_color ?? '#ef4444';
        const upColor = item.up_color ?? '#2563eb';
        const downColor = item.down_color ?? '#2563eb';
        const fillOpacity = Math.max(0, Math.min(100, item.fill_opacity ?? 15)) / 100;
        if (item.fill !== false && fillOpacity > 0) {
          ctx.save();
          ctx.globalAlpha = fillOpacity;
          if (item.show_up !== false) {
            ctx.fillStyle = baseColor;
            ctx.beginPath();
            ctx.moveTo(g.x0, g.yUp0);
            ctx.lineTo(g.xEnd, g.yUpEnd);
            ctx.lineTo(g.xEnd, g.yBaseEnd);
            ctx.lineTo(g.x0, g.yBase0);
            ctx.closePath();
            ctx.fill();
          }
          if (item.show_down !== false) {
            ctx.fillStyle = downColor;
            ctx.beginPath();
            ctx.moveTo(g.x0, g.yBase0);
            ctx.lineTo(g.xEnd, g.yBaseEnd);
            ctx.lineTo(g.xEnd, g.yDownEnd);
            ctx.lineTo(g.x0, g.yDown0);
            ctx.closePath();
            ctx.fill();
          }
          ctx.restore();
        }
        if (item.show_up !== false) {
          ctx.strokeStyle = upColor;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(g.x0, g.yUp0);
          ctx.lineTo(g.xEnd, g.yUpEnd);
          ctx.stroke();
        }
        if (item.show_down !== false) {
          ctx.strokeStyle = downColor;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(g.x0, g.yDown0);
          ctx.lineTo(g.xEnd, g.yDownEnd);
          ctx.stroke();
        }
        if (item.show_base !== false) {
          ctx.strokeStyle = baseColor;
          ctx.setLineDash(DASH_PATTERNS[item.dash] ?? [5, 4]);
          ctx.beginPath();
          ctx.moveTo(g.x0, g.yBase0);
          ctx.lineTo(g.xEnd, g.yBaseEnd);
          ctx.stroke();
        }
        if (item.show_pearson_r !== false) {
          const rText = `r = ${g.reg.pearsonR.toFixed(4)}`;
          ctx.save();
          ctx.setLineDash([]);
          ctx.font = '600 11px "Segoe UI", system-ui, sans-serif';
          const tw = ctx.measureText(rText).width;
          const lx = Math.max(4, Math.min(this.chart.plotWidth - tw - 8, g.x0));
          const ly = Math.max(14, Math.min(this.chart.plotHeight - 6, Math.max(g.yDown0, g.yBase0) + 14));
          ctx.fillStyle = this.chart.colors.overlay;
          ctx.fillRect(lx - 3, ly - 9, tw + 6, 16);
          ctx.fillStyle = downColor;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          ctx.fillText(rText, lx, ly);
          ctx.restore();
        }
      }
    } else if (item.type === 'arc') {
      const g = this.arcGeometry(item);
      if (g) {
        if (!g.apex || g.ry < 0.5 || g.rx < 0.5) {
          ctx.save();
          if (!g.apex) ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.moveTo(g.a.x, g.a.y);
          ctx.lineTo(g.b.x, g.b.y);
          ctx.stroke();
          ctx.restore();
        } else {
          ctx.beginPath();
          ctx.ellipse(g.cx, g.cy, g.rx, g.ry, 0, Math.PI, 0, g.dir > 0);
          if (item.fill) {
            ctx.save();
            ctx.closePath();
            ctx.globalAlpha = (item.fill_opacity ?? 20) / 100;
            ctx.fill();
            ctx.restore();
          }
          ctx.beginPath();
          ctx.ellipse(g.cx, g.cy, g.rx, g.ry, 0, Math.PI, 0, g.dir > 0);
          ctx.stroke();
        }
      }
    } else {
      ctx.beginPath();
      ctx.moveTo(b ? a.x : 0, a.y);
      ctx.lineTo(b ? b.x : this.chart.plotWidth, b ? b.y : a.y);
      ctx.stroke();
    }
    ctx.restore();
  }

  draw(ctx) {
    for (const item of this.items) {
      if (item.visible && item.type !== 'custom_poc') {
        const draft = this.drag?.draft ?? this.pending;
        this.drawItem(ctx, draft?.id === item.id ? draft : item);
      }
    }
  }

  drawOverlay(ctx, hover) {
    const chart = this.chart;
    if (!chart.range || !chart.bars.length) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, chart.plotWidth, chart.plotHeight);
    ctx.clip();
    if (this.mode?.points.length && hover) {
      const hoverPoint = chart.drawingPoint(hover, { allowFuture: this.mode.type !== 'regression' });
      let previewPoints;
      if (this.mode.type === 'arc') {
        if (this.mode.points.length === 1) {
          previewPoints = [this.mode.points[0], { time: hoverPoint.time, price: this.mode.points[0].price }];
        } else {
          const [p0, p1] = this.mode.points;
          previewPoints = [p0, p1, { time: Math.round((p0.time + p1.time) / 2), price: hoverPoint.price }];
        }
      } else {
        previewPoints = [...this.mode.points, hoverPoint];
      }
      this.drawItem(ctx, { type: this.mode.type, ...this.mode.style, points: previewPoints });
    }
    const selected = this.selectedDrawing();
    if (selected && !this.mode && !chart.rangeSelection) {
      const draft = this.drag?.draft ?? this.pending;
      const item = draft?.id === selected.id ? draft : selected;
      ctx.fillStyle = chart.colors.surface;
      ctx.strokeStyle = chart.colors.label;
      ctx.lineWidth = 2;
      for (const { anchor: { x, y } } of this.grips(item)) {
        ctx.fillRect(x - 4, y - 4, 8, 8);
        ctx.strokeRect(x - 4, y - 4, 8, 8);
      }
    }
    ctx.restore();
  }
}
