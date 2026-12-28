import assert from 'node:assert/strict';
import test from 'node:test';
import { CandleChart, candleTime, weeklyBusinessDate } from '../frontend/chart.js';
import { computeRegressionTrend, DrawingTools, formatDrawingPrice, formatMeasureLabel } from '../frontend/drawingTools.js';
import { noteAlertLevels } from '../frontend/levels.js';
import { DASH_PATTERNS, resolveLineStyles } from '../frontend/lineConfig.js';
import { computeThresholdTrafficLight, computeTrafficLight, matchesTrafficLightAlertFilter } from '../frontend/watchlist.js';

const bars = Array.from({ length: 600 }, (_, index) => ({
  time: Date.UTC(2024, 0, index + 1), open: index + 5,
  high: index + 7, low: index + 4, close: index + 6,
}));

function atLatest() {
  // Exercise the production viewport calculations without a DOM or a canvas.
  const chart = Object.create(CandleChart.prototype);
  Object.assign(chart, {
    bars, spacing: 7, plotWidth: 880, plotHeight: 500,
    range: { min: 5, max: 105 }, container: { style: {} }, wheels: [], schedule() {},
    hourlyDates: new Map(), hourlyShades: new Map(),
  });
  chart.right = chart.latestRight();
  return chart;
}

function timeBands(timeframe, dates) {
  const chart = atLatest();
  const shaded = [];
  Object.assign(chart, {
    timeframe, bars: dates.map(time => ({ time: candleTime(time) })),
    timeBandsVisible: true, colors: { band: '#f5f8fc' },
    spacing: 10, plotWidth: 100, plotHeight: 40, xAt: index => 10 + index * 10,
    hourlyDates: new Map(), hourlyShades: new Map(),
    ctx: { fillRect(x, y, width, height) { shaded.push([x, y, width, height]); } },
  });
  return { chart, shaded };
}

test('hourly bands follow the exchange date and keep their phase after history is prepended', () => {
  const { chart, shaded } = timeBands('H', [
    '2026-03-06 20:30:00', '2026-03-10 00:30:00', '2026-03-10 03:30:00', '2026-03-10 04:30:00',
  ]);
  chart.setSessionTimeZone('America/New_York');
  const shadeAt = index => chart.hourlyShades.get(chart.hourlyDates.get(chart.bars[index].time));
  assert.deepEqual(chart.bars.map((bar, index) => shadeAt(index)), [false, true, true, false]);
  chart.drawTimeBands(0, 3);
  assert.deepEqual(shaded, [[15, 0, 20, 40]]);
  chart.prepend([{ time: candleTime('2026-03-05 20:30:00') }, ...chart.bars]);
  assert.deepEqual(chart.bars.map((bar, index) => shadeAt(index)), [true, false, true, true, false]);
  chart.updateLatest([...chart.bars, { time: candleTime('2026-03-11 04:30:00') }]);
  assert.equal(shadeAt(5), true);
  chart.setTimeBands(false);
  shaded.length = 0;
  chart.drawTimeBands(0, 5);
  assert.deepEqual(shaded, []);
});

test('4H bands alternate every session day and keep their phase after history is prepended', () => {
  const { chart, shaded } = timeBands('4H', [
    '2026-03-09 12:00:00', '2026-03-09 16:00:00', '2026-03-10 12:00:00', '2026-03-10 16:00:00', '2026-03-11 12:00:00',
  ]);
  chart.setSessionTimeZone('America/New_York');
  const shadeAt = index => chart.hourlyShades.get(chart.hourlyDates.get(chart.bars[index].time));
  assert.deepEqual(chart.bars.map((_, index) => shadeAt(index)), [false, false, true, true, false]);
  chart.drawTimeBands(0, 4);
  assert.deepEqual(shaded, [[25, 0, 20, 40]]);
  chart.prepend([{ time: candleTime('2026-03-06 16:00:00') }, ...chart.bars]);
  assert.deepEqual(chart.bars.map((_, index) => shadeAt(index)), [true, false, false, true, true, false]);
});

test('daily bands use Monday boundaries across New Year and weekly bands use the candle month', () => {
  for (const [timeframe, dates] of [
    ['D', ['2026-12-24', '2026-12-28', '2027-01-01', '2027-01-04']],
    ['W', ['2026-09-25', '2026-10-02', '2026-10-09', '2026-11-06']],
  ]) {
    const { chart, shaded } = timeBands(timeframe, dates);
    chart.drawTimeBands(0, 3);
    const shades = [10, 20, 30, 40].map(x => shaded.some(([left, , width]) => left <= x && x < left + width));
    assert.equal(shades[0], shades[3]);
    assert.equal(shades[1], shades[2]);
    assert.notEqual(shades[0], shades[1]);
    // The overlap retains the same shade after the first visible candle changes.
    shaded.length = 0;
    chart.drawTimeBands(1, 3);
    assert.deepEqual([20, 30, 40].map(x => shaded.some(([left, , width]) => left <= x && x < left + width)),
      shades.slice(1));
  }
});

test('drawing prices use two decimal places without snapping to a tick', () => {
  assert.equal(formatDrawingPrice(12.03456), '12.03');
  assert.equal(formatDrawingPrice(12), '12.00');
  assert.equal(formatDrawingPrice(1.005), '1.01');
  assert.equal(formatDrawingPrice(-1.005), '-1.01');
});

test('drawing points snap in time but keep a free price and an extended rectangle follows appended candles', () => {
  const chart = atLatest();
  chart.timeframe = 'D';
  const tools = new DrawingTools(chart, {});
  const point = chart.drawingPoint({ x: chart.xAt(590) + 2, y: 123.27 });
  assert.equal(point.time, bars[590].time);
  assert.equal(point.price, 80.35);
  assert.equal(chart.drawingX(bars[590].time + 18 * 3600000), chart.xAt(590));
  const rectangle = { type: 'rectangle', points: [point, { time: bars[591].time, price: 37 }], extend_right: true };
  assert.equal(tools.handles(rectangle)[1].x, chart.xAt(599));
  chart.bars = [...bars, { time: bars.at(-1).time + 86400000 }];
  assert.equal(tools.handles(rectangle)[1].x, chart.xAt(600));
  assert.equal(tools.handles({ ...rectangle, extend_right: false })[1].x, chart.xAt(591));
});

test('the selected rectangle draws four grips and can be resized at a mixed corner', () => {
  const chart = atLatest();
  chart.timeframe = 'D';
  chart.container = { style: {}, setPointerCapture() {} };
  const tools = new DrawingTools(chart, { enabled: () => true });
  const rectangle = {
    id: 'rect', type: 'rectangle', visible: true,
    points: [{ time: bars[550].time, price: 80 }, { time: bars[560].time, price: 40 }],
  };
  tools.setItems([rectangle]);
  const marks = [];
  chart.colors = { surface: '#fff', label: '#000' };
  const ctx = {
    save() {}, beginPath() {}, rect() {}, clip() {}, restore() {}, fillRect() {},
    strokeRect(x, y) { marks.push([x + 4, y + 4]); },
  };
  tools.drawOverlay(ctx);
  assert.equal(marks.length, 0);
  tools.select(rectangle.id);
  tools.drawOverlay(ctx);
  assert.deepEqual(marks, [
    [chart.xAt(550), chart.yAt(80)], [chart.xAt(560), chart.yAt(40)],
    [chart.xAt(550), chart.yAt(40)], [chart.xAt(560), chart.yAt(80)],
  ]);
  const corner = { x: chart.xAt(560), y: chart.yAt(80) };
  assert.ok(tools.pointerDown({ pointerId: 1 }, corner));
  tools.pointerMove({ pointerId: 1 }, { x: chart.xAt(562), y: corner.y });
  assert.deepEqual(tools.drag.draft.points, [
    { time: bars[550].time, price: 80 }, { time: bars[562].time, price: 40 },
  ]);
  tools.pointerMove({ pointerId: 1 }, { x: chart.xAt(562), y: chart.yAt(75) });
  assert.deepEqual(tools.drag.draft.points, [
    { time: bars[550].time, price: 75 }, { time: bars[562].time, price: 40 },
  ]);
  tools.cancel();
  assert.equal(tools.settings().x, chart.xAt(560));
});

test('dragging unselected text commits the release position and ignores cancellation', () => {
  const chart = atLatest();
  chart.timeframe = 'D';
  chart.container = { style: {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, top: 0 }) };
  chart.ctx = { save() {}, restore() {}, measureText: () => ({ width: 65 }) };
  const saved = [];
  const tools = new DrawingTools(chart, {
    enabled: () => true,
    onSelect: id => tools.select(id),
    onChange: async item => saved.push(item),
  });
  const point = { time: bars[550].time, price: 80 };
  tools.setItems([{ id: 'note', type: 'text', visible: true, font_size: 14, points: [point], text: 'Nota' }]);
  const start = { x: chart.xAt(550) + 35, y: chart.yAt(80) };
  assert.ok(tools.pointerDown({ pointerId: 1 }, start));
  assert.equal(tools.selected, 'note');
  tools.pointerMove({ pointerId: 1 }, { x: start.x + 14, y: start.y + 10 });
  tools.pointerUp({ type: 'pointercancel', pointerId: 1 });
  assert.equal(saved.length, 0);

  assert.ok(tools.pointerDown({ pointerId: 1 }, start));
  tools.pointerMove({ pointerId: 1 }, { x: start.x + 14, y: start.y + 10 });
  tools.pointerUp({ type: 'pointerup', pointerId: 1, clientX: start.x + 28, clientY: start.y + 12.27 });
  assert.deepEqual(saved[0].points, [{ time: bars[554].time, price: 77.55 }]);
  assert.equal(saved.length, 1);
});

test('custom volume profiles follow the selected candles and disappear when their anchor leaves the plot', () => {
  const chart = atLatest();
  const strokes = [];
  let path;
  chart.ctx = {
    beginPath() { path = []; },
    moveTo(x, y) { path.push([x, y]); },
    lineTo(x, y) { path.push([x, y]); },
    closePath() {},
    fill() {},
    stroke() { strokes.push({ color: this.strokeStyle, path }); },
  };
  chart.timeframe = 'D';
  const start = 550;
  const end = 560;
  const profile = { timeframe: 'D', start: bars[start].time, end: bars[end].time, volumeRows: [[65, 50]], show_volume_profile: true };
  chart.customPocs = [
    { ...profile, volume_profile_side: 'left', color: '#123456' },
    { ...profile, volume_profile_side: 'right', color: '#abcdef' },
    { ...profile, show_volume_profile: false },
  ];
  const draw = () => {
    strokes.length = 0;
    chart.drawVolumeProfiles();
    return strokes.map(({ color }) => color);
  };
  assert.deepEqual(draw(), ['#123456', '#abcdef']);
  const y = chart.yAt(65);
  assert.deepEqual(strokes[0].path, [[chart.xAt(start), y], [chart.xAt(end), y]]);
  assert.deepEqual(strokes[1].path, [[chart.xAt(end), y], [chart.xAt(start), y]]);

  chart.right = start + (chart.plotWidth + 4) / chart.spacing;
  assert.deepEqual(draw(), ['#abcdef']);
  chart.right = end - 4 / chart.spacing;
  assert.deepEqual(draw(), ['#123456']);
  chart.right = chart.latestRight();
  assert.deepEqual(draw(), ['#123456', '#abcdef']);

  chart.customPocs = [{ ...chart.customPocs[0], start: bars[end].time }];
  assert.deepEqual(draw(), ['#123456']);
  assert.deepEqual(strokes[0].path, [[chart.xAt(end), y], [chart.xAt(end) + chart.spacing / 2, y]]);

  chart.customPocs = [];
  chart.volumeProfile = { volume_profile: [[65, 50]], volume_high_profile: [[65, 100]] };
  chart.pocOptions = { poc_all: true, poc_high: true };
  draw();
  const fullWidth = chart.plotWidth * .18;
  assert.deepEqual(strokes[0].path, [[0, y], [fullWidth / 2, y]]);
  assert.deepEqual(strokes[1].path, [[chart.plotWidth, y], [chart.plotWidth - fullWidth, y]]);
});

test('a projected start anchor waits for history instead of attaching to the first loaded candle', () => {
  const chart = atLatest();
  let strokes = 0;
  chart.ctx = { beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {}, stroke() { strokes++; } };
  chart.timeframe = 'D';
  chart.bars = bars.slice(550);
  chart.hasOlderBars = true;
  chart.right = chart.latestRight();
  chart.customPocs = [{
    timeframe: 'W', start: bars[545].time, end: bars[560].time, volumeRows: [[65, 50]],
    show_volume_profile: true, volume_profile_side: 'left', color: '#123456',
  }];
  chart.drawVolumeProfiles();
  assert.equal(strokes, 0);
  chart.prepend(bars.slice(540), true);
  chart.drawVolumeProfiles();
  assert.equal(strokes, 1);
});

test('a custom profile controls fill opacity independently of its outline', () => {
  const chart = atLatest();
  const filled = [];
  const fillStyles = [];
  const strips = [];
  let strokes = 0;
  let path;
  chart.ctx = {
    beginPath() { path = []; },
    moveTo(x, y) { path.push([x, y]); },
    lineTo(x, y) { path.push([x, y]); },
    closePath() {},
    fill() { filled.push(path); fillStyles.push(this.fillStyle); },
    fillRect(...rect) { strips.push(rect); },
    stroke() { strokes++; },
  };
  chart.timeframe = 'D';
  const profile = {
    timeframe: 'D', start: bars[550].time, end: bars[560].time, volumeRows: [[25, 50], [45, 100]],
    show_volume_profile: true, volume_profile_side: 'right', color: '#123456',
  };
  chart.customPocs = [profile];
  chart.drawVolumeProfiles();
  assert.equal(strokes, 1);
  assert.equal(fillStyles[0], 'rgba(18, 52, 86, 0.2)');
  chart.customPocs = [{ ...profile, show_volume_profile_outline: false, volume_profile_fill_opacity: 100 }];
  chart.drawVolumeProfiles();
  assert.equal(strokes, 1);
  assert.equal(filled.length, 2);
  assert.deepEqual(filled[1], filled[0]);
  assert.equal(fillStyles[1], 'rgba(18, 52, 86, 1)');

  chart.customPocs = [{ ...profile, volume_profile_fill_opacity: 0 }];
  chart.drawVolumeProfiles();
  assert.equal(strokes, 2);
  assert.equal(filled.length, 2);

  chart.customPocs = [{ ...profile, show_volume_profile_outline: false, volumeRows: [[45, 100]] }];
  chart.drawVolumeProfiles();
  assert.equal(strokes, 2);
  assert.deepEqual(strips, [[chart.xAt(560), chart.yAt(45) - 0.5, -70, 1]]);
});

test('custom POC selection snaps to candles, supports reverse order and ignores drags', () => {
  const chart = atLatest();
  chart.container = { style: {}, setPointerCapture() {} };
  chart.point = event => event;
  const picked = [];
  chart.selectPocRange((...range) => picked.push(range));
  const pointer = (index, type) => ({
    x: chart.xAt(index), y: 120, pointerId: 1, isPrimary: true, button: 0, type,
  });
  chart.pointerDown(pointer(598, 'pointerdown'));
  chart.pointerUp(pointer(598, 'pointerup'));
  assert.equal(chart.rangeSelection.start, bars[598].time);
  chart.pointerDown(pointer(590, 'pointerdown'));
  chart.pointerMove(pointer(580, 'pointermove'));
  chart.pointerUp(pointer(580, 'pointerup'));
  assert.deepEqual(picked, [[bars[598].time]]);
  chart.pointerDown(pointer(585, 'pointerdown'));
  chart.pointerUp(pointer(585, 'pointerup'));
  assert.deepEqual(picked.at(-1), [bars[585].time, bars[598].time]);
  assert.equal(chart.rangeSelection, null);
});

test('custom POC handles resize one endpoint with the creation date label and keep the viewport fixed', () => {
  const chart = atLatest();
  chart.timeframe = 'D';
  chart.container = { style: {}, setPointerCapture() {} };
  chart.point = event => event;
  chart.onHover = () => {};
  chart.colors = {};
  const labels = [];
  const lines = [];
  const fills = [];
  chart.cursorCtx = {
    clearRect() {}, setLineDash() {}, beginPath() {}, stroke() {},
    save() {}, restore() {}, rect() {}, clip() {},
    fillRect(...rect) { fills.push(rect); },
    moveTo(...point) { lines.push(point); }, lineTo(...point) { lines.push(point); },
    measureText() { return { width: 90 }; },
    fillText(...label) { labels.push(label); },
  };
  const start = bars[550].time;
  const end = bars[560].time;
  const saves = [];
  chart.setPocResizeRanges([{ id: 'poc', start, end }], (...patch) => saves.push(patch));
  assert.equal(chart.pocHandles().length, 0);
  new DrawingTools(chart, { enabled: () => false }).select('poc');
  const handles = chart.pocHandles();
  assert.deepEqual(handles.map(handle => handle.edge), ['start', 'end']);
  assert.ok(handles.every(handle => handle.y >= chart.plotHeight - 10));
  const pointer = (x, y, type) => ({ x, y, pointerId: 1, isPrimary: true, button: 0, type });
  const target = chart.xAt(545);
  chart.selectPocRange(() => {});
  assert.equal(chart.pocHandles().length, 0);
  chart.hover = { x: target, y: 120 };
  chart.drawCursor();
  const [dateLabel] = labels;
  chart.selectPocRange(null);
  const right = chart.right;
  chart.pointerDown(pointer(handles[0].x, handles[0].y, 'pointerdown'));
  chart.pointerMove(pointer(target, chart.plotHeight + 10, 'pointermove'));
  labels.length = lines.length = fills.length = 0;
  chart.drawCursor();
  assert.deepEqual(labels, [dateLabel]);
  assert.deepEqual(fills[0], [target - chart.spacing / 2, 0, (560 - 545 + 1) * chart.spacing, chart.plotHeight]);
  assert.deepEqual(lines, [[Math.round(target) + 0.5, 0], [Math.round(target) + 0.5, chart.plotHeight]]);
  assert.equal(chart.right, right);
  assert.deepEqual(saves, []);
  chart.pointerUp(pointer(target, chart.plotHeight + 10, 'pointerup'));
  assert.deepEqual(saves, [['poc', 'start', bars[545].time]]);

  chart.pointerDown(pointer(handles[1].x, handles[1].y, 'pointerdown'));
  chart.pointerUp(pointer(target, chart.plotHeight, 'pointerup'));
  assert.deepEqual(saves.at(-1), ['poc', 'end', start]);
  chart.pointerDown(pointer(handles[1].x, handles[1].y, 'pointerdown'));
  chart.pointerUp(pointer(target, chart.plotHeight, 'pointercancel'));
  assert.equal(saves.length, 2);
  assert.equal(chart.drag, null);
  chart.setPocResizeRanges([{ id: 'poc', start, end, extend_to_latest: true }], (...patch) => saves.push(patch));
  assert.equal(chart.pocHandleAt(handles[1]), undefined);
  assert.equal(chart.pocHandleAt(handles[0]).edge, 'start');
  chart.drawingTools.select(null);
  assert.equal(chart.pocHandles().length, 0);
});

test('custom POC endpoints without candles keep their handles on the adjacent candles inside the range', () => {
  const chart = atLatest();
  chart.container = { style: {}, setPointerCapture() {} };
  chart.point = event => event;
  chart.bars = bars.filter((_, index) => index !== 550 && index !== 560);
  chart.right = chart.latestRight();
  const saves = [];
  chart.setPocResizeRanges([{ id: 'poc', start: bars[550].time, end: bars[560].time }], (...patch) => saves.push(patch));
  new DrawingTools(chart, { enabled: () => false }).select('poc');
  const [start, end] = chart.pocHandles();
  assert.equal(start?.time, bars[551].time);
  assert.equal(end?.time, bars[559].time);
  const pointer = ({ x, y }, type) => ({ x, y, pointerId: 1, isPrimary: true, button: 0, type });
  chart.pointerDown(pointer(end, 'pointerdown'));
  chart.pointerUp(pointer(end, 'pointerup'));
  assert.deepEqual(saves, []);
  chart.pointerDown(pointer(end, 'pointerdown'));
  chart.pointerUp(pointer({ ...end, x: end.x - 20 * chart.spacing }, 'pointerup'));
  assert.deepEqual(saves, [['poc', 'end', bars[551].time]]);
});

test('POCH peak marker uses the POCH style and shows the actual date in every timeframe', () => {
  const chart = atLatest();
  chart.timeframe = 'D';
  chart.volumeProfile = { poch_price: 50, poch_peak_date: '2025-07-14' };
  chart.pocOptions = { poc_high: true };
  chart.customPocs = [];
  chart.lineStyles = { poc_high: { color: '#113355', width: 3, dash: 'dashdot' } };
  chart.colors = {};
  const strokes = [];
  const labels = [];
  chart.ctx = chart.cursorCtx = {
    save() {}, restore() {}, clearRect() {}, fillRect() {},
    setLineDash(dash) { this.dash = dash; },
    beginPath() { this.path = []; },
    moveTo(...point) { this.path.push(point); }, lineTo(...point) { this.path.push(point); },
    stroke() { strokes.push({ color: this.strokeStyle, width: this.lineWidth, dash: this.dash, path: this.path }); },
    measureText() { return { width: 120 }; },
    fillText(label) { labels.push(label); },
  };
  chart.onHover = () => {};
  chart.drawVolumeProfiles();
  chart.drawPochPeak();
  assert.equal(strokes.length, 2);
  const [horizontal, vertical] = strokes;
  assert.deepEqual(vertical, {
    color: horizontal.color, width: horizontal.width, dash: horizontal.dash,
    path: [[chart.pochPeakMarker().x, 0], [chart.pochPeakMarker().x, chart.plotHeight]],
  });
  chart.hover = { x: chart.pochPeakMarker().x, y: 120 };
  chart.drawCursor();
  assert.ok(labels.includes('Massimo di chiusura · 14 lug 2025'));
  chart.timeframe = 'W';
  assert.equal(chart.pochPeakMarker().x, Math.round(chart.xAt(564)) + 0.5);
  chart.timeframe = 'H';
  const peak = candleTime(chart.volumeProfile.poch_peak_date);
  const hour = 3_600_000;
  chart.bars = [peak - hour, peak + 8 * hour, peak + 9 * hour].map(time => ({ time }));
  chart.right = chart.latestRight();
  assert.equal(chart.pochPeakMarker().x, Math.round(chart.xAt(1)) + 0.5);
  chart.bars = chart.bars.slice(1);
  chart.hasOlderBars = true;
  assert.equal(chart.pochPeakMarker(), undefined);
  chart.hasOlderBars = false;
  chart.pocOptions.poc_high = false;
  assert.equal(chart.pochPeakMarker(), undefined);
});

test('the last purchase date uses the horizontal entry style and follows level visibility', () => {
  const chart = atLatest();
  chart.timeframe = 'D';
  chart.colors = {};
  chart.customPocs = [];
  chart.drawAxes = () => { chart.digits = 2; };
  chart.lineStyles = { entry: { color: '#113355', width: 3, dash: 'dashdot' } };
  const strokes = [];
  chart.ctx = {
    save() {}, restore() {}, fillRect() {}, rect() {}, clip() {}, fillText() {},
    setLineDash(dash) { this.dash = dash; },
    beginPath() { this.path = []; },
    moveTo(...point) { this.path.push(point); }, lineTo(...point) { this.path.push(point); },
    stroke() { strokes.push({ color: this.strokeStyle, width: this.lineWidth, dash: this.dash, path: this.path }); },
    measureText() { return { width: 120 }; },
  };
  const entry = { kind: 'entry', isEntry: true, label: 'Acquisto', price: 550, purchaseDate: '2025-07-14' };
  chart.setLevels([entry]);
  chart.drawPlot();
  assert.equal(strokes.length, 2);
  const [vertical, horizontal] = strokes;
  const x = Math.round(chart.xAt(560)) + 0.5;
  assert.deepEqual(vertical, {
    color: horizontal.color, width: horizontal.width, dash: horizontal.dash,
    path: [[x, 0], [x, chart.plotHeight]],
  });
  strokes.length = 0;
  chart.setLevels([entry], false);
  chart.drawPlot();
  assert.equal(strokes.length, 0);
  chart.setLevels([{ ...entry, purchaseDate: null }]);
  chart.drawPlot();
  assert.equal(strokes.length, 1);
});

test('horizontal wheel keeps the bar under the pointer at the same x', () => {
  const chart = atLatest();
  const x = 400;
  const atPointer = chart.indexAt(x);
  chart.wheels.push({ vertical: false, x, delta: 90 });
  chart.applyWheels();
  assert.ok(chart.spacing < 7);
  assert.ok(Math.abs(chart.xAt(atPointer) - x) < 1e-8);
  assert.equal(chart.manualRange, undefined);
});

test('vertical wheel keeps the price under the pointer and leaves the time scale alone', () => {
  const chart = atLatest();
  const y = 173;
  const price = chart.range.max - (chart.range.max - chart.range.min) * y / chart.plotHeight;
  const right = chart.right;
  chart.wheels.push({ vertical: true, y, delta: -90 });
  chart.applyWheels();
  assert.equal(chart.right, right);
  assert.equal(chart.spacing, 7);
  assert.ok(chart.manualRange.max - chart.manualRange.min < 100);
  chart.range = chart.manualRange;
  assert.ok(Math.abs(chart.yAt(price) - y) < 1e-8);
});

test('prepending older bars while dragging preserves the time under the pointer', () => {
  const chart = atLatest();
  chart.drag = { id: 1, x: 180 };
  chart.point = event => event;
  chart.pointerMove({ x: 470, y: 250, pointerId: 1, isPrimary: true });
  assert.ok(chart.right < chart.latestRight());
  const time = chart.bars[chart.barAt(470)].time;
  chart.prepend([{ time: Date.UTC(2023, 11, 31) }, ...bars]);
  assert.equal(chart.bars[chart.barAt(470)].time, time);
  chart.pointerMove({ x: 477, y: 250, pointerId: 1, isPrimary: true });
  assert.equal(chart.bars[chart.barAt(477)].time, time);
});

test('restoring a historical date keeps it centered even when the latest bar fits on screen', () => {
  const chart = atLatest();
  chart.container = { style: {} };
  const time = bars.at(-20).time;
  chart.setSeries(bars, 'D', { time, fraction: 0.5 });
  chart.clampRight();
  assert.equal(chart.anchor().time, time);
});

test('stored market dates and hourly timestamps are parsed without a local zone offset', () => {
  assert.equal(candleTime('2026-11-29'), Date.UTC(2026, 10, 29));
  assert.equal(candleTime('2026-11-29 16:30:00'), Date.UTC(2026, 10, 29, 16, 30));
});


test('fitting overlays includes all levels without changing time viewport; hidden overlays do not fit', () => {
  const chart = atLatest();
  const right = chart.right;
  chart.setLevels([{ price: 2 }, { price: 300 }, { price: NaN }]);
  assert.equal(chart.levels.length, 2);
  chart.fitLevels();
  assert.ok(chart.manualRange.min < 2 && chart.manualRange.max > 300);
  assert.equal(chart.right, right);
  assert.equal(chart.spacing, 7);
  const fitted = { ...chart.manualRange };
  chart.range = chart.manualRange;
  chart.fitLevels();
  assert.deepEqual(chart.manualRange, fitted);
  chart.manualRange = null;
  chart.setLevels(chart.levels, false);
  chart.fitLevels();
  assert.equal(chart.manualRange, null);
});

test('disabling auto scale locks range and allows free 2D mouse panning', () => {
  const states = [];
  const chart = atLatest();
  chart.onAutoScaleChange = enabled => states.push(enabled);
  chart.point = event => event;
  assert.equal(chart.isAutoScale(), true);

  chart.setAutoScale(false);
  assert.equal(chart.isAutoScale(), false);
  assert.deepEqual(chart.manualRange, { min: 5, max: 105 });

  // Dragging down 50px on a 500px plot with 100 span increases min and max by +10.
  chart.drag = { id: 1, x: 400, y: 250 };
  chart.pointerMove({ x: 330, y: 300, pointerId: 1, isPrimary: true });
  assert.deepEqual(chart.manualRange, { min: 15, max: 115 });
  assert.equal(chart.drag.y, 300);

  chart.setAutoScale(true);
  assert.equal(chart.isAutoScale(), true);
  assert.equal(chart.manualRange, null);
  assert.deepEqual(states, [false, true]);
});

test('volume profile state updates POC all, high and custom toggles independently', () => {
  const chart = atLatest();
  const profile = {
    volume_profile: [[10, 100], [20, 250]],
    volume_high_profile: [[15, 80], [25, 190]],
    custom_volume_profile: [[12, 60], [22, 180]],
    poc_price: 20,
    poch_price: 25,
    custom_poc_price: 22,
    custom_poc_date: '2026-01-15',
  };
  chart.setVolumeProfile(profile, { poc_all: true, poc_high: false });
  assert.deepEqual(chart.pocOptions, { poc_all: true, poc_high: false, poc_custom: false });
  assert.equal(chart.volumeProfile.poc_price, 20);
  chart.setVolumeProfile(undefined, { poc_all: true, poc_high: true, poc_custom: true });
  assert.deepEqual(chart.pocOptions, { poc_all: true, poc_high: true, poc_custom: true });
  assert.equal(chart.volumeProfile.poch_price, 25);
  assert.equal(chart.volumeProfile.custom_poc_price, 22);
});

test('native POCC supports single-click placement, handle drag and selection/deletion', () => {
  const chart = atLatest();
  chart.timeframe = 'D';
  chart.container = { style: {}, setPointerCapture() {} };
  chart.point = event => event;
  const bars = chart.bars;
  const startBar = bars[bars.length - 10];
  const targetBar = bars[bars.length - 5];
  const startDate = new Date(startBar.time).toISOString().slice(0, 10);

  let placedTime = null;
  chart.selectPoccDate(time => { placedTime = time; });
  const placeX = chart.xAt(bars.length - 10);
  chart.pointerDown({ button: 0, isPrimary: true, pointerId: 1, x: placeX, y: 120, type: 'pointerdown' });
  chart.pointerUp({ type: 'pointerup', button: 0, isPrimary: true, pointerId: 1, x: placeX, y: 120 });
  assert.equal(placedTime, startBar.time);
  assert.equal(chart.poccPlacement, null);

  let movedTime = null;
  let deleted = false;
  chart.setPoccHandlers({
    onMove: time => { movedTime = time; },
    onDelete: () => { deleted = true; },
  });
  chart.setVolumeProfile({
    volume_profile: [],
    volume_high_profile: [],
    custom_volume_profile: [[10, 100]],
    custom_poc_price: 10,
    custom_poc_date: startDate,
  }, { poc_all: false, poc_high: false, poc_custom: true });

  const handle = chart.poccHandle();
  assert.ok(handle);
  assert.equal(handle.date, startDate);

  // Clicking the handle selects POCC without moving
  chart.pointerDown({ button: 0, isPrimary: true, pointerId: 2, x: handle.x, y: handle.y, type: 'pointerdown' });
  chart.pointerUp({ type: 'pointerup', button: 0, isPrimary: true, pointerId: 2, x: handle.x, y: handle.y });
  assert.equal(chart.poccSelected, true);
  assert.equal(movedTime, null);

  // Dragging the handle moves POCC start date
  const targetX = chart.xAt(bars.length - 5);
  chart.pointerDown({ button: 0, isPrimary: true, pointerId: 3, x: handle.x, y: handle.y, type: 'pointerdown' });
  chart.pointerMove({ isPrimary: true, pointerId: 3, x: targetX, y: handle.y, type: 'pointermove' });
  chart.pointerUp({ type: 'pointerup', button: 0, isPrimary: true, pointerId: 3, x: targetX, y: handle.y });
  assert.equal(movedTime, targetBar.time);

  // Clearing custom_poc_date deselects POCC
  chart.setVolumeProfile({ custom_volume_profile: [], custom_poc_price: null, custom_poc_date: '' }, { poc_custom: false });
  assert.equal(chart.poccSelected, false);
  assert.equal(deleted, false);
});

test('native POCC draws volume profile and horizontal line from start date toward the right', () => {
  const chart = atLatest();
  chart.timeframe = 'D';
  chart.customPocs = [];
  chart.colors = { overlay: '#fff' };
  chart.range = { min: 0, max: 100 };
  const moves = [];
  const lines = [];
  chart.ctx = {
    save() {}, restore() {}, beginPath() {}, closePath() {}, fill() {}, stroke() {},
    setLineDash() {}, fillRect() {}, fillText() {},
    measureText() { return { width: 60 }; },
    moveTo(x, y) { moves.push([x, y]); },
    lineTo(x, y) { lines.push([x, y]); },
  };
  const startBar = chart.bars[chart.bars.length - 20];
  const startDate = new Date(startBar.time).toISOString().slice(0, 10);
  chart.setVolumeProfile({
    volume_profile: [],
    volume_high_profile: [],
    custom_volume_profile: [[40, 50], [50, 100], [60, 25]],
    custom_poc_price: 50,
    custom_poc_date: startDate,
  }, { poc_all: false, poc_high: false, poc_custom: true });

  const startX = chart.poccStartX();
  assert.ok(startX > 0 && startX < chart.plotWidth);
  chart.drawVolumeProfiles();

  // Volume profile starts at startX and extends strictly to the right
  assert.equal(moves[0][0], startX);
  assert.ok(lines.some(([x]) => x > startX));
  assert.ok(lines.every(([x]) => x >= startX));
  // Horizontal POCC line starts at startX and ends at plotWidth
  assert.equal(moves.at(-1)[0], startX);
  assert.equal(lines.at(-1)[0], chart.plotWidth);
});

test('computeTrafficLight shows empty/red/green only for alert-enabled latest note statuses', () => {
  const enabled = new Set(['analisi']);
  const base = { latest_note_status: 'Analisi', latest_note_poc_level: '', poc: 100, pocc: 110, poch: 120 };

  // Status without alerts_enabled -> no circle
  assert.equal(computeTrafficLight({ ...base, latest_note_status: 'Acquistato' }, 115, enabled), null);
  assert.equal(computeTrafficLight({ ...base, latest_note_status: '' }, 115, enabled), null);

  // Alert-enabled status with "-" -> empty circle
  assert.equal(computeTrafficLight(base, 115, enabled)?.state, 'empty');

  // Alert-enabled status with POC/POCC/POCH -> red if price < level, green if >= level
  assert.equal(computeTrafficLight({ ...base, latest_note_poc_level: 'POC' }, 99.5, enabled)?.state, 'red');
  assert.equal(computeTrafficLight({ ...base, latest_note_poc_level: 'POC' }, 100, enabled)?.state, 'green');
  assert.equal(computeTrafficLight({ ...base, latest_note_poc_level: 'POCC' }, 109.9, enabled)?.state, 'red');
  assert.equal(computeTrafficLight({ ...base, latest_note_poc_level: 'POCC' }, 112, enabled)?.state, 'green');
  assert.equal(computeTrafficLight({ ...base, latest_note_poc_level: 'POCH' }, 119, enabled)?.state, 'red');
  assert.equal(computeTrafficLight({ ...base, latest_note_poc_level: 'POCH' }, 125, enabled)?.state, 'green');

  // Missing price or missing selected POC level -> empty circle
  assert.equal(computeTrafficLight({ ...base, latest_note_poc_level: 'POCC', pocc: null }, 115, enabled)?.state, 'empty');
  assert.equal(computeTrafficLight({ ...base, latest_note_poc_level: 'POCC' }, null, enabled)?.state, 'empty');
});

test('computeThresholdTrafficLight evaluates breakout, pullback and historical pullback hit', () => {
  const enabled = new Set(['attenzione']);
  const base = {
    latest_note_status: 'Attenzione',
    latest_note_breakout: null,
    latest_note_pull_back: null,
    latest_note_pull_back_hit: false,
  };

  // Status without alerts_enabled -> hidden
  assert.equal(computeThresholdTrafficLight({ ...base, latest_note_status: 'Acquistato' }, 100, enabled), null);

  // No breakout or pullback -> empty
  assert.equal(computeThresholdTrafficLight(base, 100, enabled)?.state, 'empty');

  // Breakout: green if price > breakout, red if <=
  assert.equal(computeThresholdTrafficLight({ ...base, latest_note_breakout: 100 }, 101, enabled)?.state, 'green');
  assert.equal(computeThresholdTrafficLight({ ...base, latest_note_breakout: 100 }, 100, enabled)?.state, 'red');

  // Pull back: green if price < pull_back, red if >=
  assert.equal(computeThresholdTrafficLight({ ...base, latest_note_pull_back: 90 }, 89.5, enabled)?.state, 'green');
  assert.equal(computeThresholdTrafficLight({ ...base, latest_note_pull_back: 90 }, 90, enabled)?.state, 'red');

  // Historical pull back hit keeps it green even if current price is above pull_back (Option 2)
  assert.equal(
    computeThresholdTrafficLight({ ...base, latest_note_pull_back: 90, latest_note_pull_back_hit: true }, 95, enabled)?.state,
    'green',
  );

  // Missing price without historical hit -> empty
  assert.equal(computeThresholdTrafficLight({ ...base, latest_note_breakout: 100 }, null, enabled)?.state, 'empty');
});

test('matchesTrafficLightAlertFilter aligns active and configured modes with traffic lights', () => {
  const enabled = new Set(['attenzione']);
  const base = {
    latest_note_status: 'Attenzione',
    latest_note_poc_level: '',
    poc: 100,
    pocc: 110,
    poch: 120,
    latest_note_breakout: null,
    latest_note_pull_back: null,
    latest_note_pull_back_hit: false,
  };

  // Both empty -> neither configured nor active
  assert.equal(matchesTrafficLightAlertFilter(base, 105, enabled, 'configured'), false);
  assert.equal(matchesTrafficLightAlertFilter(base, 105, enabled, 'active'), false);

  // Two greens -> configured & active
  const twoGreens = { ...base, latest_note_poc_level: 'POC', latest_note_breakout: 102 };
  assert.equal(matchesTrafficLightAlertFilter(twoGreens, 105, enabled, 'configured'), true);
  assert.equal(matchesTrafficLightAlertFilter(twoGreens, 105, enabled, 'active'), true);

  // One green (POC) + one empty (no threshold) -> configured & active
  const pocGreenOnly = { ...base, latest_note_poc_level: 'POC' };
  assert.equal(matchesTrafficLightAlertFilter(pocGreenOnly, 105, enabled, 'configured'), true);
  assert.equal(matchesTrafficLightAlertFilter(pocGreenOnly, 105, enabled, 'active'), true);

  // One empty (no POC) + one green (breakout) -> configured & active
  const thresholdGreenOnly = { ...base, latest_note_breakout: 102 };
  assert.equal(matchesTrafficLightAlertFilter(thresholdGreenOnly, 105, enabled, 'configured'), true);
  assert.equal(matchesTrafficLightAlertFilter(thresholdGreenOnly, 105, enabled, 'active'), true);

  // One green + one red -> configured, NOT active
  const greenAndRed = { ...base, latest_note_poc_level: 'POC', latest_note_breakout: 110 };
  assert.equal(matchesTrafficLightAlertFilter(greenAndRed, 105, enabled, 'configured'), true);
  assert.equal(matchesTrafficLightAlertFilter(greenAndRed, 105, enabled, 'active'), false);

  // One red + one empty -> configured, NOT active
  const redAndEmpty = { ...base, latest_note_poc_level: 'POCH' };
  assert.equal(matchesTrafficLightAlertFilter(redAndEmpty, 105, enabled, 'configured'), true);
  assert.equal(matchesTrafficLightAlertFilter(redAndEmpty, 105, enabled, 'active'), false);
});

test('POC/POCH/POCC default to solid lines and custom line styles override color, width and dash', () => {
  const defaults = resolveLineStyles({}, 'light');
  assert.equal(defaults.poc_all.dash, 'solid');
  assert.equal(defaults.poc_high.dash, 'solid');
  assert.equal(defaults.poc_custom.dash, 'solid');
  assert.deepEqual(DASH_PATTERNS[defaults.poc_all.dash], []);
  assert.equal(defaults.stop.dash, 'dashed');
  assert.equal(defaults.live.dash, 'dotted');

  const custom = resolveLineStyles({
    stop: { color: '#ff0000', width: 2.5, dash: 'solid' },
    poc_all: { color: '#112233', width: 3, dash: 'dashdot' },
  }, 'dark');
  assert.deepEqual(custom.stop, { color: '#ff0000', width: 2.5, dash: 'solid' });
  assert.deepEqual(custom.poc_all, { color: '#112233', width: 3, dash: 'dashdot' });
  assert.equal(custom.entry.color, '#81b8fa');
});

test('applyLiveQuote updates an existing provisional D bar and preserves manual range', () => {
  const series = [
    { time: candleTime('2026-11-27'), open: 100, high: 105, low: 99, close: 104 },
    {
      time: candleTime('2026-11-30'), open: 105, high: 108, low: 104, close: 107,
      provisional: true, provisionalSource: 'H',
    },
  ];
  const chart = Object.create(CandleChart.prototype);
  let redraws = 0;
  Object.assign(chart, {
    bars: series, timeframe: 'D', spacing: 7, plotWidth: 880, plotHeight: 500,
    manualRange: { min: 90, max: 120 }, wheels: [],
    schedule(flag) { if (flag) redraws += 1; },
  });
  chart.right = chart.latestRight();
  const initialRight = chart.right;

  const updated = chart.applyLiveQuote({
    current_price: 110,
    price_source: 'live',
    price_session_date: '2026-11-30',
  });
  assert.equal(updated, true);
  assert.equal(redraws, 1);
  assert.equal(chart.bars.length, 2);
  assert.equal(chart.bars[1].close, 110);
  assert.equal(chart.bars[1].high, 110);
  assert.equal(chart.bars[1].low, 104);
  assert.equal(chart.bars[1].provisionalSource, 'H+live');
  assert.equal(chart.right, initialRight);
  assert.deepEqual(chart.manualRange, { min: 90, max: 120 });
});

test('applyLiveQuote appends a new provisional bar when session opens and ignores completed bars', () => {
  const series = [
    { time: candleTime('2026-11-27'), open: 100, high: 105, low: 99, close: 104 },
  ];
  const chart = Object.create(CandleChart.prototype);
  Object.assign(chart, {
    bars: series, timeframe: 'D', spacing: 7, plotWidth: 880, plotHeight: 500,
    wheels: [], schedule() {},
  });
  chart.right = chart.latestRight();

  // Closed daily_close quote for same day does nothing
  assert.equal(chart.applyLiveQuote({
    current_price: 104, price_source: 'daily_close', price_session_date: '2026-11-27',
  }), false);
  assert.equal(chart.bars.length, 1);

  // Pre-market quote creates a provisional bar labeled Pre-market (falling back to price_as_of date if needed)
  assert.equal(chart.applyLiveQuote({
    current_price: 112, price_source: 'live', price_phase: 'pre_market',
    price_session_date: '2026-11-27', price_as_of: '2026-11-30T13:30:00Z',
    exchangeTimezoneName: 'America/New_York',
  }), true);
  assert.equal(chart.bars.length, 2);
  assert.equal(chart.bars[1].provisional, true);
  assert.equal(chart.bars[1].provisionalSource, 'Pre-market');
  assert.equal(chart.bars[1].open, 112);
  assert.equal(chart.bars[1].close, 112);

  // Regular live session updates the same provisional bar and switches source to live
  assert.equal(chart.applyLiveQuote({
    current_price: 106.5, live_open: 105, price_source: 'live', price_session_date: '2026-11-30',
  }), true);
  assert.equal(chart.bars.length, 2);
  assert.equal(chart.bars[1].provisional, true);
  assert.equal(chart.bars[1].provisionalSource, 'live');
  assert.equal(chart.bars[1].high, 112);
  assert.equal(chart.bars[1].low, 106.5);
  assert.equal(chart.bars[1].close, 106.5);
  assert.equal(chart.right, chart.latestRight());

  // Scroll-to-latest button appears when panned away and returns right edge to latestRight
  const scrollButton = { hidden: true };
  chart.scrollLatestButton = scrollButton;
  chart.syncScrollLatest();
  assert.equal(scrollButton.hidden, true);
  chart.right = chart.latestRight() - 5;
  chart.syncScrollLatest();
  assert.equal(scrollButton.hidden, false);
  chart.scrollToLatest();
  chart.syncScrollLatest();
  assert.equal(chart.right, chart.latestRight());
  assert.equal(scrollButton.hidden, true);
});

test('centerLivePrice shifts Y axis to midpoint without zooming and toggles directional arrow', () => {
  const chart = Object.create(CandleChart.prototype);
  let autoScaleState = true;
  const centerButton = { hidden: true, dataset: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  Object.assign(chart, {
    bars: [{ time: candleTime('2026-12-01'), open: 100, high: 110, low: 90, close: 105 }],
    levels: [{ kind: 'live', price: 120 }],
    range: { min: 80, max: 120 },
    manualRange: null,
    plotHeight: 400,
    wheels: [],
    centerLiveButton: centerButton,
    onAutoScaleChange(enabled) { autoScaleState = enabled; },
    schedule() {},
  });

  // Live price (120) is at top (y = 0 < 200): arrow points up
  chart.syncCenterLive();
  assert.equal(centerButton.hidden, false);
  assert.equal(centerButton.dataset.direction, 'up');

  // Centering preserves span (40) without zooming and moves price to midpoint
  chart.centerLivePrice();
  assert.equal(autoScaleState, false);
  assert.deepEqual(chart.manualRange, { min: 100, max: 140 });
  assert.equal(chart.manualRange.max - chart.manualRange.min, 40);
  chart.range = chart.manualRange;
  chart.syncCenterLive();
  assert.equal(centerButton.hidden, true);

  // When live price is below midpoint (y > 200): arrow points down
  chart.levels = [{ kind: 'live', price: 102 }];
  chart.syncCenterLive();
  assert.equal(centerButton.hidden, false);
  assert.equal(centerButton.dataset.direction, 'down');

  // Falls back to last candle close when live level is absent
  chart.levels = [];
  assert.equal(chart.livePrice(), 105);
});

test('applyLiveQuote updates an existing provisional H bar only within its 60-minute window', () => {
  const chart = Object.create(CandleChart.prototype);
  const series = [{
    time: candleTime('2026-12-08 14:30:00'),
    open: 177.73, high: 184.41, low: 177.73, close: 183.49,
    provisional: true, provisionalSource: 'IBKR 5 min', valid: true,
  }];
  Object.assign(chart, {
    bars: series, timeframe: 'H', spacing: 7, plotWidth: 880, plotHeight: 500,
    wheels: [], schedule() {},
  });

  // Live price inside [14:30, 15:30) UTC aligns close and updates source label
  assert.equal(chart.applyLiveQuote({
    current_price: 182.78, price_source: 'live', price_as_of: '2026-12-08T15:29:27Z',
  }), true);
  assert.equal(chart.bars[0].close, 182.78);
  assert.equal(chart.bars[0].high, 184.41);
  assert.equal(chart.bars[0].low, 177.73);
  assert.equal(chart.bars[0].provisionalSource, 'IBKR 5 min+live');

  // Live price in the next hour (>= 15:30 UTC) must not overwrite the previous hour bar
  assert.equal(chart.applyLiveQuote({
    current_price: 181.0, price_source: 'live', price_as_of: '2026-12-08T15:31:00Z',
  }), false);
  assert.equal(chart.bars[0].close, 182.78);
});

test('applyLiveQuote updates an existing provisional 4H bar only within its 4-hour window', () => {
  const chart = Object.create(CandleChart.prototype);
  const series = [{
    time: candleTime('2026-12-08 16:00:00'),
    open: 183.76, high: 185.12, low: 180.99, close: 182.76,
    provisional: true, provisionalSource: 'IBKR 4H', valid: true,
  }];
  Object.assign(chart, {
    bars: series, timeframe: '4H', spacing: 7, plotWidth: 880, plotHeight: 500,
    wheels: [], schedule() {},
  });

  // Live price inside [16:00, 20:00) UTC aligns close and updates source label
  assert.equal(chart.applyLiveQuote({
    current_price: 183.1, price_source: 'live', price_as_of: '2026-12-08T19:45:00Z',
  }), true);
  assert.equal(chart.bars[0].close, 183.1);
  assert.equal(chart.bars[0].provisionalSource, 'IBKR 4H+live');

  // Live price in the next 4H block (>= 20:00 UTC) must not overwrite the previous 4H bar
  assert.equal(chart.applyLiveQuote({
    current_price: 181.5, price_source: 'live', price_as_of: '2026-12-08T20:01:00Z',
  }), false);
  assert.equal(chart.bars[0].close, 183.1);
});

test('computeLevelLabels packs left labels with zero vertical gap, anchors Ask/Bid and Breakout/Pullback, and resolves 2D overlaps', () => {
  const chart = Object.create(CandleChart.prototype);
  Object.assign(chart, {
    plotWidth: 800, plotHeight: 400, digits: 2,
  });

  const fullSpan = { start: 0, end: 800, originX: null };
  const visible = [
    { level: { kind: 'target', label: 'TP3', price: 112.37 }, span: fullSpan, y: 100 },
    { level: { kind: 'target', label: 'TP2', price: 104.38 }, span: fullSpan, y: 104 },
    { level: { kind: 'ask', label: 'Ask', price: 77.39, detail: '× 100' }, span: fullSpan, y: 108 },
    { level: { kind: 'live', label: 'Live', price: 77.28 }, span: fullSpan, y: 109 },
    { level: { kind: 'bid', label: 'Bid', price: 77.26, detail: '× 400' }, span: fullSpan, y: 110 },
    { level: { kind: 'entry', label: 'Acquisto', price: 74.09 }, span: fullSpan, y: 112 },
    { level: { kind: 'alert_breakout', label: 'Breakout', price: 110.0 }, span: { start: 0, end: 800, originX: null }, y: 109 },
    { level: { kind: 'alert_pull_back', label: 'Pullback', price: 70.0 }, span: { start: 300, end: 800, originX: 300 }, y: 200 },
  ];

  const placed = chart.computeLevelLabels(visible, text => text.length * 7);
  const byLabel = new Map(placed.map(item => [item.level.label, item]));

  // Left labels stack with zero vertical gap and are never pushed apart by right-side Bid/Ask
  const tp3 = byLabel.get('TP3');
  const tp2 = byLabel.get('TP2');
  const live = byLabel.get('Live');
  const entry = byLabel.get('Acquisto');
  assert.equal(tp2.top, tp3.bottom);
  assert.equal(live.top, tp2.bottom);
  assert.equal(entry.top, live.bottom);

  // Ask sits 2px above its line and Bid sits 2px below its line, regardless of left-side labels
  const ask = byLabel.get('Ask');
  const bid = byLabel.get('Bid');
  assert.equal(ask.bottom, 108 - 2);
  assert.equal(bid.top, 110 + 2);
  assert.ok(ask.labelX > 600);
  assert.ok(bid.labelX > 600);

  // Breakout sits centered on its line; when originX is null (scrolled off left), shifts right past left labels
  const breakout = byLabel.get('Breakout');
  assert.equal(breakout.labelY, 109);
  assert.ok(breakout.left >= tp3.right + 4);

  // Pullback sits centered on its line and ends 8px to the left of the diamond marker
  const pullback = byLabel.get('Pullback');
  assert.equal(pullback.labelY, 200);
  assert.equal(pullback.right, 300 - 8);
});

test('weeklyBusinessDate maps any weekday to its ISO week Friday and updates weekly provisional bar', () => {
  assert.equal(weeklyBusinessDate('2026-11-30'), '2026-12-04');
  assert.equal(weeklyBusinessDate('2026-12-02'), '2026-12-04');
  const series = [
    { time: candleTime('2026-11-27'), open: 95, high: 105, low: 94, close: 104 },
    {
      time: candleTime('2026-12-04'), open: 105, high: 112, low: 103, close: 110,
      provisional: true, provisionalSource: 'D',
    },
  ];
  const chart = Object.create(CandleChart.prototype);
  Object.assign(chart, {
    bars: series, timeframe: 'W', spacing: 7, plotWidth: 880, plotHeight: 500,
    wheels: [], schedule() {},
  });
  chart.right = chart.latestRight();

  assert.equal(chart.applyLiveQuote({
    current_price: 101.5, price_source: 'live', price_session_date: '2026-12-02',
  }), true);
  assert.equal(chart.bars[1].low, 101.5);
  assert.equal(chart.bars[1].close, 101.5);
  assert.equal(chart.bars[1].provisionalSource, 'D+live');
});


test('note alerts start on the next candle, follow the last candle and keep independent styles', () => {
  const chart = atLatest();
  const day = 86_400_000;
  const start = candleTime('2026-11-27');
  chart.bars = [0, 3, 4].map(offset => ({ time: start + offset * day }));
  chart.right = chart.latestRight();
  const levels = noteAlertLevels({ date: '2026-11-28', alert_breakout: 55, alert_pull_back: 45 });
  assert.equal(levels.length, 2);
  for (const level of levels) {
    const startX = chart.xAt(1) - chart.spacing / 2;
    assert.deepEqual(chart.levelSpan(level), {
      start: startX,
      end: chart.xAt(2) + chart.spacing / 2,
      originX: startX,
    });
  }
  const futureStartX = chart.xAt(2) + chart.spacing / 2;
  assert.deepEqual(chart.levelSpan({ ...levels[0], startDate: '2026-12-10' }), {
    start: futureStartX,
    end: chart.plotWidth,
    originX: futureStartX,
  });
  chart.bars.push({ time: start + 5 * day });
  chart.right = chart.latestRight();
  assert.equal(chart.levelSpan(levels[0]).end, chart.xAt(3) + chart.spacing / 2);
  assert.deepEqual(noteAlertLevels(null), []);
  const styles = resolveLineStyles({ alert_pull_back: { dash: 'dashed' } });
  assert.equal(styles.alert_pull_back.dash, 'dashed');
  assert.equal(styles.alert_breakout.dash, 'dotted');
});

test('measure tool formats percentage with 1 decimal, optional price delta, two grips and settings', () => {
  const up = {
    type: 'measure', id: 'm1', visible: true, color: '#2563eb', width: 1.5, dash: 'solid',
    show_price_delta: false,
    points: [{ time: bars[520].time, price: 20 }, { time: bars[550].time, price: 25 }],
  };
  assert.equal(formatMeasureLabel(up, 2), '+25,0%');
  assert.equal(formatMeasureLabel({ ...up, show_price_delta: true }, 2), '+25,0% (+5,00)');
  const down = { ...up, show_price_delta: true, points: [{ time: bars[520].time, price: 50 }, { time: bars[550].time, price: 45.75 }] };
  assert.equal(formatMeasureLabel(down, 2), '-8,5% (-4,25)');

  const chart = atLatest();
  const texts = [];
  chart.digits = 2;
  chart.colors = { surface: '#111', label: '#fff', overlay: '#222' };
  chart.ctx = {
    save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, rect() {}, clip() {},
    setLineDash() {}, fillRect() {}, strokeRect() {},
    measureText: text => ({ width: text.length * 7 }),
    fillText(text) { texts.push(text); },
  };
  let inserted = null;
  const tools = new DrawingTools(chart, { onSelect() {}, onChange: async () => {}, enabled: () => true });
  tools.insert('measure', { color: '#2563eb', width: 1.5, dash: 'solid', show_price_delta: false }, points => { inserted = points; });
  tools.click({ x: chart.xAt(520), y: chart.yAt(20) });
  assert.equal(inserted, null);
  tools.drawOverlay(chart.ctx, { x: chart.xAt(550), y: chart.yAt(25) });
  assert.equal(texts.at(-1), '+25,0%');
  tools.click({ x: chart.xAt(550), y: chart.yAt(25) });
  assert.equal(inserted?.length, 2);

  tools.setItems([up]);
  tools.select('m1');
  assert.equal(tools.grips(up).length, 2);
  assert.equal(tools.settings()?.label, 'Configura misura');
  const [a, b] = tools.handles(up);
  assert.equal(tools.hit(up, { x: b.x, y: (a.y + b.y) / 2 }), true);
  assert.equal(tools.hit(up, { x: (a.x + b.x) / 2, y: a.y }), true);
});

test('computeRegressionTrend calculates OLS line, sigma and Pearson R and renders channel', () => {
  const sample = [
    { time: 1000, close: 10 },
    { time: 2000, close: 12 },
    { time: 3000, close: 14 },
    { time: 4000, close: 16 },
  ];
  const perfect = computeRegressionTrend(sample, 1000, 4000);
  assert.equal(perfect.count, 4);
  assert.ok(Math.abs(perfect.slope - 2) < 1e-9);
  assert.ok(Math.abs(perfect.intercept - 10) < 1e-9);
  assert.ok(Math.abs(perfect.sigma) < 1e-9);
  assert.ok(Math.abs(perfect.pearsonR - 1) < 1e-9);

  const noisy = [
    { time: 1000, close: 20 },
    { time: 2000, close: 17 },
    { time: 3000, close: 18 },
    { time: 4000, close: 13 },
  ];
  const down = computeRegressionTrend(noisy, 4000, 1000);
  assert.equal(down.count, 4);
  assert.ok(down.slope < 0);
  assert.ok(down.sigma > 0);
  assert.ok(down.pearsonR < -0.8);

  const chart = atLatest();
  chart.range = { min: 500, max: 620 };
  const texts = [];
  chart.colors = { surface: '#111', label: '#fff', overlay: '#222' };
  chart.ctx = {
    save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {},
    stroke() {}, fill() {}, rect() {}, clip() {}, setLineDash() {}, fillRect() {}, strokeRect() {},
    measureText: text => ({ width: text.length * 7 }),
    fillText(text) { texts.push(text); },
  };
  const regItem = {
    type: 'regression', id: 'r1', visible: true, color: '#2563eb', width: 1.5, dash: 'dashed',
    show_base: true, show_up: true, show_down: true,
    base_color: '#ef4444', up_color: '#2563eb', down_color: '#2563eb',
    up_dev: 2, down_dev: 2, fill: true, fill_opacity: 15, extend_right: false, show_pearson_r: true,
    points: [{ time: bars[520].time, price: 526 }, { time: bars[560].time, price: 566 }],
  };
  const tools = new DrawingTools(chart, { onSelect() {}, onChange: async () => {}, enabled: () => true });
  tools.setItems([regItem]);
  tools.select('r1');
  tools.draw(chart.ctx);
  assert.equal(texts.at(-1), 'r = 1.0000');
  assert.equal(tools.grips(regItem).length, 2);
  assert.equal(tools.settings()?.label, 'Configura regression trend');
  const [g0, g1] = tools.handles(regItem);
  assert.equal(tools.hit(regItem, { x: (g0.x + g1.x) / 2, y: (g0.y + g1.y) / 2 }), true);
});

test('arc tool uses 3 clicks with horizontal endpoints, keeps them horizontal on drag and hits curve', () => {
  const chart = atLatest();
  chart.colors = { surface: '#111', label: '#fff', overlay: '#222' };
  chart.container = { style: {}, setPointerCapture() {} };
  chart.ctx = {
    save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {},
    ellipse() {}, stroke() {}, fill() {}, rect() {}, clip() {}, setLineDash() {}, fillRect() {}, strokeRect() {},
  };
  let inserted = null;
  const steps = [];
  const tools = new DrawingTools(chart, { onSelect() {}, onChange: async () => {}, enabled: () => true });
  tools.insert(
    'arc',
    { color: '#2563eb', width: 1.5, dash: 'solid', fill: true, fill_opacity: 20 },
    points => { inserted = points; },
    step => { steps.push(step); },
  );
  // Click 1 at price 40
  tools.click({ x: chart.xAt(520), y: chart.yAt(40) });
  assert.equal(inserted, null);
  assert.deepEqual(steps, [1]);
  // Click 2 at a different Y (price 55) — must lock to price 40
  tools.click({ x: chart.xAt(560), y: chart.yAt(55) });
  assert.equal(inserted, null);
  assert.deepEqual(steps, [1, 2]);
  // Click 3 sets apex at price 70
  tools.click({ x: chart.xAt(540), y: chart.yAt(70) });
  assert.equal(inserted?.length, 3);
  assert.equal(Math.round(inserted[0].price), 40);
  assert.equal(inserted[1].price, inserted[0].price);
  assert.equal(Math.round(inserted[2].price), 70);
  assert.equal(inserted[2].time, Math.round((inserted[0].time + inserted[1].time) / 2));

  const arcItem = {
    type: 'arc', id: 'a1', visible: true, color: '#2563eb', width: 1.5, dash: 'solid',
    fill: false, fill_opacity: 20, points: inserted,
  };
  tools.setItems([arcItem]);
  tools.select('a1');
  const grips = tools.grips(arcItem);
  assert.equal(grips.length, 3);
  assert.equal(tools.settings()?.label, 'Configura arco');
  // Hit detection right on the apex of the curve
  assert.equal(tools.hit(arcItem, grips[2].anchor), true);

  // Drag left endpoint vertically: both endpoints must move together to preserve horizontality
  assert.equal(tools.pointerDown({ pointerId: 1 }, grips[0].anchor), true);
  tools.pointerMove({ pointerId: 1 }, { x: grips[0].anchor.x, y: grips[0].anchor.y - 25 });
  assert.equal(tools.drag.draft.points[0].price, tools.drag.draft.points[1].price);
  assert.notEqual(tools.drag.draft.points[0].price, arcItem.points[0].price);
});


test('time wheel at the zoom bounds does not schedule a plot redraw', () => {
  const chart = atLatest();
  chart.point = event => event;
  chart.schedule = () => assert.fail('A saturated wheel event scheduled a frame');
  for (const [spacing, deltaY] of [[1.6, 90], [48, -90]]) {
    chart.spacing = spacing;
    let consumed = false;
    chart.wheel({ x: 400, y: 120, deltaY, preventDefault() { consumed = true; } });
    assert.equal(consumed, true);
    assert.deepEqual(chart.wheels, []);
  }
});

test('panning at the history bound skips the plot unless manual price scale moves', () => {
  const chart = atLatest();
  chart.point = event => event;
  chart.right = -10;
  chart.clampRight();
  const bound = chart.right;
  chart.drag = { id: 1, x: 200, y: 100, moved: true };
  const draws = [];
  chart.schedule = (dirty) => draws.push(dirty);
  chart.pointerMove({ x: 250, y: 170, pointerId: 1, isPrimary: true });
  assert.equal(chart.right, bound);
  assert.deepEqual(draws, []);
  chart.manualRange = { ...chart.range };
  chart.pointerMove({ x: 260, y: 195, pointerId: 1, isPrimary: true });
  assert.equal(chart.right, bound);
  assert.deepEqual(draws, [true]);
  assert.equal(chart.manualRange.min, 10);
});

test('profile rendering keeps adjacent price bins and normalizes against the full peak', () => {
  const chart = atLatest();
  chart.customPocs = [];
  chart.pocOptions = { poc_all: true };
  chart.range = { min: 50, max: 80 };
  const rows = [[0, 1000], [20, 200], [40, 100], [55, 500], [65, 750], [75, 500], [90, 100], [120, 50]];
  chart.volumeProfile = { volume_profile: rows };
  let path;
  let outline;
  chart.ctx = {
    beginPath() { path = []; },
    moveTo(x, y) { path.push([x, y]); },
    lineTo(x, y) { path.push([x, y]); },
    closePath() {},
    fill() {},
    stroke() { outline = path; },
  };
  const width = chart.plotWidth * .18;
  const geometry = (visible) => visible.map(([price, volume]) => [(volume / 1000) * width, chart.yAt(price)]);
  chart.drawVolumeProfiles();
  assert.deepEqual(outline, geometry(rows.slice(2, 7)));

  chart.range = { min: 57, max: 60 };
  chart.drawVolumeProfiles();
  assert.deepEqual(outline, geometry(rows.slice(3, 5)));

  chart.range = { min: 140, max: 150 };
  outline = undefined;
  chart.drawVolumeProfiles();
  assert.equal(outline, undefined);

  chart.range = { min: 50, max: 80 };
  const unordered = rows.slice().reverse();
  chart.volumeProfile = { volume_profile: unordered };
  chart.drawVolumeProfiles();
  assert.deepEqual(outline, geometry(unordered));
});

test('drawing points extend into the future for lines and arcs while regression stays on real bars', () => {
  const chart = atLatest();
  chart.timeframe = 'D';
  chart.right = bars.length - 1 + 20;
  const futureX = chart.xAt(bars.length - 1 + 8);
  const futurePt = chart.drawingPoint({ x: futureX, y: 200 });
  assert.equal(futurePt.time, bars.at(-1).time + 8 * 86_400_000);
  assert.equal(chart.drawingX(futurePt.time), futureX);

  const clampedPt = chart.drawingPoint({ x: futureX, y: 200 }, { allowFuture: false });
  assert.equal(clampedPt.time, bars.at(-1).time);

  // Monthly timeframe projects exact calendar month-ends without skipping February.
  const monthly = atLatest();
  monthly.timeframe = 'M';
  monthly.bars = [
    { time: Date.UTC(2026, 11, 31), open: 10, high: 12, low: 9, close: 11 },
  ];
  monthly.right = 5;
  const febX = monthly.xAt(2);
  const febPt = monthly.drawingPoint({ x: febX, y: 200 });
  assert.equal(febPt.time, Date.UTC(2027, 1, 28));
  assert.equal(monthly.drawingX(febPt.time), febX);

  // Arc placement and regression placement respect allowFuture.
  const tools = new DrawingTools(chart, { enabled: () => true });
  let inserted;
  tools.insert('arc', {}, pts => { inserted = pts; });
  tools.click({ x: chart.xAt(595), y: 250 });
  tools.click({ x: futureX, y: 250 });
  tools.click({ x: chart.xAt(600), y: 150 });
  assert.equal(inserted[0].time, bars[595].time);
  assert.equal(inserted[1].time, bars.at(-1).time + 8 * 86_400_000);

  let regInserted;
  tools.insert('regression', {}, pts => { regInserted = pts; });
  tools.click({ x: chart.xAt(590), y: 250 });
  tools.click({ x: futureX, y: 250 });
  assert.equal(regInserted[1].time, bars.at(-1).time);
});

test('selected rectangle resizes from edges and moves from interior without changing dimensions', () => {
  const chart = atLatest();
  chart.timeframe = 'D';
  chart.container = { style: {}, setPointerCapture() {} };
  const tools = new DrawingTools(chart, { enabled: () => true });
  const rectangle = {
    id: 'rect-move', type: 'rectangle', visible: true, fill: true,
    points: [{ time: bars[550].time, price: 80 }, { time: bars[560].time, price: 40 }],
  };
  tools.setItems([rectangle]);

  const midX = (chart.xAt(550) + chart.xAt(560)) / 2;
  const midY = (chart.yAt(80) + chart.yAt(40)) / 2;

  // Unselected rectangle does not intercept drag so chart panning keeps working.
  assert.equal(tools.handleAt({ x: midX, y: midY }), null);

  tools.select(rectangle.id);

  // Dragging top edge resizes only the top price.
  const topEdge = { x: midX, y: chart.yAt(80) };
  assert.equal(tools.handleAt(topEdge)?.cursor, 'ns-resize');
  assert.ok(tools.pointerDown({ pointerId: 1 }, topEdge));
  tools.pointerMove({ pointerId: 1 }, { x: midX + 20, y: chart.yAt(90) });
  assert.deepEqual(tools.drag.draft.points, [
    { time: bars[550].time, price: 90 },
    { time: bars[560].time, price: 40 },
  ]);
  tools.drag = null;

  // Dragging right edge resizes only the right time.
  const rightEdge = { x: chart.xAt(560), y: midY };
  assert.equal(tools.handleAt(rightEdge)?.cursor, 'ew-resize');
  assert.ok(tools.pointerDown({ pointerId: 2 }, rightEdge));
  tools.pointerMove({ pointerId: 2 }, { x: chart.xAt(565), y: midY + 25 });
  assert.deepEqual(tools.drag.draft.points, [
    { time: bars[550].time, price: 80 },
    { time: bars[565].time, price: 40 },
  ]);
  tools.drag = null;

  // Dragging interior moves both endpoints keeping width (10 bars) and height (40) constant.
  assert.equal(tools.handleAt({ x: midX, y: midY })?.cursor, 'grab');
  assert.ok(tools.pointerDown({ pointerId: 3 }, { x: midX, y: midY }));
  const dx = chart.xAt(555) - chart.xAt(550);
  const dy = chart.yAt(70) - chart.yAt(80);
  tools.pointerMove({ pointerId: 3 }, { x: midX + dx, y: midY + dy });
  assert.deepEqual(tools.drag.draft.points, [
    { time: bars[555].time, price: 70 },
    { time: bars[565].time, price: 30 },
  ]);
});
