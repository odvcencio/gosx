import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import type { Context } from "node:vm";
import { checkGPUBindings } from "./webgpu-binding-check.mts";
import * as cascadesModule from "../runtime/scene3d/radiance-cascades-wgpu.mts";

const require = createRequire(import.meta.url);
const { readWebGPULazyDispatchSource } = require("./scene3d-lazy-dispatch-source.ts");
const REPO = path.resolve(import.meta.dirname, "..", "..");
const localTS = path.join(REPO, "client/runtime/node_modules/typescript");
const ts = require(fs.existsSync(localTS) ? localTS : "typescript");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

function transpileTS(relPath: string) {
  return transpileSource(fs.readFileSync(path.join(REPO, relPath), "utf8"), relPath);
}

function transpileSource(src: string, relPath: string) {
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

function loadDispatcherContext(globals: Context = {}) {
  const win = Object.assign({}, globals);
  const ctx: Context = {
    window: win,
    Array,
    Boolean,
    Promise,
    Object,
    CustomEvent,
    // The forward-drawing half of virtual shadow maps has its own module.
    wgpuShadowCasterStamp: () => "",
    WGPU_SURFACE_SLOTS: [], wgpuFillMaterialTextures() {},
    // No effect comes before TAA in these tests.
    wgpuPostBeforeTAA: (_state: object, _encoder: object, _effects: object[], picture: object) => picture,
  };
  vm.createContext(ctx);
  vm.runInContext(transpileSource(readWebGPULazyDispatchSource(), "lazy-dispatch.ts"), ctx);
  return ctx;
}

test("default scenes fast-exit wgpuLazyPreFrame and wgpuLazyPostFrame with zero API reads", () => {
  const reads: string[] = [];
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
  const ctx: Context = { window: win, Array, Boolean, Promise, Object };
  vm.createContext(ctx);
  vm.runInContext(transpileSource(readWebGPULazyDispatchSource(), "lazy-dispatch.ts"), ctx);

  const state = { device: { id: "dev" } };
  const encoder = { id: "enc" };
  ctx.wgpuLazyPreFrame(state, encoder, { environment: {} }, { cam: {}, width: 640, height: 360 });
  ctx.wgpuLazyPostFrame(state, encoder, { bundle: { environment: {} }, scaledW: 640, scaledH: 360 });
  ctx.wgpuLazyPreFrame(state, encoder, null, {});
  assert.deepEqual(reads, []);
});

interface Named { id: string }
// What the dispatcher hands to the passes. Each fake below names the part that its pass gets.
interface PassArgs {
  owner: object; device: Named; dispose?: boolean;
  viewProj: Float32Array; invViewProj: Float32Array; viewProjInv: Float32Array; cameraPos: number[];
  width: number; height: number; time: number; sampleCount: number;
  colorView: Named; depthView: Named; depthAttachmentView: Named; normalRoughnessView: Named; sssMaskView: object;
  areaLights?: object[]; vsm: object;
  drawTileCasters(): boolean; visiblePages(lights: object[], camera: object): object[];
}
type CameraArgs = Pick<PassArgs, "owner" | "viewProj" | "invViewProj" | "viewProjInv" | "cameraPos">;

test("live opt-in lazy scene dispatches all pre-frame, post-frame, and dispose passes in order", async () => {
  const calls: unknown[][] = [];
  const viewProj = new Float32Array([2, 0, 0, 0, 0, 4, 0, 0, 0, 0, 1, 0, -6, 4, -2, 1]);
  const invViewProj = new Float32Array([0.5, 0, 0, 0, 0, 0.25, 0, 0, 0, 0, 1, 0, 3, -1, 2, 1]);
  const cameraPos = [3, -1, 2];
  const checkCamera = (arg: CameraArgs) => {
    assert.equal(arg.owner, state);
    assert.equal(arg.viewProj, viewProj);
    assert.equal(arg.invViewProj, invViewProj);
    assert.equal(arg.viewProjInv, invViewProj);
    assert.equal(arg.cameraPos, cameraPos);
  };
  const fakeBindings = { vsmPageTableView: { id: "vsm-pt" } };
  const ctx = loadDispatcherContext({
    __gosx_scene3d_pipeline_idb_cache_api: {
      warmScene(owner: Named & { device: Named }, _device: object | undefined, setting: { cacheKey: string }) { calls.push(["idb.warm", owner.device.id, setting.cacheKey, owner.id]); },
      dispose(owner: Named) { calls.push(["idb.dispose", owner.id]); },
    },
    __gosx_scene3d_floating_origin_api: {
      rebaseFrame(arg: Pick<PassArgs, "owner" | "dispose">) {
        calls.push([arg.dispose ? "fo.dispose" : "fo.rebase", Boolean(arg.owner)]);
      },
    },
    __gosx_scene3d_world_stream_api: {
      disposeOwner(owner: object) {
        calls.push(["ws.dispose", Boolean(owner)]);
      },
    },
    __gosx_scene3d_elio_synth_api: {
      ensureSynthesizedMaterials(arg: Pick<PassArgs, "device">) {
        calls.push(["synth", arg.device.id]);
      },
      disposeDevice(owner: Named) {
        calls.push(["synth.dispose", owner && owner.id]);
      },
    },
    __gosx_scene3d_vsm_wgpu_api: {
      rendererFrameInputs(_frame: object, _buffers: object, host: { drawCasters: unknown }) {
        assert.equal(typeof host.drawCasters, "function");
        return { bounds: receiverBounds, drawTileCasters };
      },
      renderVSMFrame(arg: CameraArgs & Pick<PassArgs, "width" | "height" | "drawTileCasters" | "visiblePages">) {
        checkCamera(arg);
        assert.equal(arg.drawTileCasters, drawTileCasters);
        assert.equal(arg.visiblePages([], {}), requests);
        calls.push(["vsm", arg.width, arg.height]);
      },
      visiblePageRequests(inverse: Float32Array, bounds: object) {
        assert.equal(inverse, invViewProj);
        assert.equal(bounds, receiverBounds);
        return requests;
      },
      getBindings(owner: object) {
        assert.equal(owner, state);
        return fakeBindings;
      },
      dispose(device: Named) {
        calls.push(["vsm.dispose", device.id]);
      },
    },
    __gosx_scene3d_visbuffer_wgpu_api: {
      renderVisBufferFrame(arg: CameraArgs & Pick<PassArgs, "vsm">) {
        checkCamera(arg);
        calls.push(["visbuffer", arg.vsm === fakeBindings]);
        return vis;
      },
      dispose(device: Named) {
        calls.push(["visbuffer.dispose", device.id]);
      },
    },
    __gosx_scene3d_elio_vfx_api: {
      stepAndRenderVFX(arg: CameraArgs & Pick<PassArgs, "time" | "colorView" | "depthView" | "depthAttachmentView" | "sampleCount">) {
        checkCamera(arg);
        assert.equal(arg.depthAttachmentView, arg.depthView);
        calls.push(["vfx", arg.time, arg.colorView && arg.colorView.id, arg.depthView && arg.depthView.id, arg.sampleCount]);
      },
      disposeDevice(owner: Named) {
        calls.push(["vfx.dispose", owner && owner.id]);
      },
    },
    __gosx_scene3d_wboit_wgpu_api: {
      renderTransparentPass(arg: Pick<PassArgs, "width" | "height">) {
        calls.push(["wboit", arg.width, arg.height]);
      },
      dispose(device: Named) {
        calls.push(["wboit.dispose", device.id]);
      },
    },
    __gosx_scene3d_hair_sss_wgpu_api: {
      renderHairSSSFrame(arg: CameraArgs & Pick<PassArgs, "sssMaskView" | "areaLights" | "normalRoughnessView">) {
        checkCamera(arg);
        assert.equal(arg.sssMaskView, sssMaskView);
        calls.push(["hair-sss", (arg.areaLights || []).length, arg.normalRoughnessView && arg.normalRoughnessView.id]);
      },
      disposeHairSSSResources(device: Named) {
        calls.push(["hair-sss.dispose", device.id]);
      },
    },
    __gosx_scene3d_gi_wgpu_api: {
      renderGIFrame(arg: CameraArgs & Pick<PassArgs, "device" | "normalRoughnessView">) {
        checkCamera(arg);
        calls.push(["gi", arg.device.id, arg.normalRoughnessView && arg.normalRoughnessView.id]);
        return { outputView: { id: "gi-out" } };
      },
      disposeGIResources(device: Named) {
        calls.push(["gi.dispose", device.id]);
      },
    },
    __gosx_scene3d_pathtracer_wgpu_api: {
      renderPathTracerFrame(arg: CameraArgs & Pick<PassArgs, "device" | "colorView">) {
        checkCamera(arg);
        assert.equal(arg.colorView.id, "gi-out");
        calls.push(["pathtracer", arg.device.id]);
        return { rendered: true, outputView: { id: "pt-out" } };
      },
      disposePathTracerResources(device: Named) {
        calls.push(["pathtracer.dispose", device.id]);
      },
    },
    __gosx_scene3d_taau_wgpu_api: {
      disposeTAAUResources(owner: Named) {
        calls.push(["taau.dispose", owner.id]);
      },
    },
  });

  const state = { id: "owner0", device: { id: "gpu0" }, postProcessor: {
    copySceneColor(_encoder: object, input: Named, output: Named) { calls.push(["copy-hdr", input.id, output.id]); },
  } };
  const vis = { colorView: { id: "vis-color" }, depthView: { id: "vis-depth" } };
  const sssMaskView = {};
  const receiverBounds = { min: [-1, -1, -1], max: [1, 1, 1] };
  const requests = [{ lightId: 0, vx: 1, vy: 2 }];
  const drawTileCasters = () => true;
  const camera = { cam: {}, viewProj, invViewProj, cameraPos };
  const frame = { ...camera, width: 1280, height: 720, time: 1.5, dt: 0.016 };
  for (const method of ["webGPUShadowComputeBounds", "wgpuShadowCaster", "sceneShadowLightSpaceMatrix", "sceneWebGPUShadowDepthMatrix", "wgpuDrawShadowCasters"]) ctx[method] = () => {};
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

  assert.equal(ctx.wgpuLazyPreFrame(state, encoder, bundle, frame), vis);
  ctx.wgpuLazyPreFrame(state, encoder, bundle, { ...frame, time: 1.516 });
  const overrideColor = ctx.wgpuLazyPostFrame(state, encoder, {
    bundle,
    ...camera,
    time: 1.516,
    samples: 4, sssMaskView,
    scaledW: 960,
    scaledH: 540,
    depthView: { id: "msaa-depth" },
    resolvedDepthView: { id: "depth-1x" },
    normalRoughnessView: { id: "nr-1x" },
    postTarget: { colorView: { id: "hdr" } },
  });
  assert.equal(overrideColor?.id, "hdr");
  ctx.wgpuLazyDispose(state);
  await Promise.resolve();

  assert.deepEqual(calls, [
    ["idb.warm", "gpu0", "demo-k", "owner0"],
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
    ["copy-hdr", "pt-out", "hdr"],
    ["vfx", 1.516, "hdr", "depth-1x", 1],
    // Dispose teardown.
    ["visbuffer.dispose", "owner0"],
    ["vsm.dispose", "owner0"],
    ["wboit.dispose", "owner0"],
    ["gi.dispose", "owner0"],
    ["pathtracer.dispose", "owner0"],
    ["taau.dispose", "owner0"],
    ["hair-sss.dispose", "owner0"],
    ["idb.dispose", "owner0"],
    ["vfx.dispose", "owner0"],
    ["synth.dispose", "owner0"],
    ["fo.dispose", true],
    ["ws.dispose", true],
  ]);
});

test("webgpu backend and mount.ts wire thin lazy hooks cleanly", () => {
  const webgpuSrc = readSceneRendererBackendSrc("webgpu");
  const mountSrc = fs.readFileSync(path.join(REPO, "client/runtime/scene3d/mount.ts"), "utf8");
  assert.match(webgpuSrc, /wgpuLazyPreFrame\(/);
  assert.match(webgpuSrc, /wgpuLazyPostFrame\(/);
  assert.match(webgpuSrc, /wgpuLazyDispose\(/);
  assert.match(mountSrc, /sceneLoadLazyChunks\(/);
  // Verify lean PBR layout + MRT + Normal/Roughness anchors stay <= 12 sampled textures.
  const bglStart = webgpuSrc.indexOf("function wgpuCreateFrameBindGroupLayout");
  const bglEnd = webgpuSrc.indexOf("function wgpuCreatePointsBindGroupLayout");
  assert.ok(bglStart >= 0 && bglEnd > bglStart);
  const bglCtx: Context = {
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
  const dev = { createBindGroupLayout(d: GPUBindGroupLayoutDescriptor) { return d; } };
  const frameLean = bglCtx.wgpuCreateFrameBindGroupLayout(dev, "gosx-frame-lean");
  const matLean = bglCtx.wgpuCreateMaterialBindGroupLayout(dev, true, 6);
  const texCount = (bgl: { entries: GPUBindGroupLayoutEntry[] }) => bgl.entries.filter((e) => e.texture).length;
  assert.equal(texCount(frameLean), 5);
  assert.equal(texCount(matLean), 6);
  assert.ok(texCount(frameLean) + texCount(matLean) <= 12, "lean PBR reclaims >=4 fragment texture slots");
});

test("VisBuffer-only frames use HDR and seed color and depth before the forward fallback", () => {
  const ctx = loadDispatcherContext();
  const src = readSceneRendererBackendSrc("webgpu");
  const start = src.indexOf("function wgpuHasEnvAny");
  const end = src.indexOf("function wgpuSyncLeanFrameState", start);
  vm.runInContext(ts.transpileModule(src.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
  ctx.resolvePostFXFactor = () => 1;
  ctx.SCENE_POST_TONE_MAPPING = "toneMapping";
  ctx.sceneTransmissionEffects = () => [{ kind: "toneMapping" }];
  const environment = { visBuffer: { enabled: true } };
  const state: { pipelineGuard: object; pipeState: object; device?: object } = { pipelineGuard: { disabled: new Set() }, pipeState: {} };
  assert.equal(ctx.wgpuComputeFrameScaling(state, { environment }, [], 640, 360).usePostProcessing, true);
  assert.equal(ctx.wgpuLazyOutputEffects([], environment)[0].kind, "toneMapping");

  const visible = {}, nonIndexed = {}, selena = {}, otherForward = {};
  const colorView = {}, depthView = {};
  const vis = { colorView, sampleDepthView: depthView, fallbackDraws: {
    coveredDraws: [visible, selena], all: [nonIndexed, selena],
  } };
  interface SeedPipeline {
    multisample: GPUMultisampleState; depthStencil: GPUDepthStencilState;
    fragment: { module: GPUShaderModuleDescriptor; targets: GPUColorTargetState[] };
  }
  const inputs: object[] = [];
  vm.runInContext(transpileTS("client/runtime/scene3d/visbuffer-wgpu.ts"), ctx);
  const api = ctx.window.__gosx_scene3d_visbuffer_wgpu_api;
  ctx.GPUShaderStage = { FRAGMENT: 2 };
  state.device = checkGPUBindings({
    createBindGroupLayout: (descriptor: GPUBindGroupLayoutDescriptor) => descriptor,
    createPipelineLayout: (descriptor: GPUPipelineLayoutDescriptor) => descriptor,
    createShaderModule: (descriptor: GPUShaderModuleDescriptor) => descriptor,
    createBindGroup: (descriptor: GPUBindGroupDescriptor) => descriptor,
  });
  api.seedForwardPass({ owner: state, device: state.device, vis, samples: 4,
    createPipeline: (_device: object, _kind: string, descriptor: object) => descriptor, requirePipeline: (pipeline: object) => pipeline, pass: {
    setPipeline(pipe: SeedPipeline) {
      assert.equal(pipe.multisample.count, 4);
      assert.equal(pipe.fragment.targets[0].format, "rgba16float");
      assert.equal(pipe.depthStencil.depthWriteEnabled, true);
      // Each sample of the pass takes its own sample of the visibility targets.
      assert.match(pipe.fragment.module.code, /texture_depth_multisampled_2d/);
      assert.match(pipe.fragment.module.code, /textureLoad\(depth, px, s\)/);
    },
    setBindGroup(_index: number, group: { entries: { resource: object }[] }) { inputs.push(...group.entries.map(entry => entry.resource)); },
    draw(count: number) { assert.equal(count, 3); },
  } });
  assert.deepEqual(inputs, [colorView, depthView]);
  assert.deepEqual(api.forwardOpaque(vis, [visible, nonIndexed, selena, otherForward]), [nonIndexed, selena, otherForward]);
});

test("native TAA and upscaled TAA keep producer history read-only through exposure", () => {
  const src = readSceneRendererBackendSrc("webgpu");
  const start = src.indexOf("function encodeWebGPUPostAndFrameEnd");
  const end = src.indexOf("function wgpuRenderShadowAtlasTiles", start);
  for (const upscale of [false, true]) {
    const events: string[] = [];
    const history = {}, hdr = {}, upscaled = {}, exposed = {}, depth = {};
    const ctx = loadDispatcherContext({
      __gosx_scene3d_gi_wgpu_api: { renderGIFrame: () => ({ outputView: history }) },
      __gosx_scene3d_elio_vfx_api: { stepAndRenderVFX(frame: { colorView: object; depthAttachmentView: object }) {
        events.push("elio");
        assert.equal(frame.colorView, hdr);
        assert.equal(frame.depthAttachmentView, depth);
      } },
    });
    for (const name of ["wgpuRenderNormalRoughnessPass", "endGPUPassTimingFrame", "wgpuDeferredCanvasView", "wgpuRecordPass"]) ctx[name] = () => {};
    ctx.wgpuResolveFrameDepth = (_state: object, _encoder: object, frame: { resolvedDepthView: object }) => { frame.resolvedDepthView = depth; };
    ctx.wgpuCompositeFrameTransparency = (_post: object, _encoder: object, input: object) => input;
    vm.runInContext(ts.transpileModule(src.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ctx);
    const state = {
      device: {}, uniformState: {}, telemetryState: { frameStats: {} },
      postProcessor: {
        copySceneColor(_encoder: object, input: object, output: object) {
          events.push("copy");
          assert.equal(input, history);
          assert.equal(output, hdr);
        },
        nextColorTarget(input: object, w: number, h: number) {
          assert.equal(input, upscaled);
          assert.deepEqual([w, h], [1280, 720]);
          return exposed;
        },
        apply(_encoder: object, _chain: object, _sw: number, _sh: number, _w: number, _h: number, _view: object, _cam: object, frame: { sceneColorView: object; reconstructedColor: object | null }) {
          events.push("present");
          assert.equal(frame.sceneColorView, hdr);
          assert.equal(frame.reconstructedColor, upscale ? exposed : null);
        },
      },
      temporalAA: {
        resolve(_encoder: object, effects: object, frame: { colorView: object }) {
          events.push("taa");
          assert.equal(frame.colorView, hdr);
          return effects;
        },
        reconstructedView: () => upscale ? upscaled : null, velocityView() {}, stats() {},
      },
      autoExposure: {
        apply(_encoder: object, _env: object, target: { colorView: object; outputColorView: object | null }) {
          events.push("exposure");
          assert.equal(target.colorView, upscale ? upscaled : hdr);
          assert.equal(target.outputColorView, upscale ? exposed : null);
          return true;
        },
        stats() {},
      },
    };
    ctx.encodeWebGPUPostAndFrameEnd(state, {}, true, {
      bundle: { environment: { autoExposure: true, gi: true, elioVFX: true } },
      postEffects: [{ kind: "taa" }], postTarget: { colorView: hdr }, depthView: depth, samples: 1,
      scaledW: 640, scaledH: 360, width: 1280, height: 720,
    });
    assert.deepEqual(events, ["copy", "elio", "taa", "exposure", "present"]);
  }
});

test("radiance cascades take GI's cascade count, and an unfinished trace asks for the next frame", () => {
  let cascades: unknown = 0, asked = 0, converged = false;
  const ctx = loadDispatcherContext({
    __gosx_scene3d_pathtracer_wgpu_api: { renderPathTracerFrame: () => ({ rendered: true, converged }) },
  });
  Object.assign(ctx, cascadesModule, {
    createRadianceCascadesController: (_device: object, { config }: { config: { cascadeCount: number } }) => { cascades = config.cascadeCount; return { render: () => false }; },
  });
  vm.runInContext(transpileTS("client/runtime/scene3d/radiance-cascades-bridge.ts"), ctx);
  const state = { device: {}, canvas: { dispatchEvent(event: CustomEvent) { assert.equal(event.detail, "converging"); asked++; } } };
  const environment = { gi: { enabled: true, radianceCascades: true, cascadeCount: 6 }, pathTracer: { enabled: true } };
  const frame = () => ctx.wgpuLazyPostFrame(state, { beginComputePass() {} }, { bundle: { environment }, postTarget: { colorView: {} }, scaledW: 64, scaledH: 48 });
  frame();
  assert.equal(cascades, 6);
  assert.equal(asked, 1);
  converged = true;
  frame();
  assert.equal(asked, 1);
});
