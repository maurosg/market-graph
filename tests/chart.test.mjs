import assert from 'node:assert/strict';
import test from 'node:test';
import { CandleChart, candleTime } from '../frontend/chart.js';
import { DASH_PATTERNS, resolveLineStyles } from '../frontend/lineConfig.js';

const bars = Array.from({ length: 600 }, (_, index) => ({
  time: Date.UTC(2024, 0, index + 1), open: index + 5,
  high: index + 7, low: index + 4, close: index + 6,
}));

function atLatest() {
  // Exercise the production viewport calculations without a DOM or a canvas.
  const chart = Object.create(CandleChart.prototype);
  Object.assign(chart, {
    bars, spacing: 7, plotWidth: 880, plotHeight: 500,
    range: { min: 5, max: 105 }, wheels: [], schedule() {},
  });
  chart.right = chart.latestRight();
  return chart;
}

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

test('volume profile state updates POC all and high toggles independently', () => {
  const chart = atLatest();
  const profile = {
    volume_profile: [[10, 100], [20, 250]],
    volume_high_profile: [[15, 80], [25, 190]],
    poc_price: 20,
    poch_price: 25,
  };
  chart.setVolumeProfile(profile, { poc_all: true, poc_high: false });
  assert.deepEqual(chart.pocOptions, { poc_all: true, poc_high: false });
  assert.equal(chart.volumeProfile.poc_price, 20);
  chart.setVolumeProfile(undefined, { poc_all: true, poc_high: true });
  assert.deepEqual(chart.pocOptions, { poc_all: true, poc_high: true });
  assert.equal(chart.volumeProfile.poch_price, 25);
});

test('POC/POCH default to solid lines and custom line styles override color, width and dash', () => {
  const defaults = resolveLineStyles({}, 'light');
  assert.equal(defaults.poc_all.dash, 'solid');
  assert.equal(defaults.poc_high.dash, 'solid');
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
