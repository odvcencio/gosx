import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { FakeGPUCommandBuffer, FakeGPUCommandEncoder, FakeGPUComputePass } from "./runtime-test-harness.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript");
const {
  createBoardWebGPUHarness,
  flushAsyncWork,
  makeFakeGPUDevice,
  renderPreparedFrame,
} = require("./runtime-test-harness.ts");
const { runnerContext, testGraph } = require("./elio-graph-test-support.ts");

const transpile = (rel: string) => ts.transpileModule(
  fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", rel), "utf8"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

const meshoptSource = transpile("asset-meshopt.ts");
const assetExtSource = transpile("asset-ext.ts");
const workerSource = transpile("gltf-decode-worker.ts");
const { sceneGLTFFiles } = require("./scene3d-test-source.ts");
const gltfSource = sceneGLTFFiles.map((file: string) => transpile(file)).join("\n");
const sceneMathSource = fs.readFileSync(path.join(__dirname, "bootstrap-src", "11-scene-math.ts"), "utf8");

const GPUBufferUsageMock = {
  MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8,
  INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512,
};

function makeGltfContext(extraGlobals = {}) {
  const window: Context = { URL: globalThis.URL, Blob: globalThis.Blob, GPUBufferUsage: GPUBufferUsageMock, ...extraGlobals };
  const ctx = {
    window,
    self: window,
    globalThis: window,
    GPUBufferUsage: GPUBufferUsageMock,
    console,
    Math,
    Error,
    Object,
    Array,
    Map,
    WeakMap,
    Set,
    Promise,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int8Array,
    Int16Array,
    Int32Array,
    Float32Array,
    ArrayBuffer,
    DataView,
    TextDecoder,
    TextEncoder,
    URL: globalThis.URL,
    Blob: globalThis.Blob,
    Reflect,
    JSON,
    Number,
    isFinite,
    ...extraGlobals,
  };
  vm.runInNewContext(sceneMathSource, ctx);
  vm.runInNewContext(meshoptSource, ctx);
  vm.runInNewContext(assetExtSource, ctx);
  vm.runInNewContext(workerSource, ctx);
  vm.runInNewContext(gltfSource, ctx);
  return ctx;
}

function buildGLB(jsonObj: object, binBuffer: ArrayBuffer) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(jsonObj));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const jsonChunkLen = jsonBytes.length + jsonPad;
  const binLen = binBuffer ? binBuffer.byteLength : 0;
  const binPad = binLen ? (4 - (binLen % 4)) % 4 : 0;
  const binChunkLen = binLen + binPad;
  const totalLen = 12 + 8 + jsonChunkLen + (binLen ? 8 + binChunkLen : 0);
  const ab = new ArrayBuffer(totalLen);
  const view = new DataView(ab);
  const u8 = new Uint8Array(ab);
  view.setUint32(0, 0x46546C67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, totalLen, true);
  view.setUint32(12, jsonChunkLen, true);
  view.setUint32(16, 0x4E4F534A, true);
  u8.set(jsonBytes, 20);
  for (let i = 0; i < jsonPad; i++) u8[20 + jsonBytes.length + i] = 0x20;
  if (binLen) {
    const binOff = 20 + jsonChunkLen;
    view.setUint32(binOff, binChunkLen, true);
    view.setUint32(binOff + 4, 0x004E4942, true);
    u8.set(new Uint8Array(binBuffer), binOff + 8);
  }
  return ab;
}

function concatBytes(parts: ArrayBuffer[]) {
  let len = 0;
  for (const p of parts) len += p.byteLength;
  const out = new Uint8Array(len);
  let at = 0;
  for (const p of parts) {
    out.set(new Uint8Array(p), at);
    at += p.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Part A.1 & A.3 — Indexed preservation vs missing-normal flat split + COLOR_0
// ---------------------------------------------------------------------------

test("A.1/A.3: indexed primitives with NORMAL preserve Uint32Array indices & COLOR_0; missing NORMAL synthesizes flat normals", () => {
  const ctx = makeGltfContext();
  // Shared quad: 4 vertices, 6 indices (2 triangles).
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]);
  const nrm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]);
  const col = new Float32Array([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 1, 1, 1, 0.5]);
  const idx = new Uint16Array([0, 1, 2, 0, 2, 3]);
  const bin = concatBytes([pos.buffer, nrm.buffer, uv.buffer, col.buffer, idx.buffer]);

  const makeDoc = (withNormals: boolean) => ({
    asset: { version: "2.0" },
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
      { buffer: 0, byteOffset: 48, byteLength: nrm.byteLength },
      { buffer: 0, byteOffset: 96, byteLength: uv.byteLength },
      { buffer: 0, byteOffset: 128, byteLength: col.byteLength },
      { buffer: 0, byteOffset: 192, byteLength: idx.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: "VEC3" },
      { bufferView: 1, componentType: 5126, count: 4, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: 4, type: "VEC2" },
      { bufferView: 3, componentType: 5126, count: 4, type: "VEC4" },
      { bufferView: 4, componentType: 5123, count: 6, type: "SCALAR" },
    ],
    meshes: [{
      name: "quad",
      primitives: [{
        mode: 4,
        attributes: withNormals
          ? { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2, COLOR_0: 3 }
          : { POSITION: 0, TEXCOORD_0: 2, COLOR_0: 3 },
        indices: 4,
      }],
    }],
    nodes: [{ name: "n", mesh: 0, scale: [-1, 1, 1] }],
    scenes: [{ nodes: [0] }],
  });

  const indexedScene = vm.runInContext("gltfExtractScene", ctx)(makeDoc(true), bin.buffer);
  const vIndexed = indexedScene.objects[0].vertices;
  assert.equal(vIndexed.count, 4, "vertices stay unrolled-free (4 not 6)");
  assert.ok(vIndexed.indices instanceof Uint32Array, "Uint16 indices promoted to Uint32Array");
  assert.deepEqual(Array.from(vIndexed.indices), [0, 2, 1, 0, 3, 2], "negative-scale reflection flips index winding in place");
  assert.ok(vIndexed.colors instanceof Float32Array && vIndexed.colors.length === 16);
  assert.deepEqual(Array.from(vIndexed.colors.slice(12, 16)), [1, 1, 1, 0.5]);

  const flatScene = vm.runInContext("gltfExtractScene", ctx)(makeDoc(false), bin.buffer);
  const vFlat = flatScene.objects[0].vertices;
  assert.equal(vFlat.count, 6, "absent NORMAL expands corners so flat normals synthesize cleanly");
  assert.equal(vFlat.indices, undefined);
  assert.equal(vFlat.colors.length, 24, "COLOR_0 expands with flat-normal split");
});

// ---------------------------------------------------------------------------
// Part A.2 — True EXT_mesh_gpu_instancing batching
// ---------------------------------------------------------------------------

test("A.2: EXT_mesh_gpu_instancing extracts once into instancedMeshes & batched object; dynamic/skinned falls back", () => {
  const ctx = makeGltfContext();
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const nrm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const trs = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  const bin = concatBytes([pos.buffer, nrm.buffer, trs.buffer]);

  const doc = {
    asset: { version: "2.0" },
    extensionsUsed: ["EXT_mesh_gpu_instancing"],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
      { buffer: 0, byteOffset: pos.byteLength, byteLength: nrm.byteLength },
      { buffer: 0, byteOffset: pos.byteLength + nrm.byteLength, byteLength: trs.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: 4, type: "VEC3" },
    ],
    meshes: [{
      name: "tree",
      primitives: [{ mode: 4, attributes: { POSITION: 0, NORMAL: 1 } }],
    }],
    nodes: [{
      name: "forest",
      mesh: 0,
      translation: [10, 0, 0],
      extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 2 } } },
    }],
    scenes: [{ nodes: [0] }],
  };

  const scene = vm.runInContext("gltfExtractScene", ctx)(doc, bin.buffer);
  assert.equal(scene.objects.length, 1, "mesh extracted once as batched object, not duplicated 4x");
  assert.equal(scene.instancedMeshes.length, 1);
  assert.equal(scene.objects[0].instanced, true);
  assert.equal(scene.objects[0].instanceCount, 4);
  assert.ok(scene.objects[0].transforms instanceof Float32Array);
  assert.equal(scene.objects[0].transforms.length, 64);
  assert.equal(scene.objects[0].transforms[12], 11);
  assert.equal(scene.objects[0].transforms[16 + 12], 14);
  assert.equal(scene.objects[0].transforms[48 + 14], 12);

  const asset = ctx.window.__gosx_scene3d_gltf_api.gltfSceneToModelAsset(scene, "forest.glb");
  assert.equal(asset.instancedMeshes.length, 1, "gltfSceneToModelAsset forwards instancedMeshes");
});

// ---------------------------------------------------------------------------
// Part A.3 — asset-ext.ts COLOR_0 & WebGPU TEXCOORD_1 (retained/indexed/skinned)
// ---------------------------------------------------------------------------

test("A.3: asset-ext COLOR_0 and WebGPU TEXCOORD_1 support retained, indexed, and skinned meshes", () => {
  const ctx = makeGltfContext();
  const { uv1, color0, vertexLayout } = ctx.window.__gosx_scene3d_asset_ext;
  const fake = makeFakeGPUDevice();
  const mat = { occlusionTexCoord: 1, emissiveTexCoord: 1 };
  const mesh = {
    id: "hero-mesh",
    retainedGeometry: true,
    skin: { joints: [0] },
    vertices: {
      uvs1: new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]),
      colors: new Float32Array([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1]),
      indices: new Uint32Array([0, 1, 2]),
    },
  };

  // gpuWanted leaves a skinned mesh's maps on the first UV set, while gpuWantedForMesh
  // opts in. Its code ends in "c" for a mesh with vertex colors, skinned or not.
  assert.equal(uv1.gpuWanted({ ...mesh, vertices: { uvs1: mesh.vertices.uvs1 } }, mat), "");
  assert.equal(uv1.gpuWanted(mesh, mat), "c");
  assert.equal(uv1.gpuWantedForMesh(mesh, mat), "oe");
  assert.equal(color0.gpuWanted(mesh, mat), "c");

  const skinMods = uv1.gpuSkinnedModules(
    fake.device,
    "struct VIn {\n    @location(3) tangent: vec4f,\n};\n    out.uv = in.uv;\n",
    "struct FIn {\n    @location(5) @interpolate(flat) instanceColor: vec4f,\n};\nlet a = textureSample(occlusionTex, occlusionSamp, in.uv);",
    "o",
  );
  assert.ok(skinMods.vertex && skinMods.fragment);
  assert.equal(uv1.gpuSkinnedLayout.length, 7);

  const colorMods = color0.gpuModules(
    fake.device,
    "struct VIn {\n    @location(3) tangent: vec4f,\n};\n    out.uv = in.uv;\n",
    "struct FIn {\n    @location(5) @interpolate(flat) instanceColor: vec4f,\n};\nlet c = in.instanceColor;",
    true,
  );
  assert.ok(colorMods.vertex && colorMods.fragment);
  assert.equal(vertexLayout(true, true, true).length, 8);

  const enc = fake.device.createCommandEncoder();
  const pass = enc.beginRenderPass({ colorAttachments: [{ view: {} }] });
  const fakeIndexBuf = fake.device.createBuffer({ label: "idx", size: 12, usage: 16 });
  assert.equal(uv1.gpuDrawIndexed(fake.device, pass, mesh, fakeIndexBuf, 3, "uint32"), true);
  assert.equal(color0.gpuDrawIndexed(fake.device, pass, mesh, fakeIndexBuf, 3, "uint32"), true);
  pass.end();
  uv1.gpuDispose(fake.device);
  color0.gpuDispose(fake.device);
});

// ---------------------------------------------------------------------------
// Part A.4 — Complete Meshopt: INDICES (0xd0/0xd1), QUATERNION, vertex v1 (0xa1)
// ---------------------------------------------------------------------------

test("A.4: Meshopt decodes INDICES (0xd0 & 0xd1), QUATERNION filter, and vertex v1 (0xa1)", () => {
  const ctx = makeGltfContext();
  const m = ctx.window.__gosx_scene3d_asset_ext.meshopt;

  // 1) INDICES v0 (0xd0): deltas [0, +1, +1] -> [0, 1, 2]
  // Both versions reserve bit zero for predictor selection: zigzag(+1) << 1 = 4.
  const seqV0 = new Uint8Array([0xd0, 0x00, 0x04, 0x04, 0, 0, 0, 0]);
  const decV0 = new Uint16Array(m.decode(3, 2, seqV0, "INDICES", "NONE").buffer);
  assert.deepEqual(Array.from(decV0), [0, 1, 2]);

  // 2) INDICES v1 (0xd1): strip [0, 10, 1, 11] using 2 baselines:
  // v0: c=0, d=0 -> 0; v1: c=1, d=+10 (zz=20 -> (20<<1)|1 = 41);
  // v2: c=0, d=+1 (zz=2 -> 4); v3: c=1, d=+1 (zz=2 -> 5).
  const seqV1 = new Uint8Array([0xd1, 0x00, 41, 4, 5, 0, 0, 0, 0]);
  const decV1 = new Uint32Array(m.decode(4, 4, seqV1, "INDICES", "NONE").buffer);
  assert.deepEqual(Array.from(decV1), [0, 10, 1, 11]);

  // 3) Vertex v1 (0xa1) with 4-byte channel mode 2 (32-bit XOR) + identity block:
  // 1 vertex, stride 4, mode=32-bit XOR (channel byte = 0x02), one control byte and four zero group headers.
  const v1Stream = new Uint8Array(1 + 1 + 4 + 24);
  v1Stream[0] = 0xa1;
  // tail: last vertex = [0x11, 0x22, 0x33, 0x44] at len - 5 .. len - 1, channel mode = 0x02 at len - 1
  const tBase = v1Stream.length - 5;
  v1Stream[tBase] = 0x11;
  v1Stream[tBase + 1] = 0x22;
  v1Stream[tBase + 2] = 0x33;
  v1Stream[tBase + 3] = 0x44;
  v1Stream[tBase + 4] = 0x02;
  const v1Out = m.decode(1, 4, v1Stream, "ATTRIBUTES", "NONE");
  assert.deepEqual(Array.from(v1Out), [0x11, 0x22, 0x33, 0x44]);

  // 4) QUATERNION filter (stride 8) reconstructing identity quaternion (0, 0, 0, 1) -> qc = 3, w = 32767
  // Put zero components in a vertex v1 literal (or v0 zigzag zero) stream with stride 8.
  const qStream = new Uint8Array(1 + 8 * 1 + 32);
  qStream[0] = 0xa0;
  // All 8 column headers = 0 (all zeros delta from last)
  const qLast = qStream.length - 8;
  // last = [0, 0, 0, 32767 (0xff, 0x7f)]
  qStream[qLast + 6] = 0xff;
  qStream[qLast + 7] = 0x7f;
  const qOut = new Int16Array(m.decode(1, 8, qStream, "ATTRIBUTES", "QUATERNION").buffer);
  assert.deepEqual(Array.from(qOut), [0, 0, 0, 32767]);
});

// ---------------------------------------------------------------------------
// Part A.5 — Full Wave B PBR extensions + per-map KHR_texture_transform
// ---------------------------------------------------------------------------

test("A.5: parses full Wave B PBR extensions & per-map KHR_texture_transform", () => {
  const ctx = makeGltfContext();
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const nrm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const bin = concatBytes([pos.buffer, nrm.buffer, pngBytes.buffer]);

  const doc = {
    asset: { version: "2.0" },
    extensionsUsed: [
      "KHR_materials_sheen",
      "KHR_materials_iridescence",
      "KHR_materials_anisotropy",
      "KHR_materials_dispersion",
      "KHR_materials_clearcoat",
      "KHR_materials_transmission",
      "KHR_texture_transform",
    ],
    extensionsRequired: ["KHR_materials_dispersion"],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
      { buffer: 0, byteOffset: pos.byteLength, byteLength: nrm.byteLength },
      { buffer: 0, byteOffset: pos.byteLength + nrm.byteLength, byteLength: pngBytes.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC3" },
    ],
    images: [{ bufferView: 2, mimeType: "image/png" }],
    textures: [{ source: 0 }],
    materials: [{
      name: "wave-b-pbr",
      pbrMetallicRoughness: {
        baseColorTexture: { index: 0, extensions: { KHR_texture_transform: { offset: [0.1, 0.2], scale: [2, 3], rotation: 0 } } },
      },
      normalTexture: { index: 0, extensions: { KHR_texture_transform: { offset: [0.5, 0], scale: [4, 4] } } },
      extensions: {
        KHR_materials_sheen: {
          sheenColorFactor: [0.2, 0.8, 0.4],
          sheenRoughnessFactor: 0.65,
          sheenColorTexture: { index: 0 },
          sheenRoughnessTexture: { index: 0 },
        },
        KHR_materials_iridescence: {
          iridescenceFactor: 0.9,
          iridescenceIor: 1.45,
          iridescenceThicknessMinimum: 120,
          iridescenceThicknessMaximum: 520,
          iridescenceTexture: { index: 0 },
          iridescenceThicknessTexture: { index: 0 },
        },
        KHR_materials_anisotropy: {
          anisotropyStrength: 0.75,
          anisotropyRotation: 0.4,
          anisotropyTexture: { index: 0, extensions: { KHR_texture_transform: { scale: [3, 1] } } },
        },
        KHR_materials_dispersion: { dispersion: 0.42 },
        KHR_materials_clearcoat: {
          clearcoatFactor: 0.85,
          clearcoatRoughnessFactor: 0.15,
          clearcoatTexture: { index: 0 },
          clearcoatRoughnessTexture: { index: 0 },
          clearcoatNormalTexture: { index: 0, scale: 0.6 },
        },
        KHR_materials_transmission: {
          transmissionFactor: 0.55,
          transmissionTexture: { index: 0 },
        },
      },
    }],
    meshes: [{ primitives: [{ mode: 4, attributes: { POSITION: 0, NORMAL: 1 }, material: 0 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  };

  const scene = vm.runInContext("gltfExtractScene", ctx)(doc, bin.buffer);
  const mat = scene.materials[0];
  assert.equal(mat.sheen, 0.8);
  assert.deepEqual(Array.from(mat.sheenColor), [0.2, 0.8, 0.4]);
  assert.equal(mat.sheenRoughness, 0.65);
  assert.ok(mat.sheenColorMap && mat.sheenRoughnessMap);
  assert.equal(mat.iridescence, 0.9);
  assert.equal(mat.iridescenceIOR, 1.45);
  assert.equal(mat.iridescenceThicknessMin, 120);
  assert.equal(mat.iridescenceThicknessMax, 520);
  assert.ok(mat.iridescenceMap && mat.iridescenceThicknessMap);
  assert.equal(mat.anisotropyStrength, 0.75);
  assert.equal(mat.anisotropyRotation, 0.4);
  assert.ok(mat.anisotropyMap);
  assert.equal(mat.dispersion, 0.42);
  assert.equal(mat.clearcoat, 0.85);
  assert.equal(mat.clearcoatRoughness, 0.15);
  assert.equal(mat.clearcoatNormalScale, 0.6);
  assert.ok(mat.clearcoatMap && mat.clearcoatRoughnessMap && mat.clearcoatNormalMap);
  assert.equal(mat.transmission, 0.55);
  assert.ok(mat.transmissionMap);
  assert.deepEqual(Array.from(mat.textureTransforms.baseColor.offset), [0.1, 0.2]);
  assert.deepEqual(Array.from(mat.textureTransforms.normal.scale), [4, 4]);
  assert.deepEqual(Array.from(mat.textureTransforms.anisotropy.scale), [3, 1]);
  assert.deepEqual(Array.from(mat.textureDescriptors.anisotropy.uvTransform.scale), [3, 1]);
});

// ---------------------------------------------------------------------------
// Part A.6 — Off-main-thread Blob Web Worker + inline fallback + Transferables
// ---------------------------------------------------------------------------

test("A.6: Blob Web Worker decodes GLB + meshopt with Transferable ArrayBuffers and falls back inline cleanly", async () => {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
  const glb = buildGLB({
    asset: { version: "2.0" },
    buffers: [{ byteLength: pos.byteLength }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: pos.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3" }],
  }, pos.buffer);

  // 1) Inline fallback when Worker is absent (Node default).
  const ctxNoWorker = makeGltfContext({ Worker: undefined });
  const wNo = ctxNoWorker.window.__gosx_scene3d_gltf_worker;
  assert.equal(wNo.isAvailable(), false);
  const inlineRes = await wNo.decodeGLB(glb, { keepInput: true });
  assert.equal(inlineRes.usedWorker, false);
  assert.equal(inlineRes.json.accessors[0].count, 3);
  assert.equal(inlineRes.binaryBuffer.byteLength, pos.byteLength);

  // 2) Blob Worker mode with simulated Worker executing the generated Blob script via vm!
  const transfersSeen: number[] = [];
  let blobCreated = 0;
  let revoked = 0;
  class FakeBlob {
    declare text: string;
    constructor(parts: string[]) { this.text = parts.join(""); blobCreated += 1; }
  }
  const fakeURL = {
    createObjectURL: (b: FakeBlob) => { fakeURL.lastText = b.text; return "blob:fake-worker"; },
    revokeObjectURL: () => { revoked += 1; },
    lastText: "",
  };
  interface WorkerEvent { data: unknown }
  interface WorkerSelf { postMessage(data: unknown, transfer?: ArrayBuffer[]): void; onmessage?(event: WorkerEvent): void }
  class FakeWorker {
    declare onmessage?: (event: WorkerEvent) => void;
    declare workerSelf: WorkerSelf;
    constructor() {
      const workerSelf: WorkerSelf = {
        postMessage: (data, xfer) => {
          queueMicrotask(() => this.onmessage && this.onmessage({ data }));
        },
      };
      const wCtx = { self: workerSelf, DataView, Uint8Array, Uint32Array, Int8Array, Int16Array, Int32Array, ArrayBuffer, TextDecoder, Math, JSON, Error };
      vm.runInNewContext(fakeURL.lastText, wCtx);
      this.workerSelf = workerSelf;
    }
    postMessage(msg: unknown, xfer: ArrayBuffer[]) {
      transfersSeen.push(xfer.length);
      this.workerSelf.onmessage!({ data: msg });
    }
    terminate() {}
  }

  const ctxWithWorker = makeGltfContext({ Worker: FakeWorker, Blob: FakeBlob, URL: fakeURL });
  const wOk = ctxWithWorker.window.__gosx_scene3d_gltf_worker;
  assert.equal(wOk.isAvailable(), true);
  const res = await wOk.decodeGLB(glb, { keepInput: true });
  assert.equal(res.usedWorker, true);
  assert.equal(blobCreated, 1);
  assert.deepEqual(transfersSeen, [1], "GLB ArrayBuffer passed as Transferable");
  assert.equal(res.binaryBuffer.byteLength, pos.byteLength);
  wOk.dispose();
  assert.equal(revoked, 1, "dispose revokes blob URL");
});

// ---------------------------------------------------------------------------
// Part B — Double Hi-Z elimination, translucent batch coalescing, limits/2D, Elio guard
// ---------------------------------------------------------------------------

interface PassRecord { label?: string; hasTimestampWrites: boolean }
interface EncoderRecord extends PassRecord { computePasses: PassRecord[]; renderPasses: PassRecord[] }
type TrackedCommandBuffer = FakeGPUCommandBuffer & { _rec?: EncoderRecord };

function makeTrackedHarness(limits: Record<string, number> | null, submits: EncoderRecord[]) {
  return createBoardWebGPUHarness({
    fresh: true,
    fakeDeviceOptions: { renderBundles: true, timestampQuery: true },
    configureDevice(device) {
      if (limits) Object.assign(device.limits, limits);
      const createBuffer = device.createBuffer;
      device.createBuffer = function (desc) {
        const b = createBuffer.call(this, desc);
        b.label = desc && desc.label;
        return b;
      };
      const origCreate = device.createCommandEncoder;
      device.createCommandEncoder = function (desc) {
        const enc = origCreate.call(this, desc);
        const rec: EncoderRecord = { label: desc && desc.label, hasTimestampWrites: false, computePasses: [], renderPasses: [] };
        const origC = enc.beginComputePass;
        enc.beginComputePass = function (pDesc) {
          const pass = origC.call(this, pDesc);
          if (pDesc && pDesc.timestampWrites) rec.hasTimestampWrites = true;
          rec.computePasses.push({ label: pDesc && pDesc.label, hasTimestampWrites: Boolean(pDesc && pDesc.timestampWrites) });
          return pass;
        };
        const origR = enc.beginRenderPass;
        enc.beginRenderPass = function (pDesc) {
          const pass = origR.call(this, pDesc);
          if (pDesc && pDesc.timestampWrites) rec.hasTimestampWrites = true;
          rec.renderPasses.push({ label: pDesc && pDesc.label, hasTimestampWrites: Boolean(pDesc && pDesc.timestampWrites) });
          return pass;
        };
        const origF = enc.finish;
        enc.finish = function () {
          const cmd: TrackedCommandBuffer = origF.call(this);
          cmd._rec = rec;
          return cmd;
        };
        return enc;
      };
      const origSubmit: { apply(queue: object, commands: ArrayLike<TrackedCommandBuffer[]>): void } = device.queue.submit;
      device.queue.submit = function (cmds: TrackedCommandBuffer[]) {
        for (const c of cmds) if (c && c._rec) submits.push(c._rec);
        return origSubmit.apply(this, arguments);
      };
    },
  });
}

test("B.3/B.4: coalesces translucent _crowdSkin records (eliminating 7*N buffer explosion), chunks by limits, and uses 2D dispatch", async () => {
  const submits: EncoderRecord[] = [];
  const harness = await makeTrackedHarness({
    maxStorageBufferBindingSize: 16384, // 16384 / 64 = 256 pose agents per chunk (4 workgroups > maxDim=2)
    maxBufferSize: 16384,
    maxComputeWorkgroupsPerDimension: 2, // forces 2D dispatch (gx=2, gy=2) at 256-agent chunk
  }, submits);
  const F32 = vm.runInContext("Float32Array", harness.env.context);
  const api = harness.env.context.__gosx_scene3d_api;
  harness.canvas.width = 320;
  harness.canvas.height = 180;
  const atlas = { id: "ghost-atlas", width: 4, height: 8, data: new F32(4 * 8 * 4), clips: new Map([["Idle", { start: 1, segments: 6, duration: 1 }]]), missingClips: new Set() };
  const vertices = {
    count: 3,
    immutable: true,
    revision: 0,
    positions: new F32([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new F32([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new F32([0, 0, 1, 0, 0, 1]),
    tangents: new F32([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
    joints: new F32(12),
    weights: new F32([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
  };
  const objects: object[] = [];
  for (let i = 0; i < 300; i++) {
    const o = api.normalizeSceneObject({ id: "ghost-" + i, kind: "mesh", vertices, materialKind: "standard", color: "#ffffff", renderPass: "alpha", opacity: 0.5 }, i);
    Object.assign(o, {
      static: false, skin: null, pickable: false, castShadow: false, receiveShadow: false, depthWrite: true,
      renderPass: "alpha",
      parentMatrix: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, i % 20, 0, -5, 1]),
      _crowdSkin: { atlas, bounds: { minX: -1, minY: -1, minZ: -1, maxX: 1, maxY: 1, maxZ: 1 }, rows: new F32([0, 1, 0.5]), poseRows: null, tint: new F32([1, 1, 1, 0.5]), rev: 1, batchID: "g", group: null, parent: "" },
    });
    objects.push(o);
  }
  harness.renderer.prepareCrowdAtlas(atlas);
  const makeBundle = () => {
    const b = api.createSceneRenderBundle(
      320, 180, "#000000",
      { x: 0, y: 2, z: 10, fov: 60, near: 0.1, far: 200 },
      objects, [], [], [], [], {}, 0.4, [], [], [], [], [], 0, false,
      { retainedGeometry: true, worldBakedAttributeViews: false, rigidImportedBatches: false, crowdBatches: true },
    );
    b.gpuDriven = { occlusion: true };
    return b;
  };

  for (let f = 1; f <= 3; f++) {
    harness.fake.state.computePasses.length = 0;
    await renderPreparedFrame(harness.renderer, makeBundle(), { width: 320, height: 180 }, { nowMS: f * 16, sceneTime: 0.5, active: true });
    await flushAsyncWork();
    await flushAsyncWork();
  }

  const stats = harness.mount.__gosxScene3DWebGPUStats!;
  assert.equal(stats.crowdBatches, 2, "300 translucent agents coalesce & chunk to 2 batches at 16 KiB binding limit");
  assert.equal(stats.crowdAgents, 300);
  const liveBufs = harness.fake.state.buffers.filter((b) => !b.destroyed && b.label?.startsWith("gosx.crowd."));
  assert.ok(liveBufs.length < 40, "far fewer than 7*300 = 2,100 buffers (" + liveBufs.length + ")");
  assert.ok(liveBufs.every((b) => b.size <= 16384), "every crowd buffer respects maxBufferSize / maxStorageBufferBindingSize");
  const culls = harness.fake.state.computePasses.filter((p) => p.descriptor?.label === "gosx-crowd-cull");
  assert.ok(culls.some((p) => p.dispatches.some((d) => (d.workgroupCountY || 1) > 1)), "2D workgroup dispatch triggered when groups > maxComputeWorkgroupsPerDimension");
  harness.renderer.dispose();
});

test("B.3/B.2: gpuDriven + crowd active together perform one late pass split cleanly with unstamped compute passes on gosx-frame", async () => {
  const submits: EncoderRecord[] = [];
  const harness = await makeTrackedHarness(null, submits);
  const F32 = vm.runInContext("Float32Array", harness.env.context);
  const api = harness.env.context.__gosx_scene3d_api;
  harness.canvas.width = 320;
  harness.canvas.height = 180;
  const atlas = { id: "c-atlas", width: 4, height: 8, data: new F32(4 * 8 * 4), clips: new Map([["Idle", { start: 1, segments: 6, duration: 1 }]]), missingClips: new Set() };
  const vertices = {
    count: 3,
    immutable: true,
    revision: 0,
    positions: new F32([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new F32([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new F32([0, 0, 1, 0, 0, 1]),
    tangents: new F32([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
    joints: new F32(12),
    weights: new F32([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
  };
  const agent = api.normalizeSceneObject({ id: "c/a0/0", kind: "mesh", vertices, materialKind: "standard", color: "#ffffff" }, 0);
  Object.assign(agent, {
    static: false, skin: null, pickable: false, castShadow: false, receiveShadow: false, depthWrite: true,
    parentMatrix: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -5, 1]),
    _crowdSkin: { atlas, bounds: { minX: -1, minY: 0, minZ: -1, maxX: 1, maxY: 1, maxZ: 1 }, rows: new F32([0, 1, 0.5]), poseRows: null, batchID: "c", rev: 0, group: null, parent: "" },
  });

  const rockVerts = {
    positions: new F32([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new F32([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new F32([0, 0, 1, 0, 0, 1]),
    tangents: new F32([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
  };
  const rock = api.normalizeSceneObject({ id: "rock", kind: "mesh", vertices: rockVerts, materialKind: "standard", color: "#888888" }, 1);
  const instTransforms = new F32(32);
  instTransforms.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -5, 1], 0);
  instTransforms.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, -5, 1], 16);
  const instMesh = {
    id: "rock-inst", kind: "instanced-mesh", renderPass: "opaque", castShadow: false,
    material: rock.material, vertexCount: 3, instanceCount: 2, transforms: instTransforms,
    positions: rockVerts.positions, normals: rockVerts.normals, uvs: rockVerts.uvs, tangents: rockVerts.tangents,
    bounds: { minX: -1, minY: -1, minZ: -6, maxX: 3, maxY: 2, maxZ: -4 },
  };
  harness.renderer.prepareCrowdAtlas(atlas);
  const makeBundle = () => {
    const b = api.createSceneRenderBundle(
      320, 180, "#000000",
      { x: 0, y: 2, z: 10, fov: 60, near: 0.1, far: 200 },
      [agent], [], [], [], [instMesh], {}, 0.4, [], [], [], [], [], 0, false,
      { retainedGeometry: true, worldBakedAttributeViews: false, rigidImportedBatches: true, crowdBatches: true },
    );
    b.gpuDriven = { occlusion: true };
    return b;
  };
  for (let f = 1; f <= 4; f++) {
    submits.length = 0;
    harness.fake.state.computePasses.length = 0;
    harness.fake.state.renderPasses.length = 0;
    await renderPreparedFrame(harness.renderer, makeBundle(), { width: 320, height: 180 }, { nowMS: f * 16, sceneTime: 0.5, active: true });
    await flushAsyncWork();
    await flushAsyncWork();
  }
  const frameEnc = submits.find((s) => s.label === "gosx-frame");
  assert.ok(frameEnc);
  const lateFrameComputePasses = frameEnc.computePasses.filter((p) => p.label === "gosx-crowd-hiz" || p.label === "gosx-crowd-cull" || p.label === "gosx-gpu-driven-hiz" || p.label === "gosx-gpu-driven-cull");
  assert.ok(lateFrameComputePasses.every((p) => p.hasTimestampWrites === false), "every late Hi-Z/cull compute pass on gosx-frame is unstamped, got: " + JSON.stringify(lateFrameComputePasses));
  assert.equal(submits.filter((s) => s.label === "gosx-crowd-hiz" || s.label === "gosx-gpu-driven-hiz").length, 0, "no standalone mid-frame Hi-Z encoder was submitted");
  const hizPasses = harness.fake.state.computePasses.filter((p) => p.descriptor?.label === "gosx-gpu-driven-hiz" || p.descriptor?.label === "gosx-crowd-hiz");
  assert.equal(hizPasses.length, 1, "single Hi-Z pass built for the active occluding crowd host here");
  const lateRenderPasses = harness.fake.state.renderPasses.filter((p) => p.descriptor?.label === "gosx-main-late");
  assert.equal(lateRenderPasses.length, 1, "only one late render pass (gosx-main-late) is opened");
  harness.renderer.dispose();
});

test("B.5: elio-graph-compute guards host.inlineTiming so compute passes never share an encoder with timestampWrites", () => {
  const ctx = runnerContext({
    GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  });
  const g = ctx.window.__gosx_elio_graph;
  const module = ctx.window.__gosx_scene3d_elio_ocean;
  const fake = makeFakeGPUDevice({ timestampQuery: true });
  type GraphCommandBuffer = FakeGPUCommandBuffer & { encoder?: FakeGPUCommandEncoder & { cPasses: FakeGPUComputePass[] } };
  const submitted: GraphCommandBuffer[] = [];
  const origCreate = fake.device.createCommandEncoder.bind(fake.device);
  const origSubmit = fake.device.queue.submit.bind(fake.device.queue);
  fake.device.queue.submit = (bufs: GraphCommandBuffer[]) => { submitted.push(...bufs); origSubmit(bufs); };
  fake.device.createCommandEncoder = (desc) => {
    const enc = origCreate(desc);
    enc.label = desc && desc.label;
    enc.cPasses = [];
    const origCP = enc.beginComputePass.bind(enc);
    enc.beginComputePass = (d) => { const p = origCP(d); enc.cPasses!.push(p); return p; };
    const origF = enc.finish.bind(enc);
    enc.finish = () => { const cmd = origF(); cmd.encoder = enc; return cmd; };
    return enc;
  };
  const validation = new Map();
  const host = {
    device: fake.device,
    validation,
    inlineTiming: true,
    create(_d: object, _k: string, descriptor: { label: string }) {
      const h = { label: descriptor.label };
      validation.set(h, { ready: true });
      return h;
    },
  };
  const runner = g.create({ module, backend: "webgpu", graph: testGraph("webgpu"), host });
  const frameEncoder = fake.device.createCommandEncoder({ label: "gosx-frame" });
  assert.equal(runner.run({ time: 1, dt: 1 / 60, cameraX: 0, cameraY: 10, cameraZ: 0, encoder: frameEncoder }), true);
  fake.device.queue.submit([frameEncoder.finish()]);

  const graphEnc = submitted.map((b) => b.encoder).find((e) => e && e.cPasses.some((p) => p.dispatches.length > 0));
  assert.ok(graphEnc, "compute passes ran");
  assert.ok(graphEnc !== frameEncoder, "compute passes split off frameEncoder");
  assert.ok(graphEnc.cPasses.every((p) => !p.descriptor?.timestampWrites), "compute-pass encoder stays completely unstamped even when inlineTiming:true");
  runner.dispose();
});
