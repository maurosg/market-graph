import assert from 'node:assert/strict';
import test from 'node:test';
import { CandleChart, candleTime } from '../frontend/chart.js';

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
