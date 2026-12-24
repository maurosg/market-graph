import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.MARKET_PLAYWRIGHT_MODULE || 'playwright-core');
const root = resolve(process.argv[2] || fileURLToPath(new URL('../frontend', import.meta.url)));
const runs = Number(process.env.MARKET_GRAPH_BENCH_RUNS || 3);
assert(Number.isInteger(runs) && runs >= 1 && runs <= 10);
const cpuRate = Number(process.env.MARKET_GRAPH_CPU_RATE || 1);
assert(Number.isFinite(cpuRate) && cpuRate >= 1);
const browser = await chromium.launch({ executablePath: process.env.MARKET_CHROMIUM_EXECUTABLE || undefined });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await context.newPage();
if (cpuRate > 1) {
  const session = await context.newCDPSession(page);
  await session.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
}
const origin = 'http://graph-bench.test';
await context.route('**/*', async route => {
  const url = new URL(route.request().url());
  if (url.origin !== origin) return route.abort();
  if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: `
    <style>body{margin:0} #chart{position:relative;width:1360px;height:780px}
    canvas,#settings{position:absolute;inset:0;pointer-events:none}</style>
    <div id="chart"><canvas id="plot"></canvas><canvas id="overlay"></canvas><div id="settings"></div></div>
  ` });
  if (!/^\/[A-Za-z][\w-]*\.js$/.test(url.pathname)) return route.fulfill({ status: 404, body: '' });
  return route.fulfill({ contentType: 'text/javascript', body: await readFile(resolve(root, url.pathname.slice(1))) });
});
try {
  await page.goto(origin);
  const result = await page.evaluate(async ({ runs, origin }) => {
    const { CandleChart } = await import(origin + '/chart.js');
    const chartNode = document.getElementById('chart');
    const plot = document.getElementById('plot');
    const chart = new CandleChart(chartNode, plot, document.getElementById('overlay'), {
      onHover() {}, onNearStart() {}, pocSettingsLayer: document.getElementById('settings'),
    });
    // Synthetic events lack an active browser pointer; use the production handlers
    // and disable capture for this benchmark's artificial input only.
    chartNode.setPointerCapture = () => {};
    const bars = Array.from({ length: 50_000 }, (_, i) => {
      const open = 112 + Math.sin(i / 90) * 5 + Math.cos(i / 18) * 2;
      const close = open + Math.sin(i / 6);
      return { time: Date.UTC(2018, 0, 1) + i * 3_600_000, open, close,
        high: Math.max(open, close) + .6, low: Math.min(open, close) - .6 };
    });
    const volumes = Array.from({ length: 5000 }, (_, i) => [5 + i * .06, 500 + i % 23 * 90]);
    chart.setSeries(bars, 'H');
    chart.setVolumeProfile({
      volume_profile: volumes, volume_high_profile: volumes.filter((_, i) => i % 2 === 0),
      poc_price: 112, poch_price: 114,
    }, { poc_all: true, poc_high: true });
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const settle = async () => { await frame(); await frame(); };
    let active;
    const render = chart.render.bind(chart);
    chart.render = () => {
      const start = performance.now();
      render();
      if (active) active.render.push(performance.now() - start);
    };
    const drawPlot = chart.drawPlot.bind(chart);
    chart.drawPlot = () => {
      if (active) active.plots += 1;
      drawPlot();
    };
    const drawProfiles = chart.drawVolumeProfiles.bind(chart);
    const lineTo = chart.ctx.lineTo.bind(chart.ctx);
    chart.drawVolumeProfiles = () => {
      chart.ctx.lineTo = (x, y) => {
        if (active) active.vertices += 1;
        lineTo(x, y);
      };
      try { drawProfiles(); } finally { chart.ctx.lineTo = lineTo; }
    };
    function wheel(delta, x = 420, y = 360) {
      chartNode.dispatchEvent(new WheelEvent('wheel', { clientX: x, clientY: y, deltaY: delta, cancelable: true }));
    }
    function pointer(type, x, y = 360) {
      chartNode.dispatchEvent(new PointerEvent(type, { pointerId: 1, isPrimary: true, clientX: x, clientY: y, button: 0 }));
    }
    const percentile = (values, q) => values.length ? [...values].sort((a, b) => a - b)[Math.ceil(values.length * q) - 1] : 0;
    async function measure(kind, frames = 48) {
      chart.spacing = kind === 'zoom-limit' ? 1.6 : 2.4;
      chart.right = 40_000 + 600 / chart.spacing;
      if (kind === 'drag-limit') {
        chart.right = -10;
        chart.clampRight();
      }
      chart.schedule(true);
      await settle();
      const before = { right: chart.right, spacing: chart.spacing };
      const drag = kind.startsWith('drag');
      if (drag) pointer('pointerdown', 320);
      await settle();
      const samples = { plots: 0, vertices: 0, render: [], intervals: [] };
      const started = await frame();
      let previous = started;
      active = samples;
      for (let i = 0; i < frames; i++) {
        for (let j = 0; j < 3; j++) {
          const index = i * 3 + j;
          if (kind === 'zoom') wheel(i % 12 < 6 ? -9 : 9);
          if (kind === 'zoom-limit') wheel(20);
          if (kind === 'drag') pointer('pointermove', 320 + index * 2);
          if (kind === 'drag-limit') pointer('pointermove', 320 + index * 2);
        }
        const now = await frame();
        samples.intervals.push(now - previous);
        previous = now;
      }
      active = null;
      if (drag) pointer('pointerup', 320 + (frames * 3 - 1) * 2);
      await settle();
      if (kind.endsWith('-limit') && (chart.right !== before.right || chart.spacing !== before.spacing)) {
        throw new Error(kind + ' changed a clamped viewport');
      }
      if (kind === 'drag' && !(chart.right < before.right)) throw new Error('Pan did not move the time viewport');
      const round = value => Math.round(value * 100) / 100;
      return {
        plots: samples.plots, profileVertices: samples.vertices,
        renderP50Ms: round(percentile(samples.render, .5)), renderP95Ms: round(percentile(samples.render, .95)),
        frameP95Ms: round(percentile(samples.intervals, .95)),
        framesOver20Ms: samples.intervals.filter(ms => ms > 20).length,
      };
    }
    const phases = ['zoom', 'drag', 'zoom-limit', 'drag-limit'];
    for (const phase of phases) await measure(phase, 8);
    const data = Object.fromEntries(phases.map(phase => [phase, []]));
    for (let run = 0; run < runs; run++) {
      for (const phase of phases) data[phase].push(await measure(phase));
    }
    return Object.fromEntries(Object.entries(data).map(([phase, records]) => [phase,
      Object.fromEntries(Object.keys(records[0]).map(key => [key, percentile(records.map(row => row[key]), .5)])),
    ]));
  }, { runs, origin });
  console.log(JSON.stringify({ browser: browser.version(), cpuRate, runs, candles: 50000, profileBins: 7500,
    framesPerInteraction: 48, canvas: '1360x780 at 1x', ...result }, null, 2));
} finally {
  await browser.close();
}

