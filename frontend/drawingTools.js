import { DASH_PATTERNS } from './lineConfig.js';

export const DRAWING_LABELS = {
  measure: 'Misura', segment: 'Linea generica', horizontal: 'Linea orizzontale', rectangle: 'Rettangolo', text: 'Testo',
};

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

  insert(type, style, onInsert) {
    this.mode = { type, style, onInsert, points: [] };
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

  handles(item) {
    const chart = this.chart;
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
      : (item.type === 'segment' || item.type === 'measure') ? [[0, 0], [1, 1]] : [[0, 0]];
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
    const { item, xIndex, yIndex, anchor, original } = drag;
    const deltaX = point.x - original.x;
    const deltaY = point.y - original.y;
    const next = this.chart.drawingPoint({
      x: anchor.x + deltaX,
      y: anchor.y + deltaY,
    });
    const points = [...item.points];
    const right = points[0].time > (points[1]?.time ?? Infinity) ? 0 : 1;
    const extended = item.type === 'rectangle' && item.extend_right;
    const priceOnly = item.type === 'horizontal' || (extended && xIndex === right);
    if (deltaY !== 0) points[yIndex] = { ...points[yIndex], price: next.price };
    if (!priceOnly && deltaX !== 0) points[xIndex] = { ...points[xIndex], time: next.time };
    if (extended && xIndex !== right && points[xIndex].time > points[right].time) {
      points[right] = { ...points[right], time: points[xIndex].time };
      if (right === 0) points.reverse();
    }
    drag.draft = { ...item, points };
    this.chart.container.style.cursor = 'grabbing';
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
      const { type, points, onInsert } = this.mode;
      points.push(this.chart.drawingPoint(point));
      if (points.length === 2 || type === 'horizontal' || type === 'text') {
        this.mode = null;
        onInsert(points);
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
    const [a, b = a] = this.handles(item);
    const horizontal = item.type === 'horizontal';
    const left = horizontal ? 0 : Math.min(a.x, b.x);
    const right = horizontal ? chart.plotWidth : Math.max(a.x, b.x);
    if (right < 0 || left >= chart.plotWidth || Math.max(a.y, b.y) < 0 || Math.min(a.y, b.y) >= chart.plotHeight) return null;
    return {
      id: item.id, color: item.color, x: horizontal ? chart.plotWidth / 2 : Math.min(right, chart.plotWidth - 1),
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
      this.drawItem(ctx, { type: this.mode.type, ...this.mode.style, points: [...this.mode.points, chart.drawingPoint(hover)] });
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
