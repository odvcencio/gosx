// Regression tests for the w2-scene3d-webgpu-b review findings (F1-F16).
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
const ts = require(fs.existsSync(path.join(ROOT, "client/runtime/node_modules/typescript"))
  ? path.join(ROOT, "client/runtime/node_modules/typescript") : "typescript");

type MockDesc = {
  label?: string; size?: number; format?: string; usage?: number;
  layout?: MockPipelineLayout | unknown; entries?: MockEntry[]; [key: string]: unknown;
};
type MockEntry = { binding: number; resource: MockResource; texture?: { multisampled?: boolean }; [key: string]: unknown };
type MockResource = { buffer?: MockBuffer | { id: string } | { key: string; size: number }; offset?: number; label?: string; _tex?: { label: string }; [key: string]: unknown };
type MockBuffer = { id: number; desc: MockDesc; size: number; destroy(): void };
type MockTexture = { id: number; desc: MockDesc; createView(view?: unknown): { id: number; textureId: number; viewDesc: unknown }; destroy(): void };
type MockBindGroup = { id: number; desc: MockDesc & { entries: MockEntry[] } };
type MockPipelineLayout = { id: number; desc: MockDesc };
type MockGeneric = { id: number; desc: MockDesc };
type MockPipeline = { id: number; kind: string; desc: MockDesc };
type MockWriteData = ArrayBuffer | Float32Array | Uint32Array | Uint8Array;
type MockWrite = { buf: MockBuffer; offset: number; data?: MockWriteData; byteLength?: number; clearSize?: number };
type MockRenderPassRecord = { label: string | undefined; passDesc: MockDesc; draws: number[]; ended: boolean };
type MockComputePassRecord = { label: string | undefined; passDesc: MockDesc; dispatches: Array<[number, number | undefined, number | undefined]>; bindGroups: MockBindGroup[]; ended: boolean };
type MockCalls = {
  buffers: MockBuffer[]; textures: MockTexture[]; bindGroups: MockBindGroup[]; writes: MockWrite[];
  destroyed: Array<MockBuffer | MockTexture>; renderPasses: MockRenderPassRecord[]; computePasses: MockComputePassRecord[];
};
type MockCommandEncoder = {
  desc?: MockDesc;
  beginRenderPass(passDesc: MockDesc): { setPipeline(): void; setBindGroup(): void; setVertexBuffer(): void; setIndexBuffer(): void; setViewport(): void; setScissorRect(): void; draw(count: number): void; drawIndexed(count: number): void; end(): void };
  beginComputePass(passDesc: MockDesc): { setPipeline(): void; setBindGroup(index: number, bg: MockBindGroup): void; dispatchWorkgroups(x: number, y?: number, z?: number): void; end(): void };
  clearBuffer(buf: MockBuffer, off?: number, size?: number): void;
};
type MockDevice = {
  limits: { maxTextureDimension2D: number; maxBufferSize: number; maxStorageBufferBindingSize: number; [key: string]: number };
  queue: { writeBuffer(buf: MockBuffer, offset: number, data: MockWriteData): void; writeTexture(): void; onSubmittedWorkDone(): Promise<void> };
  createBuffer(desc: MockDesc): MockBuffer;
  createTexture(desc: MockDesc): MockTexture;
  createSampler(desc: MockDesc): MockGeneric;
  createBindGroupLayout(desc: MockDesc): MockGeneric;
  createPipelineLayout(desc: MockDesc): MockGeneric;
  createBindGroup(desc: MockDesc & { entries: MockEntry[] }): MockBindGroup;
  createShaderModule(desc: MockDesc): MockGeneric;
  createRenderPipeline(desc: MockDesc): MockPipeline;
  createComputePipeline(desc: MockDesc): MockPipeline;
  createCommandEncoder(desc?: MockDesc): MockCommandEncoder;
};
type PostEffect = { kind: string; implicit?: boolean; [key: string]: unknown };
type VsmOptions = { physicalPoolSize?: number; virtualPagesPerAxis?: number; depthFormat?: string; [key: string]: unknown };
type VsmHost = {
  computeBounds(): { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number };
  castsShadow(): boolean; fitLight(): number[]; depthMatrix(matrix: number[]): number[]; drawCasters(): number; flushCasters?: () => void;
  [key: string]: unknown;
};
type VsmFrameInputs = {
  drawTileCasters(tile: unknown, page: { vx: number; vy: number }, light: unknown, tileInfo: { axis: number; index: number; count: number }): boolean;
  vsmLights: unknown[]; options: VsmOptions;
};
type VsmApi = {
  rendererFrameInputs(input: { bundle: { lights: Array<{ kind: string }>; meshObjects: unknown[]; instancedMeshes: unknown[] }; device: MockDevice; owner: Record<string, unknown>; environment: { vsm: Record<string, unknown> } }, unused: Record<string, unknown>, host: VsmHost): VsmFrameInputs;
  createVSMController(arg: { device: MockDevice; owner: Record<string, unknown> }, opts: { physicalPoolSize: number; virtualPagesPerAxis: number; maxLights: number }): { prepare(): boolean; stats(): { virtualPagesPerAxis: number } };
  renderVSMFrame(arg: { device: MockDevice; owner: Record<string, unknown>; encoder: unknown; options: VsmOptions; vsmLights: unknown[]; requests: unknown[]; bounds: undefined }): { ok: boolean };
  visiblePageRequests(matrix: number[], bounds: { min: number[]; max: number[] }, lights: Array<{ lightId: number; mipLevel: number; viewProj: number[] }>, opts: { virtualPagesPerAxis: number; totalPhysicalPages: number }): Array<{ vx: number; vy: number }>;
};
type TestContext = {
  __gosx_scene3d_vsm_wgpu_api: VsmApi;
  createSceneAtmospherePostWebGPU(host: unknown): { apply(arg: unknown): void };
  sceneWebGPUCloudsEnabled(environment: unknown, meta: unknown): boolean;
  __hash(bundle: { meshObjects: unknown[]; instancedMeshes: Array<{ castShadow: boolean; count?: number; transforms?: Float32Array }> }): { staticHash: unknown; hasDynamicCasters: boolean };
  wgpuPlanShadowAtlas(...args: unknown[]): { tiles: Array<{ matrix: number[] }>; lights: Array<{ kindCode: number }> };
  __gosx_scene3d_webgpu_water_api: { create(host: Partial<{ sceneNumber: (value: unknown, fallback: number) => number; sceneBool: (value: unknown, fallback: boolean) => boolean; sceneColorRGBA(): number[]; wgpuRequirePipeline(pipeline: unknown): unknown; wgpuCreateTrackedBuffer(ms: unknown, device: MockDevice, usage: number, size: number): MockBuffer }>): { setLifecycle(state: unknown, lifecycle: object): void; dispatchWaterDropEvents(system: unknown, entry: unknown, encoder: unknown, pipeline: unknown, frameIndex: number, state: unknown, device: MockDevice): { dispatches: number } } };
  wgpuCreateBuiltinSelenaPost(host: unknown): { run(...args: unknown[]): void };
  __gosx_scene3d_wboit_wgpu_api: { WGSL_WBOIT_RESOLVE_FRAGMENT: string };
  WGSL_POST_RCAS_FRAGMENT: string;
  __lazy(effects: PostEffect[], meta: unknown): PostEffect[];
};

function transpile(...rels: string[]): string {
  return ts.transpileModule(rels.map(srcOf).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
}
function srcOf(rel: string): string { return fs.readFileSync(path.join(ROOT, rel), "utf8"); }
function makeCtx(extra: Record<string, unknown> = {}): TestContext {
  const ctx = { GPUBufferUsage: { VERTEX: 32, INDEX: 16, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, COPY_SRC: 4, COPY_DST: 8, MAP_READ: 1 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    ...extra };
  (ctx as { window?: unknown }).window = ctx;
  vm.createContext(ctx);
  return ctx as unknown as TestContext;
}
function mockDevice(opts: { maxStorageBufferBindingSize?: number; limits?: Record<string, number> } = {}): { device: MockDevice; calls: MockCalls } {
  const calls: MockCalls = { buffers: [], textures: [], bindGroups: [], writes: [], destroyed: [], renderPasses: [], computePasses: [] };
  let nextId = 1;
  const device: MockDevice = checkGPUBindings({
    limits: { maxTextureDimension2D: 8192, maxBufferSize: 268435456, maxStorageBufferBindingSize: opts.maxStorageBufferBindingSize ?? 134217728, ...(opts.limits || {}) },
    queue: {
      writeBuffer(buf: MockBuffer, offset: number, data: MockWriteData) {
        let copy: MockWriteData = data;
        if (data instanceof ArrayBuffer) copy = new Float32Array(data.slice(0));
        else if (ArrayBuffer.isView(data)) copy = data.slice();
        calls.writes.push({ buf, offset: offset || 0, data: copy, byteLength: data.byteLength });
      },
      writeTexture() {}, onSubmittedWorkDone: () => Promise.resolve(),
    },
    createBuffer(desc: MockDesc) { const b: MockBuffer = { id: nextId++, desc, size: desc.size ?? 0, destroy() { calls.destroyed.push(b); } }; calls.buffers.push(b); return b; },
    createTexture(desc: MockDesc) { const t: MockTexture = { id: nextId++, desc, createView(v?: unknown) { return { id: nextId++, textureId: t.id, viewDesc: v || {} }; }, destroy() { calls.destroyed.push(t); } }; calls.textures.push(t); return t; },
    createSampler(desc: MockDesc) { return { id: nextId++, desc }; },
    createBindGroupLayout(desc: MockDesc) { return { id: nextId++, desc }; },
    createPipelineLayout(desc: MockDesc) { return { id: nextId++, desc }; },
    createBindGroup(desc: MockDesc & { entries: MockEntry[] }) { const bg: MockBindGroup = { id: nextId++, desc }; calls.bindGroups.push(bg); return bg; },
    createShaderModule(desc: MockDesc) { return { id: nextId++, desc }; },
    createRenderPipeline(desc: MockDesc) { return { id: nextId++, kind: "render", desc }; },
    createComputePipeline(desc: MockDesc) { return { id: nextId++, kind: "compute", desc }; },
    createCommandEncoder(desc?: MockDesc) {
      return { desc,
        beginRenderPass(passDesc: MockDesc) {
          const rec: MockRenderPassRecord = { label: passDesc.label, passDesc, draws: [], ended: false };
          calls.renderPasses.push(rec);
          return { setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {}, setViewport() {}, setScissorRect() {},
            draw(c: number) { rec.draws.push(c); }, drawIndexed(c: number) { rec.draws.push(c); }, end() { rec.ended = true; } };
        },
        beginComputePass(passDesc: MockDesc) {
          const rec: MockComputePassRecord = { label: passDesc.label, passDesc, dispatches: [], bindGroups: [], ended: false };
          calls.computePasses.push(rec);
          return { setPipeline() {}, setBindGroup(i: number, bg: MockBindGroup) { rec.bindGroups.push(bg); }, dispatchWorkgroups(x: number, y?: number, z?: number) { rec.dispatches.push([x, y, z]); }, end() { rec.ended = true; } };
        },
        clearBuffer(buf: MockBuffer, off?: number, size?: number) { rec_clear(buf, off, size); },
      };
      function rec_clear(buf: MockBuffer, off?: number, size?: number) { calls.writes.push({ buf, offset: off || 0, clearSize: size }); }
    },
  });
  return { device, calls };
}
const IDENTITY: number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const sceneNumber = (value: unknown, fallback: number): number => { const n = Number(value); return Number.isFinite(n) ? n : fallback; };

function loadVSM(deviceOpts: { maxStorageBufferBindingSize?: number; limits?: Record<string, number> } = {}) {
  const { device, calls } = mockDevice(deviceOpts);
  const ctx = makeCtx();
  vm.runInContext(transpile("client/runtime/scene3d/vsm-wgpu.ts"), ctx);
  vm.runInContext("(function (exports) {" + transpile("client/runtime/scene3d/vsm-casters-wgpu.mts") + "\n})(__gosx_scene3d_vsm_wgpu_api)", ctx);
  return { ctx, device, calls, api: ctx.__gosx_scene3d_vsm_wgpu_api };
}
function vsmFrameInputs(api: VsmApi, device: MockDevice, { lights = [{ kind: "directional" }], config = {}, host = {} }: { lights?: Array<{ kind: string }>; config?: Record<string, unknown>; host?: Partial<VsmHost> } = {}): VsmFrameInputs {
  const owner = { drawState: {} };
  const bundle = { lights, meshObjects: [], instancedMeshes: [] };
  const fullHost = {
    computeBounds: () => ({ minX: -10, minY: -10, minZ: -10, maxX: 10, maxY: 10, maxZ: 10 }),
    castsShadow: () => true,
    fitLight: () => IDENTITY,
    depthMatrix: (matrix: number[]) => matrix,
    drawCasters: () => 1,
    ...host,
  };
  return api.rendererFrameInputs({ bundle, device, owner, environment: { vsm: config } }, {}, fullHost);
}

test("F1: VSM tile caster draw flushes staged shadow matrices", () => {
  const { api, device } = loadVSM();
  const order: string[] = [];
  const inputs = vsmFrameInputs(api, device, { host: {
    drawCasters: () => { order.push("draw"); return 1; },
    flushCasters: () => { order.push("flush"); },
  } });
  const drawn = inputs.drawTileCasters({}, { vx: 0, vy: 0 }, inputs.vsmLights[0], { axis: 32, index: 0, count: 1 });
  assert.equal(drawn, true);
  assert.deepEqual(order, ["draw", "flush"], "caster matrices must be flushed after the tile draw");
});

test("F16: VSM request mask is word-aligned (23x23 grid -> 68 bytes)", () => {
  const { api, device, calls } = loadVSM();
  const ctrl = api.createVSMController({ device, owner: {} }, { physicalPoolSize: 512, virtualPagesPerAxis: 23, maxLights: 1 });
  assert.equal(ctrl.prepare(), true);
  const mask = calls.buffers.find((b) => typeof b.desc.label === "string" && b.desc.label.includes("request-mask"));
  assert.ok(mask, "request-mask buffer created");
  assert.equal(mask!.size, 68, "529 bits need 17 u32 words = 68 bytes");
});

test("F8: Go VSM wire settings (physicalPages/virtualResolution) reach the controller options", () => {
  const { api, device } = loadVSM();
  const inputs = vsmFrameInputs(api, device, { config: { enabled: true, physicalPages: 64, pageSize: 128, virtualResolution: 8192 } });
  assert.equal(inputs.options.physicalPoolSize, 1024, "64 pages of 128px = 1024px pool");
  assert.equal(inputs.options.virtualPagesPerAxis, 64, "8192px virtual / 128px pages = 64 per axis");
});

test("VSM page size, clipmap levels, softness and static cache reach the frame inputs", () => {
  type Record = { lightIndex: number; softness: number; sun: boolean };
  type Frame = { options: { pageSize: number; maxLights: number }; vsmLights: Record[]; invalidateCasters: boolean };
  const sun = [{ kind: "directional", shadowSoftness: 0.5 }, { kind: "spot" }];
  const cases = [
    { config: {}, pageSize: 128, records: 2, invalidate: true },
    { config: { pageSize: 256, staticPageCache: true }, pageSize: 256, records: 2, invalidate: false },
    { config: { pageSize: 300, clipmapLevels: 3 }, pageSize: 256, records: 4, invalidate: true },
    { config: { pageSize: 8, clipmapLevels: 99 }, pageSize: 32, records: 9, invalidate: true },
  ];
  for (const want of cases) {
    const { api, device } = loadVSM();
    const frame = vsmFrameInputs(api, device, { lights: sun, config: want.config }) as unknown as Frame;
    const name = JSON.stringify(want.config);
    assert.equal(frame.options.pageSize, want.pageSize, name);
    assert.equal(frame.vsmLights.length, want.records, name);
    assert.equal(frame.options.maxLights, want.records, name);
    assert.equal(frame.invalidateCasters, want.invalidate, name);
    assert.deepEqual([frame.vsmLights[0]!.softness, frame.vsmLights[0]!.sun, frame.vsmLights.at(-1)!.lightIndex], [0.5, true, 1], name);
  }
});

test("F4: VSM with no lights first does not cache an incompatible depth format", () => {
  const { api, device, calls } = loadVSM();
  const owner = {};
  const empty = vsmFrameInputs(api, device, { lights: [] });
  assert.equal(empty.options?.depthFormat, "depth24plus", "empty-light frame must carry the renderer depth format");
  const encoder = device.createCommandEncoder();
  const first = api.renderVSMFrame({ device, owner, encoder, options: empty.options || {}, vsmLights: [], requests: [], bounds: undefined });
  assert.equal(first.ok, true);
  const pool = calls.textures.find((t) => typeof t.desc.label === "string" && t.desc.label.includes("physical-pool"));
  assert.ok(pool, "pool created on first frame");
  assert.equal(pool!.desc.format, "depth24plus");
});

test("F5: VSM grid is clamped to device storage budget and page requests stay bounded", () => {
  const { api, device, calls } = loadVSM({ maxStorageBufferBindingSize: 1024 * 1024 });
  const ctrl = api.createVSMController({ device, owner: {} }, { physicalPoolSize: 4096, virtualPagesPerAxis: 2048, maxLights: 16 });
  ctrl.prepare();
  const stats = ctrl.stats();
  assert.ok(stats.virtualPagesPerAxis <= 128, `axis clamped to storage budget, got ${stats.virtualPagesPerAxis}`);
  const table = calls.buffers.find((b) => typeof b.desc.label === "string" && b.desc.label.includes("page-table"));
  assert.ok(table!.size <= 1024 * 1024, `page table ${table!.size} exceeds 1MiB storage binding limit`);

  const bounds = { min: [-1, -1, 0], max: [1, 1, 1] };
  const started = Date.now();
  const reqs = api.visiblePageRequests(IDENTITY, bounds, [{ lightId: 0, mipLevel: 0, viewProj: IDENTITY }], { virtualPagesPerAxis: 4096, totalPhysicalPages: 16 });
  const elapsed = Date.now() - started;
  assert.equal(reqs.length, 16);
  assert.ok(reqs.every((r) => Math.abs(r.vx - 2048) <= 4 && Math.abs(r.vy - 2048) <= 4), "nearest pages to the centre are retained");
  assert.ok(elapsed < 2000, `candidate generation bounded (took ${elapsed}ms for a 4096x4096 grid)`);
});

function loadAtmosphere() {
  const ctx = makeCtx({
    WGSL_ENCODE_SRGB: "fn gosxEncodeSRGB(c: vec3f) -> vec3f { return c; }",
    sceneSkyPhysicalSource: () => "",
    sceneAgXSource: () => "",
    sceneSkyClouds: (raw: unknown) => (raw && typeof raw === "object" ? { coverage: 0.45, ...(raw as Record<string, unknown>) } : null),
    sceneAtmosphereQuality: (meta: { cloudsOff?: boolean } | null) => ({ clouds: !(meta && meta.cloudsOff), raySamples: 64, haze: true }),
    sceneAtmospherePostKey: () => "haze",
    sceneAtmospherePostUniforms: (effect: unknown, c: unknown, w: unknown, out: { fill(value: number): void }) => { out.fill(0); },
    sceneCloudUniformData: () => {},
  });
  vm.runInContext(transpile("client/runtime/scene3d/webgpu-atmosphere.ts"), ctx);
  return ctx;
}

test("F2: haze depth binding follows resolved depth, not the MSAA sample count", () => {
  const ctx = loadAtmosphere();
  const { device } = mockDevice();
  const pipelines: Array<{ key: string; src: string }> = [], passes: Array<{ pipe: unknown; bg: { desc: MockDesc }; out: unknown }> = [];
  const host = { device, sampler: {}, format: "rgba16float",
    getPipeline(key: string, src: string) { pipelines.push({ key, src }); return { key }; },
    getParamBuffer(key: string) { return { key }; },
    fullscreenPass(encoder: unknown, pipe: unknown, bg: { desc: MockDesc }, out: unknown) { passes.push({ pipe, bg, out }); } };
  const post = ctx.createSceneAtmospherePostWebGPU(host);
  const base = { encoder: {}, input: {}, effect: { haze: { density: 0.001 } }, output: {}, width: 8, height: 8 };
  post.apply({ ...base, context: { samples: 4, depthResolved: false, depthView: { id: "msaa" } } });
  post.apply({ ...base, context: { samples: 4, depthResolved: true, depthView: { id: "resolved" } } });
  assert.match(pipelines[0].src, /texture_depth_multisampled_2d/);
  assert.match(pipelines[1].src, /texture_depth_2d/, "resolved depth must use the single-sampled WGSL type");
  assert.doesNotMatch(pipelines[1].src, /texture_depth_multisampled_2d/);
  const layout2 = passes[1].bg.desc.layout as MockPipelineLayout;
  const entry = layout2.desc.entries!.find((e) => e.binding === 3)!;
  assert.ok(!entry.texture!.multisampled, "binding 3 layout must be single-sampled for resolved depth");
});

test("F3: physical-sky cloud predicate disables selective bloom (same check as the cloud draw)", () => {
  const ctx = loadAtmosphere();
  assert.equal(typeof ctx.sceneWebGPUCloudsEnabled, "function");
  const on = { sky: { mode: "physical", clouds: { coverage: 0.5 } } };
  assert.equal(ctx.sceneWebGPUCloudsEnabled(on, {}), true);
  assert.equal(ctx.sceneWebGPUCloudsEnabled({ sky: { mode: "physical", clouds: { coverage: 0 } } }, {}), false);
  assert.equal(ctx.sceneWebGPUCloudsEnabled({ sky: { mode: "gradient", clouds: { coverage: 0.5 } } }, {}), false);
  assert.equal(ctx.sceneWebGPUCloudsEnabled(on, { cloudsOff: true }), false);
  const webgpu = srcOf("client/runtime/scene3d/webgpu.ts");
  const call = webgpu.slice(webgpu.indexOf("sceneSpecularBloomEffects(bundle"), webgpu.indexOf("sceneSpecularBloomEffects(bundle") + 400);
  assert.match(call, /sceneWebGPUCloudsEnabled\(bundle\.environment, frameMeta\)/);
});

test("F6: instanced caster translation changes the shadow-atlas caster hash", () => {
  const webgpu = srcOf("client/runtime/scene3d/webgpu-frame-passes.ts");
  // wgpuShadowAtlasCastersHash delegates instanced casters to the helper
  // defined immediately before it; include both in the sliced source.
  const start = webgpu.indexOf("function wgpuShadowAtlasInstancedHash(");
  const end = webgpu.indexOf("function wgpuCompositeFrameTransparency", start);
  const ctx = makeCtx({ sceneNumber, wgpuShadowAuthoredStamp: () => 0 });
  vm.runInContext(ts.transpileModule(webgpu.slice(start, end) + "\nglobalThis.__hash = wgpuShadowAtlasCastersHash;", { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
  const transforms = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1]);
  const bundle = { meshObjects: [], instancedMeshes: [{ castShadow: true, count: 1, transforms }] };
  const before = ctx.__hash(bundle);
  assert.equal(ctx.__hash(bundle).staticHash, before.staticHash, "unchanged transforms hash the same");
  transforms[12] = 5;
  const after = ctx.__hash(bundle);
  assert.notEqual(after.staticHash, before.staticHash, "moved instance must change the hash so tiles redraw");
  const noData = ctx.__hash({ meshObjects: [], instancedMeshes: [{ castShadow: true }] });
  assert.equal(noData.hasDynamicCasters, true, "instanced caster with no revision/transforms is dynamic");
});

test("F7: paraboloid point lights get six usable cube-face tiles, not zero matrices", () => {
  function mat4MultiplyInto(out: ArrayLike<number> & { [index: number]: number }, a: ArrayLike<number>, b: ArrayLike<number>): typeof out {
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = s;
    }
    return out;
  }
  const ctx = makeCtx({ sceneNumber, sceneMat4MultiplyInto: mat4MultiplyInto,
    sceneWebGPUShadowCascadeCount: () => 1, sceneShadowLightSpaceMatrix: () => IDENTITY.slice(),
    sceneWebGPUShadowDepthMatrix: (matrix: number[]) => matrix, wgpuFitShadowSlot: () => {} });
  vm.runInContext(transpile("client/js/bootstrap-src/15a2-scene-shadow-atlas-plan.ts"), ctx);
  vm.runInContext(transpile("client/runtime/scene3d/webgpu-shadow-atlas.ts"), ctx);
  const plan = ctx.wgpuPlanShadowAtlas(
    [{ kind: "point", castShadow: true, shadowPointMode: "paraboloid", shadowSize: 256, x: 1, y: 2, z: 3, range: 20, intensity: 2 }],
    { x: 0, y: 0, z: 0, far: 100 }, IDENTITY, { minX: -10, minY: -10, minZ: -10, maxX: 10, maxY: 10, maxZ: 10 }, 1, 4096, 0);
  assert.equal(plan.tiles.length, 6, "paraboloid request falls back to the six-face path");
  assert.equal(plan.lights[0].kindCode, 2, "cube-face sampling path, not paraboloid kind 3");
  for (const tile of plan.tiles) assert.ok(tile.matrix.some((v) => v !== 0), "every tile matrix is non-zero");
});

// The water chunk without its shader text, which these tests replace.
function waterSource(): string {
  const { chunks }: { chunks: Array<{ name: string; sources: string[] }> } = JSON.parse(srcOf("client/js/bootstrap-src/chunks.json"));
  const sources = chunks.find((chunk) => chunk.name === "bootstrap-feature-scene3d-webgpu-water.js")!.sources;
  return transpile(...sources.filter((source) => !source.endsWith("water-shaders.ts")).map((source) => path.join("client/js", source)));
}

test("each renderer's water keeps the helpers that it was started with", () => {
  const ctx = makeCtx({ sceneWebGPUWaterShaders: () => ({}) });
  vm.runInContext(waterSource(), ctx);
  const calls: string[] = [];
  const start = (name: string) => ctx.__gosx_scene3d_webgpu_water_api.create({ sceneBool: () => { calls.push(name); return false; } });
  const state = { waterSystems: new Map([["w", { system: { waterClock: {} } }]]), waterClockAPI: { sceneWaterResetClock() {} } };
  const first = start("first"), second = start("second");
  first.setLifecycle(state, {});
  second.setLifecycle(state, {});
  assert.deepEqual(calls, ["first", "second"]);
});

test("F9: queued water drops bind distinct uniform ranges carrying their own event data", () => {
  const raw = waterSource();
  const exposed = raw.replace("updateWaterSystems,", "updateWaterSystems, dispatchWaterDropEvents, dispatchWaterObjectDisplacementEvents,");
  assert.notEqual(exposed, raw, "factory return exposed for the test");
  const { device, calls } = mockDevice();
  const uniformBuffer = device.createBuffer({ label: "uniform", size: 256 });
  const ctx = makeCtx({ sceneWebGPUWaterShaders: () => ({}) });
  vm.runInContext(exposed, ctx);
  const host = {
    sceneNumber, sceneBool: (value: unknown, fallback: boolean) => (typeof value === "boolean" ? value : fallback),
    sceneColorRGBA: (): number[] => [0.48, 0.82, 0.92, 1],
    wgpuRequirePipeline: (pipeline: unknown) => pipeline,
    wgpuCreateTrackedBuffer: (_ms: unknown, device: MockDevice, usage: number, size: number) => device.createBuffer({ size, usage }),
  };
  const api = ctx.__gosx_scene3d_webgpu_water_api.create(host);
  const scratch = new ArrayBuffer(256);
  const waterState = { waterUniformScratch: scratch, waterUniformScratchF: new Float32Array(scratch), waterUniformScratchU: new Uint32Array(scratch),
    waterObjectSphereScratch: new Float32Array(128), waterComputeBindGroupLayout: { id: "compute-layout" } };
  const bufferA = device.createBuffer({ label: "A", size: 4096 }), bufferB = device.createBuffer({ label: "B", size: 4096 });
  const sphereBuffer = device.createBuffer({ label: "spheres", size: 512 });
  const prebuilt = (read: MockBuffer, write: MockBuffer) => device.createBindGroup({ layout: waterState.waterComputeBindGroupLayout, entries: [
    { binding: 0, resource: { buffer: uniformBuffer } }, { binding: 1, resource: { buffer: read } },
    { binding: 2, resource: { buffer: write } }, { binding: 3, resource: { buffer: sphereBuffer } }] });
  const system = { id: "w", resolution: 16, cellCount: 256, frameIndex: 0, seedSalt: 0, uniformBuffer, objectSphereBuffer: sphereBuffer,
    bufferA, bufferB, activeIndex: 0, computeBindGroups: [prebuilt(bufferA, bufferB), prebuilt(bufferB, bufferA)], lastDropEventID: 0 };
  const entry = { seedDrops: 0, dropEvents: [{ id: 1, x: -0.5, z: 0.25 }, { id: 2, x: 0.5, z: -0.25 }] };
  const result = api.dispatchWaterDropEvents(system, entry, device.createCommandEncoder(), { id: "drop-pipe" }, 0, waterState, device);
  assert.equal(result.dispatches, 2);
  const expectedX = [-0.5, 0.5];
  calls.computePasses.forEach((pass, idx) => {
    const bg = pass.bindGroups[0];
    const range = bg.desc.entries.find((e) => e.binding === 0)!.resource;
    const write = calls.writes.find((w) => w.buf === range.buffer && w.offset === (range.offset || 0) && w.data && ArrayBuffer.isView(w.data) && w.data.length >= 52);
    assert.ok(write, `dispatch ${idx} uniform range was written`);
    assert.equal((write!.data as Float32Array)[48], expectedX[idx], `dispatch ${idx} reads its own dropX`);
  });
  const ranges = calls.computePasses.map((p) => { const r = p.bindGroups[0].desc.entries[0].resource; return `${(r.buffer as MockBuffer).id}:${r.offset || 0}`; });
  assert.notEqual(ranges[0], ranges[1], "queued drops must not share one uniform range");
});

test("F10: repeated built-in tone-mapping uploads use distinct parameter buffers", () => {
  const ctx = makeCtx();
  vm.runInContext(transpile("client/runtime/scene3d/webgpu-selena-post.ts"), ctx);
  const buffers = new Map<string, { key: string; size: number }>(), writes: Array<{ buf: unknown; data: number[] }> = [], passes: Array<{ desc: MockDesc }> = [];
  const host = { sampler: {},
    device: checkGPUBindings({ createBindGroupLayout: (desc: MockDesc) => ({ desc }), createBindGroup: (desc: MockDesc) => ({ desc }),
      queue: { writeBuffer(buf: unknown, off: number, data: ArrayLike<number>) { writes.push({ buf, data: Array.from(data) }); } } }),
    getParamBuffer(key: string, size: number) { if (!buffers.has(key)) buffers.set(key, { key, size }); return buffers.get(key); },
    getPipeline: (name: string) => ({ name }),
    fullscreenPass(enc: unknown, pipe: unknown, bg: { desc: MockDesc }) { passes.push(bg); } };
  const post = ctx.wgpuCreateBuiltinSelenaPost(host);
  post.run({}, "toneMapping", "src", [1, 0, 0, 0, 1], {}, {}, undefined, "toneMapping:0");
  post.run({}, "toneMapping", "src", [2, 0, 0, 0, 1], {}, {}, undefined, "toneMapping:1");
  const used = passes.map((bg) => bg.desc.entries!.find((e) => e.binding === 4)!.resource.buffer);
  assert.notEqual(used[0], used[1], "each occurrence binds its own parameter buffer");
  assert.equal(writes.find((w) => w.buf === used[0])!.data[0], 1);
  assert.equal(writes.find((w) => w.buf === used[1])!.data[0], 2);
  const webgpu = createRequire(import.meta.url)("./scene3d-renderer-source-set.ts").readSceneRendererBackendSrc("webgpu");
  assert.match(webgpu, /"vignette:"\s*\+\s*i/);
  assert.match(webgpu, /"colorGrade:"\s*\+\s*i/);
  assert.match(webgpu, /"bloomComposite:"\s*\+\s*i/);
});

test("F11: AgX atmosphere pass counts as the output transform (no second tone map)", () => {
  const webgpu = srcOf("client/runtime/scene3d/webgpu-frame-passes.ts");
  const start = webgpu.indexOf("function wgpuHasEnvAny(");
  const end = webgpu.indexOf("function wgpuComputeFrameScaling", start);
  const ctx = makeCtx({ SCENE_POST_TONE_MAPPING: "toneMapping",
    wgpuLazyFlag: (v: unknown) => v === true || Boolean(v && typeof v === "object" && (v as { enabled?: unknown }).enabled === true),
    sceneTransmissionEffects: (effects: PostEffect[]) => effects.concat([{ kind: "toneMapping", mode: "aces", implicit: true }]) });
  vm.runInContext(ts.transpileModule(webgpu.slice(start, end) + "\nglobalThis.__lazy = wgpuLazyOutputEffects;", { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
  const agx = [{ kind: "atmosphere", agx: true }];
  assert.equal(ctx.__lazy(agx, { gi: true }), agx, "AgX already tone-mapped: nothing appended");
  const bare = ctx.__lazy([], { gi: true });
  assert.equal(bare.length, 1, "control: GI without an authored transform still gets the implicit one");
  assert.equal(bare[0].implicit, true);
});

test("F12: WBOIT resolve returns coverage-composited alpha", () => {
  const ctx = makeCtx();
  vm.runInContext(transpile("client/runtime/scene3d/wboit-wgpu.ts"), ctx);
  const api = ctx.__gosx_scene3d_wboit_wgpu_api;
  assert.match(api.WGSL_WBOIT_RESOLVE_FRAGMENT, /coverage \+ opaque\.a \* \(1\.0 - coverage\)/);
  assert.doesNotMatch(api.WGSL_WBOIT_RESOLVE_FRAGMENT, /mix\(opaque\.rgb, avgColor, coverage\), opaque\.a\)/);
});

test("F13: PBR WBOIT accumulation uses the authored weight power and depth scale", () => {
  const webgpu = srcOf("client/runtime/scene3d/webgpu-lit-shaders.ts") + srcOf("client/runtime/scene3d/webgpu-frame-passes.ts");
  const passes = srcOf("client/runtime/scene3d/webgpu-pipeline-cache.ts");
  assert.match(webgpu, /override GOSX_WBOIT_WEIGHT_POWER: f32 = 3\.0;/);
  assert.match(webgpu, /override GOSX_WBOIT_DEPTH_SCALE: f32 = 1\.0;/);
  const accum = webgpu.slice(webgpu.indexOf("fn gosxWBOITAccumOut"), webgpu.indexOf("fn gosxWBOITAccumOut") + 600);
  assert.match(accum, /GOSX_WBOIT_WEIGHT_POWER/);
  assert.match(accum, /GOSX_WBOIT_DEPTH_SCALE/);
  assert.doesNotMatch(accum, /pow\(max\(0\.05, 1\.0 - z \* 0\.9\), 3\.0\)/);
  assert.match(webgpu, /wboitWeightPower/, "accumulation binds the authored weightPower");
  assert.match(webgpu, /wboitDepthScale/, "accumulation binds the authored depthScale");
  assert.match(passes, /wboitWeightPower/, "pipeline cache key includes the WBOIT parameters");
});

test("F14: RCAS normalization bounds the largest channel and is reversible for constant HDR colors", () => {
  const ctx = makeCtx();
  vm.runInContext(transpile("client/runtime/scene3d/webgpu-postfx.ts"), ctx);
  const frag = ctx.WGSL_POST_RCAS_FRAGMENT;
  assert.match(frag, /max\(c\.r,\s*max\(c\.g,\s*c\.b\)\)/, "scale derives from the largest channel");
  assert.doesNotMatch(frag, /1\.0 \+ max\(0\.0, l - 1\.0\)/, "luminance compress divisor removed");
  assert.match(frag, /sharpened \* s/, "result is scaled back by the same factor");
});

test("F15: vignette and color grade preserve sampled alpha", () => {
  const webgpu = srcOf("client/runtime/scene3d/webgpu-post-programs.ts");
  const vignette = webgpu.slice(webgpu.indexOf("var WGSL_POST_VIGNETTE_FRAGMENT"), webgpu.indexOf("var WGSL_POST_VIGNETTE_FRAGMENT") + 900);
  const grade = webgpu.slice(webgpu.indexOf("var WGSL_POST_COLORGRADE_FRAGMENT"), webgpu.indexOf("var WGSL_POST_COLORGRADE_FRAGMENT") + 1200);
  for (const [name, seg] of [["vignette", vignette], ["colorGrade", grade]]) {
    assert.doesNotMatch(seg, /return vec4f\([^;]*,\s*1\.0\);/, `${name} must not force alpha 1`);
    assert.match(seg, /sampled\.a/, `${name} returns the sampled alpha`);
  }
});
