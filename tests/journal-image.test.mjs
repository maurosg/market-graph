import assert from 'node:assert/strict';
import test from 'node:test';

import { computeZoomedImageSize, resizeWindowRect } from '../frontend/journal-image.js';

const START = { x: 200, y: 150, width: 600, height: 400 };

test('resizeWindowRect resizes east and south without moving origin', () => {
  const next = resizeWindowRect(START, 'se', 100, 50, 1400, 900);
  assert.deepEqual(next, { x: 200, y: 150, width: 700, height: 450 });
});

test('resizeWindowRect resizes west and north while keeping opposite edges fixed', () => {
  const next = resizeWindowRect(START, 'nw', -50, -40, 1400, 900);
  assert.deepEqual(next, { x: 150, y: 110, width: 650, height: 440 });
  assert.equal(next.x + next.width, START.x + START.width);
  assert.equal(next.y + next.height, START.y + START.height);
});

test('resizeWindowRect enforces min dimensions when dragging inward from west/north', () => {
  const next = resizeWindowRect(START, 'nw', 500, 500, 1400, 900, 280, 260);
  assert.equal(next.width, 280);
  assert.equal(next.height, 260);
  assert.equal(next.x + next.width, START.x + START.width);
  assert.equal(next.y + next.height, START.y + START.height);
});

test('resizeWindowRect clamps to viewport margins on all sides', () => {
  const left = resizeWindowRect(START, 'w', -500, 0, 1400, 900);
  assert.equal(left.x, 8);
  assert.equal(left.x + left.width, START.x + START.width);

  const right = resizeWindowRect(START, 'e', 2000, 0, 1400, 900);
  assert.equal(right.x + right.width, 1392);
});

test('computeZoomedImageSize preserves exact aspect ratio across zoom levels', () => {
  // 16:9 image inside 816x616 viewport -> available 800x600 -> fitted 800x450
  const at100 = computeZoomedImageSize(1600, 900, 816, 616, 1);
  assert.deepEqual(at100, { width: 800, height: 450 });

  const at150 = computeZoomedImageSize(1600, 900, 816, 616, 1.5);
  assert.deepEqual(at150, { width: 1200, height: 675 });
  assert.equal(at150.width / at150.height, 16 / 9);

  const at50 = computeZoomedImageSize(1600, 900, 816, 616, 0.5);
  assert.deepEqual(at50, { width: 400, height: 225 });
  assert.equal(at50.width / at50.height, 16 / 9);
});
