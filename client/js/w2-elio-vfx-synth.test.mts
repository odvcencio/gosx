import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const ROOT = path.join(__dirname, "../..");

function loadTypeScript() {
  const localPath = path.join(ROOT, "client/runtime/node_modules/typescript");
  if (fs.existsSync(localPath)) return require(localPath);
  return require("typescript");
}

const ts = loadTypeScript();

function transpile(relPath: string) {
  const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  return ts.transpileModule(src, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}

interface RecordedComputePass {
  label?: string; hasTimestampWrites: boolean; passDesc: GPUComputePassDescriptor;
  dispatches: number[][]; indirectDispatches: { buf: object; offset: number }[]; ended: boolean;
}
interface MockEncoder {
  id: number; desc?: GPUCommandEncoderDescriptor; passes: RecordedComputePass[]; finished: boolean;
  beginComputePass(passDesc?: GPUComputePassDescriptor): object; finish(): object;
}
interface MockState {
  shaderModules: { desc: GPUShaderModuleDescriptor }[]; pipelines: object[]; bindGroups: object[];
  buffers: { destroyed: boolean }[]; textures: { destroyed: boolean }[]; destroyed: object[];
  computePasses: RecordedComputePass[]; encoders: MockEncoder[]; submits: object[][];
  writeBufferCalls: { buf: object; offset: number; byteLength: number }[];
}
interface MockDeviceOptions { timestampQuery?: boolean }

function makeMockWebGPUDevice(opts: MockDeviceOptions = {}) {
  const state: MockState = {
    shaderModules: [],
    pipelines: [],
    buffers: [],
    textures: [],
    bindGroups: [],
    computePasses: [],
    encoders: [],
    submits: [],
    writeBufferCalls: [],
    destroyed: [],
  };
  let nextId = 1;
  const features = new Set(opts.timestampQuery ? ["timestamp-query"] : []);

  const device = checkGPUBindings({
    features,
    limits: { maxTextureDimension2D: 4096, maxTextureDimension3D: 2048 },
    queue: {
      writeBuffer(buf: object, offset: number, data: ArrayBufferView) {
        state.writeBufferCalls.push({ buf, offset, byteLength: data.byteLength });
      },
      submit(cbs: object[]) {
        state.submits.push(cbs);
      },
    },
    createShaderModule(desc: GPUShaderModuleDescriptor) {
      const m = { id: nextId++, desc };
      state.shaderModules.push(m);
      return m;
    },
    createComputePipeline(desc: GPUComputePipelineDescriptor) {
      const p = {
        id: nextId++,
        desc,
        getBindGroupLayout(idx: number) { return { pipelineId: p.id, group: idx }; },
      };
      state.pipelines.push(p);
      return p;
    },
    createBuffer(desc: GPUBufferDescriptor) {
      const b = {
        id: nextId++,
        size: desc.size,
        usage: desc.usage,
        desc,
        destroyed: false,
        destroy() { this.destroyed = true; state.destroyed.push(this); },
      };
      state.buffers.push(b);
      return b;
    },
    createTexture(desc: GPUTextureDescriptor) {
      const t = {
        id: nextId++,
        desc,
        destroyed: false,
        createView(v?: GPUTextureViewDescriptor) { return { textureId: t.id, viewDesc: v || {} }; },
        destroy() { this.destroyed = true; state.destroyed.push(this); },
      };
      state.textures.push(t);
      return t;
    },
    createBindGroup(desc: GPUBindGroupDescriptor) {
      const bg = { id: nextId++, desc };
      state.bindGroups.push(bg);
      return bg;
    },
    createCommandEncoder(desc?: GPUCommandEncoderDescriptor) {
      const enc: MockEncoder = {
        id: nextId++,
        desc,
        passes: [],
        finished: false,
        beginComputePass(passDesc = {}) {
          const rec: RecordedComputePass = {
            label: passDesc.label,
            hasTimestampWrites: Object.prototype.hasOwnProperty.call(passDesc, "timestampWrites") && passDesc.timestampWrites != null,
            passDesc,
            dispatches: [],
            indirectDispatches: [],
            ended: false,
          };
          enc.passes.push(rec);
          state.computePasses.push(rec);
          return {
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups(x: number, y: number, z: number) { rec.dispatches.push([x, y, z]); },
            dispatchWorkgroupsIndirect(buf: object, offset: number) { rec.indirectDispatches.push({ buf, offset }); },
            end() { rec.ended = true; },
          };
        },
        finish() {
          enc.finished = true;
          return { encoderId: enc.id, desc: enc.desc, passCount: enc.passes.length };
        },
      };
      state.encoders.push(enc);
      return enc;
    },
  });
  return { device, state };
}

function loadW2Context(deviceOpts?: MockDeviceOptions) {
  const mock = makeMockWebGPUDevice(deviceOpts);
  const ctx = vm.createContext<Context>({
    window: {},
    Math,
    Number,
    Object,
    Array,
    String,
    Boolean,
    Map,
    Set,
    JSON,
    Error,
    ArrayBuffer,
    DataView,
    Uint8Array,
    Uint32Array,
    Float32Array,
    TextDecoder,
    TextEncoder,
    GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
  });
  ctx.window = ctx;
  vm.runInContext(transpile("client/runtime/scene3d/elio-vfx.ts"), ctx, { filename: "elio-vfx.ts" });
  vm.runInContext(transpile("client/runtime/scene3d/elio-synth.ts"), ctx, { filename: "elio-synth.ts" });
  return { ctx, mock };
}

// Builds a minimal "ELSY" v1 binary recipe matching assetpipe/synth.EncodeBinary.
function buildBinaryELSYRecipe() {
  const bytes: number[] = [];
  const pushUvar = (n: number) => {
    let v = n >>> 0;
    while (v >= 0x80) { bytes.push((v & 0x7f) | 0x80); v >>>= 7; }
    bytes.push(v);
  };
  const pushU32 = (n: number) => {
    const b = new ArrayBuffer(4);
    new DataView(b).setUint32(0, n >>> 0, true);
    bytes.push(...new Uint8Array(b));
  };
  const pushF32 = (f: number) => {
    const b = new ArrayBuffer(4);
    new DataView(b).setFloat32(0, f, true);
    bytes.push(...new Uint8Array(b));
  };
  const pushStr = (s: string) => {
    const enc = new TextEncoder().encode(s);
    pushUvar(enc.length);
    bytes.push(...enc);
  };

  bytes.push(0x45, 0x4c, 0x53, 0x59, 1, 0x80); // "ELSY", v1, material+tileable
  pushStr("granite-bin");
  pushUvar(1024);
  pushUvar(1024);
  pushU32(777);
  pushUvar(3); // 3 nodes

  // Node 0: fbm
  pushStr("h_fbm"); bytes.push(2); pushUvar(0);
  pushF32(6); bytes.push(5); pushF32(2.0); pushF32(0.5); pushF32(1.0); pushStr(""); pushF32(0); pushF32(0); pushStr(""); pushU32(0);
  pushF32(0); pushF32(0); pushF32(0); pushF32(0); pushUvar(0);

  // Node 1: voronoi
  pushStr("cells"); bytes.push(3); pushUvar(0);
  pushF32(8); bytes.push(1); pushF32(2.0); pushF32(0.5); pushF32(0.85); pushStr("f2_f1"); pushF32(0); pushF32(0); pushStr(""); pushU32(3);
  pushF32(0); pushF32(0); pushF32(0); pushF32(0); pushUvar(0);

  // Node 2: blend(h_fbm, cells)
  pushStr("albedo"); bytes.push(5); pushUvar(2); pushUvar(0); pushUvar(1);
  pushF32(1); bytes.push(1); pushF32(2.0); pushF32(0.5); pushF32(1.0); pushStr(""); pushF32(0); pushF32(0.4); pushStr("mix"); pushU32(0);
  pushF32(0); pushF32(0); pushF32(0); pushF32(0); pushUvar(0);

  pushUvar(0); // heightSlot
  pushUvar(2); // albedoSlot
  pushUvar(0); pushUvar(0); pushUvar(0); pushUvar(0); // derived normal/rough/ao + const metal
  pushF32(2.2); pushF32(0.4); pushF32(0.9); pushF32(0.02); pushF32(0.8); pushF32(0.0);
  return new Uint8Array(bytes);
}

test("elio-vfx runs alive/dead atomic compaction, dispatchWorkgroupsIndirect, ribbon trails, and XPBD cloth", () => {
  const { ctx, mock } = loadW2Context();
  const api = ctx.window.__gosx_scene3d_elio_vfx_api;
  assert.ok(api && typeof api.createSystem === "function");

  const sys = api.createSystem(mock.device, {
    maxParticles: 1024,
    ribbonSegments: 128,
    clothVertices: 64,
    clothConstraints: 128,
    clothSubsteps: 4,
  });

  const wgslAll = mock.state.shaderModules.map((m) => m.desc.code).join("\n");
  assert.match(wgslAll, /atomicSub\(&counters\.deadCount/);
  assert.match(wgslAll, /atomicAdd\(&counters\.postSimAliveCount/);
  assert.match(wgslAll, /texture_3d<f32>/);
  assert.match(wgslAll, /compliance \/ \(dt \* dt\)/);

  const enc = mock.device.createCommandEncoder({ label: "frame-0" });
  const ok = sys.step(enc, { dt: 1 / 60, time: 0.1, emitCount: 64 });
  assert.equal(ok, true);

  const indirectCalls = mock.state.computePasses.flatMap((p) => p.indirectDispatches);
  assert.equal(indirectCalls.length, 1, "simulation pass must dispatchWorkgroupsIndirect");
  assert.equal(indirectCalls[0].buf, sys.buffers().indirectDispatch);
  assert.equal(indirectCalls[0].offset, 0);

  // Frame 1 skips init pass and flips ping-pong parity.
  const ok2 = sys.step(mock.device.createCommandEncoder({ label: "frame-1" }), { dt: 1 / 60, time: 0.116, emitCount: 16 });
  assert.equal(ok2, true);
  const st = sys.stats();
  assert.equal(st.pingPongParity, 2);
  assert.equal(st.indirectDispatches, 2);
  assert.ok(sys.buffers().ribbon);
  assert.ok(sys.buffers().clothPositions);

  sys.dispose();
  assert.equal(sys.stats().disposed, true);
  assert.equal(sys.step(mock.device.createCommandEncoder(), {}), false);
  assert.ok(mock.state.buffers.every((b) => b.destroyed));
  assert.ok(mock.state.textures.every((t) => t.destroyed));
});

test("elio-vfx enforces Apple Silicon inlineTiming timestamp guard and Metal CB chunking", () => {
  const { ctx, mock } = loadW2Context({ timestampQuery: true });
  const api = ctx.window.__gosx_scene3d_elio_vfx_api;
  assert.equal(api.METAL_MAX_COMPUTE_PASSES_PER_CB, 48);

  const sys = api.createSystem(mock.device, {
    maxParticles: 512,
    ribbonSegments: 64,
    clothVertices: 128,
    clothConstraints: 256,
    clothSubsteps: 60, // > 48 passes -> triggers Metal CB chunking
    host: { inlineTiming: true },
  });

  const frameEncoder = mock.device.createCommandEncoder({ label: "main-frame" });
  const ok = sys.step(frameEncoder, {
    dt: 1 / 60,
    emitCount: 32,
    timestampWrites: { querySet: {}, beginningOfPassWriteIndex: 0 },
  });
  assert.equal(ok, true);
  const st = sys.stats();
  assert.ok(st.lastPassesEncoded > 48, "expected > 48 compute passes");
  assert.equal(st.chunkCount, 2, "expected Metal CB chunking into 2 command buffers");
  assert.equal(st.submittedCommandBuffers, 2);
  assert.equal(st.inlineTimingGuarded, true);
  assert.equal(mock.state.submits.length, 2);
  assert.ok(mock.state.computePasses.every((p) => p.hasTimestampWrites === false),
    "compute passes MUST NEVER attach timestampWrites when inlineTiming or chunking is active");

  sys.dispose();
});

test("elio-synth decodes compact binary/JSON .elio recipes, emits albedo/normal/ORM on GPU, and caches outputs", () => {
  const { ctx, mock } = loadW2Context();
  const api = ctx.window.__gosx_scene3d_elio_synth_api;
  assert.ok(api && typeof api.createSynthesizer === "function");

  const binRecipe = buildBinaryELSYRecipe();
  assert.ok(binRecipe.byteLength < 2048, "binary recipe must stay well under 2 KB");

  const synth = api.createSynthesizer(mock.device, { host: { inlineTiming: true } });
  const out1 = synth.synthesize(binRecipe, {
    timestampWrites: { querySet: {}, beginningOfPassWriteIndex: 0 },
  });
  assert.equal(out1.width, 1024);
  assert.equal(out1.height, 1024);
  assert.equal(out1.cached, false);
  assert.equal(out1.albedo.desc.format, "rgba8unorm");
  assert.equal(out1.normal.desc.format, "rgba8unorm");
  assert.equal(out1.orm.desc.format, "rgba8unorm");
  assert.ok(out1.views.albedo && out1.views.normal && out1.views.orm);
  assert.equal(mock.state.computePasses.length, 2);
  assert.ok(mock.state.computePasses.every((p) => p.hasTimestampWrites === false),
    "elio-synth must honor inlineTiming timestamp guard");

  // Second synthesis hits GPU texture cache.
  const out2 = synth.synthesize(binRecipe);
  assert.equal(out2.cached, true);
  assert.equal(out2.albedo, out1.albedo);
  assert.equal(mock.state.computePasses.length, 2, "cached synthesis must not re-encode GPU passes");

  const st = synth.stats();
  assert.equal(st.synthesizedCount, 1);
  assert.equal(st.cacheHits, 1);
  assert.ok(st.bandwidthSavingsRatio > 10000, "1024x1024 PBR maps vs <2KB recipe saves >10,000x wire bytes");

  synth.dispose();
  assert.equal(synth.stats().disposed, true);
  assert.ok(mock.state.textures.every((t) => t.destroyed));
  assert.ok(mock.state.buffers.every((b) => b.destroyed));
});
