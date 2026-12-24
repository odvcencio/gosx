// scene3dgate page probe. Install it before the page scripts run (for example
// with Page.addScriptToEvaluateOnNewDocument). It records, without changing
// what the page draws:
//   - WebGPU validation errors: an uncapturederror listener on every device,
//     the result of every popErrorScope the page makes, and its own validation
//     error scope around queue.submit and each create* call;
//   - lost devices (other than a deliberate destroy);
//   - GPU frame time from the runtime's gosx:scene3d:perf events, and the CPU
//     frame interval from requestAnimationFrame.
// Read it with window.__gosxGate.report().
type GateErrorKind = "uncaptured" | "scoped" | "lost";
type GateMethod = (this: unknown, ...args: unknown[]) => unknown;
interface GateGPUError { message: string; }
interface GateDevice extends EventTarget {
  features?: { has?(name: string): boolean };
  lost?: Promise<{ reason?: string; message?: string } | undefined>;
  queue: object;
}
interface GateDeviceClass {
  prototype: {
    pushErrorScope(this: unknown, filter: string): void;
    popErrorScope(this: unknown): Promise<GateGPUError | null>;
  };
}
interface GateAdapterClass {
  prototype: { requestDevice(this: unknown, ...args: unknown[]): Promise<GateDevice | null> };
}
interface GateReport {
  devices: number; timestampQuery: boolean;
  uncaptured: number; scoped: number; lost: number; errors: string[];
  gpuFrameMS: number[]; gpuPassFrameMS: number[]; cpuFrameMS: number[];
  gpuAttrMS: number[]; gpuTimingState: string;
}
interface GateState extends GateReport {
  recording: boolean; lastAttrMS: number;
  reset(): void; stop(): void; report(): GateReport;
}
interface GatePage {
  __gosxGate?: GateState;
  __gosx_scene3d_perf?: boolean;
  GPUAdapter?: GateAdapterClass;
  GPUDevice?: GateDeviceClass;
}

(() => {
  const page = window as unknown as GatePage;
  if (page.__gosxGate) return;
  let last = 0;
  const g: GateState = {
    devices: 0, timestampQuery: false, recording: false,
    uncaptured: 0, scoped: 0, lost: 0, errors: [],
    gpuFrameMS: [], gpuPassFrameMS: [], cpuFrameMS: [], gpuAttrMS: [], gpuTimingState: "", lastAttrMS: 0,
    reset() {
      g.gpuFrameMS = []; g.gpuPassFrameMS = []; g.cpuFrameMS = []; g.gpuAttrMS = []; g.lastAttrMS = 0; last = 0;
      g.recording = true;
    },
    stop() { g.recording = false; },
    report() {
      return {
        devices: g.devices, timestampQuery: g.timestampQuery,
        uncaptured: g.uncaptured, scoped: g.scoped, lost: g.lost, errors: g.errors,
        gpuFrameMS: g.gpuFrameMS, gpuPassFrameMS: g.gpuPassFrameMS, cpuFrameMS: g.cpuFrameMS,
        gpuAttrMS: g.gpuAttrMS, gpuTimingState: g.gpuTimingState
      };
    }
  };
  page.__gosxGate = g;
  page.__gosx_scene3d_perf = true;

  function note(kind: GateErrorKind, text: unknown): void {
    g[kind]++;
    if (g.errors.length < 20) g.errors.push(kind + ": " + String(text).slice(0, 300));
  }

  document.addEventListener("gosx:scene3d:perf", (e) => {
    const d = (e as CustomEvent<{ source?: string; scope?: string; gpuMS?: number; frameMS?: number } | null>).detail || {};
    if (!g.recording || d.source !== "gpu-timestamp") return;
    const gpuMS = Number(d.gpuMS), frameMS = Number(d.frameMS);
    if (d.scope === "frame" && isFinite(gpuMS) && gpuMS > 0) g.gpuFrameMS.push(gpuMS);
    else if (d.scope === "passes" && isFinite(frameMS) && frameMS > 0) g.gpuPassFrameMS.push(frameMS);
  });

  function tick(now: number): void {
    if (g.recording && last) g.cpuFrameMS.push(now - last);
    last = now;
    if (g.recording) {
      const el = document.querySelector("[data-gosx-scene3d-mounted]");
      if (el) {
        g.gpuTimingState = el.getAttribute("data-gosx-scene3d-webgpu-gpu-timing") || "";
        const ms = Number(el.getAttribute("data-gosx-scene3d-webgpu-gpu-ms"));
        if (isFinite(ms) && ms > 0 && ms !== g.lastAttrMS) { g.lastAttrMS = ms; g.gpuAttrMS.push(ms); }
      }
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);

  const Adapter = page.GPUAdapter, Device = page.GPUDevice;
  if (typeof Adapter === "undefined" || typeof Device === "undefined") return;

  const origPush = Device.prototype.pushErrorScope;
  const origPop = Device.prototype.popErrorScope;
  // Observe the page's own scopes without consuming their result.
  Device.prototype.popErrorScope = function () {
    const p = origPop.call(this);
    p.then((err) => { if (err) note("scoped", "page scope: " + err.message); }, () => {});
    return p;
  };

  function scoped(device: GateDevice, target: object, name: string): void {
    const methods = target as Record<string, GateMethod | undefined>;
    const orig = methods[name];
    if (typeof orig !== "function") return;
    methods[name] = function (...args) {
      origPush.call(device, "validation");
      try {
        return orig.apply(this, args);
      } finally {
        origPop.call(device).then((err) => { if (err) note("scoped", name + ": " + err.message); }, () => {});
      }
    };
  }

  const origRequest = Adapter.prototype.requestDevice;
  Adapter.prototype.requestDevice = function (...args) {
    return origRequest.apply(this, args).then((device) => {
      if (!device) return device;
      g.devices++;
      if (device.features && device.features.has && device.features.has("timestamp-query")) g.timestampQuery = true;
      device.addEventListener("uncapturederror", (e) => {
        note("uncaptured", (e as Event & { error?: GateGPUError }).error?.message);
      });
      if (device.lost) device.lost.then((info) => {
        if (info && info.reason !== "destroyed") note("lost", info.reason + " " + info.message);
      });
      for (const n of ["createShaderModule", "createBindGroupLayout", "createPipelineLayout", "createBindGroup",
        "createRenderPipeline", "createComputePipeline", "createBuffer", "createTexture", "createSampler"]) {
        scoped(device, device, n);
      }
      scoped(device, device.queue, "submit");
      return device;
    });
  };
})();
