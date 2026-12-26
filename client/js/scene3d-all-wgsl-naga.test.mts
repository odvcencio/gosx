import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const {
  architecture,
  readSceneRendererBackendSrc,
} = require("./scene3d-renderer-source-set.ts");

type Context = import("node:vm").Context;
type ExecError = Error & { stderr?: string }; // execFileSync adds stderr
interface CollectedShader { origin: string; label: string; code: string }
// What the feature controllers below call on the mock device themselves.
interface ControllerDevice {
  createTexture(): { createView(): object };
  createCommandEncoder(): { beginRenderPass(descriptor: object): object };
  createRenderPipeline(descriptor: object): object;
}
type CreateController = (device: ControllerDevice, options?: string | object) => {
  prepare?(): void; dispose?(): void; compileRecipe?(recipe: object): void; stepAndRender?(encoder: object, frame: object): void;
} | undefined;
// The browser features publish these on window; each one has only its own members.
interface ControllerAPI {
  createController?: CreateController; getController?: CreateController; createVSMController?: CreateController;
  createSynthesizer?: CreateController; createSystem?: CreateController;
  renderPathTracerFrame?(controller: ReturnType<CreateController>, frame: object): void;
  seedForwardPass(options: {
    createPipeline(device: ControllerDevice, kind: string, descriptor: object): object;
    requirePipeline(pipeline: object): object;
    [option: string]: unknown;
  }): void;
}

const clientJSDir = __dirname;
const scene3DDir = path.resolve(clientJSDir, "..", "runtime", "scene3d");
const bootstrapSrcDir = path.join(clientJSDir, "bootstrap-src");
const ts = createRequire(path.join(clientJSDir, "..", "runtime", "package.json"))("typescript");

function findNagaBin() {
  const candidates = [
    process.env.NAGA_BIN,
    path.join(os.homedir(), ".cargo", "bin", "naga"),
    "naga",
  ].filter(Boolean);
  for (const bin of candidates) {
    try {
      execFileSync(bin!, ["--version"], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
      return bin;
    } catch (_) {
      // keep searching
    }
  }
  return null;
}

function transpileTS(source: string, fileName: string) {
  return ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
      skipLibCheck: true,
    },
  }).outputText;
}

function makeMockWGPUDevice(collected: CollectedShader[], origin: string) {
  const noop = () => {};
  const fakeBuffer = (desc: Partial<GPUBufferDescriptor> = {}) => ({
    size: desc.size || 256,
    usage: desc.usage || 0,
    destroy: noop,
    getMappedRange: () => new ArrayBuffer(desc.size || 256),
    unmap: noop,
    mapAsync: async () => {},
  });
  const fakeView = () => ({});
  const fakeTex = (desc: { size?: GPUExtent3DDict } = {}) => ({
    width: desc.size?.width || 64,
    height: desc.size?.height || 64,
    depthOrArrayLayers: desc.size?.depthOrArrayLayers || 1,
    createView: fakeView,
    destroy: noop,
  });
  const fakePipeline = () => ({ getBindGroupLayout: () => ({}) });
  const fakePass = {
    setPipeline: noop,
    setBindGroup: noop,
    setVertexBuffer: noop,
    setIndexBuffer: noop,
    setViewport: noop,
    setScissorRect: noop,
    draw: noop,
    drawIndexed: noop,
    drawIndirect: noop,
    drawIndexedIndirect: noop,
    dispatchWorkgroups: noop,
    dispatchWorkgroupsIndirect: noop,
    end: noop,
  };
  return checkGPUBindings({
    features: new Set(["timestamp-query", "shader-f16", "texture-compression-bc", "rg11b10ufloat-renderable"]),
    limits: {
      maxStorageBuffersPerShaderStage: 8,
      maxUniformBuffersPerShaderStage: 12,
      maxSampledTexturesPerShaderStage: 16,
      maxSamplersPerShaderStage: 16,
      maxStorageTexturesPerShaderStage: 8,
      maxComputeWorkgroupStorageSize: 32768,
      maxComputeInvocationsPerWorkgroup: 1024,
      maxComputeWorkgroupSizeX: 1024,
      maxComputeWorkgroupSizeY: 1024,
      maxComputeWorkgroupSizeZ: 64,
      maxBufferSize: 256 * 1024 * 1024,
      maxStorageBufferBindingSize: 128 * 1024 * 1024,
      minUniformBufferOffsetAlignment: 256,
      minStorageBufferOffsetAlignment: 256,
    },
    queue: {
      writeBuffer: noop,
      writeTexture: noop,
      submit: noop,
      onSubmittedWorkDone: async () => {},
    },
    createShaderModule(desc?: GPUShaderModuleDescriptor) {
      if (desc && typeof desc.code === "string" && desc.code.trim()) {
        collected.push({
          origin,
          label: desc.label || "unnamed",
          code: desc.code,
        });
      }
      return {
        label: desc?.label || "",
        getCompilationInfo: async () => ({ messages: [] }),
      };
    },
    createBuffer: fakeBuffer,
    createTexture: fakeTex,
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createRenderPipeline: fakePipeline,
    createRenderPipelineAsync: async () => fakePipeline(),
    createComputePipeline: fakePipeline,
    createComputePipelineAsync: async () => fakePipeline(),
    createQuerySet: () => ({ destroy: noop }),
    createCommandEncoder: () => ({
      beginRenderPass: () => fakePass,
      beginComputePass: () => fakePass,
      copyBufferToBuffer: noop,
      copyTextureToTexture: noop,
      copyBufferToTexture: noop,
      copyTextureToBuffer: noop,
      clearBuffer: noop,
      finish: () => ({}),
    }),
    pushErrorScope: noop,
    popErrorScope: async () => null,
    destroy: noop,
  });
}

function makeSandbox(collected: CollectedShader[], origin: string) {
  const device = makeMockWGPUDevice(collected, origin);
  const windowObj: Context = {
    devicePixelRatio: 1,
    __gosx_scene3d_api: {},
    __gosx_scene3d_asset_ext: {},
    __gosx_scene3d_selena: {},
    __gosx_elio_graph: {},
    __gosx_scene3d_node_poses: {},
    __gosx_scene3d_postfx_webgpu: {},
    __gosx_scene3d_depthfx_api: {},
    __gosx_scene3d_smaa_api: {},
    performance: { now: () => 0 },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  const sandbox = {
    window: windowObj,
    self: windowObj,
    globalThis: windowObj,
    console: { log: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    performance: windowObj.performance,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Promise,
    Error,
    TypeError,
    RangeError,
    Uint8Array,
    Int8Array,
    Uint16Array,
    Int16Array,
    Uint32Array,
    Int32Array,
    Float32Array,
    Float64Array,
    ArrayBuffer,
    DataView,
    TextEncoder,
    TextDecoder,
    JSON,
    RegExp,
    Date,
    isFinite,
    isNaN,
    parseInt,
    parseFloat,
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    GPUBufferUsage: { VERTEX: 32, INDEX: 16, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, COPY_SRC: 4, COPY_DST: 8, MAP_READ: 1, MAP_WRITE: 2 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUMapMode: { READ: 1, WRITE: 2 },
    GPUColorWrite: { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 },
    sceneBackendRegistry: { register: () => {} },
    sceneNumber: (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d),
    sceneClamp: (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v)),
    sceneColorRGBA: (c: unknown, fb = [1, 1, 1, 1]) => Array.isArray(c) ? c : fb,
    sceneNormalizeMaterialAlphaCutoff: (v: unknown, fb = null) => (typeof v === "number" ? v : fb),
    sceneSelenaIsMaterial: (m?: { shaderBackend?: string }) => Boolean(m && m.shaderBackend === "selena"),
    scenePostToneMapMode: () => 1,
    sceneDataTextureSampleWGSL: () => "",
    sceneSkyPhysicalSource: () => "fn gosxPhysicalSky(ray: vec3<f32>, a: vec4<f32>, b: vec4<f32>, c: vec4<f32>, d: f32, e: vec3<f32>) -> vec3<f32> { return max(ray * 0.1, vec3<f32>(0.0)); }",
    sceneMat4Identity: () => new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]),
    sceneMat4Multiply: () => new Float32Array(16),
    sceneMat4MultiplyInto: (o: Float32Array) => o,
    sceneMat4Inverse: () => new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]),
  };
  Object.assign(windowObj, {
    GPUBufferUsage: sandbox.GPUBufferUsage,
    GPUTextureUsage: sandbox.GPUTextureUsage,
    GPUShaderStage: sandbox.GPUShaderStage,
    GPUMapMode: sandbox.GPUMapMode,
    GPUColorWrite: sandbox.GPUColorWrite,
  });
  const ctx = vm.createContext(sandbox);
  return { ctx, sandbox, windowObj, device };
}

function collectStandaloneAndModuleShaders(collected: CollectedShader[]) {
  const bootstrapLibs = [
    "11-scene-math.ts",
    "13-scene-material.ts",
    "14-scene-lighting.ts",
    "15-scene-ir-schema.ts",
    "16c-scene-shared-pbr.ts",
    "16c2-scene-selena-lighting.ts",
    "16d-scene-atmosphere.ts",
  ].map((f) => {
    const p = path.join(bootstrapSrcDir, f);
    return fs.existsSync(p) ? transpileTS(fs.readFileSync(p, "utf8"), f) : "";
  }).join("\n");

  const governedSet = new Set(architecture.directRendererReferenceSources || []);
  const tsFiles = fs.readdirSync(scene3DDir)
    .filter((f) => f.endsWith(".ts") && !governedSet.has(f))
    .sort();

  const shaderFiles = [];
  for (const file of tsFiles) {
    const full = path.join(scene3DDir, file);
    let src = fs.readFileSync(full, "utf8");
    if (!/@(vertex|fragment|compute)\b/.test(src) && !src.includes("createShaderModule")) continue;
    shaderFiles.push(file);

    const { ctx, windowObj, device } = makeSandbox(collected, file);
    if (file === "motion-blur-wgpu.ts") {
      // Evaluate the private shader builders inside their closure without
      // exporting test hooks or shipping a second set of strings.
      windowObj.__gosx_scene3d_depthfx_api = { motionBlurPlan: true, webgpu: {} };
      src = src.replace("fx.webgpu.motionBlur = createWebGPUMotionBlur;", `
        fx.modules = { velocity: VELOCITY_WGSL, tile: tileWGSL(16),
          fragmentTile: tileFragmentWGSL(16), neighbor: NEIGHBOR_WGSL,
          gather: gatherWGSL(16, 12) };`);
    }
    try { vm.runInContext(bootstrapLibs, ctx); } catch (_) {}
    // Provide dependencies needed by multi-module files (e.g. ocean-fft + kernels, clustered-lights-kernel + elio, visbuffer + vsm).
    if (file === "ocean-fft.ts") {
      try { vm.runInContext(transpileTS(fs.readFileSync(path.join(scene3DDir, "ocean-fft-kernels.ts"), "utf8"), "ocean-fft-kernels.ts"), ctx); } catch (_) {}
    }
    if (file === "compute.ts") {
      vm.runInContext(transpileTS(fs.readFileSync(path.join(scene3DDir, "instanced-cull-kernel.ts"), "utf8"), "instanced-cull-kernel.ts"), ctx);
    }
    if (file === "clustered-lights-elio.ts") {
      try { vm.runInContext(transpileTS(fs.readFileSync(path.join(scene3DDir, "clustered-lights-kernel.ts"), "utf8"), "clustered-lights-kernel.ts"), ctx); } catch (_) {}
    }
    if (file === "visbuffer-wgpu.ts") {
      try { vm.runInContext(transpileTS(fs.readFileSync(path.join(scene3DDir, "vsm-wgpu.ts"), "utf8"), "vsm-wgpu.ts"), ctx); } catch (_) {}
    }
    if (file === "gi-wgpu.ts" || file === "pathtracer-wgpu.ts") {
      try { vm.runInContext(transpileTS(fs.readFileSync(path.join(scene3DDir, "gpu-bvh-wgpu.ts"), "utf8"), "gpu-bvh-wgpu.ts"), ctx); } catch (_) {}
    }

    try {
      vm.runInContext(transpileTS(src, file), ctx, { filename: file });
    } catch (_) {
      continue;
    }

    const pushCode = (label: string, code: unknown) => {
      if (
        typeof code === "string" &&
        /@(vertex|fragment|compute)\b/.test(code) &&
        !/\/\/GOSX_SKY_PHYSICAL|\bGD_DEPTH_READER\b/.test(code)
      ) {
        collected.push({ origin: file, label, code });
      }
    };

    // Standalone top-level WGSL constants
    for (const key of Object.keys(ctx)) {
      if (/^(WGSL_|SCENE_.*WGSL)/.test(key) && typeof ctx[key] === "string") {
        pushCode(key, ctx[key]);
      }
    }

    // Specific standalone builders that require a fullscreen vertex prefix or boolean variants
    const tryCall = (expr: string, label: string) => {
      try {
        const res = vm.runInContext(expr, ctx);
        pushCode(label, res);
      } catch (_) {}
    };

    if (file === "dof-wgpu.ts") {
      pushCode("WGSL_POST_DOF_VERTEX+FRAGMENT", [
        "struct PostVertexOut { @builtin(position) position: vec4<f32>, @location(0) uv: vec2<f32>, };",
        "@vertex fn vs_main(@location(0) pos: vec2<f32>, @location(1) uv: vec2<f32>) -> PostVertexOut {",
        "  var o: PostVertexOut; o.position = vec4<f32>(pos, 0.0, 1.0); o.uv = uv; return o;",
        "}",
        ctx.WGSL_POST_DOF_FRAGMENT || "",
      ].join("\n"));
    }
    if (file === "exposure-wgpu.ts") {
      tryCall("wgpuExposureApplyWGSL(false)", "exposure-apply-f32");
      tryCall("wgpuExposureApplyWGSL(true)", "exposure-apply-f16");
    }
    if (file === "taa-wgpu.ts") {
      for (const ms of [false, true]) {
        for (const up of [false, true]) {
          tryCall(`wgpuTAAResolveWGSL(${ms}, ${up})`, `taa-resolve-ms${ms}-up${up}`);
        }
      }
      tryCall("wgpuTAABlitWGSL()", "taa-blit");
      tryCall("wgpuTAARCASWGSL()", "taa-rcas");
    }
    if (file === "gtao-wgpu.ts") {
      for (const [stage, fragment] of Object.entries({
        trace: "WGSL_POST_GTAO_FRAGMENT", temporal: "WGSL_POST_GTAO_TEMPORAL_FRAGMENT",
        denoise: "WGSL_POST_GTAO_DENOISE_FRAGMENT",
      })) tryCall('WGSL_GTAO_FULLSCREEN_VERTEX + "\\n" + ' + fragment, "gtao-" + stage);
    }
    if (file === "motion-blur-wgpu.ts") {
      for (const [stage, code] of Object.entries((windowObj.__gosx_scene3d_depthfx_api as { modules: Record<string, string> }).modules))
        pushCode("motion-" + stage, code);
    }
    if (file === "smaa-wgpu.ts") {
      const { wgsl: shaders } = windowObj.__gosx_scene3d_smaa_api as { wgsl: Record<string, string> };
      for (const stage of ["edges", "weights", "blend"])
        pushCode("smaa-" + stage, shaders.vertex + "\n" + shaders[stage]);
    }
    if (file === "ssr-wgpu.ts") {
      if (ctx.WGSL_SSR_FULLSCREEN_VERTEX && ctx.WGSL_SSR_TRACE_FRAGMENT) {
        pushCode("ssr-trace", ctx.WGSL_SSR_FULLSCREEN_VERTEX + "\n" + ctx.WGSL_SSR_TRACE_FRAGMENT);
      }
      if (ctx.WGSL_SSR_FULLSCREEN_VERTEX && ctx.WGSL_SSR_RESOLVE_FRAGMENT) {
        pushCode("ssr-resolve", ctx.WGSL_SSR_FULLSCREEN_VERTEX + "\n" + ctx.WGSL_SSR_RESOLVE_FRAGMENT);
      }
    }
    if (file === "wboit-wgpu.ts") {
      if (ctx.WGSL_WBOIT_FULLSCREEN_VERTEX && ctx.WGSL_WBOIT_RESOLVE_FRAGMENT) {
        pushCode("wboit-resolve", ctx.WGSL_WBOIT_FULLSCREEN_VERTEX + "\n" + ctx.WGSL_WBOIT_RESOLVE_FRAGMENT);
      }
    }
    if (file === "ocean-fft-kernels.ts") {
      const kern = windowObj.__gosx_scene3d_elio_ocean?.kernels;
      if (kern && typeof kern === "object") {
        for (const k of Object.keys(kern)) {
          if (kern[k]?.wgsl) pushCode("ocean-fft-kernel:" + k, kern[k].wgsl);
        }
      }
    }
    if (file === "ocean-fft.ts") {
      const api = windowObj.__gosx_scene3d_elio_ocean;
      if (api && typeof api.probeWGSL === "function") {
        try { pushCode("ocean-fft-probe", api.probeWGSL()); } catch (_) {}
      }
    }
    if (file === "visbuffer-wgpu.ts") {
      tryCall("window.__gosx_scene3d_visbuffer_wgpu_api.wgpuVisBufferRasterWGSL(false)", "visbuffer-raster-no-pi");
      tryCall("window.__gosx_scene3d_visbuffer_wgpu_api.wgpuVisBufferRasterWGSL(true)", "visbuffer-raster-pi");
      tryCall("window.__gosx_scene3d_visbuffer_wgpu_api.wgpuVisBufferRasterWGSL(false, true)", "visbuffer-raster-indirect");
      tryCall("window.__gosx_scene3d_visbuffer_wgpu_api.wgpuVisBufferShadeCS()", "visbuffer-shade");
      tryCall("window.__gosx_scene3d_visbuffer_wgpu_api.wgpuVisBufferShadeCS({ samples: 4 })", "visbuffer-shade-4x");
    }
    if (file === "crowd-wgsl.ts") {
      const frame = "struct FrameUniforms { viewMatrix: mat4x4f, projMatrix: mat4x4f, cameraPos: vec3f, lightCount: u32, viewportWidth: f32, viewportHeight: f32, toneMap: u32, clusteredLighting: u32, };";
      const shade = "struct ShadeUniforms { base: vec4<f32>, };";
      tryCall(`sceneCrowdVertexWGSL(${JSON.stringify(frame)}, ${JSON.stringify(shade)})`, "crowd-vertex");
      tryCall(`sceneCrowdFragmentWGSL(${JSON.stringify(frame)}, ${JSON.stringify(shade)})`, "crowd-fragment");
    }
    if (file === "terrain-wgsl.ts") {
      const frame = "struct FrameUniforms { viewMatrix: mat4x4f, projMatrix: mat4x4f, cameraPos: vec3f, lightCount: u32, viewportWidth: f32, viewportHeight: f32, toneMap: u32, clusteredLighting: u32, };";
      tryCall(`sceneTerrainVertexWGSL(${JSON.stringify(frame)})`, "terrain-vertex");
      tryCall(`sceneTerrainFragmentWGSL(${JSON.stringify(frame)})`, "terrain-fragment");
    }

    // Drive window-published Lazy/feature controllers and exported WGSL strings with mock device
    for (const apiName of [
      "__gosx_scene3d_pathtracer_wgpu_api",
      "__gosx_scene3d_hair_sss_wgpu_api",
      "__gosx_scene3d_gi_wgpu_api",
      "__gosx_scene3d_gpu_scene_wgpu_api",
      "__gosx_scene3d_bvh_wgpu_api",
      "__gosx_scene3d_visbuffer_wgpu_api",
      "__gosx_scene3d_vsm_wgpu_api",
      "__gosx_scene3d_wboit_wgpu_api",
      "__gosx_scene3d_volumetrics_wgpu_api",
      "__gosx_scene3d_taau_wgpu_api",
      "__gosx_scene3d_elio_synth_api",
      "__gosx_scene3d_elio_vfx_api",
      "__gosx_scene3d_rendergraph_wgpu_api",
      "__gosx_scene3d_depthfx_api",
      "__gosx_scene3d_smaa_api",
    ]) {
      const api = windowObj[apiName];
      if (!api || typeof api !== "object") continue;
      for (const prop of Object.keys(api)) {
        if (typeof api[prop] === "string" && /@(vertex|fragment|compute)\b/.test(api[prop])) {
          pushCode(`${apiName}.${prop}`, api[prop]);
        }
      }
    }

    const invokeController = (name: string, runner: (api: ControllerAPI, device: ControllerDevice) => void) => {
      const api = windowObj[name] || ctx[name];
      if (!api) return;
      try { runner(api, device); } catch (_) {}
    };

    invokeController("__gosx_scene3d_pathtracer_wgpu_api", (api, dev) => {
      const pt = api.createController?.(dev, { width: 64, height: 64 });
      pt?.prepare?.();
      api.renderPathTracerFrame?.(pt, { device: dev, width: 64, height: 64, colorView: dev.createTexture().createView() });
      pt?.dispose?.();
    });
    invokeController("__gosx_scene3d_hair_sss_wgpu_api", (api, dev) => {
      const hs = api.createController?.(dev, { format: "rgba16float", width: 64, height: 64 });
      hs?.prepare?.();
      hs?.dispose?.();
    });
    invokeController("__gosx_scene3d_gi_wgpu_api", (api, dev) => {
      const gi = api.createController?.(dev, { width: 64, height: 64 });
      gi?.prepare?.();
      gi?.dispose?.();
    });
    invokeController("__gosx_scene3d_gpu_scene_wgpu_api", (api, dev) => {
      const gs = api.createController?.(dev);
      gs?.prepare?.();
      gs?.dispose?.();
    });
    invokeController("__gosx_scene3d_visbuffer_wgpu_api", (api, dev) => {
      const vb = api.getController?.(dev, "rgba16float");
      vb?.prepare?.();
      vb?.dispose?.();
      for (const [specular, samples] of [[false, 1], [true, 1], [false, 4]] as const) {
        api.seedForwardPass({ owner: {}, device: dev, pass: dev.createCommandEncoder().beginRenderPass({}),
          vis: {}, samples, specular, createPipeline: (device, _kind, desc) => device.createRenderPipeline(desc),
          requirePipeline: pipeline => pipeline });
      }
    });
    invokeController("__gosx_scene3d_vsm_wgpu_api", (api, dev) => {
      const vsm = api.createVSMController?.(dev);
      vsm?.prepare?.();
      vsm?.dispose?.();
    });
    invokeController("__gosx_scene3d_wboit_wgpu_api", (api, dev) => {
      const wb = api.createController?.(dev, "rgba16float");
      wb?.prepare?.();
      wb?.dispose?.();
    });
    invokeController("__gosx_scene3d_volumetrics_wgpu_api", (api, dev) => {
      const vol = api.createController?.(dev, "rgba16float");
      vol?.prepare?.();
      vol?.dispose?.();
    });
    invokeController("__gosx_scene3d_taau_wgpu_api", (api, dev) => {
      const t = api.createController?.(dev, "rgba16float");
      t?.prepare?.();
      t?.dispose?.();
    });
    invokeController("__gosx_scene3d_elio_synth_api", (api, dev) => {
      const es = api.createSynthesizer?.(dev);
      es?.compileRecipe?.({ id: "test-synth", recipe: "noise", size: 64 });
      es?.dispose?.();
    });
    invokeController("__gosx_scene3d_elio_vfx_api", (api, dev) => {
      const sys = api.createSystem?.(dev, { format: "rgba16float", count: 16 });
      sys?.stepAndRender?.(dev.createCommandEncoder(), { colorView: dev.createTexture().createView(), depthView: dev.createTexture().createView(), width: 64, height: 64, viewProj: new Float32Array(16) });
      sys?.dispose?.();
    });

    if (typeof ctx.createSceneElioClusterGrid === "function") {
      try { ctx.createSceneElioClusterGrid(device); } catch (_) {}
    }
    if (windowObj.__gosx_scene3d_api?.createSceneGPUDrivenHost) {
      try { windowObj.__gosx_scene3d_api.createSceneGPUDrivenHost(device, { maxInstances: 64, hiz: true }); } catch (_) {}
    }
  }
  return shaderFiles;
}

function collectGovernedWebGPUBackendShaders(collected: CollectedShader[]) {
  const { ctx, windowObj, device } = makeSandbox(collected, "webgpu-backend");
  const bootstrapLibs = [
    "10-runtime-primitives.ts",
    "10-runtime-scene-utils.ts",
    "11-scene-math.ts",
    "13-scene-material.ts",
    "14-scene-lighting.ts",
    "15-scene-ir-schema.ts",
    "15a-scene-postfx-shared.ts",
    "15a1-scene-texture-budget.ts",
    "16b-scene-hdr.ts",
    "16c-scene-shared-pbr.ts",
    "16c2-scene-selena-lighting.ts",
    "16c3-scene-data-texture-shims.ts",
    "16c1-scene-detail.ts",
    "16d-scene-atmosphere.ts",
  ].map((f) => {
    const p = path.join(bootstrapSrcDir, f);
    return fs.existsSync(p) ? transpileTS(fs.readFileSync(p, "utf8"), f) : "";
  }).join("\n");

  const fullSrc = readSceneRendererBackendSrc("webgpu");
  try {
    vm.runInContext(bootstrapLibs + "\n" + transpileTS(fullSrc, "webgpu-backend.ts"), ctx, { filename: "webgpu-backend.ts" });
  } catch (_) {}

  for (const key of Object.keys(ctx)) {
    if (/^(WGSL_|SCENE_.*WGSL)/.test(key) && typeof ctx[key] === "string" && /@(vertex|fragment|compute)\b/.test(ctx[key]) && key !== "WGSL_SCENE_SKY") {
      collected.push({ origin: "webgpu-backend", label: key, code: ctx[key] });
    }
  }
  // Invoke WebGPU fragment/vertex variants via exposed builders inside the governed backend
  for (const expr of [
    "sceneWebGPUPostfxRCASSource ? sceneWebGPUPostfxRCASSource() : null",
    "sceneWebGPUPostfxDOFSource ? sceneWebGPUPostfxDOFSource() : null",
  ]) {
    try {
      const code = vm.runInContext(expr, ctx);
      if (typeof code === "string" && /@(vertex|fragment|compute)\b/.test(code)) {
        collected.push({ origin: "webgpu-backend", label: expr.split(" ")[0], code });
      }
    } catch (_) {}
  }
  // Instantiate PBR / Post / Sky / Ocean / Crowd shader builders with mock device
  for (const expr of [
    `createSceneWebGPUOceanRenderer && createSceneWebGPUOceanRenderer(device, { ocean: {} })`,
    `createSceneSkyWebGPURenderer && createSceneSkyWebGPURenderer(device, "rgba16float")`,
    `createSceneReflectWebGPU && createSceneReflectWebGPU(device, "rgba16float")`,
    `createSceneWebGPUMipBloom && createSceneWebGPUMipBloom(device, "rgba16float")`,
  ]) {
    try {
      ctx.__mockDev = device;
      vm.runInContext(expr.replace(/\(device/g, "(__mockDev"), ctx);
    } catch (_) {}
  }
  return { ctx, windowObj, device };
}

function collectBatch1ShaderVariants(collected: CollectedShader[], backend: ReturnType<typeof collectGovernedWebGPUBackendShaders>) {
  const { ctx, windowObj, device } = backend;
  const load = (file: string) => vm.runInContext(transpileTS(fs.readFileSync(path.join(scene3DDir, file), "utf8"), file), ctx);
  for (const file of ["asset-ext.ts", "terrain-wgsl.ts", "gi-wgpu.ts", "temporal-camera.ts", "taau-wgpu.ts"]) load(file);

  const pbr = ctx.WGSL_PBR_FRAGMENT;
  assert.ok(pbr, "the full PBR source loaded");
  const lean = ctx.wgpuLeanPBRFragmentWGSL(pbr);
  const unshadowed = ctx.wgpuUnshadowedPBRFragment(pbr);
  assert.doesNotMatch(lean, /\btransmission(Scene|Sampler|Capture)\b/);
  assert.match(unshadowed, /let atlasAtten: f32 = 1.0;/);
  assert.doesNotMatch(unshadowed, /atlasAtten = gosxSampleShadowAtlas/);

  const uv1 = windowObj.__gosx_scene3d_asset_ext.uv1;
  const { WGSL_TAAU_ACCUMULATE_CS, WGSL_TAAU_REACTIVE_MASK_CS, WGSL_TAAU_DILATE_VELOCITY_CS, WGSL_TAAU_RCAS_CS } = windowObj.__gosx_scene3d_taau_wgpu_api;
  const gi = windowObj.__gosx_scene3d_gi_wgpu_api;
  const terrain = ctx.sceneTerrainFragmentWGSL(ctx.wgpuPBRWithoutScreenTransmission(pbr));
  assert.match(terrain, /terrainS = terrainSurfaceAt/);
  assert.match(terrain, /var envMapTex:/);
  assert.match(WGSL_TAAU_ACCUMULATE_CS, /outL: texture_storage_2d<rgba16float, write>/);
  const ddgiDistance = gi.buildDDGIUpdateDistanceWGSL();
  assert.match(ddgiDistance, /outDistAtlas: texture_storage_2d<rgba16float, write>/);
  const owner = {};
  const leanUV1 = uv1.gpuModules(device, ctx.WGSL_PBR_VERTEX, lean, "oe", owner);
  const fullUV1 = uv1.gpuModules(device, ctx.WGSL_PBR_VERTEX, pbr, "oe", owner);
  assert.notEqual(leanUV1.fragment, fullUV1.fragment, "changing layout must change the UV1 shader module");
  const uv1Modules = collected.filter(({ label }) => label.includes("uv1oe"));
  assert.equal(uv1Modules.length, 4);
  assert.ok(uv1Modules.every(({ code }) => code.includes("@location(6) uv1: vec2f")));
  // Vertex colors, alone and with the second UV set.
  for (const code of ["c", "oec"]) uv1.gpuModules(device, ctx.WGSL_PBR_VERTEX, pbr, code, owner);
  const colorModules = collected.filter(({ label }) => /color0|uv1oec/.test(label));
  assert.equal(colorModules.length, 4);
  for (const { label, code } of colorModules) {
    assert.match(code, /@location\(5\)\s*instanceColor: vec4f/, label + " blends the color between corners");
    if (/@vertex/.test(code)) assert.match(code, /@location\(10\) color0: vec4f,[\s\S]*out\.instanceColor = in\.color0;/, label);
  }

  for (const [label, code] of Object.entries({
    "lobe-bake": vm.runInContext("WGSL_PBR_LOBE_BAKE", ctx),
    "detail-pbr-16": ctx.sceneWebGPUDetailFragment(pbr, true, true),
    "detail-pbr": ctx.sceneWebGPUDetailFragment(pbr, true),
    "inspect-depth": ctx.wgpuInspectorShader("texture_depth_2d"),
    "inspect-msaa": ctx.wgpuInspectorShader("texture_depth_multisampled_2d"),
    "inspect-color": ctx.wgpuInspectorShader("texture_2d<f32>"),
    "inspect-ids": ctx.wgpuInspectorShader("texture_2d<u32>"),
    "lean-pbr": lean,
    "unshadowed-pbr": unshadowed,
    "lean-unshadowed-pbr": ctx.wgpuUnshadowedPBRFragment(lean),
    "terrain-vertex": ctx.sceneTerrainVertexWGSL(ctx.WGSL_FRAME_STRUCTS),
    "terrain-pbr": terrain,
    "taau-dilate": WGSL_TAAU_DILATE_VELOCITY_CS,
    "taau-reactive": WGSL_TAAU_REACTIVE_MASK_CS,
    "taau-accumulate": WGSL_TAAU_ACCUMULATE_CS,
    "taau-rcas": WGSL_TAAU_RCAS_CS,
    "ddgi-distance": ddgiDistance,
    "ddgi-irradiance": gi.buildDDGIUpdateIrradianceWGSL(),
    "ddgi-classify": gi.WGSL_DDGI_CLASSIFY,
  })) {
    assert.match(code, /@(vertex|fragment|compute)\b/, label);
    collected.push({ origin: "batch1", label, code });
  }
}

test("all Scene3D WGSL shaders validate cleanly with Naga", (t) => {
  const requireNaga = process.env.GOSX_REQUIRE_NAGA === "1";
  const nagaBin = findNagaBin();
  if (!nagaBin) {
    if (requireNaga) {
      assert.fail("GOSX_REQUIRE_NAGA=1 set but naga binary was not found");
    }
    t.skip("naga CLI not installed");
    return;
  }

  const collected: CollectedShader[] = [];
  const scannedFiles = collectStandaloneAndModuleShaders(collected);
  const backend = collectGovernedWebGPUBackendShaders(collected);
  collectBatch1ShaderVariants(collected, backend);
  // Validate every native artifact too, including kernels not collected by a
  // browser shader builder. These are the same bytes embedded by Go.
  const nativeDir = path.resolve(clientJSDir, "../../render/bundle");
  const nativeKernels = fs.readdirSync(nativeDir).filter(file => file.endsWith(".wgsl"));
  assert.ok(nativeKernels.includes("instanced-cull.wgsl"));
  assert.ok(nativeKernels.includes("cluster-grid.wgsl"));
  for (const file of nativeKernels) {
    collected.push({ origin: "render/bundle", label: file, code: fs.readFileSync(path.join(nativeDir, file), "utf8") });
  }

  for (const label of ["motion-tile", "motion-fragmentTile", "motion-gather", "smaa-edges",
    "smaa-weights", "smaa-blend", "gtao-temporal", "visbuffer-raster-indirect"])
    assert.ok(collected.some(shader => shader.label === label), "missing WGSL variant " + label);
  assert.ok(scannedFiles.length >= 15, `expected at least 15 WGSL source files, got ${scannedFiles.length}`);
  assert.ok(collected.length >= 30, `expected at least 30 WGSL shaders collected, got ${collected.length}`);

  const unique = new Map<string, CollectedShader>();
  for (const item of collected) {
    const code = item.code.trim() + "\n";
    if (!unique.has(code)) unique.set(code, item);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-all-wgsl-naga-"));
  const failures = [];
  try {
    let idx = 0;
    for (const [code, meta] of unique.entries()) {
      const safeName = `${String(idx++).padStart(3, "0")}-${meta.origin}-${meta.label}`.replace(/[^A-Za-z0-9_.-]+/g, "_");
      const wgslPath = path.join(tmpDir, safeName + ".wgsl");
      fs.writeFileSync(wgslPath, code, "utf8");
      try {
        execFileSync(nagaBin, [wgslPath], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
      } catch (err) {
        failures.push({
          origin: meta.origin,
          label: meta.label,
          stderr: String((err as ExecError).stderr || (err as ExecError).message || err).trim(),
        });
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    const summary = failures
      .slice(0, 10)
      .map((f) => `[${f.origin} :: ${f.label}]\n${f.stderr}`)
      .join("\n\n");
    assert.fail(`${failures.length} of ${unique.size} WGSL shaders failed Naga validation:\n\n${summary}`);
  }
});

interface BindGroupLayout { entries: GPUBindGroupLayoutEntry[] }
// A device that hands every descriptor back, so that the test can read it.
interface DescriptorDevice {
  createBindGroupLayout(desc: object): object;
  createPipelineLayout(desc: object): object;
  createBindGroup(desc: { entries: GPUBindGroupEntry[]; layout: BindGroupLayout }): object;
  createRenderPipelineAsync?: unknown;
  createRenderPipeline(desc: object): object;
}

test("Batch 1 WebGPU descriptors keep terrain within 16 textures and forward specialization values", () => {
  const { ctx, device }: { ctx: Context; device: DescriptorDevice } = collectGovernedWebGPUBackendShaders([]);
  for (const file of ["terrain.ts", "terrain-wgsl.ts"]) {
    vm.runInContext(transpileTS(fs.readFileSync(path.join(scene3DDir, file), "utf8"), file), ctx);
  }
  device.createBindGroupLayout = (desc) => desc;
  device.createPipelineLayout = (desc) => desc;
  device.createBindGroup = (desc) => {
    assert.deepEqual(Array.from(desc.entries, e => e.binding).sort((a, b) => a - b),
      Array.from(desc.layout.entries, e => e.binding).sort((a, b) => a - b));
    return desc;
  };
  device.createRenderPipelineAsync = undefined;
  device.createRenderPipeline = (desc) => desc;
  const frameBindGroupLayout = ctx.wgpuCreateFrameBindGroupLayout(device);
  const terrainFrameLayout: BindGroupLayout = ctx.wgpuCreateFrameBindGroupLayout(device, "gosx-frame-terrain");
  const materialBindGroupLayout = ctx.wgpuCreateMaterialBindGroupLayout(device, true);
  const inputs = { frameLayout: terrainFrameLayout, materialLayout: materialBindGroupLayout };
  const resources = {};
  ctx.sceneTerrainGPUStatic(resources, device);
  const terrain: { layout: { bindGroupLayouts: BindGroupLayout[] } } = ctx.sceneTerrainGPUPipeline(resources, {
    ...inputs, device, samples: 1, format: "rgba16float",
    frameStructs: ctx.WGSL_FRAME_STRUCTS, fragment: ctx.wgpuPBRWithoutScreenTransmission(ctx.WGSL_PBR_FRAGMENT),
  });
  const sampledTextures = terrain.layout.bindGroupLayouts.flatMap(layout => layout.entries)
    .filter(entry => entry.texture && (entry.visibility & ctx.GPUShaderStage.FRAGMENT));
  assert.equal(sampledTextures.length, 16);
  assert.ok(terrainFrameLayout.entries.some(e => e.binding === 13));
  assert.ok(!terrainFrameLayout.entries.some(e => e.binding === 15));
  const fullBG = {};
  const us = { _frameBindGroupCache: { bindGroup: fullBG, deps: Array(6).fill({}) }, transmissionResources: { uniform: {} } };
  const gpuRes = { frameBindGroupLayout, terrainFrameLayout };
  const terrainBG = ctx.wgpuReducedFrameGroup(us, gpuRes, device, terrainFrameLayout, "_tfc");
  assert.equal(terrainBG.layout, terrain.layout.bindGroupLayouts[0]);
  assert.equal(ctx.wgpuReducedFrameGroup(us, gpuRes, device, terrainFrameLayout, "_tfc"), terrainBG);

  const modules = { vertex: {}, fragment: {}, instancedVertex: {}, instancedCullVertex: {} };
  const variant = { ...modules, key: "authored", pipelineLayout: {}, constants: { vertex: { bend: 2 }, fragment: { tint: 3 } } };
  const state = { pipelineCache: {}, targetFormat: "rgba16float", activeSampleCount: 4 };
  const pipelines = [
    ctx.getPBRPipeline(state, device, "opaque", true, "ccw", variant),
    ctx.getPBRInstancedPipeline(state, device, "opaque", true, variant),
    ctx.getPBRInstancedCullPipeline(state, device, "opaque", true, variant),
  ];
  for (const [i, pipeline] of pipelines.entries()) {
    assert.equal(pipeline.vertex.module, Object.values(modules)[[0, 2, 3][i]]);
    assert.equal(pipeline.vertex.constants.bend, 2);
    assert.equal(pipeline.fragment.constants.tint, 3);
  }
  const materialFrame = { groups: [], signatures: ["material"], resources: new Map(), uniformState: { pbrExtra: {} } };
  ctx.wgpuPackPBRMaterialExtra = () => {};
  const leanGroup = {}, fullGroup = {};
  for (let frame = 0; frame < 2; frame++) {
    materialFrame.groups = [];
    assert.equal(ctx.webGPUFrameMaterialGroup(materialFrame, 0, {}, false, true, () => leanGroup), leanGroup);
    assert.equal(ctx.webGPUFrameMaterialGroup(materialFrame, 0, {}, false, false, () => fullGroup), fullGroup);
  }
  assert.equal(materialFrame.resources.size, 2);
});

test("Batch 1 WebGPU composes transparency at render size before TAAU and keeps MSAA depth for native history", () => {
  const { ctx, windowObj } = collectGovernedWebGPUBackendShaders([]);
  ctx.wgpuRenderNormalRoughnessPass = () => {};
  ctx.wgpuLazyPostFrame = () => null;
  ctx.wgpuDeferredCanvasView = () => ({});
  ctx.endGPUPassTimingFrame = () => {};
  const events: string[] = [];
  const rawDepth = {}, resolvedDepth = {}, opaque = {}, composite = {}, upscaled = {};
  const s = {
    postProcessor: {
      resolveSceneDepth(_encoder: unknown, source: unknown, _effects: unknown, samples: number, force: boolean) {
        assert.equal(source, rawDepth);
        assert.equal(samples, 4);
        assert.equal(force, true, "LTC forces a single-sample resolve");
        return resolvedDepth;
      },
      wboitPass: {
        ensureCompositeView(w: number, h: number) {
          assert.deepEqual([w, h], [320, 180]);
          return composite;
        },
        resolve(_encoder: unknown, source: unknown, output: unknown, _effect: unknown, w: number, h: number) {
          events.push("wboit");
          assert.equal(source, opaque);
          assert.equal(output, composite);
          assert.deepEqual([w, h], [320, 180]);
          return true;
        },
      },
      apply(_encoder: unknown, effects: { kind: string }[], _rw: number, _rh: number, _w: number, _h: number, _final: unknown, _camera: unknown, frame: Record<string, unknown>) {
        events.push("post");
        assert.deepEqual(Array.from(effects, e => e.kind), ["toneMapping"]);
        assert.equal(frame.reconstructedColor, upscaled);
        assert.equal(frame.depthView, resolvedDepth);
        return {};
      },
    },
    temporalAA: {
      resolve(_encoder: unknown, effects: { kind: string }[], frame: Record<string, unknown>) {
        events.push("temporal");
        assert.equal(frame.samples, 4);
        assert.equal(frame.depthView, rawDepth);
        assert.equal(frame.resolvedDepthView, resolvedDepth);
        assert.equal(frame.colorView, events.includes("wboit") ? composite : opaque);
        return effects;
      },
      reconstructedView: () => upscaled, velocityView: () => null, stats: () => ({}),
    },
    autoExposure: { apply: () => false, stats: () => ({}) },
    telemetryState: { frameStats: {} }, uniformState: {},
  };
  const environment = { areaLights: [{}], toneMapping: "reinhard", exposure: 1.5 };
  const effects = ctx.wgpuLazyOutputEffects([{ kind: "wboit" }], environment);
  assert.equal(effects[1].mode, "reinhard");
  assert.equal(effects[1].exposure, 1.5);
  assert.equal(ctx.wgpuLazyOutputEffects(effects, environment), effects);
  const frame = {
    bundle: { environment }, postEffects: effects, postTarget: { colorView: opaque },
    depthView: rawDepth, samples: 4, scaledW: 320, scaledH: 180, width: 640, height: 360,
  };
  ctx.encodeWebGPUPostAndFrameEnd(s, {}, true, { ...frame, wboitAccumulated: true });
  assert.deepEqual(events.splice(0), ["wboit", "temporal", "post"]);
  ctx.encodeWebGPUPostAndFrameEnd(s, {}, true, frame);
  assert.deepEqual(events, ["temporal", "post"], "empty alpha does not reuse the previous frame");

  const velocity = {};
  windowObj.__gosx_scene3d_postfx_webgpu_api = {
    temporalAA: () => ({
      beginFrame: () => true,
      velocityView: () => velocity,
      resolve(_encoder: unknown, chain: { kind: string }[], inputs: Record<string, unknown>) {
        assert.equal(chain[0].kind, "motionBlur");
        assert.equal(inputs.samples, 4, "the legacy particle mask uses multisampled depth");
        assert.equal(inputs.depthView, rawDepth);
      },
    }),
  };
  windowObj.__gosx_scene3d_taau_wgpu_api = {
    createTAAUController: () => ({
      beginFrame: () => ({ jitterPhases: 8 }),
      resolve(_encoder: unknown, inputs: Record<string, unknown>) {
        assert.equal(inputs.samples, 1);
        assert.equal(inputs.depthView, resolvedDepth);
        assert.equal(inputs.velocityView, velocity);
        return true;
      },
    }),
  };
  const taa = ctx.wgpuPostfxTemporalAA(() => ({}));
  const taauEffects = [{ kind: "taau", renderScale: 0.5 }];
  taa.beginFrame(taauEffects, { postProcessing: true, perspective: true, width: 640, height: 360 });
  assert.equal(taa.resolve({}, taauEffects, {
    samples: 4, depthView: rawDepth, resolvedDepthView: resolvedDepth, colorView: composite,
  }).length, 0);
});

test("wgpuInspectorShader parenthesizes multiplicative and bitwise-xor operands (WGSL §15.10)", () => {
  const ctx = vm.createContext({});
  const src = readSceneRendererBackendSrc("webgpu");
  const start = src.indexOf("function wgpuInspectorShader(");
  assert.ok(start >= 0, "wgpuInspectorShader missing from WebGPU backend source");
  const end = src.indexOf("\n}\n", start);
  assert.ok(end > start, "wgpuInspectorShader closing brace missing");
  vm.runInContext(transpileTS(src.slice(start, end + 2), "webgpu-backend.ts"), ctx, { filename: "webgpu-backend.ts" });
  const wgsl: string = ctx.wgpuInspectorShader("texture_2d<u32>");
  const stripParens = (line: string): string => {
    for (;;) {
      const next = line.replace(/\([^()]*\)/g, "");
      if (next === line) return line;
      line = next;
    }
  };
  const bad: string[] = [];
  for (const raw of wgsl.split("\n")) {
    const top = stripParens(raw.replace(/\/\/.*$/, ""));
    if (top.includes("*") && top.includes("^")) bad.push(raw.trim());
  }
  assert.deepEqual(bad, [], "WGSL forbids mixing '*' and '^' without parentheses (rejected by Tint/Dawn)");
  assert.match(wgsl, /\(\(cluster \+ 1u\) \* 2654435769u\) \^ select\(0u, v\.z \* 2246822519u, cfg\.z == 6\.0\)/);
});
