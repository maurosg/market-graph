import { DASH_PATTERNS } from './lineConfig.js';

export const DRAWING_LABELS = {
  segment: 'Linea generica', horizontal: 'Linea orizzontale', rectangle: 'Rettangolo', text: 'Testo',
};

const POINT_TOLERANCE = 8;

export function drawingPriceFormatter(tickSize) {
  const tick = Number(tickSize);
  if (!Number.isFinite(tick) || tick <= 0) return String;
  const [mantissa, exponent = '0'] = String(tick).split('e');
  const decimals = Math.max(0, (mantissa.split('.')[1]?.length ?? 0) - Number(exponent));
  if (decimals > 100) return String;
  return new Intl.NumberFormat('en-US', {
    useGrouping: false, minimumFractionDigits: decimals, maximumFractionDigits: decimals,
  }).format;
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

  handleAt(point) {
    if (!this.enabled() || this.mode || this.chart.rangeSelection || !this.chart.range) return null;
    const item = this.items.find(entry => entry.id === this.selected && entry.visible && entry.type !== 'custom_poc');
    if (!item) return null;
    const anchors = this.handles(item);
    if (item.type === 'horizontal' || item.type === 'text') {
      if (!this.hit(item, point)) return null;
      return { item, xIndex: 0, yIndex: 0, anchor: anchors[0] };
    }
    const corners = item.type === 'rectangle' ? [[0, 0], [1, 1], [0, 1], [1, 0]] : [[0, 0], [1, 1]];
    let closest = null;
    let distance = POINT_TOLERANCE;
    for (const [xIndex, yIndex] of corners) {
      const anchor = { x: anchors[xIndex].x, y: anchors[yIndex].y };
      const offset = Math.hypot(anchor.x - point.x, anchor.y - point.y);
      if (this.inPlot(anchor) && offset <= distance) {
        closest = { item, xIndex, yIndex, anchor };
        distance = offset;
      }
    }
    return closest;
  }

  pointerDown(event, point) {
    if (this.mode || this.chart.rangeSelection) return false;
    const handle = this.handleAt(point);
    if (!handle) return false;
    this.drag = { ...handle, original: point, pointerId: event.pointerId };
    this.chart.container.setPointerCapture(event.pointerId);
    return true;
  }

  pointerMove(event, point) {
    const drag = this.drag;
    if (drag?.pointerId !== event.pointerId) return false;
    if (!drag.draft && Math.hypot(point.x - drag.original.x, point.y - drag.original.y) < 3) return true;
    const { item, xIndex, yIndex, anchor, original } = drag;
    const deltaY = point.y - original.y;
    const next = this.chart.drawingPoint({
      x: anchor.x + point.x - original.x,
      y: anchor.y + deltaY,
    });
    const points = [...item.points];
    const right = points[0].time > (points[1]?.time ?? Infinity) ? 0 : 1;
    const extended = item.type === 'rectangle' && item.extend_right;
    const priceOnly = item.type === 'horizontal' || (extended && xIndex === right);
    if (deltaY !== 0) points[yIndex] = { ...points[yIndex], price: next.price };
    if (!priceOnly) points[xIndex] = { ...points[xIndex], time: next.time };
    if (extended && xIndex !== right && next.time >= points[right].time) {
      points[right] = { ...points[right], time: next.time };
      if (right === 0) points.reverse();
    }
    drag.draft = { ...item, points };
    this.chart.container.style.cursor = 'grabbing';
    this.chart.schedule(true);
    return true;
  }

  pointerUp(event) {
    if (this.drag?.pointerId !== event.pointerId) return false;
    const { draft, item } = this.drag;
    this.drag = null;
    this.chart.container.style.cursor = '';
    if (event.type === 'pointerup' && draft && JSON.stringify(draft) !== JSON.stringify(item)) {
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
    const item = this.items.findLast(entry => entry.visible && this.hit(entry, point));
    this.onSelect(item?.id ?? null);
  }

  hit(item, point) {
    const chart = this.chart;
    if (item.type === 'custom_poc') {
      const profile = chart.customPocs.find(poc => poc.id === item.id);
      if (!profile || point.x < chart.drawingX(profile.start) - 6 || point.x > chart.drawingX(profile.end) + 6) return false;
      const time = chart.bars[chart.barAt(point.x)].time;
      const price = item.progressive && profile.points.findLast(entry => entry.time <= time)?.price;
      if ((Number.isFinite(price) && Math.abs(chart.yAt(price) - point.y) < 7)
          || (item.fixed && Number.isFinite(profile.fixedPrice) && Math.abs(chart.yAt(profile.fixedPrice) - point.y) < 7)) return true;
      const rows = profile.volumeRows;
      if (!item.show_volume_profile || !rows.length) return false;
      const fromEnd = item.volume_profile_side === 'right';
      const x = chart.drawingX(fromEnd ? profile.end : profile.start);
      return x >= 0 && x < chart.plotWidth && Math.abs(x - point.x) <= 10
        && point.y >= chart.yAt(rows.at(-1)[0]) - 5 && point.y <= chart.yAt(rows[0][0]) + 5;
    }
    const [a, b] = this.handles(item);
    if (item.type === 'horizontal') return Math.abs(a.y - point.y) <= 7;
    if (item.type === 'segment') return segmentDistance(point, a, b) <= 7;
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
    const item = this.items.find(entry => entry.id === this.selected && entry.visible && entry.type !== 'custom_poc');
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
    ctx.restore();
  }
}
