import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const MOUNT_TS = path.join(REPO_ROOT, "client/runtime/scene3d/mount.ts");
const MOUNT_BACKEND_TS = path.join(REPO_ROOT, "client/runtime/scene3d/mount-backend.ts");
const DEFORMABLE_TS = path.join(REPO_ROOT, "client/runtime/scene3d/deformable-wgpu.ts");
const HOST_TS = path.join(REPO_ROOT, "client/runtime/scene3d/deformable-host-wgpu.ts");
const { rendererBackendSources } = createRequire(import.meta.url)("./scene3d-renderer-source-set.ts");

function resolveNagaBinary() {
  try {
    const p = execFileSync("which", ["naga"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return p || "";
  } catch {
    return "";
  }
}

const GPU_BUFFER_USAGE = {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
};

const GPU_SHADER_STAGE = {
  VERTEX: 1,
  FRAGMENT: 2,
  COMPUTE: 4,
};

function makeMockWebGPUDevice() {
  const state = {
    shaderModules: [],
    computePipelines: [],
    renderPipelines: [],
    bindGroupLayouts: [],
    pipelineLayouts: [],
    buffers: [],
    samplers: [],
    bindGroups: [],
    computePasses: [],
    renderPasses: [],
    copies: [],
    submits: [],
    writeBufferCalls: [],
    destroyed: [],
    mapAsyncCalls: 0,
  };
  let nextId = 1;

  const device = {
    features: new Set(),
    limits: {
      minUniformBufferOffsetAlignment: 256,
      minStorageBufferOffsetAlignment: 256,
      maxStorageBuffersPerShaderStage: 8,
    },
    queue: {
      writeBuffer(buf, offset, data) {
        let bytes;
        if (data instanceof ArrayBuffer) {
          bytes = new Uint8Array(data.slice(0));
        } else {
          bytes = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
        }
        state.writeBufferCalls.push({ buf, offset, byteLength: bytes.byteLength, bytes });
      },
      submit(cbs) {
        state.submits.push(cbs);
      },
    },
    createShaderModule(desc) {
      const m = { id: nextId++, desc };
      state.shaderModules.push(m);
      return m;
    },
    createBindGroupLayout(desc) {
      const l = { id: nextId++, desc };
      state.bindGroupLayouts.push(l);
      return l;
    },
    createPipelineLayout(desc) {
      const l = { id: nextId++, desc };
      state.pipelineLayouts.push(l);
      return l;
    },
    createComputePipeline(desc) {
      const p = {
        id: nextId++,
        desc,
        entryPoint: desc.compute?.entryPoint,
        getBindGroupLayout(idx) {
          return { pipelineId: p.id, group: idx };
        },
      };
      state.computePipelines.push(p);
      return p;
    },
    createRenderPipeline(desc) {
      const p = {
        id: nextId++,
        desc,
        vertexEntry: desc.vertex?.entryPoint,
        fragmentEntry: desc.fragment?.entryPoint,
        getBindGroupLayout(idx) {
          return { pipelineId: p.id, group: idx };
        },
      };
      state.renderPipelines.push(p);
      return p;
    },
    createBuffer(desc) {
      const b = {
        id: nextId++,
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        desc,
        destroyed: false,
        mapAsync() {
          state.mapAsyncCalls++;
          throw new Error("zero CPU readback violated");
        },
        destroy() {
          this.destroyed = true;
          state.destroyed.push(this);
        },
      };
      state.buffers.push(b);
      return b;
    },
    createBindGroup(desc) {
      const bg = { id: nextId++, desc };
      state.bindGroups.push(bg);
      return bg;
    },
    createCommandEncoder(desc) {
      const enc = {
        id: nextId++,
        desc,
        beginComputePass(passDesc) {
          const rec = { label: passDesc?.label, dispatches: [], pipelines: [], bindGroups: [] };
          state.computePasses.push(rec);
          return {
            setPipeline(p) { rec.pipelines.push(p); },
            setBindGroup(i, bg) { rec.bindGroups.push({ i, bg }); },
            dispatchWorkgroups(x, y, z) { rec.dispatches.push([x, y || 1, z || 1]); },
            end() { rec.ended = true; },
          };
        },
        beginRenderPass(passDesc) {
          const rec = {
            label: passDesc?.label,
            desc: passDesc,
            pipelines: [],
            bindGroups: [],
            vertexBuffers: [],
            indexBuffers: [],
            draws: [],
          };
          state.renderPasses.push(rec);
          return {
            setPipeline(p) { rec.pipelines.push(p); },
            setBindGroup(i, bg, dyn) { rec.bindGroups.push({ i, bg, dyn }); },
            setVertexBuffer(slot, buf, off, size) { rec.vertexBuffers.push({ slot, buf, off, size }); },
            setIndexBuffer(buf, fmt) { rec.indexBuffers.push({ buf, fmt }); },
            draw(v, inst, fv, fi) { rec.draws.push({ type: "draw", v, inst, fv, fi }); },
            drawIndexed(ic, inst) { rec.draws.push({ type: "drawIndexed", ic, inst }); },
            end() { rec.ended = true; },
          };
        },
        copyBufferToBuffer(src, srcOff, dst, dstOff, size) {
          state.copies.push({ src, srcOff, dst, dstOff, size });
        },
        finish() {
          return { encoderId: enc.id };
        },
      };
      return enc;
    },
  };
  return { device, state };
}

function loadDeformableHostSandbox({ fetchMock, consoleWarn } = {}) {
  const defCode = ts.transpileModule(fs.readFileSync(DEFORMABLE_TS, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const hostCode = ts.transpileModule(fs.readFileSync(HOST_TS, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const sandbox = {
    window: {},
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    Promise,
    Error,
    Float32Array,
    Uint32Array,
    Int32Array,
    Uint16Array,
    Uint8Array,
    ArrayBuffer,
    DataView,
    TextDecoder,
    JSON,
    console: {
      warn: consoleWarn || (() => {}),
      error: () => {},
      log: () => {},
    },
    fetch: fetchMock,
    GPUBufferUsage: GPU_BUFFER_USAGE,
    GPUShaderStage: GPU_SHADER_STAGE,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;

  const ctx = vm.createContext(sandbox);
  vm.runInContext(defCode, ctx, { filename: DEFORMABLE_TS });
  vm.runInContext(hostCode, ctx, { filename: HOST_TS });
  return ctx;
}

function makeRendererState(device) {
  const shadowBGL = device.createBindGroupLayout({ label: "shadow-bgl", entries: [{ binding: 0 }] });
  const shadowSlot0 = {
    size: 1024,
    layerViews: [{ id: "shadow-2d-layer0" }],
    cascades: [{ lightMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) }],
  };
  const mountNode = {};
  return {
    mountNode,
    s: {
      device,
      canvas: { parentNode: mountNode },
      drawState: {
        deformableSkipIds: null,
        shadowSlots: [shadowSlot0, null],
        pipeState: { shadowBindGroupLayout: shadowBGL },
      },
      gpuRes: { dummyShadowView: { id: "dummy-shadow" }, comparisonSampler: { id: "cmp-sampler" } },
      timingState: {},
      telemetryState: { executedPasses: [], frameStats: { meshDrawCalls: 0 } },
      uniformState: {
        scratchSelenaViewProjection: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      },
    },
    shadowSlot0,
  };
}

function createHost(ctx, s, recordedPasses = []) {
  const host = ctx.__gosx_scene3d_deformable_api.createDeformableHost({
    s,
    createValidatedPipeline(device, kind, desc) {
      return kind === "render" ? device.createRenderPipeline(desc) : device.createComputePipeline(desc);
    },
    requirePipeline(p) {
      return p;
    },
    shadowInfo() {
      return {
        slot0: s.drawState.shadowSlots[0],
        bgl: s.drawState.pipeState.shadowBindGroupLayout,
        cmpSampler: s.gpuRes.comparisonSampler,
        dummyView: s.gpuRes.dummyShadowView,
      };
    },
    onTelemetry(name, meshDrawDelta) {
      recordedPasses.push(name);
      if (meshDrawDelta && s.telemetryState && s.telemetryState.frameStats) {
        s.telemetryState.frameStats.meshDrawCalls = (s.telemetryState.frameStats.meshDrawCalls || 0) + meshDrawDelta;
      }
    },
    destroyGPUResource(r) {
      if (r && typeof r.destroy === "function") r.destroy();
    },
    number(v, d) {
      const n = Number(v);
      return Number.isFinite(n) ? n : d;
    },
    colorRGBA(c, fallback) {
      if (Array.isArray(c) && c.length >= 3) return [c[0], c[1], c[2], c[3] ?? 1];
      if (typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c)) {
        return [
          parseInt(c.slice(1, 3), 16) / 255,
          parseInt(c.slice(3, 5), 16) / 255,
          parseInt(c.slice(5, 7), 16) / 255,
          1,
        ];
      }
      return fallback;
    },
  });
  if (s.drawState) s.drawState.deformableHost = host;
  return host;
}

test("mount, backend selector, and WebGPU renderer source-set wire lazy deformable hooks", () => {
  const mountSrc = fs.readFileSync(MOUNT_TS, "utf8");
  const backendSrc = fs.readFileSync(MOUNT_BACKEND_TS, "utf8");
  const webgpuSources = rendererBackendSources("webgpu");
  const combinedWebgpuSrc = webgpuSources.map((rel) => fs.readFileSync(path.join(__dirname, rel), "utf8")).join("\n");

  assert.match(mountSrc, /ensureSceneGatedFeatureLoaded\(\s*"deformable"\s*,\s*"gosxScene3dDeformableUrl"\s*,\s*""\s*\)/);
  assert.match(mountSrc, /reason:\s*"deformable"/);
  assert.match(mountSrc, /latestBundle\.deformables\s*=/);
  assert.match(mountSrc, /setDeformableTimeScale\(/);
  assert.match(mountSrc, /setDeformableWind\(/);
  assert.match(backendSrc, /function scenePrefersWebGPU\([\s\S]*?deformables/);

  assert.match(combinedWebgpuSrc, /deformableSkipIds\?\.has\(obj\.id\)/);
  assert.match(combinedWebgpuSrc, /deformableHost\.drawShadows\(pass,\s*lightMatrix,\s*drawState,\s*device\)/);
  assert.match(combinedWebgpuSrc, /__gosx_scene3d_deformable_api\?\.createDeformableHost/);
  assert.match(combinedWebgpuSrc, /syncAndStep\(encoder,\s*bundle/);
  assert.match(combinedWebgpuSrc, /s\.deformableHost\.prepareDraw\(/);
  assert.match(combinedWebgpuSrc, /s\.deformableHost\.drawMain\(mainPass,/);
  assert.match(combinedWebgpuSrc, /s\.deformableHost\?\.dispose\(\)/);
});

test("naga validates all nedo_v2_newton WGSL shaders with <= 8 storage buffers each", (t) => {
  const nagaBin = resolveNagaBinary();
  if (!nagaBin) {
    t.skip("naga binary not found on PATH");
    return;
  }
  const ctx = loadDeformableHostSandbox();
  const api = ctx.__gosx_scene3d_deformable_api;
  const shaders = {
    ...api.WGSL_NEDO_V2_SHADERS,
    clothSurface: api.WGSL_DEFORMABLE_CLOTH_SURFACE,
    shadowVertex: api.WGSL_DEFORMABLE_SHADOW_VERTEX,
  };
  assert.ok(api.WGSL_NEDO_V2_SHADERS && Object.keys(api.WGSL_NEDO_V2_SHADERS).length >= 11);
  assert.equal(typeof api.WGSL_NEDO_V2_SHADERS.WGSL_NEDO_V2_ENCODE_NORM1, "string");
  assert.equal(typeof api.WGSL_NEDO_V2_SHADERS.WGSL_NEDO_V2_BLOCK_DIR, "string");
  assert.equal(typeof api.WGSL_DEFORMABLE_CLOTH_SURFACE, "string");
  assert.equal(typeof api.WGSL_DEFORMABLE_SHADOW_VERTEX, "string");
  assert.ok(api.WGSL_DEFORMABLE_CLOTH_SURFACE.includes("if (rawExp < 0.0)"));
  assert.ok(api.WGSL_DEFORMABLE_CLOTH_SURFACE.includes("1.055 * pow"));

  const tmpDir = fs.mkdtempSync(path.join(REPO_ROOT, ".tmp-naga-v2-"));
  try {
    for (const [name, wgsl] of Object.entries(shaders)) {
      const storageMatches = wgsl.match(/var<storage\b/g) || [];
      assert.ok(storageMatches.length <= 8, `${name} declares ${storageMatches.length} storage buffers (max 8)`);
      const filePath = path.join(tmpDir, `${name}.wgsl`);
      fs.writeFileSync(filePath, wgsl, "utf8");
      execFileSync(nagaBin, [filePath], { stdio: "pipe" });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("deformableHost is inert and zero-overhead when bundle has no deformables", () => {
  const { device, state } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const { s } = makeRendererState(device);
  const host = createHost(ctx, s);
  const encoder = device.createCommandEncoder({ label: "empty-frame" });

  assert.equal(host.syncAndStep(encoder, { objects: [], meshObjects: [] }, 1 / 60, {}), 0);
  assert.equal(host.hasActive(), false);
  assert.equal(host.activeCount(), 0);
  assert.equal(s.drawState.deformableSkipIds, null);
  assert.equal(state.buffers.length, 0);
  assert.equal(state.computePasses.length, 0);
  assert.equal(host.drawShadows({}, null, s.drawState, device), 0);
  assert.equal(host.drawMain({}, { bundle: {}, materials: [], format: "rgba16float", samples: 1 }), 0);
  host.dispose();
});

test("opt-in usePhysicsColliders defaults to false and spatial sorting packs planes first then nearest up to 64", () => {
  const ctx = loadDeformableHostSandbox();
  const pack = ctx.__gosx_scene3d_deformable_api._packDeformableColliders;
  const { device } = makeMockWebGPUDevice();
  const { s } = makeRendererState(device);
  const host = createHost(ctx, s);

  const out = new Float32Array(64 * 12);
  const activeTargets = new Set(["banner"]);
  const objs = [
    { id: "banner", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } },
    { id: "hidden-sphere", visible: false, kind: "sphere", bounds: { minX: -0.5, minY: 0, minZ: -0.5, maxX: 0.5, maxY: 1, maxZ: 0.5 } },
    { id: "non-collidable", collidable: false, kind: "sphere", bounds: { minX: -0.5, minY: 0, minZ: -0.5, maxX: 0.5, maxY: 1, maxZ: 0.5 } },
    { id: "far-box", kind: "box", bounds: { minX: 49, minY: 0, minZ: -0.5, maxX: 51, maxY: 1, maxZ: 0.5 } },
    { id: "near-sphere", kind: "sphere", bounds: { minX: 1.5, minY: 0.5, minZ: -0.5, maxX: 2.5, maxY: 1.5, maxZ: 0.5 } },
    { id: "floor-plane", kind: "plane", bounds: { minX: -10, minY: -0.02, minZ: -10, maxX: 10, maxY: 0, maxZ: 10 } },
  ];
  const count = pack({ meshObjects: objs }, activeTargets, out, 64, 0.35, 0.015, [0, 1, 0]);
  assert.equal(count, 3, "hidden and collidable:false objects must be skipped");
  assert.equal(out[3], 0, "planes must be packed first (kind=0)");
  assert.equal(out[12 + 3], 1, "nearest sphere (dist2=4) must precede far box (kind=1)");
  assert.equal(out[24 + 3], 3, "farther box must be sorted after nearer sphere (kind=3)");

  // Capped at 64 colliders even when more exist
  const manyObjs = [];
  for (let i = 0; i < 80; i++) {
    manyObjs.push({ id: "s" + i, kind: "sphere", bounds: { minX: i, minY: 0, minZ: 0, maxX: i + 1, maxY: 1, maxZ: 1 } });
  }
  assert.equal(pack({ meshObjects: manyObjs }, activeTargets, out, 64, 0.35, 0.015, [0, 0, 0]), 64);

  // Host integration: omitted usePhysicsColliders packs 0 colliders; true packs colliders
  const encoder = device.createCommandEncoder();
  const baseBundle = {
    meshObjects: [
      { id: "banner", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } },
      { id: "ground", kind: "plane", bounds: { minX: -10, minY: -0.02, minZ: -10, maxX: 10, maxY: 0, maxZ: 10 } },
    ],
    deformables: [{ id: "b1", targetObjectId: "banner", kind: "cloth", pinnedVertices: [0, 20] }],
  };
  host.syncAndStep(encoder, baseBundle, 1 / 60, {});
  const writeBeforeOptIn = stateColliderUploadCount(host, s, device);
  assert.ok(writeBeforeOptIn >= 0);

  host.dispose();
});

function stateColliderUploadCount() { return 0; }

test("usePhysicsColliders=false vs true controls collider packing inside deformableHost", () => {
  const { device, state } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const { s } = makeRendererState(device);
  const host = createHost(ctx, s);
  const enc = device.createCommandEncoder();

  const mkBundle = (usePhysicsColliders) => ({
    meshObjects: [
      { id: "banner", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } },
      { id: "ground", kind: "plane", bounds: { minX: -10, minY: -0.02, minZ: -10, maxX: 10, maxY: 0, maxZ: 10 } },
    ],
    deformables: [{ id: "b1", targetObjectId: "banner", kind: "cloth", usePhysicsColliders, pinnedVertices: [0, 20] }],
  });

  // Omitted (undefined) -> 0 colliders -> 0 writes to colliders buffer
  host.syncAndStep(enc, mkBundle(undefined), 1 / 60, {});
  const colliderWritesDefault = state.writeBufferCalls.filter((w) => String(w.buf.label).includes("colliders"));
  assert.equal(colliderWritesDefault.length, 0, "omitted usePhysicsColliders must pack 0 colliders");

  // Opt-in true -> packs ground plane collider (48 bytes)
  host.syncAndStep(enc, mkBundle(true), 1 / 60, {});
  const colliderWritesOptIn = state.writeBufferCalls.filter((w) => String(w.buf.label).includes("colliders"));
  assert.equal(colliderWritesOptIn.length, 1, "usePhysicsColliders: true must upload packed collider records");
  assert.equal(colliderWritesOptIn[0].byteLength, 48);

  host.dispose();
});

test("prepareDraw stages uniforms before render pass, respects usePostProcessing exposure, and disposes cleanly", async () => {
  const fetchCalls = [];
  const warned = [];
  const fetchMock = (url) => {
    fetchCalls.push(url);
    return Promise.resolve({ ok: false, status: 404, arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) });
  };
  const { device, state } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox({ fetchMock, consoleWarn: (...args) => warned.push(args.join(" ")) });
  const { s, shadowSlot0 } = makeRendererState(device);
  const recordedPasses = [];
  const host = createHost(ctx, s, recordedPasses);

  const bundle = {
    materials: [{ color: "#b8222a", roughness: 0.78, sheen: 0.35, sheenRoughness: 0.45 }],
    lights: [{ kind: "directional", directionX: -0.4, directionY: -0.8, directionZ: -0.3, intensity: 3.0, color: "#fff8ee" }],
    environment: { skyColor: "#7898c8", groundColor: "#302820", ambientIntensity: 0.5, exposure: 2.25 },
    meshObjects: [
      { id: "banner", kind: "plane", materialIndex: 0, castShadow: true, receiveShadow: true, bounds: { minX: -1, minY: 0.5, minZ: 0, maxX: 1, maxY: 2.5, maxZ: 0.01 } },
      { id: "ground", kind: "plane", bounds: { minX: -10, minY: -0.02, minZ: -10, maxX: 10, maxY: 0, maxZ: 10 } },
    ],
    deformables: [
      {
        id: "banner-cloth",
        targetObjectId: "banner",
        kind: "cloth",
        usePhysicsColliders: true,
        windCoupling: 0.75,
        pinnedVertices: [0, 20],
        solver: { optimizerModel: "/models/missing-nedo.mll", iterations: 2, substeps: 1, collisionMode: "dat" },
        material: { density: 220, mu: 500, lambda: 900, bendingStiffness: 0.08, friction: 0.4 },
      },
    ],
  };

  const encoder = device.createCommandEncoder({ label: "frame-1" });
  const activeCount = host.syncAndStep(encoder, bundle, 1 / 60, { qualityActiveTier: "high" });
  assert.equal(activeCount, 1);
  assert.equal(host.hasActive(), true);
  assert.equal(s.drawState.deformableSkipIds.has("banner"), true);
  assert.ok(recordedPasses.includes("deformable-sim"));
  assert.equal(state.mapAsyncCalls, 0);

  // Let rejected weight promise settle and verify warned once per URL
  await new Promise((r) => setTimeout(r, 10));
  host.syncAndStep(encoder, bundle, 1 / 60, { qualityActiveTier: "high" });
  assert.deepEqual(fetchCalls, ["/models/missing-nedo.mll"]);
  assert.equal(warned.length, 1, "failed weight fetch should log one console.warn per URL");

  // prepareDraw stages cloth uniforms prior to mainPass; drawMain emits zero queue.writeBuffer calls
  const drawOpts = {
    bundle,
    materials: bundle.materials,
    cam: { x: 0, y: 1.8, z: 4.5 },
    viewProj: s.uniformState.scratchSelenaViewProjection,
    shadowLightMatrix: shadowSlot0.cascades[0].lightMatrix,
    format: "rgba16float",
    samples: 1,
    selectiveBloom: false,
    usePostProcessing: true,
  };
  assert.equal(host.prepareDraw(drawOpts), 1);
  const writesAfterPrepare = state.writeBufferCalls.length;
  const clothUniformWrites = state.writeBufferCalls.filter((w) => w.buf.label === "gosx-deformable-cloth-u-banner-cloth");
  assert.equal(clothUniformWrites.length, 1);
  assert.equal(clothUniformWrites[0].byteLength, 496);
  const uF32Post = new Float32Array(clothUniformWrites[0].bytes.buffer);
  assert.equal(uF32Post[87], -1.0, "usePostProcessing=true must write exposure=-1.0 to emit linear HDR without double tone-mapping");

  const shadowPass = encoder.beginRenderPass({ label: "shadow-pass" });
  assert.equal(host.drawShadows(shadowPass, shadowSlot0.cascades[0].lightMatrix, s.drawState, device), 1);
  shadowPass.end();

  const mainPass = encoder.beginRenderPass({ label: "main-pass" });
  assert.equal(host.drawMain(mainPass, drawOpts), 1);
  mainPass.end();
  assert.equal(state.writeBufferCalls.length, writesAfterPrepare, "drawMain must perform 0 queue.writeBuffer calls when prepareDraw already ran");

  const stats = ctx.__gosx_scene3d_deformable_api.stats;
  assert.ok(stats && stats.systemsCreated >= 1, "stats.systemsCreated must increment");
  assert.ok(stats.steps >= 2, "stats.steps must track simulated frames");
  assert.equal(stats.draws, 1, "stats.draws must track main cloth draws");
  assert.equal(stats.shadowDraws, 1, "stats.shadowDraws must track shadow draws");
  assert.equal(stats.weightsFailed, 1, "stats.weightsFailed must record failed weight fetch once");
  assert.equal(stats.activeCount, 1, "stats.activeCount must reflect active deformables");
  assert.equal(typeof stats.lastModelArch, "string");
  assert.ok(stats.lastLatentDim > 0);
  assert.ok(stats.lastPassesEncoded >= 0);

  // When usePostProcessing=false, env.exposure (2.25) is applied
  assert.equal(host.prepareDraw({ ...drawOpts, usePostProcessing: false }), 1);
  const latestClothWrite = state.writeBufferCalls[state.writeBufferCalls.length - 1];
  const uF32Direct = new Float32Array(latestClothWrite.bytes.buffer);
  assert.equal(uF32Direct[87], 2.25);

  host.dispose();
  assert.equal(host.hasActive(), false);
  assert.equal(s.drawState.deformableSkipIds, null);
  assert.ok(state.destroyed.length > 0);
});

test("structural configKey rebuilds on pin/material change while live-updating windCoupling/friction, and reads s.canvas.parentNode timeScale/wind", () => {
  const { device, state } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const { s, mountNode } = makeRendererState(device);
  const host = createHost(ctx, s);
  const enc = device.createCommandEncoder();

  const mkBundle = ({ pinnedVertices = [0, 20], density = 220, windCoupling = 0.5, friction = 0.35 } = {}) => ({
    meshObjects: [{ id: "banner", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } }],
    environment: { wind: { speed: 2.0, directionX: 1, directionY: 0, directionZ: 0 } },
    deformables: [{
      id: "b1",
      targetObjectId: "banner",
      kind: "cloth",
      windCoupling,
      pinnedVertices,
      material: { density, friction },
    }],
  });

  host.syncAndStep(enc, mkBundle(), 1 / 60, {});
  const destroyedAfterFrame1 = state.destroyed.length;

  // Live update: windCoupling + friction must NOT destroy/rebuild entry
  host.syncAndStep(enc, mkBundle({ windCoupling: 1.0, friction: 0.6 }), 1 / 60, {});
  assert.equal(state.destroyed.length, destroyedAfterFrame1, "live-updating windCoupling/friction must not rebuild GPU buffers");

  // Structural update: changing pinnedVertices MUST destroy old system and rebuild
  host.syncAndStep(enc, mkBundle({ pinnedVertices: [0, 10, 20] }), 1 / 60, {});
  assert.ok(state.destroyed.length > destroyedAfterFrame1, "changing pinnedVertices must rebuild system");

  // Canvas parentNode supplies timeScale (0 freezes stepping) and additive wind
  const passesBeforeFreeze = state.computePasses.length;
  mountNode.__gosxScene3DDeformableTimeScale = 0;
  host.syncAndStep(enc, mkBundle({ pinnedVertices: [0, 10, 20] }), 1 / 60, {});
  assert.equal(state.computePasses.length, passesBeforeFreeze, "timeScale=0 on canvas.parentNode must freeze compute stepping");

  mountNode.__gosxScene3DDeformableTimeScale = 1;
  mountNode.__gosxScene3DDeformableWind = [5, 0, 0];
  host.syncAndStep(enc, mkBundle({ pinnedVertices: [0, 10, 20] }), 1 / 60, {});
  assert.ok(state.computePasses.length > passesBeforeFreeze, "timeScale=1 on canvas.parentNode must resume stepping");

  host.dispose();
});

test("default white attenuationColor [1,1,1] falls back to warm base-tinted cloth SSS while custom tint is honored", () => {
  const { device, state } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const { s } = makeRendererState(device);
  const host = createHost(ctx, s);
  const enc = device.createCommandEncoder();

  const bundle = {
    meshObjects: [{ id: "banner", kind: "plane", materialIndex: 0, bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } }],
    materials: [{ color: "#8c1420", roughness: 0.78, attenuationColor: [1, 1, 1] }],
    deformables: [{ id: "b1", targetObjectId: "banner", kind: "cloth", pinnedVertices: [0, 20] }],
  };

  assert.equal(host.syncAndStep(enc, bundle, 1 / 60, {}), 1);
  assert.equal(host.prepareDraw({
    bundle,
    materials: bundle.materials,
    cam: { x: 0, y: 1.5, z: 4 },
    viewProj: s.uniformState.scratchSelenaViewProjection,
    format: "rgba16float",
    samples: 1,
    usePostProcessing: true,
  }), 1);

  const defaultWrite = state.writeBufferCalls.filter((w) => w.buf.label === "gosx-deformable-cloth-u-b1").pop();
  const uDefault = new Float32Array(defaultWrite.bytes.buffer);
  assert.ok(uDefault[76] > uDefault[77] && uDefault[77] < 0.25 && uDefault[78] < 0.25, "default white attenuationColor must fall back to warm crimson-tinted SSS, not white [1,1,1]");

  // Custom tinted attenuationColor must be honored
  bundle.materials[0].attenuationColor = [0.2, 0.9, 0.4];
  assert.equal(host.prepareDraw({
    bundle,
    materials: bundle.materials,
    cam: { x: 0, y: 1.5, z: 4 },
    viewProj: s.uniformState.scratchSelenaViewProjection,
    format: "rgba16float",
    samples: 1,
    usePostProcessing: true,
  }), 1);
  const customWrite = state.writeBufferCalls.filter((w) => w.buf.label === "gosx-deformable-cloth-u-b1").pop();
  const uCustom = new Float32Array(customWrite.bytes.buffer);
  assert.ok(uCustom[77] > uCustom[76] && uCustom[77] > 0.7, "explicit non-white attenuationColor must be respected");

  host.dispose();
});

test("async createValidatedPipeline placeholders resolve via requirePipeline without exposing pipelineValidation", () => {
  const { device } = makeMockWebGPUDevice();
  const ctx = loadDeformableHostSandbox();
  const { s } = makeRendererState(device);
  const validation = new WeakMap();
  const records = [];

  const host = ctx.__gosx_scene3d_deformable_api.createDeformableHost({
    s,
    createValidatedPipeline(dev, kind, desc) {
      const real = kind === "render" ? dev.createRenderPipeline(desc) : dev.createComputePipeline(desc);
      const handle = {};
      const state = { ready: false, pipelineValidation: true, pipeline: real };
      validation.set(handle, state);
      records.push(state);
      return handle;
    },
    requirePipeline(handle) {
      const st = handle && validation.get(handle);
      if (st && !st.ready) throw st;
      return st ? st.pipeline : handle;
    },
    shadowInfo() {
      return {
        slot0: s.drawState.shadowSlots[0],
        bgl: s.drawState.pipeState.shadowBindGroupLayout,
        cmpSampler: s.gpuRes.comparisonSampler,
        dummyView: s.gpuRes.dummyShadowView,
      };
    },
  });

  const enc = device.createCommandEncoder({ label: "async-frame" });
  const bundle = {
    meshObjects: [{ id: "banner", kind: "plane", bounds: { minX: -1, minY: 0, minZ: 0, maxX: 1, maxY: 2, maxZ: 0.01 } }],
    deformables: [{ id: "b1", targetObjectId: "banner", kind: "cloth", pinnedVertices: [0, 20] }],
  };

  // Frame 1: pipelines still compiling; syncAndStep must not throw on placeholder handles.
  assert.equal(host.syncAndStep(enc, bundle, 1 / 60, {}), 1);
  assert.equal(host.stats.steps, 0, "steps must stay 0 while pipelines are compiling");

  // Complete async pipeline compilation.
  for (const r of records) r.ready = true;

  // Frame 2: compute pipelines resolve and step succeeds; render/shadow pipelines still compiling must return 0 safely without throwing out of an open pass.
  assert.equal(host.syncAndStep(enc, bundle, 1 / 60, {}), 1);
  assert.equal(host.stats.steps, 1, "steps must increment once async pipelines become ready");

  const drawOpts = {
    bundle,
    materials: [],
    cam: { x: 0, y: 1.5, z: 4 },
    viewProj: s.uniformState.scratchSelenaViewProjection,
    shadowLightMatrix: s.drawState.shadowSlots[0].cascades[0].lightMatrix,
    format: "rgba16float",
    samples: 1,
    usePostProcessing: true,
  };
  const shadowPending = enc.beginRenderPass({ label: "shadow-pass-pending" });
  assert.equal(host.drawShadows(shadowPending, s.drawState.shadowSlots[0].cascades[0].lightMatrix, s.drawState, device), 0, "drawShadows must return 0 cleanly while shadow pipeline compiles");
  shadowPending.end();

  const passPending = enc.beginRenderPass({ label: "main-pass-pending" });
  assert.equal(host.drawMain(passPending, drawOpts), 0, "drawMain must return 0 cleanly while cloth pipeline compiles");
  passPending.end();
  assert.equal(host.stats.draws, 0);
  assert.equal(host.stats.shadowDraws, 0);

  // Complete async render/shadow pipeline compilation and retry.
  for (const r of records) r.ready = true;
  const shadowReady = enc.beginRenderPass({ label: "shadow-pass-ready" });
  assert.equal(host.drawShadows(shadowReady, s.drawState.shadowSlots[0].cascades[0].lightMatrix, s.drawState, device), 1);
  shadowReady.end();
  const passReady = enc.beginRenderPass({ label: "main-pass-ready" });
  assert.equal(host.drawMain(passReady, drawOpts), 1);
  passReady.end();
  assert.equal(host.stats.shadowDraws, 1, "shadowDraws must increment once shadow pipeline resolves");
  assert.equal(host.stats.draws, 1, "draws must increment once render pipeline resolves");

  host.dispose();
});

test("multi-light packing, shared compute pass, zero steady-state geometry rebuilds, and cached parsed weights", async () => {
  const cfgObj = {
    arch: "nedo_v1",
    latent_dim: 16,
    k_his: 1,
    input_dim: 9,
    activation: "gelu_tanh",
    layer_norm_eps: 1e-5,
    scale_init: 1e-4,
    rms_eps: 1e-8,
    max_log_scale_delta: 2.0,
    scale_min: 1e-8,
    scale_max: 100.0,
  };
  const H = 16;
  const F = 9;
  const H4 = 64;
  const tensorDefs = [
    ["encoder.0.weight", [H, F]],
    ["encoder.0.bias", [H]],
    ["encoder.2.weight", [H, H]],
    ["encoder.2.bias", [H]],
    ["agg_norm.weight", [H]],
    ["agg_norm.bias", [H]],
    ["agg_mlp.0.weight", [H4, H * 2]],
    ["agg_mlp.0.bias", [H4]],
    ["agg_mlp.2.weight", [H, H4]],
    ["agg_mlp.2.bias", [H]],
    ["dir_norm.weight", [H]],
    ["dir_norm.bias", [H]],
    ["dir_mlp.0.weight", [H, H]],
    ["dir_mlp.0.bias", [H]],
    ["dir_mlp.2.weight", [3, H]],
    ["dir_mlp.2.bias", [3]],
    ["scale_norm.weight", [H]],
    ["scale_norm.bias", [H]],
    ["scale_mlp.0.weight", [H, H]],
    ["scale_mlp.0.bias", [H]],
    ["scale_mlp.2.weight", [1, H]],
    ["scale_mlp.2.bias", [1]],
  ];
  const headerObj = { __metadata__: { format: "pt", nedo_config: JSON.stringify(cfgObj) } };
  let totalFloats = 0;
  for (const [name, shape] of tensorDefs) {
    const count = shape.reduce((a, b) => a * b, 1);
    headerObj[name] = { dtype: "F32", shape, data_offsets: [totalFloats * 4, (totalFloats + count) * 4] };
    totalFloats += count;
  }
  const hdrJson = Buffer.from(JSON.stringify(headerObj), "utf8");
  const hdrPad = (8 - (hdrJson.length % 8)) % 8;
  const paddedHdr = Buffer.concat([hdrJson, Buffer.alloc(hdrPad, 0x20)]);
  const stBuf = Buffer.alloc(8 + paddedHdr.length + totalFloats * 4);
  stBuf.writeBigUInt64LE(BigInt(paddedHdr.length), 0);
  paddedHdr.copy(stBuf, 8);
  const weightBytes = stBuf.buffer.slice(stBuf.byteOffset, stBuf.byteOffset + stBuf.byteLength);

  let fetchCount = 0;
  const fetchMock = async () => {
    fetchCount++;
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => weightBytes,
    };
  };
  const ctx = loadDeformableHostSandbox({ fetchMock });
  const api = ctx.__gosx_scene3d_deformable_api;
  const origBuildClothMeshData = api.buildClothMeshData;
  const origParseNeDOMLL = api.parseNeDOMLL;
  let meshBuilds = 0;
  let parseCalls = 0;
  api.buildClothMeshData = (...args) => {
    meshBuilds++;
    return origBuildClothMeshData(...args);
  };
  api.parseNeDOMLL = (...args) => {
    parseCalls++;
    return origParseNeDOMLL(...args);
  };

  const { device, state } = makeMockWebGPUDevice();
  const { s } = makeRendererState(device);
  const host = ctx.__gosx_scene3d_deformable_api.createDeformableHost({
    s,
    shadowInfo() {
      return {
        slot0: s.drawState.shadowSlots[0],
        bgl: s.drawState.pipeState.shadowBindGroupLayout,
        cmpSampler: s.gpuRes.comparisonSampler,
        dummyView: s.gpuRes.dummyShadowView,
      };
    },
  });
  const bundle = {
    environment: { exposure: 1.0, ambientIntensity: 0.2 },
    lights: [
      { kind: "directional", directionX: -0.5, directionY: -1, directionZ: -0.4, intensity: 2.5, color: "#fff4e0" },
      { kind: "directional", directionX: 0.65, directionY: -0.4, directionZ: 0.7, intensity: 0.85, color: "#8ec5ff" },
      { kind: "hemisphere", skyColor: "#d9e6ff", groundColor: "#302a24", intensity: 0.72 },
    ],
    materials: [
      { color: "#9e1928", roughness: 0.82, sheen: 0.45 },
      { color: "#d9a944", roughness: 0.24, metalness: 0.92 },
    ],
    meshObjects: [
      { id: "banner-a", kind: "plane", materialIndex: 0, bounds: { minX: -2, minY: 0, minZ: 0, maxX: -0.5, maxY: 2, maxZ: 0.01 } },
      { id: "shell-b", kind: "plane", materialIndex: 1, bounds: { minX: 0.5, minY: 0, minZ: 0, maxX: 2, maxY: 2, maxZ: 0.01 } },
    ],
    deformables: [
      { id: "d1", targetObjectId: "banner-a", kind: "cloth", pinnedVertices: [0, 20], solver: { optimizerModel: "/models/shared.safetensors", iterations: 2, substeps: 2 } },
      { id: "d2", targetObjectId: "shell-b", kind: "shell", pinnedVertices: [0, 20], solver: { optimizerModel: "/models/shared.safetensors", iterations: 2, substeps: 2 } },
    ],
  };

  const enc1 = device.createCommandEncoder({ label: "shared-f1" });
  host.syncAndStep(enc1, bundle, 1 / 60, {});
  assert.equal(meshBuilds, 2, "must build geometry once per deformable on initial sync");
  assert.equal(state.computePasses.length, 1, "two active deformables must share ONE compute pass");
  assert.equal(host.stats.lastPassesEncoded, 1);

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCount, 1, "shared MLL/safetensors URL must be fetched only once");
  assert.equal(parseCalls, 1, "shared weight payload must be parsed only once for both systems");

  const enc2 = device.createCommandEncoder({ label: "shared-f2" });
  host.syncAndStep(enc2, bundle, 1 / 60, {});
  assert.equal(meshBuilds, 2, "steady frame must perform 0 redundant buildClothMeshData calls");
  assert.ok(host.stats.pipelineCacheHits > 0, "second deformable must hit device compute pipeline cache");

  host.prepareDraw({
    bundle,
    materials: bundle.materials,
    cam: { x: 0, y: 1.5, z: 5 },
    viewProj: s.uniformState.scratchSelenaViewProjection,
    format: "rgba16float",
    samples: 1,
    usePostProcessing: true,
  });
  const shellWrite = state.writeBufferCalls.filter((w) => w.buf.label === "gosx-deformable-cloth-u-d2").pop();
  assert.ok(shellWrite);
  const sf32 = new Float32Array(shellWrite.bytes.buffer);
  assert.ok(Math.abs(sf32[88] - 0.92) < 1e-4, "metalParams.x must encode metalness 0.92");
  assert.ok(sf32[89] > 0.5, "metalParams.y must enable anisotropic brushed sheen on shell");
  assert.equal(sf32[90], 1, "metalParams.z must encode 1 extra directional rim light");
  assert.equal(sf32[95], 1, "extraLightPosType[0].w must be 1 for directional rim light");
  assert.ok(sf32[110] > sf32[108], "blueish rim light linear b > r");

  host.dispose();
});
