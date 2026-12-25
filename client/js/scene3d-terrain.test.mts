// Environment.Terrain runtime: decoding, Go height parity, CDLOD selection
// coverage and crack-freedom, uniform packing, and the PBR fragment patches.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");
const { readSceneRendererBackendSrc } = createRequire(import.meta.url)("./scene3d-renderer-source-set.ts");
const { rendererConstants } = createRequire(import.meta.url)("./scene3d-shader-constants.ts");
const read = (name: string) => fs.readFileSync(new URL("../runtime/scene3d/" + name, import.meta.url), "utf8");
const transpile = (source: string) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const code = ["terrain.ts", "terrain-wgsl.ts", "terrain-glsl.ts", "terrain-shadow.ts", "terrain-tiles.ts"].map((name) => transpile(read(name))).join("\n");
const baseCode = ["terrain.ts", "terrain-wgsl.ts", "terrain-glsl.ts", "terrain-shadow.ts"].map((name) => transpile(read(name))).join("\n");
const fixture = JSON.parse(fs.readFileSync(new URL("./testdata/scene3d-terrain-fixture.json", import.meta.url), "utf8"));

type VMContext = import("node:vm").Context;
interface Eye { x: number; y: number; z: number }
interface TerrainModel {
  ir: { lodErrors: number[] }; columns: number; levels: number; spacing: number; minX: number; minZ: number;
  heights: Float32Array; nodeMin: Float32Array[]; nodeMax: Float32Array[]; normals: { width: number }[];
  // The number that the shadow pass gives a model, or 0 when it must give a new one.
  shadowID?: number;
}
// What runtime() takes from the terrain sources.
interface TerrainRuntime {
  sceneTerrainBytes(text: string): Uint8Array;
  sceneTerrainSamples(bytes: Uint8Array, count: number): Uint16Array | null;
  sceneTerrainBuild(ir: object, samples: Uint16Array): TerrainModel;
  sceneTerrainHeight(model: TerrainModel, x: number, z: number): number;
  sceneTerrainRanges(model: TerrainModel, viewportHeight: number, fovDegrees: number, pixelError: number, out: Float64Array): Float64Array;
  sceneTerrainSelect(model: TerrainModel, eye: Eye, planes: Float64Array | null, ranges: Float64Array, out: Float32Array): number;
  sceneTerrainUniforms(model: TerrainModel, ranges: Float64Array, layerFlags: number[], tint: boolean, out: Float32Array): Float32Array;
  sceneTerrainIndices(): Uint16Array;
  sceneTerrainPlanes(m: ArrayLike<number>, out: Float64Array): Float64Array;
  sceneTerrainFragmentWGSL(pbr: string): string;
  sceneTerrainFragmentGLSL(pbr: string): string;
  sceneTerrainVertexWGSL(frameStructs: string): string;
  SCENE_TERRAIN_VERTEX_GLSL: string;
  // Null until the samples of a terrain with a src have arrived, and for heights that do not decode.
  sceneTerrainModelFor(resources: object, ir: object): TerrainModel | null;
  sceneTerrainTileDistance: any;
  sceneTerrainTileModelFor: any;
  sceneTerrainTileBlendSeam: any;
  sceneTerrainActiveTiles: any;
  sceneTerrainGPUDraw: any;
  sceneTerrainGLDraw: any;
  sceneTerrainGPUDispose: any;
  sceneTerrainGLDispose: any;
  sceneTerrainGPUModel: any;
  sceneTerrainGLModel: any;
  sceneTerrainGPUDisposeTile: any;
  sceneTerrainGLDisposeTile: any;
  sceneTerrainFrame: any;
  sceneTerrainShadows: any;
  sceneWindUpdate(environment: object, time: number): Float32Array;
  sceneWindFor(batch?: object): Float32Array;
  sceneWindGust(state: ArrayLike<number>, x: number, z: number, t: number): number;
}

function runtime(extra: Record<string, any> = {}, includeTiles = true): VMContext & { t: TerrainRuntime } {
  const context: VMContext = vm.createContext({ window: { __gosx_scene3d_shadows_api: {} }, atob, Math, Float32Array, Float64Array, Uint8Array, Uint16Array, Number, Array, Object, String, JSON, Error, Map, Set, WeakSet, performance, ...extra });
  vm.runInContext((includeTiles ? code : baseCode) + `
    const _tt = window.__gosx_scene3d_terrain_tiles_api || {};
    globalThis.t = { sceneTerrainBuild, sceneTerrainSamples, sceneTerrainBytes, sceneTerrainHeight, sceneTerrainSelect,
      sceneTerrainRanges, sceneTerrainUniforms, sceneTerrainIndices, sceneTerrainPlanes, sceneTerrainFragmentWGSL,
      sceneTerrainFragmentGLSL, sceneTerrainVertexWGSL, SCENE_TERRAIN_VERTEX_GLSL, sceneTerrainModelFor,
      sceneTerrainTileDistance: _tt.tileDistance, sceneTerrainTileModelFor: _tt.tileModelFor,
      sceneTerrainTileBlendSeam: _tt.blendSeam, sceneTerrainActiveTiles: _tt.active,
      sceneTerrainGPUDraw, sceneTerrainGLDraw, sceneTerrainGPUDispose, sceneTerrainGLDispose,
      sceneTerrainGPUModel, sceneTerrainGLModel, sceneTerrainGPUDisposeTile: _tt.disposeGPUTile, sceneTerrainGLDisposeTile: _tt.disposeGLTile,
      sceneTerrainFrame, sceneTerrainShadows,
      sceneWindUpdate, sceneWindFor, sceneWindGust };`, context);
  return context as VMContext & { t: TerrainRuntime };
}

function fixtureModel(t: TerrainRuntime) {
  const ir = fixture.terrain;
  const samples = t.sceneTerrainSamples(t.sceneTerrainBytes(ir.heights), ir.columns * ir.rows)!;
  return t.sceneTerrainBuild(ir, samples);
}

// A square terrain built in the test: heights from a smooth function, the IR
// fields the Go lowering would produce for a 256 m, 257-sample map.
function squareModel(t: TerrainRuntime, levels = 4) {
  const columns = 257, rows = 257, samples = new Uint16Array(columns * rows);
  for (let r = 0; r < rows; r++) for (let c = 0; c < columns; c++) {
    samples[r * columns + c] = Math.round(65535 * (0.5 + 0.25 * Math.sin(c * 0.07) * Math.cos(r * 0.05) + 0.2 * Math.sin((c + r) * 0.013)));
  }
  const ir = { id: "t", columns, rows, minX: -128, minZ: -128, sizeX: 256, sizeZ: 256, baseY: 0, heightScale: 40,
    levels, spacing: 256 / (32 * 2 ** (levels - 1)), lodErrors: [0, 0.02, 0.06, 0.2], pixelError: 1, triplanarSlope: 35,
    layers: [{ color: "#808080", roughness: 0.9, scale: 4, minHeight: -1e6, maxHeight: 1e6, minSlope: 0, maxSlope: 90, heightBlend: 2, slopeBlend: 6 }] };
  return t.sceneTerrainBuild(ir, samples);
}

test("samples decode little-endian and reject a wrong length", () => {
  const { t } = runtime();
  const samples = t.sceneTerrainSamples(new Uint8Array([1, 2, 255, 0]), 2)!;
  assert.deepEqual(Array.from(samples), [0x0201, 0x00ff]);
  assert.equal(t.sceneTerrainSamples(new Uint8Array(3), 2), null);
});

test("browser heights match scene.Terrain.HeightAt from the Go fixture", () => {
  const { t } = runtime();
  const model = fixtureModel(t);
  assert.equal(fixture.queries.length, 40);
  for (const q of fixture.queries) {
    // Go works in float64 and the browser model stores float32 normalized
    // samples, so the bound is one float32 step of the height scale.
    assert.ok(Math.abs(t.sceneTerrainHeight(model, q.X, q.Z) - q.Height) < 1e-5, `height at ${q.X},${q.Z}`);
  }
});

test("node bounds enclose every sample", () => {
  const { t } = runtime();
  const model = squareModel(t);
  const root = model.levels - 1;
  let low = Infinity, high = -Infinity;
  for (const h of model.heights) { low = Math.min(low, h * 40); high = Math.max(high, h * 40); }
  assert.ok(model.nodeMin[root][0] <= low + 1e-4 && model.nodeMax[root][0] >= high - 1e-4);
  assert.equal(model.nodeMin[0].length, 64);
  assert.equal(model.normals[0].width, 257);
  assert.equal(model.normals.at(-1)!.width, 1);
});

// patchVertex mirrors vertexMain in terrain-wgsl.ts and terrain-glsl.ts.
function patchVertex(t: TerrainRuntime, model: TerrainModel, uniforms: Float32Array, eye: Eye, patch: number[], i: number, j: number) {
  const s = uniforms[8], loX = uniforms[0], loZ = uniforms[1], hiX = loX + uniforms[2], hiZ = loZ + uniforms[3];
  let ix = patch[0] + i * patch[2], iz = patch[1] + j * patch[2];
  const px = Math.min(loX + ix * s, hiX), pz = Math.min(loZ + iz * s, hiZ);
  const d = Math.hypot(eye.x - px, eye.y - t.sceneTerrainHeight(model, px, pz), eye.z - pz);
  const level = Math.min(patch[3], 11), start = uniforms[16 + level * 4], inv = uniforms[17 + level * 4];
  const k = Math.max(0, Math.min(1, (d - start) * inv));
  ix -= (i % 2) * patch[2] * k; iz -= (j % 2) * patch[2] * k;
  return [Math.min(loX + ix * s, hiX), Math.min(loZ + iz * s, hiZ)];
}

function selectAt(t: TerrainRuntime, model: TerrainModel, eye: Eye, height = 1080, fov = 60) {
  const ranges = new Float64Array(12), patches = new Float32Array(4096 * 4);
  t.sceneTerrainRanges(model, height, fov, 1, ranges);
  const count = t.sceneTerrainSelect(model, eye, null, ranges, patches);
  const uniforms = t.sceneTerrainUniforms(model, ranges, [0, 0, 0, 0], false, new Float32Array(144));
  const list: number[][] = [];
  for (let p = 0; p < count; p++) list.push(Array.from(patches.subarray(p * 4, p * 4 + 4)));
  return { list, uniforms, ranges };
}

test("selection covers the terrain exactly once at every camera", () => {
  const { t } = runtime();
  const model = squareModel(t);
  for (const eye of [{ x: 0, y: 30, z: 0 }, { x: -120, y: 5, z: 90 }, { x: 300, y: 80, z: -300 }, { x: 0, y: 2000, z: 0 }]) {
    const { list } = selectAt(t, model, eye);
    let area = 0;
    const cells = new Set();
    for (const [ox, oz, scale] of list) {
      const side = 16 * scale; area += side * side;
      // Overlap check on the finest-index grid at 16-unit resolution.
      for (let a = ox; a < ox + side; a += 16) for (let b = oz; b < oz + side; b += 16) {
        const key = a + ":" + b;
        assert.ok(!cells.has(key), "patches overlap at " + key);
        cells.add(key);
      }
    }
    assert.equal(area, 256 * 256, "selection area for eye " + JSON.stringify(eye));
  }
});

test("neighbouring patches differ by at most one level and share morphed edges (no cracks)", () => {
  const { t } = runtime();
  const model = squareModel(t);
  let finerEdges = 0;
  for (const eye of [{ x: 3, y: 12, z: -7 }, { x: -100, y: 25, z: 110 }, { x: 60, y: 4, z: 60 }, { x: 0, y: 140, z: -50 }]) {
    const { list, uniforms } = selectAt(t, model, eye);
    // Coarse-edge vertex positions of every patch, keyed by world position.
    const key = (p: number[]) => p[0].toFixed(4) + ":" + p[1].toFixed(4);
    const edgeVertices = new Map();
    for (const patch of list) {
      const set = new Set();
      for (let n = 0; n <= 16; n++) for (const [i, j] of [[n, 0], [n, 16], [0, n], [16, n]]) set.add(key(patchVertex(t, model, uniforms, eye, patch, i, j)));
      edgeVertices.set(patch, set);
    }
    for (const a of list) for (const b of list) {
      if (a === b) continue;
      const sa = 16 * a[2], sb = 16 * b[2];
      const touchX = a[0] + sa === b[0] || b[0] + sb === a[0], overlapZ = a[1] < b[1] + sb && b[1] < a[1] + sa;
      const touchZ = a[1] + sa === b[1] || b[1] + sb === a[1], overlapX = a[0] < b[0] + sb && b[0] < a[0] + sa;
      if (!((touchX && overlapZ) || (touchZ && overlapX))) continue;
      assert.ok(Math.abs(a[3] - b[3]) <= 1, `adjacent levels ${a[3]} and ${b[3]}`);
      if (a[3] !== b[3] - 1) continue;
      finerEdges++;
      // Every vertex on the finer patch's shared edge must land on a vertex
      // of the coarser patch's edge; anything else is a T-junction crack.
      for (let n = 0; n <= 16; n++) {
        for (const [i, j] of [[n, 0], [n, 16], [0, n], [16, n]]) {
          const v = patchVertex(t, model, uniforms, eye, a, i, j);
          const onShared = touchX ? (Math.abs(v[0] - (model.minX + (a[0] + sa === b[0] ? b[0] : a[0]) * model.spacing)) < 1e-6) : (Math.abs(v[1] - (model.minZ + (a[1] + sa === b[1] ? b[1] : a[1]) * model.spacing)) < 1e-6);
          if (!onShared) continue;
          const inRange = touchX ? v[1] >= model.minZ + b[1] * model.spacing - 1e-6 && v[1] <= model.minZ + (b[1] + sb) * model.spacing + 1e-6 : v[0] >= model.minX + b[0] * model.spacing - 1e-6 && v[0] <= model.minX + (b[0] + sb) * model.spacing + 1e-6;
          if (inRange) assert.ok(edgeVertices.get(b).has(key(v)), `crack: finer vertex ${key(v)} is not on the level ${b[3]} edge`);
        }
      }
    }
  }
  assert.ok(finerEdges > 0, "the cameras exercised at least one level boundary");
});

test("ranges hold the next level's error under the pixel budget and grow monotonically", () => {
  const { t } = runtime();
  const model = squareModel(t);
  const ranges = t.sceneTerrainRanges(model, 1080, 60, 1, new Float64Array(12));
  const k = 1080 / (2 * Math.tan(Math.PI / 6));
  for (let level = 0; level < model.levels - 1; level++) {
    assert.ok(ranges[level] >= model.ir.lodErrors[level + 1] * k - 1e-6, "error bound at level " + level);
    if (level > 0) assert.ok(ranges[level] > ranges[level - 1]);
  }
  assert.equal(ranges[model.levels - 1], 1e30);
  // A taller viewport needs farther ranges for the same pixel error.
  const tall = t.sceneTerrainRanges(model, 2160, 60, 1, new Float64Array(12));
  assert.ok(tall[1] >= ranges[1]);
});

test("frustum culling drops patches behind the camera", () => {
  const { t } = runtime();
  const model = squareModel(t);
  const ranges = t.sceneTerrainRanges(model, 1080, 60, 1, new Float64Array(12));
  // A plane pair that keeps only x > 0 (left and right planes both face +x).
  const planes = new Float64Array([1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1]);
  const all = t.sceneTerrainSelect(model, { x: 0, y: 20, z: 0 }, null, ranges, new Float32Array(16384));
  const out = new Float32Array(16384);
  const culled = t.sceneTerrainSelect(model, { x: 0, y: 20, z: 0 }, planes, ranges, out);
  assert.ok(culled < all && culled > 0);
});

test("uniform block packs layers and level morph ranges", () => {
  const { t } = runtime();
  const model = fixtureModel(t);
  const ranges = t.sceneTerrainRanges(model, 720, 60, 1, new Float64Array(12));
  const u = t.sceneTerrainUniforms(model, ranges, [1, 0, 0, 0], true, new Float32Array(144));
  assert.equal(u[0], fixture.terrain.minX); assert.equal(u[6], fixture.terrain.columns);
  assert.equal(u[10], 2, "layer count"); assert.equal(u[15], 1, "lod tint");
  assert.equal(u[64 + 5], 1, "layer 0 albedo flag");
  assert.equal(u[64 + 16 + 12], 30, "layer 1 min slope");
  assert.equal(u[64 + 12], -1e6, "open min slope widens");
  assert.equal(u[16 + (model.levels - 1) * 4], Math.fround(1e30), "coarsest level never morphs");
});

test("index buffer splits each cell on the shared diagonal, wound upward", () => {
  const { t } = runtime();
  const indices = t.sceneTerrainIndices();
  assert.equal(indices.length, 16 * 16 * 6);
  assert.deepEqual(Array.from(indices.subarray(0, 6)), [0, 18, 1, 0, 17, 18]);
});

test("fragment patches insert the terrain surface into the renderer's PBR fragments", () => {
  const { t } = runtime();
  const wgsl = "fn gosxPBRColor(in: VertexOutput) -> vec4f {\n    var albedo = vec3f(1);\n    let V = normalize(frame.cameraPos - in.worldPos);\n}\n@fragment fn fragmentMain(in: VertexOutput) -> @location(0) vec4f { return gosxPBRColor(in); }";
  const patched = t.sceneTerrainFragmentWGSL(wgsl);
  assert.match(patched, /terrainSurfaceAt\(in, terrainDx/);
  assert.match(patched, /let terrainDx = dpdx\(in.worldPos\)/);
  assert.ok(patched.indexOf("struct TerrainBlock") < patched.indexOf("@fragment fn fragmentMain"));
  assert.throws(() => t.sceneTerrainFragmentWGSL("fn other() {}"), /anchor missing/);
  const glsl = "uniform sampler2D u_transmissionScene;\nuniform sampler2D u_thicknessMap;\nvoid main() {\n    vec3 V = normalize(u_cameraPosition - v_worldPosition);\n}";
  assert.match(t.sceneTerrainFragmentGLSL(glsl), /terrainSurfaceAt\(terrainDx, terrainDy, terrainUx, terrainUy, albedo, N, roughness\)/);
  assert.match(t.SCENE_TERRAIN_VERTEX_GLSL, /texelFetch\(u_terrainHeights/);
  assert.match(t.sceneTerrainVertexWGSL("struct FrameUniforms { cameraPos: vec3f };"), /@vertex fn vertexMain\(in: TerrainIn\)/);
});

// A program with more fragment samplers than the device has units does not link,
// and WebGL2 guarantees 16.
test("the WebGL terrain fragment declares at most 16 samplers", () => {
  const { t } = runtime();
  const source = rendererConstants(["SCENE_PBR_FRAGMENT_SOURCE"])("SCENE_PBR_FRAGMENT_SOURCE");
  const samplers = (text: string) => new Set([...text.matchAll(/^\s*uniform\s+(?:\w+\s+)?i?sampler\w+\s+(\w+)/gm)].map((m) => m[1]));
  assert.equal(samplers(source).size, 16);
  const terrain = samplers(t.sceneTerrainFragmentGLSL(source));
  assert.ok(terrain.has("u_terrainNormal3"));
  assert.ok(terrain.size <= 16, terrain.size + " samplers: " + [...terrain].join(", "));
});

test("the shipped renderer fragments still carry every patch anchor", () => {
  const gpu = readSceneRendererBackendSrc("webgpu"), gl = readSceneRendererBackendSrc("webgl");
  for (const anchor of ["@fragment fn fragmentMain(in: VertexOutput)", "fn gosxPBRColor(in: VertexOutput) -> vec4f {", "    let V = normalize(frame.cameraPos - in.worldPos);"]) assert.ok(gpu.includes(anchor), anchor);
  for (const anchor of ["void main() {", "    vec3 V = normalize(u_cameraPosition - v_worldPosition);"]) assert.ok(gl.includes(anchor), anchor);
  assert.match(gpu, /wgpuDrawActiveEnv\(s, mainPass,/);
  assert.match(gpu, /function wgpuDrawActiveEnv\([^)]*\)[\s\S]*?wgpuDrawTerrain\(s, pass, /);
  assert.match(gpu, /function wgpuDrawTerrain\([^)]*\)[\s\S]*?window\.__gosx_scene3d_terrain_api[\s\S]*?terrain\.webgpu\(s\.terrainResources, pass, o\)/);
  assert.match(gl, /window\.__gosx_scene3d_terrain_api\?\.webgl\(terrainResources, gl/);
});

test("a src terrain fetches its samples once and reports pending until they land", async () => {
  const context = runtime();
  const { t } = context;
  const ir = { ...fixture.terrain, heights: "", src: "/terrain.r16" };
  const bytes = t.sceneTerrainBytes(fixture.terrain.heights);
  let calls = 0;
  context.fetch = async () => { calls++; return { arrayBuffer: async () => bytes.buffer.slice(0) }; };
  const res = {};
  assert.equal(t.sceneTerrainModelFor(res, ir), null);
  assert.equal(t.sceneTerrainModelFor(res, ir), null);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  const model = t.sceneTerrainModelFor(res, ir);
  assert.ok(model && model.columns === ir.columns);
  assert.equal(calls, 1);
});

function terrainHeightsBase64(samples: number[]) {
  const bytes = new Uint8Array(samples.length * 2);
  samples.forEach((s, i) => { bytes[2 * i] = s & 255; bytes[2 * i + 1] = s >> 8; });
  return Buffer.from(bytes).toString("base64");
}
const tinyTerrainIR = (heights: string) => ({ id: "tiny", columns: 2, rows: 2, heights, minX: -1, minZ: -1, sizeX: 2, sizeZ: 2, baseY: 0, heightScale: 10, levels: 1, spacing: 1 });

test("replacing terrain heights with equally sized data replaces the cached model", () => {
  const { t } = runtime();
  const res = {};
  const first = t.sceneTerrainModelFor(res, tinyTerrainIR(terrainHeightsBase64([0, 0, 0, 0])))!;
  assert.equal(first.heights[0], 0);
  const second = t.sceneTerrainModelFor(res, tinyTerrainIR(terrainHeightsBase64([65535, 65535, 65535, 65535])))!;
  assert.notEqual(second, first, "a new model object makes both backends re-upload the height texture");
  assert.equal(second.heights[0], 1);
});

test("an HTTP error body is not decoded as terrain heights", async () => {
  const context = runtime();
  const { t } = context;
  context.fetch = async () => new Response("NotFound", { status: 404 });
  const res: { modelError?: string } = {};
  const ir = { ...tinyTerrainIR(""), src: "/terrain.r16" };
  assert.equal(t.sceneTerrainModelFor(res, ir), null);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(t.sceneTerrainModelFor(res, ir), null, "the model stays absent");
  assert.equal(res.modelError, "src", "the backend reports failed, not pending");
});

test("invalid inline terrain data stays failed and a valid replacement recovers", () => {
  const { t } = runtime();
  const res: { modelError?: string } = {};
  assert.equal(t.sceneTerrainModelFor(res, tinyTerrainIR("?")), null);
  assert.equal(res.modelError, "heights");
  assert.equal(t.sceneTerrainModelFor(res, tinyTerrainIR("?")), null);
  assert.equal(res.modelError, "heights", "the second frame is still failed, not pending");
  const model = t.sceneTerrainModelFor(res, tinyTerrainIR(terrainHeightsBase64([65535, 65535, 65535, 65535])))!;
  assert.equal(model.heights[0], 1);
  assert.equal(res.modelError, "");
});

test("wind gusts match scene.Wind.Sample from the Go fixture", () => {
  const { t } = runtime();
  const state = t.sceneWindUpdate({ wind: fixture.wind }, 0);
  for (const g of fixture.gusts) {
    const speed = state[2] * t.sceneWindGust(state, g.X, g.Z, g.T);
    // The browser state is float32, as the GPU reads it: agree to 1e-5 m/s.
    assert.ok(Math.abs(speed * state[0] - g.VX) < 1e-5 && Math.abs(speed * state[1] - g.VZ) < 1e-5, `wind at ${g.X},${g.Z},${g.T}`);
  }
});

test("wind state packs direction, speed, time and per-batch sway", () => {
  const context = runtime();
  const { t } = context;
  const state = t.sceneWindUpdate({ wind: { directionX: 1, directionZ: 0, speed: 8, gust: 0.2, gustScale: 30, gustSpeed: 6, frequency: 2 } }, 12.5);
  assert.deepEqual(Array.from(state), [1, 0, 8, 12.5, 0.2, 30, 6, 2].map(Math.fround));
  assert.equal(context.window.__gosx_scene3d_wind, state);
  const batch = t.sceneWindFor({ sway: 0.8, height: 0.6 });
  assert.equal(batch[8], Math.fround(0.8)); assert.equal(batch[9], Math.fround(0.6));
  assert.equal(t.sceneWindFor(undefined)[8], 0, "an unswayed batch reads zero sway");
  t.sceneWindUpdate({}, 1);
  assert.equal(t.sceneWindFor({ sway: 1, height: 1 })[8], 0, "no Environment.Wind means no sway");
});

test("both renderers sway instanced batches from the shared wind without breaking derived shaders", () => {
  const gpu = readSceneRendererBackendSrc("webgpu"), gl = readSceneRendererBackendSrc("webgl");
  assert.match(gpu, /"let world = gosxWindSway\(model, in\.position\);/);
  assert.match(gpu, /@group\(1\) @binding\(0\) var<uniform> material: MaterialUniforms;",\s*"fn gosxWindSway/);
  assert.match(gpu, /f\.set\(window\.__gosx_scene3d_terrain_api\.windFor\(mat\.wind\), 20\)/);
  assert.match(gpu, /groupFor\(mesh\.wind \? Object\.assign\(\{\}, mat, \{ wind: mesh\.wind \}\) : mat/);
  // The GPU-driven variant still finds its model and colour anchors.
  assert.match(gpu, /let model = mat4x4f\(in\.instanceMatrix0, in\.instanceMatrix1, in\.instanceMatrix2, in\.instanceMatrix3\);/);
  // The crowd variant still finds its world-position anchor.
  assert.match(gl, /vec4 worldPos = a_instanceMatrix \* vec4\(a_position, 1\.0\); worldPos\.xyz \+= gosxWindOffset\(a_instanceMatrix, a_position\);/);
  assert.match(gl, /function sceneWebGLWindUpload\(gl[^)]*\)/);
  // Every instanced batch uploads its wind, with a built-in or a Selena material.
  const bind = gl.slice(gl.indexOf("function sceneWebGLBindInstancedMaterial("));
  assert.match(bind, /uploads\.pbr\(ip\.program, ip\.uniforms, mat, mesh\.materialIndex\);\s*\}\s*sceneWebGLWindUpload\(gl, ip, mesh\.wind\);/);
});

test("a terrain that only moves keeps its model", () => {
  const { t } = runtime();
  const res = {}, ir = fixture.terrain, away = { ...ir, minX: ir.minX + 512, minZ: ir.minZ - 512, baseY: ir.baseY + 64 };
  const model = t.sceneTerrainModelFor(res, ir)!, built = t.sceneTerrainModelFor({}, away)!;
  const { x, z } = { x: ir.minX + ir.sizeX * 0.3, z: ir.minZ + ir.sizeZ * 0.6 };
  const height = t.sceneTerrainHeight(model, x, z);
  model.shadowID = 7;
  assert.equal(t.sceneTerrainModelFor(res, away), model, "nothing is decoded or uploaded again");
  assert.ok(Math.abs(t.sceneTerrainHeight(model, x + 512, z - 512) - height - 64) < 1e-9);
  assert.notEqual(model.shadowID, 7, "a cached shadow map is of the old place");
  const select = (m: TerrainModel) => {
    const out = new Float32Array(4096 * 4), ranges = t.sceneTerrainRanges(m, 720, 50, 1, new Float64Array(12));
    const count = t.sceneTerrainSelect(m, { x: x + 512, y: height + 70, z: z - 512 }, null, ranges, out);
    return [count, ...out.slice(0, count * 4)];
  };
  assert.deepEqual(select(model), select(built), "the same patches as a terrain built there");
});

test("a live change to the look makes a new model and keeps the heights", () => {
  const { t } = runtime();
  const res = {};
  const first = t.sceneTerrainModelFor(res, fixture.terrain)!;
  assert.equal(t.sceneTerrainModelFor(res, { ...fixture.terrain }), first, "an equal copy keeps the model");
  for (const change of [{ pixelError: 4 }, { triplanarSlope: 70 }, { layers: [] }, { splat: { columns: 1, rows: 1, data: "/////w==" } }]) {
    const next = t.sceneTerrainModelFor(res, { ...fixture.terrain, ...change })!;
    assert.notEqual(next, first, JSON.stringify(change));
    assert.equal(next.heights, first.heights);
  }
});

test("origin shifts reuse the cached terrain model, keep relative bounds, and reset shadowID", () => {
  const { t } = runtime();
  const res = {};
  const baseIR = { ...fixture.terrain };
  const first = t.sceneTerrainModelFor(res, baseIR);
  if (!first) throw new Error("expected initial terrain model");
  const min0 = first.nodeMin[0][0], max0 = first.nodeMax[0][0];
  const sampleH0 = t.sceneTerrainHeight(first, first.minX + 10, first.minZ + 12);
  (first as { shadowID?: number }).shadowID = 7;

  const dx = -1024, dy = 512, dz = 2048;
  const shiftedIR = { ...baseIR, minX: baseIR.minX + dx, minZ: baseIR.minZ + dz, baseY: baseIR.baseY + dy };
  const shifted = t.sceneTerrainModelFor(res, shiftedIR);
  if (!shifted) throw new Error("expected shifted terrain model");
  const fresh = t.sceneTerrainModelFor({}, shiftedIR);
  if (!fresh) throw new Error("expected fresh terrain model");

  assert.equal(shifted, first, "origin shifts must keep the same model object so GPU textures are not re-uploaded");
  assert.equal(shifted.minX, shiftedIR.minX);
  assert.equal(shifted.minZ, shiftedIR.minZ);
  assert.equal((shifted as { baseY?: number }).baseY, shiftedIR.baseY);
  assert.equal(shifted.nodeMin[0][0], min0, "nodeMin stays relative to baseY");
  assert.equal(shifted.nodeMax[0][0], max0, "nodeMax stays relative to baseY");
  assert.equal((shifted as { shadowID?: number }).shadowID, 0, "cached shadow map invalidated on move");
  assert.ok(Math.abs(t.sceneTerrainHeight(shifted, shifted.minX + 10, shifted.minZ + 12) - (sampleH0 + dy)) < 1e-4, "height follows shift");
  const select = (m: TerrainModel) => {
    const out = new Float32Array(4096 * 4), ranges = t.sceneTerrainRanges(m, 720, 50, 1, new Float64Array(12));
    const count = t.sceneTerrainSelect(m, { x: shifted.minX + 10, y: sampleH0 + dy + 60, z: shifted.minZ + 12 }, null, ranges, out);
    return [count, ...out.slice(0, count * 4)];
  };
  assert.deepEqual(select(shifted), select(fresh), "shifted selection matches fresh terrain at shifted eye");
});

test("terrain layer height bands follow ir.heightOffset without rebuilding the cached model", () => {
  const { t } = runtime();
  const res = {};
  const baseIR = {
    ...fixture.terrain,
    layers: [{ color: "#808080", roughness: 0.9, scale: 4, minHeight: -50, maxHeight: 120, heightBlend: 2, minSlope: 0, maxSlope: 90, slopeBlend: 6 }],
  };
  const first = t.sceneTerrainModelFor(res, baseIR);
  const shiftedIR = { ...baseIR, baseY: baseIR.baseY + 6144, heightOffset: 6144 };
  const shifted = t.sceneTerrainModelFor(res, shiftedIR);
  if (!shifted) throw new Error("expected shifted terrain model");
  assert.equal(shifted, first, "heightOffset keeps the same cached model object");
  const uniforms = t.sceneTerrainUniforms(shifted, new Float64Array(12), [0, 0, 0, 0], false, new Float32Array(144));
  assert.equal(uniforms[64 + 8], -50 + 6144, "layer minHeight shifted by heightOffset");
  assert.equal(uniforms[64 + 9], 120 + 6144, "layer maxHeight shifted by heightOffset");
});

test("terrain shadow selection key and uniforms refresh when an origin shift mutates the cached model", () => {
  const shadowCode = transpile(read("terrain-shadow.ts"));
  const context = vm.createContext({ window: { __gosx_scene3d_shadows_api: {} }, atob, Math, Float32Array, Float64Array, Uint8Array, Uint16Array, Number, Array, Object, String, JSON, Error, Map, Set, WeakSet, performance });
  vm.runInContext(code + "\n" + shadowCode + "\nglobalThis.ts = { sceneTerrainModelFor, sceneTerrainFrame, sceneTerrainUniforms, SCENE_TERRAIN_VEC4S, sceneTerrainNumber, sceneTerrainShadows };", context);
  const tsApi = context.ts;
  let glUniformUploads = 0;
  let glBufferUploads = 0;
  let staticCalls = 0;
  let modelCalls = 0;
  const noop = () => {};
  const fakeGL = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, ARRAY_BUFFER: 3, DYNAMIC_DRAW: 4,
    createProgram: () => ({}), attachShader: noop, bindAttribLocation: noop, linkProgram: noop,
    deleteShader: noop, deleteProgram: noop, deleteVertexArray: noop, deleteBuffer: noop,
    getUniformLocation: (_p: any, name: string) => name,
    createVertexArray: () => ({}), createBuffer: () => ({}), bindVertexArray: noop,
    bindBuffer: noop, enableVertexAttribArray: noop, vertexAttribPointer: noop, vertexAttribDivisor: noop,
    bufferData: () => { glBufferUploads++; }, useProgram: noop, uniformMatrix4fv: noop, uniform3f: noop,
    uniform4fv: () => { glUniformUploads++; },
  };
  const shadows = tsApi.sceneTerrainShadows([
    () => { staticCalls++; },
    () => { modelCalls++; },
    () => ({}),
    "",
    1,
    tsApi.sceneTerrainModelFor,
    tsApi.sceneTerrainFrame,
    tsApi.sceneTerrainUniforms,
    tsApi.SCENE_TERRAIN_VEC4S,
    tsApi.sceneTerrainNumber,
    noop, noop, () => "",
  ]);
  const res: any = { indexBuffer: {}, indexCount: 6, heightUnit: 0, heightTex: {} };
  const baseIR = { ...fixture.terrain };
  const cam = { x: 0, y: 100, z: 0, fov: 60 };
  const first = shadows.gl(res, fakeGL, { environment: { terrain: baseIR }, camera: cam, height: 1080 });
  const firstModel = res.model;
  assert.ok(first);
  const buffersAfterFirst = glBufferUploads;

  const shiftedIR = { ...baseIR, minX: baseIR.minX - 512, minZ: baseIR.minZ + 1024, baseY: baseIR.baseY + 256 };
  const second = shadows.gl(res, fakeGL, { environment: { terrain: shiftedIR }, camera: cam, height: 1080 });
  assert.equal(res.model, firstModel, "cached model identity preserved");
  assert.notEqual(second.key, first.key, "shadow key must change on origin shift");
  assert.ok(glBufferUploads > buffersAfterFirst, "shadow patch/uniform state must refresh on origin shift");
  assert.equal(res.depth.uniforms[0], shiftedIR.minX);
  assert.equal(res.depth.uniforms[1], shiftedIR.minZ);
  assert.equal(res.depth.uniforms[4], shiftedIR.baseY);
  assert.equal(staticCalls, 2);
  assert.equal(modelCalls, 2);
  void glUniformUploads;
});

// ---- Multi-tile streaming helpers ----

function makeTileIR(id: string, minX: number, minZ: number, size: number, heights: number[], extra: Record<string, any> = {}) {
  const dim = Math.round(Math.sqrt(heights.length));
  const levels = 2;
  return {
    id, columns: dim, rows: dim, heights: terrainHeightsBase64(heights),
    minX, minZ, sizeX: size, sizeZ: size, baseY: 0, heightScale: 40,
    minHeight: 0, maxHeight: 40, levels, spacing: size / (32 * 2 ** (levels - 1)),
    lodErrors: [0, 0.2], ...extra,
  };
}

function makeFakeGPUDevice() {
  const createdTextures: any[] = [];
  const createdBuffers: any[] = [];
  const destroyedTextures: any[] = [];
  const destroyedBuffers: any[] = [];
  const queueWrites: any[] = [];
  const textureWrites: any[] = [];
  const device = checkGPUBindings({
    createBuffer(desc: any) {
      const buf = {
        label: desc.label, size: desc.size, usage: desc.usage, destroyed: false,
        destroy() { this.destroyed = true; destroyedBuffers.push(this); },
      };
      createdBuffers.push(buf);
      return buf;
    },
    createTexture(desc: any) {
      const tex = {
        label: desc.label, size: desc.size, format: desc.format, destroyed: false,
        createView() { return { tex: this }; },
        destroy() { this.destroyed = true; destroyedTextures.push(this); },
      };
      createdTextures.push(tex);
      return tex;
    },
    createSampler(desc: any) { return { ...desc }; },
    createBindGroupLayout(desc: any) { return { ...desc }; },
    createBindGroup(desc: any) { return { ...desc }; },
    createPipelineLayout(desc: any) { return { ...desc }; },
    createShaderModule(desc: any) { return { ...desc }; },
    createRenderPipeline(desc: any) { return { ...desc }; },
    queue: {
      writeBuffer(buf: any, offset: number, data: any) { queueWrites.push({ buf, offset, label: buf.label }); },
      writeTexture(dst: any, data: any) { textureWrites.push({ dst, label: dst.texture.label, size: data.byteLength }); },
    },
  });
  return { device, createdTextures, createdBuffers, destroyedTextures, destroyedBuffers, queueWrites, textureWrites };
}

function makeFakeGPUPass() {
  const draws: any[] = [];
  const pass = {
    setPipeline() {},
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    drawIndexed(indexCount: number, instanceCount: number) { draws.push({ indexCount, instanceCount }); },
  };
  return { pass, draws };
}

function makeFakeGL() {
  const deletedTextures: any[] = [];
  const deletedBuffers: any[] = [];
  const deletedVAOs: any[] = [];
  const draws: any[] = [];
  const uniforms: any[] = [];
  let nextId = 1;
  const gl: Record<string, any> = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, COMPILE_STATUS: 3, LINK_STATUS: 4,
    ARRAY_BUFFER: 5, ELEMENT_ARRAY_BUFFER: 6, DYNAMIC_DRAW: 7, STATIC_DRAW: 8,
    FLOAT: 9, UNSIGNED_SHORT: 10, UNSIGNED_BYTE: 11, RGBA8: 12, RGBA: 13, R32F: 14, RED: 15,
    TEXTURE_2D: 16, TEXTURE0: 100, TEXTURE_MIN_FILTER: 17, TEXTURE_MAG_FILTER: 18,
    TEXTURE_WRAP_S: 19, TEXTURE_WRAP_T: 20, LINEAR: 21, LINEAR_MIPMAP_LINEAR: 22, NEAREST: 23,
    CLAMP_TO_EDGE: 24, REPEAT: 25, BLEND: 26, CULL_FACE: 27, DEPTH_TEST: 28, LEQUAL: 29,
    TRIANGLES: 30, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 31, MAX_TEXTURE_IMAGE_UNITS: 32,
    UNPACK_FLIP_Y_WEBGL: 33, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 34, UNPACK_ALIGNMENT: 35,
    deletedTextures, deletedBuffers, deletedVAOs, draws, uniforms,
    createShader() { return { id: nextId++ }; },
    shaderSource() {},
    compileShader() {},
    getShaderParameter() { return true; },
    getShaderInfoLog() { return ""; },
    deleteShader() {},
    createProgram() { return { id: nextId++ }; },
    attachShader() {},
    bindAttribLocation() {},
    linkProgram() {},
    getProgramParameter() { return true; },
    getProgramInfoLog() { return ""; },
    deleteProgram() {},
    getUniformLocation(_p: any, name: string) { return { name }; },
    useProgram() {},
    createVertexArray() { return { id: nextId++ }; },
    bindVertexArray() {},
    deleteVertexArray(v: any) { deletedVAOs.push(v); },
    createBuffer() { return { id: nextId++ }; },
    bindBuffer() {},
    bufferData() {},
    bufferSubData() {},
    deleteBuffer(b: any) { deletedBuffers.push(b); },
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    vertexAttribDivisor() {},
    createTexture() { return { id: nextId++ }; },
    bindTexture() {},
    texImage2D() {},
    texParameteri() {},
    deleteTexture(t: any) { deletedTextures.push(t); },
    createSampler() { return { id: nextId++ }; },
    samplerParameteri() {},
    bindSampler() {},
    deleteSampler() {},
    activeTexture() {},
    uniform1i() {},
    uniform3f() {},
    uniform4fv(loc: any, data: Float32Array) { uniforms.push({ loc, minX: data[0], minZ: data[1], baseY: data[4] }); },
    uniformMatrix4fv() {},
    pixelStorei() {},
    getParameter(p: number) {
      if (p === 31) return 32;
      if (p === 32) return 16;
      if (p === 35) return 4;
      return false;
    },
    disable() {},
    enable() {},
    depthMask() {},
    depthFunc() {},
    drawElementsInstanced(_mode: number, indexCount: number, _type: number, _offset: number, instanceCount: number) {
      draws.push({ indexCount, instanceCount });
    },
  };
  return gl;
}

test("multi-tile radius load and hysteresis eviction manage residency and dispose GPU resources", () => {
  const { t } = runtime({
    GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2 },
    GPUBufferUsage: { INDEX: 1, COPY_DST: 2, VERTEX: 4, UNIFORM: 8, STORAGE: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
  });
  const tile = makeTileIR("t0", 0, 0, 64, new Array(9 * 9).fill(0));
  const ir = { tiles: [tile], tileLoadRadius: 100, tileUnloadRadius: 200, layers: [], pixelError: 1, triplanarSlope: 35 };

  // Distance to [0,64]x[0,64] AABB.
  assert.equal(t.sceneTerrainTileDistance(tile, 32, 32), 0);
  assert.equal(t.sceneTerrainTileDistance(tile, 164, 32), 100);
  assert.equal(t.sceneTerrainTileDistance(tile, 264, 32), 200);

  const { device, destroyedTextures, destroyedBuffers } = makeFakeGPUDevice();
  const { pass, draws } = makeFakeGPUPass();
  const res: any = {};
  const attrs: Record<string, string> = {};
  const makeOpts = (x: number, z: number) => ({
    device, format: "bgra8unorm", samples: 1, specular: false, width: 1280, height: 720,
    camera: { x, y: 20, z, fov: 60 }, viewProj: null, time: 0,
    environment: { terrain: ir },
    frameStructs: "struct FrameUniforms { cameraPos: vec3f };",
    fragment: "fn gosxPBRColor(in: VertexOutput) -> vec4f {\n    var albedo = vec3f(1);\n    let V = normalize(frame.cameraPos - in.worldPos);\n}\n@fragment fn fragmentMain(in: VertexOutput) -> @location(0) vec4f { return gosxPBRColor(in); }",
    frameLayout: {}, materialLayout: {}, frameGroup: {},
    material: () => ({ data: new Uint8Array(256) }),
    attr: (k: string, v: string) => { attrs[k] = v; },
  });

  // Far outside loadRadius: tile is not loaded.
  assert.equal(t.sceneTerrainGPUDraw(res, pass, makeOpts(300, 32)), "ready");
  assert.equal(res.tiles.size, 0);
  assert.equal(draws.length, 0);

  // Move inside loadRadius (distance 90 <= 100): loads and draws.
  assert.equal(t.sceneTerrainGPUDraw(res, pass, makeOpts(154, 32)), "ready");
  assert.equal(res.tiles.size, 1);
  assert.equal(draws.length, 1);
  assert.ok(res.count > 0);
  const entry = res.tiles.get("t0");
  assert.ok(entry && entry.heightTex && entry.normalTex && entry.splatTex && entry.patchBuffer && entry.uniform);

  // Oscillate between load (100) and unload (200) radii: remains resident!
  assert.equal(t.sceneTerrainGPUDraw(res, pass, makeOpts(214, 32)), "ready"); // d = 150
  assert.equal(res.tiles.size, 1);
  assert.equal(res.tiles.get("t0"), entry);
  assert.equal(destroyedTextures.length, 0);
  assert.equal(destroyedBuffers.length, 0);

  assert.equal(t.sceneTerrainGPUDraw(res, pass, makeOpts(264, 32)), "ready"); // d = 200 (exact boundary)
  assert.equal(res.tiles.size, 1);
  assert.equal(destroyedTextures.length, 0);

  // Move beyond unloadRadius (d = 210 > 200): evicts and disposes GPU textures/buffers.
  assert.equal(t.sceneTerrainGPUDraw(res, pass, makeOpts(274, 32)), "ready");
  assert.equal(res.tiles.size, 0);
  assert.equal(res.count, 0);
  assert.ok(entry.heightTex === null && entry.normalTex === null && entry.splatTex === null);
  assert.ok(destroyedTextures.length >= 3, "tile height/normal/splat textures destroyed");
  assert.ok(destroyedBuffers.length >= 2, "tile patch/uniform buffers destroyed");
});

test("adjacent resident tiles blend normals symmetrically along shared X and Z edges", () => {
  const { t } = runtime();
  const rampA: number[] = [];
  const rampB: number[] = [];
  const rampC: number[] = [];
  for (let r = 0; r < 5; r++) {
    for (let c = 0; c < 5; c++) {
      // A slopes up toward +X, B slopes down toward +X (sharp ridge at X=64).
      rampA.push(Math.round(c / 4 * 65535));
      rampB.push(Math.round((4 - c) / 4 * 65535));
      // C sits north of A (+Z), sloping opposite in Z.
      rampC.push(Math.round((4 - r) / 4 * 65535));
    }
  }
  const tileA = makeTileIR("a", 0, 0, 64, rampA);
  const tileB = makeTileIR("b", 64, 0, 64, rampB);
  const tileC = makeTileIR("c", 0, 64, 64, rampC);

  const res: any = {};
  const { active } = t.sceneTerrainActiveTiles(res, { tiles: [tileA, tileB, tileC], tileLoadRadius: 500 }, { x: 32, z: 32 });
  assert.equal(active.length, 3);
  const mA = res.tiles.get("a").model;
  const mB = res.tiles.get("b").model;
  const mC = res.tiles.get("c").model;

  // Shared X edge: A's col 4 vs B's col 0 must match byte-for-byte.
  const dA = mA.normals[0].data, dB = mB.normals[0].data, dC = mC.normals[0].data;
  for (let r = 0; r < 5; r++) {
    const oA = (r * 5 + 4) * 4, oB = (r * 5 + 0) * 4;
    assert.deepEqual(Array.from(dA.subarray(oA, oA + 4)), Array.from(dB.subarray(oB, oB + 4)), `X seam row ${r}`);
  }
  // Shared Z edge: A's row 4 vs C's row 0 must match byte-for-byte.
  for (let c = 0; c < 5; c++) {
    const oA = (4 * 5 + c) * 4, oC = (0 * 5 + c) * 4;
    assert.deepEqual(Array.from(dA.subarray(oA, oA + 4)), Array.from(dC.subarray(oC, oC + 4)), `Z seam col ${c}`);
  }
  assert.equal(mA.normalsDirty, true);
  assert.equal(mB.normalsDirty, true);
  assert.equal(mC.normalsDirty, true);

  // Calling blend a second time is idempotent and does not report changes.
  mA.normalsDirty = mB.normalsDirty = false;
  assert.equal(t.sceneTerrainTileBlendSeam(mA, mB), false);
  assert.equal(mA.normalsDirty, false);
  assert.equal(mB.normalsDirty, false);
});

test("floating-origin shifting rebases environment.terrain.tiles without mutating caller objects", () => {
  const worldHostSource = transpile(read("world-host.ts"));
  const context = vm.createContext({
    window: { __gosx_scene3d_world_stream_api: {} as { host?: any }, __gosx_scene3d_api: { sceneRenderCamera: (c: any) => c }, __gosx_scene3d_floating_origin_api: { createFloatingOriginState: () => ({ update: () => ({ origin: [100, -10, 250] }) }) } },
    Math, Float32Array, Float64Array, Uint8Array, Uint32Array, DataView, Array, Object, Map, Set, WeakMap, JSON, Error, String, Number, URL, URLSearchParams, console,
  });
  vm.runInContext(worldHostSource, context);
  const host = context.window.__gosx_scene3d_world_stream_api.host;
  const tile0 = { id: "t0", minX: 10, baseY: 5, minZ: 20, sizeX: 64, sizeZ: 64 };
  const tile1 = { id: "t1", minX: 74, baseY: 12, minZ: 20, sizeX: 64, sizeZ: 64 };
  const layers = [{ color: "#224422", minHeight: 10, maxHeight: 40 }, { color: "#888888" }];
  const terrain = { tiles: [tile0, tile1], tileLoadRadius: 512, minX: 10, minZ: 20, baseY: 5, minHeight: 5, maxHeight: 52, layers };
  const env = { terrain, floatingOrigin: { enabled: true } };
  const result = host.frame({}, env, { x: 100, y: 0, z: 250, rotationX: 0, rotationY: 0 }, { objects: [] }, null);

  assert.notEqual(result.environment, env);
  assert.notEqual(result.environment.terrain, terrain);
  assert.notEqual(result.environment.terrain.tiles, terrain.tiles);
  assert.notEqual(result.environment.terrain.layers, terrain.layers);
  assert.equal(result.environment.terrain.minX, -90);
  assert.equal(result.environment.terrain.minZ, -230);
  assert.equal(result.environment.terrain.baseY, 15);
  assert.equal(result.environment.terrain.minHeight, 15);
  assert.equal(result.environment.terrain.maxHeight, 62);
  assert.equal(result.environment.terrain.layers[0].minHeight, 20);
  assert.equal(result.environment.terrain.layers[0].maxHeight, 50);
  assert.equal("minHeight" in result.environment.terrain.layers[1], false);
  assert.equal("maxHeight" in result.environment.terrain.layers[1], false);
  assert.deepEqual(
    result.environment.terrain.tiles.map((ti: any) => ({ id: ti.id, minX: ti.minX, baseY: ti.baseY, minZ: ti.minZ })),
    [
      { id: "t0", minX: -90, baseY: 15, minZ: -230 },
      { id: "t1", minX: -26, baseY: 22, minZ: -230 },
    ],
  );
  // Caller objects remain untouched.
  assert.equal(terrain.minX, 10);
  assert.equal(terrain.baseY, 5);
  assert.equal(terrain.minHeight, 5);
  assert.equal(terrain.maxHeight, 52);
  assert.equal(layers[0].minHeight, 10);
  assert.equal(layers[0].maxHeight, 40);
  assert.equal(tile0.minX, 10);
  assert.equal(tile0.baseY, 5);
  assert.equal(tile0.minZ, 20);
  assert.equal(tile1.minX, 74);
});

test("active tiles do not inherit top-level splat across tiles that omit splat", () => {
  const { t } = runtime();
  const worldSplat = { columns: 2, rows: 2, data: "AAAA" };
  const tileSplat = { columns: 1, rows: 1, data: "/wAA" };
  const heights = new Array(25).fill(1000);
  const shared = {
    splat: worldSplat,
    layers: [{ color: "#112233" }],
    pixelError: 2,
    tileLoadRadius: 512,
    tiles: [
      makeTileIR("no-splat", 0, 0, 64, heights),
      makeTileIR("own-splat", 64, 0, 64, heights, { splat: tileSplat }),
    ],
  };
  const res: any = {};
  t.sceneTerrainActiveTiles(res, shared, { x: 32, z: 32 });
  assert.equal(res.tiles.get("no-splat").model.ir.splat, undefined, "omitted tile splat must not inherit whole-world shared splat");
  assert.equal(res.tiles.get("no-splat").model.ir.pixelError, 2);
  assert.deepEqual(res.tiles.get("no-splat").model.ir.layers, shared.layers);
  assert.equal(res.tiles.get("own-splat").model.ir.splat, tileSplat, "explicit tile splat is preserved");
});

test("tiled terrain surfaces per-tile modelError when all resident tiles fail", () => {
  const { t } = runtime({
    GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2 },
    GPUBufferUsage: { INDEX: 1, COPY_DST: 2, VERTEX: 4, UNIFORM: 8, STORAGE: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
  });
  const badTile = { id: "bad", columns: 3, rows: 3, heights: "!!invalid!!", minX: 0, minZ: 0, sizeX: 64, sizeZ: 64, baseY: 0, heightScale: 10, minHeight: 0, maxHeight: 10, levels: 1, spacing: 2 };
  const ir = { tiles: [badTile], tileLoadRadius: 512, layers: [], pixelError: 1, triplanarSlope: 35 };

  const gpu = makeFakeGPUDevice();
  const gpuAttrs: Record<string, string> = {};
  assert.equal(t.sceneTerrainGPUDraw({}, makeFakeGPUPass().pass, {
    device: gpu.device, format: "bgra8unorm", samples: 1, specular: false, width: 1280, height: 720,
    camera: { x: 32, y: 20, z: 32, fov: 60 }, viewProj: null, time: 0,
    environment: { terrain: ir },
    attr: (k: string, v: string) => { gpuAttrs[k] = v; },
  }), "failed");
  assert.equal(gpuAttrs["data-gosx-scene3d-terrain-error"], "heights");

  const gl = makeFakeGL();
  const glAttrs: Record<string, string> = {};
  assert.equal(t.sceneTerrainGLDraw({}, gl, {
    environment: { terrain: ir }, camera: { x: 32, y: 20, z: 32, fov: 60 }, viewProj: null, height: 720, time: 0,
    mount: { setAttribute: (k: string, v: string) => { glAttrs[k] = v; } },
  }), "failed");
  assert.equal(glAttrs["data-gosx-scene3d-terrain-error"], "heights");
});

test("tile cache reuses decoded model across origin shifts without re-uploading height texture", () => {
  const { t } = runtime({
    GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2 },
    GPUBufferUsage: { INDEX: 1, COPY_DST: 2, VERTEX: 4, UNIFORM: 8, STORAGE: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
  });
  const heights = [0, 16384, 32768, 49152, 65535, 0, 16384, 32768, 49152];
  const tile = makeTileIR("shift0", 100, 200, 64, heights, { baseY: 10 });
  const shared = { layers: [], pixelError: 1, triplanarSlope: 35 };
  const entry: any = {};

  const first = t.sceneTerrainTileModelFor(entry, tile, shared);
  const root = first.levels - 1;
  const origMin = first.nodeMin[root][0];
  const origMax = first.nodeMax[root][0];
  const origWorldMin = first.baseY + origMin;
  const origWorldMax = first.baseY + origMax;

  const { device, textureWrites } = makeFakeGPUDevice();
  t.sceneTerrainGPUModel(entry, device, first);
  const heightUploadsBefore = textureWrites.filter((w) => w.label === "gosx-terrain-heights").length;
  assert.equal(heightUploadsBefore, 1);

  const shifted = { ...tile, minX: -900, minZ: -800, baseY: -40 };
  const second = t.sceneTerrainTileModelFor(entry, shifted, shared);
  assert.equal(second, first, "same model object reused on origin shift");
  assert.equal(second.minX, -900);
  assert.equal(second.minZ, -800);
  assert.equal(second.baseY, -40);
  assert.ok(Math.abs(second.nodeMin[root][0] - origMin) < 1e-4, "nodeMin stays relative to baseY");
  assert.ok(Math.abs(second.nodeMax[root][0] - origMax) < 1e-4, "nodeMax stays relative to baseY");
  assert.ok(Math.abs((second.baseY + second.nodeMin[root][0]) - (origWorldMin - 50)) < 1e-4, "world-space nodeMin shifts once by dy");
  assert.ok(Math.abs((second.baseY + second.nodeMax[root][0]) - (origWorldMax - 50)) < 1e-4, "world-space nodeMax shifts once by dy");

  t.sceneTerrainGPUModel(entry, device, second);
  const heightUploadsAfter = textureWrites.filter((w) => w.label === "gosx-terrain-heights").length;
  assert.equal(heightUploadsAfter, 1, "height texture is not re-uploaded on origin shift");
});

test("multi-tile WebGPU, WebGL2, and shadow draw helpers draw all resident tiles and aggregate patch counts", () => {
  const { t } = runtime({
    GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2 },
    GPUBufferUsage: { INDEX: 1, COPY_DST: 2, VERTEX: 4, UNIFORM: 8, STORAGE: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
  });
  const tileA = makeTileIR("a", 0, 0, 64, new Array(25).fill(10000));
  const tileB = makeTileIR("b", 64, 0, 64, new Array(25).fill(20000));
  const ir = { tiles: [tileA, tileB], tileLoadRadius: 512, layers: [], pixelError: 1, triplanarSlope: 35 };

  // WebGPU multi-tile draw + dispose.
  const gpu = makeFakeGPUDevice();
  const { pass, draws } = makeFakeGPUPass();
  const gpuRes: any = {};
  const gpuOpts = {
    device: gpu.device, format: "bgra8unorm", samples: 1, specular: false, width: 1280, height: 720,
    camera: { x: 64, y: 40, z: 32, fov: 60 }, viewProj: null, time: 0,
    environment: { terrain: ir },
    frameStructs: "struct FrameUniforms { cameraPos: vec3f };",
    fragment: "fn gosxPBRColor(in: VertexOutput) -> vec4f {\n    var albedo = vec3f(1);\n    let V = normalize(frame.cameraPos - in.worldPos);\n}\n@fragment fn fragmentMain(in: VertexOutput) -> @location(0) vec4f { return gosxPBRColor(in); }",
    frameLayout: {}, materialLayout: {}, frameGroup: {},
    material: () => ({ data: new Uint8Array(256) }),
  };
  assert.equal(t.sceneTerrainGPUDraw(gpuRes, pass, gpuOpts), "ready");
  assert.equal(draws.length, 2, "WebGPU draws both resident tiles");
  assert.equal(gpuRes.count, draws[0].instanceCount + draws[1].instanceCount, "patch count is aggregated");

  // WebGPU multi-tile shadow draw.
  const shadows = t.sceneTerrainShadows([
    () => {}, () => {}, () => {}, "", 2,
    t.sceneTerrainModelFor, t.sceneTerrainFrame, t.sceneTerrainUniforms, 36, (v: any, f: number) => (Number.isFinite(Number(v)) ? Number(v) : f),
    () => {}, t.sceneTerrainGPUModel, t.sceneTerrainVertexWGSL,
  ]);
  const gpuShadow = shadows.gpu(gpuRes, {
    device: gpu.device, environment: { terrain: ir }, camera: { x: 64, y: 40, z: 32, fov: 60 }, height: 720,
    shadowLayout: {}, create: (_d: any, _k: string, desc: any) => desc, require: (p: any) => p,
  });
  assert.ok(gpuShadow, "WebGPU shadow caster returned");
  const shadowPass = makeFakeGPUPass();
  gpuShadow.draw(shadowPass.pass, {}, 0);
  assert.equal(shadowPass.draws.length, 2, "WebGPU shadow draws both tiles");

  t.sceneTerrainGPUDispose(gpuRes);
  assert.equal(gpuRes.tiles.size, 0, "GPU dispose clears all cached tiles");

  // WebGL2 multi-tile draw + shadow + dispose.
  const gl = makeFakeGL();
  const glRes: any = {};
  const glOpts = {
    environment: { terrain: ir }, camera: { x: 64, y: 40, z: 32, fov: 60 }, viewProj: null, height: 720, time: 0,
    fragment: () => "uniform sampler2D u_transmissionScene;\nuniform sampler2D u_thicknessMap;\nvoid main() {\n    vec3 V = normalize(u_cameraPosition - v_worldPosition);\n}",
  };
  assert.equal(t.sceneTerrainGLDraw(glRes, gl, glOpts), "ready");
  assert.equal(gl.draws.length, 2, "WebGL2 draws both resident tiles");
  assert.equal(glRes.count, gl.draws[0].instanceCount + gl.draws[1].instanceCount, "WebGL2 patch count aggregated");

  const glShadows = t.sceneTerrainShadows([
    () => {}, t.sceneTerrainGLModel, () => ({}), "", 2,
    t.sceneTerrainModelFor, t.sceneTerrainFrame,
    t.sceneTerrainUniforms, 36, (v: any, f: number) => (Number.isFinite(Number(v)) ? Number(v) : f),
    () => {}, t.sceneTerrainGPUModel, t.sceneTerrainVertexWGSL,
  ]);
  const glShadow = glShadows.gl(glRes, gl, { environment: { terrain: ir }, camera: { x: 64, y: 40, z: 32, fov: 60 }, height: 720 });
  assert.ok(glShadow, "WebGL2 shadow caster returned");
  const drawsBefore = gl.draws.length;
  glShadow.draw(new Float32Array(16));
  assert.equal(gl.draws.length - drawsBefore, 2, "WebGL2 shadow draws both tiles");

  t.sceneTerrainGLDispose(glRes);
  assert.equal(glRes.tiles.size, 0, "GL dispose clears all cached tiles");
});

test("multi-tile terrain reports pending until lazy terrain-tiles chunk loads and built mount gates it on non-empty tiles", () => {
  const { t } = runtime({
    GPUTextureUsage: { TEXTURE_BINDING: 4, COPY_DST: 2 },
    GPUBufferUsage: { INDEX: 1, COPY_DST: 2, VERTEX: 4, UNIFORM: 8, STORAGE: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
  }, false);
  const ir = { tiles: [makeTileIR("a", 0, 0, 64, new Array(25).fill(1000))], tileLoadRadius: 512, layers: [], pixelError: 1, triplanarSlope: 35 };
  const gpu = makeFakeGPUDevice();
  assert.equal(t.sceneTerrainGPUDraw({}, makeFakeGPUPass().pass, { device: gpu.device, environment: { terrain: ir }, camera: { x: 0, y: 10, z: 0 }, time: 0 }), "pending");
  assert.equal(t.sceneTerrainGLDraw({}, makeFakeGL(), { environment: { terrain: ir }, camera: { x: 0, y: 10, z: 0 }, height: 720, time: 0 }), "pending");
  const { readBuilt } = createRequire(import.meta.url)("./built-runtime.ts");
  const builtMount = readBuilt("bootstrap-feature-scene3d.js");
  assert.match(builtMount, /"terrain-tiles","gosxScene3dTerrainTilesUrl"/);
  assert.match(builtMount, /Array\.isArray\([^)]*\.terrain\?\.tiles\)&&[^)]*\.tiles\.length>0/);
});
