#!/usr/bin/env node
// Crowd batches on a moving ship, WebGPU against WebGL, with and without GPU
// culling. The ship has six decks. A front wall hides the lower four, and
// the whole ship heaves and rolls every frame.
//
//   Use the shared GPU Chrome endpoint or set SCENE3D_TOOLS_DIR to a Playwright install.
//     node scripts/scene3d-crowd-webgpu-bench.mts [agents=5000,7800] [frames=120] [present] [webgl]
//
//   agents=A,B   crowd sizes (default 5000,7800)
//   frames=N     measured frames per run (default 120, after 30 warm-up frames)
// Software verification uses shorter warm-up and completion batches. Its
// frame measurements include CPU rasterization and are for diagnostics only.
//   present      draw to a real WebGPU canvas instead of an offscreen texture.
//                Use this on a machine with a real GPU and a headed browser:
//                SCENE3D_BROWSER=/path/to/chrome node ... present
//   webgl        also run the same scene on the WebGL renderer
//   dump=DIR     write the last frame of each run as a PPM file into DIR
//   --verify     check submission, indirect counts, validation and frozen pixel parity
//   --software   use software Chrome for local correctness checks
//
// Each run reports, per frame, the main-thread time in three parts: the planner
// (createSceneRenderBundle, which walks every agent), the renderer's render()
// call (JS encode and submit; the GPU works asynchronously), and their sum.
// It also reports the agents submitted, the agents that survive the frustum
// test, the agents the GPU draws once Hi-Z occlusion has removed those hidden
// by decks and walls (indirect-args readback), and the time until the GPU
// finishes a batch of frames. On a software rasterizer (the default here, with
// no GPU) the completion time is CPU rasterization, not GPU time; when the
// device has timestamp-query the script also reports the renderer's GPU
// timestamps.
//
// Per frame the crowd changes the way a networked game would: every sixth
// frame a partial motion frame rewrites 5% of the agents' motion records.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { builtFile } from "../client/js/built-runtime.mts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'client', 'js');
const remote = process.env.SCENE3D_CDP || process.env.GPU_CHROME_ENDPOINT || process.env.GPU_CHROME_STATE;
const toolsDir = process.env.SCENE3D_TOOLS_DIR;
type Backend = "gpu" | "gl";
type Scenario = { agents: number; label: string; culling: "" | "frustum" | "occlusion" };
type Agent = {
  parentMatrix: Float32Array;
  _crowdMotion: { record: Float32Array; dirty: boolean; localRadius: number;
    bounds: { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number } };
};
const argv: string[] = process.argv.slice(2);
const option = (name: string) => { const hit = argv.find(a => a.startsWith(name + '=')); return hit ? hit.slice(name.length + 1) : ''; };
const sizes = (option('agents') || '5000,7800').split(',').map(Number);
const frames = Number(option('frames') || 120);
const present = argv.includes('present');
const withWebGL = argv.includes('webgl');
const dumpDir = option('dump');
const verify = argv.includes('--verify'), software = argv.includes('--software');
const errors: string[] = [];
if (verify) assert.ok(!present && sizes.length && sizes.every(n => Number.isInteger(n) && n > 0) &&
  Number.isInteger(frames) && frames > 0, 'Verification requires positive sizes, frame count and offscreen readback');

async function runBackend(backendKind: Backend, runs: Scenario[]) {
  const browser = remote || verify || software ? await (await import('./scene3d-browser.mts')).openSceneBrowser() : await launch(backendKind);
  try {
    const page = await browser.newPage({ viewport: { width: 700, height: 400 } });
    try {
      return await measure(page, backendKind, runs);
    } finally {
      await page.close();
    }
  } finally {
    await browser.close();
  }
}

function launch(backendKind: Backend) {
  const { chromium } = createRequire(import.meta.url)(toolsDir ? path.join(toolsDir, 'node_modules/playwright') : 'playwright');
  return chromium.launch({
    executablePath: process.env.SCENE3D_BROWSER || undefined,
    headless: !present,
    // WebGPU needs only --enable-unsafe-webgpu; the ANGLE flags that WebGL
    // needs make Dawn lose its instance on SwiftShader.
    args: backendKind === 'gpu' ? ['--enable-unsafe-webgpu']
      : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--use-gl=angle'],
  });
}

async function measure(page: any, backendKind: Backend, runs: Scenario[]) {
  page.on('pageerror', (error: Error) => { errors.push(error.message); console.error('[pageerror]', error.message); });
  page.on('console', (message: any) => {
    const text = message.text().slice(0, 500);
    if (message.type() === 'error' || /validation error|device lost|invalid bind group|uncaptured/i.test(text)) errors.push(text);
    if (message.type() === 'warning' || message.type() === 'error') console.error('[console]', text);
  });
  await page.route('http://localhost/**', (route: any) => route.fulfill({ contentType: 'text/html',
    body: '<!doctype html><html><body style="margin:0"><canvas id="c" width="640" height="360"></canvas></body></html>' }));
  await page.goto('http://localhost/');
  await page.addScriptTag({ path: path.join(root, '../runtime/host/host-compat.js') });
  await page.addScriptTag({ path: builtFile('bootstrap.js') });
  await page.addScriptTag({ path: builtFile('bootstrap-feature-scene3d-animation.js') });
  await page.addScriptTag({ path: builtFile('bootstrap-feature-scene3d-' + (backendKind === 'gpu' ? 'webgpu' : 'webgl') + '.js') });
  await page.waitForFunction(() => (window as any).__gosx_scene3d_api && (window as any).__gosx_scene3d_animation_api, null, { timeout: 10000 });
  const out = [];
  for (const run of runs) {
    // A fresh canvas per run: a canvas that has a WebGPU context cannot get another.
    await page.evaluate(() => { const old = document.getElementById('c')!; const next = old.cloneNode(false); old.replaceWith(next); });
    out.push(await page.evaluate(runScene, [backendKind, run, frames, present, verify && software]));
    if (dumpDir && out[out.length - 1].last) {
      const r = out[out.length - 1];
      fs.mkdirSync(dumpDir, { recursive: true });
      const rgb = Buffer.alloc(640 * 360 * 3);
      const px = Buffer.from(r.last, 'base64');
      for (let i = 0, j = 0; i < px.length; i += 4, j += 3) { rgb[j] = px[i]; rgb[j + 1] = px[i + 1]; rgb[j + 2] = px[i + 2]; }
      fs.writeFileSync(path.join(dumpDir, `${backendKind}-${r.label.replace(/[^a-z0-9]+/gi, '-')}.ppm`), Buffer.concat([Buffer.from('P6\n640 360\n255\n'), rgb]));
    }
  }
  return out;
}

// Runs in the page.
async function runScene([backendKind, run, frames, present, softwareCheck]: [Backend, Scenario, number, boolean, boolean]) {
  const host = window as any;
  const { GPUTextureUsage, GPUBufferUsage, GPUMapMode } = host;
  const api = host.__gosx_scene3d_api;
  const anim = host.__gosx_scene3d_animation_api;
  const canvas = document.getElementById('c') as HTMLCanvasElement;
  const W = 640, H = 360;
  type Target = { texture: any; format: string };
  let target: any, offscreen: { device: any; state: Target } | null = null;
  if (backendKind === 'gpu') {
    if (!(await host.__gosx_scene3d_webgpu_probe_ready())) return { label: run.label, error: 'WebGPU probe failed: ' + JSON.stringify(host.__gosx_scene3d_webgpu_probe().error) };
    const device = host.__gosx_scene3d_webgpu_probe().device;
    if (!present) {
      // Headless Chromium on SwiftShader cannot present a WebGPU canvas (the GPU
      // process loses its Instance). Hand the renderer an offscreen texture.
      const state: Target = { format: (navigator as any).gpu.getPreferredCanvasFormat(), texture: null };
      const fakeContext = {
        canvas,
        configure(config: { format?: string }) {
          state.format = config.format || state.format;
          if (state.texture) state.texture.destroy();
          state.texture = device.createTexture({ size: [canvas.width, canvas.height, 1], format: state.format,
            usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING });
        },
        getCurrentTexture() { return state.texture; },
        unconfigure() {},
      };
      const realGetContext = canvas.getContext.bind(canvas);
      Object.defineProperty(canvas, "getContext", {
        value: (kind: string) => kind === 'webgpu' ? fakeContext : realGetContext(kind),
      });
      offscreen = { device, state };
    }
    const backend = api.sceneBackendRegistry.select({ webgpu: true, preferWebGPU: true, webgl: false });
    target = backend.create(canvas, { background: '#101820' }, { tier: 'full' });
    if (!target || target.kind !== 'webgpu') return { label: run.label, error: 'no WebGPU renderer' };
  } else {
    const backend = api.sceneBackendRegistry.select({ webgl: true, webgl2: true, webgpu: false });
    target = backend.create(canvas, { background: '#101820' }, { tier: 'full' });
  }

  // Agent: a tapered prism skinned to one joint, 12 vertices.
  const pos: number[] = [], nor: number[] = [], uv: number[] = [], tan: number[] = [];
  const joints: number[] = [], weights: number[] = [];
  const tri = (a: number[], b: number[], c: number[], n: number[]) => { for (const p of [a, b, c]) { pos.push(...p); nor.push(...n); uv.push(p[0], p[1]); tan.push(1, 0, 0, 1); joints.push(0, 0, 0, 0); weights.push(1, 0, 0, 0); } };
  const s = 0.2;
  tri([-s, 0, s], [s, 0, s], [0, 1.7, 0], [0, 0.3, 1]);
  tri([s, 0, s], [s, 0, -s], [0, 1.7, 0], [1, 0.3, 0]);
  tri([s, 0, -s], [-s, 0, -s], [0, 1.7, 0], [0, 0.3, -1]);
  tri([-s, 0, -s], [-s, 0, s], [0, 1.7, 0], [-1, 0.3, 0]);
  const vertices = { count: pos.length / 3, immutable: true, revision: 0, positions: new Float32Array(pos), normals: new Float32Array(nor),
    uvs: new Float32Array(uv), tangents: new Float32Array(tan), joints: new Float32Array(joints), weights: new Float32Array(weights) };
  const width = 4, height = 32, data = new Float32Array(width * height * 4);
  for (let row = 0; row < height; row++) {
    const o = row * width * 4;
    data[o] = data[o + 5] = data[o + 10] = data[o + 15] = 1;
    data[o + 13] = row * 0.01;
  }
  const atlas = { id: 'bench-atlas', width, height, data, clips: new Map([['Walk', { start: 1, segments: 30, duration: 1 }]]), missingClips: new Set() };
  // The last palette entry raises the tip by 0.31. Culling needs the
  // union of all poses, including the tip at the top of the walk cycle.
  const bounds = { minX: -.25, minY: 0, minZ: -.25, maxX: .25, maxY: 1.7 + (height - 1) * 0.01, maxZ: .25 };
  const clipTable = anim.crowdMotionClipTable(atlas);
  const walkRow = anim.crowdMotionClipIndex(atlas, 'Walk');

  // Ship: six decks, 40 x 12 m, 3.2 m apart. The lower four decks sit behind a
  // front wall; the two upper decks are open to the camera in front.
  const mesh = (id: string, positions: number[], normals: number[], color: string, parentMatrix: Float32Array, index: number) => {
    const o = api.normalizeSceneObject({ id, kind: 'mesh', materialKind: 'standard', color, roughness: .8,
      vertices: { count: positions.length / 3, immutable: true, revision: 0, positions: new Float32Array(positions), normals: new Float32Array(normals),
        uvs: new Float32Array(positions.length / 3 * 2), tangents: new Float32Array(positions.length / 3 * 4).map((_v, k) => (k % 4 === 0 || k % 4 === 3 ? 1 : 0)) } }, index);
    Object.assign(o, { x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0, spinX: 0, spinY: 0, spinZ: 0, shiftX: 0, shiftY: 0, shiftZ: 0,
      static: false, castShadow: false, receiveShadow: false, pickable: false, wireframe: false, doubleSided: true, parentMatrix });
    o.vertices.immutable = true; o.vertices.revision = 0;
    return o;
  };
  const quad = (a: number[], b: number[], c: number[], d: number[]) => [...a, ...b, ...c, ...a, ...c, ...d];
  const shipPose = new Float32Array(16);
  const decks = 6, deckGap = 3.2, halfX = 20, halfZ = 6;
  const parts = [];
  for (let d = 0; d < decks; d++) {
    const y = d * deckGap;
    parts.push(mesh(`ship/deck${d}`, quad([-halfX, y, halfZ], [halfX, y, halfZ], [halfX, y, -halfZ], [-halfX, y, -halfZ]), new Array(18).fill(0).map((_v, k) => (k % 3 === 1 ? 1 : 0)), '#7a6a58', shipPose, 10 + d));
  }
  const top = decks * deckGap;
  const closed = 4 * deckGap;
  const wall = (id: string, a: number[], b: number[], c: number[], d: number[], color: string, n: number[], index: number) =>
    mesh(id, quad(a, b, c, d), new Array(6).fill(n).flat(), color, shipPose, index);
  parts.push(wall('ship/front', [-halfX, 0, halfZ], [halfX, 0, halfZ], [halfX, closed, halfZ], [-halfX, closed, halfZ], '#3a4a5a', [0, 0, 1], 30));
  parts.push(wall('ship/back', [halfX, 0, -halfZ], [-halfX, 0, -halfZ], [-halfX, top, -halfZ], [halfX, top, -halfZ], '#3a4a5a', [0, 0, 1], 31));
  parts.push(wall('ship/left', [-halfX, 0, -halfZ], [-halfX, 0, halfZ], [-halfX, top, halfZ], [-halfX, top, -halfZ], '#3a4a5a', [1, 0, 0], 32));
  parts.push(wall('ship/right', [halfX, 0, halfZ], [halfX, 0, -halfZ], [halfX, top, -halfZ], [halfX, top, halfZ], '#3a4a5a', [-1, 0, 0], 33));
  const hull = parts[0];

  const agents: Agent[] = [];
  const perDeck = Math.ceil(run.agents / decks);
  const cols = Math.max(2, Math.ceil(Math.sqrt(perDeck * (2 * halfX) / (2 * halfZ))));
  const rowsPerDeck = Math.ceil(perDeck / cols);
  for (let i = 0; i < run.agents; i++) {
    const d = Math.min(decks - 1, Math.floor(i / perDeck)), k = i - d * perDeck;
    const x = (k % cols + .5) / cols * (2 * halfX - 2) - (halfX - 1), z = (Math.floor(k / cols) + .5) / rowsPerDeck * (2 * halfZ - 2) - (halfZ - 1);
    const agent = api.normalizeSceneObject({ id: `crowd/a${i}/0`, kind: 'mesh', vertices, materialKind: 'standard', color: '#d98c5f', roughness: .6 }, i);
    Object.assign(agent, { x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0, spinX: 0, spinY: 0, spinZ: 0, shiftX: 0, shiftY: 0, shiftZ: 0,
      static: false, skin: null, pickable: false, castShadow: false, receiveShadow: false, depthWrite: true,
      parentMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, d * deckGap + .02, z, 1]) });
    agent.vertices.immutable = true; agent.vertices.revision = 0;
    agent._crowdSkin = { atlas, bounds, rows: new Float32Array([0, 1, 0]), poseRows: null, batchID: 'crowd', rev: 0, group: null, parent: 'ship' };
    agent._crowdMotion = { atlas, clipTable, record: new Float32Array(anim.crowdMotionRecordFloats), dirty: true,
      localRadius: anim.crowdMotionLocalRadius(bounds), bounds: { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 } };
    agents.push(agent);
  }
  let motionStep = 0;
  const writeMotion = (agent: Agent, i: number) => {
    const x = agent.parentMatrix[12], y = agent.parentMatrix[13], z = agent.parentMatrix[14];
    const dx = Math.sin(motionStep * .7 + i) * .4, dz = Math.cos(motionStep * .5 + i) * .3;
    anim.crowdMotionWriteRecord(agent._crowdMotion.record, { prevX: x, prevY: y, prevZ: z, prevRotationX: 0, prevRotationY: i * .01, prevRotationZ: 0,
      prevScaleX: 1, prevScaleY: 1, prevScaleZ: 1, tPrev: 0, nextX: x + dx, nextY: y, nextZ: z + dz, nextRotationX: 0,
      nextRotationY: i * .01 + .2, nextRotationZ: 0, nextScaleX: 1, nextScaleY: 1, nextScaleZ: 1, tNext: 1e6,
      animation: 'Walk', clipStartTime: 0, animationLoop: true, playbackRate: 1 }, walkRow);
    const b = agent._crowdMotion.bounds;
    b.minX = b.minY = b.minZ = Infinity; b.maxX = b.maxY = b.maxZ = -Infinity;
    anim.crowdMotionSweptBoundsInto(b, agent._crowdMotion.record, agent._crowdMotion.localRadius);
    agent._crowdMotion.dirty = true;
  };
  agents.forEach(writeMotion);
  if (typeof target.prepareCrowdAtlas === 'function') target.prepareCrowdAtlas(atlas);
  if (typeof target.prepareCrowdMotionShaders === 'function') target.prepareCrowdMotionShaders();

  const setShip = (t: number) => {
    const roll = Math.sin(t * .02) * .05, heave = Math.sin(t * .031) * .6, yaw = Math.sin(t * .011) * .08;
    const cr = Math.cos(roll), sr = Math.sin(roll), cy = Math.cos(yaw), sy = Math.sin(yaw);
    // yaw (Y) then roll (Z): R = Ry * Rz, column-major
    shipPose.set([cy * cr, sr, -sy * cr, 0, -cy * sr, cr, sy * sr, 0, sy, 0, cy, 0, 0, heave, 0, 1]);
  };
  const lights = [{ id: 'sun', kind: 'directional', directionX: .3, directionY: -1, directionZ: -.4, intensity: 1.2, color: '#ffffff', castShadow: false }];
  const viewport = { cssWidth: W, cssHeight: H, width: W, height: H };
  // Close enough that the ends of the ship leave the frustum.
  const camera = { x: 4, y: 13, z: 27, rotationX: -0.1, rotationY: 0, fov: 50, near: .1, far: 200 };
  const objects = [...parts, ...agents];
  const planner = { retainedGeometry: true, worldBakedAttributeViews: backendKind === 'gl', rigidImportedBatches: backendKind === 'gl', crowdBatches: true };
  const build = () => {
    const bundle = api.createSceneRenderBundle(W, H, '#101820', camera, objects, [], [], [], [], {}, 0.4, [], [], [], [], [], 0, false, planner);
    bundle.lights = lights;
    if (backendKind === 'gpu' && run.culling) bundle.gpuDriven = { occlusion: run.culling === 'occlusion', shadowCulling: true };
    return bundle;
  };
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  let frameNo = 0;
  const partialCount = Math.max(1, Math.floor(agents.length * .05));
  function step() {
    frameNo += 1;
    setShip(frameNo);
    if (frameNo % 6 === 0) {
      motionStep += 1;
      // A partial frame: one contiguous run of 5% of the agents, as a ship section updating.
      const start = (frameNo / 6 * partialCount) % (agents.length - partialCount);
      for (let i = start; i < start + partialCount; i++) writeMotion(agents[i], i);
    }
  }
  async function frame() {
    step();
    const t0 = performance.now();
    const bundle = build();
    const t1 = performance.now();
    let status = target.render(bundle, viewport, { sceneTime: frameNo / 60, nowMS: 1000 + frameNo * 16, active: true });
    const t2 = performance.now();
    return { status, planner: t1 - t0, render: t2 - t1 };
  }
  const probe = backendKind === 'gpu' ? host.__gosx_scene3d_webgpu_probe() : null;
  const queue = probe?.device.queue, submit = queue?.submit;
  // Compiling the depth or late pipeline may start after the first
  // submission. Only count a continuous run of ready frames as warm-up.
  const warmup = softwareCheck ? 3 : 30;
  const block = softwareCheck ? 3 : 20;
  let consecutive = 0, status = 'pending';
  for (let tries = 0; tries < 400 && consecutive < warmup; tries++) {
    status = (await frame()).status;
    if (status !== 'pending' && status !== 'submitted') return { label: run.label, error: 'warm-up ' + status };
    consecutive = status === 'submitted' ? consecutive + 1 : 0;
    if (queue && (consecutive === 1 || consecutive === warmup)) await queue.onSubmittedWorkDone();
    await wait(consecutive ? 0 : 25);
  }
  if (consecutive < warmup) return { label: run.label, error: 'frames stayed ' + status };
  const samples = [];
  const info = probe?.device.adapterInfo || probe?.adapterInfo;
  const adapter = info && { vendor: info.vendor, architecture: info.architecture, description: info.description };
  let submits = 0;
  if (queue) queue.submit = function (buffers: unknown[]) { submits++; return submit.call(this, buffers); };
  try {
    for (let i = 0; i < frames; i++) {
      samples.push(await frame());
      // Yield to the GPU process and pending readbacks.
      if (i % 4 === 3) await wait(0);
    }
  } finally {
    if (queue) queue.submit = submit;
  }
  const incomplete = samples.filter(sample => sample.status !== 'submitted').length;
  const stat = (values: number[]) => {
    const sorted = values.slice().sort((a, b) => a - b);
    return { mean: values.reduce((a, b) => a + b, 0) / values.length, p50: sorted[Math.floor(sorted.length * .5)], p99: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * .99))] };
  };
  const totals = samples.map(x => x.planner + x.render);
  // Time until the device finishes a block of frames.
  let completionMS = null;
  if (backendKind === 'gpu') {
    const device = host.__gosx_scene3d_webgpu_probe().device;
    await device.queue.onSubmittedWorkDone();
    const t0 = performance.now();
    for (let i = 0; i < block; i++) {
      const { status } = await frame();
      if (status !== 'submitted') throw new Error(run.label + ' completion frame ' + status);
    }
    await device.queue.onSubmittedWorkDone();
    completionMS = (performance.now() - t0) / block;
  } else {
    const ctx = canvas.getContext('webgl2')!;
    const t0 = performance.now();
    for (let i = 0; i < block; i++) {
      const { status } = await frame();
      if (status !== 'submitted') throw new Error(run.label + ' completion frame ' + status);
    }
    ctx.finish();
    completionMS = (performance.now() - t0) / block;
  }
  // Counters.
  let counts = null, gpuTiming = null;
  if (backendKind === 'gpu') {
    // The indirect-count readback is opt-in and must stay outside the timed frames.
    const saved = host.__gosx_scene3d_gpu_driven_readback;
    host.__gosx_scene3d_gpu_driven_readback = true;
    try {
      // mapAsync may take longer than a fixed delay. Drain the readback,
      // then publish its result to the next frame's stats.
      for (let i = 0; i < 2; i++) {
        await frame();
        await queue.onSubmittedWorkDone();
        await wait(0);
      }
    } finally {
      if (saved === undefined) delete host.__gosx_scene3d_gpu_driven_readback;
      else host.__gosx_scene3d_gpu_driven_readback = saved;
    }
    const st = (document.body as any).__gosxScene3DWebGPUStats || {};
    counts = { agents: st.crowdAgents, batches: st.crowdBatches, culling: st.crowdCulling, occlusion: st.crowdOcclusion, draws: st.crowdDraws,
      early: st.crowdEarlyVisible, late: st.crowdLateVisible, dispatches: st.crowdDispatches, uploads: st.crowdUploads, uploadedBytes: st.crowdUploadedBytes };
    const timing = typeof target.getFrameTiming === 'function' ? target.getFrameTiming() : null;
    gpuTiming = timing && timing.status === 'measured' ? timing.gpuMS : (timing ? timing.status : null);
  }
  // A frozen frame: the same ship pose and motion records in every run, so
  // the runs' pixels can be compared (culling may not change a pixel).
  motionStep = 0;
  agents.forEach(writeMotion);
  frameNo = 1000;
  setShip(frameNo);
  for (let i = 0; i < (softwareCheck ? 3 : 8); i++) {
    const bundle = build();
    let result = 'pending';
    for (let tries = 0; tries < 100 && result === 'pending'; tries++) {
      result = target.render(bundle, viewport, { sceneTime: 1000 / 60, nowMS: 5000 + i, active: true });
      if (result === 'pending') await wait(25);
    }
    if (result !== 'submitted') throw new Error(run.label + ' frozen frame ' + result);
    await wait(30);
  }
  let last = '';
  if (backendKind === 'gpu' && offscreen) {
    const { device, state } = offscreen;
    const rowBytes = W * 4, paddedRow = Math.ceil(rowBytes / 256) * 256;
    const buffer = device.createBuffer({ size: paddedRow * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture: state.texture }, { buffer, bytesPerRow: paddedRow }, [W, H, 1]);
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const mapped = new Uint8Array(buffer.getMappedRange());
    const pixels = new Uint8Array(W * H * 4);
    const swap = state.format.startsWith('bgra');
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const from = y * paddedRow + x * 4, to = (y * W + x) * 4;
      pixels[to] = mapped[from + (swap ? 2 : 0)]; pixels[to + 1] = mapped[from + 1]; pixels[to + 2] = mapped[from + (swap ? 0 : 2)]; pixels[to + 3] = 255;
    }
    buffer.unmap(); buffer.destroy();
    let binary = '';
    for (let i = 0; i < pixels.length; i += 0x8000) binary += String.fromCharCode(...pixels.subarray(i, i + 0x8000));
    last = btoa(binary);
  } else if (backendKind === 'gl') {
    const ctx = canvas.getContext('webgl2')!;
    const raw = new Uint8Array(W * H * 4);
    ctx.readPixels(0, 0, W, H, ctx.RGBA, ctx.UNSIGNED_BYTE, raw);
    const pixels = new Uint8Array(raw.length);
    for (let y = 0; y < H; y++) pixels.set(raw.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
    let binary = '';
    for (let i = 0; i < pixels.length; i += 0x8000) binary += String.fromCharCode(...pixels.subarray(i, i + 0x8000));
    last = btoa(binary);
  }
  target.dispose?.();
  offscreen?.state.texture?.destroy();
  return { label: run.label, agents: run.agents, planner: stat(samples.map(x => x.planner)), render: stat(samples.map(x => x.render)), total: stat(totals),
    completionMS, counts, gpuTiming, last, adapter, incomplete, submits: queue ? submits / frames : null };
}

const runs: Scenario[] = [];
for (const agents of sizes) {
  runs.push({ agents, label: `${agents} unculled`, culling: '' });
  runs.push({ agents, label: `${agents} frustum`, culling: 'frustum' });
  runs.push({ agents, label: `${agents} occlusion`, culling: 'occlusion' });
}
const results: { gpu: any[]; gl?: any[] } = { gpu: await runBackend('gpu', runs) };
if (withWebGL) results.gl = await runBackend('gl', sizes.map(agents => ({ agents, label: `${agents} webgl`, culling: '' })));

// Compare each culling mode to a frozen unculled frame of the same size.
const frozen = new Map();
for (const r of results.gpu) if (r.last) frozen.set(r.label, Buffer.from(r.last, 'base64'));
for (const r of results.gpu) {
  const base = frozen.get(`${r.agents} unculled`), mine = frozen.get(r.label);
  if (!base || !mine || r.label.endsWith('unculled')) continue;
  let differ = 0;
  for (let i = 0; i < base.length; i += 4) if (base[i] !== mine[i] || base[i + 1] !== mine[i + 1] || base[i + 2] !== mine[i + 2]) differ++;
  r.pixelsDifferFromUnculled = differ;
}
const f = (v: number | null | undefined) => (v == null ? '-' : v.toFixed(2));
console.log(`frames per run: ${frames}; viewport 640x360; partial motion frame (5% of agents) every 6th frame; ship moves every frame`);
console.log('backend | run | planner ms | render() ms | main thread mean / p50 / p99 ms | completion ms/frame | submits/frame | agents | frustum-visible | drawn (early+late) | pixels differing from unculled (frozen frame)');
for (const [backend, list] of Object.entries(results)) {
  for (const r of list) {
    if (r.error) { console.log(`${backend} | ${r.label} | ERROR ${r.error}`); continue; }
    const c = r.counts;
    const drawn = c ? c.culling ? c.early + c.late : c.agents : '-';
    console.log([backend, r.label, f(r.planner.mean), f(r.render.mean), `${f(r.total.mean)} / ${f(r.total.p50)} / ${f(r.total.p99)}`, f(r.completionMS),
      f(r.submits), c ? c.agents : r.agents, c && c.culling && !c.occlusion ? c.early : '-', drawn, r.pixelsDifferFromUnculled == null ? '-' : r.pixelsDifferFromUnculled, r.gpuTiming != null ? `renderer timing ${r.gpuTiming}` : ''].join(' | '));
  }
}
console.log(JSON.stringify(results, (key, value) => (key === 'last' ? undefined : value)));
if (Object.values(results).flat().some((r: any) => r.error || r.incomplete)) process.exitCode = 1;

if (verify) {
  assert.deepEqual(errors, [], "Browser or WebGPU validation errors");
  for (const size of sizes) {
    const runs = results.gpu.filter(r => r.agents === size);
    assert.equal(runs.length, 3, "Missing crowd result for " + size);
    const [all, frustum, occluded] = runs;
    for (const run of runs) {
      assert.ok(!run.error && !run.incomplete && run.last, run.label + " must submit every frame and capture pixels");
      assert.equal(run.counts.agents, size);
      if (!software) {
        assert.ok(run.adapter?.vendor, "Hardware verification requires adapter identity");
        assert.doesNotMatch(JSON.stringify(run.adapter), /swiftshader|software|llvmpipe|lavapipe/i);
      }
      // Visibility compaction can reverse equal-depth fragments. Allow at
      // most 0.001% of the 640x360 image to differ from the unculled frame.
      if (run !== all) assert.ok(run.pixelsDifferFromUnculled <= 2, run.label + " changed visible geometry");
      if (run.adapter?.vendor === "nvidia" || run === all) assert.equal(run.submits, 1, run.label);
    }
    assert.ok(!all.counts.culling && frustum.counts.culling && !frustum.counts.occlusion && occluded.counts.occlusion);
    const visible = frustum.counts.early + frustum.counts.late;
    const drawn = occluded.counts.early + occluded.counts.late;
    assert.ok(visible > 0 && visible <= size && drawn > 0 && drawn < visible, "Indirect draws must exclude hidden agents");
  }
}
