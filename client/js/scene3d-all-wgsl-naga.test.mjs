import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const {
  architecture,
  readSceneRendererBackendSrc,
} = require("./scene3d-renderer-source-set.js");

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
      execFileSync(bin, ["--version"], { stdio: "pipe", encoding: "utf8" });
      return bin;
    } catch (_) {
      // keep searching
    }
  }
  return null;
}

function transpileTS(source, fileName) {
  return ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
      skipLibCheck: true,
    },
  }).outputText;
}

function makeMockWGPUDevice(collected, origin) {
  const noop = () => {};
  const fakeBuffer = (desc = {}) => ({
    size: desc.size || 256,
    usage: desc.usage || 0,
    destroy: noop,
    getMappedRange: () => new ArrayBuffer(desc.size || 256),
    unmap: noop,
    mapAsync: async () => {},
  });
  const fakeView = () => ({});
  const fakeTex = (desc = {}) => ({
    width: desc.size?.width || 64,
    height: desc.size?.height || 64,
    depthOrArrayLayers: desc.size?.depthOrArrayLayers || 1,
    createView: fakeView,
    destroy: noop,
  });
  const fakeBGL = { __bgl: true };
  const fakePipeline = { getBindGroupLayout: () => fakeBGL };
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
  return {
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
    createShaderModule(desc) {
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
    createBindGroupLayout: () => fakeBGL,
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createRenderPipeline: () => fakePipeline,
    createRenderPipelineAsync: async () => fakePipeline,
    createComputePipeline: () => fakePipeline,
    createComputePipelineAsync: async () => fakePipeline,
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
  };
}

function makeSandbox(collected, origin) {
  const device = makeMockWGPUDevice(collected, origin);
  const windowObj = {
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
    sceneNumber: (v, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d),
    sceneClamp: (v, lo, hi) => Math.max(lo, Math.min(hi, v)),
    sceneColorRGBA: (c, fb = [1, 1, 1, 1]) => Array.isArray(c) ? c : fb,
    sceneNormalizeMaterialAlphaCutoff: (v, fb = null) => (typeof v === "number" ? v : fb),
    sceneSelenaIsMaterial: (m) => Boolean(m && m.shaderBackend === "selena"),
    scenePostToneMapMode: () => 1,
    sceneDataTextureSampleWGSL: () => "",
    sceneSkyPhysicalSource: () => "fn gosxPhysicalSky(ray: vec3<f32>, a: vec4<f32>, b: vec4<f32>, c: vec4<f32>, d: f32) -> vec3<f32> { return max(ray * 0.1, vec3<f32>(0.0)); }",
    sceneMat4Identity: () => new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]),
    sceneMat4Multiply: () => new Float32Array(16),
    sceneMat4MultiplyInto: (o) => o,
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

function collectStandaloneAndModuleShaders(collected) {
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
    const src = fs.readFileSync(full, "utf8");
    if (!/@(vertex|fragment|compute)\b/.test(src) && !src.includes("createShaderModule")) continue;
    shaderFiles.push(file);

    const { ctx, windowObj, device } = makeSandbox(collected, file);
    try { vm.runInContext(bootstrapLibs, ctx); } catch (_) {}
    // Provide dependencies needed by multi-module files (e.g. ocean-fft + kernels, clustered-lights-kernel + elio, visbuffer + vsm).
    if (file === "ocean-fft.ts") {
      try { vm.runInContext(transpileTS(fs.readFileSync(path.join(scene3DDir, "ocean-fft-kernels.ts"), "utf8"), "ocean-fft-kernels.ts"), ctx); } catch (_) {}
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

    const pushCode = (label, code) => {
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
    const tryCall = (expr, label) => {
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
      if (ctx.WGSL_GTAO_FULLSCREEN_VERTEX && ctx.WGSL_POST_GTAO_FRAGMENT) {
        pushCode("gtao-trace", ctx.WGSL_GTAO_FULLSCREEN_VERTEX + "\n" + ctx.WGSL_POST_GTAO_FRAGMENT);
      }
      if (ctx.WGSL_GTAO_FULLSCREEN_VERTEX && ctx.WGSL_POST_GTAO_DENOISE_FRAGMENT) {
        pushCode("gtao-denoise", ctx.WGSL_GTAO_FULLSCREEN_VERTEX + "\n" + ctx.WGSL_POST_GTAO_DENOISE_FRAGMENT);
      }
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
      tryCall("wgpuVisBufferRasterWGSL(false)", "visbuffer-raster-no-pi");
      tryCall("wgpuVisBufferRasterWGSL(true)", "visbuffer-raster-pi");
      tryCall("wgpuVisBufferShadeCS()", "visbuffer-shade");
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

    // Drive window-published Moonshot/feature controllers and exported WGSL strings with mock device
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

    const invokeController = (name, runner) => {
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
    });
    invokeController("__gosx_scene3d_vsm_wgpu_api", (api, dev) => {
      const vsm = api.createController?.(dev);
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
    invokeController("__gosx_scene3d_smaa_api", (api, dev) => {
      const s = api.create?.(dev, "bgra8unorm");
      s?.prepare?.();
      s?.dispose?.();
    });
    invokeController("__gosx_scene3d_depthfx_api", (api, dev) => {
      api.createDecalPass?.(dev, "rgba16float");
      api.createMotionBlurPass?.(dev, "rgba16float");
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

function collectGovernedWebGPUBackendShaders(collected) {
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
  void windowObj;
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

  const collected = [];
  const scannedFiles = collectStandaloneAndModuleShaders(collected);
  collectGovernedWebGPUBackendShaders(collected);

  assert.ok(scannedFiles.length >= 15, `expected at least 15 WGSL source files, got ${scannedFiles.length}`);
  assert.ok(collected.length >= 30, `expected at least 30 WGSL shaders collected, got ${collected.length}`);

  const unique = new Map();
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
        execFileSync(nagaBin, [wgslPath], { stdio: "pipe", encoding: "utf8" });
      } catch (err) {
        failures.push({
          origin: meta.origin,
          label: meta.label,
          stderr: String(err.stderr || err.message || err).trim(),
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
