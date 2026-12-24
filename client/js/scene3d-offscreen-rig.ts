"use strict";
// Page and worker in one Node process for Props.OffscreenWorker tests. The page
// is the runtime test harness running the built bootstrap.js; the worker is the
// built worker bundle in its own VM context. Messages cross with
// structuredClone, one macrotask later, in order.
const vm = require("node:vm");
const H = require("./runtime-test-harness.ts");
const { readBuilt } = require("./built-runtime.ts");

type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type FakeGPUDevice = import("./runtime-test-harness.ts").FakeGPUDevice;
type FakeWebGLContext = import("./runtime-test-harness.ts").FakeWebGLContext;
type FakeWebGPUCanvasContext = import("./runtime-test-harness.ts").FakeWebGPUCanvasContext;
type FetchRoute = import("./runtime-test-harness.ts").FetchRoute;
type RuntimeTestEnv = import("./runtime-test-harness.ts").RuntimeTestEnv;
type VMContext = import("node:vm").Context;
type Timer = ReturnType<typeof setTimeout>;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Browsers name host objects by class, which the mirror encoder relies on.
Object.defineProperty(H.FakeElement.prototype, Symbol.toStringTag, { configurable: true, get() { return "HTMLElement"; } });
Object.defineProperty(H.FakeWebGLContext.prototype, Symbol.toStringTag, { configurable: true, get() { return "WebGL2RenderingContext"; } });

function makeGL2() {
  const gl = new H.FakeWebGLContext({});
  gl.checkFramebufferStatus = () => (gl.FRAMEBUFFER_COMPLETE = 0x8cd5);
  gl.scissor = gl.scissor || (() => {});
  return gl;
}

// The harness's fake device, plus the pass methods it leaves out.
function makeGPU(options?: Parameters<typeof H.makeFakeGPUDevice>[0]) {
  const gpu = H.makeFakeGPUDevice(options), create = gpu.device.createCommandEncoder.bind(gpu.device);
  gpu.device.createCommandEncoder = (...args: Parameters<typeof create>) => {
    const encoder = create(...args), begin = encoder.beginRenderPass.bind(encoder);
    encoder.beginRenderPass = (d) => Object.assign(begin(d), { setViewport() {}, setScissorRect() {}, setBlendConstant() {}, setStencilReference() {} });
    return encoder;
  };
  return gpu;
}

const GPU = {
  GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 },
  GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }, GPUMapMode: { READ: 1, WRITE: 2 },
};
const gpuFor = (device: FakeGPUDevice) => ({
  requestAdapter: async () => ({ features: device.features, limits: device.limits || {}, info: { vendor: "test", architecture: "test" }, requestDevice: async () => device }),
  getPreferredCanvasFormat: () => "rgba8unorm",
});

interface WorkerEvent { type: string; data?: unknown }
type WorkerListener = (this: Emitter, event: WorkerEvent) => void;
class Emitter {
  listeners = new Map<string, Set<WorkerListener>>();
  addEventListener(type: string, fn: WorkerListener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: WorkerListener) { this.listeners.get(type)?.delete(fn); }
  dispatchEvent(event: WorkerEvent) { for (const fn of [...(this.listeners.get(event.type) || [])]) fn.call(this, event); return true; }
}

class OffCanvas extends Emitter {
  width: number; height: number; contexts: { gpu?: FakeWebGPUCanvasContext; gl?: FakeWebGLContext } = {};
  constructor(width: number, height: number) { super(); this.width = width; this.height = height; }
  get [Symbol.toStringTag]() { return "OffscreenCanvas"; }
  getContext(kind: string) {
    if (kind === "webgpu") return this.contexts.gpu ||= new H.FakeWebGPUCanvasContext();
    if (kind !== "webgl2" && kind !== "webgl") return null;
    const gl = this.contexts.gl ||= makeGL2();
    gl.canvas = this;
    return gl;
  }
}

interface WorkerMessage { type: string; [field: string]: unknown }
interface WorkerOptions {
  // null when the worker has no WebGPU.
  device?: FakeGPUDevice | null;
  // Holds back the worker's ready message until the test calls releaseReady.
  holdReady?: boolean; releaseReady?: () => void;
  scope?(scope: VMContext): void;
}
interface WorkerLog {
  workers: { url: string; terminated: boolean; terminate(): void }[];
  to: WorkerMessage[]; from: WorkerMessage[];
  imports: string[]; workerConsole: string[]; pageWarnings: string[];
  canvas?: OffCanvas;
}

function workerClass(options: WorkerOptions, log: WorkerLog) {
  return class FakeWorker extends Emitter {
    url: string; terminated = false; scope: VMContext; inbox = new Emitter(); timers = new Set<Timer>();
    constructor(url: string) {
      super();
      this.url = String(url);
      log.workers.push(this);
      const self = this;
      const scope: VMContext = {
        Object, Array, ArrayBuffer, SharedArrayBuffer, DataView, Map, Set, WeakMap, WeakSet, Promise, Symbol, Error, TypeError, RangeError, JSON, Math, Date,
        Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array, Float32Array, Float64Array, BigInt64Array, BigUint64Array,
        URL, URLSearchParams, Blob, AbortController, TextDecoder, TextEncoder, structuredClone, queueMicrotask,
        console: {
          log() {}, info() {},
          warn(...a: unknown[]) { log.workerConsole.push(a.map(String).join(" ")); },
          error(...a: unknown[]) { log.workerConsole.push(a.map(String).join(" ")); }
        },
        setTimeout(fn: () => void, ms?: number) { const t: Timer = setTimeout(() => { self.timers.delete(t); if (!self.terminated) fn(); }, ms); self.timers.add(t); return t; },
        clearTimeout(t: Timer) { self.timers.delete(t); clearTimeout(t); }, setInterval, clearInterval,
        performance: { now: () => performance.now(), mark() {}, measure() {}, clearMarks() {}, getEntriesByType() { return []; } },
        location: { href: "http://localhost:3000" + this.url, origin: "http://localhost:3000", protocol: "http:", host: "localhost:3000" },
        navigator: { userAgent: "FakeBrowser/1.0", hardwareConcurrency: 8, deviceMemory: 8 },
        OffscreenCanvas: OffCanvas, WebGL2RenderingContext: H.FakeWebGLContext,
        CustomEvent: class { type: string; detail: unknown; constructor(type: string, init: { detail?: unknown } = {}) { this.type = type; this.detail = init.detail; } },
        Event: class { type: string; constructor(type: string) { this.type = type; } },
        createImageBitmap: async (s?: { width?: number; height?: number }) => ({ width: s?.width || 4, height: s?.height || 4, close() {} }),
        async fetch() { return new Response(null, { status: 404 }); },
        postMessage(message: WorkerMessage) {
          if (self.terminated) return;
          const copy = structuredClone(message);
          log.from.push(copy);
          const deliver = () => { if (!self.terminated) self.dispatchEvent({ type: "message", data: copy }); };
          if (options.holdReady && copy.type === "ready") options.releaseReady = deliver;
          else setTimeout(deliver, 0);
        },
        addEventListener: (type: string, fn: WorkerListener) => self.inbox.addEventListener(type, fn),
        removeEventListener: (type: string, fn: WorkerListener) => self.inbox.removeEventListener(type, fn),
        dispatchEvent: (event: WorkerEvent) => self.inbox.dispatchEvent(event),
        importScripts(...urls: string[]) {
          for (const url of urls) {
            const name = new URL(url, "http://localhost:3000/").pathname.replace("/gosx/", "");
            log.imports.push(name);
            vm.runInContext(readBuilt(name), scope, { filename: "worker:" + name });
          }
        },
        ...GPU,
      };
      scope.self = scope;
      scope.globalThis = scope;
      if (options.device) scope.navigator.gpu = gpuFor(options.device);
      options.scope?.(scope);
      this.scope = vm.createContext(scope);
      vm.runInContext(readBuilt("bootstrap-feature-scene3d-offscreen-worker.js"), scope, { filename: "worker:entry" });
    }
    postMessage(message: WorkerMessage) {
      if (this.terminated) return;
      const copy = message.type === "init" ? { ...message, options: structuredClone(message.options) } : structuredClone(message);
      log.to.push(copy);
      setTimeout(() => { if (!this.terminated) this.inbox.dispatchEvent({ type: "message", data: copy }); }, 0);
    }
    terminate() { this.terminated = true; for (const t of this.timers) clearTimeout(t); }
  };
}

interface WorkerSceneOptions {
  backend: string;
  props: object;
  gpu?: Parameters<typeof H.makeFakeGPUDevice>[0];
  features?: string[];
  fetchRoutes?: Record<string, FetchRoute>;
  worker?: WorkerOptions;
  prepare?(env: RuntimeTestEnv, mount: FakeElement): void;
}

// mountWorkerScene mounts one Scene3D engine with Props.OffscreenWorker on the
// given backend and runs it until the worker has drawn.
async function mountWorkerScene(o: WorkerSceneOptions) {
  const mount = new H.FakeElement("div", null);
  mount.id = "offscreen-root";
  mount.width = 320;
  mount.height = 200;
  const drawing = makeGPU(o.gpu), page = makeGPU();
  for (const feature of o.features || []) drawing.device.features.add(feature);
  const webgpu = o.backend === "webgpu";
  const engine = {
    id: "gosx-engine-offscreen", component: "GoSXScene3D", kind: "surface", mountId: mount.id, jsExport: "GoSXScene3D", capabilities: ["canvas", "animation"],
    props: {
      width: 320, height: 200, autoRotate: false, offscreenWorker: true, offscreenWorkerURL: "/gosx/bootstrap-feature-scene3d-offscreen-worker.js",
      ...(webgpu ? { preferWebGPU: true } : { forceWebGL: true }), ...o.props,
    },
  };
  const log: WorkerLog = { workers: [], to: [], from: [], imports: [], workerConsole: [], pageWarnings: [] };
  const fetchRoutes: Record<string, FetchRoute> = { ...o.fetchRoutes };
  for (const chunk of ["webgpu", "webgpu-post", "webgl", "webgpu-ocean", "webgl-ocean", "depthfx", "gltf"]) {
    fetchRoutes["/gosx/bootstrap-feature-scene3d-" + chunk + ".js"] = { text: readBuilt("bootstrap-feature-scene3d-" + chunk + ".js") };
  }
  const env = H.createContext({
    elements: [mount], enableWebGL: true, createWebGL2Context: makeGL2, enableWebGPU: webgpu,
    navigatorGPU: webgpu ? gpuFor(page.device) : undefined, manifest: { engines: [engine] }, fetchRoutes,
  });
  Object.assign(env.context, GPU, { WebGL2RenderingContext: H.FakeWebGLContext });
  const worker: WorkerOptions = { device: webgpu ? drawing.device : null, ...o.worker };
  env.context.Worker = workerClass(worker, log);
  env.context.HTMLCanvasElement = class { transferControlToOffscreen() {} };
  H.FakeElement.prototype.transferControlToOffscreen = function() {
    if (this._webglContext || this._webgpuContext) throw new Error("InvalidStateError");
    return log.canvas = new OffCanvas(this.width, this.height);
  };
  env.context.console.warn = (...a: unknown[]) => { log.pageWarnings.push(a.map(String).join(" ")); };
  env.context.console.error = (...a: unknown[]) => { log.pageWarnings.push(a.map(String).join(" ")); };
  const raf = H.installManualRAF(env.context);
  // The server advertises each optional chunk on the runtime's script tag.
  const tag = env.context.document.createElement("script");
  tag.setAttribute("data-gosx-script", "bootstrap");
  for (const chunk of ["depthfx", "gltf", "webgpu", "webgpu-post", "webgl", "webgpu-ocean", "webgl-ocean"]) tag.setAttribute("data-gosx-scene3d-" + chunk + "-url", "/gosx/bootstrap-feature-scene3d-" + chunk + ".js");
  env.context.document.head.appendChild(tag);
  o.prepare?.(env, mount);
  H.runScript(H.bootstrapSource, env.context, "bootstrap.js");
  let frame = 0;
  const step = async (count = 1, ms = 4) => { for (let i = 0; i < count; i++) { raf.flush(16 * ++frame); await wait(ms); } };
  await wait(400);
  await step(12, 10);
  return {
    env, mount, log, step, wait, drawing, worker,
    attr: (key: string) => mount.getAttribute("data-gosx-scene3d-" + key),
    stop() { log.workers.forEach((w) => w.terminate()); },
  };
}

const shared = module.exports = { mountWorkerScene, wait };
export type Exports = typeof shared;
export type { WorkerLog, WorkerOptions, WorkerSceneOptions };
