"use strict";

// A stricter WebGPU fake for the GPU-driven tests. On top of the binding check it
// rejects what a real queue rejects at submit time: a pipeline that does not fit
// its pass, and a destroyed buffer or texture that a pass still uses.

const vm = require("node:vm");
const H = require("./runtime-test-harness.ts");
const { checkGPUBindings } = require("./webgpu-binding-check.mts");
const { readBuilt } = require("./built-runtime.ts");

// What one submit ran, and why a real queue would reject it.
interface Submit { passes: string[]; problems: string[] }
interface JudgeOptions { deferDone?: boolean }
interface StrictHarnessOptions extends JudgeOptions {
  occlusion?: boolean;
  size?: number;
  limits?: Record<string, number>;
  device?: Parameters<typeof H.makeFakeGPUDevice>[0] & object;
}
// A type, because an interface does not fit the open camera of a bundle.
type CameraPose = { x: number; y: number; z: number; rotationX?: number; rotationY?: number; fov: number; near: number; far: number };
interface Upload { label?: string; offset: number; bytes: number }
// A direct draw has an instanceCount, and an indirect one a buffer and an offset.
interface RecordedDraw {
  pipeline: { desc: import("./runtime-test-harness.ts").FakeGPURenderPipelineDescriptor } | null;
  instanceCount?: number; buffer?: { label?: string }; offset?: number;
}

type FakeGPUBindGroup = import("./runtime-test-harness.ts").FakeGPUBindGroup;
type FakeGPUBuffer = import("./runtime-test-harness.ts").FakeGPUBuffer;
type FakeGPUCommandBuffer = import("./runtime-test-harness.ts").FakeGPUCommandBuffer;
type FakeGPUDevice = import("./runtime-test-harness.ts").FakeGPUDevice;
type FakeGPURenderBundle = import("./runtime-test-harness.ts").FakeGPURenderBundle;
type FakeGPURenderPassDescriptor = import("./runtime-test-harness.ts").FakeGPURenderPassDescriptor;
type FakeGPURenderPipeline = import("./runtime-test-harness.ts").FakeGPURenderPipeline;
type FakeGPUTexture = import("./runtime-test-harness.ts").FakeGPUTexture;
type Forward<Method extends (...args: never[]) => unknown> = import("./runtime-test-harness.ts").Forward<Method>;
type SceneBuiltBundle = import("./runtime-test-harness.ts").SceneBuiltBundle;
type SceneBundleArgs = import("./runtime-test-harness.ts").SceneBundleArgs;
type SceneCapability = import("./runtime-test-harness.ts").SceneCapability;
type SceneFrameAPI<State> = import("./runtime-test-harness.ts").SceneFrameAPI<State>;
type SceneInstancedMesh = import("./runtime-test-harness.ts").SceneInstancedMesh;
type SceneObjectRecord = import("./runtime-test-harness.ts").SceneObjectRecord;
type SceneState = import("./runtime-test-harness.ts").SceneState;

// The parts of a scene that GPU-driven drawing adds or reads.
interface GPUDrivenSettings { occlusion?: boolean; shadowCulling?: boolean }
interface GPUDrivenMesh extends SceneInstancedMesh { count: number; transforms: ArrayLike<number>; viewCulled?: boolean }
interface GPUDrivenBundle extends SceneBuiltBundle { gpuDriven?: GPUDrivenSettings; instancedMeshes: GPUDrivenMesh[] }
interface GPUDrivenState extends SceneState { gpuDriven?: GPUDrivenSettings }
interface GPUDrivenSceneAPI extends SceneFrameAPI<GPUDrivenState> {
  createSceneState(props: { scene: object }, capability?: SceneCapability | null): GPUDrivenState;
  createSceneRenderBundle(...frame: SceneBundleArgs): GPUDrivenBundle;
  normalizeSceneInstancedMeshEntry(raw: object, index: number, previous: object | null): GPUDrivenMesh;
}

// What this file adds to the objects of the fake device.
interface JudgedBuffer extends FakeGPUBuffer { serial?: number; shadow?: Uint8Array }
interface JudgedCommands extends FakeGPUCommandBuffer { judged?: { used: Set<UsedResource>; problems: Set<string>; passes: string[] } }
// A buffer or a texture, by what a report says of it.
interface UsedResource { __kind: string; destroyed?: boolean; label?: string; size?: number; desc?: { label?: string; format?: string } }
// The calls that judge watches, with the arguments that it reads. Only a render pass has its pipelines checked.
interface PassCalls {
  setPipeline: [pipeline: FakeGPURenderPipeline];
  setBindGroup: [slot: number, group: FakeGPUBindGroup];
  setVertexBuffer: [slot: number, buffer: FakeGPUBuffer | null];
  setIndexBuffer: [buffer: FakeGPUBuffer];
  drawIndirect: [buffer: FakeGPUBuffer];
  drawIndexedIndirect: [buffer: FakeGPUBuffer];
  dispatchWorkgroupsIndirect: [buffer: FakeGPUBuffer];
  executeBundles: [bundles: FakeGPURenderBundle | FakeGPURenderBundle[]];
}
type WatchedPass = { [Name in keyof PassCalls]?: (...args: never) => void };

// judge applies two WebGPU rules to a fake device. A render pipeline must match
// the formats and the sample count of its pass, and a submit must not use a
// destroyed buffer or texture. Either fault rejects the whole submit.
function judge(device: FakeGPUDevice, options: JudgeOptions = {}) {
  const textureOf = new WeakMap<object, FakeGPUTexture>();
  const submits: Submit[] = [], waiting: Array<() => void> = [];
  const createTexture = device.createTexture;
  device.createTexture = function (desc) {
    const texture = createTexture.call(this, desc), createView = texture.createView;
    texture.createView = function (...a) { const view = createView.apply(this, a); textureOf.set(view, texture); return view; };
    return texture;
  };
  const createBuffer = device.createBuffer;
  let serial = 0;
  device.createBuffer = function (desc) {
    const b: JudgedBuffer = createBuffer.call(this, desc); b.label = desc?.label; b.serial = serial++; return b;
  };
  // A real queue reports finished work later, so buffers retire later as well.
  if (options.deferDone !== false) device.queue.onSubmittedWorkDone = () => new Promise<void>((done) => waiting.push(done));
  const create = device.createCommandEncoder;
  device.createCommandEncoder = function (desc) {
    const encoder = create.call(this, desc), used = new Set<UsedResource>(), problems = new Set<string>(), passes: string[] = [];
    const useGroup = (group: FakeGPUBindGroup | null) => {
      for (const entry of group?.desc?.entries || []) {
        if (entry.resource?.buffer) used.add(entry.resource.buffer);
        else if (entry.resource && textureOf.has(entry.resource)) used.add(textureOf.get(entry.resource)!);
      }
    };
    const watch = (pass: WatchedPass, label: string, target: FakeGPURenderPassDescriptor | null) => {
      passes.push(label);
      const on = <Name extends keyof PassCalls>(name: Name, see: (...a: PassCalls[Name]) => void) => {
        const fn: { apply(self: unknown, args: unknown[]): void } | undefined = pass[name];
        if (typeof fn === "function") pass[name] = function (...a: PassCalls[Name]) { see(...a); return fn.apply(this, a); };
      };
      on("setBindGroup", (_slot, group) => useGroup(group));
      on("setVertexBuffer", (_slot, buffer) => { if (buffer) used.add(buffer); });
      for (const name of ["setIndexBuffer", "drawIndirect", "drawIndexedIndirect", "dispatchWorkgroupsIndirect"] as const)
        on(name, (buffer) => used.add(buffer));
      if (!target) return;
      const color = (target.colorAttachments || []).filter(Boolean).map((a) => textureOf.get(a.view));
      const depth = textureOf.get(target.depthStencilAttachment?.view!);
      for (const t of [...color, depth]) if (t) used.add(t);
      const formats = color.map((t) => t?.desc.format || "canvas");
      const samples = color.concat(depth ? [depth] : []).map((t) => t?.desc.sampleCount || 1)[0] || 1;
      const fits = (p: FakeGPURenderPipeline) => {
        const want = (p?.desc?.fragment?.targets || []).map((t) => t && t.format), count = p?.desc?.multisample?.count || 1;
        const same = want.length === formats.length && want.every((f, i) => formats[i] === "canvas" || f === formats[i]);
        if (!same || count !== samples) problems.add(`pass "${label}" (${formats.join("+") || "depth only"}, ${samples} sample) cannot run pipeline "${p?.desc?.label}" (${want.join("+") || "depth only"}, ${count} sample)`);
      };
      on("setPipeline", fits);
      on("executeBundles", (list) => {
        for (const bundle of Array.isArray(list) ? list : [list]) {
          for (const p of bundle?.recorded?.pipelines || []) fits(p);
          for (const g of bundle?.recorded?.bindGroups || []) useGroup(g.group);
        }
      });
    };
    const beginRender = encoder.beginRenderPass, beginCompute = encoder.beginComputePass, finish = encoder.finish;
    encoder.beginRenderPass = function (d) { const pass = beginRender.call(this, d); watch(pass, d?.label || "render", d); return pass; };
    encoder.beginComputePass = function (d) { const pass = beginCompute.call(this, d); watch(pass, d?.label || "compute", null); return pass; };
    encoder.finish = function (...a) {
      const out: JudgedCommands = finish.apply(this, a); out.judged = { used, problems, passes }; return out;
    };
    return encoder;
  };
  const submit: Forward<typeof device.queue.submit> = device.queue.submit;
  device.queue.submit = function (list) {
    const passes: string[] = [], problems: string[] = [];
    for (const { judged } of Array.from<JudgedCommands>(list || [])) {
      if (!judged) continue;
      passes.push(...judged.passes); problems.push(...judged.problems);
      for (const r of judged.used) if (r.destroyed) problems.push(`uses destroyed ${r.__kind} "${r.label || r.desc?.label || r.desc?.format}" (${r.size ?? "?"} bytes)`);
    }
    submits.push({ passes, problems });
    return submit.apply(this, arguments);
  };
  return {
    submits, textureOf,
    finishWork() { for (const done of waiting.splice(0)) done(); },
    take() { return submits.splice(0); },
  };
}

type DrawnPass = Record<"draws" | "drawIndexeds" | "drawIndirects" | "drawIndexedIndirects", RecordedDraw[]>;
const draws = (pass: DrawnPass) =>
  [...pass.draws, ...pass.drawIndexeds, ...pass.drawIndirects, ...pass.drawIndexedIndirects];

async function harness(options: StrictHarnessOptions = {}) {
  let court!: ReturnType<typeof judge>; const uploads: Upload[] = [], all: JudgedBuffer[] = [];
  const h = await H.createBoardWebGPUHarness({
    fresh: true,
    configureDevice(device) {
      checkGPUBindings(device);
      Object.assign(device.limits, options.limits || {});
      court = judge(device, options);
      const createBuffer = device.createBuffer;
      device.createBuffer = function (d) { const b = createBuffer.call(this, d); all.push(b); return b; };
      const write = device.queue.writeBuffer;
      device.queue.writeBuffer = function (buffer: JudgedBuffer, offset, data, from = 0, size) {
        const unit = data.BYTES_PER_ELEMENT || 1, bytes = (size ?? data.byteLength / unit - from) * unit;
        const src = new Uint8Array(data.buffer || data, (data.byteOffset || 0) + from * unit, bytes).slice();
        // Keep what the GPU would hold, so a test can run a shader's own test on it.
        buffer.shadow ||= new Uint8Array(buffer.size || 0);
        if (offset + bytes <= buffer.shadow.length) buffer.shadow.set(src, offset);
        uploads.push({ label: buffer.label, offset, bytes });
        return write.call(this, buffer, offset, data, from, size);
      };
    },
    fakeDeviceOptions: { timestampQuery: true, ...(options.device || {}) },
  });
  const realm: { Float32Array: new (source: number | ArrayLike<number>) => Float32Array; Uint32Array: typeof Uint32Array } = vm.runInContext("({ Float32Array, Uint32Array })", h.env.context);
  const floats = (v: number | ArrayLike<number>) => new realm.Float32Array(v), api: GPUDrivenSceneAPI = h.env.context.__gosx_scene3d_api;
  h.canvas.width = h.canvas.height = options.size || 64;
  const at = (count: number, x = 0, z = 0) => { const t = floats(count * 16); for (let i = 0; i < count; i++) t.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x + i, 0, z, 1], i * 16); return t; };
  const batch = (id: string, count: number, transforms = at(count), extra: object = {}) => ({
    id, count, materialIndex: 0, castShadow: false, receiveShadow: true, pickable: true,
    vertices: { positions: floats([-1, -1, 0, 1, -1, 0, 0, 1, 0]), normals: floats([0, 0, 1, 0, 0, 1, 0, 0, 1]), uvs: floats(6), tangents: floats([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]), count: 3 },
    transforms, _instanceStreamBuffer: transforms, _instanceStreamRevision: 1, _gosxTransformChange: { revision: 1, baseRevision: 0, full: true, ranges: [] },
    sourceObjectIndices: realm.Uint32Array.from({ length: count }, (_: unknown, i: number) => i), ...extra,
  });
  const camera = (o: Partial<CameraPose> = {}): CameraPose => ({ x: 0, y: 2, z: 12, fov: 60, near: 0.05, far: 200, ...o });
  const bundle = (objects: SceneObjectRecord[], state: object | null, cam: CameraPose) => {
    const w = h.canvas.width, b = api.createSceneRenderBundle(w, h.canvas.height, "#000", cam, objects, [], [], [], [], {}, 0, [], [], [], [], [], 0, false, { retainedGeometry: true }, state);
    return b;
  };
  let now = 0;
  const show = async (b: GPUDrivenBundle) => {
    h.fake.state.renderPasses.length = 0; h.fake.state.computePasses.length = 0; uploads.length = 0;
    h.renderer.render(b, { width: h.canvas.width, height: h.canvas.height }, { nowMS: (now += 16), active: true });
    await H.flushAsyncWork(); court.finishWork(); await H.flushAsyncWork();
    return court.take();
  };
  // frame draws a list of hand-made batches.
  const frame = (batches: GPUDrivenMesh[], patch: (b: GPUDrivenBundle) => void = () => {}) => {
    const b = bundle([], null, camera());
    b.instancedMeshes = batches.map((x) => Object.assign({}, x)); b.materials = [{ color: "#ff8800", kind: "standard" }];
    b.gpuDriven = { occlusion: Boolean(options.occlusion), shadowCulling: true };
    patch(b);
    return show(b);
  };
  const passNamed = (label: string) => h.fake.state.renderPasses.find((p) => p.descriptor?.label === label);
  const attr = (n: string) => h.mount.getAttribute("data-gosx-scene3d-webgpu-gpu-driven-" + n);
  return { h, api, court, uploads, buffers: all, floats, at, batch, bundle, camera, show, frame, passNamed, attr };
}
const rejected = (submits: Submit[]) => submits.filter((s) => s.problems.length);

// An interface, because typeof a re-exported require() is circular in RequiredModules.
export interface Exports {
  harness: typeof harness; judge: typeof judge; rejected: typeof rejected; draws: typeof draws;
  H: typeof H; readBuilt: typeof readBuilt;
}
const shared: Exports = module.exports = { harness, judge, rejected, draws, H, readBuilt };
export type { GPUDrivenBundle, GPUDrivenMesh, GPUDrivenSceneAPI, GPUDrivenSettings, GPUDrivenState, JudgedBuffer };
export type { RecordedDraw, StrictHarnessOptions, Submit, Upload };
