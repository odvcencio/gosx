#!/usr/bin/env node
// Individually skinned rigs plus a cheap skinned crowd, WebGPU. A stand-in for a
// match scene: about 50 characters of 20 to 60 joints, each with its own skin
// and its own pose every frame, and about 2,000 crowd instances on one batch.
//
//   SCENE3D_TOOLS_DIR=<dir containing node_modules/playwright> \
//     node scripts/scene3d-skinned-rigs-bench.mts [rigs=50] [joints=40] [crowd=2000] [frames=240] [shared] [present]
//
//   rigs=N      skinned characters (default 50)
//   joints=N    joints per character (default 40; each rig gets 20 to 60 around this)
//   crowd=N     crowd batch instances (default 2000)
//   frames=N    steady frames measured after the cold window (default 240)
//   shared      every rig uses one vertex object (default: one vertex object per rig, as
//               separately loaded models have)
//   still=A,B   run one scenario per value; in each, that many rigs hold one pose and the rest pose every frame (default 0)
//   boot        draw the full set from the first frame (default: one rig and one agent first, then the full set)
//   present     draw to a real canvas (use with a headed browser on a real GPU)
//
// Output: the cold window (the first 30 submitted frames after pipelines are
// ready) and the steady window, each as main-thread p50 / p95 / max for the
// renderer's render() call, GPU time from timestamp queries when the device has
// them, and counts of queue.writeBuffer calls, bytes, createBuffer and
// createBindGroup calls per window. The last line is JSON.
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
// This branch tracks the built bundles in client/js, so the path is direct.
const builtFile = (name: string): string => new URL(`../client/js/${name}`, import.meta.url).pathname;

// Under mac-gpu-run, GPU_CHROME_ENDPOINT names a running GPU Chrome and GOSX_PLAYWRIGHT_CORE
// a playwright-core index.mjs. Otherwise SCENE3D_TOOLS_DIR holds node_modules/playwright.
const toolsDir = process.env.SCENE3D_TOOLS_DIR;
let chromium: any;
if (process.env.GPU_CHROME_ENDPOINT) ({ chromium } = await import(process.env.GOSX_PLAYWRIGHT_CORE || 'playwright-core'));
else {
  if (!toolsDir) throw new Error('set SCENE3D_TOOLS_DIR to a directory that contains node_modules/playwright, or GPU_CHROME_ENDPOINT');
  ({ chromium } = createRequire(import.meta.url)(path.join(toolsDir, 'node_modules/playwright')));
}
const argv = process.argv.slice(2);
const option = (name: string) => { const hit = argv.find((a: string) => a.startsWith(name + '=')); return hit ? hit.slice(name.length + 1) : ''; };
const base = {
  rigs: Number(option('rigs') || 50), joints: Number(option('joints') || 40), crowd: Number(option('crowd') || 2000),
  frames: Number(option('frames') || 240), shared: argv.includes('shared'), present: argv.includes('present'), boot: argv.includes('boot'), still: 0,
};
const stills = (option('still') || '0').split(',').map(Number);

const browser = process.env.GPU_CHROME_ENDPOINT ? await chromium.connectOverCDP(process.env.GPU_CHROME_ENDPOINT) : await chromium.launch({
  executablePath: process.env.SCENE3D_BROWSER || undefined,
  headless: !base.present,
  args: ['--enable-unsafe-webgpu'],
});
const f = (v: number | null | undefined) => (v == null ? '-' : v.toFixed(2));
const all: any[] = [];
for (const still of stills) {
  const params = { ...base, still };
  // A fresh page per scenario: a canvas that has a WebGPU context cannot get another.
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  page.on('pageerror', (error: any) => console.error('[pageerror]', error.message));
  page.on('console', (message: any) => { if (message.type() === 'warning' || message.type() === 'error') console.error('[console]', message.text().slice(0, 300)); });
  await page.route('http://localhost/**', (route: any) => route.fulfill({ contentType: 'text/html',
    body: '<!doctype html><html><body style="margin:0"><canvas id="c" width="960" height="540"></canvas></body></html>' }));
  await page.goto('http://localhost/');
  await page.addScriptTag({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'client', 'runtime', 'host', 'host-compat.js') });
  await page.addScriptTag({ path: builtFile('bootstrap.js') });
  await page.addScriptTag({ path: builtFile('bootstrap-feature-scene3d-animation.js') });
  await page.addScriptTag({ path: builtFile('bootstrap-feature-scene3d-webgpu.js') });
  await page.waitForFunction(() => (window as any).__gosx_scene3d_api && (window as any).__gosx_scene3d_animation_api, null, { timeout: 10000 });
  const result = await page.evaluate(runScene, params);
  await page.close();
  if (result.error) { console.log('ERROR ' + result.error); continue; }
  all.push({ params, result });
  console.log(`rigs=${params.rigs} joints~${params.joints} crowd=${params.crowd} shared=${params.shared} still=${still} adapter=${result.adapter}`);
  console.log('window | frames | render() p50 / p95 / max ms | frames over 16.7 ms | render() total ms | GPU p50 / p95 ms | writeBuffer/frame | bytes/frame | createBuffer/frame | createBindGroup/frame | device-call ms (worst frame / total) | dispatches');
  for (const w of [result.cold, result.steady]) {
    console.log([w.name, w.frames, `${f(w.render.p50)} / ${f(w.render.p95)} / ${f(w.render.max)}`, w.render.over, f(w.render.sum), `${f(w.gpu && w.gpu.p50)} / ${f(w.gpu && w.gpu.p95)}`,
      f(w.writes), Math.round(w.bytes), f(w.buffers), f(w.bindGroups), `${f(w.deviceMS.max)} / ${f(w.deviceMS.sum)}`, w.dispatches].join(' | '));
  }
  console.log('cold frame statuses: ' + result.coldStatuses.replace(/(\w+),(?:\1,)+\1/g, '$1,...'));
}
await browser.close();
console.log(JSON.stringify(all));

// Runs in the page.
async function runScene(p: any) {
  const api = (window as any).__gosx_scene3d_api;
  const anim = (window as any).__gosx_scene3d_animation_api;
  const canvas = document.getElementById('c') as any;
  const W = 960, H = 540;
  if (!(await (window as any).__gosx_scene3d_webgpu_probe_ready())) return { error: 'WebGPU probe failed: ' + JSON.stringify((window as any).__gosx_scene3d_webgpu_probe().error) };
  const device = (window as any).__gosx_scene3d_webgpu_probe().device;
  const adapter = (window as any).__gosx_scene3d_webgpu_probe().adapterInfo || '';
  if (!p.present) {
    const state: any = { format: (navigator as any).gpu.getPreferredCanvasFormat(), texture: null };
    const fake = {
      canvas,
      configure(config: any) { state.format = config.format || state.format; if (state.texture) state.texture.destroy();
        state.texture = device.createTexture({ size: [canvas.width, canvas.height, 1], format: state.format, usage: (globalThis as any).GPUTextureUsage.RENDER_ATTACHMENT | (globalThis as any).GPUTextureUsage.COPY_SRC | (globalThis as any).GPUTextureUsage.TEXTURE_BINDING }); },
      getCurrentTexture() { return state.texture; }, unconfigure() {},
    };
    const real = canvas.getContext.bind(canvas);
    canvas.getContext = (kind: string) => (kind === 'webgpu' ? fake : real(kind));
  }
  // Count the calls the renderer makes into the device.
  const counters = { writes: 0, bytes: 0, buffers: 0, bindGroups: 0, deviceMS: 0 };
  const q = device.queue, origWrite = q.writeBuffer.bind(q);
  q.writeBuffer = (buffer: any, off: number, data: any, a?: number, b?: number) => {
    counters.writes++;
    const per = data.BYTES_PER_ELEMENT || 1;
    counters.bytes += b != null ? b * per : (data.byteLength - (a || 0) * per);
    const t = performance.now(); const r = origWrite(buffer, off, data, a, b); counters.deviceMS += performance.now() - t; return r;
  };
  const origBuf = device.createBuffer.bind(device); device.createBuffer = (d: any) => { counters.buffers++; const t = performance.now(); const r = origBuf(d); counters.deviceMS += performance.now() - t; return r; };
  const origBG = device.createBindGroup.bind(device); device.createBindGroup = (d: any) => { counters.bindGroups++; const t = performance.now(); const r = origBG(d); counters.deviceMS += performance.now() - t; return r; };

  const backend = api.sceneBackendRegistry.select({ webgpu: true, preferWebGPU: true, webgl: false });
  const target = backend.create(canvas, { background: '#101820' }, { tier: 'full' });
  if (!target || target.kind !== 'webgpu') return { error: 'no WebGPU renderer' };

  // A character: a chain of J joints, 6 rings per joint, 24 vertices a ring, drawn as
  // non-indexed triangles (as a skinned glTF primitive with its own normals is).
  const buildVertices = (J: number) => {
    const rings = J * 6, around = 24, pos: number[] = [], nor: number[] = [], uv: number[] = [], tan: number[] = [], jt: number[] = [], wt: number[] = [];
    const ringPoint = (r: number, a: number) => { const ang = a / around * Math.PI * 2, y = r / (rings - 1) * 1.8, rad = .18 + .05 * Math.sin(r * .3);
      return { p: [Math.cos(ang) * rad, y, Math.sin(ang) * rad], n: [Math.cos(ang), 0, Math.sin(ang)], r }; };
    const push = (v: any) => { pos.push(...v.p); nor.push(...v.n); uv.push(v.p[0], v.p[1]); tan.push(1, 0, 0, 1);
      const f = v.r / 6, j0 = Math.min(J - 1, Math.floor(f)), j1 = Math.min(J - 1, j0 + 1), w1 = f - j0;
      jt.push(j0, j1, 0, 0); wt.push(1 - w1, w1, 0, 0); };
    for (let r = 0; r < rings - 1; r++) for (let a = 0; a < around; a++) {
      const v00 = ringPoint(r, a), v01 = ringPoint(r, a + 1), v10 = ringPoint(r + 1, a), v11 = ringPoint(r + 1, a + 1);
      push(v00); push(v10); push(v11); push(v00); push(v11); push(v01);
    }
    return { count: pos.length / 3, immutable: true, revision: 0, positions: new Float32Array(pos), normals: new Float32Array(nor), uvs: new Float32Array(uv),
      tangents: new Float32Array(tan), joints: new Float32Array(jt), weights: new Float32Array(wt) };
  };
  const rigObjects: any[] = [];
  const jointCache = new Map<number, any>();
  const sharedByJ = new Map<number, any>();
  for (let i = 0; i < p.rigs; i++) {
    const J = Math.max(20, Math.min(60, p.joints - 20 + ((i * 7) % 41)));
    let vertices;
    if (p.shared) { vertices = sharedByJ.get(J); if (!vertices) sharedByJ.set(J, vertices = buildVertices(J)); } else vertices = buildVertices(J);
    const jointMatrices = new Float32Array(J * 16);
    for (let j = 0; j < J; j++) { jointMatrices[j * 16] = jointMatrices[j * 16 + 5] = jointMatrices[j * 16 + 10] = jointMatrices[j * 16 + 15] = 1; }
    const o = api.normalizeSceneObject({ id: `rig/${i}`, kind: 'mesh', vertices, materialKind: 'standard', color: '#cc8855', roughness: .6 }, i);
    const col = i % 10, row = Math.floor(i / 10);
    Object.assign(o, { x: (col - 4.5) * 2.2, y: 0, z: -row * 2.4, rotationX: 0, rotationY: 0, rotationZ: 0, spinX: 0, spinY: 0, spinZ: 0, shiftX: 0, shiftY: 0, shiftZ: 0,
      static: false, castShadow: true, receiveShadow: true, pickable: false, doubleSided: false, skin: { jointMatrices } });
    o.vertices.immutable = true; o.vertices.revision = 0;
    rigObjects.push(o);
  }
  let tick = 0;
  const pose = () => {
    tick++;
    for (let i = 0; i < rigObjects.length; i++) {
      if (i < p.still && tick > 1) continue;
      const m = rigObjects[i].skin.jointMatrices, J = m.length / 16;
      const ph = tick * .05 + i;
      for (let j = 0; j < J; j++) {
        const o = j * 16, s = Math.sin(ph + j * .3) * .05, c = Math.cos(ph + j * .3) * .05;
        m[o] = 1; m[o + 1] = s; m[o + 4] = -s; m[o + 5] = 1; m[o + 10] = 1; m[o + 12] = c; m[o + 15] = 1;
      }
    }
  };

  // Crowd: the same cheap one-joint prism as the crowd bench, on one batch.
  const crowd: any[] = [];
  let atlas: any = null;
  if (p.crowd > 0) {
    const pos: number[] = [], nor: number[] = [], uv: number[] = [], tan: number[] = [], joints: number[] = [], weights: number[] = [];
    const tri = (a: number[], b: number[], c: number[], n: number[]) => { for (const pt of [a, b, c]) { pos.push(...pt); nor.push(...n); uv.push(pt[0], pt[1]); tan.push(1, 0, 0, 1); joints.push(0, 0, 0, 0); weights.push(1, 0, 0, 0); } };
    const s = 0.2;
    tri([-s, 0, s], [s, 0, s], [0, 1.7, 0], [0, 0.3, 1]); tri([s, 0, s], [s, 0, -s], [0, 1.7, 0], [1, 0.3, 0]);
    tri([s, 0, -s], [-s, 0, -s], [0, 1.7, 0], [0, 0.3, -1]); tri([-s, 0, -s], [-s, 0, s], [0, 1.7, 0], [-1, 0.3, 0]);
    const cv = { count: pos.length / 3, immutable: true, revision: 0, positions: new Float32Array(pos), normals: new Float32Array(nor), uvs: new Float32Array(uv), tangents: new Float32Array(tan), joints: new Float32Array(joints), weights: new Float32Array(weights) };
    const width = 4, height = 32, data = new Float32Array(width * height * 4);
    for (let row = 0; row < height; row++) { const o = row * width * 4; data[o] = data[o + 5] = data[o + 10] = data[o + 15] = 1; data[o + 13] = row * 0.01; }
    atlas = { id: 'bench-atlas', width, height, data, clips: new Map([['Walk', { start: 1, segments: 30, duration: 1 }]]), missingClips: new Set() };
    const bounds = { minX: -.25, minY: 0, minZ: -.25, maxX: .25, maxY: 1.7, maxZ: .25 };
    const clipTable = anim.crowdMotionClipTable(atlas), walkRow = anim.crowdMotionClipIndex(atlas, 'Walk');
    const cols = 100;
    for (let i = 0; i < p.crowd; i++) {
      const x = (i % cols - cols / 2) * .8, z = -14 - Math.floor(i / cols) * .8;
      const agent = api.normalizeSceneObject({ id: `crowd/a${i}/0`, kind: 'mesh', vertices: cv, materialKind: 'standard', color: '#d98c5f', roughness: .6 }, 1000 + i);
      Object.assign(agent, { x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0, spinX: 0, spinY: 0, spinZ: 0, shiftX: 0, shiftY: 0, shiftZ: 0,
        static: false, skin: null, pickable: false, castShadow: false, receiveShadow: false, depthWrite: true,
        parentMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, z, 1]) });
      agent.vertices.immutable = true; agent.vertices.revision = 0;
      agent._crowdSkin = { atlas, bounds, rows: new Float32Array([0, 1, 0]), poseRows: null, batchID: 'crowd', rev: 0, group: null };
      agent._crowdMotion = { atlas, clipTable, record: new Float32Array(anim.crowdMotionRecordFloats), dirty: true, localRadius: anim.crowdMotionLocalRadius(bounds), bounds: { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 } };
      anim.crowdMotionWriteRecord(agent._crowdMotion.record, { prevX: x, prevY: 0, prevZ: z, prevRotationX: 0, prevRotationY: 0, prevRotationZ: 0, prevScaleX: 1, prevScaleY: 1, prevScaleZ: 1, tPrev: 0,
        nextX: x, nextY: 0, nextZ: z, nextRotationX: 0, nextRotationY: 0, nextRotationZ: 0, nextScaleX: 1, nextScaleY: 1, nextScaleZ: 1, tNext: 1e6, animation: 'Walk', clipStartTime: 0, animationLoop: true, playbackRate: 1 }, walkRow);
      const b = agent._crowdMotion.bounds; b.minX = b.minY = b.minZ = Infinity; b.maxX = b.maxY = b.maxZ = -Infinity;
      anim.crowdMotionSweptBoundsInto(b, agent._crowdMotion.record, agent._crowdMotion.localRadius);
      crowd.push(agent);
    }
    if (typeof target.prepareCrowdAtlas === 'function') target.prepareCrowdAtlas(atlas);
    if (typeof target.prepareCrowdMotionShaders === 'function') target.prepareCrowdMotionShaders();
  }

  const lights = [{ id: 'sun', kind: 'directional', directionX: .3, directionY: -1, directionZ: -.4, intensity: 1.2, color: '#ffffff', castShadow: true }];
  const viewport = { cssWidth: W, cssHeight: H, width: W, height: H };
  const camera = { x: 0, y: 8, z: 18, rotationX: -0.35, rotationY: 0, fov: 55, near: .1, far: 200 };
  const fullScene = [...rigObjects, ...crowd];
  let objects = p.boot ? fullScene : [...rigObjects.slice(0, 1), ...crowd.slice(0, 1)];
  const planner = { retainedGeometry: true, crowdBatches: true };
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  // GPU pass timings arrive a few frames late and are filed under the window open when they arrive.
  let windowName = 'cold';
  const passSamples: any = { cold: [], steady: [] };
  (window as any).__gosx_scene3d_perf = true;
  document.addEventListener('gosx:scene3d:perf', (e: any) => { const d = e.detail; if (d && d.scope === 'passes') passSamples[windowName].push(d); });
  let frameNo = 0;
  const frame = () => {
    frameNo++; pose();
    const bundle = api.createSceneRenderBundle(W, H, '#101820', camera, objects, [], [], [], [], {}, 0.4, [], [], [], [], [], 0, false, planner);
    bundle.lights = lights;
    const w0 = { ...counters };
    const t0 = performance.now();
    const status = target.render(bundle, viewport, { sceneTime: frameNo / 60, nowMS: 1000 + frameNo * 16, active: true });
    const t1 = performance.now();
    const st = (document.body as any).__gosxScene3DWebGPUStats || {};
    let gpu: number | null = null;
    const timing = typeof target.getFrameTiming === 'function' ? target.getFrameTiming() : null;
    if (timing && timing.status === 'measured') gpu = timing.gpuMS;
    return { status, render: t1 - t0, gpu, writes: counters.writes - w0.writes, bytes: counters.bytes - w0.bytes, buffers: counters.buffers - w0.buffers,
      bindGroups: counters.bindGroups - w0.bindGroups, deviceMS: counters.deviceMS - w0.deviceMS, dispatches: st.elioSkinningDispatches || 0 };
  };
  const pct = (values: number[], q: number) => { if (!values.length) return null; const s = values.slice().sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * q))]; };
  const summarize = (name: string, samples: any[]) => {
    const gpus = samples.map(x => x.gpu).filter(x => x != null);
    const mean = (k: string) => samples.reduce((a, x) => a + x[k], 0) / Math.max(1, samples.length);
    return { name, frames: samples.length, render: { p50: pct(samples.map(x => x.render), .5), p95: pct(samples.map(x => x.render), .95), max: Math.max(...samples.map(x => x.render)), over: samples.filter(x => x.render > 16.7).length, sum: samples.reduce((a, x) => a + x.render, 0) },
      gpu: gpus.length ? { p50: pct(gpus, .5), p95: pct(gpus, .95) } : null, writes: mean('writes'), bytes: mean('bytes'), buffers: mean('buffers'),
      bindGroups: mean('bindGroups'), deviceMS: { max: Math.max(...samples.map(x => x.deviceMS)), sum: samples.reduce((a, x) => a + x.deviceMS, 0) }, dispatches: samples.length ? samples[samples.length - 1].dispatches : 0,
      passes: passSummary(passSamples[name]) };
  };
  const passSummary = (list: any[]) => { const col = (k: string) => list.map(x => x[k]).filter(x => typeof x === 'number' && x >= 0);
    const out: any = { samples: list.length }; for (const k of ['skinMS', 'shadowMS', 'mainMS', 'frameMS', 'submittedMS']) { const v = col(k); out[k] = v.length ? { p50: pct(v, .5), p95: pct(v, .95) } : null; } return out; };
  // The cold window is the first 30 frames the renderer is asked for, pending ones included,
  // paced at 60 Hz as a page's animation frame is: the first draw of every rig creates its buffers
  // and bind groups, and pending frames may already do part of that work.
  // Pipelines compile asynchronously. After the arrival the window opens at once and counts pending frames too,
  // as the page's frames do; with `boot` it opens at the first frame the renderer submits.
  // By default one rig and one crowd agent are drawn first, so pipelines are ready, and the full set
  // arrives at once, as a match's athletes and crowd do after a menu. With `boot` the full set is
  // drawn from the first frame, so pipeline compilation is part of the wait before the window.
  if (!p.boot) {
    let ready = 0;
    for (let i = 0; i < 900 && ready < 10; i++) { if (frame().status === 'submitted') ready++; await wait(16); }
    if (ready < 10) return { error: 'warm-up frames stayed pending' };
    await wait(200);
    objects = fullScene;
  }
  const cold: any[] = [];
  let pendingFrames = 0;
  for (let i = 0; i < 900 && cold.length < 30; i++) { const r = frame(); if (r.status === 'submitted' || cold.length || !p.boot) cold.push(r); else pendingFrames++; await wait(16); }
  if (cold.length < 30) return { error: 'frames stayed pending' };
  const coldStatuses = pendingFrames + ' pending frames before the first submit; window: ' + cold.map(x => x.status).join(',');
  await wait(300);
  windowName = 'steady';
  for (let i = 0; i < 60; i++) { frame(); await wait(16); }
  passSamples.steady.length = 0;
  const steady: any[] = [];
  for (let i = 0; i < p.frames; i++) { steady.push(frame()); await wait(16); }
  await wait(300);
  return { adapter: String(adapter && (adapter.description || adapter.device || adapter.vendor) || ''), coldStatuses, cold: summarize('cold', cold), steady: summarize('steady', steady) };
}
