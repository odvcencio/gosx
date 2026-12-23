#!/usr/bin/env node
// Quantized TRS instance streams against float instance streams, on a real GPU.
//
// Streams N moving instances (default 50,000) at 60 Hz into one GPU-driven
// InstancedMesh batch at 1920x1080, once as InstanceStreamTransformColor
// (Kind 1, 80 bytes per instance on the wire, 96-byte GPU records) and once as
// InstanceStreamQuantizedTRS (Kind 3, 20 bytes on the wire, 24-byte GPU
// records), and reports the numbers the Kind 3 keep/revert gate is judged on.
//
//   SCENE3D_TOOLS_DIR=<dir containing node_modules/playwright> \
//   /home/draco/work/.runtime/tools/gpu/gpu-chrome.sh run --lock-timeout 3600 -- \
//     node scripts/scene3d-quantized-instancing-bench.mts out=DIR [instances=50000] [frames=600] [warmup=120]
//
//   out=DIR        write raw frames and results.json here (required)
//   instances=N    instance count (default 50000)
//   frames=N       paced frames per mode for the timing phase (default 600)
//   endpoint=URL   DevTools endpoint; default $GPU_CHROME_STATE/endpoint
//   present=0      time the offscreen renderer instead of a presented canvas
//
// Per mode the script runs two phases in a fresh page:
//   1. Paced: requestAnimationFrame at the display rate drives the stream with a
//      real presented 1920x1080 WebGPU canvas. It records wire bytes, GPU upload
//      bytes, GPU instance buffer bytes, GPU frame time (timestamp queries),
//      main-thread encode/apply/plan/render time, rAF intervals and device errors.
//   2. Captured: a second renderer draws into an offscreen texture; frames
//      CAPTURE_FRAMES are read back as raw RGBA for the PSNR and shimmer
//      comparison (scripts/scene3d-quantized-instancing-compare).
//
// Both modes simulate the same motion from float32 TRS, so the Kind 1 image is the
// reference for the Kind 3 image. The JS encoders below are checked byte for byte
// against the Go encoder (client/js/testdata/instance-stream-go-writer-fixture)
// before any measurement.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { builtFile } from '../client/js/built-runtime.mts';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const option = (name, fallback = '') => { const hit = argv.find(a => a.startsWith(name + '=')); return hit ? hit.slice(name.length + 1) : fallback; };
const outDir = option('out');
if (!outDir) throw new Error('out=DIR is required');
const instances = Number(option('instances', '50000'));
const frames = Number(option('frames', '600'));
const warmup = Number(option('warmup', '120'));
const present = option('present', '1') !== '0';
const CAPTURE_FRAMES = [300, 301, 302];
const toolsDir = process.env.SCENE3D_TOOLS_DIR;
if (!toolsDir) throw new Error('set SCENE3D_TOOLS_DIR to a directory that contains node_modules/playwright');
const { chromium } = createRequire(import.meta.url)(path.join(toolsDir, 'node_modules/playwright'));

// ---- shared encoders (serialized into the page with toString) ---------------

// f32Up: smallest float32 not below value (assetpipe/quantize nextFloat32Up).
function f32Up(value) {
  const r = Math.fround(value);
  if (r >= value) return r;
  const f = new Float32Array([r]); const u = new Uint32Array(f.buffer);
  u[0] += r >= 0 ? 1 : -1;
  return f[0];
}
function f32Down(value) {
  const r = Math.fround(value);
  if (r <= value) return r;
  const f = new Float32Array([r]); const u = new Uint32Array(f.buffer);
  u[0] += r > 0 ? -1 : 1;
  return f[0];
}
const halfView = new Float32Array(1), halfBits = new Uint32Array(halfView.buffer);
function toHalf(v) {
  halfView[0] = v;
  const b = halfBits[0], sign = (b >>> 16) & 0x8000, exp = (b >>> 23) & 0xff, mant = b & 0x7fffff;
  if (exp === 0xff || exp > 142) return sign | 0x7bff;
  if (exp >= 113) {
    let half = ((exp - 112) << 10) | (mant >>> 13);
    const rem = mant & 0x1fff;
    if (rem > 0x1000 || (rem === 0x1000 && (half & 1) === 1)) half++;
    if (half > 0x7bff) half = 0x7bff;
    return sign | half;
  }
  if (exp >= 102) {
    const full = mant | 0x800000, shift = 126 - exp;
    let half = full >>> shift;
    const rem = full & ((1 << shift) - 1), mid = 1 << (shift - 1);
    if (rem > mid || (rem === mid && (half & 1) === 1)) half++;
    return sign | half;
  }
  return sign;
}
function packQuat(x, y, z, w) {
  let q = [x, y, z, w];
  const n2 = q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3];
  if (!(n2 > 1e-30) || !Number.isFinite(n2)) q = [0, 0, 0, 1];
  else { const inv = 1 / Math.sqrt(n2); q = q.map(v => v * inv); }
  let largest = 0;
  for (let k = 1; k < 4; k++) if (Math.abs(q[k]) > Math.abs(q[largest])) largest = k;
  const sign = q[largest] < 0 ? -1 : 1;
  let word = largest, shift = 2;
  for (let k = 0; k < 4; k++) {
    if (k === largest) continue;
    const unit = (q[k] * sign / 0.7071067811865476 + 1) * 0.5;
    let n = Math.floor(unit * 1023 + 0.5);
    if (n < 0) n = 0; if (n > 1023) n = 1023;
    word = (word | (n << shift)) >>> 0;
    shift += 10;
  }
  return word >>> 0;
}
function u8(v) { return v > 0 ? (v >= 1 ? 255 : Math.floor(v * 255 + 0.5)) : 0; }
function frameHeader(bytes, view, kind, revision, count, id) {
  bytes.set([0x47, 0x53, 0x58, 0x49, 1, kind, 0, 0]);
  view.setUint32(8, revision, true); view.setUint32(12, 0, true);
  view.setUint32(16, count, true); view.setUint16(20, id.length, true);
  for (let i = 0; i < id.length; i++) bytes[24 + i] = id.charCodeAt(i);
  return 24 + ((id.length + 3) & ~3);
}
// s: { n, px,py,pz (Float32Array), qx,qy,qz,qw, sx,sy,sz, rgba (Float32Array 4n) }
function encodeQuantized(s, revision, id, out) {
  const n = s.n, idPad = (id.length + 3) & ~3;
  const total = 24 + idPad + 24 + n * 20;
  const bytes = out && out.length === total ? out : new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  let at = frameHeader(bytes, view, 3, revision, n, id);
  const pos = [s.px, s.py, s.pz], origin = [0, 0, 0], step = [1, 1, 1];
  for (let a = 0; a < 3; a++) {
    let lo = Infinity, hi = -Infinity; const p = pos[a];
    for (let i = 0; i < n; i++) { const v = p[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    if (n === 0) { lo = 0; hi = 0; }
    origin[a] = f32Down(lo);
    const extent = hi - origin[a];
    step[a] = extent > 0 ? f32Up(extent / 65535) : 1;
    view.setFloat32(at + a * 4, origin[a], true); view.setFloat32(at + 12 + a * 4, step[a], true);
  }
  at += 24;
  const q = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    for (let a = 0; a < 3; a++) {
      let l = Math.floor((pos[a][i] - origin[a]) / step[a] + 0.5);
      q[a] = l < 0 ? 0 : (l > 65535 ? 65535 : l);
    }
    const o = at + i * 20;
    view.setUint32(o, (q[0] | (q[1] << 16)) >>> 0, true);
    view.setUint32(o + 4, (q[2] | (toHalf(s.sx[i]) << 16)) >>> 0, true);
    view.setUint32(o + 8, (toHalf(s.sy[i]) | (toHalf(s.sz[i]) << 16)) >>> 0, true);
    view.setUint32(o + 12, packQuat(s.qx[i], s.qy[i], s.qz[i], s.qw[i]), true);
    view.setUint32(o + 16, (u8(s.rgba[i * 4]) | (u8(s.rgba[i * 4 + 1]) << 8) | (u8(s.rgba[i * 4 + 2]) << 16) | (u8(s.rgba[i * 4 + 3]) << 24)) >>> 0, true);
  }
  return bytes;
}
// Kind 1: column-major matrix (T * R * S) plus RGBA, 20 float32s.
function encodeMatrices(s, revision, id, out) {
  const n = s.n, idPad = (id.length + 3) & ~3;
  const total = 24 + idPad + n * 80;
  const bytes = out && out.length === total ? out : new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  const at = frameHeader(bytes, view, 1, revision, n, id);
  const f = new Float32Array(bytes.buffer, at, n * 20);
  for (let i = 0; i < n; i++) {
    const x = s.qx[i], y = s.qy[i], z = s.qz[i], w = s.qw[i];
    const norm = 1 / Math.sqrt(x * x + y * y + z * z + w * w);
    const qx = x * norm, qy = y * norm, qz = z * norm, qw = w * norm;
    const xx = qx * qx, yy = qy * qy, zz = qz * qz, xy = qx * qy, xz = qx * qz, yz = qy * qz, wx = qw * qx, wy = qw * qy, wz = qw * qz;
    const o = i * 20, sx = s.sx[i], sy = s.sy[i], sz = s.sz[i];
    f[o] = (1 - 2 * (yy + zz)) * sx; f[o + 1] = 2 * (xy + wz) * sx; f[o + 2] = 2 * (xz - wy) * sx; f[o + 3] = 0;
    f[o + 4] = 2 * (xy - wz) * sy; f[o + 5] = (1 - 2 * (xx + zz)) * sy; f[o + 6] = 2 * (yz + wx) * sy; f[o + 7] = 0;
    f[o + 8] = 2 * (xz + wy) * sz; f[o + 9] = 2 * (yz - wx) * sz; f[o + 10] = (1 - 2 * (xx + yy)) * sz; f[o + 11] = 0;
    f[o + 12] = s.px[i]; f[o + 13] = s.py[i]; f[o + 14] = s.pz[i]; f[o + 15] = 1;
    // Colors are what the 8-bit stream would carry, so both modes tint identically.
    f[o + 16] = u8(s.rgba[i * 4]) / 255; f[o + 17] = u8(s.rgba[i * 4 + 1]) / 255; f[o + 18] = u8(s.rgba[i * 4 + 2]) / 255; f[o + 19] = u8(s.rgba[i * 4 + 3]) / 255;
  }
  return bytes;
}
// simulate fills s with frame k of the motion (60 Hz): float32 TRS for every instance.
function simulate(s, k) {
  const t = k / 60, n = s.n, cols = 250;
  for (let i = 0; i < n; i++) {
    const c = i % cols, r = (i / cols) | 0;
    s.px[i] = (c - cols / 2) * 0.4 + 0.6 * Math.sin(t * 1.3 + i * 0.37);
    s.pz[i] = (r - 100) * 0.4 + 0.6 * Math.cos(t * 0.9 + i * 0.21);
    s.py[i] = 0.5 + 0.4 * Math.sin(t * 2 + i * 0.11);
    const yaw = t * 0.8 + i, tilt = 0.4 * Math.sin(t + i * 0.3);
    const cy = Math.cos(yaw / 2), sy = Math.sin(yaw / 2), cx = Math.cos(tilt / 2), sx = Math.sin(tilt / 2);
    // q = qYaw(Y) * qTilt(X)
    s.qx[i] = cy * sx; s.qy[i] = sy * cx; s.qz[i] = -sy * sx; s.qw[i] = cy * cx;
    const m = 0.24 + 0.1 * ((i % 7) / 7);
    s.sx[i] = m; s.sy[i] = m * 1.3; s.sz[i] = m;
    const hue = ((i * 0.6180339887) % 1) * 6, f = hue - Math.floor(hue), band = Math.floor(hue);
    const rgb = [[1, f, 0], [1 - f, 1, 0], [0, 1, f], [0, 1 - f, 1], [f, 0, 1], [1, 0, 1 - f]][band % 6];
    s.rgba[i * 4] = 0.25 + 0.75 * rgb[0]; s.rgba[i * 4 + 1] = 0.25 + 0.75 * rgb[1]; s.rgba[i * 4 + 2] = 0.25 + 0.75 * rgb[2]; s.rgba[i * 4 + 3] = 1;
  }
}
// snapState rounds one field group of s through the quantizer and back, so a
// float-stream run isolates that group's share of the image error.
function snapState(s, what) {
  const n = s.n, hv = new Float32Array(1), hb = new Uint32Array(hv.buffer);
  const fromHalf = h => { const e = (h >> 10) & 31, m = h & 1023, sg = (h & 0x8000) ? -1 : 1; return e === 0 ? sg * m * 5.960464477539063e-8 : sg * (1 + m / 1024) * Math.pow(2, e - 15); };
  if (what === 'pos') {
    for (const p of [s.px, s.py, s.pz]) {
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < n; i++) { if (p[i] < lo) lo = p[i]; if (p[i] > hi) hi = p[i]; }
      const origin = f32Down(lo), step = f32Up((hi - origin) / 65535);
      for (let i = 0; i < n; i++) { const l = Math.min(65535, Math.max(0, Math.floor((p[i] - origin) / step + 0.5))); p[i] = origin + l * step; }
    }
  } else if (what === 'rot') {
    const K = 0.7071067811865476, S = 2 / 1023 * K;
    for (let i = 0; i < n; i++) {
      const w = packQuat(s.qx[i], s.qy[i], s.qz[i], s.qw[i]), idx = w & 3, a = [0, 0, 0, 0];
      let sum = 0, slot = 0;
      for (let k = 0; k < 4; k++) { if (k === idx) continue; const v = ((w >>> (2 + slot * 10)) & 1023) * S - K; a[k] = v; sum += v * v; slot++; }
      a[idx] = Math.sqrt(Math.max(0, 1 - sum));
      s.qx[i] = a[0]; s.qy[i] = a[1]; s.qz[i] = a[2]; s.qw[i] = a[3];
    }
  } else if (what === 'scale') {
    for (let i = 0; i < n; i++) { s.sx[i] = fromHalf(toHalf(s.sx[i])); s.sy[i] = fromHalf(toHalf(s.sy[i])); s.sz[i] = fromHalf(toHalf(s.sz[i])); }
  }
}
function newState(n) { return { n, px: new Float32Array(n), py: new Float32Array(n), pz: new Float32Array(n), qx: new Float32Array(n), qy: new Float32Array(n),
  qz: new Float32Array(n), qw: new Float32Array(n), sx: new Float32Array(n), sy: new Float32Array(n), sz: new Float32Array(n), rgba: new Float32Array(n * 4) }; }

// ---- preflight: the JS encoder equals the Go encoder ------------------------
{
  const out = execFileSync('go', ['run', './client/js/testdata/instance-stream-go-writer-fixture'], { cwd: repo, encoding: 'utf8', env: { ...process.env, GOWORK: 'off' } });
  const fixture = JSON.parse(out).find(e => e.name === 'quantized-trs');
  const s = newState(fixture.inputs.length);
  fixture.inputs.forEach((inst, i) => {
    s.px[i] = inst.Position[0]; s.py[i] = inst.Position[1]; s.pz[i] = inst.Position[2];
    [s.qx[i], s.qy[i], s.qz[i], s.qw[i]] = inst.Rotation; [s.sx[i], s.sy[i], s.sz[i]] = inst.Scale; s.rgba.set(inst.Color, i * 4);
  });
  const mine = Buffer.from(encodeQuantized(s, 4, 'swarm')).toString('base64');
  if (mine !== fixture.bytes) throw new Error('JS quantized encoder differs from the Go encoder:\n' + mine + '\n' + fixture.bytes);
  console.error('preflight: JS quantized encoder matches the Go encoder byte for byte');
}

// ---- page side --------------------------------------------------------------

async function runMode(browser, mode) {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const consoleErrors = [];
  page.on('pageerror', e => consoleErrors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') consoleErrors.push(m.type() + ': ' + m.text().slice(0, 300)); });
  await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html',
    body: '<!doctype html><html><body style="margin:0;background:#000"><canvas id="c" width="1920" height="1080" style="width:1920px;height:1080px"></canvas><canvas id="o" width="1920" height="1080" style="display:none"></canvas></body></html>' }));
  await page.goto('http://localhost/');
  for (const name of ['host-compat.js', 'bootstrap.js', 'bootstrap-feature-scene3d.js', 'bootstrap-feature-scene3d-compute.js', 'bootstrap-feature-scene3d-webgpu.js', 'bootstrap-feature-scene3d-instance-stream.js']) {
    await page.addScriptTag({ path: builtFile(name) });
  }
  try {
    await page.waitForFunction(() => window.__gosx_scene3d_api && window.__gosx_scene3d_instance_stream_apply, null, { timeout: 20000 });
  } catch (error) {
    const have = await page.evaluate(() => Object.keys(window).filter(k => k.startsWith('__gosx')).slice(0, 80));
    throw new Error('runtime did not publish its globals; page errors: ' + JSON.stringify(consoleErrors) + '; present: ' + JSON.stringify(have));
  }
  const helpers = [f32Up, f32Down, toHalf, packQuat, u8, frameHeader, encodeQuantized, encodeMatrices, simulate, snapState, newState].map(f => f.toString()).join('\n');
  await page.evaluate(`window.__bench = {}; (function(){ var halfView = new Float32Array(1), halfBits = new Uint32Array(halfView.buffer); ${helpers}
    window.__bench.encodeQuantized = encodeQuantized; window.__bench.encodeMatrices = encodeMatrices; window.__bench.simulate = simulate; window.__bench.snapState = snapState; window.__bench.newState = newState; })();`);
  if (option('diag')) await page.evaluate('window.__benchDiag = true');
  const result = await page.evaluate(runInPage, { mode, n: instances, frames, warmup, present, capture: CAPTURE_FRAMES });
  result.consoleErrors = consoleErrors.slice(0, 20);
  const dir = path.join(outDir, mode);
  fs.mkdirSync(dir, { recursive: true });
  for (const [k, b64] of Object.entries(result.captured || {})) {
    const px = Buffer.from(b64, 'base64'); // RGBA, 1920x1080
    const rgb = Buffer.alloc(1920 * 1080 * 3);
    for (let i = 0, j = 0; i < px.length; i += 4, j += 3) { rgb[j] = px[i]; rgb[j + 1] = px[i + 1]; rgb[j + 2] = px[i + 2]; }
    fs.writeFileSync(path.join(dir, `frame-${k}.ppm`), Buffer.concat([Buffer.from('P6\n1920 1080\n255\n'), rgb]));
  }
  delete result.captured;
  await context.close();
  return result;
}

// Runs in the page.
async function runInPage({ mode, n, frames, warmup, present, capture }) {
  const api = window.__gosx_scene3d_api;
  const W = 1920, H = 1080, ID = 'swarm';
  if (!(await window.__gosx_scene3d_webgpu_probe_ready())) return { error: 'WebGPU probe failed: ' + JSON.stringify(window.__gosx_scene3d_webgpu_probe().error) };
  const device = window.__gosx_scene3d_webgpu_probe().device;
  const errors = [];
  device.addEventListener('uncapturederror', e => errors.push(String(e.error && e.error.message || e.error).slice(0, 300)));
  const adapterInfo = window.__gosx_scene3d_webgpu_probe().adapter?.info || null;
  const stat = v => { const a = v.slice().sort((x, y) => x - y); const at = q => a[Math.min(a.length - 1, Math.floor(a.length * q))]; return a.length ? { n: a.length, mean: a.reduce((p, c) => p + c, 0) / a.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: a[a.length - 1] } : null; };
  const wait = ms => new Promise(r => setTimeout(r, ms));

  const state = api.createSceneState({ scene: { instancedMeshes: [{ id: ID, count: n, kind: 'box', width: 1, height: 1, depth: 1,
    materialKind: 'standard', roughness: 0.6, transforms: new Float32Array(16 * n), castShadow: false }] } }, { tier: 'full' });
  const lights = [{ id: 'sun', kind: 'directional', directionX: 0.3, directionY: -1, directionZ: -0.4, intensity: 1.4, color: '#ffffff', castShadow: false }];
  const camera = { x: 0, y: 52, z: 46, rotationX: -0.85, rotationY: 0, fov: 50, near: 0.1, far: 400 };
  const viewport = { cssWidth: W, cssHeight: H, width: W, height: H };
  const sim = window.__bench.newState(n);
  let bytes = null, revision = 0;
  const encode = mode === 'quantized' ? window.__bench.encodeQuantized : window.__bench.encodeMatrices;
  const snap = mode.startsWith('snap-') ? mode.slice(5) : '';

  function buildBundle() {
    const bundle = api.createSceneRenderBundle(W, H, '#101820', camera, [], [], [], [], lights, {}, 0.4, [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false);
    bundle.lights = lights;
    bundle.gpuDriven = { occlusion: false, shadowCulling: true };
    return bundle;
  }
  function stream(k) {
    const t0 = performance.now();
    window.__bench.simulate(sim, k);
    if (snap) window.__bench.snapState(sim, snap);
    const t1 = performance.now();
    revision += 1;
    bytes = encode(sim, revision, ID, bytes);
    const t2 = performance.now();
    const applied = window.__gosx_scene3d_instance_stream_apply(state, bytes, () => {}, null);
    const t3 = performance.now();
    if (!applied.applied) throw new Error('apply failed: ' + JSON.stringify(applied));
    return { sim: t1 - t0, encode: t2 - t1, apply: t3 - t2 };
  }
  if (window.__benchDiag) { const mk = api.createSceneGPUDrivenHost; api.createSceneGPUDrivenHost = function(...a) { const h = mk.apply(this, a); window.__host = h; return h; }; }
  function makeRenderer(canvas, offscreen) {
    if (offscreen) {
      const st = { format: navigator.gpu.getPreferredCanvasFormat(), texture: null };
      const fake = { canvas, configure(c) { st.format = c.format || st.format; if (st.texture) st.texture.destroy();
        st.texture = device.createTexture({ size: [canvas.width, canvas.height, 1], format: st.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.TEXTURE_BINDING }); },
        getCurrentTexture() { return st.texture; }, unconfigure() {} };
      const real = canvas.getContext.bind(canvas);
      canvas.getContext = kind => (kind === 'webgpu' ? fake : real(kind));
      const backend = api.sceneBackendRegistry.select({ webgpu: true, preferWebGPU: true, webgl: false });
      return { target: backend.create(canvas, { background: '#101820' }, { tier: 'full' }), st };
    }
    const backend = api.sceneBackendRegistry.select({ webgpu: true, preferWebGPU: true, webgl: false });
    return { target: backend.create(canvas, { background: '#101820' }, { tier: 'full' }), st: null };
  }
  // warm renders until the GPU-driven host owns the batch: its pipelines compile
  // asynchronously, and until they settle the frame takes the classic path.
  async function warm(target, k) {
    for (let tries = 0; tries < 600; tries++) {
      stream(k);
      const status = target.render(buildBundle(), viewport, { sceneTime: k / 60, nowMS: 1000 + tries * 16, active: true });
      await wait(30);
      const st = document.body.__gosxScene3DWebGPUStats || {};
      if (status === 'submitted' && st.gpuDrivenActive === true) return 'submitted';
    }
    const st = document.body.__gosxScene3DWebGPUStats || {};
    return 'gpu-driven never became active: ' + st.gpuDrivenReason;
  }

  // ---- phase 1: paced timing on the presented canvas ----
  const timing = { sim: [], encode: [], apply: [], plan: [], render: [], gpu: [], raf: [], wire: [], upload: [] };
  var gpuActive = null; const inactiveFrames = [], expansionTrace = [];
  let stats = null, quantizedActive = null, instanceBufferBytes = null, recordBytes = null, gpuReason = null, cpuExpansions = 0;
  {
    const { target } = makeRenderer(document.getElementById(present ? 'c' : 'o'), !present);
    device.pushErrorScope('validation');
    const warmed = await warm(target, 0);
    if (warmed !== 'submitted') return { error: warmed };
    const expansionsBefore = window.__gosx_scene3d_quantized_cpu_expansions || 0;
    if (window.__benchDiag) {
      // Name the first readers of the CPU expansion: wrap the planner's accessor hook.
      const attach = window.__gosx_scene3d_quantized_attach; window.__readerStacks = [];
      const src = state.instancedMeshes[0], sd = Object.getOwnPropertyDescriptor(src, 'transforms');
      if (sd && sd.get) Object.defineProperty(src, 'transforms', { ...sd, get() { window.__readerStacks.push('SOURCE ' + new Error().stack); return sd.get.call(this); } });
      window.__gosx_scene3d_quantized_attach = entry => { attach(entry); const d = Object.getOwnPropertyDescriptor(entry, 'transforms');
        Object.defineProperty(entry, 'transforms', { ...d, get() { if (window.__readerStacks.length < 3) window.__readerStacks.push(new Error().stack + ' owns=' + (window.__host && window.__host.owns(this)) + ' stats=' + JSON.stringify(window.__host && window.__host.stats())); return d.get.call(this); } }); };
    }
    let last = null, seenGPU = new Set(), due = 0, stepped = 0;
    const total = warmup + frames, period = 1000 / 60;
    while (stepped < total) {
      const stamp = await new Promise(r => requestAnimationFrame(r));
      // Step at 60 Hz: the page's rAF may run faster than the display this Chrome reports.
      if (due === 0) due = stamp;
      if (stamp + 0.5 < due) continue;
      due += period;
      if (stamp > due + 2 * period) due = stamp + period;
      const f = stepped++;
      const k = f + 1;
      const s = stream(k);
      const t0 = performance.now();
      const bundle = buildBundle();
      const t1 = performance.now();
      const status = target.render(bundle, viewport, { sceneTime: k / 60, nowMS: stamp, active: true });
      const t2 = performance.now();
      if (f >= warmup) {
        if (last !== null) timing.raf.push(stamp - last);
        timing.sim.push(s.sim); timing.encode.push(s.encode); timing.apply.push(s.apply); timing.plan.push(t1 - t0); timing.render.push(t2 - t1);
        timing.wire.push(bytes.length);
        const st = document.body.__gosxScene3DWebGPUStats || {};
        timing.upload.push(st.gpuDrivenUploadedBytes || 0);
        if (st.gpuDrivenActive !== true) inactiveFrames.push(f + ':' + st.gpuDrivenReason);
        expansionTrace.push(window.__gosx_scene3d_quantized_cpu_expansions || 0);
        const ft = typeof target.getFrameTiming === 'function' ? target.getFrameTiming() : null;
        if (ft && ft.status === 'measured' && typeof ft.gpuMS === 'number' && !seenGPU.has(ft.gpuMS + ':' + (ft.frame ?? f))) { seenGPU.add(ft.gpuMS + ':' + (ft.frame ?? f)); timing.gpu.push(ft.gpuMS); }
        if (status !== 'submitted') errors.push('frame ' + k + ' status ' + status);
      }
      last = stamp;
    }
    await device.queue.onSubmittedWorkDone();
    stats = document.body.__gosxScene3DWebGPUStats || {};
    quantizedActive = stats.gpuDrivenQuantized; instanceBufferBytes = stats.gpuDrivenInstanceBufferBytes; recordBytes = stats.gpuDrivenInstanceRecordBytes;
    gpuReason = stats.gpuDrivenReason; var gpuActive = stats.gpuDrivenActive; cpuExpansions = (window.__gosx_scene3d_quantized_cpu_expansions || 0) - expansionsBefore;
    const popped = await device.popErrorScope();
    if (popped) errors.push('scope: ' + popped.message.slice(0, 300));
    if (target.dispose) target.dispose();
  }

  // ---- phase 2: offscreen captures of frames k and k+1, k+2 ----
  const captured = {};
  {
    const { target, st } = makeRenderer(document.getElementById('o'), true);
    device.pushErrorScope('validation');
    for (const k of capture) {
      let status = 'pending';
      for (let tries = 0; tries < 600; tries++) {
        stream(k);
        status = target.render(buildBundle(), viewport, { sceneTime: k / 60, nowMS: 5000 + k * 16 + tries, active: true });
        await wait(30);
        if (status === 'submitted' && tries >= 4) break;
      }
      if (status !== 'submitted') return { error: 'capture frame stayed ' + status };
      await device.queue.onSubmittedWorkDone();
      const rowBytes = W * 4, padded = Math.ceil(rowBytes / 256) * 256;
      const buffer = device.createBuffer({ size: padded * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const enc = device.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: st.texture }, { buffer, bytesPerRow: padded }, [W, H, 1]);
      device.queue.submit([enc.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const mapped = new Uint8Array(buffer.getMappedRange());
      const px = new Uint8Array(W * H * 4), swap = st.format.startsWith('bgra');
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const from = y * padded + x * 4, to = (y * W + x) * 4;
        px[to] = mapped[from + (swap ? 2 : 0)]; px[to + 1] = mapped[from + 1]; px[to + 2] = mapped[from + (swap ? 0 : 2)]; px[to + 3] = 255;
      }
      buffer.unmap(); buffer.destroy();
      let binary = '';
      for (let i = 0; i < px.length; i += 0x8000) binary += String.fromCharCode.apply(null, px.subarray(i, i + 0x8000));
      captured[k] = btoa(binary);
    }
    const popped = await device.popErrorScope();
    if (popped) errors.push('capture scope: ' + popped.message.slice(0, 300));
    if (target.dispose) target.dispose();
  }

  return {
    mode, instances: n, frames, adapter: adapterInfo ? { vendor: adapterInfo.vendor, architecture: adapterInfo.architecture, description: adapterInfo.description } : null,
    ua: navigator.userAgent, present,
    wireBytesPerFrame: stat(timing.wire), uploadBytesPerFrame: stat(timing.upload),
    gpuInstanceBufferBytes: instanceBufferBytes, gpuRecordBytes: recordBytes, gpuDrivenQuantized: quantizedActive, gpuDrivenReason: gpuReason, gpuDrivenActive: gpuActive, cpuExpansionsDuringPacedPhase: cpuExpansions,
    ms: { sim: stat(timing.sim), encode: stat(timing.encode), apply: stat(timing.apply), plan: stat(timing.plan), render: stat(timing.render), gpuFrame: stat(timing.gpu), raf: stat(timing.raf) },
    framesOver40ms: timing.raf.filter(v => v > 40).length, rafIntervals: timing.raf.length,
    inactiveFrames: inactiveFrames.slice(0, 10), inactiveFrameCount: inactiveFrames.length, expansionTrace: expansionTrace.slice(0, 12),
    validationErrors: errors, readerStacks: window.__expandStacks || null, captured,
  };
}

// ---- main -------------------------------------------------------------------
const endpoint = option('endpoint') || (process.env.GPU_CHROME_STATE ? fs.readFileSync(path.join(process.env.GPU_CHROME_STATE, 'endpoint'), 'utf8').trim() : '');
if (!endpoint) throw new Error('no DevTools endpoint (or endpoint=local): run through gpu-chrome.sh run, or pass endpoint=URL');
fs.mkdirSync(outDir, { recursive: true });
const browser = endpoint === 'local'
  // Smoke mode: a local headless Chrome. It has no real GPU; use it only to debug the script.
  ? await chromium.launch({ executablePath: process.env.SCENE3D_BROWSER || undefined, headless: true, args: ['--enable-unsafe-webgpu'] })
  : await chromium.connectOverCDP(endpoint);
const results = {};
try {
  // Alternate-order pairs would remove drift, but one pair per mode keeps the run short; the order is float first.
  for (const mode of (option('modes') || 'float,quantized').split(',')) {
    console.error(`running ${mode}...`);
    results[mode] = await runMode(browser, mode);
    if (results[mode].error) throw new Error(`${mode}: ${results[mode].error}`);
  }
} finally {
  await browser.close().catch(() => {});
}
fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results, null, 2));
