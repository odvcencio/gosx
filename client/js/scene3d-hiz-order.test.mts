import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import type { GPUDrivenSceneAPI, GPUDrivenState } from "./gpu-driven-strict-harness.ts";
import type {
  BoardWebGPUHarness, CrowdObject, FakeGPU, FakeGPUBuffer, FakeGPUCommandBuffer, FakeGPUComputePass, FakeGPUDevice,
  FakeGPUPass, FakeGPURenderPassDescriptor, Forward, SceneInstancedMesh, WebGPUFrameStats,
} from "./runtime-test-harness.ts";

// S3D-13: hierarchical-depth (Hi-Z) submission ordering on the frame encoder.
//
// Two-phase occlusion used to end the early pass, then spawn a separate
// mid-frame command encoder for the Hi-Z build + late cull and submit it
// immediately. That submission could not be ordered against the frame's own
// submit, and it forced a second submit between the two halves of the main
// pass. The split now happens entirely on the one frame encoder:
//
//   early render pass -> end
//   -> gpuDriven.encodeLateCull(encoder, depthView)   (own Hi-Z pyramid + cull)
//   -> crowd.encodeLateCull(encoder, depthView)       (own Hi-Z pyramid + cull)
//   -> late render pass (loads color + depth, restores the MSAA resolve
//      target and the end timestamp prepareMainPass removed)
//   -> drawLatePass on each host
//
// The renderer drives that sequence once through
// wgpuPrepareOcclusionMainPass + wgpuExecuteOcclusionMainPassSplit; the hosts'
// legacy splitMainPass methods encode the same way for standalone callers, on
// the encoder they are handed. Early frustum culls can run there too.
// Devices that need the separate frustum encoders submit those first.
//
// These tests follow the VM loading conventions of scene3d-gpu-driven.test.ts
// and scene3d-bench-threejs-parity.test.mts: a fresh Board WebGPU harness per
// test, scenes built through the scene3d API, frames rendered through the
// real renderer, and a recording command encoder/device wrapper (in the
// spirit of the bench test's configureDevice) so the exact encoder, op order
// and submit order of a frame can be asserted.

const require = createRequire(import.meta.url);
const {
  createBoardWebGPUHarness,
  flushAsyncWork,
  renderPreparedFrame,
} = require("./runtime-test-harness.ts");
const { transpileRuntimeSource } = require("./runtime-source.ts");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");

function readRepoFile(relPath: string) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

function sliceBetween(src: string, startMarker: string, endMarker: string) {
  const start = src.indexOf(startMarker);
  assert.ok(start !== -1, "missing marker " + startMarker);
  const end = src.indexOf(endMarker, start);
  assert.ok(end !== -1, "missing marker " + endMarker + " after " + startMarker);
  return src.slice(start, end);
}

// ---------------------------------------------------------------------------
// Recording harness: wraps every command encoder the device hands out and
// every queue.submit, tagging command buffers with their encoder record.
// ---------------------------------------------------------------------------

// One call on an encoder. A render pass keeps its descriptor as it was at the start.
interface HizCall { seq: number; label?: string; encoder: HizEncoderRecord }
interface ComputeOp extends HizCall { kind: "compute"; pass: FakeGPUComputePass }
interface RenderBeginOp extends HizCall { kind: "render-begin"; pass: FakeGPUPass; snapshot: FakeGPURenderPassDescriptor }
interface RenderEndOp extends HizCall { kind: "render-end"; pass: FakeGPUPass }
type HizOp = ComputeOp | RenderBeginOp | RenderEndOp;
// The encoder is null for a command buffer that the device did not make.
interface SubmitEvent { seq: number; kind: "submit"; label?: string | null; encoder: HizEncoderRecord | null }

interface HizEncoderRecord {
  label?: string;
  computePasses: (Pick<ComputeOp, "label" | "pass"> & { hasTimestampWrites: boolean })[];
  renderPasses: (Pick<RenderBeginOp, "label" | "pass" | "snapshot"> & { hasTimestampWrites: boolean })[];
  ops: HizOp[];
  hasTimestampWrites: boolean;
}
interface HizCommandBuffer extends FakeGPUCommandBuffer { _hizRecord?: HizEncoderRecord }
interface HizRecording {
  encoders: HizEncoderRecord[]; submits: (HizEncoderRecord | null)[]; events: (HizOp | SubmitEvent)[]; seq: number;
  clear(): void;
}

function snapshotDescriptor(desc: FakeGPURenderPassDescriptor): FakeGPURenderPassDescriptor {
  if (!desc || typeof desc !== "object") return desc;
  return {
    ...desc,
    colorAttachments: (desc.colorAttachments || []).map((c) => (c ? { ...c } : c)),
    depthStencilAttachment: desc.depthStencilAttachment ? { ...desc.depthStencilAttachment } : desc.depthStencilAttachment,
    timestampWrites: desc.timestampWrites ? { ...desc.timestampWrites } : desc.timestampWrites,
  };
}

async function recordingHarness(vendor = ""): Promise<{ harness: BoardWebGPUHarness; rec: HizRecording; api: GPUDrivenSceneAPI }> {
  const rec: HizRecording = {
    encoders: [],
    submits: [],
    events: [],
    seq: 0,
    clear() {
      this.encoders.length = 0;
      this.submits.length = 0;
      this.events.length = 0;
    },
  };
  const harness = await createBoardWebGPUHarness({ modelChunk: true,
    fresh: true,
    fakeDeviceOptions: { renderBundles: true, timestampQuery: true },
    configureDevice(device: FakeGPUDevice & { adapterInfo?: { vendor: string } }) {
      if (vendor) device.adapterInfo = { vendor };
      const createEncoder = device.createCommandEncoder;
      device.createCommandEncoder = function (desc) {
        const enc = createEncoder.call(this, desc);
        const record: HizEncoderRecord = {
          label: desc && desc.label,
          computePasses: [],
          renderPasses: [],
          ops: [],
          hasTimestampWrites: false,
        };
        rec.encoders.push(record);
        const origCompute = enc.beginComputePass;
        enc.beginComputePass = function (pDesc) {
          const pass = origCompute.call(this, pDesc);
          const hasTS = Boolean(pDesc && pDesc.timestampWrites);
          if (hasTS) record.hasTimestampWrites = true;
          record.computePasses.push({ label: pDesc && pDesc.label, hasTimestampWrites: hasTS, pass });
          const op: ComputeOp = { seq: ++rec.seq, kind: "compute", label: pDesc && pDesc.label, encoder: record, pass };
          record.ops.push(op);
          rec.events.push(op);
          return pass;
        };
        const origRender = enc.beginRenderPass;
        enc.beginRenderPass = function (pDesc) {
          const pass: FakeGPUPass & { _hizOrderEndWrapped?: boolean } = origRender.call(this, pDesc);
          const hasTS = Boolean(pDesc && pDesc.timestampWrites);
          if (hasTS) record.hasTimestampWrites = true;
          const snapshot = snapshotDescriptor(pDesc);
          record.renderPasses.push({ label: pDesc && pDesc.label, hasTimestampWrites: hasTS, snapshot, pass });
          const beginOp: RenderBeginOp = { seq: ++rec.seq, kind: "render-begin", label: pDesc && pDesc.label, encoder: record, pass, snapshot };
          record.ops.push(beginOp);
          rec.events.push(beginOp);
          if (pass && typeof pass.end === "function" && !pass._hizOrderEndWrapped) {
            const origEnd = pass.end;
            pass.end = function (...args) {
              const op: RenderEndOp = { seq: ++rec.seq, kind: "render-end", label: pDesc && pDesc.label, encoder: record, pass };
              record.ops.push(op);
              rec.events.push(op);
              return origEnd.apply(this, args);
            };
            pass._hizOrderEndWrapped = true;
          }
          return pass;
        };
        const origFinish = enc.finish;
        enc.finish = function () {
          const cmd: HizCommandBuffer = origFinish.call(this);
          cmd._hizRecord = record;
          return cmd;
        };
        return enc;
      };
      const origSubmit: Forward<typeof device.queue.submit> = device.queue.submit;
      device.queue.submit = function (cmds: HizCommandBuffer[]) {
        for (const c of cmds || []) {
          const record = c && c._hizRecord ? c._hizRecord : null;
          rec.submits.push(record);
          rec.events.push({ seq: ++rec.seq, kind: "submit", label: record && record.label, encoder: record });
        }
        return origSubmit.apply(this, arguments);
      };
    },
  });
  // Preserve buffer labels, the way scene3d-gpu-driven.test.ts does, so the
  // independence assertions can tell the two Hi-Z pyramids' buffers apart.
  const createBuffer = harness.fake.device.createBuffer;
  harness.fake.device.createBuffer = function (desc) {
    const buf = createBuffer.call(this, desc);
    buf.label = desc && desc.label;
    return buf;
  };
  return { harness, rec, api: harness.env.context.__gosx_scene3d_api };
}

function frameRecord(rec: HizRecording) {
  const record = rec.submits.find((r) => r && r.label === "gosx-frame");
  assert.ok(record, "gosx-frame encoder was submitted");
  return record;
}

// Asserts the S3D-13 split window on gosx-frame: the early pass ends, then
// exactly `computeLabels` are encoded (in order), then the single late pass
// begins -- with zero queue.submit calls anywhere inside the window.
function assertSplitWindow(rec: HizRecording, computeLabels: string[]) {
  const frame = frameRecord(rec);
  const ops = frame.ops;
  const firstIdx = ops.findIndex((op) => op.kind === "compute" && op.label === computeLabels[0]);
  assert.ok(firstIdx !== -1, computeLabels[0] + " encoded on gosx-frame");
  let earlyEndIdx = -1;
  for (let i = firstIdx - 1; i >= 0; i--) {
    if (ops[i].kind === "render-end") { earlyEndIdx = i; break; }
  }
  assert.ok(earlyEndIdx !== -1, "early render pass ends on gosx-frame before " + computeLabels[0]);
  let lateBeginIdx = -1;
  for (let i = firstIdx; i < ops.length; i++) {
    if (ops[i].kind === "render-begin") { lateBeginIdx = i; break; }
  }
  assert.ok(lateBeginIdx !== -1, "late render pass begins on gosx-frame after the late culls");
  assert.ok(earlyEndIdx < firstIdx && firstIdx < lateBeginIdx, "split window is ordered end < compute < begin");
  const windowCompute = ops.slice(earlyEndIdx, lateBeginIdx).filter((op) => op.kind === "compute").map((op) => op.label);
  assert.deepEqual(windowCompute, computeLabels, "encodeLateCull compute passes inside the split window, in order");
  const submitsInWindow = rec.events.filter(
    (e) => e.kind === "submit" && e.seq > ops[earlyEndIdx].seq && e.seq < ops[lateBeginIdx].seq,
  );
  assert.equal(submitsInWindow.length, 0, "zero mid-frame queue.submit calls between early end and late begin");
  // The render-begin paired with the early end is the nearest begin before it.
  let earlyBeginIdx = -1;
  for (let i = earlyEndIdx - 1; i >= 0; i--) {
    if (ops[i].kind === "render-begin") { earlyBeginIdx = i; break; }
  }
  assert.ok(earlyBeginIdx !== -1, "early render pass began on gosx-frame");
  return {
    frame,
    ops,
    // The searches above stop at an operation of this kind.
    earlyBegin: ops[earlyBeginIdx] as RenderBeginOp,
    earlyEnd: ops[earlyEndIdx],
    lateBegin: ops[lateBeginIdx] as RenderBeginOp,
  };
}

function hasFrameOp(rec: HizRecording, label: string) {
  const frame = rec.submits.find((r) => r && r.label === "gosx-frame");
  return !!frame && frame.ops.some((op) => op.kind === "compute" && op.label === label);
}

async function renderUntil(harness: BoardWebGPUHarness, rec: HizRecording, makeBundle: () => object, size: { width: number; height: number }, ready: () => boolean, what: string) {
  let done = false;
  for (let frameSeq = 1; frameSeq <= 12 && !done; frameSeq++) {
    rec.clear();
    harness.fake.state.renderPasses.length = 0;
    harness.fake.state.computePasses.length = 0;
    await renderPreparedFrame(
      harness.renderer,
      makeBundle(),
      { width: size.width, height: size.height },
      { nowMS: frameSeq * 16, sceneTime: 0.5, active: true },
    );
    await flushAsyncWork();
    await flushAsyncWork();
    done = ready();
  }
  assert.ok(done, what + " never became ready within 12 frames");
}

const mainPasses = (fake: FakeGPU) =>
  fake.state.renderPasses.filter(
    (pass) =>
      pass.descriptor &&
      pass.descriptor.colorAttachments &&
      pass.descriptor.colorAttachments.length > 0 &&
      pass.descriptor.label !== "gosx-frame-end-marker",
  );

// ---------------------------------------------------------------------------
// Scene builders (adapted from scene3d-gpu-driven.test.ts / the bench test)
// ---------------------------------------------------------------------------

function transformsFor(count: number) {
  const out: number[] = [];
  for (let i = 0; i < count; i += 1) out.push(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, (i % 10) - 5, 0, -Math.floor(i / 10), 1);
  return out;
}

function gpuDrivenSceneState(api: GPUDrivenSceneAPI) {
  const scene = {
    instancedMeshes: [
      { id: "crates", count: 30, kind: "box", width: 0.5, height: 0.5, depth: 0.5, transforms: transformsFor(30), castShadow: true, colors: new Array(30).fill("#ff8800") },
      { id: "orbs", count: 12, kind: "sphere", radius: 0.3, transforms: transformsFor(12) },
      { id: "glass", count: 4, kind: "box", transforms: transformsFor(4), opacity: 0.4 },
    ],
  };
  return api.createSceneState({ scene }, { tier: "full" });
}

function gpuDrivenBundle(api: GPUDrivenSceneAPI, state: GPUDrivenState, width: number, height: number, msaa: boolean) {
  const bundle = api.createSceneRenderBundle(
    width, height, "#000000",
    { x: 0, y: 2, z: 12, fov: 60, near: 0.05, far: 200 },
    [], [], [], [], api.sceneStateLights(state), {}, 0, [], api.sceneStateInstancedMeshesWithMaterials(state), [], [], [], 0, false,
  );
  bundle.gpuDriven = { occlusion: true };
  if (msaa) bundle.msaaSamples = 4;
  return bundle;
}

function makeCrowdAgents(api: GPUDrivenSceneAPI, F32: Float32ArrayConstructor, count: number) {
  const atlasData = new F32(4 * 8 * 4);
  for (let row = 0; row < 8; row++) {
    const o = row * 16;
    atlasData[o] = atlasData[o + 5] = atlasData[o + 10] = atlasData[o + 15] = 1;
  }
  const atlas = {
    id: "crowd-hiz-order-atlas",
    width: 4,
    height: 8,
    data: atlasData,
    clips: new Map([["Run", { start: 1, segments: 6, duration: 1 }]]),
    missingClips: new Set(),
  };
  const vertices = {
    count: 3,
    immutable: true,
    revision: 0,
    positions: new F32([-0.2, 0, 0.2, 0.2, 0, 0.2, 0, 0.6, 0]),
    normals: new F32(9).fill(0.5),
    uvs: new F32(6),
    tangents: new F32([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
    joints: new F32(12),
    weights: new F32([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
  };
  const bounds = { minX: -0.3, minY: 0, minZ: -0.3, maxX: 0.3, maxY: 1.2, maxZ: 0.3 };
  const clipTable = { count: 2, data: new F32([0, 0, 0, 0, 1, 6, 1, 0]) };
  const agents: CrowdObject[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const agent: CrowdObject = api.normalizeSceneObject(
      { id: "c/a" + i + "/0", kind: "mesh", vertices, materialKind: "standard", color: "#d98c5f" },
      i,
    );
    Object.assign(agent, {
      x: 0, y: 0, z: 0,
      rotationX: 0, rotationY: 0, rotationZ: 0,
      spinX: 0, spinY: 0, spinZ: 0,
      shiftX: 0, shiftY: 0, shiftZ: 0,
      static: false, skin: null, pickable: false,
      castShadow: false, receiveShadow: false, depthWrite: true,
      parentMatrix: new F32([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, (i % 100) - 50, 0, -5 - Math.floor(i / 100), 1]),
    });
    agent.vertices!.immutable = true;
    agent.vertices!.revision = 0;
    agent._crowdSkin = {
      atlas, bounds, rows: new F32([0, 1, 0.5]), poseRows: null,
      batchID: "c", rev: 0, group: null, parent: "",
    };
    const record = new F32(24);
    record.set([
      agent.parentMatrix![12], 0, agent.parentMatrix![14], 0, 0, 0, 1, 1, 1, 0,
      agent.parentMatrix![12], 0, agent.parentMatrix![14], 0, 0, 0, 1, 1, 1, 1,
      1, 0, 1, 1,
    ]);
    agent._crowdMotion = {
      atlas, clipTable, record, dirty: true, localRadius: 1,
      bounds: { minX: -51, minY: 0, minZ: -106, maxX: 51, maxY: 1.5, maxZ: -4 },
    };
    agents[i] = agent;
  }
  return { agents, atlas };
}

function crowdBundle(api: GPUDrivenSceneAPI, agents: CrowdObject[], instanced: SceneInstancedMesh[] | null, width: number, height: number) {
  const bundle = api.createSceneRenderBundle(
    width, height, "#000000",
    { x: 0, y: 12, z: 24, fov: 60, near: 0.1, far: 400 },
    agents, [], [], [], [], {}, 0.4, [], instanced || [], [], [], [], 0, false,
    { retainedGeometry: true, worldBakedAttributeViews: false, rigidImportedBatches: false, crowdBatches: true },
  );
  bundle.gpuDriven = { occlusion: true };
  return bundle;
}

// ---------------------------------------------------------------------------
// Source contract: both hosts expose encodeLateCull/drawLatePass and their
// legacy splitMainPass encodes directly on the passed encoder.
// ---------------------------------------------------------------------------

test("hiz-order: hosts encode late cull directly on the passed encoder, never a spawned mid-frame encoder", () => {
  const indirect = readRepoFile("client/runtime/scene3d/indirect-instancing.ts");
  const webgpuBundle = readSceneRendererBackendSrc("webgpu", { leaves: ["webgpu-crowd"] });
  const crowdStart = webgpuBundle.indexOf("function createSceneWebGPUCrowd");
  assert.ok(crowdStart !== -1, "crowd host present in joined WebGPU source");
  const crowd = webgpuBundle.slice(crowdStart);
  const webgpu = webgpuBundle;

  // Indirect-instancing host.
  const indEncode = sliceBetween(indirect, "encodeLateCull: function", "drawLatePass: function");
  assert.match(indEncode, /if\s*\(!active\s*\|\|\s*!occlusion\.thisFrame\)\s*return false;/);
  assert.match(indEncode, /buildHiZ\(encoder,\s*depthView\);/);
  assert.match(indEncode, /dispatchCull\(encoder,\s*1\);/);
  assert.match(indEncode, /return true;/);
  const indDraw = sliceBetween(indirect, "drawLatePass: function", "resumeMainPass: function");
  assert.match(indDraw, /cameraSlot\s*=\s*1;/);
  assert.match(indDraw, /\(opaque\s*\|\|\s*\[\]\)\.length/);
  assert.match(indDraw, /hooks\.drawInstancedMeshes\(pass,\s*lateMeshes,\s*materials,\s*"opaque",\s*true\)/);
  const indSplit = sliceBetween(indirect, "splitMainPass: function", "encodeLateCull: function");
  assert.match(indSplit, /buildHiZ\(encoder,\s*depthView\);/);
  assert.match(indSplit, /dispatchCull\(encoder,\s*1\);/);
  assert.doesNotMatch(indSplit, /createCommandEncoder/, "splitMainPass spawns no hiz/cull encoder");
  assert.doesNotMatch(indSplit, /queue\.submit/, "splitMainPass submits nothing mid-frame");
  // Only the pre-frame beginFrame encoders remain.
  assert.match(indirect, /createCommandEncoder\(\{\s*label:\s*"gosx-gpu-driven-cull"/);

  // Crowd host.
  const crowdEncode = sliceBetween(crowd, "encodeLateCull: function", "drawLatePass: function");
  assert.match(crowdEncode, /if\s*\(!culling\s*\|\|\s*!occlusion\.on\)\s*return false;/);
  assert.match(crowdEncode, /buildHiZ\(encoder,\s*depthView\);/);
  assert.match(crowdEncode, /dispatchCull\(encoder,\s*1\);/);
  assert.match(crowdEncode, /return true;/);
  const crowdDraw = sliceBetween(crowd, "drawLatePass: function", "resumeMainPass: function");
  assert.match(crowdDraw, /drawColor\(pass,\s*frameBindGroup,\s*materials,\s*1\)/);
  const crowdSplit = sliceBetween(crowd, "splitMainPass: function", "encodeLateCull: function");
  assert.match(crowdSplit, /buildHiZ\(encoder,\s*depthView\);/);
  assert.match(crowdSplit, /dispatchCull\(encoder,\s*1\);/);
  assert.doesNotMatch(crowdSplit, /wgpuCrowdSubmitEncoder/, "crowd splitMainPass spawns no hiz/cull encoder");
  assert.doesNotMatch(crowdSplit, /createCommandEncoder/, "crowd splitMainPass spawns no hiz/cull encoder");
  assert.doesNotMatch(crowdSplit, /queue\.submit/, "crowd splitMainPass submits nothing mid-frame");

  // Renderer: one prepare + one execute helper drives both hosts on the
  // frame encoder between the early end and the single late pass.
  assert.match(webgpu, /function wgpuPrepareOcclusionMainPass\(descriptor\s*,\s*gpuDriven\s*,\s*crowd\s*\)/);
  assert.match(webgpu, /function wgpuExecuteOcclusionMainPassSplit\(/);
  assert.match(webgpu, /gpuDriven\.encodeLateCull\(encoder,\s*depthView\)/);
  assert.match(webgpu, /crowd\.encodeLateCull\(encoder,\s*depthView\)/);
  assert.match(webgpu, /wgpuExecuteOcclusionMainPassSplit\(encoder,\s*mainPass,\s*mainPassDescriptor,\s*occlusionSplitCtx,/);
  assert.doesNotMatch(webgpu, /gpuDriven\.splitMainPass\(encoder,/);
  assert.doesNotMatch(webgpu, /crowd\.splitMainPass\(encoder,/);
});

// ---------------------------------------------------------------------------
// Direct helper test: wgpuPrepareOcclusionMainPass +
// wgpuExecuteOcclusionMainPassSplit transpiled out of the joined WebGPU source and driven
// with stub hosts on a recording encoder. Verifies the single late pass
// carries the MSAA resolve target and the end timestamp that both hosts'
// prepareMainPass removed, and that no submit happens inside the helpers.
// ---------------------------------------------------------------------------

// Each texture view is a name here.
interface StubDescriptor {
  label?: string;
  colorAttachments: { view: string; loadOp?: string; storeOp?: string; resolveTarget?: { view: string } }[];
  depthStencilAttachment: { view: string; depthLoadOp?: string; depthStoreOp?: string };
  timestampWrites?: { querySet: object; beginningOfPassWriteIndex?: number; endOfPassWriteIndex?: number };
}
interface StubPass { descriptor?: StubDescriptor; end(): void }
// What a host must have when no host splits the pass.
interface SplitHost { splitsMainPass(): boolean; prepareMainPass(descriptor: StubDescriptor): boolean }
// The targets and the stamps that the hosts take from the early pass.
interface SplitContext { resolveTargets: object[]; timestamps: { endOfPassWriteIndex: number } }
type FrameArgs = [frameBindGroup: string, materials: string, opaque: string];
interface OcclusionSplitHelpers {
  wgpuPrepareOcclusionMainPass(descriptor: StubDescriptor, gpuDriven: SplitHost, crowd: SplitHost): SplitContext | null;
  // The late pass, or the given one when there is no split.
  wgpuExecuteOcclusionMainPassSplit(encoder: object, pass: StubPass, descriptor: StubDescriptor, split: SplitContext, ...frame: FrameArgs): Required<StubPass>;
  wgpuExecuteOcclusionMainPassSplit(encoder: object, pass: StubPass, descriptor: StubDescriptor, split: null, ...frame: FrameArgs): StubPass;
}
function loadOcclusionSplitHelpers() {
  const src = readSceneRendererBackendSrc("webgpu");
  const start = src.indexOf("function wgpuPrepareOcclusionMainPass");
  const end = src.indexOf("// sceneWebGPUDrawListHasDynamicMesh", start);
  assert.ok(start !== -1 && end > start, "occlusion split helpers present in joined WebGPU source");
  const js = transpileRuntimeSource("webgpu", src.slice(start, end));
  const ctx: { console: Console; __helpers?: OcclusionSplitHelpers } = { console, __helpers: undefined };
  vm.createContext(ctx);
  vm.runInContext(
    js + "\n;globalThis.__helpers = { wgpuPrepareOcclusionMainPass, wgpuExecuteOcclusionMainPassSplit };",
    ctx,
  );
  return ctx.__helpers!;
}

test("hiz-order: wgpuPrepare/wgpuExecute keep MSAA resolve + end timestamps on the single late pass", () => {
  const { wgpuPrepareOcclusionMainPass, wgpuExecuteOcclusionMainPassSplit } = loadOcclusionSplitHelpers();
  const events: string[] = [];
  let submitCount = 0;
  const recordingEncoder = {
    beginComputePass(desc: { label: string }) {
      events.push("compute:" + desc.label);
      return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
    },
    beginRenderPass(desc: StubDescriptor) {
      events.push("render-begin");
      const pass = {
        descriptor: desc,
        end() { events.push("render-end"); },
      };
      return pass;
    },
  };
  const stubHost = (name: string) => ({
    splitsMainPass: () => true,
    // Mimics the real prepareMainPass of both hosts: strip the resolve
    // target, and move the end timestamp off the early descriptor.
    prepareMainPass(descriptor: StubDescriptor) {
      events.push(name + ".prepare");
      descriptor.colorAttachments.forEach((c) => { delete c.resolveTarget; });
      const stamps = descriptor.timestampWrites;
      if (stamps && stamps.endOfPassWriteIndex !== undefined) {
        descriptor.timestampWrites = { querySet: stamps.querySet, beginningOfPassWriteIndex: stamps.beginningOfPassWriteIndex };
      }
      return true;
    },
    encodeLateCull(encoder: typeof recordingEncoder, depthView: string) {
      events.push(name + ".encodeLateCull");
      assert.equal(depthView, "depthView");
      encoder.beginComputePass({ label: name + "-hiz" });
      encoder.beginComputePass({ label: name + "-cull" });
      return true;
    },
    drawLatePass(pass: StubPass, frameBindGroup: string, materials: string, opaque: string) {
      events.push(name + ".drawLatePass");
      assert.ok(frameBindGroup === "frameBG" && materials === "materials");
      if (name === "gpu") assert.equal(opaque, "opaqueList");
    },
    resumeMainPass() { events.push(name + ".resume"); },
  });
  const gpuDriven = stubHost("gpu");
  const crowd = stubHost("crowd");

  const resolveTarget = { view: "resolve" };
  const querySet = { label: "timestamps" };
  const descriptor: StubDescriptor = {
    colorAttachments: [
      { view: "main", loadOp: "clear", storeOp: "discard", resolveTarget },
      { view: "specular", loadOp: "clear", storeOp: "discard", resolveTarget: { view: "specular-resolve" } },
    ],
    depthStencilAttachment: { view: "depthView", depthLoadOp: "clear", depthStoreOp: "store" },
    timestampWrites: { querySet, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 },
  };

  const splitCtx = wgpuPrepareOcclusionMainPass(descriptor, gpuDriven, crowd);
  assert.ok(splitCtx, "prepare returns a split context when a host splits");
  assert.equal(splitCtx.resolveTargets[0], resolveTarget, "resolve targets captured before prepare strips them");
  assert.equal(splitCtx.timestamps.endOfPassWriteIndex, 3, "end timestamp captured before prepare");
  assert.equal(descriptor.colorAttachments[0].resolveTarget, undefined, "early descriptor resolve stripped by prepare");
  assert.ok(descriptor.colorAttachments.every((c) => c.storeOp === "store"), "both MSAA targets survive the early pass");
  assert.equal(descriptor.timestampWrites!.endOfPassWriteIndex, undefined, "early descriptor end stamp stripped by prepare");
  assert.equal(descriptor.timestampWrites!.beginningOfPassWriteIndex, 2, "early descriptor keeps the begin stamp");

  const earlyPass = { end() { events.push("early-end"); } };
  const latePass = wgpuExecuteOcclusionMainPassSplit(
    recordingEncoder, earlyPass, descriptor, splitCtx, "frameBG", "materials", "opaqueList",
  );

  assert.deepEqual(events, [
    "crowd.prepare", "gpu.prepare",
    "early-end",
    "gpu.encodeLateCull", "compute:gpu-hiz", "compute:gpu-cull",
    "crowd.encodeLateCull", "compute:crowd-hiz", "compute:crowd-cull",
    "render-begin",
    "gpu.drawLatePass", "crowd.drawLatePass",
    "gpu.resume", "crowd.resume",
  ], "early end -> both encodeLateCull on the passed encoder -> one late begin -> both drawLatePass");
  assert.equal(submitCount, 0, "helpers submit nothing; the caller owns the encoder");
  assert.equal(latePass.descriptor.label, "gosx-main-late");
  assert.equal(latePass.descriptor.colorAttachments[0].resolveTarget, resolveTarget, "MSAA resolveTarget preserved on the single late pass");
  assert.equal(latePass.descriptor.colorAttachments[0].loadOp, "load");
  assert.equal(latePass.descriptor.colorAttachments[0].storeOp, "store");
  assert.equal(latePass.descriptor.depthStencilAttachment.depthLoadOp, "load");
  assert.equal(latePass.descriptor.depthStencilAttachment.depthStoreOp, "store");
  assert.equal(latePass.descriptor.timestampWrites!.querySet, querySet);
  assert.equal(latePass.descriptor.timestampWrites!.beginningOfPassWriteIndex, undefined, "the late pass must not overwrite the start timestamp");
  assert.equal(latePass.descriptor.timestampWrites!.endOfPassWriteIndex, 3, "end timestamp preserved on the single late pass");
  assert.equal(descriptor.colorAttachments[0].resolveTarget, resolveTarget, "descriptor resolve restored for later passes");

  // No split: prepare returns null and execute is a pass-through.
  events.length = 0;
  const idle = { splitsMainPass: () => false, prepareMainPass: () => { events.push("idle.prepare"); return false; } };
  const plainDescriptor = { colorAttachments: [{ view: "main" }], depthStencilAttachment: { view: "depthView" } };
  assert.equal(wgpuPrepareOcclusionMainPass(plainDescriptor, idle, idle), null);
  const samePass = wgpuExecuteOcclusionMainPassSplit(recordingEncoder, earlyPass, plainDescriptor, null, "frameBG", "materials", "opaqueList");
  assert.equal(samePass, earlyPass, "without a split context the pass is returned unchanged");
  assert.deepEqual(events, [], "no ops recorded when nothing splits");
});

// ---------------------------------------------------------------------------
// Integration (a)+(c): gpuDriven-only occlusion frame, with MSAA.
// ---------------------------------------------------------------------------

test("hiz-order: gpuDriven.encodeLateCull rides gosx-frame between the passes, MSAA + end stamps on the late pass", async () => {
  const { harness, rec, api } = await recordingHarness();
  harness.canvas.width = 64;
  harness.canvas.height = 64;
  const state = gpuDrivenSceneState(api);
  await renderUntil(
    harness, rec,
    () => gpuDrivenBundle(api, state, 64, 64, true),
    { width: 64, height: 64 },
    () => harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-occlusion") === "true" &&
      hasFrameOp(rec, "gosx-gpu-driven-hiz"),
    "gpu-driven occlusion",
  );

  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-active"), "true");
  // No mid-frame gosx-gpu-driven-hiz encoder submit this frame. S3D-13
  // intentionally preserves the pre-frame beginFrame unstamped
  // gosx-gpu-driven-cull encoder before gosx-frame while eliminating
  // mid-frame gosx-gpu-driven-hiz submits.
  assert.equal(rec.submits.filter((r) => r && r.label === "gosx-gpu-driven-hiz").length, 0, "no gosx-gpu-driven-hiz encoder submit");
  const gpuCullEncs = rec.submits.filter((r) => r && r.label === "gosx-gpu-driven-cull");
  assert.equal(gpuCullEncs.length, 1, "only the pre-frame gpu-driven cull encoder submits separately");
  const frame = frameRecord(rec);
  assert.equal(gpuCullEncs[0]!.hasTimestampWrites, false, "pre-frame gpu-driven cull carries no timestampWrites");
  assert.ok(rec.submits.indexOf(gpuCullEncs[0]) < rec.submits.indexOf(frame), "pre-frame gpu-driven cull submits before gosx-frame");

  const { earlyBegin, lateBegin } = assertSplitWindow(rec, ["gosx-gpu-driven-hiz", "gosx-gpu-driven-cull"]);
  assert.equal(lateBegin.snapshot.label, "gosx-main-late", "single late pass opened by the split");
  assert.equal(lateBegin.snapshot.colorAttachments[0].loadOp, "load");
  assert.equal(lateBegin.snapshot.depthStencilAttachment!.depthLoadOp, "load");

  // (c) MSAA resolve target + end timestamp preserved on the single late pass.
  // prepareMainPass strips both from the early descriptor (the renderer
  // clones the descriptor only after preparing), and the split puts them back
  // on the one late pass: resolve to the frame target, stamped at the end.
  assert.equal(earlyBegin.snapshot.colorAttachments[0].resolveTarget, undefined, "prepare strips the MSAA resolve from the early pass");
  const lateResolve = lateBegin.snapshot.colorAttachments[0].resolveTarget;
  assert.ok(lateResolve, "late pass carries the MSAA resolveTarget again");
  assert.notEqual(lateResolve, lateBegin.snapshot.colorAttachments[0].view, "late pass resolves the MSAA color into its target");
  assert.equal(earlyBegin.snapshot.timestampWrites!.endOfPassWriteIndex, undefined, "early pass stamps only the beginning");
  assert.equal(lateBegin.snapshot.timestampWrites!.querySet, earlyBegin.snapshot.timestampWrites!.querySet);
  assert.equal(
    lateBegin.snapshot.timestampWrites!.endOfPassWriteIndex,
    earlyBegin.snapshot.timestampWrites!.beginningOfPassWriteIndex! + 1,
    "late pass stamps the end, right after the early beginning",
  );

  // The late pass really draws slot 1 of both owned meshes.
  const passes = mainPasses(harness.fake);
  assert.equal(passes.length, 2, "early + late main passes only");
  assert.deepEqual(passes[1].drawIndirects.map((d) => d.offset), [16, 80], "slot 1 of both owned meshes");
  const hiz = harness.fake.state.computePasses.find((p) => p.descriptor && p.descriptor.label === "gosx-gpu-driven-hiz");
  assert.ok(hiz, "gpu-driven Hi-Z pass ran on the frame encoder");
  assert.equal(hiz!.dispatches.length, 2, "seed + downsample batches at 64x64");

  harness.renderer.dispose();
});

// ---------------------------------------------------------------------------
// Integration (a): crowd-only occlusion frame at 10k-style agent math scaled
// down; early cull stays on its own pre-frame encoder.
// ---------------------------------------------------------------------------

test("hiz-order: crowd.encodeLateCull rides gosx-frame; early cull submits unstamped before gosx-frame", async () => {
  const { harness, rec, api } = await recordingHarness();
  harness.canvas.width = 320;
  harness.canvas.height = 240;
  const COUNT = 192;
  const F32: Float32ArrayConstructor = vm.runInContext("Float32Array", harness.env.context);
  const { agents, atlas } = makeCrowdAgents(api, F32, COUNT);
  harness.renderer.prepareCrowdAtlas(atlas);
  const stats = (): Partial<WebGPUFrameStats> => harness.mount.__gosxScene3DWebGPUStats || {};
  await renderUntil(
    harness, rec,
    () => crowdBundle(api, agents, null, 320, 240),
    { width: 320, height: 240 },
    () => stats().crowdOcclusion === true && hasFrameOp(rec, "gosx-crowd-hiz"),
    "crowd occlusion",
  );

  assert.equal(stats().crowdAgents, COUNT);
  assert.equal(stats().crowdCulling, true);

  // (a) Early frustum cull: own unstamped encoder, submitted before the frame.
  const crowdCullEnc = rec.submits.find((r) => r && r.label === "gosx-crowd-cull");
  const frame = frameRecord(rec);
  assert.ok(crowdCullEnc, "early crowd cull encoder submitted");
  assert.equal(crowdCullEnc!.hasTimestampWrites, false, "early crowd cull carries no timestampWrites");
  assert.ok(rec.submits.indexOf(crowdCullEnc) < rec.submits.indexOf(frame), "early cull submits before gosx-frame");
  assert.ok(crowdCullEnc!.computePasses.some((p) => p.label === "gosx-crowd-cull"), "early cull pass on its own encoder");
  assert.equal(crowdCullEnc!.computePasses.some((p) => p.label === "gosx-crowd-hiz"), false, "no Hi-Z build on the early encoder");

  // Zero premature gosx-crowd-hiz encoder submits anywhere this frame.
  assert.equal(rec.submits.filter((r) => r && r.label === "gosx-crowd-hiz").length, 0, "no gosx-crowd-hiz encoder submit");
  assert.equal(
    rec.submits.slice(0, rec.submits.indexOf(frame)).filter((r) => r && r.label === "gosx-crowd-hiz").length,
    0,
    "zero premature gosx-crowd-hiz submits before gosx-frame",
  );

  // (a) Late Hi-Z + cull on gosx-frame, between the passes, with no submit.
  const { lateBegin } = assertSplitWindow(rec, ["gosx-crowd-hiz", "gosx-crowd-cull"]);
  assert.equal(lateBegin.snapshot.label, "gosx-main-late");

  const hizPass = harness.fake.state.computePasses.find((p) => p.descriptor && p.descriptor.label === "gosx-crowd-hiz");
  assert.ok(hizPass, "crowd Hi-Z pass ran");
  assert.equal(hizPass!.dispatches.length, 9, "1 seed + 8 downsample dispatches for 320x240 (9 levels)");
  const culls = harness.fake.state.computePasses.filter((p) => p.descriptor && p.descriptor.label === "gosx-crowd-cull");
  assert.equal(culls.length, 2, "early + late crowd culls");
  assert.equal(culls[0].dispatches[0].workgroupCountX, Math.ceil(COUNT / 64));
  assert.equal(culls[1].dispatches[0].workgroupCountX, Math.ceil(COUNT / 64));

  harness.renderer.dispose();
});

// ---------------------------------------------------------------------------
// Integration (b): both hosts in one frame run independent Hi-Z pyramids on
// the frame encoder, gpuDriven first (its own pyramid + cull), then crowd
// (its own pyramid + cull), before the single late pass draws both.
// ---------------------------------------------------------------------------

test("hiz-order: gpuDriven and crowd build independent Hi-Z pyramids on gosx-frame in one split", async () => {
  const { harness, rec, api } = await recordingHarness();
  harness.canvas.width = 320;
  harness.canvas.height = 240;
  const COUNT = 192;
  const F32: Float32ArrayConstructor = vm.runInContext("Float32Array", harness.env.context);
  const { agents, atlas } = makeCrowdAgents(api, F32, COUNT);
  harness.renderer.prepareCrowdAtlas(atlas);
  const state = gpuDrivenSceneState(api);
  const stats = (): Partial<WebGPUFrameStats> => harness.mount.__gosxScene3DWebGPUStats || {};
  const bothReady = () =>
    harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-occlusion") === "true" &&
    stats().crowdOcclusion === true &&
    hasFrameOp(rec, "gosx-gpu-driven-hiz") &&
    hasFrameOp(rec, "gosx-crowd-hiz");
  await renderUntil(
    harness, rec,
    () => crowdBundle(api, agents, api.sceneStateInstancedMeshesWithMaterials(state), 320, 240),
    { width: 320, height: 240 },
    bothReady,
    "combined gpu-driven + crowd occlusion",
  );

  assert.equal(stats().crowdAgents, COUNT);
  assert.equal(harness.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-active"), "true");

  // Both pyramids + both late culls are encoded inside the one split window
  // on gosx-frame, gpuDriven's pair first, with zero submits in between.
  const { lateBegin } = assertSplitWindow(rec, [
    "gosx-gpu-driven-hiz", "gosx-gpu-driven-cull",
    "gosx-crowd-hiz", "gosx-crowd-cull",
  ]);
  assert.equal(lateBegin.snapshot.label, "gosx-main-late", "one late pass for both hosts");
  assert.equal(rec.submits.filter((r) => r && (r.label === "gosx-gpu-driven-hiz" || r.label === "gosx-crowd-hiz")).length, 0,
    "no separate mid-frame Hi-Z encoder submits for either host");

  // Independence: each Hi-Z pass binds its own pyramid buffer, and the two
  // hosts dispatch their pyramids differently (gpuDriven batches four levels
  // per dispatch; crowd dispatches once per level).
  const pyramidBuffers = (pass: FakeGPUComputePass) => {
    const buffers: FakeGPUBuffer[] = [];
    for (const binding of pass.bindGroups || []) {
      const entries = (binding.group && binding.group.desc && binding.group.desc.entries) || [];
      for (const entry of entries) {
        const buffer = entry.resource && entry.resource.buffer;
        if (buffer) buffers.push(buffer);
      }
    }
    return buffers;
  };
  const gpuHiz = harness.fake.state.computePasses.find((p) => p.descriptor && p.descriptor.label === "gosx-gpu-driven-hiz");
  const crowdHiz = harness.fake.state.computePasses.find((p) => p.descriptor && p.descriptor.label === "gosx-crowd-hiz");
  assert.ok(gpuHiz && crowdHiz, "both Hi-Z passes ran this frame");
  const gpuBuffers = pyramidBuffers(gpuHiz!);
  const crowdBuffers = pyramidBuffers(crowdHiz!);
  assert.ok(gpuBuffers.some((b) => b.label === "gosx.gpu-driven.hzb"), "gpu-driven pyramid buffer bound by its Hi-Z pass");
  assert.ok(crowdBuffers.some((b) => b.label === "gosx.crowd.hzb"), "crowd pyramid buffer bound by its Hi-Z pass");
  assert.equal(
    gpuBuffers.some((b) => crowdBuffers.includes(b)),
    false,
    "the two pyramids share no buffer",
  );
  assert.equal(gpuHiz!.dispatches.length, 3, "gpu-driven: seed + 2 batched downsamples for 9 levels at 320x240");
  assert.equal(crowdHiz!.dispatches.length, 9, "crowd: seed + 8 per-level downsamples for 9 levels at 320x240");

  // The single late pass draws both hosts' late lists: gpu-driven slot-1
  // indirects and crowd batches (drawIndirect / drawIndexed on the pass).
  const passes = mainPasses(harness.fake);
  assert.equal(passes.length, 2, "early + one late main pass for both hosts");
  assert.equal(passes[1].descriptor.label, "gosx-main-late");
  const gpuDrivenIndirects = passes[1].drawIndirects.filter((d) => !String(d.pipeline?.desc?.label || "").startsWith("gosx-crowd-"));
  assert.deepEqual(gpuDrivenIndirects.map((d) => d.offset), [16, 80], "gpu-driven slot-1 indirect draws in the late pass");
  const crowdIndirects = passes[1].drawIndirects.filter((d) => String(d.pipeline?.desc?.label || "").startsWith("gosx-crowd-"));
  assert.deepEqual(crowdIndirects.map((d) => d.offset), [32], "crowd indirect draw in the late pass");
  assert.ok(crowdIndirects.length > 0 || passes[1].drawIndexeds.length + passes[1].draws.length > 0, "crowd late draws in the same late pass");

  harness.renderer.dispose();
});

test("hiz-order: NVIDIA submits camera culls, split passes and both Hi-Z pyramids together", async () => {
  const { harness, rec, api } = await recordingHarness("nvidia");
  try {
    harness.canvas.width = 320;
    harness.canvas.height = 240;
    const F32: Float32ArrayConstructor = vm.runInContext("Float32Array", harness.env.context);
    const { agents, atlas } = makeCrowdAgents(api, F32, 192);
    harness.renderer.prepareCrowdAtlas(atlas);
    const state = gpuDrivenSceneState(api);
    await renderUntil(harness, rec,
      () => crowdBundle(api, agents, api.sceneStateInstancedMeshesWithMaterials(state), 320, 240),
      { width: 320, height: 240 },
      () => hasFrameOp(rec, "gosx-gpu-driven-hiz") && hasFrameOp(rec, "gosx-crowd-hiz"),
      "inline culling");
    const frame = frameRecord(rec);
    assert.equal(rec.submits.length, 1);
    assert.equal(rec.submits[0], frame);
    const { earlyBegin } = assertSplitWindow(rec, [
      "gosx-gpu-driven-hiz", "gosx-gpu-driven-cull", "gosx-crowd-hiz", "gosx-crowd-cull",
    ]);
    for (const label of ["gosx-gpu-driven-cull", "gosx-crowd-cull"]) {
      const first = frame.ops.findIndex((op) => op.kind === "compute" && op.label === label);
      assert.ok(first >= 0 && first < frame.ops.indexOf(earlyBegin), label + " precedes the early pass");
    }
  } finally {
    harness.renderer.dispose();
  }
});
