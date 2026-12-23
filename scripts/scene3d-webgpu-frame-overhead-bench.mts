#!/usr/bin/env node
// CPU cost of one WebGPU frame for a scene that turns on the features that
// used to force deferred encoding: sky, instanced meshes, TAA, bloom, tone
// mapping, vignette and FXAA. Run it on a real GPU:
//
//   /home/draco/work/.runtime/tools/gpu/gpu-chrome.sh run --lock-timeout 3600 -- \
//     env SCENE3D_TOOLS_DIR=/home/draco/work/gosx node scripts/scene3d-webgpu-frame-overhead-bench.mts [frames=300] [variant=full|plain|nopost]
//
// It connects to the Chrome that gpu-chrome.sh started (GPU_CHROME_STATE/endpoint).
// Per frame it reports the render() call time in milliseconds (p50, p95), the
// createBindGroup, createBuffer and createTexture calls the device saw, and the
// JavaScript heap bytes allocated (CDP sampling heap profiler, minor GCs included).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { builtFile } from "../client/js/built-runtime.mts";

const toolsDir = process.env.SCENE3D_TOOLS_DIR;
if (!toolsDir) throw new Error('set SCENE3D_TOOLS_DIR to a directory that contains node_modules/playwright');
const { chromium } = createRequire(import.meta.url)(path.join(toolsDir, 'node_modules/playwright'));
const argv = process.argv.slice(2);
const option = (name, fallback) => { const hit = argv.find(a => a.startsWith(name + '=')); return hit ? hit.slice(name.length + 1) : fallback; };
const frames = Number(option('frames', '300'));
const variant = option('variant', 'full');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'client', 'js');

const state = process.env.GPU_CHROME_STATE;
const endpointFile = state && path.join(state, 'endpoint');
const endpoint = endpointFile && fs.existsSync(endpointFile) ? fs.readFileSync(endpointFile, 'utf8').trim() : '';
const browser = endpoint
  ? await chromium.connectOverCDP(endpoint)
  : await chromium.launch({ args: ['--enable-unsafe-webgpu'], headless: false });
const context = browser.contexts()[0] || await browser.newContext();
const page = await context.newPage();
await page.setViewportSize({ width: 960, height: 540 });
page.on('pageerror', error => console.error('[pageerror]', error.message));
page.on('console', message => { if (message.type() === 'error') console.error('[console]', message.text().slice(0, 300)); });
await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html',
  body: '<!doctype html><html><body style="margin:0"><canvas id="c" width="960" height="540"></canvas></body></html>' }));
await page.goto('http://localhost/');
await page.addScriptTag({ path: path.join(root, '../runtime/host/host-compat.js') });
await page.addScriptTag({ path: builtFile('bootstrap.js') });
await page.addScriptTag({ path: builtFile('bootstrap-feature-scene3d-animation.js') });
await page.addScriptTag({ path: builtFile('bootstrap-feature-scene3d-webgpu.js') });
await page.addScriptTag({ path: builtFile('bootstrap-feature-scene3d-postfx-webgpu.js') });
await page.waitForFunction(() => window.__gosx_scene3d_api, null, { timeout: 15000 });

const cdp = await context.newCDPSession(page);

// The page counts device calls and reports heap allocation through these hooks.
const prepare = await page.evaluate(async (variant) => {
  if (!(await window.__gosx_scene3d_webgpu_probe_ready())) return { error: 'WebGPU probe failed: ' + JSON.stringify(window.__gosx_scene3d_webgpu_probe().error) };
  const probe = window.__gosx_scene3d_webgpu_probe();
  const counts = { createBindGroup: 0, createBuffer: 0, createTexture: 0, createCommandEncoder: 0, createRenderPipeline: 0 };
  window.__benchCounts = counts;
  for (const name of Object.keys(counts)) {
    const proto = GPUDevice.prototype, original = proto[name];
    if (typeof original !== 'function') continue;
    proto[name] = function(...args) { counts[name]++; return original.apply(this, args); };
  }
  return { adapter: probe.adapterInfo || null };
}, variant);
if (prepare.error) { console.error(prepare.error); await browser.close(); process.exit(1); }

await cdp.send('HeapProfiler.enable');
await page.exposeFunction('__benchStartAlloc', async () => {
  await cdp.send('HeapProfiler.collectGarbage');
  await cdp.send('HeapProfiler.startSampling', { samplingInterval: 256, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
});
await page.exposeFunction('__benchEndAlloc', async () => {
  const { profile } = await cdp.send('HeapProfiler.stopSampling');
  let total = 0;
  const bySite = new Map();
  const walk = node => {
    total += node.selfSize || 0;
    const site = `${node.callFrame.functionName || '(anonymous)'}:${node.callFrame.lineNumber + 1}`;
    bySite.set(site, (bySite.get(site) || 0) + (node.selfSize || 0));
    for (const child of node.children || []) walk(child);
  };
  walk(profile.head);
  if (argv.includes('sites')) {
    const top = [...bySite.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25);
    console.error('ALLOC ' + JSON.stringify(top.map(([site, bytes]) => [site, Math.round(bytes / frames)])));
  }
  return total;
});
const result = await page.evaluate(async ([variant, frames]) => {
  const api = window.__gosx_scene3d_api;
  const canvas = document.getElementById('c');
  const W = 960, H = 540;
  const backend = api.sceneBackendRegistry.select({ webgpu: true, preferWebGPU: true, webgl: false });
  const target = backend.create(canvas, { background: '#101820' }, { tier: 'full' });
  if (!target || target.kind !== 'webgpu') return { error: 'no WebGPU renderer' };

  const cube = (() => {
    const p = [], n = [];
    const face = (nx, ny, nz, ax, ay) => {
      const q = [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]];
      for (const [u, v] of q) {
        const pt = [0, 0, 0];
        const nn = [nx, ny, nz];
        for (let i = 0; i < 3; i++) pt[i] = nn[i] * 0.5 + (i === ax ? u : 0) * 0.5 + (i === ay ? v : 0) * 0.5;
        p.push(...pt); n.push(...nn);
      }
    };
    face(0, 0, 1, 0, 1); face(0, 0, -1, 1, 0); face(1, 0, 0, 2, 1); face(-1, 0, 0, 1, 2); face(0, 1, 0, 2, 0); face(0, -1, 0, 0, 2);
    return { positions: new Float32Array(p), normals: new Float32Array(n) };
  })();
  const objects = [];
  for (let i = 0; i < 6; i++) {
    const o = api.normalizeSceneObject({ id: 'obj' + i, kind: 'mesh', materialKind: 'standard', color: '#c07840', roughness: .6,
      vertices: { count: cube.positions.length / 3, immutable: true, revision: 0, positions: cube.positions, normals: cube.normals,
        uvs: new Float32Array(cube.positions.length / 3 * 2), tangents: new Float32Array(cube.positions.length / 3 * 4).map((_v, k) => (k % 4 === 0 || k % 4 === 3 ? 1 : 0)) } }, i);
    Object.assign(o, { x: (i - 2.5) * 2, y: 0, z: -8, rotationX: 0, rotationY: 0, rotationZ: 0, spinX: 0, spinY: 0, spinZ: 0, shiftX: 0, shiftY: 0, shiftZ: 0,
      static: false, castShadow: false, receiveShadow: false, pickable: false, wireframe: false, doubleSided: true });
    o.vertices.immutable = true; o.vertices.revision = 0;
    objects.push(o);
  }
  const instanceCount = 400;
  const transforms = new Float32Array(instanceCount * 16);
  for (let i = 0; i < instanceCount; i++) {
    const o = i * 16;
    transforms[o] = transforms[o + 5] = transforms[o + 10] = transforms[o + 15] = 0.4;
    transforms[o + 15] = 1;
    transforms[o + 12] = ((i % 20) - 10) * 1.5; transforms[o + 13] = -2; transforms[o + 14] = -4 - Math.floor(i / 20) * 1.5;
  }
  const instanced = variant === 'plain' ? [] : [api.normalizeSceneInstancedMesh ? api.normalizeSceneInstancedMesh({ id: 'inst', kind: 'box', count: instanceCount, transforms, color: '#8090c0' }, 0)
    : { id: 'inst', kind: 'box', count: instanceCount, transforms, colors: [], color: '#8090c0', materialKind: 'standard' }];
  const lights = [{ id: 'sun', kind: 'directional', directionX: .3, directionY: -1, directionZ: -.4, intensity: 1.2, color: '#ffffff', castShadow: false }];
  const camera = { x: 0, y: 3, z: 6, rotationX: -0.2, rotationY: 0, fov: 60, near: .1, far: 200 };
  const post = variant === 'full' ? [{ kind: 'taa' }, { kind: 'bloom', threshold: .8, intensity: .3 }, { kind: 'toneMapping', exposure: 1 }, { kind: 'vignette', intensity: .2 }, { kind: 'fxaa' }]
    : variant === 'plain' ? [] : [{ kind: 'bloom', threshold: .8, intensity: .3 }, { kind: 'toneMapping', exposure: 1 }];
  const environment = variant === 'plain' ? {} : { sky: { mode: 'physical', sunDirection: { x: 0, y: 0.4, z: -1 } } };
  const viewport = { cssWidth: W, cssHeight: H, width: W, height: H };
  let frameNo = 0;
  const build = () => {
    frameNo++;
    objects.forEach((o, i) => { o.rotationY = frameNo * .02 + i; });
    camera.x = Math.sin(frameNo * .01) * 2;
    const bundle = api.createSceneRenderBundle(W, H, '#101820', camera, objects, [], [], [], lights, environment, frameNo / 60, [], instanced, [], [], post, 0, false, { retainedGeometry: true });
    return bundle;
  };
  const wait = ms => new Promise(r => setTimeout(r, ms));
  const frame = () => target.render(build(), viewport, { sceneTime: frameNo / 60, nowMS: 1000 + frameNo * 16, active: true });
  let status = 'pending';
  for (let i = 0; i < 600 && status !== 'submitted'; i++) { status = frame(); if (status !== 'submitted') await wait(25); }
  if (status !== 'submitted') return { error: 'frames stayed ' + status };
  for (let i = 0; i < 60; i++) { frame(); await new Promise(r => requestAnimationFrame(r)); }
  const diag = typeof target.diagnostics === 'function' ? target.diagnostics() : null;
  await window.__benchStartAlloc();
  const before = Object.assign({}, window.__benchCounts);
  const times = [];
  for (let i = 0; i < frames; i++) {
    const t0 = performance.now();
    frame();
    times.push(performance.now() - t0);
    await new Promise(r => requestAnimationFrame(r));
  }
  const after = Object.assign({}, window.__benchCounts);
  const allocBytes = await window.__benchEndAlloc();
  const sorted = times.slice().sort((a, b) => a - b);
  const pick = q => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  const per = {};
  for (const k of Object.keys(after)) per[k] = (after[k] - before[k]) / frames;
  const guard = target.diagnostics && target.diagnostics();
  return { variant, frames, p50: pick(.5), p95: pick(.95), mean: times.reduce((a, b) => a + b, 0) / times.length, perFrame: per,
    pipelineCreatedDuringMeasure: after.createRenderPipeline - before.createRenderPipeline,
    postProcessing: guard && guard.postProcessing, stats: Object.fromEntries(Object.entries(document.body.__gosxScene3DWebGPUStats || {}).filter(([k, v]) => /instanc|sky|taa|draw/i.test(k) && typeof v !== 'object')), allocBytesPerFrame: allocBytes / frames, status };
}, [variant, frames]).catch(error => ({ error: String(error && error.message || error) }));

console.log(JSON.stringify(result));
await page.close();
await browser.close().catch(() => {});
