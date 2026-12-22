import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const require = createRequire(import.meta.url);
const ts: any = require("../runtime/node_modules/typescript");
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function readRepoFile(relativePath: string): string {
  return fs.readFileSync(path.join(repoRoot, relativePath), "utf8");
}

function transpile(source: string, fileName: string): string {
  return ts.transpileModule(source, {
    fileName,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, strict: true },
  }).outputText;
}

function executeBridge(relativePath: string, window: any, globals: Record<string, any>): any {
  const source = readRepoFile(relativePath);
  const context = vm.createContext({ window, ...globals });
  vm.runInContext(transpile(source, relativePath), context);
  return window;
}

function loadDispatch(window: any): any {
  const context = vm.createContext({ window, Array, Boolean, Object, Promise, Number, Math, Float32Array, Uint32Array, CustomEvent: class CustomEvent {} });
  vm.runInContext(transpile(readRepoFile("client/runtime/scene3d/webgpu-lazy-feature-dispatch.ts"), "webgpu-lazy-feature-dispatch.ts"), context);
  return context;
}

function loadLazyChunkDetector(): (bundle: any) => string[] {
  const context = vm.createContext({ window: {}, Array, Boolean, Object, Map, Promise, Number, Math, Set, applyScenePostUniformsCommand: () => {} });
  vm.runInContext(transpile(readRepoFile("client/runtime/generated/scene-chunks.ts"), "scene-chunks.ts"), context);
  vm.runInContext(transpile(readRepoFile("client/runtime/scene3d/optional-chunks.ts"), "optional-chunks.ts"), context);
  return (context as any).sceneDetectLazyChunks;
}

function makeDeclaredBindings(): Record<"swRaster" | "visBufferTile" | "radianceCascades" | "optics", Record<string, any>> {
  const swRaster = {
    generateSWRasterWGSL: () => "sw-raster-wgsl",
    WGSL_SW_RASTER_SCALAR: "scalar",
    WGSL_SW_RASTER_SUBGROUPS: "subgroups",
    WGSL_SW_RASTER_F16: "f16",
    WGSL_SW_RASTER_SUBGROUPS_F16: "subgroups-f16",
    createSWRasterWGPUController: () => ({ updateTriangleCount() {}, dispatch() {} }),
  };
  const visBufferTile = {
    VISBUFFER_TILE_SIZE: 8,
    VISBUFFER_TILE_PIXELS: 64,
    VISBUFFER_INDIRECT_DISPATCH_BYTES: 16,
    visBufferTileClassifyWGSL: () => "classify-wgsl",
    visBufferTileDispatchArgsWGSL: () => "dispatch-wgsl",
    SelenaVisBufferShaderRegistry: { kind: "registry" },
    releaseVisBufferTileBuffers: () => {},
    encodeVisBufferTileClassifiedPass: () => ({ classifiedTiles: 0, indirectMaterialPasses: 0 }),
  };
  const radianceCascades = {
    buildRadianceCascadesConfig: () => ({ cascadeCount: 2 }),
    buildRadianceCascadeIntervals: () => [],
    buildRadianceCascadeTraceWGSL: () => "trace-wgsl",
    buildRadianceCascadeMergeWGSL: () => "merge-wgsl",
    mergeRadianceCascade: () => null,
    createRadianceCascadesController: () => ({ resize() {}, render() { return true; }, outputView() { return null; } }),
    RADIANCE_CASCADES_WGSL: { trace: "trace", merge: "merge" },
  };
  const optics = {
    OPTICS_HDR_FORMAT: "rgba16float",
    OPTICS_DISPLAY_GAMUT: { srgb: "srgb", displayP3: "display-p3" },
    WGSL_AGX_TONEMAP: "agx",
    WGSL_PBR_NEUTRAL_TONEMAP: "pbr-neutral",
    WGSL_OPTICS_GLARE: "glare",
    createOpticsTonemapWGSL: () => "optics-wgsl",
    agxToneMap: () => [0, 0, 0],
    pbrNeutralToneMap: () => [0, 0, 0],
    toneMapOptics: () => [0, 0, 0],
    opticsTonemapParams: () => new Float32Array(8),
    OPTICS_TONEMAP_WGSL: "optics-tonemap",
    OPTICS_PBR_NEUTRAL_WGSL: "optics-pbr-neutral",
    OPTICS_TONEMAP_AGX_WGSL: "optics-tonemap-agx",
    OPTICS_TONEMAP_PBR_NEUTRAL_WGSL: "optics-tonemap-pbr-neutral",
    OPTICS_TONEMAP_GLARE_WGSL: "optics-tonemap-glare",
    OPTICS_TONEMAP_DEFAULTS: { mapper: "agx" },
    createOpticsTonemapShader: () => "optics-shader",
    opticsToneMap: () => [0, 0, 0],
    opticsToneMapAgx: () => [0, 0, 0],
    opticsToneMapPbrNeutral: () => [0, 0, 0],
    opticsToneMapParams: () => new Float32Array(8),
    OPTICS_OUTPUT: { srgb: "srgb" },
  };
  return { swRaster, visBufferTile, radianceCascades, optics };
}

test("classic frontier bridges publish declared bindings and stay inert when disabled", () => {
  const bindings = makeDeclaredBindings();
  const window: any = {};
  const bridgeSpecs = [
    ["client/runtime/scene3d/sw-raster-bridge.ts", "__gosx_scene3d_sw_raster_wgpu_api", bindings.swRaster],
    ["client/runtime/scene3d/visbuffer-tile-bridge.ts", "__gosx_scene3d_visbuffer_tile_api", bindings.visBufferTile],
    ["client/runtime/scene3d/radiance-cascades-bridge.ts", "__gosx_scene3d_radiance_cascades_api", bindings.radianceCascades],
    ["client/runtime/scene3d/optics-tonemap-bridge.ts", "__gosx_scene3d_optics_tonemap_api", bindings.optics],
  ] as const;

  for (const [file, key, globals] of bridgeSpecs) {
    executeBridge(file, window, globals);
    assert.ok(window[key], `${file} publishes ${key}`);
    for (const [name, value] of Object.entries(globals)) {
      assert.equal(window[key][name], value, `${file} exposes ${name}`);
    }
  }

  const calls: Record<string, any> = { bindGroups: [], uniformBuffers: [] };
  const fallbackWindow: any = {};
  const rcFallbackView = { id: "rc-fallback-view" };
  const opticsFallbackView = { id: "optics-fallback-view" };
  const fbBindings = makeDeclaredBindings();
  fbBindings.swRaster.createSWRasterWGPUController = (_device: any, opts: any) => {
    calls.swInit = opts;
    return {
      updateTriangleCount(count: number) { calls.swTriangleCount = count; },
      dispatch(pass: any, indirectArgs: any) { calls.swDispatch = { pass, indirectArgs }; },
    };
  };
  fbBindings.visBufferTile.encodeVisBufferTileClassifiedPass = (ctx: any) => {
    calls.tileEncode = ctx;
    return { classifiedTiles: 6, indirectMaterialPasses: 2 };
  };
  fbBindings.radianceCascades.createRadianceCascadesController = (_device: any, opts: any) => {
    calls.rcInit = opts;
    return {
      resize(w: number, h: number) { calls.rcResize = { w, h }; },
      render(encoder: any, input: any) { calls.rcRender = { encoder, input }; return true; },
      outputView() { return rcFallbackView; },
    };
  };
  fbBindings.optics.createOpticsTonemapWGSL = (opts: any) => {
    calls.opticsWGSL = opts;
    return "optics-wgsl";
  };
  fbBindings.optics.opticsTonemapParams = (cfg: any) => {
    calls.opticsParams = cfg;
    return new Float32Array(8);
  };

  executeBridge("client/runtime/scene3d/sw-raster-bridge.ts", fallbackWindow, fbBindings.swRaster);
  executeBridge("client/runtime/scene3d/visbuffer-tile-bridge.ts", fallbackWindow, fbBindings.visBufferTile);
  executeBridge("client/runtime/scene3d/radiance-cascades-bridge.ts", fallbackWindow, fbBindings.radianceCascades);
  executeBridge("client/runtime/scene3d/optics-tonemap-bridge.ts", fallbackWindow, fbBindings.optics);

  const visBuffer = { outputView: { id: "visbuffer-color" }, depthView: { id: "visbuffer-depth" }, visTexture: { id: "vis-tex" } };
  fallbackWindow.__gosx_scene3d_visbuffer_wgpu_api = {
    renderVisBufferFrame(context: any) { calls.visBuffer = context; return visBuffer; },
  };
  const computePass = { label: "", end() { calls.computeEnded = true; } };
  const renderPass = {
    setPipeline(p: any) { calls.renderPipeline = p; },
    setBindGroup(i: number, g: any) { calls.renderBindGroup = { i, g }; },
    draw(n: number) { calls.renderDraw = n; },
    end() { calls.renderEnded = true; },
  };
  const encoder = {
    beginComputePass(desc: any) { computePass.label = desc?.label; return computePass; },
    beginRenderPass(desc: any) { calls.renderPassDesc = desc; return renderPass; },
  };
  const pipeline = { getBindGroupLayout() { return { id: "bgl" }; } };
  const device = checkGPUBindings({
    createShaderModule() { return { id: "shader" }; },
    createRenderPipeline() { return pipeline; },
    createSampler() { return { id: "sampler" }; },
    createBuffer() {
      const buffer: any = { id: "uniforms-" + calls.uniformBuffers.length, destroy() { buffer.destroyed = true; }, destroyed: false };
      calls.uniformBuffers.push(buffer);
      return buffer;
    },
    createBindGroup(desc: any) { const group = { id: "bg", desc }; calls.bindGroups.push(group); return group; },
    queue: { writeBuffer(buf: any, offset: number, data: any) { calls.writeBuffer = { buf, offset, data }; } },
  });
  const fbDispatch = loadDispatch(fallbackWindow);
  const fbState = { device, postProcessor: {} };
  const swOptions = { triangleBuffer: { id: "tri" }, visBuffer: { id: "sw-vis" }, indirectArgsBuffer: { id: "ind" }, triangleCount: 12, width: 32, height: 24 };
  const preBundle = { environment: { swRaster: { enabled: true, ...swOptions }, visBuffer: { enabled: true, hybridSW: true, tileClassify: true } }, lights: [] };
  const preFrame = { bundle: preBundle, width: 32, height: 24, usePostProcessing: true };
  assert.equal(fbDispatch.wgpuLazyPreFrame(fbState, encoder, preBundle, preFrame), visBuffer);
  assert.equal(calls.swTriangleCount, 12);
  assert.equal(calls.swDispatch.indirectArgs, swOptions.indirectArgsBuffer);
  assert.equal(calls.computeEnded, true);
  assert.equal(calls.tileEncode.visTexture, visBuffer.visTexture);
  assert.equal((visBuffer as any).tileClassification.classifiedTiles, 6);

  const hdrView = { id: "hdr" };
  const postBundle = { environment: {
    radianceCascades: { enabled: true, cascadeCount: 2 },
    optics: { enabled: true, mapper: "agx", gamut: "display-p3", glare: true },
  }, lights: [] };
  const postFrame: any = { bundle: postBundle, postTarget: { colorView: hdrView }, width: 32, height: 24, targetFormat: "rgba16float", opticsOutputView: opticsFallbackView };
  assert.equal(fbDispatch.wgpuLazyPostFrame(fbState, encoder, postFrame), opticsFallbackView);
  assert.equal(calls.rcRender.input.sourceView, hdrView);
  assert.equal(postFrame.radianceCascadeView, rcFallbackView);
  assert.deepEqual({ ...calls.opticsWGSL }, { mapper: "agx", gamut: "display-p3", look: "default" });
  assert.equal(calls.renderDraw, 3);
  assert.equal(calls.renderEnded, true);
  assert.equal(calls.renderPassDesc.colorAttachments[0].view, opticsFallbackView);

  const cachedFrame = { ...postFrame, opticsTargetFormat: "rgba16float" };
  const cachedSourceView = { id: "cache-source" };
  const bindGroupCount = calls.bindGroups.length;
  fbDispatch.wgpuLazyOpticsTonemap(fbState, encoder, cachedFrame, cachedSourceView, opticsFallbackView);
  const cachedGroup = calls.bindGroups[calls.bindGroups.length - 1];
  fbDispatch.wgpuLazyOpticsTonemap(fbState, encoder, cachedFrame, cachedSourceView, opticsFallbackView);
  assert.equal(calls.bindGroups.length, bindGroupCount + 1, "optics reuses the bind group for a stable source view");
  assert.equal(calls.renderBindGroup.g, cachedGroup, "cached bind group is rebound on the next frame");
  const firstUniformBuffer = (fbState as any)._gosxOpticsBridgeState.uniformBuffer;
  fbDispatch.wgpuLazyOpticsTonemap(fbState, encoder, { ...cachedFrame, bundle: { environment: { toneMapping: "pbr-neutral" } } }, cachedSourceView, opticsFallbackView);
  assert.equal(firstUniformBuffer.destroyed, true, "pipeline changes release the previous uniforms buffer");

  const swDispose: string[] = [];
  const radianceDispose: string[] = [];
  const opticsDispose: string[] = [];
  const owner: any = {
    _gosxSWRasterController: { controller: { destroy() { swDispose.push("destroy"); } } },
    _gosxRadianceCascadesController: { controller: { dispose() { radianceDispose.push("dispose"); } } },
    _gosxOpticsTonemapPipeline: { uniforms: { destroy() { opticsDispose.push("destroy"); } } },
  };
  fbDispatch.wgpuLazyDispose(owner);
  assert.deepEqual(swDispose, ["destroy"]);
  assert.deepEqual(radianceDispose, ["dispose"]);
  assert.deepEqual(opticsDispose, ["destroy"]);
  assert.equal(owner._gosxSWRasterController, null);
  assert.equal(owner._gosxRadianceCascadesController, null);
  assert.equal(owner._gosxOpticsTonemapPipeline, null);

  // Disabled switches must never invoke any bridge.
  const inertCalls: string[] = [];
  const inertWindow: any = {};
  const inertBindings = makeDeclaredBindings();
  inertBindings.swRaster.createSWRasterWGPUController = () => { inertCalls.push("sw"); return { updateTriangleCount() {}, dispatch() {} }; };
  inertBindings.visBufferTile.encodeVisBufferTileClassifiedPass = () => { inertCalls.push("tile"); return {}; };
  inertBindings.radianceCascades.createRadianceCascadesController = () => { inertCalls.push("rc"); return { resize() {}, render() { return true; }, outputView() { return null; } }; };
  inertBindings.optics.createOpticsTonemapWGSL = () => { inertCalls.push("optics"); return ""; };
  executeBridge("client/runtime/scene3d/sw-raster-bridge.ts", inertWindow, inertBindings.swRaster);
  executeBridge("client/runtime/scene3d/visbuffer-tile-bridge.ts", inertWindow, inertBindings.visBufferTile);
  executeBridge("client/runtime/scene3d/radiance-cascades-bridge.ts", inertWindow, inertBindings.radianceCascades);
  executeBridge("client/runtime/scene3d/optics-tonemap-bridge.ts", inertWindow, inertBindings.optics);
  const inertDispatch = loadDispatch(inertWindow);
  const inertBundle = { environment: {}, lights: [] };
  const inertHdr = { id: "inert-hdr" };
  assert.equal(inertDispatch.wgpuLazyPreFrame({ device, postProcessor: {} }, encoder, inertBundle, { bundle: inertBundle }), null);
  assert.equal(inertDispatch.wgpuLazyPostFrame({ device, postProcessor: {} }, encoder, { bundle: inertBundle, postTarget: { colorView: inertHdr } }), inertHdr);
  assert.equal(inertDispatch.wgpuLazyOpticsTonemap({ device, postProcessor: {} }, encoder, { bundle: inertBundle }, hdrView, opticsFallbackView), null);
  assert.deepEqual(inertCalls, [], "disabled feature switches do not invoke any bridge");
});

test("client lazy detection opts in to the four frontier chunks and remains inert by default", () => {
  const detect = loadLazyChunkDetector();
  assert.deepEqual(Array.from(detect({})), []);
  assert.deepEqual(Array.from(detect({
    swRaster: { enabled: false }, visBuffer: { hybridSW: { enabled: false }, tileClassify: false },
    radianceCascades: { enabled: false }, gi: { radianceCascades: { enabled: false } },
    optics: { enabled: false }, toneMapping: "none",
  })), []);
  const flags = detect({ swRaster: true, visBuffer: { hybridSW: true, tileClassify: true }, radianceCascades: true, optics: true });
  for (const key of ["sw-raster", "visbuffer-tile", "radiance-cascades", "optics"]) assert.ok(flags.includes(key), key);
  assert.ok(detect({ gi: { radianceCascades: true } }).includes("radiance-cascades"));
  assert.ok(detect({ toneMapping: "agx" }).includes("optics"));
  assert.ok(detect({ toneMapping: "pbr-neutral" }).includes("optics"));
});

test("high-level frontier frame hook overrides execute in order", () => {
  const calls: Record<string, any> = {};
  const cascadeView = { id: "radiance-cascades" };
  const opticsView = { id: "optics-output" };
  const visBuffer = { outputView: { id: "visbuffer-color" }, depthView: { id: "visbuffer-depth" } };
  const window: any = {
    __gosx_scene3d_sw_raster_wgpu_api: {
      renderSWRasterFrame(context: any) { calls.swRaster = context; return { rendered: true }; },
    },
    __gosx_scene3d_visbuffer_tile_api: {
      shadeVisBufferTiles(context: any) { calls.tiles = context; return { classifiedTiles: 4, indirectMaterialPasses: 2 }; },
    },
    __gosx_scene3d_radiance_cascades_api: {
      renderRadianceCascadesFrame(context: any) { calls.cascades = context; return { outputView: cascadeView }; },
    },
    __gosx_scene3d_optics_tonemap_api: {
      renderOpticsTonemapFrame(context: any) { calls.optics = context; return { outputView: opticsView }; },
    },
    __gosx_scene3d_visbuffer_wgpu_api: {
      renderVisBufferFrame(context: any) { calls.visBuffer = context; return visBuffer; },
    },
    __gosx_scene3d_gi_wgpu_api: {
      renderGIFrame(context: any) { calls.gi = context; return { outputView: { id: "gi-output" } }; },
    },
    __gosx_scene3d_pathtracer_wgpu_api: {
      renderPathTracerFrame(context: any) { calls.pathTracer = context; return { outputView: { id: "path-output" } }; },
    },
  };
  const dispatch = loadDispatch(window);
  const copies: unknown[][] = [];
  const state = { device: {}, postProcessor: { copySceneColor(_encoder: any, from: any, to: any) { copies.push([from.id, to]); } } };
  const encoder = {};
  const preBundle = { environment: { swRaster: { enabled: true }, visBuffer: { enabled: true, hybridSW: true, tileClassify: true } }, lights: [] };
  const preFrame = { bundle: preBundle, width: 32, height: 24, usePostProcessing: true };
  assert.equal(dispatch.wgpuLazyPreFrame(state, encoder, preBundle, preFrame), visBuffer);
  assert.ok(calls.swRaster, "software raster runs before hardware VisBuffer");
  assert.equal(calls.visBuffer.options.hybridSW, true);
  assert.equal(calls.tiles.visBuffer, visBuffer, "tile classify runs after VisBuffer raster");
  assert.equal((visBuffer as any).tileClassification.classifiedTiles, 4);

  const hdrView = { id: "hdr" };
  const postBundle = { environment: {
    radianceCascades: { enabled: true, cascadeCount: 2 }, gi: true, pathTracer: true,
    optics: { enabled: true, mapper: "agx", glare: true },
  }, lights: [] };
  const postFrame = { bundle: postBundle, postTarget: { colorView: hdrView }, width: 32, height: 24, targetFormat: "rgba16float", opticsOutputView: opticsView };
  assert.equal(dispatch.wgpuLazyPostFrame(state, encoder, postFrame), opticsView);
  assert.equal(calls.cascades.sourceView, hdrView);
  assert.equal(calls.gi.radianceCascadeView, cascadeView);
  assert.equal(calls.pathTracer.radianceCascadeView, cascadeView);
  assert.deepEqual(copies, [["path-output", hdrView]], "the last output goes back into the scene target");
  assert.equal(calls.optics.sourceView, hdrView);
  assert.equal(calls.optics.outputView, opticsView);

  const directOptics = dispatch.wgpuLazyOpticsTonemap(state, encoder, postFrame, hdrView, opticsView);
  assert.equal(directOptics, opticsView, "optics tone mapping has a live, callable frame hook");
});
