"use strict";

// Uniform reuse on the WebGPU renderer. A scene of mostly static meshes and a few moving ones is
// rendered for a run of frames against the recording fake device. Each frame, the bytes the GPU
// would hold are replayed from the queue writes and checked against values computed here, so the
// renderer's reuse and write merging cannot change what a draw reads:
//   - skinned bone matrices equal model * joint, computed with the earlier sceneNumber arithmetic;
//   - each retained object's model matrix sits in its material-frame slot;
//   - each shadow caster's slot holds light * model;
//   - a frame in which nothing moved writes no per-object bytes.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createBoardWebGPUHarness, flushAsyncWork } = require("./runtime-test-harness.ts");

const JOINTS = 5, PLAIN = 40, RIGS = 6, MOVERS = 3;
const identity = () => Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
const sceneNumber = (v: unknown, fallback: number) => { const n = Number(v); return Number.isFinite(n) ? n : fallback; };

// The multiply the renderer used before the fast path, element by element through sceneNumber.
function referenceBones(model: ArrayLike<number>, joints: Float32Array, count: number) {
  const out = new Float32Array(count * 16);
  for (let j = 0; j < count; j++) {
    const a = model, b = joints, bo = j * 16, oo = j * 16;
    for (let col = 0; col < 4; col++) {
      const bi = bo + col * 4;
      const b0 = sceneNumber(b[bi], col === 0 ? 1 : 0), b1 = sceneNumber(b[bi + 1], col === 1 ? 1 : 0), b2 = sceneNumber(b[bi + 2], col === 2 ? 1 : 0), b3 = sceneNumber(b[bi + 3], col === 3 ? 1 : 0);
      out[oo + col * 4] = sceneNumber(a[0], 1) * b0 + sceneNumber(a[4], 0) * b1 + sceneNumber(a[8], 0) * b2 + sceneNumber(a[12], 0) * b3;
      out[oo + col * 4 + 1] = sceneNumber(a[1], 0) * b0 + sceneNumber(a[5], 1) * b1 + sceneNumber(a[9], 0) * b2 + sceneNumber(a[13], 0) * b3;
      out[oo + col * 4 + 2] = sceneNumber(a[2], 0) * b0 + sceneNumber(a[6], 0) * b1 + sceneNumber(a[10], 1) * b2 + sceneNumber(a[14], 0) * b3;
      out[oo + col * 4 + 3] = sceneNumber(a[3], 0) * b0 + sceneNumber(a[7], 0) * b1 + sceneNumber(a[11], 0) * b2 + sceneNumber(a[15], 1) * b3;
    }
  }
  return out;
}
function multiply(a: ArrayLike<number>, b: ArrayLike<number>) {
  const out = new Float64Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; out[c * 4 + r] = s; }
  return out;
}

function geometry() {
  const positions = [-0.2, 0, 0.2, 0.2, 0, 0.2, 0, 0.6, 0];
  return { count: 3, immutable: true, revision: 0, positions: new Float32Array(positions), normals: new Float32Array(9).fill(0.5), uvs: new Float32Array(6),
    tangents: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1), joints: new Float32Array(12), weights: Float32Array.of(1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0) };
}

async function setup() {
  const writes: { buffer: { size: number }; offset: number; bytes: Uint8Array }[] = [];
  const h = await createBoardWebGPUHarness({ fresh: true, verboseTelemetry: false,
    configureDevice(device: any) {
      const write = device.queue.writeBuffer.bind(device.queue);
      device.queue.writeBuffer = (buffer: { size: number }, offset: number, data: any, dataOffset?: number, size?: number) => {
        const unit = data.BYTES_PER_ELEMENT || 1, start = data.byteOffset + (dataOffset || 0) * unit, length = size === undefined ? data.byteLength - (dataOffset || 0) * unit : size * unit;
        writes.push({ buffer, offset, bytes: new Uint8Array(data.buffer.slice(start, start + length)) });
        return write(buffer, offset, data, dataOffset, size);
      };
    } });
  const mirrors = new Map();
  let replayed = 0;
  const replay = () => {
    for (; replayed < writes.length; replayed++) {
      const w = writes[replayed];
      let m = mirrors.get(w.buffer); if (!m) mirrors.set(w.buffer, m = new Uint8Array(w.buffer.size));
      m.set(w.bytes, w.offset);
    }
  };
  const geom = geometry();
  const owners = Array.from({ length: PLAIN + RIGS }, (_, i) => ({ id: "owner" + i }));
  const skins: { jointMatrices: Float32Array; _gosxWGPUElioBoneData?: Float32Array; _gosxWGPUElioSkinBoneBuffer?: object }[] = Array.from({ length: RIGS }, () => ({ jointMatrices: new Float32Array(JOINTS * 16) }));
  const state = { tick: 0 };
  function model(i: number, tick: number) {
    const m = identity(); m[12] = i * 0.7; m[13] = i < MOVERS ? Math.sin(tick * 0.3 + i) : 0; m[14] = -2;
    if (i % 7 === 3) { m[0] = -1; } // a mirrored object, so the reflected check has both answers
    return m;
  }
  function pose(rig: number, tick: number) {
    for (let j = 0; j < JOINTS; j++) { const c = Math.cos(tick * 0.2 + j), s = Math.sin(tick * 0.2 + j); skins[rig].jointMatrices.set([c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, j * 0.1, 0, 0, 1], j * 16); }
  }
  for (let r = 0; r < RIGS; r++) pose(r, 0);
  function bundle(tick: number) {
    const meshObjects = [];
    for (let i = 0; i < PLAIN; i++) meshObjects.push({ id: "m" + i, kind: "mesh", materialIndex: 0, vertexOffset: 0, vertexCount: 3, viewCulled: false, depthCenter: 5, directVertices: true,
      retainedGeometry: true, geometryRevision: 0, castShadow: i % 3 === 0, receiveShadow: true, modelMatrix: model(i, tick), skin: null, vertices: geom, resourceOwner: owners[i] });
    for (let r = 0; r < RIGS; r++) {
      if (r < MOVERS) pose(r, tick);
      meshObjects.push({ id: "r" + r, kind: "gltf-mesh", materialIndex: 0, vertexOffset: 0, vertexCount: 3, viewCulled: false, depthCenter: 5, directVertices: true,
        retainedGeometry: true, geometryRevision: 0, castShadow: false, receiveShadow: true, modelMatrix: model(PLAIN + r, r < MOVERS ? tick : 0), skin: skins[r], vertices: geom, resourceOwner: owners[PLAIN + r] });
    }
    return { camera: { x: 0, y: 2, z: 12, fov: 60, near: 0.05, far: 200 }, environment: {}, materials: [{ kind: "standard", color: "#88ccff" }], meshObjects, objects: [],
      lights: [{ kind: "directional", directionX: -1, directionY: -2, directionZ: -1, intensity: 1, castShadow: true, color: "#fff" }],
      worldPositions: new Float32Array(0), worldColors: new Float32Array(0), worldMeshPositions: new Float32Array(0), worldMeshNormals: new Float32Array(0) };
  }
  async function frame(tick: number) {
    const before = writes.length;
    const b = bundle(tick);
    for (let attempt = 0; attempt < 20 && h.renderer.render(b, { width: 64, height: 64 }, { nowMS: tick * 16, active: true }) === "pending"; attempt++) await flushAsyncWork();
    await flushAsyncWork();
    replay();
    return { bundle: b, writes: writes.slice(before) };
  }
  return { h, frame, mirrors, state, skins, model };
}

const floats = (bytes: Uint8Array, offset: number, n: number) => new Float32Array(bytes.buffer.slice(bytes.byteOffset + offset, bytes.byteOffset + offset + n * 4));
const close = (a: Float32Array, b: ArrayLike<number>) => a.every((v, i) => Math.abs(v - b[i]) < 1e-5);

test("skinned bone matrices equal the earlier element-by-element multiply, bit for bit, across moving and static frames", async () => {
  const t = await setup();
  try {
    for (let tick = 0; tick < 10; tick++) {
      const f = await t.frame(tick);
      for (let r = 0; r < RIGS; r++) {
        const skin = t.skins[r], data = skin._gosxWGPUElioBoneData;
        if (!data) throw new Error("rig " + r + " has no bone data");
        const expected = referenceBones(f.bundle.meshObjects[PLAIN + r].modelMatrix, skin.jointMatrices, JOINTS);
        assert.deepEqual(Array.from(data), Array.from(expected), `frame ${tick} rig ${r} (${r < MOVERS ? "moving" : "static"})`);
        const buffer = skin._gosxWGPUElioSkinBoneBuffer;
        assert.deepEqual(Array.from(floats(t.mirrors.get(buffer), 0, JOINTS * 16)), Array.from(expected), `frame ${tick} rig ${r} uploaded`);
      }
    }
  } finally { t.h.renderer.dispose(); }
});

test("each retained object's model matrix is at its material-frame slot, and each shadow caster slot holds light * model", async () => {
  const t = await setup();
  try {
    for (let tick = 0; tick < 8; tick++) {
      const f = await t.frame(tick), objects = f.bundle.meshObjects;
      const slotted = [...t.mirrors.values()].filter(m => m.length >= (objects.length + 1) * 256);
      const frameBuffer = slotted.find(m => objects.every((o, k) => close(floats(m, (k + 1) * 256, 16), o.modelMatrix)));
      assert.ok(frameBuffer, `frame ${tick}: a uniform buffer holds every model matrix at slot k+1`);
      const arena = slotted.find(m => m !== frameBuffer && floats(m, 0, 16).some(v => v !== 0));
      assert.ok(arena, "the shadow arena holds the light matrix in its first slot");
      const light = floats(arena, 0, 16), casters = objects.filter(o => o.castShadow && !o.skin);
      casters.forEach((o, k) => assert.ok(close(floats(arena, (k + 1) * 256, 16), multiply(light, o.modelMatrix)), `frame ${tick}: caster ${o.id} slot`));
    }
  } finally { t.h.renderer.dispose(); }
});

test("a frame in which nothing moves writes no per-object matrix bytes; a frame with movers writes fewer calls than movers and casters", async () => {
  const t = await setup();
  try {
    for (let tick = 0; tick < 4; tick++) await t.frame(0); // same inputs every frame
    const still = await t.frame(0);
    const perObject = still.writes.filter(w => w.buffer.size >= 256 * 8);
    assert.equal(perObject.length, 0, "no slot of the material frame or the shadow arena is rewritten");
    assert.equal(still.writes.filter(w => w.bytes.byteLength === JOINTS * 64).length, 0, "no bone matrices are re-uploaded");
    const moved = await t.frame(7);
    const slotWrites = moved.writes.filter(w => w.buffer.size >= 256 * 8);
    const casters = moved.bundle.meshObjects.filter(o => o.castShadow && !o.skin).length;
    assert.ok(slotWrites.length >= 1 && slotWrites.length < MOVERS + casters, `got ${slotWrites.length} slot writes for ${MOVERS} movers and ${casters} casters`);
  } finally { t.h.renderer.dispose(); }
});
