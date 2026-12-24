import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import type { MeasureObserver } from "./scene3d-bench-client.test.mts";
import type { FakeGPUCommandBuffer, FakeGPUPass, WebGPUFrameStats } from "./runtime-test-harness.ts";
const { readSceneCoreSource } = createRequire(import.meta.url)('./scene3d-test-source.ts');

const require = createRequire(import.meta.url);
const {
  createBoardWebGPUHarness,
  flushAsyncWork,
  renderPreparedFrame,
} = require("./runtime-test-harness.ts");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "..");

interface BenchReport { cpuSamples: number; cpuSubmitMs: { p50: number; p95: number; mean: number } }

function readRepoFile(relPath: string) {
  return fs.readFileSync(path.join(REPO_ROOT, relPath), "utf8");
}

test("scene3d-bench-client.js statsFrom aligns on p50/p95/mean", () => {
  const source = readRepoFile("examples/gosx-docs/public/scene3d-bench-client.js");
  const elements = new Map();
  for (const id of [
    "bench3d-overlay",
    "bench3d-api",
    "bench3d-gpu",
    "bench3d-copy",
    "bench3d-render-status",
    "bench3d-action-status",
    "bench3d-samples",
  ]) {
    elements.set(id, {
      textContent: "",
      listeners: {},
      getAttribute: () => "crowd",
      addEventListener(this: { listeners: Record<string, () => void> }, name: string, fn: () => void) {
        this.listeners[name] = fn;
      },
    });
  }
  const mount = {
    getAttribute: (name: string) =>
      name === "data-gosx-scene3d-renderer"
        ? "webgpu"
        : name === "data-gosx-scene3d-mounted"
          ? "true"
          : null,
  };
  let perfObs!: MeasureObserver;
  let copied!: BenchReport;
  const ctx = {
    window: {},
    console,
    URL,
    Float64Array,
    Date,
    navigator: { userAgent: "parity-test", clipboard: { writeText: async (s: string) => { copied = JSON.parse(s); } } },
    document: {
      readyState: "complete",
      addEventListener() {},
      removeEventListener() {},
      getElementById: (id: string) => elements.get(id) ?? null,
      querySelector: () => mount,
      querySelectorAll: () => [],
      createElement: () => ({ getContext: () => null }),
    },
    performance: { now: () => 100, clearMeasures() {} },
    PerformanceObserver: class {
      constructor(fn: MeasureObserver) {
        perfObs = fn;
      }
      observe() {}
    },
    requestAnimationFrame() {},
    setTimeout() {},
    setInterval() {
      return 1;
    },
    sessionStorage: { getItem: () => null },
  };
  vm.runInNewContext(source, ctx);
  for (let i = 1; i <= 20; i++) {
    perfObs({ getEntries: () => [{ name: "scene3d-render", entryType: "measure", duration: i }] });
  }
  elements.get("bench3d-copy").listeners.click();
  return Promise.resolve().then(() => {
    assert.equal(copied.cpuSamples, 20);
    assert.equal(copied.cpuSubmitMs.p50, 11); // floor(20 * 0.5) = index 10 -> 11
    assert.equal(copied.cpuSubmitMs.p95, 20); // floor(20 * 0.95) = index 19 -> 20
    assert.equal(copied.cpuSubmitMs.mean, 10.5);
  });
});

interface BenchPass { label?: string; hasTimestampWrites: boolean }
interface BenchOp { kind: string; label?: string; descriptor?: FakeGPUPass["descriptor"] }
interface BenchEncoderRecord extends BenchPass { computePasses: BenchPass[]; renderPasses: BenchPass[]; ops: BenchOp[] }
type BenchCommandBuffer = FakeGPUCommandBuffer & { _benchRecord?: BenchEncoderRecord };

test("crowd >= 10k buffer, dispatch, and indirect-draw math on fake WebGPU device", async () => {
  const encoders: BenchEncoderRecord[] = [];
  const submits: BenchEncoderRecord[] = [];
  const harness = await createBoardWebGPUHarness({ modelChunk: true,
    fresh: true,
    fakeDeviceOptions: { renderBundles: true, timestampQuery: true },
    configureDevice(device) {
      const createEncoder = device.createCommandEncoder;
      device.createCommandEncoder = function (desc) {
        const enc = createEncoder.call(this, desc);
        const record: BenchEncoderRecord = {
          label: desc && desc.label,
          computePasses: [],
          renderPasses: [],
          // Ordered within-encoder ops (S3D-13): render begins/ends and
          // compute passes in the order they were encoded on this encoder.
          ops: [],
          hasTimestampWrites: false,
        };
        encoders.push(record);
        const origCompute = enc.beginComputePass;
        enc.beginComputePass = function (pDesc) {
          const pass = origCompute.call(this, pDesc);
          const hasTS = Boolean(pDesc && pDesc.timestampWrites);
          if (hasTS) record.hasTimestampWrites = true;
          record.computePasses.push({
            label: pDesc && pDesc.label,
            hasTimestampWrites: hasTS,
          });
          record.ops.push({ kind: "compute", label: pDesc && pDesc.label });
          return pass;
        };
        const origRender = enc.beginRenderPass;
        enc.beginRenderPass = function (pDesc) {
          const pass: FakeGPUPass & { _benchEndWrapped?: boolean } = origRender.call(this, pDesc);
          const hasTS = Boolean(pDesc && pDesc.timestampWrites);
          if (hasTS) record.hasTimestampWrites = true;
          record.renderPasses.push({
            label: pDesc && pDesc.label,
            hasTimestampWrites: hasTS,
          });
          record.ops.push({ kind: "render-begin", label: pDesc && pDesc.label, descriptor: pDesc });
          if (pass && typeof pass.end === "function" && !pass._benchEndWrapped) {
            const origEnd = pass.end;
            pass.end = function (...args: []) {
              record.ops.push({ kind: "render-end", label: pDesc && pDesc.label });
              return origEnd.apply(this, args);
            };
            pass._benchEndWrapped = true;
          }
          return pass;
        };
        const origFinish = enc.finish;
        enc.finish = function () {
          const cmd: BenchCommandBuffer = origFinish.call(this);
          cmd._benchRecord = record;
          return cmd;
        };
        return enc;
      };
      const origSubmit: { apply(queue: object, commands: ArrayLike<BenchCommandBuffer[]>): void } = device.queue.submit;
      device.queue.submit = function (cmds: BenchCommandBuffer[]) {
        for (const c of cmds) submits.push(c._benchRecord!);
        return origSubmit.apply(this, arguments);
      };
    },
  });

  // Preserve buffer labels for exact byte-size verification.
  const createBuffer = harness.fake.device.createBuffer;
  harness.fake.device.createBuffer = function (desc) {
    const buf = createBuffer.call(this, desc);
    buf.label = desc && desc.label;
    return buf;
  };

  const F32 = vm.runInContext("Float32Array", harness.env.context);
  const api = harness.env.context.__gosx_scene3d_api;
  harness.canvas.width = 1280;
  harness.canvas.height = 720;

  const COUNT = 10000;
  const RECORD_FLOATS = 24;
  const CAPACITY = Math.ceil(COUNT * 1.25); // 12,500
  const atlasData = new F32(4 * 8 * 4);
  for (let row = 0; row < 8; row++) {
    const o = row * 16;
    atlasData[o] = atlasData[o + 5] = atlasData[o + 10] = atlasData[o + 15] = 1;
  }
  const atlas = {
    id: "crowd-10k-atlas",
    width: 4,
    height: 8,
    data: atlasData,
    clips: new Map([["Run", { start: 1, segments: 6, duration: 1 }]]),
    missingClips: new Set(),
  };
  const positions = [-0.2, 0, 0.2, 0.2, 0, 0.2, 0, 0.6, 0];
  const vertices = {
    count: 3,
    immutable: true,
    revision: 0,
    positions: new F32(positions),
    normals: new F32(9).fill(0.5),
    uvs: new F32(6),
    tangents: new F32([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
    joints: new F32(12),
    weights: new F32([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
  };
  const bounds = { minX: -0.3, minY: 0, minZ: -0.3, maxX: 0.3, maxY: 1.2, maxZ: 0.3 };
  const clipTable = { count: 2, data: new F32([0, 0, 0, 0, 1, 6, 1, 0]) };
  const agents = new Array(COUNT);
  for (let i = 0; i < COUNT; i++) {
    const agent = api.normalizeSceneObject(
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
    agent.vertices.immutable = true;
    agent.vertices.revision = 0;
    agent._crowdSkin = {
      atlas, bounds, rows: new F32([0, 1, 0.5]), poseRows: null,
      batchID: "c", rev: 0, group: null, parent: "",
    };
    const record = new F32(RECORD_FLOATS);
    record.set([
      agent.parentMatrix[12], 0, agent.parentMatrix[14], 0, 0, 0, 1, 1, 1, 0,
      agent.parentMatrix[12], 0, agent.parentMatrix[14], 0, 0, 0, 1, 1, 1, 1,
      1, 0, 1, 1,
    ]);
    agent._crowdMotion = {
      atlas, clipTable, record, dirty: true, localRadius: 1,
      bounds: { minX: -51, minY: 0, minZ: -106, maxX: 51, maxY: 1.5, maxZ: -4 },
    };
    agents[i] = agent;
  }

  harness.renderer.prepareCrowdAtlas(atlas);
  const makeBundle = () => {
    const b = api.createSceneRenderBundle(
      1280, 720, "#000000",
      { x: 0, y: 12, z: 24, fov: 60, near: 0.1, far: 400 },
      agents, [], [], [], [], {}, 0.4, [], [], [], [], [], 0, false,
      { retainedGeometry: true, worldBakedAttributeViews: false, rigidImportedBatches: false, crowdBatches: true },
    );
    b.gpuDriven = { occlusion: true };
    return b;
  };

  let stats: Partial<WebGPUFrameStats> = {};
  let frameSeq = 0;
  for (let i = 0; i < 6 && !stats.crowdOcclusion; i++) {
    frameSeq++;
    encoders.length = 0;
    submits.length = 0;
    harness.fake.state.computePasses.length = 0;
    harness.fake.state.renderPasses.length = 0;
    await renderPreparedFrame(
      harness.renderer,
      makeBundle(),
      { width: 1280, height: 720 },
      { nowMS: frameSeq * 16, sceneTime: 0.5, active: true },
    );
    await flushAsyncWork();
    await flushAsyncWork();
    stats = harness.mount.__gosxScene3DWebGPUStats || {};
  }

  assert.equal(stats.crowdAgents, COUNT);
  assert.equal(stats.crowdCulling, true);
  assert.equal(stats.crowdOcclusion, true);

  // Pin exact buffer byte allocations for 10,000 agents in motion mode.
  const bufSize = (label: string) => harness.fake.state.buffers.find((b) => b.label === "gosx.crowd." + label)?.size;
  assert.equal(bufSize("agents"), CAPACITY * 24 * 4, "agents buffer = ceil(N*1.25) * 96B = 1,200,000 B");
  assert.equal(bufSize("visible"), CAPACITY * 16, "visible survivor list = ceil(N*1.25) * 16B = 200,000 B");
  assert.equal(bufSize("visibility"), CAPACITY * 4, "visibility history = ceil(N*1.25) * 4B = 50,000 B");
  assert.equal(bufSize("tints"), CAPACITY * 16, "tints buffer = ceil(N*1.25) * 16B = 200,000 B");
  assert.equal(bufSize("identity"), CAPACITY * 4, "identity vertex buffer = ceil(N*1.25) * 4B = 50,000 B");
  assert.equal(bufSize("poses"), 16, "poses buffer in motion mode is 16B sentinel");

  // Pin workgroup dispatch count: ceil(10000 / 64) = 157.
  const cullPasses = harness.fake.state.computePasses.filter((p) => p.descriptor?.label === "gosx-crowd-cull");
  assert.equal(cullPasses.length, 2, "early camera cull + late occlusion cull");
  assert.equal(cullPasses[0].dispatches[0].workgroupCountX, Math.ceil(COUNT / 64));
  assert.equal(cullPasses[1].dispatches[0].workgroupCountX, Math.ceil(COUNT / 64));

  // Pin Hi-Z compute dispatches: 1280x720 -> 11 levels (640x360 down to 1x1) = 1 seed + 10 downsamples.
  const hizPass = harness.fake.state.computePasses.find((p) => p.descriptor?.label === "gosx-crowd-hiz");
  assert.ok(hizPass, "crowd Hi-Z pass ran");
  assert.equal(hizPass.dispatches.length, 11, "1 seed + 10 downsample dispatches for 1280x720");

  // Verify the Wave B Metal >= 10k fix across the WebGPU renderer & crowd module,
  // as amended by S3D-13 (hierarchical-depth submission ordering on the frame encoder):
  // 1) Early frustum cull still runs on its own unstamped gosx-crowd-cull encoder
  //    and submits before gosx-frame (beginFrame, pre-frame).
  const crowdCullEnc = submits.find((r) => r.label === "gosx-crowd-cull");
  const frameEnc = submits.find((r) => r.label === "gosx-frame");
  assert.ok(crowdCullEnc && frameEnc, "early cull and frame encoders submitted");
  assert.equal(crowdCullEnc.hasTimestampWrites, false, "crowd-cull encoder carries no timestampWrites");
  assert.ok(
    submits.indexOf(crowdCullEnc) < submits.indexOf(frameEnc),
    "early frustum cull (gosx-crowd-cull) submits unstamped before gosx-frame",
  );
  assert.ok(
    crowdCullEnc.computePasses.some((p) => p.label === "gosx-crowd-cull"),
    "early gosx-crowd-cull encoder carries the early frustum cull",
  );
  assert.equal(
    crowdCullEnc.computePasses.some((p) => p.label === "gosx-crowd-hiz"),
    false,
    "early gosx-crowd-cull encoder carries no Hi-Z build",
  );

  // 2) S3D-13: under occlusion:true, gosx-crowd-hiz and the late gosx-crowd-cull
  //    are encoded directly on gosx-frame, after the early render pass ends and
  //    before the late render pass begins. No premature gosx-crowd-hiz encoder
  //    is spawned or submitted mid-frame.
  assert.equal(
    submits.filter((r) => r.label === "gosx-crowd-hiz").length,
    0,
    "no separate gosx-crowd-hiz encoder is submitted this frame",
  );
  assert.equal(
    submits.slice(0, submits.indexOf(frameEnc)).filter((r) => r.label === "gosx-crowd-hiz").length,
    0,
    "zero premature gosx-crowd-hiz encoder submits before gosx-frame",
  );
  assert.ok(frameEnc.hasTimestampWrites, "gosx-frame carries timestampWrites");
  const frameComputeLabels = frameEnc.computePasses.map((p) => p.label);
  assert.ok(frameComputeLabels.includes("gosx-crowd-hiz"), "gosx-crowd-hiz runs on gosx-frame between the split passes");
  assert.ok(frameComputeLabels.includes("gosx-crowd-cull"), "late gosx-crowd-cull runs on gosx-frame between the split passes");
  const frameOps = frameEnc.ops || [];
  const hizOpIdx = frameOps.findIndex((op) => op.kind === "compute" && op.label === "gosx-crowd-hiz");
  const lateCullOpIdx = frameOps.findIndex(
    (op, i) => i > hizOpIdx && op.kind === "compute" && op.label === "gosx-crowd-cull",
  );
  const earlyEndOpIdx = frameOps.findIndex((op, i) => i < hizOpIdx && op.kind === "render-end");
  const lateBeginOpIdx = frameOps.findIndex(
    (op, i) => i > lateCullOpIdx && op.kind === "render-begin",
  );
  assert.ok(hizOpIdx !== -1 && lateCullOpIdx !== -1, "Hi-Z and late cull encoded on gosx-frame");
  assert.ok(earlyEndOpIdx !== -1 && earlyEndOpIdx < hizOpIdx, "early render pass ends before the Hi-Z build on gosx-frame");
  assert.ok(hizOpIdx < lateCullOpIdx, "gosx-crowd-hiz precedes the late gosx-crowd-cull on gosx-frame");
  assert.ok(lateBeginOpIdx !== -1 && lateCullOpIdx < lateBeginOpIdx, "late render pass begins after the late cull on gosx-frame");
  assert.equal(frameOps[lateBeginOpIdx].descriptor!.colorAttachments[0].loadOp, "load", "late pass loads color");
  assert.equal(frameOps[lateBeginOpIdx].descriptor!.depthStencilAttachment!.depthLoadOp, "load", "late pass loads depth");

  harness.renderer.dispose();
});

test("pin source-level Metal >= 10k crowd limits and fixed guards across renderer files", () => {
  const webgpuBundleSrc = readSceneRendererBackendSrc("webgpu", { leaves: ["webgpu-crowd"] });
  const crowdIdx = webgpuBundleSrc.indexOf("function createSceneWebGPUCrowd");
  assert.ok(crowdIdx !== -1, "createSceneWebGPUCrowd present in canonical WebGPU renderer source");
  const crowdTS = webgpuBundleSrc.slice(crowdIdx);
  const indirectTS = readRepoFile("client/runtime/scene3d/indirect-instancing.ts");
  const elioTS = readRepoFile("client/runtime/scene3d/elio-graph-compute.ts");
  const webgpuTS = webgpuBundleSrc;
  const sceneCoreTS = readSceneCoreSource();
  const workloadsGO = readRepoFile("examples/gosx-docs/app/demos/scene3d-bench/v060_workloads.go");

  // 1. Existing docs demo workload baseline remains intact (out of runtime scope).
  assert.match(workloadsGO, /const\s+benchCrowdSeatCeiling\s*=\s*5000/);

  // 2. Both indirect-instancing.ts and crowd module now enforce maxStorageBufferBindingSize,
  //    maxBufferSize, and maxComputeWorkgroupsPerDimension (2D workgroup dispatch tiling + chunking).
  assert.match(indirectTS, /sceneGPUDrivenMaxInstances/);
  assert.match(indirectTS, /maxStorageBufferBindingSize/);
  assert.match(indirectTS, /maxBufferSize/);
  assert.match(indirectTS, /maxComputeWorkgroupsPerDimension/);
  assert.match(indirectTS, /65535\s*\*\s*64/);
  assert.match(crowdTS, /maxStorageBufferBindingSize/, "crowd module enforces maxStorageBufferBindingSize");
  assert.match(crowdTS, /maxBufferSize/, "crowd module enforces maxBufferSize");
  assert.match(crowdTS, /maxComputeWorkgroupsPerDimension/, "crowd module enforces 2D workgroup dispatch limit");

  // 3. Both indirect-instancing.ts and crowd module use bounded onSubmittedWorkDone deferred buffer release.
  assert.match(indirectTS, /onSubmittedWorkDone/);
  assert.match(crowdTS, /onSubmittedWorkDone/, "crowd module defers resized/stale buffer destruction safely");

  // 4. S3D-13: the renderer splits the main pass once via
  //    wgpuExecuteOcclusionMainPassSplit, which ends the early pass, drives each
  //    host's encodeLateCull on the frame encoder, then opens the late pass and
  //    draws through drawLatePass. Unverified adapters keep the separate
  //    frustum encoder. The Hi-Z dispatches stay on the frame encoder.
  assert.match(webgpuTS, /bundle\.gpuDriven && !s\.inlineCull \? s\.device\.createCommandEncoder/);
  assert.match(indirectTS, /!frame\.inlineCull && typeof device\.createCommandEncoder/);
  assert.match(webgpuTS, /gpuDriven\.beginFrame\(bundle,\s*encoder,/);
  assert.match(webgpuTS, /wgpuExecuteOcclusionMainPassSplit/);
  assert.match(webgpuTS, /encodeLateCull/);
  assert.match(indirectTS, /encodeLateCull/);
  assert.match(crowdTS, /encodeLateCull/);
  assert.match(indirectTS, /drawLatePass/);
  assert.match(crowdTS, /drawLatePass/);
  assert.match(indirectTS, /createCommandEncoder\(\{\s*label:\s*"gosx-gpu-driven-cull"/);
  assert.doesNotMatch(webgpuTS, /crowd\.splitMainPass\(encoder,/);
  assert.doesNotMatch(webgpuTS, /gpuDriven\.splitMainPass\(encoder,/);
  assert.doesNotMatch(indirectTS, /createCommandEncoder\(\{\s*label:\s*"gosx-gpu-driven-hiz"/);
  assert.doesNotMatch(crowdTS, /wgpuCrowdSubmitEncoder\(device,\s*encoder,\s*"gosx-crowd-hiz"/);
  assert.match(indirectTS, /_gosxSplit/);
  assert.match(crowdTS, /_gosxSplit/);

  // 5. elio-graph-compute.ts documents the ~400 compute-pass + timestampWrites Metal limit and guards inline timing.
  assert.match(elioTS, /Insufficient Memory/);
  assert.match(elioTS, /!host\.inlineTiming/);
  assert.doesNotMatch(elioTS, /if\s*\(host\.inlineTiming\)\s*\{\s*stampPass\(encoder/);

  // 6. Crowd module coalesces compatible _crowdSkin records (including translucent batches) to eliminate 7*N explosion.
  assert.match(sceneCoreTS, /if\s*\(renderPass\s*!==\s*"opaque"\)/);
  assert.match(crowdTS, /wgpuCrowdCoalesceGroup/);
  assert.match(crowdTS, /wgpuCrowdChunkBatch/);
});
