export function installMeter() {
  const state = {
    vendor: "",
    architecture: "",
    description: "",
    fallback: false,
    timestampQuery: false,
    validationErrors: [],
    handledErrors: [],
    deviceLosses: [],
    submissions: 0,
    allocations: 0,
    liveBytes: 0,
    peakBytes: 0,
    pipelines: 0,
    compilerWaitMs: 0,
  };

  const resourceBytes = new WeakMap();
  const deviceQueues = new WeakMap();
  const installedAdapters = new WeakSet();
  const installedDevices = new WeakSet();
  const startedAt = Date.now();
  const safePush = (list, value) => {
    try {
      list.push(String(value));
    } catch (_) {
      list.push("WebGPU diagnostic unavailable");
    }
  };
  const instrumentDevice = (device) => {
    if (!device || installedDevices.has(device)) return device;
    installedDevices.add(device);
    globalThis.__benchDevice = device;
    try {
      deviceQueues.set(device, device.queue);
      const originalSubmit = device.queue.submit;
      if (typeof originalSubmit === "function") {
        device.queue.submit = function (...args) {
          state.submissions++;
          return Reflect.apply(originalSubmit, this, args);
        };
      }
    } catch (_) {}
    try {
      const originalAddEventListener = device.addEventListener;
      if (typeof originalAddEventListener === "function") {

        originalAddEventListener.call(device, "uncapturederror", (event) => {
          safePush(state.validationErrors, event && event.error ? event.error.message || event.error : "uncaptured WebGPU error");
        });
        if (device.lost && typeof device.lost.then === "function") {
          device.lost.then((info) => {
            safePush(state.deviceLosses, `${info && info.reason || "unknown"}: ${info && info.message || "device lost"}`);
          }).catch(() => {});
        }

      }
    } catch (_) {}

    try {
      if (typeof device.pushErrorScope === "function" && typeof device.popErrorScope === "function") {
        const originalPop = device.popErrorScope;
        device.popErrorScope = function (...args) {
          const result = Reflect.apply(originalPop, this, args);
          if (result && typeof result.then === "function") {
            return result.then((error) => {
              if (error && state.handledErrors.length < 8) safePush(state.handledErrors, error.message || error);
              return error;
            });
          }
          return result;
        };
      }
    } catch (_) {}

    const trackAllocation = (method, estimate) => {
      try {
        const original = device[method];
        if (typeof original !== "function") return;
        device[method] = function (...args) {
          const resource = Reflect.apply(original, this, args);
          const bytes = Math.max(0, estimate(args[0]) || 0);
          if (resource && typeof resource === "object" && !resourceBytes.has(resource)) {
            resourceBytes.set(resource, bytes);
            state.allocations++;
            state.liveBytes += bytes;
            state.peakBytes = Math.max(state.peakBytes, state.liveBytes);
            try {
              const destroy = resource.destroy;
              if (typeof destroy === "function") {
                resource.destroy = function (...destroyArgs) {
                  if (resourceBytes.has(resource)) {
                    state.liveBytes = Math.max(0, state.liveBytes - resourceBytes.get(resource));
                    resourceBytes.delete(resource);
                  }
                  return Reflect.apply(destroy, this, destroyArgs);
                };
              }
            } catch (_) {}
          }
          return resource;
        };
      } catch (_) {}
    };
    trackAllocation("createBuffer", (descriptor) => Number(descriptor && descriptor.size));
    trackAllocation("createTexture", (descriptor) => {
      if (!descriptor) return 0;
      const formats = { r8unorm: 1, r8snorm: 1, r8uint: 1, r8sint: 1, rg8unorm: 2, rg8snorm: 2, rg8uint: 2, rg8sint: 2, rgba8unorm: 4, rgba8unorm_srgb: 4, bgra8unorm: 4, bgra8unorm_srgb: 4, rgba8snorm: 4, rgba8uint: 4, rgba8sint: 4, rgb10a2unorm: 4, rg11b10ufloat: 4, rgba16float: 8, rgba16uint: 8, rgba16sint: 8, rgba32float: 16, rgba32uint: 16, rgba32sint: 16, r16float: 2, rg16float: 4, r32float: 4, rg32float: 8, depth16unorm: 2, depth24plus: 4, depth24plus_stencil8: 4, depth32float: 4, depth32float_stencil8: 8 };
      const size = descriptor.size || {};
      let width = Number(size.width || size[0] || 1);
      let height = Number(size.height || size[1] || 1);
      let depth = Number(size.depthOrArrayLayers || size[2] || 1);
      if (descriptor.dimension === "1d") { height = 1; depth = 1; }
      if (descriptor.dimension === "2d") depth = Number(size.depthOrArrayLayers || size[2] || 1);
      const bpp = formats[descriptor.format] || 4;
      const samples = Number(descriptor.sampleCount || 1);
      const mips = Math.max(1, Number(descriptor.mipLevelCount || 1));
      let bytes = 0;
      for (let mip = 0; mip < mips; mip++) bytes += Math.max(1, width >> mip) * Math.max(1, height >> mip) * depth * bpp * samples;
      return bytes;
    });

    const timed = (method) => {
      try {
        const original = device[method];
        if (typeof original !== "function") return;
        device[method] = function (...args) {
          state.pipelines++;
          const start = performance.now();
          const result = Reflect.apply(original, this, args);
          if (result && typeof result.then === "function") {
            return result.finally(() => { state.compilerWaitMs += performance.now() - start; });
          }
          state.compilerWaitMs += performance.now() - start;
          return result;
        };
      } catch (_) {}
    };
    timed("createRenderPipeline");
    timed("createComputePipeline");
    timed("createRenderPipelineAsync");
    timed("createComputePipelineAsync");
    return device;
  };

  try {
    const gpu = globalThis.navigator && navigator.gpu;
    if (gpu && typeof gpu.requestAdapter === "function") {
      const originalRequestAdapter = gpu.requestAdapter;
      gpu.requestAdapter = function (...args) {
        return Reflect.apply(originalRequestAdapter, this, args).then(async (adapter) => {
          if (!adapter) return adapter;
          if (!installedAdapters.has(adapter)) {
            installedAdapters.add(adapter);
            try {
              const info = typeof adapter.requestAdapterInfo === "function" ? await adapter.requestAdapterInfo() : adapter.info || {};
              state.vendor = info.vendor || "";
              state.architecture = info.architecture || "";
              state.description = info.description || "";
            } catch (_) {}
            try { state.fallback = !!adapter.isFallbackAdapter; } catch (_) {}
            try { state.timestampQuery = !!(adapter.features && adapter.features.has("timestamp-query")); } catch (_) {}
            const originalRequestDevice = adapter.requestDevice;
            if (typeof originalRequestDevice === "function") {
              adapter.requestDevice = function (...deviceArgs) {
                return Reflect.apply(originalRequestDevice, this, deviceArgs).then(instrumentDevice);
              };
            }
          }
          return adapter;
        });
      };
    }
  } catch (_) {}

  return {
    snapshot() {
      return {
        vendor: state.vendor,
        architecture: state.architecture,
        description: state.description,
        fallback: state.fallback,
        timestampQuery: state.timestampQuery,
        validationErrors: state.validationErrors.slice(),
        handledErrors: state.handledErrors.slice(),
        deviceLosses: state.deviceLosses.slice(),
        submissions: state.submissions,
        allocations: state.allocations,
        liveBytes: state.liveBytes,
        peakBytes: state.peakBytes,
        pipelines: state.pipelines,
        compilerWaitMs: state.compilerWaitMs,
        estimate: "Buffer bytes use descriptor.size; texture residency estimates format bytes per pixel, dimensions, mip levels and sample count; unknown formats assume 4 bytes per pixel.",
        since: new Date(startedAt).toISOString(),
      };
    },
    async idle() {
      const device = globalThis.__benchDevice;
      const queue = device && deviceQueues.get(device);
      if (queue && typeof queue.onSubmittedWorkDone === "function") await queue.onSubmittedWorkDone();
    },
  };
}
