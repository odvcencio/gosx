import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ROOT = path.join(__dirname, "../..");

function loadTypeScript(): any {
  const localPath = path.join(ROOT, "client/runtime/node_modules/typescript");
  if (fs.existsSync(localPath)) return require(localPath);
  const fallback = "/home/draco/work/gosx/client/runtime/node_modules/typescript";
  if (fs.existsSync(fallback)) return require(fallback);
  return require("typescript");
}

const ts = loadTypeScript();

function loadGPUSceneAPI(): { api: any; window: any } {
  const src = fs.readFileSync(path.join(ROOT, "client/runtime/scene3d/gpu-scene-wgpu.ts"), "utf8");
  const js = ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const win: Record<string, any> = {};
  const ctx = vm.createContext({
    window: win,
    Float32Array,
    Uint32Array,
    Uint8Array,
    Uint16Array,
    Int32Array,
    ArrayBuffer,
    DataView,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    WeakMap,
    Map,
    Error,
    URL,
    AbortController,
    GPUBufferUsage: { STORAGE: 0x80, COPY_DST: 0x08, COPY_SRC: 0x04, UNIFORM: 0x40, INDEX: 0x10, VERTEX: 0x20, INDIRECT: 0x100 },
    GPUTextureUsage: { TEXTURE_BINDING: 0x04, STORAGE_BINDING: 0x08 },
    GPUShaderStage: { COMPUTE: 0x04, VERTEX: 0x01, FRAGMENT: 0x02 },
  });
  vm.runInContext(js, ctx);
  return { api: win.__gosx_scene3d_gpu_scene_wgpu_api, window: win };
}

function makeMockDevice() {
  const writes: Array<{ buf: any; offset: number; data: Uint8Array }> = [];
  const createBuf = (desc: any) => ({ label: desc.label, size: desc.size, usage: desc.usage, destroyed: false, destroy() { this.destroyed = true; } });
  const device = checkGPUBindings({
    limits: {
      maxStorageBuffersPerShaderStage: 8,
      maxStorageBuffersInVertexStage: 4,
      maxStorageBufferBindingSize: 134217728,
      maxBufferSize: 268435456,
    },
    features: new Set(["indirect-first-instance"]),
    createShaderModule: (d: any) => d,
    createBindGroupLayout: (d: any) => d,
    createPipelineLayout: (d: any) => d,
    createComputePipeline: (d: any) => d,
    createBindGroup: (d: any) => d,
    createBuffer: createBuf,
    createTexture: (d: any) => ({
      ...d,
      destroy() {},
      createView: (v: any) => ({ ...v }),
    }),
    queue: {
      writeBuffer(buf: any, offset: number, data: any, dataOffset = 0, size?: number) {
        const src = data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset + dataOffset * (data.BYTES_PER_ELEMENT || 1), size !== undefined ? size * (data.BYTES_PER_ELEMENT || 1) : data.byteLength - dataOffset * (data.BYTES_PER_ELEMENT || 1));
        writes.push({ buf, offset, data: src.slice() });
      },
    },
  });
  return { device, writes };
}

function makePerspectiveColMajor(fovYRad: number, aspect: number, near: number, far: number): Float32Array {
  const f = 1 / Math.tan(fovYRad * 0.5);
  const nf = 1 / (near - far);
  const m = new Float32Array(16);
  m[0] = f / aspect;
  m[5] = f;
  m[10] = far * nf;
  m[11] = -1;
  m[14] = far * near * nf;
  return m;
}

function makeThreeLevelDAG(residentMask: boolean[]) {
  // Tree:
  //   6 (R, L2, lod=10, parent=INF, children=[4, 5])
  //   4 (M0, L1, lod=5, parent=10, children=[0, 1])
  //   5 (M1, L1, lod=5, parent=10, children=[2, 3])
  //   0 (L0, L0, lod=0, parent=5)
  //   1 (L1, L0, lod=0, parent=5)
  //   2 (L2, L0, lod=0, parent=5)
  //   3 (L3, L0, lod=0, parent=5)
  const nodes = [
    { boundsCenter: [-3, 0, -10] as [number, number, number], boundsRadius: 1, lodError: 0, parentError: 5, firstChild: 0, childCount: 0, pageIndex: 0, fallbackNode: 4, meshletIndex: 0, level: 0, resident: residentMask[0]!, isLeaf: true },
    { boundsCenter: [-1, 0, -10] as [number, number, number], boundsRadius: 1, lodError: 0, parentError: 5, firstChild: 0, childCount: 0, pageIndex: 0, fallbackNode: 4, meshletIndex: 1, level: 0, resident: residentMask[1]!, isLeaf: true },
    { boundsCenter: [1, 0, -10] as [number, number, number], boundsRadius: 1, lodError: 0, parentError: 5, firstChild: 0, childCount: 0, pageIndex: 0, fallbackNode: 5, meshletIndex: 2, level: 0, resident: residentMask[2]!, isLeaf: true },
    { boundsCenter: [3, 0, -10] as [number, number, number], boundsRadius: 1, lodError: 0, parentError: 5, firstChild: 0, childCount: 0, pageIndex: 0, fallbackNode: 5, meshletIndex: 3, level: 0, resident: residentMask[3]!, isLeaf: true },
    { boundsCenter: [-2, 0, -10] as [number, number, number], boundsRadius: 2, lodError: 5, parentError: 10, firstChild: 0, childCount: 2, pageIndex: 1, fallbackNode: 6, meshletIndex: 4, level: 1, resident: residentMask[4]! },
    { boundsCenter: [2, 0, -10] as [number, number, number], boundsRadius: 2, lodError: 5, parentError: 10, firstChild: 2, childCount: 2, pageIndex: 1, fallbackNode: 6, meshletIndex: 5, level: 1, resident: residentMask[5]! },
    { boundsCenter: [0, 0, -10] as [number, number, number], boundsRadius: 4, lodError: 10, parentError: 1e30, firstChild: 4, childCount: 2, pageIndex: 2, fallbackNode: 0xffffffff, meshletIndex: 6, level: 2, resident: residentMask[6]!, isRoot: true },
  ];
  const childIDs = new Uint32Array([0, 1, 2, 3, 4, 5]);
  return { nodes, childIDs };
}

function buildGSD2Fixture(api: any, opts?: { version?: number; corruptChild?: boolean; corruptFallback?: boolean }): Uint8Array {
  const gsd1 = fs.readFileSync(path.join(ROOT, "assetpipe/meshlet/testdata/quad.gsd"));
  const d1 = new DataView(gsd1.buffer, gsd1.byteOffset, gsd1.byteLength);
  const verts = d1.getUint32(4, true);
  const idxs = d1.getUint32(8, true);
  const clusters = d1.getUint32(12, true);
  const payload = gsd1.subarray(16);

  const pageBytes = new Uint8Array(api.GPU_DAG_PAGE_STRIDE_BYTES);
  const pv = new DataView(pageBytes.buffer);
  pv.setUint32(0, 0, true);
  pv.setUint32(4, clusters, true);
  pv.setUint32(8, 0, true);
  pv.setUint32(12, api.GPU_DAG_INVALID_INDEX, true);
  pv.setUint32(16, api.GPU_DAG_FLAG_RESIDENT | api.GPU_DAG_FLAG_ROOT, true);
  pv.setUint32(20, 0, true);
  pv.setFloat32(24, 0, true);
  pv.setFloat32(28, 1e30, true);

  const packedNodes = api.packGPUDAGNodes([
    {
      boundsCenter: [0, 0, 0.25],
      boundsRadius: 1.2,
      lodError: 0,
      parentError: 1e30,
      firstChild: 0,
      childCount: opts?.corruptChild ? 1 : 0,
      pageIndex: 0,
      fallbackNode: opts?.corruptFallback ? 99 : api.GPU_DAG_INVALID_INDEX,
      meshletIndex: 0,
      level: 0,
      resident: true,
      isRoot: true,
      isLeaf: true,
    },
  ], opts?.corruptChild ? [42] : []);

  const total = api.GPU_DAG_HEADER_BYTES + payload.byteLength + pageBytes.byteLength + packedNodes.data.byteLength + packedNodes.childData.byteLength;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x32445347, true);
  dv.setUint32(4, opts?.version ?? api.GPU_DAG_FORMAT_VERSION, true);
  dv.setUint32(8, verts, true);
  dv.setUint32(12, idxs, true);
  dv.setUint32(16, clusters, true);
  dv.setUint32(20, 1, true);
  dv.setUint32(24, packedNodes.childIDCount, true);
  dv.setUint32(28, api.GPU_DAG_HEADER_FLAG_HAS_RESIDENCY, true);

  let at = api.GPU_DAG_HEADER_BYTES;
  out.set(payload, at);
  at += payload.byteLength;
  out.set(pageBytes, at);
  at += pageBytes.byteLength;
  out.set(packedNodes.data, at);
  at += packedNodes.data.byteLength;
  out.set(packedNodes.childData, at);
  return out;
}

test("WGSL keeps flat cluster-slot path when DAG buffers are absent and adds safe DAG/Hi-Z helpers", () => {
  const { api } = loadGPUSceneAPI();
  const wgsl: string = api.WGSL_GPU_SCENE_CULL_CS;
  assert.match(wgsl, /struct GPUDAGNode \{/);
  assert.match(wgsl, /fn dagLoadNode\(/);
  assert.match(wgsl, /fn dagHasMissingDirectChild\(/);
  assert.match(wgsl, /fn dagIsCutSelected\(/);
  assert.match(wgsl, /let hdr1 = instancesMaterials\[1\];/);
  assert.match(wgsl, /let dispatchVec4Off = hdr1\.x;/);
  assert.match(wgsl, /let dispatchCount = hdr1\.y;/);
  assert.match(wgsl, /let dagVec4Off = hdr1\.z;/);
  assert.match(wgsl, /let dagNodeCount = hdr1\.w;/);
  assert.match(wgsl, /if \(dagVec4Off > 0u && dagNodeCount > 0u\)/);
  assert.match(wgsl, /if \(behindPlane == 8u\) \{ return false; \}/);
  assert.match(wgsl, /if \(behindPlane > 0u \|\| nearClip > 0u\) \{ return true; \}/);
  assert.match(wgsl, /return max\(minZ, 0\.0\) <= farthest;/);
  // Ensure we did not exceed the 3 storage buffer cull layout.
  const storageBindings = wgsl.match(/@binding\(\d+\) var<storage,/g) || [];
  assert.equal(storageBindings.length, 3);
});

test("decodeDAGV2 parses GSD2 zero-copy pools and rejects corrupt payloads", () => {
  const { api } = loadGPUSceneAPI();
  const raw = buildGSD2Fixture(api);
  const decoded = api.decodeDAGV2(raw);
  assert.equal(decoded.dagVersion, 2);
  assert.equal(decoded.dagPageCount, 1);
  assert.equal(decoded.dagNodeCount, 1);
  assert.equal(decoded.dagChildIDCount, 0);
  assert.equal(decoded.dagFlags, api.GPU_DAG_HEADER_FLAG_HAS_RESIDENCY);
  assert.equal(decoded.vertexPool.buffer, raw.buffer);
  assert.equal(decoded.dagPages.buffer, raw.buffer);
  assert.equal(decoded.dagNodes.buffer, raw.buffer);

  assert.throws(() => api.decodeDAGV2(raw.subarray(0, 12)), /header/);
  assert.throws(() => api.decodeDAGV2(buildGSD2Fixture(api, { version: 99 })), /version/);
  assert.throws(() => api.decodeDAGV2(buildGSD2Fixture(api, { corruptChild: true })), /child/);
  assert.throws(() => api.decodeDAGV2(buildGSD2Fixture(api, { corruptFallback: true })), /node record/);
  assert.throws(() => api.decodeDAGV2(raw.subarray(0, raw.byteLength - 1)), /length/);
});

test("selectGPUDAGCut chooses error cut and falls back to coarser resident parent with zero cracks", () => {
  const { api } = loadGPUSceneAPI();

  // All resident: coarse error selects root, mid selects M0+M1, fine selects all 4 leaves.
  const full = makeThreeLevelDAG([true, true, true, true, true, true, true]);
  assert.deepEqual(Array.from(api.selectGPUDAGCut(full.nodes, full.childIDs, 15).selected), [6]);
  assert.deepEqual(Array.from(api.selectGPUDAGCut(full.nodes, full.childIDs, 6).selected), [4, 5]);
  assert.deepEqual(Array.from(api.selectGPUDAGCut(full.nodes, full.childIDs, 1).selected), [0, 1, 2, 3]);

  // Evict single leaf 0 -> M0 (node 4) falls back, sibling leaf 1 is suppressed, M1's leaves 2 & 3 stay fine.
  const missingLeaf = makeThreeLevelDAG([false, true, true, true, true, true, true]);
  const r1 = api.selectGPUDAGCut(missingLeaf.nodes, missingLeaf.childIDs, 1);
  assert.deepEqual(Array.from(r1.selected), [2, 3, 4]);
  assert.deepEqual(Array.from(r1.fallbackParents), [4]);
  assert.deepEqual(Array.from(r1.skippedNonResident), [0]);

  // Evict intermediate M0 (node 4) and leaf 0 -> Root (node 6) falls back to cover entire subtree.
  const missingMid = makeThreeLevelDAG([false, true, true, true, false, true, true]);
  const r2 = api.selectGPUDAGCut(missingMid.nodes, missingMid.childIDs, 1);
  assert.deepEqual(Array.from(r2.selected), [6]);
  assert.deepEqual(Array.from(r2.fallbackParents), [6]);
  assert.deepEqual(Array.from(r2.skippedNonResident), [0, 4]);
});

test("computeScreenSpaceErrorThreshold scales with depth and pixels", () => {
  const { api } = loadGPUSceneAPI();
  const proj = makePerspectiveColMajor(Math.PI / 3, 16 / 9, 0.1, 100);
  const tZero = api.computeScreenSpaceErrorThreshold(proj, [0, 0, -10], 1, 1, 0, 1280, 720);
  const tNear = api.computeScreenSpaceErrorThreshold(proj, [0, 0, -10], 1, 1, 2, 1280, 720);
  const tFar = api.computeScreenSpaceErrorThreshold(proj, [0, 0, -20], 1, 1, 2, 1280, 720);
  assert.equal(tZero, 0);
  assert.ok(tNear > 0);
  assert.ok(tFar > tNear);
});

test("projectHiZSphereBounds tightens bounds and safely handles behind-near-plane vertices", () => {
  const { api } = loadGPUSceneAPI();
  const proj = makePerspectiveColMajor(Math.PI / 2, 1, 1, 100);
  const hiz = api.computeHiZLevels(256, 256);

  // Strictly behind camera.
  const behind = api.projectHiZSphereBounds(proj, [0, 0, 10], 1, 256, 256, hiz, 1);
  assert.equal(behind.visible, false);
  assert.equal(behind.reason, "behind-camera");

  // Straddles w = 0 plane.
  const straddle = api.projectHiZSphereBounds(proj, [0, 0, 0], 2, 256, 256, hiz, 1);
  assert.equal(straddle.visible, true);
  assert.equal(straddle.reason, "near-plane-straddle");

  // Completely offscreen to the right.
  const off = api.projectHiZSphereBounds(proj, [50, 0, -10], 1, 256, 256, hiz, 1);
  assert.equal(off.visible, false);
  assert.equal(off.reason, "offscreen");

  // Completely in front of near clip plane (w > 0, z < 0).
  const beforeNear = api.projectHiZSphereBounds(proj, [0, 0, -0.5], 0.2, 256, 256, hiz, 1);
  assert.equal(beforeNear.visible, false);
  assert.equal(beforeNear.reason, "offscreen");

  // Partially crosses near clip plane (w > 0 for all corners, minZ < 0 clamped to 0).
  const crossNear = api.projectHiZSphereBounds(proj, [0, 0, -1.2], 0.4, 256, 256, hiz, 1);
  assert.equal(crossNear.visible, true);
  assert.equal(crossNear.minZ, 0);

  // Centered visible sphere stays tight and within Hi-Z bounds.
  const vis = api.projectHiZSphereBounds(proj, [0, 0, -10], 1, 256, 256, hiz, 1);
  assert.equal(vis.visible, true);
  assert.ok(vis.x0 >= 0 && vis.x1 <= 256 && vis.x1 > vis.x0);
  assert.ok(vis.y0 >= 0 && vis.y1 <= 256 && vis.y1 > vis.y0);
  assert.ok(vis.tx1 >= vis.tx0 && vis.ty1 >= vis.ty0);

  // Tiny distant sphere culled by minScreenExtentPx.
  const tiny = api.projectHiZSphereBounds(proj, [0, 0, -80], 0.01, 256, 256, hiz, 2);
  assert.equal(tiny.visible, false);
  assert.equal(tiny.reason, "subpixel");
});

test("host sync keeps hdr1.z/w zero without DAG and packs DAG section when present", () => {
  const { api } = loadGPUSceneAPI();
  const { device, writes } = makeMockDevice();
  const host = api.createGPUSceneHost(device);
  const v = new Uint8Array(32 * 3);
  const idx = new Uint32Array([0, 1, 2]);
  const meshlets = [{
    boundsCenter: [0, 0, -5] as [number, number, number],
    boundsRadius: 1,
    coneAxisI8: [0, 0, 127, 127] as [number, number, number, number],
    vertexOffset: 0,
    indexOffset: 0,
    vertexCount: 3,
    triangleCount: 1,
    lodError: 0,
    parentError: 100,
    materialId: 0,
    level: 0,
  }];
  const instances = [{
    model: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
    boundsCenter: [0, 0, -5] as [number, number, number],
    boundsRadius: 1,
    firstMeshlet: 0,
    meshletCount: 1,
    materialId: 0,
  }];

  // Flat cluster-slot upload.
  const flatSync = host.syncScene({ vertexPool: v, indexPool: idx, meshlets, instances, materials: [{}] });
  assert.equal(flatSync.ok, true);
  const imBuf = host.buffers().instancesMaterials;
  const flatWrite = writes.filter((w) => w.buf === imBuf).at(-1)!;
  const flatDv = new DataView(flatWrite.data.buffer, flatWrite.data.byteOffset, flatWrite.data.byteLength);
  assert.equal(flatDv.getUint32(24, true), 0);
  assert.equal(flatDv.getUint32(28, true), 0);

  // DAG upload populates hdr1.z (dagVec4Offset) and hdr1.w (dagNodeCount).
  const dag = makeThreeLevelDAG([true, true, true, true, true, true, true]);
  const dagSync = host.syncScene({
    vertexPool: v,
    indexPool: idx,
    meshlets,
    instances,
    materials: [{}],
    dagNodes: dag.nodes,
    dagChildIDs: dag.childIDs,
  });
  assert.equal(dagSync.ok, true);
  const dagImBuf = host.buffers().instancesMaterials;
  const dagWrite = writes.filter((w) => w.buf === dagImBuf).at(-1)!;
  const dagDv = new DataView(dagWrite.data.buffer, dagWrite.data.byteOffset, dagWrite.data.byteLength);
  const dagVec4Off = dagDv.getUint32(24, true);
  const dagNodeCount = dagDv.getUint32(28, true);
  assert.ok(dagVec4Off > 0);
  assert.equal(dagNodeCount, 7);

  // Toggling a residency flag triggers an instancesMaterials re-upload.
  const evicted = makeThreeLevelDAG([false, true, true, true, true, true, true]);
  const evictSync = host.syncScene({
    vertexPool: v,
    indexPool: idx,
    meshlets,
    instances,
    materials: [{}],
    dagNodes: evicted.nodes,
    dagChildIDs: evicted.childIDs,
  });
  assert.equal(evictSync.instancesUploaded, true);
  host.dispose();
});
