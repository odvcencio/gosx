import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const REPO = path.resolve(import.meta.dirname, "..", "..");
const localTS = path.join(REPO, "client/runtime/node_modules/typescript");
const ts = require(fs.existsSync(localTS) ? localTS : "typescript");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.js");

function transpileTS(relPath) {
  const src = fs.readFileSync(path.join(REPO, relPath), "utf8");
  const out = ts.transpileModule(src, {
    fileName: relPath,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.None,
      skipLibCheck: true,
    },
  });
  return out.outputText;
}

function loadDispatcherContext(globals = {}) {
  const win = Object.assign({}, globals);
  const ctx = {
    window: win,
    Array,
    Boolean,
    Promise,
    Object,
  };
  vm.createContext(ctx);
  vm.runInContext(transpileTS("client/runtime/scene3d/webgpu-moonshot-dispatch.ts"), ctx);
  return ctx;
}

test("default scenes fast-exit wgpuMoonshotPreFrame and wgpuMoonshotPostFrame with zero API reads", () => {
  const reads = [];
  const win = {};
  for (const key of [
    "__gosx_scene3d_visbuffer_wgpu_api",
    "__gosx_scene3d_vsm_wgpu_api",
    "__gosx_scene3d_wboit_wgpu_api",
    "__gosx_scene3d_gi_wgpu_api",
    "__gosx_scene3d_pathtracer_wgpu_api",
    "__gosx_scene3d_hair_sss_wgpu_api",
    "__gosx_scene3d_elio_vfx_api",
    "__gosx_scene3d_elio_synth_api",
    "__gosx_scene3d_floating_origin_api",
    "__gosx_scene3d_world_stream_api",
    "__gosx_scene3d_pipeline_idb_cache_api",
  ]) {
    Object.defineProperty(win, key, {
      enumerable: true,
      get() {
        reads.push(key);
        return undefined;
      },
    });
  }
  const ctx = { window: win, Array, Boolean, Promise, Object };
  vm.createContext(ctx);
  vm.runInContext(transpileTS("client/runtime/scene3d/webgpu-moonshot-dispatch.ts"), ctx);

  const state = { device: { id: "dev" } };
  const encoder = { id: "enc" };
  ctx.wgpuMoonshotPreFrame(state, encoder, { environment: {} }, { cam: {}, width: 640, height: 360 });
  ctx.wgpuMoonshotPostFrame(state, encoder, { bundle: { environment: {} }, scaledW: 640, scaledH: 360 });
  ctx.wgpuMoonshotPreFrame(state, encoder, null, {});
  assert.deepEqual(reads, []);
});

test("live opt-in moonshot scene dispatches all pre-frame, post-frame, and dispose passes in order", async () => {
  const calls = [];
  const fakeBindings = { vsmPageTableView: { id: "vsm-pt" } };
  const ctx = loadDispatcherContext({
    __gosx_scene3d_pipeline_idb_cache_api: {
      warmFromCache(device, key) {
        calls.push(["idb.warm", device.id, key]);
        return Promise.resolve({ hits: 1 });
      },
    },
    __gosx_scene3d_floating_origin_api: {
      rebaseFrame(arg) {
        calls.push([arg.dispose ? "fo.dispose" : "fo.rebase", Boolean(arg.owner)]);
      },
    },
    __gosx_scene3d_world_stream_api: {
      disposeOwner(owner) {
        calls.push(["ws.dispose", Boolean(owner)]);
      },
    },
    __gosx_scene3d_elio_synth_api: {
      ensureSynthesizedMaterials(arg) {
        calls.push(["synth", arg.device.id]);
      },
      disposeDevice(owner) {
        calls.push(["synth.dispose", owner && owner.id]);
      },
    },
    __gosx_scene3d_vsm_wgpu_api: {
      renderVSMFrame(arg) {
        calls.push(["vsm", arg.width, arg.height]);
      },
      getBindings() {
        return fakeBindings;
      },
      dispose(device) {
        calls.push(["vsm.dispose", device.id]);
      },
    },
    __gosx_scene3d_visbuffer_wgpu_api: {
      renderVisBufferFrame(arg) {
        calls.push(["visbuffer", arg.vsm === fakeBindings]);
      },
      dispose(device) {
        calls.push(["visbuffer.dispose", device.id]);
      },
    },
    __gosx_scene3d_elio_vfx_api: {
      stepAndRenderVFX(arg) {
        calls.push(["vfx", arg.time, arg.colorView && arg.colorView.id, arg.depthView && arg.depthView.id, arg.sampleCount]);
      },
      disposeDevice(owner) {
        calls.push(["vfx.dispose", owner && owner.id]);
      },
    },
    __gosx_scene3d_wboit_wgpu_api: {
      renderTransparentPass(arg) {
        calls.push(["wboit", arg.width, arg.height]);
      },
      dispose(device) {
        calls.push(["wboit.dispose", device.id]);
      },
    },
    __gosx_scene3d_hair_sss_wgpu_api: {
      renderHairSSSFrame(arg) {
        calls.push(["hair-sss", (arg.areaLights || []).length, arg.normalRoughnessView && arg.normalRoughnessView.id]);
      },
      disposeHairSSSResources(device) {
        calls.push(["hair-sss.dispose", device.id]);
      },
    },
    __gosx_scene3d_gi_wgpu_api: {
      renderGIFrame(arg) {
        calls.push(["gi", arg.device.id, arg.normalRoughnessView && arg.normalRoughnessView.id]);
      },
      disposeGIResources(device) {
        calls.push(["gi.dispose", device.id]);
      },
    },
    __gosx_scene3d_pathtracer_wgpu_api: {
      renderPathTracerFrame(arg) {
        calls.push(["pathtracer", arg.device.id]);
        return { rendered: true, outputView: { id: "pt-out" } };
      },
      disposePathTracerResources(device) {
        calls.push(["pathtracer.dispose", device.id]);
      },
    },
    __gosx_scene3d_taau_wgpu_api: {
      disposeTAAUResources(owner) {
        calls.push(["taau.dispose", owner.id]);
      },
    },
  });

  const state = { id: "owner0", device: { id: "gpu0" }, pipeState: { targetFormat: "rgba16float" }, postProcessor: {} };
  const encoder = { id: "enc0" };
  const bundle = {
    lights: [{ kind: "directional" }],
    environment: {
      pipelineIDBCache: { enabled: true, cacheKey: "demo-k" },
      floatingOrigin: { enabled: true },
      worldStream: { enabled: true },
      elioSynth: { enabled: true },
      vsm: { enabled: true },
      visBuffer: { enabled: true },
      elioVFX: { enabled: true },
      wboit: { enabled: true },
      hairSSS: { enabled: true },
      areaLights: [{ kind: "rect" }],
      gi: { enabled: true },
      pathTracer: { enabled: true },
    },
  };

  ctx.wgpuMoonshotPreFrame(state, encoder, bundle, { cam: {}, width: 1280, height: 720, time: 1.5, dt: 0.016 });
  ctx.wgpuMoonshotPreFrame(state, encoder, bundle, { cam: {}, width: 1280, height: 720, time: 1.516, dt: 0.016 });
  const overrideColor = ctx.wgpuMoonshotPostFrame(state, encoder, {
    bundle,
    cam: {},
    time: 1.516,
    scaledW: 960,
    scaledH: 540,
    depthView: { id: "msaa-depth" },
    resolvedDepthView: { id: "depth-1x" },
    normalRoughnessView: { id: "nr-1x" },
    postTarget: { colorView: { id: "hdr" } },
  });
  assert.equal(overrideColor && overrideColor.id, "pt-out");
  ctx.wgpuMoonshotDispose(state.device, state);
  await Promise.resolve();

  assert.deepEqual(calls, [
    ["idb.warm", "gpu0", "demo-k"],
    ["fo.rebase", true],
    ["synth", "gpu0"],
    ["vsm", 1280, 720],
    ["visbuffer", true],
    // Second frame does not re-warm IDB cache.
    ["fo.rebase", true],
    ["synth", "gpu0"],
    ["vsm", 1280, 720],
    ["visbuffer", true],
    // Post frame passes (including HDR ElioVFX composited over chained outputView).
    ["wboit", 960, 540],
    ["hair-sss", 1, "nr-1x"],
    ["gi", "gpu0", "nr-1x"],
    ["pathtracer", "gpu0"],
    ["vfx", 1.516, "pt-out", "depth-1x", 1],
    // Dispose teardown.
    ["visbuffer.dispose", "gpu0"],
    ["vsm.dispose", "gpu0"],
    ["wboit.dispose", "gpu0"],
    ["gi.dispose", "gpu0"],
    ["pathtracer.dispose", "gpu0"],
    ["taau.dispose", "owner0"],
    ["hair-sss.dispose", "gpu0"],
    ["vfx.dispose", "owner0"],
    ["synth.dispose", "owner0"],
    ["fo.dispose", true],
    ["ws.dispose", true],
  ]);
});

test("webgpu backend and mount.ts wire thin moonshot hooks cleanly", () => {
  const webgpuSrc = readSceneRendererBackendSrc("webgpu");
  const mountSrc = fs.readFileSync(path.join(REPO, "client/runtime/scene3d/mount.ts"), "utf8");
  assert.match(webgpuSrc, /wgpuMoonshotPreFrame\(/);
  assert.match(webgpuSrc, /wgpuMoonshotPostFrame\(/);
  assert.match(webgpuSrc, /wgpuMoonshotDispose\(/);
  assert.match(mountSrc, /sceneLoadMoonshotChunks\(/);
  // Verify lean PBR layout + MRT + Normal/Roughness anchors stay <= 12 sampled textures.
  const bglStart = webgpuSrc.indexOf("function wgpuCreateFrameBindGroupLayout");
  const bglEnd = webgpuSrc.indexOf("function wgpuCreatePointsBindGroupLayout");
  assert.ok(bglStart >= 0 && bglEnd > bglStart);
  const bglCtx = {
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
    SCENE_WEBGPU_CUTAWAY_SLOT_BYTES: 112,
  };
  vm.createContext(bglCtx);
  vm.runInContext(
    ts.transpileModule(webgpuSrc.slice(bglStart, bglEnd), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText,
    bglCtx,
  );
  const dev = { createBindGroupLayout(d) { return d; } };
  const frameLean = bglCtx.wgpuCreateFrameBindGroupLayout(dev, true);
  const matLean = bglCtx.wgpuCreateMaterialBindGroupLayout(dev, true, 6);
  const texCount = (bgl) => bgl.entries.filter((e) => e.texture).length;
  assert.equal(texCount(frameLean), 5);
  assert.equal(texCount(matLean), 6);
  assert.ok(texCount(frameLean) + texCount(matLean) <= 12, "lean PBR reclaims >=4 fragment texture slots");
});
