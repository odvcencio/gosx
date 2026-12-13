#!/usr/bin/env node
// A lighting, environment and venue swap on a loaded match scene, WebGPU. A
// stand-in for a game that changes its stage when a match starts: about 45
// skinned characters, about 2,000 crowd instances, a set of static scenery
// meshes, several lights and an environment with sky and fog. One batch of
// scene commands then changes the lights, the environment and some objects'
// material values, and the bench measures the frame that applies it.
//
//   SCENE3D_TOOLS_DIR=<dir containing node_modules/playwright> \
//     node scripts/scene3d-environment-swap-bench.mts [rigs=45] [crowd=2000] [scenery=120] [trials=8] [only=lights,env,...] [profile] [present]
//
//   rigs=N      skinned characters, each with its own vertex object (default 45)
//   crowd=N     crowd batch instances (default 2000)
//   scenery=N   static meshes that share one vertex object (default 120)
//   trials=N    batches applied per scenario, alternating between two looks (default 8)
//   only=A,B    run only these scenarios (default: all)
//   profile     record a Chrome CPU profile of the apply frames and print the hottest functions
//   glb         use glTF characters (skinned models with a clip, and a crowd of glTF instances) instead of
//               hand-built meshes; the models, crowd and their hydration are then part of the scene
//   webgl       run the WebGL2 renderer instead of WebGPU (buffer data calls stand in for queue writes)
//   morph       give the players a morph target ("mass") and a morph weight, as body builds do
//   present     draw to a real canvas (use with a headed browser on a real GPU)
//   gpuSample   sample GPU timing via ./scene3d-gpu-sample.mts for 240 RAF-driven
//               frames after warm-up; requires present and WebGPU
//   maxFrameMS=N opt-in budget: fail (after printing results) if the worst
//               scenario median apply-frame exceeds N ms; N must be positive
//               and finite. Cannot be combined with profile (no default).
//   maxWrites=N opt-in budget: fail (after printing results) if the worst
//               scenario median apply-frame writeBuffer calls exceeds N;
//               N must be a positive integer. Cannot be combined with webgl
//               or profile (no default). The failing/passing scenario, its
//               measured median writes and the budget are logged.
//
// Scenarios: control (no commands), lights (8 light patches), env (one
// environment command), materials (60 object patches), add-light (a light is
// created, then removed), full (all of lights, env, materials: about 130 commands).
//
// Each scenario reports the apply frame: the time of applySceneCommands, the
// bundle build, render() and their sum, in milliseconds, and the device calls
// of the frame (writeBuffer calls and bytes, createBuffer, createBindGroup,
// createRenderPipeline, createTexture) and the time spent in them. Medians over trials;
// each row also carries frameP95, the 95th percentile (nearest-rank over the
// sorted actual samples) of the apply-frame CPU duration (frame). The
// control row is the same frame with no commands. The last line is JSON.
//
// Under mac-gpu-run or gpu-chrome.sh, GPU_CHROME_ENDPOINT names a running GPU Chrome and
// GOSX_PLAYWRIGHT_CORE a playwright-core index.mjs. Otherwise SCENE3D_TOOLS_DIR holds node_modules/playwright.
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { builtFile } from "../client/js/built-runtime.mts";

const toolsDir = process.env.SCENE3D_TOOLS_DIR;
let chromium: any;
if (process.env.GPU_CHROME_ENDPOINT) ({ chromium } = await import(process.env.GOSX_PLAYWRIGHT_CORE || 'playwright-core'));
else {
  if (!toolsDir) throw new Error('set SCENE3D_TOOLS_DIR to a directory that contains node_modules/playwright, or GPU_CHROME_ENDPOINT');
  ({ chromium } = createRequire(import.meta.url)(path.join(toolsDir, 'node_modules/playwright')));
}
const argv = process.argv.slice(2);
const option = (name: string) => { const hit = argv.find((a: string) => a.startsWith(name + '=')); return hit ? hit.slice(name.length + 1) : ''; };
const params = {
  rigs: Number(option('rigs') || 45), crowd: Number(option('crowd') || 2000), scenery: Number(option('scenery') || 120),
  trials: Number(option('trials') || 8), webgl: argv.includes('webgl'), glb: argv.includes('glb'), morph: argv.includes('morph'), present: argv.includes('present'), profile: argv.includes('profile'), gpuSample: argv.includes('gpuSample'),
  only: option('only') ? option('only').split(',') : [],
  maxFrameMS: option('maxFrameMS') ? Number(option('maxFrameMS')) : null,
  maxWrites: option('maxWrites') ? Number(option('maxWrites')) : null,
};
if (params.maxFrameMS !== null && !(Number.isFinite(params.maxFrameMS) && params.maxFrameMS > 0)) throw new Error(`maxFrameMS must be a positive finite number, got '${option('maxFrameMS')}'`);
if (params.maxFrameMS !== null && params.profile) throw new Error('maxFrameMS cannot be combined with profile');
if (params.maxWrites !== null && !(Number.isInteger(params.maxWrites) && params.maxWrites > 0)) throw new Error(`maxWrites must be a positive integer, got '${option('maxWrites')}'`);
if (params.maxWrites !== null && params.webgl) throw new Error('maxWrites cannot be combined with webgl');
if (params.maxWrites !== null && params.profile) throw new Error('maxWrites cannot be combined with profile');
if (params.gpuSample && !params.present) throw new Error('gpuSample requires present (a real WebGPU canvas)');
if (params.gpuSample && params.webgl) throw new Error('gpuSample requires WebGPU, not webgl');


// A skinned character as GLB bytes: a chain of J joints, rings of vertices around it, one clip that swings
// every joint. Built here so the bench needs no asset files.
function buildRigGLB(J: number, ringsPerJoint: number, around: number, clip: string, morph = false): any {
  const rings = J * ringsPerJoint + 1, h = 1.8 / J;
  const pos: number[] = [], nor: number[] = [], jt: number[] = [], wt: number[] = [];
  const at = (r: number, a: number) => { const ang = a / around * Math.PI * 2, y = r / (rings - 1) * 1.8, rad = .18 + .05 * Math.sin(r * .3);
    const f = Math.min(J - 1.0001, y / h), j0 = Math.floor(f), w1 = f - j0;
    return { p: [Math.cos(ang) * rad, y, Math.sin(ang) * rad], n: [Math.cos(ang), 0, Math.sin(ang)], j: [j0, j0 + 1, 0, 0], w: [1 - w1, w1, 0, 0] }; };
  const push = (v: any) => { pos.push(...v.p); nor.push(...v.n); jt.push(...v.j); wt.push(...v.w); };
  for (let r = 0; r < rings - 1; r++) for (let a = 0; a < around; a++) {
    const v00 = at(r, a), v01 = at(r, a + 1), v10 = at(r + 1, a), v11 = at(r + 1, a + 1);
    push(v00); push(v10); push(v11); push(v00); push(v11); push(v01);
  }
  const n = pos.length / 3;
  const chunks: any[] = [], views: any[] = [], accessors: any[] = [];
  const add = (buf: any, accessor: any) => {
    const pad = (4 - (buf.length % 4)) % 4, offset = chunks.reduce((a, c) => a + c.length, 0);
    chunks.push(Buffer.concat([buf, Buffer.alloc(pad)]));
    views.push({ buffer: 0, byteOffset: offset, byteLength: buf.length });
    accessors.push({ bufferView: views.length - 1, ...accessor });
    return accessors.length - 1;
  };
  const f32 = (a: number[]) => Buffer.from(new Float32Array(a).buffer);
  const mins = [Infinity, Infinity, Infinity], maxs = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) for (let k = 0; k < 3; k++) { mins[k] = Math.min(mins[k], pos[i + k]); maxs[k] = Math.max(maxs[k], pos[i + k]); }
  const aPos = add(f32(pos), { componentType: 5126, count: n, type: 'VEC3', min: mins, max: maxs });
  const aNor = add(f32(nor), { componentType: 5126, count: n, type: 'VEC3' });
  const aJoints = add(Buffer.from(new Uint8Array(jt)), { componentType: 5121, count: n, type: 'VEC4' });
  const aWeights = add(f32(wt), { componentType: 5126, count: n, type: 'VEC4' });
  const ibm: number[] = [];
  for (let j = 0; j < J; j++) ibm.push(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -j * h, 0, 1);
  const aIBM = add(f32(ibm), { componentType: 5126, count: J, type: 'MAT4' });
  let aMorph = -1;
  if (morph) { const delta: number[] = []; for (let i = 0; i < pos.length; i += 3) delta.push(nor[i] * .05, 0, nor[i + 2] * .05); aMorph = add(f32(delta), { componentType: 5126, count: n, type: 'VEC3', min: [-.05, 0, -.05], max: [.05, 0, .05] }); }
  const aTimes = add(f32([0, .5, 1]), { componentType: 5126, count: 3, type: 'SCALAR', min: [0], max: [1] });
  const nodes: any[] = [{ name: 'body', mesh: 0, skin: 0 }], samplers: any[] = [], channels: any[] = [];
  nodes.push({ name: 'j0', children: J > 1 ? [2] : [] });
  for (let j = 1; j < J; j++) nodes.push({ name: 'j' + j, translation: [0, h, 0], children: j + 1 < J ? [j + 2] : [] });
  for (let j = 0; j < J; j++) {
    const s = Math.sin(j * .4) * .15, c = Math.cos(s / 2), sn = Math.sin(s / 2);
    const out = add(f32([0, 0, 0, 1, sn, 0, 0, c, 0, 0, 0, 1]), { componentType: 5126, count: 3, type: 'VEC4' });
    samplers.push({ input: aTimes, output: out, interpolation: 'LINEAR' });
    channels.push({ sampler: j, target: { node: j + 1, path: 'rotation' } });
  }
  const bin = Buffer.concat(chunks);
  const json = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 1] }], nodes,
    skins: [{ joints: Array.from({ length: J }, (_v, j) => j + 1), inverseBindMatrices: aIBM, skeleton: 1 }],
    meshes: [{ primitives: [{ attributes: { POSITION: aPos, NORMAL: aNor, JOINTS_0: aJoints, WEIGHTS_0: aWeights }, mode: 4, material: 0, ...(morph ? { targets: [{ POSITION: aMorph }] } : {}) }],
      ...(morph ? { weights: [0], extras: { targetNames: ['mass'] } } : {}) }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: [.8, .6, .45, 1], metallicFactor: 0, roughnessFactor: .7 } }],
    animations: [{ name: clip, samplers, channels }], buffers: [{ byteLength: bin.length }], bufferViews: views, accessors };
  let j = Buffer.from(JSON.stringify(json)); j = Buffer.concat([j, Buffer.alloc((4 - (j.length % 4)) % 4, 0x20)]);
  const head = Buffer.alloc(12), jh = Buffer.alloc(8), bh = Buffer.alloc(8);
  head.writeUInt32LE(0x46546C67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(12 + 8 + j.length + 8 + bin.length, 8);
  jh.writeUInt32LE(j.length, 0); jh.writeUInt32LE(0x4E4F534A, 4); bh.writeUInt32LE(bin.length, 0); bh.writeUInt32LE(0x004E4942, 4);
  return Buffer.concat([head, jh, j, bh, bin]);
}
const playerGLB = buildRigGLB(30, 4, 16, 'Run', argv.includes('morph')), fanGLB = buildRigGLB(12, 2, 8, 'Cheer');

const browser = process.env.GPU_CHROME_ENDPOINT ? await chromium.connectOverCDP(process.env.GPU_CHROME_ENDPOINT) : await chromium.launch({
  executablePath: process.env.SCENE3D_BROWSER || undefined,
  headless: !params.present,
  args: ['--enable-unsafe-webgpu'],
});
const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
page.on('pageerror', (error: any) => console.error('[pageerror]', error.message));
page.on('console', (message: any) => { const text = message.text(); if (text.startsWith('GPU_RESULT ') || text.startsWith('GPU_PACING ')) console.log(text); else if (message.type() === 'warning' || message.type() === 'error') console.error('[console]', text.slice(0, 300)); });
if (params.gpuSample) {
  const { installGPUProbe } = await import('./scene3d-gpu-sample.mts');
  if (typeof installGPUProbe !== 'function') throw new Error('scene3d-gpu-sample.mts must export installGPUProbe');
  await page.addInitScript(installGPUProbe);
}
await page.route('http://localhost/**', (route: any) => {
  const url = route.request().url();
  if (url.endsWith('/player.glb')) return route.fulfill({ contentType: 'model/gltf-binary', body: playerGLB });
  if (url.endsWith('/fan.glb')) return route.fulfill({ contentType: 'model/gltf-binary', body: fanGLB });
  return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><canvas id="c" width="960" height="540"></canvas></body></html>' });
});
await page.goto('http://localhost/');
await page.addScriptTag({ path: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'client', 'runtime', 'host', 'host-compat.js') });
await page.addScriptTag({ path: builtFile('bootstrap.js') });
await page.addScriptTag({ path: builtFile('bootstrap-feature-scene3d-animation.js') });
await page.addScriptTag({ path: builtFile('bootstrap-feature-scene3d-webgpu.js') });
if (params.webgl) await page.addScriptTag({ path: builtFile('bootstrap-feature-scene3d-webgl.js') });
await page.addScriptTag({ path: builtFile('bootstrap-feature-scene3d-gltf.js') });
await page.addScriptTag({ path: builtFile('bootstrap-feature-scene3d-model-hydration.js') });
await page.waitForFunction(() => (window as any).__gosx_scene3d_api && (window as any).__gosx_scene3d_animation_api, null, { timeout: 10000 });
let cdp: any = null;
if (params.profile) { cdp = await page.context().newCDPSession(page); await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 50 }); }
const hooks = { start: async () => { if (cdp) await cdp.send('Profiler.start'); }, stop: async () => (cdp ? (await cdp.send('Profiler.stop')).profile : null) };
await page.exposeFunction('__bench_profile_start', hooks.start);
await page.exposeFunction('__bench_profile_stop', hooks.stop);
const result = await page.evaluate(runScene, params);
await browser.close();
if (result.error) { console.log('ERROR ' + result.error); process.exit(1); }
const f = (v: number | null | undefined) => (v == null ? '-' : v.toFixed(2));
console.log(`rigs=${params.rigs} crowd=${params.crowd} scenery=${params.scenery} trials=${params.trials} adapter=${result.adapter}`);
console.log('scenario | commands | apply ms | bundle ms | render() ms | apply frame ms | writeBuffer calls | writeBuffer bytes | createBuffer | createBindGroup | createPipeline | createTexture | createShaderModule | device-call ms | next frame ms | async settle ms | next frame: bundle ms / render ms / writeBuffer / bytes / createBuffer / createBindGroup / device-call ms');
for (const r of result.rows) {
  console.log([r.name, r.commands, f(r.apply), f(r.bundle), f(r.render), f(r.frame), r.writes, Math.round(r.bytes), r.buffers, r.bindGroups, r.pipelines, r.textures, r.shaders, f(r.deviceMS), f(r.next), f(r.settle), `${f(r.nextBundle)} / ${f(r.nextRender)} / ${r.nextWrites} / ${Math.round(r.nextBytes)} / ${r.nextBuffers} / ${r.nextBindGroups} / ${f(r.nextDeviceMS)}`].join(' | '));
}
if (result.profile) {
  console.log('hot functions (self ms across all apply frames):');
  for (const h of result.profile) console.log(`  ${h.ms.toFixed(1)} ${h.name} ${h.url}:${h.line}:${h.col}`);
}
console.log(JSON.stringify({ params, rows: result.rows }));
if (params.maxFrameMS !== null) {
  const worst = result.rows.reduce((m: any, r: any) => !m || r.frame > m.frame ? r : m, null);
  if (!worst) { console.error('FAIL maxFrameMS: no scenario rows'); process.exit(1); }
  if (worst.frame > params.maxFrameMS) { console.error(`FAIL maxFrameMS: worst scenario '${worst.name}' median apply frame ${worst.frame.toFixed(2)}ms > budget ${params.maxFrameMS}ms`); process.exit(1); }
  console.log(`PASS maxFrameMS: worst scenario '${worst.name}' median apply frame ${worst.frame.toFixed(2)}ms <= budget ${params.maxFrameMS}ms`);
}
if (params.maxWrites !== null) {
  const worst = result.rows.reduce((m: any, r: any) => !m || r.writes > m.writes ? r : m, null);
  if (!worst) { console.error('FAIL maxWrites: no scenario rows'); process.exit(1); }
  if (worst.writes > params.maxWrites) { console.error(`FAIL maxWrites: worst scenario '${worst.name}' median apply-frame writeBuffer calls ${worst.writes} > budget ${params.maxWrites}`); process.exit(1); }
  console.log(`PASS maxWrites: worst scenario '${worst.name}' median apply-frame writeBuffer calls ${worst.writes} <= budget ${params.maxWrites}`);
}

// Runs in the page.
async function runScene(p: any) {
  const api = (window as any).__gosx_scene3d_api;
  const anim = (window as any).__gosx_scene3d_animation_api;
  const canvas = document.getElementById('c') as any;
  const W = 960, H = 540;
  // Count the calls the renderer makes into the device.
  const counters: any = { writes: 0, bytes: 0, buffers: 0, bindGroups: 0, pipelines: 0, textures: 0, shaders: 0, deviceMS: 0 };
  const timed = (obj: any, name: string, key: string, bytesOf?: (args: any[]) => number) => {
    const orig = obj[name];
    if (typeof orig !== 'function') return;
    obj[name] = function(this: any, ...args: any[]) { counters[key]++; if (bytesOf) counters.bytes += bytesOf(args); const t = performance.now(); const r = orig.apply(this, args); counters.deviceMS += performance.now() - t; return r; };
  };
  let adapter: any = '', target: any = null;
  if (p.webgl) {
    // WebGL2: bufferData and bufferSubData are the writes, createBuffer the buffers, linkProgram the pipelines.
    const proto = (window as any).WebGL2RenderingContext.prototype;
    const sizeOf = (data: any) => (data && data.byteLength != null ? data.byteLength : (typeof data === 'number' ? data : 0));
    timed(proto, 'bufferData', 'writes', a => sizeOf(a[1])); timed(proto, 'bufferSubData', 'writes', a => sizeOf(a[2]));
    timed(proto, 'createBuffer', 'buffers'); timed(proto, 'linkProgram', 'pipelines'); timed(proto, 'createTexture', 'textures'); timed(proto, 'createVertexArray', 'bindGroups');
    adapter = 'webgl2';
    const backend = api.sceneBackendRegistry.select({ webgl: true, webgl2: true, webgpu: false });
    target = backend.create(canvas, { background: '#101820' }, { tier: 'full' });
    if (!target || target.kind !== 'webgl') return { error: 'no WebGL renderer' };
  } else {
    if (!(await (window as any).__gosx_scene3d_webgpu_probe_ready())) return { error: 'WebGPU probe failed: ' + JSON.stringify((window as any).__gosx_scene3d_webgpu_probe().error) };
    var device: any = (window as any).__gosx_scene3d_webgpu_probe().device;
    adapter = (window as any).__gosx_scene3d_webgpu_probe().adapterInfo || '';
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
    timed(device.queue, 'writeBuffer', 'writes', a => { const d = a[2], per = d.BYTES_PER_ELEMENT || 1; return a[4] != null ? a[4] * per : d.byteLength - (a[3] || 0) * per; });
    timed(device, 'createBuffer', 'buffers'); timed(device, 'createBindGroup', 'bindGroups'); timed(device, 'createRenderPipeline', 'pipelines');
    timed(device, 'createRenderPipelineAsync', 'pipelines'); timed(device, 'createComputePipeline', 'pipelines'); timed(device, 'createTexture', 'textures'); timed(device, 'createShaderModule', 'shaders');
    const backend = api.sceneBackendRegistry.select({ webgpu: true, preferWebGPU: true, webgl: false });
    target = backend.create(canvas, { background: '#101820' }, { tier: 'full' });
    if (!target || target.kind !== 'webgpu') return { error: 'no WebGPU renderer' };
  }

  const state = api.createSceneState({ background: '#101820' }, null);

  // A character: a chain of J joints, 6 rings per joint, 24 vertices a ring.
  const buildVertices = (J: number) => {
    const rings = J * 6, around = 24, pos: number[] = [], nor: number[] = [], uv: number[] = [], tan: number[] = [], jt: number[] = [], wt: number[] = [];
    const ringPoint = (r: number, a: number) => { const ang = a / around * Math.PI * 2, y = r / (rings - 1) * 1.8, rad = .18 + .05 * Math.sin(r * .3);
      return { p: [Math.cos(ang) * rad, y, Math.sin(ang) * rad], n: [Math.cos(ang), 0, Math.sin(ang)], r }; };
    const push = (v: any) => { pos.push(...v.p); nor.push(...v.n); uv.push(v.p[0], v.p[1]); tan.push(1, 0, 0, 1);
      const fr = v.r / 6, j0 = Math.min(J - 1, Math.floor(fr)), j1 = Math.min(J - 1, j0 + 1), w1 = fr - j0;
      jt.push(j0, j1, 0, 0); wt.push(1 - w1, w1, 0, 0); };
    for (let r = 0; r < rings - 1; r++) for (let a = 0; a < around; a++) {
      const v00 = ringPoint(r, a), v01 = ringPoint(r, a + 1), v10 = ringPoint(r + 1, a), v11 = ringPoint(r + 1, a + 1);
      push(v00); push(v10); push(v11); push(v00); push(v11); push(v01);
    }
    return { count: pos.length / 3, immutable: true, revision: 0, positions: new Float32Array(pos), normals: new Float32Array(nor), uvs: new Float32Array(uv),
      tangents: new Float32Array(tan), joints: new Float32Array(jt), weights: new Float32Array(wt) };
  };
  const rigObjects: any[] = [];
  for (let i = 0; i < (p.glb ? 0 : p.rigs); i++) {
    const J = Math.max(20, Math.min(60, 20 + ((i * 7) % 41)));
    const vertices = buildVertices(J);
    const jointMatrices = new Float32Array(J * 16);
    for (let j = 0; j < J; j++) { jointMatrices[j * 16] = jointMatrices[j * 16 + 5] = jointMatrices[j * 16 + 10] = jointMatrices[j * 16 + 15] = 1; }
    const o = api.normalizeSceneObject({ id: `rig/${i}`, kind: 'mesh', vertices, materialKind: 'standard', color: '#cc8855', roughness: .6 }, i);
    const col = i % 9, row = Math.floor(i / 9);
    Object.assign(o, { x: (col - 4) * 2.2, y: 0, z: -row * 2.4, rotationX: 0, rotationY: 0, rotationZ: 0, spinX: 0, spinY: 0, spinZ: 0, shiftX: 0, shiftY: 0, shiftZ: 0,
      static: false, castShadow: true, receiveShadow: true, pickable: false, doubleSided: false, skin: { jointMatrices } });
    o.vertices.immutable = true; o.vertices.revision = 0;
    rigObjects.push(o);
  }
  let tick = 0;
  const pose = () => {
    tick++;
    for (let i = 0; i < rigObjects.length; i++) {
      const m = rigObjects[i].skin.jointMatrices, J = m.length / 16;
      const ph = tick * .05 + i;
      for (let j = 0; j < J; j++) {
        const o = j * 16, s = Math.sin(ph + j * .3) * .05, c = Math.cos(ph + j * .3) * .05;
        m[o] = 1; m[o + 1] = s; m[o + 4] = -s; m[o + 5] = 1; m[o + 10] = 1; m[o + 12] = c; m[o + 15] = 1;
      }
    }
  };

  // Scenery: boxes that share one vertex object.
  const box = (() => {
    const pos: number[] = [], nor: number[] = [], uv: number[] = [], tan: number[] = [];
    const faces = [[[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]], [[1, 0, 0], [0, 0, -1], [0, 1, 0]], [[-1, 0, 0], [0, 0, 1], [0, 1, 0]], [[0, 1, 0], [1, 0, 0], [0, 0, -1]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]]];
    for (const [n, u, v] of faces) {
      const pt = (a: number, b: number) => [n[0] * .5 + u[0] * a * .5 + v[0] * b * .5, n[1] * .5 + u[1] * a * .5 + v[1] * b * .5, n[2] * .5 + u[2] * a * .5 + v[2] * b * .5];
      for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, -1], [1, 1], [-1, 1]]) { pos.push(...pt(a, b)); nor.push(...n); uv.push(a, b); tan.push(1, 0, 0, 1); }
    }
    return { count: pos.length / 3, immutable: true, revision: 0, positions: new Float32Array(pos), normals: new Float32Array(nor), uvs: new Float32Array(uv), tangents: new Float32Array(tan) };
  })();
  const sceneryIDs: string[] = [];
  for (let i = 0; i < p.scenery; i++) {
    const id = `venue/${i}`;
    const o = api.normalizeSceneObject({ id, kind: 'mesh', vertices: box, materialKind: 'standard', color: '#8a8f98', roughness: .7 }, 500 + i);
    Object.assign(o, { x: (i % 20 - 10) * 3, y: 0.5 + Math.floor(i / 20) * .2, z: 6 + Math.floor(i / 20) * 2.5, scaleX: 2, scaleY: 1 + (i % 4), scaleZ: 2,
      rotationX: 0, rotationY: 0, rotationZ: 0, spinX: 0, spinY: 0, spinZ: 0, shiftX: 0, shiftY: 0, shiftZ: 0,
      static: true, castShadow: true, receiveShadow: true, pickable: false });
    o.vertices.immutable = true; o.vertices.revision = 0;
    sceneryIDs.push(id);
    state.objects.set(id, o);
  }
  for (const o of rigObjects) state.objects.set(o.id, o);

  // Crowd: the same cheap one-joint prism as the crowd bench, on one batch.
  let atlas: any = null;
  if (p.crowd > 0 && !p.glb) {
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
      state.objects.set(agent.id, agent);
    }
    if (typeof target.prepareCrowdAtlas === 'function') target.prepareCrowdAtlas(atlas);
    if (typeof target.prepareCrowdMotionShaders === 'function') target.prepareCrowdMotionShaders();
  }


  // glTF characters: players are models with a clip; the crowd is one batch of instances.
  const playerModels = () => Array.from({ length: p.rigs }, (_v, i) => ({ id: `player-${i}`, src: '/player.glb', x: (i % 9 - 4) * 2.2, y: 0, z: -Math.floor(i / 9) * 2.4,
    animation: 'Run', animationLoop: true, castShadow: true, receiveShadow: true, ...(p.morph ? { morphWeights: { mass: .4 } } : {}) }));
  const crowdBatch = (look: number) => {
    const instances = Array.from({ length: p.crowd }, (_v, i) => ({ id: `f${i}`, x: (i % 100 - 50) * .8, y: 0, z: -14 - Math.floor(i / 100) * .8, rotationY: 0,
      animation: 'Cheer', animationTime: (i % 7) * .1, animationLoop: true }));
    return { id: 'stands', src: '/fan.glb', color: look ? '#c0392b' : '#2e86c1', instances };
  };
  const modelCommands = () => [{ kind: 10, data: { models: playerModels() } }, { kind: 11, data: { instancedGLBMeshes: p.crowd > 0 ? [crowdBatch(0)] : [] } }];
  if (p.glb) {
    state._crowdWebGLRequested = true; state._crowdRenderer = target;
    const pending = api.applySceneCommands(state, modelCommands());
    if (pending && pending.then) await pending;
    while (state._modelHydrationPromise) await state._modelHydrationPromise;
  }

  // Lights, environment and sky, as a day match starts out.
  const lightSpecs = [
    { id: 'sun', kind: 'directional', directionX: .3, directionY: -1, directionZ: -.4, intensity: 1.2, color: '#fff4e0', castShadow: true },
    { id: 'fill', kind: 'directional', directionX: -.5, directionY: -.6, directionZ: .3, intensity: .4, color: '#a0c0ff', castShadow: false },
    { id: 'flood0', kind: 'point', x: -20, y: 14, z: 6, intensity: 1.5, color: '#ffffff', range: 60 },
    { id: 'flood1', kind: 'point', x: 20, y: 14, z: 6, intensity: 1.5, color: '#ffffff', range: 60 },
    { id: 'flood2', kind: 'point', x: -20, y: 14, z: -20, intensity: 1.5, color: '#ffffff', range: 60 },
    { id: 'flood3', kind: 'point', x: 20, y: 14, z: -20, intensity: 1.5, color: '#ffffff', range: 60 },
    { id: 'hero', kind: 'spot', x: 0, y: 12, z: 10, directionX: 0, directionY: -1, directionZ: -.3, intensity: 2, color: '#ffffff', angle: .6, range: 40 },
    { id: 'hemi', kind: 'hemisphere', color: '#cfe4ff', groundColor: '#203040', intensity: .3 },
  ];
  for (const spec of lightSpecs) state.lights.set(spec.id, api.normalizeSceneLight(spec, spec.id, null));
  const looks = [
    { ambientColor: '#f5fbff', ambientIntensity: .18, skyColor: '#d5ebff', skyIntensity: .5, groundColor: '#102030', groundIntensity: .1, fogColor: '#9fb4c8', fogDensity: .004, exposure: 1,
      sky: { mode: 'gradient', topColor: '#4a80d0', horizonColor: '#bcd4f0', bottomColor: '#6a7a8a', intensity: 1 } },
    { ambientColor: '#223050', ambientIntensity: .1, skyColor: '#101830', skyIntensity: .3, groundColor: '#050810', groundIntensity: .05, fogColor: '#10182a', fogDensity: .009, exposure: 1.3,
      sky: { mode: 'gradient', topColor: '#050a1c', horizonColor: '#1a2a4a', bottomColor: '#0a0f18', intensity: 1 } },
  ];
  state.environment = api.normalizeSceneEnvironment(looks[0], null);
  const lookColors = [{ sun: '#fff4e0', sunI: 1.2, flood: 1.5, fill: .4 }, { sun: '#5878c0', sunI: .25, flood: 3.2, fill: .1 }];
  const materialColors = ['#8a8f98', '#c8b070'];

  // The batches. A look is 0 or 1; each trial applies the other look.
  const lightCommands = (look: number) => {
    const c = lookColors[look], out: any[] = [];
    out.push({ kind: 4 /* SET_LIGHT */, objectId: 'sun', data: { color: c.sun, intensity: c.sunI, directionX: look ? -.2 : .3 } });
    out.push({ kind: 4, objectId: 'fill', data: { intensity: c.fill } });
    for (let i = 0; i < 4; i++) out.push({ kind: 4, objectId: 'flood' + i, data: { intensity: c.flood, color: look ? '#ffe8b0' : '#ffffff' } });
    out.push({ kind: 4, objectId: 'hero', data: { intensity: look ? 4 : 2 } });
    out.push({ kind: 4, objectId: 'hemi', data: { intensity: look ? .1 : .3 } });
    return out;
  };
  const envCommands = (look: number) => [{ kind: 13, data: { environment: looks[look] } }];
  const materialCommands = (look: number) => sceneryIDs.slice(0, 60).map(id => ({ kind: 3 /* SET_MATERIAL */, objectId: id, data: { color: materialColors[look] } }));
  const lightCountCommands = (look: number) => look
    ? [{ kind: 0 /* CREATE_OBJECT */, objectId: 'extra', data: { kind: 'light', props: { id: 'extra', kind: 'point', x: 0, y: 10, z: 0, intensity: 2, range: 30, color: '#ffffff' } } }]
    : [{ kind: 1 /* REMOVE_OBJECT */, objectId: 'extra' }];
  // The way a game swaps a stage: every light removed and created again, the post chain
  // set again, the ground and some glows created again, the instanced batches replaced.
  const relightCommands = (look: number) => {
    const c = lookColors[look], out: any[] = [];
    for (const spec of lightSpecs) out.push({ kind: 1, objectId: spec.id });
    for (const spec of lightSpecs) {
      const props: any = { ...spec, color: spec.kind === 'point' ? (look ? '#ffe8b0' : '#ffffff') : spec.color };
      if (spec.id === 'sun') { props.color = c.sun; props.intensity = c.sunI; }
      out.push({ kind: 0, objectId: spec.id, data: { kind: 'light', props } });
    }
    return out;
  };
  const postCommands = (look: number) => [{ kind: 7, data: { postEffects: [
    { kind: 'toneMapping', mode: 'aces', exposure: look ? 1.2 : 1 }, { kind: 'bloom', threshold: look ? .6 : .8, intensity: .4, radius: .5 },
    { kind: 'vignette', intensity: look ? .5 : .3 }, { kind: 'colorGrade', saturation: look ? .9 : 1.05 }, { kind: 'fxaa' }], postFXMaxPixels: 0 } }];
  const recreateCommands = (look: number) => {
    const out: any[] = [{ kind: 1, objectId: 'turf' }, { kind: 0, objectId: 'turf', data: { geometry: 'plane', props: { id: 'turf', kind: 'plane', width: 110, depth: 55, segments: 64, materialKind: 'standard', color: look ? '#2f6b34' : '#3a7d3f', roughness: .9, x: 0, y: 0, z: -10, rotationX: -Math.PI / 2, receiveShadow: true, static: true } } }];
    for (let i = 0; i < 6; i++) {
      out.push({ kind: 1, objectId: 'glow' + i });
      if (look) out.push({ kind: 0, objectId: 'glow' + i, data: { geometry: 'sphere', props: { id: 'glow' + i, kind: 'sphere', radius: 1.2, materialKind: 'flat', color: '#fff2c0', x: (i - 3) * 12, y: 16, z: 8 } } });
    }
    for (let i = 0; i < 3; i++) {
      out.push({ kind: 1, objectId: 'precip' + i });
      if (look) out.push({ kind: 0, objectId: 'precip' + i, data: { geometry: 'plane', props: { id: 'precip' + i, kind: 'plane', width: 60, depth: 60, materialKind: 'flat', color: '#9fb4c8', opacity: .25, y: 8 + i * 4, z: -5 } } });
    }
    return out;
  };
  const instancedCommands = (look: number) => {
    const meshes: any[] = [];
    for (let b = 0; b < 6; b++) {
      const count = 400, t: number[] = [];
      for (let i = 0; i < count; i++) { const x = (i % 40 - 20) * 2.2, y = 1 + Math.floor(i / 40) * (look ? .9 : 1), z = 14 + b * 3;
        t.push(1.5, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1.5, 0, x, y, z, 1); }
      meshes.push({ id: 'stands-' + b, kind: 'box', count, size: 1, materialKind: 'standard', color: look ? '#7a8088' : '#6a7078', roughness: .8, transforms: t, castShadow: false, receiveShadow: true });
    }
    return [{ kind: 8, data: { instancedMeshes: meshes } }];
  };
  const glbScenarios: any[] = p.glb ? [
    { name: 'crowd-same', make: () => [{ kind: 11, data: { instancedGLBMeshes: [crowdBatch(0)] } }] },
    { name: 'crowd-redress', make: (look: number) => [{ kind: 11, data: { instancedGLBMeshes: [crowdBatch(look)] } }] },
    { name: 'models-same', make: () => [{ kind: 10, data: { models: playerModels() } }] },
    { name: 'model-patch', make: (look: number) => [{ kind: 16, data: { models: Array.from({ length: p.rigs }, (_v, i) => ({ id: `player-${i}`, uniforms: { wet: look ? .8 : 0 } })) } }] },
    { name: 'model-move', make: (look: number) => [{ kind: 2, objectId: 'player-0', data: { x: look ? 3 : 0, y: 0, z: 0 } }] },
    { name: 'glb-game-like', make: (look: number) => [...relightCommands(look), ...envCommands(look), ...postCommands(look), ...recreateCommands(look), ...instancedCommands(look),
      { kind: 11, data: { instancedGLBMeshes: [crowdBatch(look)] } }, { kind: 16, data: { models: Array.from({ length: p.rigs }, (_v, i) => ({ id: `player-${i}`, uniforms: { wet: look ? .8 : 0 } })) } }] },
  ] : [];
  const scenarios: any[] = [
    { name: 'control', make: () => [] },
    { name: 'lights', make: lightCommands },
    { name: 'env', make: envCommands },
    { name: 'materials', make: materialCommands },
    { name: 'add-light', make: lightCountCommands },
    { name: 'relight', make: relightCommands },
    { name: 'post', make: postCommands },
    { name: 'recreate', make: recreateCommands },
    { name: 'instanced', make: instancedCommands },
    { name: 'game-like', make: (look: number) => [...relightCommands(look), ...envCommands(look), ...postCommands(look), ...recreateCommands(look), ...instancedCommands(look)] },
    { name: 'full', make: (look: number) => [...lightCommands(look), ...envCommands(look), ...materialCommands(look), ...sceneryIDs.slice(60, 120).map(id => ({ kind: 3, objectId: id, data: { color: materialColors[look] } }))] },
  ].concat(glbScenarios).filter(s => !p.only.length || p.only.includes(s.name) || s.name === 'control');

  const viewport = { cssWidth: W, cssHeight: H, width: W, height: H };
  const camera = { x: 0, y: 8, z: 18, rotationX: -0.35, rotationY: 0, fov: 55, near: .1, far: 200 };
  const planner = { retainedGeometry: target.supportsRetainedGeometry === true || !p.webgl, worldBakedAttributeViews: target.supportsWorldBakedAttributeViews === true,
    rigidImportedBatches: target.supportsRigidImportedBatches === true, crowdBatches: typeof target.prepareCrowdMotionShaders === 'function' };
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  let frameNo = 0;
  // One frame as the mount builds it: the state's objects, lights and environment.
  const frame = () => {
    frameNo++; pose();
    const t0 = performance.now();
    const bundle = api.createSceneRenderBundle(W, H, '#101820', camera, api.sceneStateObjectsWithMaterials(state), [], [], [], Array.from(state.lights.values()), state.environment, 0.4, [], [], [], [], [], 0, false, planner);
    const t1 = performance.now();
    const w0 = { ...counters };
    const status = target.render(bundle, viewport, { sceneTime: frameNo / 60, nowMS: 1000 + frameNo * 16, active: true });
    const t2 = performance.now();
    const d: any = { status, bundle: t1 - t0, render: t2 - t1 };
    for (const k of Object.keys(counters)) d[k] = counters[k] - w0[k];
    return d;
  };
  let ready = 0;
  for (let i = 0; i < 900 && ready < 10; i++) { if (frame().status === 'submitted') ready++; await wait(16); }
  if (ready < 10) return { error: 'warm-up frames stayed pending' };
  for (let i = 0; i < 90; i++) { frame(); await wait(16); }

  if (p.gpuSample) {
    const bench = (window as any).__gpuBench;
    if (!bench || typeof bench.start !== 'function' || typeof bench.stop !== 'function') return { error: 'gpuSample: window.__gpuBench probe not installed' };
    for (const timing of [false, true]) {
      bench.start(timing);
      let submitted = 0;
      await new Promise<void>((resolve, reject) => {
        let remaining = 240;
        const tick = () => {
          try {
            if (frame().status === 'submitted') submitted++;
          } catch (e) { reject(e); return; }
          if (--remaining > 0) requestAnimationFrame(tick); else resolve();
        };
        requestAnimationFrame(tick);
      });
      const gpu = await bench.stop();
      console.log((timing ? 'GPU_RESULT big ' : 'GPU_PACING big ') + JSON.stringify({ ...gpu, submitted, requestedFrames:240 }));
      if (!gpu || gpu.errors?.length || !gpu.frames?.count || !gpu.submits || gpu.adapterInfo?.isFallbackAdapter || submitted === 0) return { error: 'gpuSample: invalid GPU sample (errors, empty frames/submits, or fallback adapter)' };
    }
  }

  const median = (values: number[]) => { const s = values.slice().sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
  const p95 = (values: number[]) => { const s = values.slice().sort((a, b) => a - b); return s.length ? s[Math.max(0, Math.ceil(0.95 * s.length) - 1)] : 0; };
  const rows: any[] = [];
  let look = 0;
  const profiling = p.profile;
  const byKey = new Map<string, any>();
  const addProfile = (raw: any) => {
    const nodes = new Map<number, any>(raw.nodes.map((n: any) => [n.id, n]));
    for (let i = 0; i < raw.samples.length; i++) {
      const cf = nodes.get(raw.samples[i]).callFrame;
      if (cf.functionName === '(idle)' || cf.functionName === '(program)') continue;
      const key = cf.functionName + '|' + cf.url + '|' + cf.lineNumber + '|' + cf.columnNumber;
      const e = byKey.get(key) || { name: cf.functionName || '(anonymous)', url: String(cf.url).split('/').pop(), line: cf.lineNumber + 1, col: cf.columnNumber + 1, ms: 0 };
      e.ms += (raw.timeDeltas[i] || 0) / 1000; byKey.set(key, e);
    }
  };
  for (const sc of scenarios) {
    // Return to look 0 and settle so every scenario starts from the same scene.
    const reset = [...lightCommands(0), ...envCommands(0), ...materialCommands(0), ...sceneryIDs.slice(60, 120).map(id => ({ kind: 3, objectId: id, data: { color: materialColors[0] } }))];
    { const pend = api.applySceneCommands(state, [...reset, ...(p.glb ? [{ kind: 11, data: { instancedGLBMeshes: [crowdBatch(0)] } }] : [])]); if (pend && pend.then) await pend; while (state._modelHydrationPromise) await state._modelHydrationPromise; look = 0; }
    for (let i = 0; i < 40; i++) { frame(); await wait(16); }
    const samples: any[] = [];
    for (let trial = 0; trial < p.trials; trial++) {
      look = 1 - look;
      const commands = sc.make(look);
      const w0 = { ...counters };
      let pending: any = null;
      if (profiling && sc.name !== 'control') await (window as any).__bench_profile_start();
      const a0 = performance.now();
      if (commands.length) pending = api.applySceneCommands(state, commands);
      const a1 = performance.now();
      const fr = frame();
      const frameMS = performance.now() - a0; // final apply-frame elapsed, before settle/next frame/profiler stop
      let settleMS = 0;
      if (pending && pending.then) { const w0s = performance.now(); await pending; while (state._modelHydrationPromise) await state._modelHydrationPromise; settleMS = performance.now() - w0s; }
      const next = frame();
      if (profiling && sc.name !== 'control') addProfile(await (window as any).__bench_profile_stop());
      samples.push({ commands: commands.length, settle: settleMS, apply: a1 - a0, bundle: fr.bundle, render: fr.render, frame: frameMS,
        writes: fr.writes, bytes: fr.bytes, buffers: fr.buffers, bindGroups: fr.bindGroups, pipelines: fr.pipelines, textures: fr.textures, shaders: fr.shaders, deviceMS: fr.deviceMS,
        next: next.bundle + next.render, nextBundle: next.bundle, nextRender: next.render, nextWrites: next.writes, nextBytes: next.bytes, nextBuffers: next.buffers, nextBindGroups: next.bindGroups, nextDeviceMS: next.deviceMS });
      for (let i = 0; i < 20; i++) { frame(); await wait(16); }
    }
    const col = (k: string) => median(samples.map(x => x[k]));
    const row: any = { name: sc.name };
    for (const k of ['commands', 'apply', 'bundle', 'render', 'frame', 'writes', 'bytes', 'buffers', 'bindGroups', 'pipelines', 'textures', 'shaders', 'deviceMS', 'next', 'settle', 'nextBundle', 'nextRender', 'nextWrites', 'nextBytes', 'nextBuffers', 'nextBindGroups', 'nextDeviceMS']) row[k] = col(k);
    row.frameP95 = p95(samples.map(x => x.frame));
    rows.push(row);
  }
  const profile = profiling ? Array.from(byKey.values()).sort((a, b) => b.ms - a.ms).slice(0, 30) : null;
  return { adapter: String(adapter && (adapter.description || adapter.device || adapter.vendor) || ''), rows, profile };
}
