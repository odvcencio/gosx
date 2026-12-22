// GoSX-only browser benchmarks: each scene is a full GoSXScene3D mount of props
// authored in Go (perf/bench/scenes3d.go), driven frame by frame. Started by
// `make bench`; see docs/scene3d-benchmarks.md.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openSceneBrowser, software } from '../../../scripts/scene3d-browser.mts';
import { installCounters } from './counters.mts';
import { sceneRows, proven, type Scene, type Trial } from './scene-rows.mts';

const require = createRequire(import.meta.url);
const { builtPath, builtRoot } = require('../../../client/js/built-runtime.ts');
const args = process.argv.slice(2);
const option = (name: string, fallback = '') => args.find((x) => x.startsWith('--' + name + '='))?.slice(name.length + 3) ?? fallback;
const input = JSON.parse(fs.readFileSync(option('scenes'), 'utf8'));
const output = option('out');
const trials = Number(option('trials', '1'));
const { width, height, frames } = input;
builtRoot();
const names: string[] = Object.keys(JSON.parse(fs.readFileSync(path.join(builtRoot(), 'runtime-test-files.json'), 'utf8')));
const chunkAttrs = names.filter((n) => /^bootstrap-feature-scene3d-.+\.js$/.test(n))
  .map((n) => ` data-gosx-scene3d-${n.slice('bootstrap-feature-scene3d-'.length, -3)}-url="/gosx/${n}"`).join('');
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function html(scene: Scene): string {
  const manifest = JSON.stringify({ engines: [{ id: 'bench-engine', component: 'GoSXScene3D', kind: 'surface', mountId: 'bench', props: scene.props }] })
    .replaceAll('<', '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"><link rel="icon" href="data:,"><style>html,body{margin:0}#bench{width:${width}px;height:${height}px}</style></head><body><div id="bench"></div><script id="gosx-manifest" type="application/json">${manifest}</script><script src="/host-compat.js"></script><script src="/bootstrap.js" data-gosx-script="bootstrap"${chunkAttrs}></script></body></html>`;
}

async function trial(browser: any, scene: Scene): Promise<Trial> {
  const context = await browser.newContext({ viewport: { width: width + 40, height: height + 40 }, deviceScaleFactor: 1, serviceWorkers: 'block' });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  // fallback keeps why the renderer gave up on WebGPU, for the row's reason.
  let fallback = '';
  let requests = 0, requestBytes = 0;
  const empty = { counts: {}, labels: [], errors: [], secondViewport: false };
  const result: Trial = { load: { ...empty, requests: 0, requestBytes: 0 }, steady: {}, end: empty, workerRunning: false, firstFrameMs: 0, marks: {}, frameCpuMs: [] };
  try {
    page.on('pageerror', (e: Error) => { if (pageErrors.length < 4) pageErrors.push(e.message.slice(0, 300)); });
    page.on('console', (m: any) => {
      if (/falling back/.test(m.text())) fallback ||= m.text().split('\n')[0];
      if (process.env.GOSX_BENCH_DEBUG) console.error('console:', scene.id, m.text().slice(0, 600));
    });
    await page.addInitScript(installCounters);
    // On the context, so that a worker's own scripts are served too.
    await context.route('**/*', async (route: any) => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://localhost') return route.abort();
      const name = url.pathname.replace(/^\/(gosx\/)?/, '');
      const file = name ? builtPath(name) : '';
      if (name && !file) {
        if (process.env.GOSX_BENCH_DEBUG) console.error('missing:', scene.id, url.pathname);
        return route.fulfill({ status: 404, body: '' });
      }
      const body = name ? fs.readFileSync(file) : Buffer.from(html(scene));
      requests++;
      requestBytes += body.byteLength;
      return route.fulfill({ contentType: name ? 'text/javascript' : 'text/html', body });
    });
    const gpuDriven = () => page.evaluate(() => {
      const attr = (name: string) => document.getElementById('bench')!.getAttribute('data-gosx-scene3d-webgpu-gpu-driven-' + name) || '';
      return { active: attr('active') === 'true', reason: attr('reason') };
    });
    const snapshot = () => page.evaluate(() => (globalThis as any).__bench.snapshot());
    // frame pumps until one frame is submitted, or 60 ms pass for a scene that
    // draws nothing, then waits for the GPU so the next frame starts idle.
    const frame = async (index: number) => {
      const cpu = await page.evaluate(async ({ index, action }) => {
        const g = globalThis as any;
        const handle = (document.getElementById('bench') as any).__gosxScene3DHandle;
        // A steady pan: steps the mount cannot take for no movement.
        if (action === 'camera') handle.setCamera({ ...handle.getCamera(), x: ((index % 40) - 20) * 0.15 });
        const submits = () => g.__bench.snapshot().counts.submits || 0;
        const before = submits(), end = performance.now() + 60;
        let ms: number | null = null;
        for (;;) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          const spent = g.__benchViewFrame ? g.__benchViewFrame() : g.__bench.pump();
          if (spent !== null) ms = spent;
          if (submits() > before || performance.now() > end) break;
        }
        await g.__bench.idle();
        return ms;
      }, { index, action: scene.action });
      await pause(20); // let the mount's 60 FPS cap pass
      return cpu;
    };

    const begin = performance.now();
    await page.goto('http://localhost/', { waitUntil: 'domcontentloaded' });
    const inWorker = scene.proof === 'worker';
    for (;;) {
      const state = await page.evaluate(() => {
        const g = globalThis as any;
        g.__bench.pump();
        const mount = document.getElementById('bench') as any;
        return { handle: !!mount.__gosxScene3DHandle, drew: g.__bench.snapshot().drew, backend: mount.getAttribute('data-gosx-scene3d-backend') || '' };
      });
      if (state.handle && (state.drew || inWorker)) break;
      if (state.handle && state.backend && state.backend !== 'webgpu') throw new Error(('the mount used ' + state.backend + ', not WebGPU. ' + fallback).trim());
      if (pageErrors.length) throw new Error(pageErrors[0]);
      if (performance.now() - begin > 90_000) throw new Error('no frame within 90 s (backend ' + (state.backend || 'none') + ')');
      await pause(10);
    }
    await page.evaluate(() => (globalThis as any).__bench.idle());
    result.firstFrameMs = performance.now() - begin;
    result.load = { ...(await snapshot()), requests, requestBytes };
    result.marks = await page.evaluate(() => Object.fromEntries(performance.getEntriesByType('mark')
      .filter((m) => /^(gosx:)?scene3d[-:]/.test(m.name)).map((m) => [m.name, m.startTime])));

    if (scene.action === 'views') {
      const installed = await page.evaluate(({ width, height }) => {
        const g = globalThis as any;
        const handle = (document.getElementById('bench') as any).__gosxScene3DHandle;
        const device = g.__bench.device();
        if (typeof handle.setFrameDriver !== 'function' || !device) return false;
        const format = (navigator as any).gpu.getPreferredCanvasFormat();
        const colorView = device.createTexture({ size: [width, height], format, usage: (globalThis as any).GPUTextureUsage.RENDER_ATTACHMENT }).createView();
        const f = 1 / Math.tan(25 * Math.PI / 180), aspect = width / 2 / height;
        const projectionMatrix = new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, -1.001, -1, 0, 0, -0.1001, 0]);
        const views = [0, 1].map((eye) => ({
          viewMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, eye ? -0.03 : 0.03, -1, -8, 1]),
          projectionMatrix, viewport: { x: eye * width / 2, y: 0, width: width / 2, height }, target: { colorView, format },
        }));
        let callback: any = null;
        handle.setFrameDriver({ requestFrame(cb: any) { callback = cb; return 1; }, cancelFrame() { callback = null; } });
        g.__benchViewFrame = () => {
          const run = callback;
          callback = null;
          if (!run) return null;
          const start = performance.now();
          run(start, { views });
          return performance.now() - start;
        };
        return true;
      }, { width, height });
      if (!installed) throw new Error('the mount has no setFrameDriver');
    }

    // Warm up until the feature has run: chunks and pipelines load over frames.
    let index = 0;
    for (; index < 16; index++) {
      await frame(index);
      if (index >= 4) {
        const state = await snapshot();
        if (!scene.proof || scene.proof === 'worker' || proven(scene, { ...result, end: state, gpuDriven: await gpuDriven() })) break;
        await pause(50);
      }
    }
    const before = await snapshot();
    for (let i = 0; i < frames; i++) {
      const cpu = await frame(index + 1 + i);
      if (cpu !== null) result.frameCpuMs.push(cpu);
    }
    result.end = await snapshot();
    for (const [name, value] of Object.entries(result.end.counts)) result.steady[name] = value - (before.counts[name] || 0);
    result.workerRunning = await page.evaluate(() => !!(document.getElementById('bench') as any).__gosxScene3DOffscreenWorker);
    result.gpuDriven = await gpuDriven();
    if (pageErrors.length) throw new Error(pageErrors[0]);
  } catch (error: any) {
    result.problem = String(error?.message || error).split('\n')[0].slice(0, 300);
  } finally {
    await context.close().catch(() => {});
  }
  return result;
}

const browser = await openSceneBrowser();
const scenes: { id: string; load: number[]; rows: unknown[] }[] = [];
let gpu = software ? 'software' : 'hardware';
try {
  for (const scene of input.scenes as Scene[]) {
    const start = os.loadavg()[0], began = performance.now();
    const done: Trial[] = [];
    for (let i = 0; i < trials; i++) {
      done.push(await trial(browser, scene));
      const adapter = (done[i].end as any).adapter || '';
      if ((done[i].end as any).fallback || /swiftshader|llvmpipe|software/i.test(adapter)) gpu = 'software';
      if (done[i].problem) break;
    }
    const rows = sceneRows(scene, done);
    scenes.push({ id: scene.id, load: [start, os.loadavg()[0]], rows });
    console.error(`bench: 3d ${scene.id} (${((performance.now() - began) / 1000).toFixed(0)} s) ${(rows[0] as any).status === 'ok' ? 'ok' : (rows[0] as any).reason}`);
    fs.writeFileSync(output, JSON.stringify({ browser: 'Chromium ' + browser.version(), gpu, scenes }));
  }
} finally {
  await browser.close();
}
