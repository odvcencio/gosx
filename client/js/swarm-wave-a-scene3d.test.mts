import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import os from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ts = require("../runtime/node_modules/typescript");
const { readBuilt } = require("./built-runtime.ts");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const {
  bootstrapRuntimeSource,
  createContext,
  createBoardWebGPUHarness,
  flushAsyncWork,
  freshFeatureBundleSource,
  makeFakeGPUDevice,
  runScript,
} = require("./runtime-test-harness.ts");

type NodePoseLookup = (id: string) => { x: number; z: number; heading: number; speed: number } | null;
interface GraphFrame { encoder: string; time: number; dt: number; cameraX: number; cameraY: number; cameraZ: number; nodePose: NodePoseLookup }
interface GraphSync { owner: object; graphs: object[]; backend: string; host: { nodePose: NodePoseLookup }; frame: GraphFrame; disposeOnly: boolean }
type CulledMesh = { id: string };

function transpileTS(source: string) {
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

function readSrc(rel: string) {
  return fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
}

function loadScenePlannerAPI() {
  const env = createContext({});
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(freshFeatureBundleSource("scene3d"), env.context, "bootstrap-feature-scene3d.js");
  return { env, api: env.context.__gosx_scene3d_api };
}

test("Task 1: WebGPU and WebGL syncSceneGraphs forward time, dt, cameraX/Y/Z, and nodePose", () => {
  const gpuCalls: GraphSync[] = [];
  const glCalls: GraphSync[] = [];
  const poses = { ship: { x: 12, z: -8, heading: 0.5, speed: 4 } };

  const gpuSrc = readSceneRendererBackendSrc("webgpu");
  const gpuFn = gpuSrc.slice(
    gpuSrc.indexOf("  function wgpuSyncElioSceneGraphs"),
    gpuSrc.indexOf("  function wgpuCloneRenderPassDescriptor"),
  );
  const gpuCtx = vm.createContext({
    window: {
      __gosx_scene3d_node_poses: poses,
      __gosx_elio_graph: {
        syncSceneGraphs(owner: object, graphs: object[], backend: string, host: GraphSync["host"], frame: GraphFrame, disposeOnly?: boolean) {
          gpuCalls.push({ owner, graphs, backend, host, frame, disposeOnly: Boolean(disposeOnly) });
          return { sim: { tex: "gpu-tex" } };
        },
      },
    },
    wgpuCreateValidatedPipeline: () => ({}),
    wgpuPipelineValidation: {},
  });
  vm.runInContext(transpileTS(gpuFn) + "\nglobalThis.sync = wgpuSyncElioSceneGraphs;", gpuCtx);

  const s = { device: { id: "dev" }, pipelineGuard: {}, oceanResources: {} };
  const selenaState = {};
  const bundle = { environment: {}, computeGraphs: [{ id: "sim", module: {} }] };
  gpuCtx.sync(s, "enc-1", bundle, { x: 1, y: 2, z: 3 }, 10.0, {}, selenaState, false);
  gpuCtx.sync(s, "enc-2", bundle, { x: 4, y: 5, z: 6 }, 10.125, {}, selenaState, false);
  gpuCtx.sync(s, null, null, null, 0, null, selenaState, true);
  gpuCtx.sync(s, "enc-3", bundle, { x: 7, y: 8, z: 9 }, 20.0, {}, selenaState, false);

  assert.equal(gpuCalls[0].frame.encoder, "enc-1");
  assert.equal(gpuCalls[0].frame.time, 10.0);
  assert.equal(gpuCalls[0].frame.dt, 0);
  assert.deepEqual(
    [gpuCalls[0].frame.cameraX, gpuCalls[0].frame.cameraY, gpuCalls[0].frame.cameraZ],
    [1, 2, 3],
  );
  assert.deepEqual(gpuCalls[0].frame.nodePose("ship"), poses.ship);
  assert.deepEqual(gpuCalls[0].host.nodePose("ship"), poses.ship);
  assert.equal(gpuCalls[0].frame.nodePose("missing"), null);
  assert.ok(Math.abs(gpuCalls[1].frame.dt - 0.125) < 1e-9);
  assert.deepEqual(
    [gpuCalls[1].frame.cameraX, gpuCalls[1].frame.cameraY, gpuCalls[1].frame.cameraZ],
    [4, 5, 6],
  );
  assert.equal(gpuCalls[2].disposeOnly, true);
  assert.equal(gpuCalls[3].frame.dt, 0, "dispose resets last timestamp");

  const glSrc = readSceneRendererBackendSrc("webgl");
  const glFn = glSrc.slice(
    glSrc.indexOf("  function sceneWebGLSyncElioGraphs"),
    glSrc.indexOf("  function sceneWebGLBindElioUrl"),
  );
  const glCtx = vm.createContext({
    window: {
      __gosx_scene3d_node_poses: poses,
      __gosx_elio_graph: {
        syncSceneGraphs(owner: object, graphs: object[], backend: string, host: GraphSync["host"], frame: GraphFrame, disposeOnly?: boolean) {
          glCalls.push({ owner, graphs, backend, host, frame, disposeOnly: Boolean(disposeOnly) });
          return { sim: { tex: "gl-tex" } };
        },
      },
    },
  });
  vm.runInContext(transpileTS(glFn) + "\nglobalThis.sync = sceneWebGLSyncElioGraphs;", glCtx);

  const owner = {};
  const tc = {};
  glCtx.sync({}, owner, bundle, { x: -2, y: 9, z: 11 }, tc, 5.0, false);
  glCtx.sync({}, owner, bundle, { x: -1, y: 10, z: 12 }, tc, 5.5, false);
  glCtx.sync({}, owner, null, null, tc, 0, true);

  assert.equal(glCalls[0].frame.time, 5.0);
  assert.equal(glCalls[0].frame.dt, 0);
  assert.deepEqual([glCalls[0].frame.cameraX, glCalls[0].frame.cameraY, glCalls[0].frame.cameraZ], [-2, 9, 11]);
  assert.deepEqual(glCalls[0].frame.nodePose("ship"), poses.ship);
  assert.equal(glCalls[1].frame.dt, 0.25, "dt clamps large frame gaps to 0.25s");
  assert.equal(glCalls[2].disposeOnly, true);
});

test("Task 2: camera-far culling sets viewCulled without setting shadowCulled, while explicit viewCulled sets both", () => {
  const { env, api } = loadScenePlannerAPI();
  const camera = { x: 0, y: 0, z: 6, fov: 72, near: 0.05, far: 128 };
  const state = api.createSceneState({
    scene: {
      materials: [{ id: "m", color: "#ffffff" }],
      objects: [
        { id: "far", kind: "box", width: 1, height: 1, depth: 1, z: -200, material: "m", wireframe: false, castShadow: true },
        { id: "hidden", kind: "box", width: 1, height: 1, depth: 1, z: 0, material: "m", wireframe: false, castShadow: true, viewCulled: true },
      ],
    },
  }, { tier: "full" });
  const bundle = api.createSceneRenderBundle(
    320, 180, "#000", camera, api.sceneStateObjectsWithMaterials(state),
    [], [], [], [], {}, 0, [], [], [], [], [], 0, false, { retainedGeometry: true },
  );
  const far = bundle.meshObjects.find((o: CulledMesh) => o.id === "far");
  const hidden = bundle.meshObjects.find((o: CulledMesh) => o.id === "hidden");
  assert.equal(far.viewCulled, true);
  assert.equal(far.shadowCulled, false);
  assert.equal(hidden.viewCulled, true);
  assert.equal(hidden.shadowCulled, true);
  env.context.__gosx_dispose_page?.();
});

test("Task 3: double-sided PBR normals flip on back faces and WebGPU single-sided opaque PBR uses cullMode: back", async () => {
  const glSrc = readSceneRendererBackendSrc("webgl");
  const gpuSrc = readSceneRendererBackendSrc("webgpu");
  assert.match(glSrc, /if\s*\(!gl_FrontFacing\)[\s\S]{0,40}N\s*=\s*-N;/);
  assert.match(gpuSrc, /if\s*\(!gosxFrontFacing\)[\s\S]{0,40}N\s*=\s*-N;/);
  assert.match(gpuSrc, /@builtin\(front_facing\)\s+frontFacing:\s*bool/);

  {
    const wgslCtx = vm.createContext({ window: {}, Float32Array });
    const wgslTail = gpuSrc.slice(gpuSrc.indexOf("const WGSL_RELIEF_INPUT ="), gpuSrc.indexOf("  function wgpuShadowSampleDepthWGSL"));
    vm.runInContext(transpileTS(wgslTail) + "\nglobalThis.frag = WGSL_PBR_FRAGMENT;", wgslCtx);
    assert.match(wgslCtx.frag, /if\s*\(!gosxFrontFacing\)\s*\{\s*N\s*=\s*-N;\s*\}/);
    assert.match(wgslCtx.frag, /@fragment\s+fn\s+fragmentMainDoubleSided\(in:\s*VertexOutput,\s*@builtin\(front_facing\)\s+frontFacing:\s*bool\)/);
    assert.match(wgslCtx.frag, /@fragment\s+fn\s+fragmentMainSpecularDoubleSided\(in:\s*VertexOutput,\s*@builtin\(front_facing\)\s+frontFacing:\s*bool\)/);
  }

  // Evaluate GLSL PBR fragment source and run glslangValidator if installed.
  {
    const ctx = vm.createContext({ window: {}, Float32Array });
    const utils = fs.readFileSync(path.join(__dirname, "bootstrap-src", "10-runtime-scene-utils.ts"), "utf8");
    vm.runInContext(transpileTS(utils + "\n" + glSrc) + "\nglobalThis.frag = scenePBRFragmentSourceForContext({ getParameter: () => 16, getExtension: () => ({}) }, SCENE_PBR_FRAGMENT_SOURCE);", ctx);
    assert.match(ctx.frag, /if\s*\(!gl_FrontFacing\)\s*\{\s*N\s*=\s*-N;\s*\}/);
    const hasGlslang = (() => {
      try { execFileSync("glslangValidator", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
    })();
    if (hasGlslang) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-ds-gl-"));
      try {
        const f = path.join(tmp, "pbr.frag");
        fs.writeFileSync(f, ctx.frag);
        execFileSync("glslangValidator", [f], { stdio: "pipe" });
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  }

  // Real WebGPU harness: verify single-sided opaque gets cullMode:"back" + fragmentMain,
  // doubleSided material gets cullMode:"none" + fragmentMainDoubleSided, and negative scale keeps frontFace:"cw".
  const h = await createBoardWebGPUHarness({ fresh: true, verboseTelemetry: false });
  try {
    const api = h.env.context.__gosx_scene3d_api;
    const tri = {
      positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
      normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
      uvs: [0, 0, 1, 0, 0, 1],
      tangents: [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1],
      indices: [0, 1, 2],
      count: 3,
      immutable: true,
      revision: 0,
    };
    const state = api.createSceneState({
      scene: {
        materials: [
          { id: "single", color: "#ffffff" },
          { id: "double", color: "#ff8844", doubleSided: true },
        ],
        objects: [
          { id: "s1", kind: "mesh", material: "single", vertices: tri, wireframe: false },
          { id: "s1-neg", kind: "mesh", material: "single", parentMatrix: [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], vertices: tri, wireframe: false },
          { id: "d1", kind: "mesh", material: "double", vertices: tri, wireframe: false },
        ],
      },
    }, { tier: "full" });
    const bundle = api.createSceneRenderBundle(
      640, 480, "#000", { x: 0, y: 0, z: 5, fov: 72, near: 0.05, far: 128 },
      api.sceneStateObjectsWithMaterials(state), [], [], [], [], {}, 0, [], [], [], [], [], 0, false,
      { retainedGeometry: true },
    );
    for (let i = 0; i < 4; i++) {
      h.renderer.render(bundle, { width: 640, height: 480 }, { nowMS: i * 16, active: true });
      await flushAsyncWork();
    }
    const pbrPipelines = h.fake.state.renderPipelines.filter((p): p is typeof p & { desc: { primitive: GPUPrimitiveState; fragment: { entryPoint?: string } } } => p.desc?.label === "gosx-pbr-opaque");
    assert.ok(pbrPipelines.some((p) => p.desc.primitive.cullMode === "back" && p.desc.primitive.frontFace === "ccw" && p.desc.fragment.entryPoint === "fragmentMain"));
    assert.ok(pbrPipelines.some((p) => p.desc.primitive.cullMode === "back" && p.desc.primitive.frontFace === "cw" && p.desc.fragment.entryPoint === "fragmentMain"));
    assert.ok(pbrPipelines.some((p) => p.desc.primitive.cullMode === "none" && p.desc.fragment.entryPoint === "fragmentMainDoubleSided"));
  } finally {
    h.renderer.dispose();
  }
});

test("Task 4: TerrainLayer.Normal binds, flags, and patches WGSL and GLSL terrain shaders", () => {
  const terrainSrc = readSrc("runtime/scene3d/terrain.ts");
  const wgslSrc = readSrc("runtime/scene3d/terrain-wgsl.ts");
  const glslSrc = readSrc("runtime/scene3d/terrain-glsl.ts");
  const ctx = vm.createContext({ window: {}, atob, Math, Float32Array, Float64Array, Uint8Array, Uint16Array, Number, Array, Object, String, JSON, Error, performance });
  vm.runInContext(
    transpileTS(terrainSrc + "\n" + wgslSrc + "\n" + glslSrc) +
      "\nglobalThis.t = { sceneTerrainBuild, sceneTerrainSamples, sceneTerrainUniforms, sceneTerrainFragmentWGSL, sceneTerrainFragmentGLSL, sceneTerrainGPULayers, sceneTerrainGLDraw, sceneTerrainGPUStatic, sceneTerrainGPUGroups };",
    ctx,
  );
  const t = ctx.t;
  const ir = {
    id: "t", columns: 3, rows: 3, minX: -4, minZ: -4, sizeX: 8, sizeZ: 8, baseY: 0, heightScale: 4,
    levels: 1, spacing: 0.25, pixelError: 1, triplanarSlope: 35,
    heights: Buffer.from(new Uint16Array(9).buffer).toString("base64"),
    layers: [
      { color: "#ffffff", albedo: "/a0.png", normal: "/n0.png" },
      { color: "#ffffff", normal: "/n1.png" },
      { color: "#ffffff", albedo: "/a2.png" },
      { color: "#ffffff", normal: "/n3.png" },
    ],
  };
  const model = t.sceneTerrainBuild(ir, new Uint16Array(9));
  const res = { whiteView: { id: "white" } };
  const loaded: [url: string, role: string, colorSpace: string][] = [];
  const flags = t.sceneTerrainGPULayers(res, {
    device: {},
    textureCache: {},
    load(_dev: object, url: string, _cache: object, _desc: object, role: string, cs: string) {
      loaded.push([url, role, cs]);
      return { loaded: true, failed: false, view: { id: url } };
    },
  }, model);
  assert.deepEqual(Array.from(flags), [3, 2, 1, 2]);
  assert.ok(loaded.some(([u, r, c]) => u === "/n0.png" && r === "normal" && c === "linear"));
  assert.ok(loaded.some(([u, r, c]) => u === "/n3.png" && r === "normal" && c === "linear"));
  const uniforms = t.sceneTerrainUniforms(model, new Float64Array(12), flags, false, new Float32Array(144));
  assert.equal(uniforms[64 + 6], 1, "layer 0 hasNormal flag");
  assert.equal(uniforms[64 + 16 + 5], 0, "layer 1 hasAlbedo=0");
  assert.equal(uniforms[64 + 16 + 6], 1, "layer 1 hasNormal=1");
  assert.equal(uniforms[64 + 48 + 6], 1, "layer 3 hasNormal=1");

  const gpuFrag = readSceneRendererBackendSrc("webgpu");
  const patchedWGSL = t.sceneTerrainFragmentWGSL(gpuFrag.slice(gpuFrag.indexOf("var WGSL_PBR_FRAGMENT")));
  assert.match(patchedWGSL, /fn terrainNormalTap\(/);
  assert.match(patchedWGSL, /@group\(2\) @binding\(2\) var terrainNormal3/);
  assert.match(patchedWGSL, /terrainLayerNormal\(/);

  // Verify GLSL terrain fragment with layer normals compiles under both GOSX_HDR_IBL 1 and 0.
  const hasGlslang = (() => {
    try { execFileSync("glslangValidator", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
  })();
  if (hasGlslang) {
    const glSrc = readSceneRendererBackendSrc("webgl");
    const utils = fs.readFileSync(path.join(__dirname, "bootstrap-src", "10-runtime-scene-utils.ts"), "utf8");
    const glCtx = vm.createContext({ window: {}, Float32Array });
    vm.runInContext(transpileTS(utils + "\n" + glSrc) + "\nglobalThis.src = SCENE_PBR_FRAGMENT_SOURCE;", glCtx);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-ter-gl-"));
    try {
      for (const ibl of ["0", "1"]) {
        const f = path.join(tmp, `terrain-${ibl}.frag`);
        const base = glCtx.src.replace("#define GOSX_HDR_IBL 1", "#define GOSX_HDR_IBL " + ibl);
        fs.writeFileSync(f, t.sceneTerrainFragmentGLSL(base));
        execFileSync("glslangValidator", [f], { stdio: "pipe" });
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
});

test("Task 5: WebGPU wgpuStartTextureLoad decodes Radiance .hdr RGBE into rgba16float with mips", async () => {
  // Build an uncompressed 2x2 Radiance HDR image:
  // RGBE (128, 128, 128, 130) => 128 * 2^(130 - 136) = 128 / 64 = 2.0
  // RGBE (128, 128, 128, 128) => 128 * 2^(128 - 136) = 128 / 256 = 0.5
  const header = Buffer.from("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 2\n", "ascii");
  const pixels = Buffer.from([
    128, 128, 128, 130, 128, 128, 128, 128,
    128, 128, 128, 130, 128, 128, 128, 128,
  ]);
  const hdrBytes = Buffer.concat([header, pixels]);

  const hdrChunkUrl = "/gosx/bootstrap-feature-scene3d-hdr.js";
  const h = await createBoardWebGPUHarness({
    fresh: true,
    verboseTelemetry: false,
    fetchRoutes: {
      // Real built chunk, served only through the harness dynamic script
      // loader when the WebGPU path lazily requests it (loadPresentation).
      [hdrChunkUrl]: { text: readBuilt("bootstrap-feature-scene3d-hdr.js") },
      "/env/studio.hdr": { ok: true, bytes: hdrBytes },
      "/env/bad.hdr": { ok: true, bytes: Buffer.from("not a radiance hdr", "ascii") },
    },
  });
  try {
    // True cold WebGPU-only path: no WebGL chunk, no raw decoder injection.
    assert.equal(h.env.context.__gosx_scene3d_hdr_api, undefined, "hdr api is absent before first use");
    assert.equal(typeof h.env.context.sceneParseRadianceHDR, "undefined", "no raw 16b decoder is preloaded");
    const fetchBefore = h.env.fetchCalls.length;
    const writesBefore = h.fake.state.writeTextureCalls.length;
    const texturesBefore = h.fake.state.textures.length;
    const rec = h.renderer.texturePreparation.load("/env/studio.hdr", null, "environment-radiance", "linear");
    await flushAsyncWork();
    await flushAsyncWork();
    await flushAsyncWork();

    const fetched = h.env.fetchCalls.slice(fetchBefore).map((c) => String(c.url));
    assert.deepEqual(fetched.filter((u) => u.includes("scene3d-hdr")), [hdrChunkUrl], "exactly one lazy hdr chunk request");
    assert.ok(!fetched.some((u) => u.includes("scene3d-webgl") || u.includes("16b-scene-hdr")), "no WebGL or raw decoder loads");
    const hdrApi = h.env.context.__gosx_scene3d_hdr_api;
    assert.ok(hdrApi && typeof hdrApi.parse === "function" && typeof hdrApi.linear === "function" && typeof hdrApi.half === "function", "built hdr chunk registers {parse,linear,half}");

    assert.equal(rec.loaded, true);
    assert.equal(rec.failed, false);
    assert.equal(rec.hdr, true);
    assert.equal(rec.colorSpace, "linear");
    assert.equal(rec.levels, 2);

    const created = h.fake.state.textures.slice(texturesBefore).find((t) => t.desc.format === "rgba16float" && t.desc.size?.[0] === 2);
    assert.ok(created, "creates an rgba16float texture for .hdr");
    assert.deepEqual(Array.from(created.desc.size), [2, 2, 1]);
    assert.equal(created.desc.mipLevelCount, 2);

    const hdrWrite = h.fake.state.writeTextureCalls.slice(writesBefore).find((w) => w.data && w.data.byteLength === 2 * 2 * 8);
    assert.ok(hdrWrite, "uploads 16-bit half-float RGBA pixels");
    const uploaded = new Uint16Array(hdrWrite.data.buffer, hdrWrite.data.byteOffset, 8);
    assert.deepEqual(Array.from(uploaded.slice(0, 4)), [0x4000, 0x4000, 0x4000, 0x3c00], "pixel 0 decodes 2.0");
    assert.deepEqual(Array.from(uploaded.slice(4, 8)), [0x3800, 0x3800, 0x3800, 0x3c00], "pixel 1 decodes 0.5");

    // Second load reuses the chunk (no repeat lazy request), and a malformed
    // .hdr now fails cleanly without creating an rgba16float texture.
    const rec2 = h.renderer.texturePreparation.load("/env/studio.hdr", null, "environment-radiance", "linear");
    await flushAsyncWork();
    assert.equal(rec2.loaded, true);
    assert.equal(h.env.fetchCalls.slice(fetchBefore).filter((c) => String(c.url) === hdrChunkUrl).length, 1, "hdr chunk requested only once");
    const badTexturesBefore = h.fake.state.textures.length;
    const bad = h.renderer.texturePreparation.load("/env/bad.hdr", null, "environment-radiance", "linear");
    await flushAsyncWork();
    await flushAsyncWork();
    assert.equal(bad.failed, true, "malformed hdr fails");
    assert.ok(!h.fake.state.textures.slice(badTexturesBefore).some((t) => t.desc.format === "rgba16float"), "malformed hdr creates no rgba16float texture");
  } finally {
    h.renderer.dispose();
  }

  // Missing chunk: cold WebGPU path with no hdr route fails without an
  // rgba16float upload and without pulling in WebGL.
  const missing = await createBoardWebGPUHarness({
    fresh: true,
    verboseTelemetry: false,
    fetchRoutes: {
      "/env/studio.hdr": { ok: true, bytes: hdrBytes },
    },
  });
  try {
    assert.equal(missing.env.context.__gosx_scene3d_hdr_api, undefined);
    const texBefore = missing.fake.state.textures.length;
    const rec = missing.renderer.texturePreparation.load("/env/studio.hdr", null, "environment-radiance", "linear");
    await flushAsyncWork();
    await flushAsyncWork();
    await flushAsyncWork();
    assert.equal(rec.failed, true, "missing hdr chunk fails the load");
    assert.ok(!missing.fake.state.textures.slice(texBefore).some((t) => t.desc.format === "rgba16float"));
    assert.ok(missing.env.fetchCalls.every((c) => !String(c.url).includes("scene3d-webgl")), "missing hdr does not load WebGL");
  } finally {
    missing.renderer.dispose();
  }
});

test("Task 6: hot-loop codecs hoist TextDecoder and command-runtime uses precomputed field tables", () => {
  let decoderConstructions = 0;
  class CountingTextDecoder {
    inner: TextDecoder;
    constructor(enc?: string, opts?: TextDecoderOptions) { decoderConstructions++; this.inner = new TextDecoder(enc, opts); }
    decode(v: Uint8Array) { return this.inner.decode(v); }
  }
  type Scene3dCommandBridge = {
    decodeMotionFrame: (data: ArrayBufferLike) => Array<{
      instances: Array<{ prevX: number; prevScaleZ: number; nextX: number; nextScaleZ: number; animation: string }>;
    }>;
  };
  const win = {
    __gosx: { engines: new Map() },
    addEventListener() {},
  };
  const ctx = vm.createContext({
    window: win,
    TextDecoder: CountingTextDecoder,
    Uint8Array, DataView, ArrayBuffer, Map, WeakMap, Set, Number, String, Error, TypeError, RangeError, Math, Object, Array,
  });
  vm.runInContext(transpileTS(readSrc("runtime/scene3d/command-runtime.ts")), ctx);
  const afterBoot = decoderConstructions;
  assert.equal(afterBoot, 0, "does not construct a decoder before the first stream frame");

  // Build a valid GSP3 motion frame with 1 clip ("run"), 1 batch ("b"), 1 instance ("i").
  const parts = [];
  const pushU16 = (v: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(v, 0); parts.push(b); };
  const pushF32 = (v: number) => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); parts.push(b); };
  const pushStr = (s: string) => { const buf = Buffer.from(s, "utf8"); pushU16(buf.length); parts.push(buf); };
  parts.push(Buffer.from([71, 83, 80, 51])); // GSP3
  pushU16(1); pushStr("run");
  pushU16(1); pushStr("b");
  pushU16(1); pushStr("i");
  for (let k = 0; k < 9; k++) pushF32(k + 1); // prev
  pushF32(1.0); // tPrev
  for (let k = 0; k < 9; k++) pushF32((k + 1) * 2); // next
  pushF32(2.0); // tNext
  pushU16(1); // clipIndex
  pushF32(0.25); // clipStartTime
  parts.push(Buffer.from([1])); // animationLoop
  pushF32(1.5); // playbackRate
  const buf = Buffer.concat(parts);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

  const bridge = (win as unknown as { __gosx_scene3d_command_bridge: Scene3dCommandBridge }).__gosx_scene3d_command_bridge;
  const batches = bridge.decodeMotionFrame(ab);
  assert.equal(decoderConstructions, 1, "the first frame constructs a single decoder");
  bridge.decodeMotionFrame(ab);
  assert.equal(decoderConstructions, 1, "decoded frames reuse the decoder");
  assert.equal(batches[0].instances[0].prevX, 1);
  assert.equal(batches[0].instances[0].prevScaleZ, 9);
  assert.equal(batches[0].instances[0].nextX, 2);
  assert.equal(batches[0].instances[0].nextScaleZ, 18);
  assert.equal(batches[0].instances[0].animation, "run");

  for (const [rel, fnName, endMark] of [
    ["runtime/scene3d/instance-stream.ts", "function decodeID(", "\n  }"],
    ["runtime/scene3d/instance-stream-bridge.ts", "function decodeBatchIDBytes(", "\n  }"],
    ["runtime/host/engine-worker.ts", "signals: function(", "\n      },"],
  ]) {
    const src = readSrc(rel);
    const start = src.indexOf(fnName);
    const end = src.indexOf(endMark, start);
    assert.ok(start >= 0 && end > start, `found ${fnName} in ${rel}`);
    const body = src.slice(start, end + endMark.length);
    assert.doesNotMatch(body, /new TextDecoder/, `${rel} does not allocate TextDecoder inside ${fnName}`);
  }
});

test("Task 7: planner sorts opaque front-to-back within buckets and short-circuits cache hits without rebuilding Maps", () => {
  const { env, api } = loadScenePlannerAPI();
  const obj = (id: string, materialIndex: number, depthCenter: number, extra: { depthWrite?: boolean } = {}) => ({
    id, kind: "box", materialIndex, vertexOffset: 0, vertexCount: 3,
    depthCenter, viewCulled: false, castShadow: false, receiveShadow: false, ...extra,
  });
  const materials = [{ shaderBackend: "pbr" }, { shaderBackend: "pbr" }];
  const makeBundle = (depths: number[]) => ({
    bundleVersion: 1,
    materials,
    meshObjects: [
      obj("far-0", 0, depths[0]),
      obj("near-0", 0, depths[1]),
      obj("mid-0", 0, depths[2]),
      obj("far-1", 1, depths[3]),
      obj("near-1", 1, depths[4]),
      obj("ovr-0", 0, 0.1, { depthWrite: false }),
      obj("ovr-1", 0, 50.0, { depthWrite: false }),
    ],
    objects: [], lights: [], points: [], instancedMeshes: [], computeParticles: [], waterSystems: [],
  });

  const p1 = api.prepareScene(makeBundle([30, 5, 15, 40, 2]), { x: 0, y: 0, z: 0 }, { cssWidth: 320, cssHeight: 180 }, null);
  assert.deepEqual(
    Array.from(p1.pbrPasses.opaque, (o: { id: string }) => o.id),
    ["near-0", "mid-0", "far-0", "near-1", "far-1", "ovr-0", "ovr-1"],
  );

  // Cache hit with fresh meshObjects and reversed depths: must hit cache, refresh object identities,
  // re-sort opaque front-to-back within each material bucket, and NOT call prepareScenePBRPasses.
  const origPrepare = env.context.prepareScenePBRPasses;
  let fullPassesCalls = 0;
  env.context.prepareScenePBRPasses = (...args: unknown[]) => { fullPassesCalls++; return origPrepare(...args); };
  const b2 = makeBundle([2, 50, 10, 1, 99]);
  const p2 = api.prepareScene(b2, { x: 0, y: 0, z: 10 }, { cssWidth: 320, cssHeight: 180 }, p1);
  assert.equal(fullPassesCalls, 0, "cache hit must short-circuit prepareScenePBRPasses");
  assert.equal(p2.rebuilds, 1);
  assert.deepEqual(
    Array.from(p2.pbrPasses.opaque, (o: { id: string }) => o.id),
    ["far-0", "mid-0", "near-0", "far-1", "near-1", "ovr-0", "ovr-1"],
  );
  assert.equal(p2.pbrPasses.opaque[0], b2.meshObjects[0], "refreshed bucket holds new object references");
  env.context.__gosx_dispose_page?.();
});
