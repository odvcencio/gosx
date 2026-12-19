#!/usr/bin/env node
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSceneBrowser, software } from '../../../scripts/scene3d-browser.mts';
import { specFor } from './fixture.mts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const require = createRequire(import.meta.url);
const { builtFile } = require('../../../client/js/built-runtime.ts');
const args = process.argv.slice(2);
const option = (name, fallback) => args.find(x => x.startsWith('--' + name + '='))?.slice(name.length + 3) ?? fallback;
function positive(name, fallback, max) {
  const value = Number(option(name, fallback));
  if (!Number.isSafeInteger(value) || value <= 0 || value > max) throw new Error(`Invalid --${name}`);
  return value;
}
const backend = option('backend', 'webgpu');
if (!['webgpu', 'webgl2'].includes(backend)) throw new Error('Invalid --backend');
const workload = option('case', '1k-unique-meshes');
const width = positive('width', 640, 8192), height = positive('height', 360, 8192);
const frames = positive('frames', 180, 100000);
const output = path.resolve(option('out', path.join(here, 'profile')));
const spec = { ...specFor(workload, width, height, backend), mutableInstances: process.argv.includes('--mutable-instances'), mutableMeshes: process.argv.includes('--mutable-meshes') };

const files = new Map();
for (const [name, file] of [['/host.js', path.join(root, 'client/runtime/host/host-compat.js')],
  ['/bootstrap.js', builtFile('bootstrap.js')],
  ['/bootstrap-feature-scene3d-' + (backend === 'webgpu' ? 'webgpu' : 'webgl') + '.js',
    builtFile('bootstrap-feature-scene3d-' + (backend === 'webgpu' ? 'webgpu' : 'webgl') + '.js')]]) {
  files.set(name, fs.readFileSync(file));
}
// Compile browser entry points the same way as the full suite. Only Node
// can load the typed sources directly.
async function browserModule(source: string): Promise<Uint8Array> {
  const { build } = await import('esbuild');
  const result = await build({ absWorkingDir: here, entryPoints: [source], bundle: true,
    format: 'esm', target: 'es2022', platform: 'browser', write: false });
  return Buffer.from(result.outputFiles[0].contents);
}
files.set('/engine.js', await browserModule('gosx.mts'));
const browser = await openSceneBrowser({ useSoftware: software });
let context, session;
try {
  context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, serviceWorkers: 'block' });
  const page = await context.newPage();
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== 'http://localhost') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><style>*{margin:0}</style><canvas id="bench"></canvas>' });
    const body = files.get(url.pathname);
    if (!body) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ contentType: url.pathname.endsWith('.wasm') ? 'application/wasm' : 'text/javascript', body });
  });
  await page.goto('http://localhost/');
  for (const script of ['/host.js', '/bootstrap.js', '/bootstrap-feature-scene3d-' + (backend === 'webgpu' ? 'webgpu' : 'webgl') + '.js']) {
    await page.addScriptTag({ url: script });
  }
  files.set('/fixture.js', await browserModule('fixture.mts'));
  await page.evaluate(async spec => {
    const { liveFixture } = await import('/fixture.js');
    const fixture = liveFixture(spec);
    const { create } = await import('/engine.js');
    const canvas = document.querySelector('#bench'); canvas.width = spec.width; canvas.height = spec.height;
    const adapter = await create(canvas, spec, fixture);
    if (adapter.backend !== spec.backend) throw new Error(`Selected ${adapter.backend}, requested ${spec.backend}`);
    globalThis.__profileAdapter = adapter;
    const deadline = performance.now() + 30000;
    for (let i = 0; i < 25; i++) {
      let status = await adapter.frame(i);
      while (status === 'pending' && performance.now() < deadline) {
        await new Promise(requestAnimationFrame);
        status = await adapter.frame(i);
      }
      if (['pending', 'skipped', 'failed'].includes(status)) throw new Error(`Warmup frame ${i} ${status}`);
      if ((i + 1) % 8 === 0 && adapter.device?.queue?.onSubmittedWorkDone) await adapter.device.queue.onSubmittedWorkDone();
    }
    if (adapter.device?.queue?.onSubmittedWorkDone) await adapter.device.queue.onSubmittedWorkDone();
  }, spec);
  session = await context.newCDPSession(page);
  await session.send('Profiler.enable');
  await session.send('Profiler.setSamplingInterval', { interval: 100 });
  await session.send('Profiler.start');
  const stats = await page.evaluate(async frames => {
    const adapter = globalThis.__profileAdapter;
    const numericStats = () => {
      const value = adapter.stats?.();
      if (!value || typeof value !== 'object') return null;
      return Object.fromEntries(Object.entries(value).filter(([, n]) => typeof n === 'number' && Number.isFinite(n)));
    };
    const before = numericStats(), submitMS = [];
    for (let i = 0; i < frames; i++) {
      const start = performance.now();
      const status = await adapter.frame(i + 25);
      submitMS.push(performance.now() - start);
      if (['pending', 'skipped', 'failed'].includes(status)) throw new Error(`Measured frame ${i} ${status}`);
      if ((i + 1) % 8 === 0 && adapter.device?.queue?.onSubmittedWorkDone) await adapter.device.queue.onSubmittedWorkDone();
    }
    if (adapter.device?.queue?.onSubmittedWorkDone) await adapter.device.queue.onSubmittedWorkDone();
    submitMS.sort((a, b) => a - b);
    const percentile = p => submitMS[Math.ceil(submitMS.length * p) - 1];
    return { before, after: numericStats(), cpuSubmit: { p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) } };
  }, frames);
  const { profile } = await session.send('Profiler.stop');
  fs.mkdirSync(output, { recursive: true });
  const stem = `${workload}-${backend}-${width}x${height}-${frames}`;
  fs.writeFileSync(path.join(output, stem + '.cpuprofile'), JSON.stringify(profile));
  const nodes = new Map(profile.nodes.map(node => [node.id, node]));
  const parents = new Map();
  for (const node of profile.nodes) for (const child of node.children ?? []) parents.set(child, node.id);
  const counts = new Map();
  for (const id of profile.samples ?? []) {
    let node = nodes.get(id);
    if (!node) continue;
    const selfKey = `${id}`;
    const self = counts.get(selfKey) ?? { id, selfSamples: 0, inclusiveSamples: 0 };
    self.selfSamples++; counts.set(selfKey, self);
    while (node) {
      const key = `${node.id}`;
      const count = counts.get(key) ?? { id: node.id, selfSamples: 0, inclusiveSamples: 0 };
      count.inclusiveSamples++; counts.set(key, count);
      node = nodes.get(parents.get(node.id));
    }
  }
  const top = [...counts.values()].map(count => {
    const node = nodes.get(count.id), frame = node.callFrame;
    return { functionName: frame.functionName || '(anonymous)', url: frame.url, line: frame.lineNumber,
      column: frame.columnNumber, selfSamples: count.selfSamples, inclusiveSamples: count.inclusiveSamples };
  }).sort((a, b) => b.inclusiveSamples - a.inclusiveSamples || b.selfSamples - a.selfSamples).slice(0, 20);
  const summary = { workload, backend, software, width, height, warmupFrames: 25, frames, samplingIntervalUs: 100,
    mutableInstances: spec.mutableInstances, mutableMeshes: spec.mutableMeshes, stats, top, profile: path.join(output, stem + '.cpuprofile') };
  fs.writeFileSync(path.join(output, stem + '.json'), JSON.stringify(summary, null, 2) + '\n');
  for (const row of top) console.log(`${row.inclusiveSamples} inclusive / ${row.selfSamples} self  ${row.functionName} ${row.url}:${row.line}`);
  await page.evaluate(() => globalThis.__profileAdapter?.dispose());
} finally {
  if (session) await session.detach().catch(() => {});
  if (context) await context.close().catch(() => {});
  await browser.close();
}
