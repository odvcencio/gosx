import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ts = createRequire(import.meta.url)("../runtime/node_modules/typescript");
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "runtime", "scene3d");
const sandbox: Record<string, unknown> = {
  console, Math, JSON, Number, Object, Array, String, Boolean, BigInt,
  Float32Array, Float64Array, Uint32Array, Uint8Array, Int32Array, ArrayBuffer, DataView,
  Map, Set, Error, RangeError, TypeError,
  GPUBufferUsage: { STORAGE: 128, COPY_DST: 8, COPY_SRC: 4, UNIFORM: 64 },
};
sandbox.window = sandbox;
sandbox.globalThis = sandbox;
const context = vm.createContext(sandbox);
for (const name of ["bvh-refit.ts", "gpu-bvh-wgpu.ts"]) {
  const source = fs.readFileSync(path.join(root, name), "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
  vm.runInContext(js, context, { filename: name });
}

interface Triangle { v0: number[]; v1: number[]; v2: number[]; materialIndex: number; objectIndex: number }
interface Pack { nodes: Float32Array; triIndices: Uint32Array; triangles: Float32Array; nodeCount: number; triCount: number; [key: string]: unknown }
interface Write { buffer: { size: number; label: string }; offset: number; bytes: Uint8Array }
interface Device { queue: { writeBuffer(buffer: Write["buffer"], offset: number, data: ArrayBuffer | ArrayBufferView, dataOffset?: number, size?: number): void }; createBuffer(desc: { label?: string; size: number }): Write["buffer"] }
interface Handle { getPack(): Pack; getBuffers(): Record<string, Write["buffer"]>; refitDirty(ids: readonly number[] | Uint32Array): number; update(pack: Pack): void; dispose(): void }

function triangles(seed: number, count: number): Triangle[] {
  let state = seed >>> 0;
  const random = (): number => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 0x100000000; };
  return Array.from({ length: count }, (_, id) => {
    const center = [random() * 60 - 30, random() * 60 - 30, random() * 60 - 30];
    const axis = Math.floor(random() * 3);
    const sign = random() < 0.5 ? -1 : 1;
    const a = [0, 0, 0], b = [0, 0, 0];
    a[axis] = sign * (0.2 + random()); b[(axis + 1) % 3] = 0.2 + random();
    const vertex = (u: number[], v: number[]): number[] => center.map((x, i) => x + u[i]! + v[i]!);
    return { v0: center, v1: vertex(a, [0, 0, 0]), v2: vertex([0, 0, 0], b), materialIndex: id % 3, objectIndex: 1000 + id };
  });
}

function expectedBounds(pack: Pack) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let id = 0; id < pack.triCount; id++) {
    for (let c = 0; c < 3; c++) {
      const t = id * 12 + c;
      const v0 = pack.triangles[t]!;
      const v1 = Math.fround(v0 + pack.triangles[t + 4]!);
      const v2 = Math.fround(v0 + pack.triangles[t + 8]!);
      lo[c] = Math.min(lo[c]!, v0, v1, v2);
      hi[c] = Math.max(hi[c]!, v0, v1, v2);
    }
  }
  return { min: lo, max: hi };
}

test("dirty GPU BVH refits match full refits and write only sparse changed byte ranges", () => {
  const api = (sandbox as { __gosx_scene3d_bvh_wgpu_api?: { buildFromTriangles(input: Triangle[], materials?: object[], opts?: { maxLeafSize?: number }): Pack; refitFromTriangles(pack: Pack, triangles: Float32Array): Pack; upload(device: Device, pack: Pack): Handle } }).__gosx_scene3d_bvh_wgpu_api;
  if (!api) throw new Error("BVH WebGPU API was not installed");
  const input = triangles(0x51a7, 137);
  const material = [{ baseColor: [0.4, 0.6, 0.8] }, { roughness: 0.3 }, { metalness: 0.7 }];
  const topology = api.buildFromTriangles(input, material, { maxLeafSize: 2 });
  const initial = api.refitFromTriangles(topology, topology.triangles);
  assert.ok(initial.nodeCount > 100);
  const writes: Write[] = [];
  let bufferId = 0;
  const device: Device = {
    queue: { writeBuffer(buffer, offset, data, dataOffset = 0, size) {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data, dataOffset, size ?? data.byteLength - dataOffset) : new Uint8Array(data.buffer, data.byteOffset + dataOffset, size ?? data.byteLength - dataOffset);
      writes.push({ buffer, offset, bytes: bytes.slice() });
    } },
    createBuffer(desc) { return { size: desc.size, label: desc.label ?? `buf-${++bufferId}` }; },
  };
  const handle = api.upload(device, initial);
  const originalBuffers = handle.getBuffers();
  const mutable = handle.getPack();
  const metadata = new Uint32Array(mutable.triangles.buffer);
  const metadataBefore = Array.from({ length: mutable.triCount }, (_, id) => [metadata[id * 12 + 3], metadata[id * 12 + 7], metadata[id * 12 + 11]]);
  const testOneSide = (id: number, iteration: number): void => {
    const o = id * 12;
    mutable.triangles[o] = mutable.triangles[o]! + (iteration % 2 ? -130 : 115);
    mutable.triangles[o + 1] = mutable.triangles[o + 1]! + (iteration % 2 ? 95 : -105);
    mutable.triangles[o + 2] = mutable.triangles[o + 2]! + (iteration % 2 ? 80 : -90);
    const full = api.refitFromTriangles(topology, mutable.triangles);
    writes.length = 0;
    const bytes = handle.refitDirty([id, id]);
    assert.ok(bytes > 0 && bytes < mutable.nodes.byteLength + mutable.triangles.byteLength);
    const ranges = writes.filter(write => write.buffer === originalBuffers.nodes || write.buffer === originalBuffers.triangles);
    assert.ok(ranges.length > 0);
    for (const write of ranges) assert.ok(write.offset >= 0 && write.offset + write.bytes.byteLength <= write.buffer.size);
    assert.ok(ranges.every(write => write.buffer !== originalBuffers.nodes || write.bytes.byteLength < mutable.nodes.byteLength));
    assert.equal(handle.getBuffers().nodes, originalBuffers.nodes, "refit does not reallocate buffers");
    assert.deepEqual(Array.from(mutable.nodes), Array.from(full.nodes));
    assert.deepEqual(Array.from(mutable.triangles), Array.from(full.triangles));
    const exact = expectedBounds(mutable);
    assert.deepEqual(exact.min, Array.from(mutable.worldMin as number[]));
    assert.deepEqual(exact.max, Array.from(mutable.worldMax as number[]));
    assert.equal(mutable.digestHex, full.digestHex);
    assert.equal(bytes, writes.reduce((n, w) => n + w.bytes.byteLength, 0));
    const triWrites = writes.filter(w => w.buffer === originalBuffers.triangles);
    assert.equal(triWrites.length, 1);
    assert.equal(triWrites[0]!.offset, id * 48);
    assert.deepEqual(triWrites[0]!.bytes, new Uint8Array(mutable.triangles.buffer, o * 4, 48));
    assert.deepEqual(Array.from({ length: mutable.triCount }, (_, tri) => [metadata[tri * 12 + 3], metadata[tri * 12 + 7], metadata[tri * 12 + 11]]), metadataBefore);
  };
  testOneSide(mutable.triIndices[0]!, 0);
  testOneSide(mutable.triIndices[mutable.triIndices.length - 1]!, 1);
  for (let iteration = 2; iteration < 7; iteration++) testOneSide(mutable.triIndices[(iteration * 17) % mutable.triIndices.length]!, iteration);
  writes.length = 0;
  assert.equal(handle.refitDirty([]), 0);
  assert.equal(writes.length, 0);
  const replacementInput = triangles(0x9b21, 137);
  const replacement = api.refitFromTriangles(topology, api.buildFromTriangles(replacementInput, material).triangles);
  handle.update(replacement);
  assert.deepEqual(Array.from(handle.getPack().nodes), Array.from(replacement.nodes));
  assert.equal(handle.getBuffers().nodes, originalBuffers.nodes, "same-size update swaps pack without reallocating");
  const next = handle.getPack();
  next.triangles[0] = -200;
  assert.ok(handle.refitDirty([0]) > 0);
  assert.equal(next.nodes[0], -200);
  handle.dispose();
  assert.equal(handle.refitDirty([0]), 0);
});
