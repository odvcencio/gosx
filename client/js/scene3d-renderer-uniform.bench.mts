// Per-frame renderer CPU for a mostly static scene: about 120 mesh draws (58 plain
// meshes, 62 skinned figures of which 22 animate), in the fake-device WebGPU harness (no GPU).
//
//   node client/js/scene3d-renderer-uniform.bench.mts [--objects 120] [--moving 22] [--frames 300]
//
// It times renderer.render() only. The bundle is rebuilt each frame from fresh
// object records, the way the mount hands one over, but that build is outside
// the timer. Reports median and p95 ms per frame and the bytes and calls the
// fake queue received per frame. Node's JIT and the fake device make absolute
// numbers differ from a browser: compare runs on the same machine.
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import crypto from 'node:crypto';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const H = require(path.join(here, 'runtime-test-harness.ts'));

function arg(name: string, fallback: string) {
  const index = process.argv.indexOf('--' + name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
const count = Number(arg('objects', '58'));
const moving = Number(arg('moving', '2'));
const skinnedCount = Number(arg('skinned', '62'));
const athletes = Number(arg('athletes', '22'));
const jointCount = Number(arg('joints', '50'));
const digest = process.argv.includes('--digest');
const frames = Number(arg('frames', '300'));
const warmup = 40;

// Every queue.writeBuffer, with the dataOffset and size arguments applied, so the bytes the GPU
// would hold can be replayed. The fake device ignores those two arguments.
const writes: { buffer: { size: number }; offset: number; bytes: Uint8Array }[] = [];
const h = await H.createBoardWebGPUHarness({ fresh: true, verboseTelemetry: false,
  configureDevice(device: any) {
    const write = device.queue.writeBuffer.bind(device.queue);
    device.queue.writeBuffer = (buffer: { size: number }, offset: number, data: any, dataOffset?: number, size?: number) => {
      if (data && data.buffer) {
        const el = data.BYTES_PER_ELEMENT || 1, start = data.byteOffset + (dataOffset || 0) * el, len = size === undefined ? data.byteLength - (dataOffset || 0) * el : size * el;
        writes.push({ buffer, offset, bytes: new Uint8Array(data.buffer.slice(start, start + len)) });
      }
      return write(buffer, offset, data, dataOffset, size);
    };
  } });
const mirrors = new Map(); let replayed = 0, passesSeen = 0;
// sha1 of every uniform and storage buffer's replayed bytes plus every dynamic offset and draw count since the last call.
function frameDigest() {
  for (; replayed < writes.length; replayed++) {
    const w = writes[replayed];
    let m = mirrors.get(w.buffer); if (!m) mirrors.set(w.buffer, m = new Uint8Array(w.buffer.size));
    m.set(w.bytes, w.offset);
  }
  const hash = crypto.createHash('sha1');
  h.fake.state.buffers.forEach((b: { usage: number; destroyed?: boolean }, i: number) => { const m = mirrors.get(b); if (m && !b.destroyed && (b.usage & 0xc0)) { hash.update(String(i)); hash.update(m); } });
  for (const pass of h.fake.state.renderPasses.slice(passesSeen)) {
    hash.update(JSON.stringify(pass.bindGroups.map((r: { slot: number; dynamicOffsets?: number[] }) => [r.slot, r.dynamicOffsets || null])));
    hash.update(JSON.stringify([pass.draws.length, pass.drawIndexeds.length, pass.vertexBuffers.length]));
  }
  passesSeen = h.fake.state.renderPasses.length;
  return hash.digest('hex').slice(0, 16);
}
const digests = [];
const api = h.env.context.__gosx_scene3d_api;
const materials = Array.from({ length: 6 }, (_, i) => ({ id: 'm' + i, color: ['#8de1ff', '#c8b27a', '#ff8844', '#44ff88', '#aa44ff', '#eeeeee'][i], roughness: 0.3 + i * 0.1, metalness: 0.1 }));
function cubeVertices() {
  const faces = [[[0,0,1],[1,0,0],[0,1,0]],[[0,0,-1],[-1,0,0],[0,1,0]],[[1,0,0],[0,0,-1],[0,1,0]],[[-1,0,0],[0,0,1],[0,1,0]],[[0,1,0],[1,0,0],[0,0,-1]],[[0,-1,0],[1,0,0],[0,0,1]]];
  const positions = [], normals = [], uvs = [], tangents = [];
  for (const [n, u, v] of faces) for (const [a, b] of [[-1,-1],[1,-1],[1,1],[-1,-1],[1,1],[-1,1]]) {
    for (let k = 0; k < 3; k++) positions.push(n[k] * .5 + u[k] * a * .5 + v[k] * b * .5);
    normals.push(...n); uvs.push((a + 1) / 2, (b + 1) / 2); tangents.push(...u, 1);
  }
  return { count: 36, positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), tangents: new Float32Array(tangents), immutable: true, revision: 0 };
}
const shared = cubeVertices();
function spec(i: number, tick: number) {
  const mover = i < moving;
  return { id: 'o' + i, kind: 'mesh', vertices: shared,
    x: (i % 12) * 1.5 + (mover ? Math.sin(tick * 0.1 + i) : 0), y: mover ? Math.cos(tick * 0.1 + i) : 0, z: -Math.floor(i / 12) * 1.5,
    material: 'm' + (i % 6), wireframe: false, castShadow: i % 4 === 0, receiveShadow: true };
}
// One scene state for the whole run, as the mount keeps; only the movers' positions are edited in place.
const state = api.createSceneState({ scene: { materials, objects: Array.from({ length: count }, (_, i) => spec(i, 0)) } }, { tier: 'full' });
function bundleAt(tick: number) {
  const withMaterials = api.sceneStateObjectsWithMaterials(state);
  for (let i = 0; i < moving; i++) { const o = withMaterials[i], p = spec(i, tick); o.x = p.x; o.y = p.y; }
  const bundle = api.createSceneRenderBundle(1280, 720, '#000000', { x: 8, y: 6, z: 20, fov: 60, near: 0.05, far: 128 },
    withMaterials, [], [], [], [], {}, 0, [], [], [], [], [], 0, false, { retainedGeometry: true });
  for (const o of skinnedObjects(tick)) bundle.meshObjects.push(o);
  bundle.lights = [{ kind: 'directional', directionX: -1, directionY: -2, directionZ: -1, intensity: 1, castShadow: true, color: '#fff' }];
  return bundle;
}
function skinnedVertices() {
  const v = cubeVertices(), n = v.count;
  const joints = new Float32Array(n * 4), weights = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) { joints[i * 4] = i % jointCount; joints[i * 4 + 1] = (i + 1) % jointCount; weights[i * 4] = 0.7; weights[i * 4 + 1] = 0.3; }
  return { ...v, joints, weights };
}
const skinVerts = skinnedVertices();
const rigs = Array.from({ length: skinnedCount }, (_, i) => ({ owner: { id: 'rig' + i }, skin: null as { jointMatrices: Float32Array } | null, joints: new Float32Array(jointCount * 16), model: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, i * 1.1 - 30, 0, -40, 1]) }));
function poseRig(rig: (typeof rigs)[number], i: number, tick: number) {
  const a = tick * 0.05 + i;
  for (let j = 0; j < jointCount; j++) {
    const o = j * 16, c = Math.cos(a + j * 0.1), s = Math.sin(a + j * 0.1);
    rig.joints.set([c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, j * 0.02, 0, 0, 1], o);
  }
  rig.model[12] = i * 1.1 - 30 + Math.sin(tick * 0.1 + i) * 0.5;
}
rigs.forEach((rig, i) => { poseRig(rig, i, 0); rig.skin = { jointMatrices: rig.joints }; });
function skinnedObjects(tick: number) {
  return rigs.map((rig, i) => {
    if (i < athletes) poseRig(rig, i, tick); // athletes animate; the rest hold their pose
    return { id: 'rig' + i, kind: 'gltf-mesh', materialIndex: i % 6, vertexOffset: 0, vertexCount: skinVerts.count, viewCulled: false, shadowCulled: false,
      depthCenter: 20, directVertices: true, retainedGeometry: true, geometryRevision: 0, castShadow: i < athletes, receiveShadow: true,
      modelMatrix: Float32Array.from(rig.model), skin: rig.skin, vertices: skinVerts, resourceOwner: rig.owner };
  });
}
function median(v: number[]) { const s = v.slice().sort((a, b) => a - b); return s[s.length >> 1]; }
const times = [];
let writes0 = 0, bytes0 = 0;
let wCalls = 0, wBytes = 0;
for (let tick = 0; tick < frames + warmup; tick++) {
  const bundle = bundleAt(tick);
  const calls0 = h.fake.state.writeBufferCalls.length;
  const t0 = performance.now();
  h.renderer.render(bundle, { width: 1280, height: 720 }, { nowMS: tick * 16, active: true });
  const dt = performance.now() - t0;
  await H.flushAsyncWork();
  if (digest) digests.push(frameDigest());
  if (tick >= warmup) {
    times.push(dt);
    const calls = h.fake.state.writeBufferCalls.slice(calls0);
    wCalls += calls.length; wBytes += calls.reduce((s: number, c: { data?: ArrayBufferView }) => s + (c.data && c.data.byteLength || 0), 0);
  }
}
if (process.argv.includes('--writes') ) { const last = h.fake.state.writeBufferCalls.slice(-Number(arg('writes', '45'))); for (const c of last) console.log('write', c.buffer && c.buffer.size, 'off', c.offset, 'bytes', c.data && c.data.byteLength, c.buffer && c.buffer.label); }
times.sort((a, b) => a - b);
console.log(`objects ${count} moving ${moving} frames ${frames}: render median ${median(times).toFixed(3)} ms p95 ${times[Math.floor(times.length * 0.95)].toFixed(3)} ms; writeBuffer per frame ${(wCalls / frames).toFixed(1)} calls ${(wBytes / frames).toFixed(0)} bytes`);
if (digest) { const out = arg('digest-out', ''); if (out) fs.writeFileSync(out, digests.join('\n') + '\n'); else console.log('digest', digests.length, crypto.createHash('sha1').update(digests.join()).digest('hex')); }
h.renderer.dispose();
