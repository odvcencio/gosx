// EXT_meshopt_compression decoding. The fixtures are gltfpack 0.22 output for
// the generated sphere in testdata/blender-ktx2: cmp.glb is compressed, ref.glb
// is the same asset without compression (both written with -noq so the bytes
// are comparable), and out_cc.glb uses the octahedral normal filter.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript");
const fixtures = path.join(__dirname, "testdata", "meshopt");
const assetBuild = path.join(__dirname, "testdata", "blender-meshopt");
const transpile = (file: string) => ts.transpileModule(fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", file), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const meshoptSource = transpile("asset-meshopt.ts");
const { sceneGLTFFiles } = require("./scene3d-test-source.ts");
const gltfSource = sceneGLTFFiles.map((file: string) => transpile(file)).join("\n");
const sceneMathSource = fs.readFileSync(path.join(__dirname, "bootstrap-src", "11-scene-math.ts"), "utf8");

function meshopt() {
  const window: Context = {};
  vm.runInNewContext(meshoptSource, { window, Uint8Array, Uint32Array, DataView, Math, Error, Object });
  return window.__gosx_scene3d_asset_ext.meshopt;
}

interface MeshoptView {
  byteOffset?: number;
  byteLength: number;
  extensions?: { EXT_meshopt_compression: { byteOffset?: number; byteLength: number; byteStride: number; count: number; mode: string; filter?: string } };
}

function load(name: string) {
  const data = fs.readFileSync(path.join(fixtures, name));
  const jsonLength = data.readUInt32LE(12);
  return { data, json: JSON.parse(data.subarray(20, 20 + jsonLength).toString()), binary: 20 + jsonLength + 8 };
}

function decodeView(glb: ReturnType<typeof load>, index: number) {
  const ext = glb.json.bufferViews[index].extensions.EXT_meshopt_compression;
  const source = new Uint8Array(glb.data.buffer, glb.data.byteOffset + glb.binary + (ext.byteOffset || 0), ext.byteLength);
  return meshopt().decode(ext.count, ext.byteStride, source, ext.mode, ext.filter);
}

function plainView(glb: ReturnType<typeof load>, index: number) {
  const view = glb.json.bufferViews[index];
  const start = glb.data.byteOffset + glb.binary + (view.byteOffset || 0);
  return new Uint8Array(glb.data.buffer.slice(start, start + view.byteLength));
}

const normalizeTriangle = (arr: Uint16Array, i: number) => {
  const t = [arr[i], arr[i + 1], arr[i + 2]];
  const m = t.indexOf(Math.min(...t));
  return [t[m], t[(m + 1) % 3], t[(m + 2) % 3]].join(",");
};

test("vertex attribute views decode to the exact uncompressed bytes", () => {
  const compressed = load("cmp.glb");
  const reference = load("ref.glb");
  let checked = 0;
  compressed.json.bufferViews.forEach((view: MeshoptView, i: number) => {
    const ext = view.extensions && view.extensions.EXT_meshopt_compression;
    if (!ext || ext.mode !== "ATTRIBUTES") return;
    assert.deepEqual(Array.from(decodeView(compressed, i)), Array.from(plainView(reference, i)), "bufferView " + i);
    checked++;
  });
  assert.equal(checked, 3, "positions, normals and uvs");
});

test("the triangle index codec decodes every triangle, rotated at most", () => {
  const compressed = load("cmp.glb");
  const reference = load("ref.glb");
  const index = compressed.json.bufferViews.findIndex((v: MeshoptView) => v.extensions && v.extensions.EXT_meshopt_compression.mode === "TRIANGLES");
  const ext = compressed.json.bufferViews[index].extensions.EXT_meshopt_compression;
  assert.equal(ext.count, 4608);
  const got = new Uint16Array(decodeView(compressed, index).buffer);
  const want = new Uint16Array(plainView(reference, index).buffer);
  assert.equal(got.length, want.length);
  for (let i = 0; i < got.length; i += 3) {
    assert.equal(normalizeTriangle(got, i), normalizeTriangle(want, i), "triangle " + i / 3);
  }
});

test("the octahedral filter restores unit normals close to the source", () => {
  const compressed = load("out_cc.glb");
  const reference = load("refq.glb"); // the same asset quantized without compression
  const index = compressed.json.bufferViews.findIndex((v: MeshoptView) => v.extensions && v.extensions.EXT_meshopt_compression.filter === "OCTAHEDRAL");
  const decoded = new Int8Array(decodeView(compressed, index).buffer);
  const normalView = reference.json.accessors[reference.json.meshes[0].primitives[0].attributes.NORMAL].bufferView;
  const plain = new Int8Array(plainView(reference, normalView).buffer);
  const want = Float32Array.from(plain, (x) => x / 127); // int8 normals, four bytes per vertex
  // gltfpack orders vertices differently with and without the filter, so match
  // each decoded normal to the nearest source normal instead of by index.
  let worst = 0;
  for (let v = 0; v < 825; v++) {
    const n = [decoded[v * 4] / 127, decoded[v * 4 + 1] / 127, decoded[v * 4 + 2] / 127];
    const length = Math.hypot(...n);
    assert.ok(Math.abs(length - 1) < 0.02, "vertex " + v + " length " + length);
    let best = Infinity;
    for (let u = 0; u < 825; u++) {
      best = Math.min(best, Math.max(Math.abs(n[0] - want[u * 4]), Math.abs(n[1] - want[u * 4 + 1]), Math.abs(n[2] - want[u * 4 + 2])));
    }
    worst = Math.max(worst, best);
  }
  assert.ok(worst < 0.04, "worst distance to a source normal " + worst);
});

test("malformed input fails with a named error", () => {
  const api = meshopt();
  assert.throws(() => api.validate("3", 4, "ATTRIBUTES"), /invalid count/);
  assert.throws(() => api.validate(3, "4", "ATTRIBUTES"), /invalid byteStride/);
  assert.throws(() => api.validate(3, 7, "ATTRIBUTES"), /multiple of 4/);
  assert.throws(() => api.validate(4, 2, "TRIANGLES"), /multiple of 3/);
  assert.throws(() => api.decode(4, 12, new Uint8Array(40), "ATTRIBUTES", "NONE"), /bad vertex buffer header/);
  assert.throws(() => api.decode(3, 2, new Uint8Array(40), "TRIANGLES", "NONE"), /bad index buffer header/);
  assert.throws(() => api.decode(4, 6, new Uint8Array(40), "ATTRIBUTES", "NONE"), /multiple of 4/);
  assert.throws(() => api.decode(4, 12, new Uint8Array(40), "UNKNOWN_MODE", "NONE"), /unknown mode/);
});

interface LoadedVertices { indices: Uint32Array; positions: Float32Array; uvs: Float32Array }

// The whole loader: the same asset, compressed and plain, extracts the same mesh.
function loader() {
  const window = { location: { href: "https://example.test/" } };
  const fetch = async (url: string) => {
    const name = path.basename(new URL(url).pathname);
    const bytes = fs.readFileSync(path.join(name.startsWith("asset-") ? assetBuild : fixtures, name.replace(/^asset-/, "")));
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  };
  const console = { warn: () => {}, error: () => {}, log: () => {} };
  class FakeBlob { declare type: string | undefined; constructor(parts: BlobPart[], opts?: BlobPropertyBag) { this.type = opts && opts.type; } }
  const urlWithBlob = new Proxy(URL, {});
  urlWithBlob.createObjectURL = () => "blob:image";
  const factory = new Function("window", "loadManifest", "console", "URL", "fetch", "Blob",
    sceneMathSource + "\n" + meshoptSource + "\n" + gltfSource + "\nreturn { sceneLoadGLTFModel };");
  return factory(window, () => null, console, urlWithBlob, fetch, FakeBlob);
}

test("the loader reads a meshopt-compressed GLB as the uncompressed mesh", async () => {
  const compressed = await loader().sceneLoadGLTFModel("https://example.test/cmp.glb");
  const plain = await loader().sceneLoadGLTFModel("https://example.test/ref.glb");
  const a = compressed.objects[0].vertices, b = plain.objects[0].vertices;
  assert.equal(a.count, b.count);
  assert.equal(a.count, 825);
  assert.ok(a.indices && a.indices.length === 4608, "preserved indexed geometry keeps all 4608 indices");
  assert.ok(b.indices && b.indices.length === 4608);
  // The index codec may rotate a triangle, so compare triangles as sorted corner lists.
  const triangles = (v: LoadedVertices) => {
    const out = [];
    for (let t = 0; t < v.indices.length; t += 3) {
      const corners = [0, 1, 2].map((k) => {
        const idx = v.indices[t + k];
        return [
          ...Array.from(v.positions.slice(idx * 3, idx * 3 + 3)),
          ...Array.from(v.uvs.slice(idx * 2, idx * 2 + 2)),
        ].join(",");
      });
      out.push(corners.sort().join("|"));
    }
    return out.sort();
  };
  assert.deepEqual(triangles(a), triangles(b));
});

test("the loader supports a quantized, filtered GLB", async () => {
  const scene = await loader().sceneLoadGLTFModel("https://example.test/out_cc.glb");
  assert.equal(scene.objects[0].vertices.count, 825);
  assert.equal(scene.objects[0].vertices.indices.length, 4608);
  for (const n of scene.objects[0].vertices.normals) assert.ok(Math.abs(n) <= 1.0001);
});

// The same loader reading what `gosx assets build --meshopt` writes (the Go
// encoders, regenerated with go test ./assetpipe -run Meshopt -update-meshopt-fixture).
test("the loader reads a GLB written by the Go meshopt encoder as the uncompressed build", async () => {
  const packed = await loader().sceneLoadGLTFModel("https://example.test/asset-packed.glb");
  const plain = await loader().sceneLoadGLTFModel("https://example.test/asset-plain.glb");
  const a = packed.objects[0].vertices, b = plain.objects[0].vertices;
  assert.equal(a.count, b.count);
  assert.equal(a.count, 825);
  assert.equal(a.indices.length, 4608);
  const triangles = (v: LoadedVertices) => {
    const out = [];
    for (let t = 0; t < v.indices.length; t += 3) {
      const corners = [0, 1, 2].map((k) => {
        const idx = v.indices[t + k];
        return [
          ...Array.from(v.positions.slice(idx * 3, idx * 3 + 3)),
          ...Array.from(v.uvs.slice(idx * 2, idx * 2 + 2)),
        ].map((x) => x.toFixed(5)).join(",");
      });
      out.push(corners.sort().join("|"));
    }
    return out.sort();
  };
  assert.deepEqual(triangles(a), triangles(b));
});

test("decoding is fast enough to run at load time", () => {
  const glb = load("cmp.glb");
  const index = glb.json.bufferViews.findIndex((v: MeshoptView) => v.extensions && v.extensions.EXT_meshopt_compression.mode === "ATTRIBUTES");
  const start = performance.now();
  for (let i = 0; i < 200; i++) decodeView(glb, index);
  const perDecode = (performance.now() - start) / 200;
  // 825 vertices of 12 bytes. The bound is loose; it catches a quadratic mistake, not a regression of a few percent.
  assert.ok(perDecode < 5, "one view took " + perDecode.toFixed(3) + " ms");
});

// --- Regression vectors produced by the reference meshoptimizer encoder ---

type FakeWorkerSelf = {
  postMessage: (msg: unknown) => void;
  onmessage?: (event: { data: unknown }) => void;
};
type FakeWorkerInstance = {
  url: string;
  self: FakeWorkerSelf;
  onmessage?: (event: { data: unknown }) => void;
  held?: unknown;
  terminated: boolean;
  postMessage: (msg: unknown) => void;
  releaseHeld: () => void;
  terminate: () => void;
};
type FakeWorkerControl = { hold?: boolean; instances?: FakeWorkerInstance[] };
type FakeGltfWorkerAPI = {
  decodeMeshoptBatch: (tasks: { count: number; byteStride: number; bytes: Uint8Array; mode: string }[]) => Promise<{ decoded: Uint8Array[]; usedWorker: boolean }>;
  decodeGLB: (arrayBuffer: ArrayBuffer, options: { keepInput: boolean }) => Promise<{ usedWorker: boolean; json: { asset: { version: string } } }>;
  dispose: () => void;
};

function fakeWorkerAPI(control: FakeWorkerControl = {}): FakeGltfWorkerAPI {
  const blobs: FakeBlob[] = [];
  class FakeBlob {
    parts: string[];
    type: string | undefined;
    constructor(parts: string[], opts?: { type?: string }) { this.parts = parts; this.type = opts?.type; blobs.push(this); }
  }
  class FakeWorker {
    url: string;
    self: FakeWorkerSelf;
    onmessage?: (event: { data: unknown }) => void;
    held?: unknown;
    terminated = false;
    constructor(url: string) {
      this.url = url;
      const worker = this;
      const self = {
        postMessage(msg: unknown) {
          if (worker.onmessage) worker.onmessage({ data: msg });
        },
      };
      this.self = self;
      (control.instances = control.instances || []).push(this);
      const ctx = vm.createContext({ self, console, Uint8Array, Uint32Array, DataView, Math, Error, JSON, TextDecoder });
      vm.runInContext(blobs[blobs.length - 1].parts[0], ctx);
    }
    postMessage(msg: unknown) {
      if (control.hold) { this.held = msg; return; }
      this.self.onmessage!({ data: msg });
    }
    releaseHeld() {
      if (this.held) this.self.onmessage!({ data: this.held });
    }
    terminate() { this.terminated = true; }
  }
  const window = {
    Worker: FakeWorker,
    Blob: FakeBlob,
    URL: { createObjectURL: () => "blob:worker", revokeObjectURL: () => {} },
  };
  new Function("window", transpile("asset-meshopt.ts"))(window);
  new Function("window", transpile("gltf-decode-worker.ts") + "\n" + gltfSource)(window);
  return (window as unknown as { __gosx_scene3d_gltf_worker: FakeGltfWorkerAPI }).__gosx_scene3d_gltf_worker;
}

const V1_CASES = [
  {
    name: "single vertex, all lanes zero-coded",
    count: 1, stride: 4,
    encoded: [161, 170, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7, 8, 9, 10, 0],
    expected: () => [7, 8, 9, 10],
  },
  {
    name: "sixteen identical vertices",
    count: 16, stride: 4,
    encoded: [161, 170, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 7, 8, 9, 10, 0],
    expected: () => Array.from({ length: 16 }, () => [7, 8, 9, 10]).flat(),
  },
  {
    name: "mixed packed widths in one block",
    count: 16, stride: 4,
    encoded: [161, 214, 1, 42, 170, 170, 170, 2, 4, 68, 68, 68, 68, 68, 68, 68, 0, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    expected: () => Array.from({ length: 16 }, (_, i) => [0, i, i * 2, i * 8]).flat(),
  },
  {
    name: "three vertices, literal lanes",
    count: 3, stride: 4,
    encoded: [161, 255, 0, 13, 18, 0, 252, 249, 0, 5, 6, 0, 10, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 0],
    expected: () => [1, 2, 3, 4, 250, 128, 0, 9, 3, 3, 3, 3],
  },
  {
    name: "sixteen stride-12 vertices, 1-bit packed lanes",
    count: 16, stride: 12,
    encoded: [161, 85, 85, 85, 2, 14, 238, 238, 238, 238, 238, 238, 238, 2, 14, 238, 238, 238, 238, 238, 238, 238, 2, 14, 238, 238, 238, 238, 238, 238, 238, 2, 14, 238, 238, 238, 238, 238, 238, 238, 2, 14, 238, 238, 238, 238, 238, 238, 238, 2, 14, 238, 238, 238, 238, 238, 238, 238, 2, 14, 238, 238, 238, 238, 238, 238, 238, 2, 14, 238, 238, 238, 238, 238, 238, 238, 2, 14, 238, 238, 238, 238, 238, 238, 238, 2, 14, 238, 238, 238, 238, 238, 238, 238, 2, 14, 238, 238, 238, 238, 238, 238, 238, 2, 14, 238, 238, 238, 238, 238, 238, 238, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 13, 26, 39, 52, 65, 78, 91, 104, 117, 130, 143, 0, 0, 0],
    expected: () => Array.from({ length: 16 * 12 }, (_, k) => ((k / 12 | 0) * 7 + (k % 12) * 13) % 251),
  },
];

test("version-1 vertex blocks decode through the control-byte layout (inline and worker)", async () => {
  const inline = meshopt();
  const worker = fakeWorkerAPI();
  for (const c of V1_CASES) {
    const source = Uint8Array.from(c.encoded);
    assert.deepEqual(Array.from(inline.decode(c.count, c.stride, source, "ATTRIBUTES", "NONE")), c.expected(), c.name + " (inline)");
    const res = await worker.decodeMeshoptBatch([{ count: c.count, byteStride: c.stride, bytes: source, mode: "ATTRIBUTES" }]);
    assert.equal(res.usedWorker, true, c.name);
    assert.deepEqual(Array.from(res.decoded[0]), c.expected(), c.name + " (worker)");
  }
  worker.dispose();
});

test("triangle restart codes reset the implicit vertex sequence (inline and worker)", async () => {
  // Reference-encoded [0,1,2] then a restart-coded [0,1,2] again.
  const encoded = Uint8Array.from([225, 240, 254, 0, 0, 118, 135, 86, 103, 120, 169, 134, 101, 137, 104, 152, 1, 105, 0, 0]);
  const want = [0, 1, 2, 0, 1, 2];
  const inline = meshopt().decode(6, 2, encoded, "TRIANGLES", "NONE");
  assert.deepEqual(Array.from(new Uint16Array(inline.buffer)), want, "inline");
  const worker = fakeWorkerAPI();
  const res = await worker.decodeMeshoptBatch([{ count: 6, byteStride: 2, bytes: encoded, mode: "TRIANGLES" }]);
  assert.deepEqual(Array.from(new Uint16Array(res.decoded[0].buffer)), want, "worker");
  worker.dispose();
});

test("index sequences use predictor selection and shifted deltas for both versions (inline and worker)", async () => {
  // Reference-encoded [0,1,51,2,49,1000]: predictors alternate.
  const payload = [209, 0, 4, 205, 1, 4, 7, 152, 31, 0, 0, 0, 0];
  const want = [0, 1, 51, 2, 49, 1000];
  const worker = fakeWorkerAPI();
  for (const header of [209, 208]) {
    const encoded = Uint8Array.from(payload);
    encoded[0] = header;
    const inline = meshopt().decode(6, 2, encoded, "INDICES", "NONE");
    assert.deepEqual(Array.from(new Uint16Array(inline.buffer)), want, "inline header " + header);
    const res = await worker.decodeMeshoptBatch([{ count: 6, byteStride: 2, bytes: encoded, mode: "INDICES" }]);
    assert.deepEqual(Array.from(new Uint16Array(res.decoded[0].buffer)), want, "worker header " + header);
  }
  worker.dispose();
});

test("disposing the glTF worker settles in-flight decodes and a later decode can start", async () => {
  const control = { hold: true, instances: [] };
  const worker = fakeWorkerAPI(control);
  const text = JSON.stringify({ asset: { version: "2.0" }, scenes: [{ nodes: [0] }], nodes: [{}] });
  const json = Buffer.from(text.padEnd(Math.ceil(text.length / 4) * 4));
  const bin = new Uint8Array([1, 2, 3, 4]);
  const total = 12 + 8 + json.length + 8 + bin.length;
  const glb = new Uint8Array(total);
  const dv = new DataView(glb.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, json.length, true);
  dv.setUint32(16, 0x4e4f534a, true);
  glb.set(json, 20);
  const binAt = 20 + json.length;
  dv.setUint32(binAt, bin.length, true);
  dv.setUint32(binAt + 4, 0x004e4942, true);
  glb.set(bin, binAt + 8);

  const pendingDecode = worker.decodeGLB(glb.buffer.slice(0), { keepInput: true });
  assert.equal(control.instances.length, 1, "the worker was created and holds the reply");
  worker.dispose();
  const settled = await pendingDecode;
  assert.equal(settled.usedWorker, false, "the retained input falls back inline after disposal");
  assert.equal(settled.json.asset.version, "2.0");

  control.hold = false;
  const second = await worker.decodeGLB(glb.buffer.slice(0), { keepInput: true });
  assert.equal(second.usedWorker, true, "a later decode starts a fresh worker");
  assert.equal(second.json.asset.version, "2.0");
  worker.dispose();
});

test("the shared codec factory rebuilds an identical decoder (the worker's single source)", () => {
  type Decode = (count: number, stride: number, source: Uint8Array, mode: string, filter: string) => Uint8Array;
  const api = meshopt() as unknown as { decode: Decode; factory?: () => { decode: Decode } };
  assert.equal(typeof api.factory, "function", "meshopt exposes the codec factory the worker serializes");
  const factory = api.factory as () => { decode: Decode };
  const rebuilt = new Function("return (" + factory.toString() + ")()")() as { decode: Decode };
  const c = V1_CASES[2];
  assert.deepEqual(Array.from(rebuilt.decode(c.count, c.stride, Uint8Array.from(c.encoded), "ATTRIBUTES", "NONE")), c.expected());
});

test("mode and filter combinations are rejected by the shared codec before decoding", () => {
  type Decode = (count: number, stride: number, source: Uint8Array, mode: string, filter: string) => Uint8Array;
  const api = meshopt() as unknown as { decode: Decode };
  const source = new Uint8Array(64);
  assert.throws(() => api.decode(3, 2, source, "TRIANGLES", "OCTAHEDRAL"), /filter.*ATTRIBUTES|OCTAHEDRAL.*only/);
  assert.throws(() => api.decode(3, 2, source, "INDICES", "EXPONENTIAL"), /filter.*ATTRIBUTES|EXPONENTIAL.*only/);
  assert.throws(() => api.decode(3, 6, source, "TRIANGLES", "NONE"), /index size|byteStride/);
});

test("oversized counts are rejected by the shared codec before allocation", () => {
  type Decode = (count: number, stride: number, source: Uint8Array, mode: string, filter: string) => Uint8Array;
  const api = meshopt() as unknown as { decode: Decode };
  assert.throws(() => api.decode(30000000, 12, new Uint8Array(64), "ATTRIBUTES", "NONE"), /decoded size|budget/);
});

test("worker task failures name the task instead of falling back silently", async () => {
  const worker = fakeWorkerAPI();
  await assert.rejects(
    worker.decodeMeshoptBatch([{ count: 3, byteStride: 2, bytes: new Uint8Array(32), mode: "UNKNOWN_MODE" }]),
    /tasks\[0\].*unknown mode/,
  );
  worker.dispose();
});
