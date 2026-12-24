import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript/lib/typescript.js");
const { createContext } = require("./runtime-test-harness.ts");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(__dirname, "testdata", "selena-surface");

function transpile(source: string) {
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

function rendererContext(backend: "webgpu" | "webgl") {
  const env = createContext({});
  for (const file of [
    "10-runtime-primitives.ts",
    "10-runtime-scene-utils.ts",
    "11-scene-math.ts",
    "13-scene-material.ts",
    "16c1-scene-detail.ts",
    "16c2-scene-selena-lighting.ts",
  ]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "bootstrap-src", file), "utf8"), env.context);
  }
  const core = fs.readFileSync(path.join(__dirname, "bootstrap-src", "10-runtime-scene-core.ts"), "utf8");
  vm.runInContext(core.slice(0, core.indexOf("// Scene3D shared API")), env.context);
  vm.runInContext(transpile(readSceneRendererBackendSrc(backend)), env.context);
  return env.context;
}

function terrainRuntime() {
  const read = (name: string) => fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", name), "utf8");
  const code = ["terrain.ts", "terrain-wgsl.ts", "terrain-glsl.ts"].map((name) => transpile(read(name))).join("\n");
  const context = vm.createContext({
    window: {},
    atob,
    Math,
    Float32Array,
    Float64Array,
    Uint8Array,
    Uint16Array,
    Number,
    Array,
    Object,
    String,
    JSON,
    Error,
    performance,
  });
  vm.runInContext(
    code +
      `\nglobalThis.t = { sceneTerrainVertexWGSL, sceneTerrainFragmentWGSL, sceneTerrainStageConstants, sceneTerrainGPUPipeline };`,
    context,
  );
  return context.t;
}

function makeV3Material(overrides = {}) {
  const layout = JSON.parse(fs.readFileSync(path.join(fixtureDir, "rock.layout.json"), "utf8"));
  const wgsl = fs.readFileSync(path.join(fixtureDir, "rock.wgsl"), "utf8");
  const glsl = fs.readFileSync(path.join(fixtureDir, "rock.glsl"), "utf8");
  layout.surface = Object.assign({}, layout.surface, {
    abi: "selena.surface.v3",
    version: 3,
    outputs: ["sheenColor", "anisotropy"],
    overrides: [
      { name: "USE_DETAIL", type: "bool", default: 0, value: 1, stage: "fragment" },
      { name: "ROUGH_BIAS", type: "f32", default: 0.1, value: 0.25, stage: "fragment", id: 12 },
      { name: "WAVE_AMP", type: "f32", default: 0.5, value: 0.75, stage: "vertex" },
    ],
    stageConstants: {
      fragment: { USE_DETAIL: 1, "12": 0.25 },
      vertex: { WAVE_AMP: 0.75 },
    },
  });
  return Object.assign(
    {
      kind: "custom",
      shaderBackend: "selena",
      shaderLayout: layout,
      customFragment: glsl,
      customFragmentWGSL: wgsl,
      customVertex: "vec3 selenaDisplace(vec3 pos, vec3 normal, vec2 uv, float time) { return pos; }",
      customVertexWGSL: "fn selenaDisplace(pos: vec3<f32>, normal: vec3<f32>, uv: vec2<f32>, time: f32) -> vec3<f32> { return pos * WAVE_AMP; }",
      customUniforms: { albedo: "/rock.png", tint: [1, 1, 1], roughness: 0.5 },
    },
    overrides,
  );
}

test("ABI v3 structured composition markers compose cleanly on WebGPU and WebGL2 without legacy regexes", () => {
  const wgpu = rendererContext("webgpu");
  const mat = makeV3Material();
  const structuredWGSL = [
    "var<private> gosxSpecularRadiance: vec3f;",
    "/* @selena:frag:overrides */",
    "/* @selena:frag:decls */",
    "fn gosxPBRColor(in: VertexOutput) -> vec4f {",
    "/* @selena:frag:material:begin */",
    "    var albedo = material.albedo;",
    "/* @selena:frag:material:end */",
    "    if (material.unlit != 0u) { return vec4f(albedo, 1.0); }",
    "/* @selena:frag:normal:begin */",
    "    var N = normalize(in.normal);",
    "/* @selena:frag:normal:end */",
    "    let V = normalize(frame.cameraPos - in.worldPos);",
    "    return vec4f(albedo, 1.0);",
    "}",
  ].join("\n");
  const composedWGSL = wgpu.sceneWebGPUSelenaSurfaceFragment(structuredWGSL, mat);
  assert.match(composedWGSL, /override USE_DETAIL: bool = false;/);
  assert.match(composedWGSL, /@id\(12\) override ROUGH_BIAS: f32 = 0\.1;/);
  assert.match(composedWGSL, /let gosxS = selenaSurface\(/);
  assert.match(composedWGSL, /var N = normalize\(gosxS\.normal\);/);
  assert.ok(!composedWGSL.includes("@selena:frag:"));

  const structuredVertWGSL = [
    "/* @selena:vert:overrides */",
    "/* @selena:vert:decls */",
    "@vertex fn vertexMain(in: VertexInput) -> VertexOutput {",
    "    var out: VertexOutput;",
    "/* @selena:vert:displace:begin */",
    "/* @selena:vert:displace:end */",
    "    out.worldPos = (objectModel * vec4f(in.position, 1.0)).xyz;",
    "    out.normal = in.normal;",
    "    out.uv = in.uv;",
    "    return out;",
    "}",
  ].join("\n");
  const composedVertWGSL = wgpu.sceneWebGPUSelenaSurfaceVertex(structuredVertWGSL, mat);
  assert.match(composedVertWGSL, /override WAVE_AMP: f32 = 0\.5;/);
  assert.match(composedVertWGSL, /gosxPos = selenaDisplace\(gosxPos, gosxNorm, gosxUV/);
  assert.match(composedVertWGSL, /vec4f\(gosxPos, 1\.0\)/);
  assert.ok(!composedVertWGSL.includes("@selena:vert:"));

  const wgl = rendererContext("webgl");
  const structuredGLSL = [
    "/* @selena:frag:decls */",
    "void main() {",
    "/* @selena:frag:material:begin */",
    "    vec3 albedo = u_albedo;",
    "/* @selena:frag:material:end */",
    "    if (u_unlit) { return; }",
    "/* @selena:frag:normal:begin */",
    "    vec3 N = normalize(v_normal);",
    "/* @selena:frag:normal:end */",
    "    vec3 V = normalize(u_cameraPosition - v_worldPosition);",
    "}",
  ].join("\n");
  const composedGLSL = wgl.sceneWebGLSelenaSurfaceFragment(structuredGLSL, mat);
  assert.match(composedGLSL, /SelenaSurface gosxS = selenaSurface\(/);
  assert.match(composedGLSL, /vec3 N = normalize\(gosxS\.normal\);/);
  assert.ok(!composedGLSL.includes("@selena:frag:"));

  // Malformed region markers throw explicitly instead of silently corrupting.
  assert.throws(
    () => wgpu.sceneWebGPUSelenaSurfaceFragment("/* @selena:frag:material:begin */", mat),
    /malformed Selena v3 region markers/,
  );
});

test("WebGPU surface variant exposes GPUProgrammableStage.constants and shares GPUShaderModule across specializations", () => {
  const wgpu = rendererContext("webgpu");
  wgpu.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
  let shaderModulesCreated = 0;
  const device = checkGPUBindings({
    createBuffer: (d: object) => ({ d, destroy() {} }),
    createBindGroupLayout: (d: object) => ({ d }),
    createPipelineLayout: (d: object) => ({ d }),
    createShaderModule: (d: object) => {
      shaderModulesCreated++;
      return { d };
    },
    createBindGroup: (d: object) => ({ d }),
  });
  const resources = wgpu.sceneWebGPUSelenaSurfaceResources();
  const baseFrag = vm.runInContext("WGSL_PBR_FRAGMENT", wgpu);
  const baseVert = vm.runInContext("WGSL_PBR_VERTEX", wgpu);
  const baseInst = vm.runInContext("WGSL_PBR_INSTANCED_VERTEX", wgpu);

  const matA = makeV3Material();
  const matB = makeV3Material({ overrideConstants: { USE_DETAIL: false, ROUGH_BIAS: 0.9 } });

  const varA = wgpu.sceneWebGPUSelenaSurfaceVariant(device, resources, matA, "frame", "material", baseFrag, baseVert, baseInst);
  const varB = wgpu.sceneWebGPUSelenaSurfaceVariant(device, resources, matB, "frame", "material", baseFrag, baseVert, baseInst);

  const clone = (v: object) => JSON.parse(JSON.stringify(v));
  assert.notEqual(varA, varB, "distinct specialization constants yield distinct variants");
  assert.deepEqual(clone(varA.constants), { fragment: { USE_DETAIL: 1, "12": 0.25 }, vertex: { WAVE_AMP: 0.75 } });
  assert.deepEqual(clone(varB.constants), { fragment: { USE_DETAIL: 0, "12": 0.9 }, vertex: { WAVE_AMP: 0.75 } });

  const stageA = varA.stageOptions("fragment", "fragmentMain");
  assert.deepEqual(clone(stageA.constants), { USE_DETAIL: 1, "12": 0.25 });
  assert.equal(stageA.module, varB.stageOptions("fragment", "fragmentMain").module, "identical WGSL reuses cached GPUShaderModule");
  assert.equal(shaderModulesCreated, 4, "modules created once (frag, vert, inst, cull) and reused for varB");
});

test("terrain-wgsl supports ABI v3 structured markers, override constants, and GPUProgrammableStage.constants", () => {
  const t = terrainRuntime();
  const structuredPBR = [
    "/* @selena:frag:overrides */",
    "/* @selena:frag:decls */",
    "fn gosxPBRColor(in: VertexOutput) -> vec4f {",
    "/* @selena:frag:derivatives */",
    "    var albedo = vec3f(1.0);",
    "/* @selena:frag:surface-override */",
    "    let V = normalize(frame.cameraPos - in.worldPos);",
    "    return vec4f(albedo, 1.0);",
    "}",
    "@fragment fn fragmentMain(in: VertexOutput) -> @location(0) vec4f { return gosxPBRColor(in); }",
  ].join("\n");
  const frag = t.sceneTerrainFragmentWGSL(structuredPBR);
  assert.match(frag, /override TERRAIN_LAYER_LIMIT: u32 = 4u;/);
  assert.match(frag, /override TERRAIN_TRIPLANAR_ENABLED: u32 = 1u;/);
  assert.match(frag, /terrainSurfaceAt\(in, terrainDx/);
  assert.ok(!frag.includes("@selena:frag:"));

  const vert = t.sceneTerrainVertexWGSL("struct FrameUniforms { cameraPos: vec3f };");
  assert.match(vert, /override TERRAIN_LOD_TINT_FORCE: u32 = 0u;/);

  const descriptors: Record<"vertex" | "fragment", { constants: object }>[] = [];
  const res = {
    pipelines: new Map(),
    layout: "terrain-bgl",
  };
  const device = {
    createShaderModule: (d: object) => ({ d }),
    createPipelineLayout: (d: object) => ({ d }),
    createRenderPipeline: (d: (typeof descriptors)[number]) => {
      descriptors.push(d);
      return d;
    },
  };
  t.sceneTerrainGPUPipeline(res, {
    device,
    format: "bgra8unorm",
    samples: 1,
    specular: false,
    lodTint: true,
    frameStructs: "struct FrameUniforms { cameraPos: vec3f };",
    fragment: structuredPBR,
    frameLayout: "frame-bgl",
    materialLayout: "mat-bgl",
    environment: { terrain: { layers: [{}, {}], triplanarSlope: 90 } },
  });
  assert.equal(descriptors.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(descriptors[0].vertex.constants)), { TERRAIN_LOD_TINT_FORCE: 1 });
  assert.deepEqual(JSON.parse(JSON.stringify(descriptors[0].fragment.constants)), { TERRAIN_LAYER_LIMIT: 2, TERRAIN_TRIPLANAR_ENABLED: 0 });
});

// The scene records that a hot swap sends back to the mount, as far as the tests read them.
type UniformValues = Record<string, number>;
interface ComputeGraph { id: string; module: { sha256?: string; [part: string]: unknown }; params: UniformValues }
interface SwapData {
  customUniforms: UniformValues;
  computeGraphs: ComputeGraph[];
  computeParticles: { renderFragment: string; renderFragmentWGSL: string; renderUniforms: UniformValues }[];
  instancedGLBMeshes: {
    customFragment: string; customFragmentWGSL: string; customUniforms: UniformValues;
    shaderLayout: { surfaceTextures: { uri: string }[] };
  }[];
  waterSystems: { simulationWGSL: string }[];
}
interface SwapCommand { kind: number; data: SwapData }
interface Dispatched { target: unknown; commands: SwapCommand[] }
interface SwapWindow {
  location?: { reload(): void };
  __gosx: { scene3d: { dispatchCommands(target: unknown, commands: SwapCommand[]): Promise<void> } };
  __gosxDevEvents: { addEventListener(name: string, listener: (event: { data: string }) => void): void };
  __gosx_dev_selena_swap?(swap: { source: string; materials: object[] }): number;
  __gosx_dev_elio_patch_uniforms?(patch: { material: string; params: UniformValues }): number;
}

test("dev selenaSwapScript patches computeParticles and instancedGLBMeshes in-place without reload", () => {
  const script = fs.readFileSync(path.join(__dirname, "../../dev/inject/selena_swap.js"), "utf8");
  let reloads = 0;
  const dispatched: Dispatched[] = [];
  const mount = {
    __gosxScene3DState: {
      objects: new Map(),
      points: [],
      computeParticles: [
        {
          id: "sparks",
          renderShaderBackend: "selena",
          renderShaderLayout: { material: "Lava", uniformBlock: { fields: [{ name: "heat" }] } },
          renderUniforms: { heat: 9.5 },
          renderFragment: "old-gl",
          renderFragmentWGSL: "old-wgsl",
        },
      ],
      instancedGLBMeshes: [
        {
          id: "rocks",
          src: "/rock.glb",
          shaderBackend: "selena",
          shaderLayout: {
            material: "Lava",
            surface: { abi: "selena.surface.v3" },
            surfaceTextures: [{ name: "albedo", uri: "/rock.png", colorSpace: "srgb" }],
            uniformBlock: { fields: [{ name: "heat" }, { name: "glow" }] },
          },
          customUniforms: { heat: 4.2 },
          customFragment: "old-glb-gl",
          customFragmentWGSL: "old-glb-wgsl",
        },
      ],
      waterSystems: [{ id: "pond" }],
    },
  };
  const window: SwapWindow = {
    location: { reload() { reloads++; } },
    __gosx: { scene3d: { dispatchCommands(target, commands) { dispatched.push({ target, commands }); return Promise.resolve(); } } },
    __gosxDevEvents: { addEventListener() {} },
  };
  const ctx = vm.createContext({ window, document: { querySelectorAll: () => [mount] }, console: { debug() {}, error() {} }, JSON, EventSource: function () {} });
  vm.runInContext(script, ctx);

  const count = window.__gosx_dev_selena_swap!({
    source: "materials/lava.sel",
    materials: [
      {
        material: "Lava",
        customVertex: "v2",
        customFragment: "f2",
        customVertexWGSL: "wv2",
        customFragmentWGSL: "wf2",
        shaderLayout: {
          material: "Lava",
          surface: { abi: "selena.surface.v3" },
          surfaceTextures: [{ name: "albedo", uri: "", colorSpace: "srgb" }],
          uniformBlock: {
            fields: [{ name: "heat" }, { name: "glow" }],
            defaults: [{ name: "heat", values: [1.0] }, { name: "glow", values: [0.35] }],
          },
        },
      },
    ],
  });

  assert.equal(reloads, 0, "selenaSwapScript must never reload the page");
  assert.equal(count, 2, "patched computeParticles + instancedGLBMeshes");
  assert.equal(dispatched.length, 1);
  const kinds = dispatched[0].commands.map((c) => c.kind);
  assert.deepEqual(Array.from(kinds), [6, 11]);
  const cpPatched = dispatched[0].commands[0].data.computeParticles[0];
  assert.equal(cpPatched.renderFragment, "f2");
  assert.equal(cpPatched.renderFragmentWGSL, "wf2");
  assert.equal(cpPatched.renderUniforms.heat, 9.5, "existing computeParticles uniform preserved");
  assert.equal(cpPatched.renderUniforms.glow, 0.35, "new uniform default merged");
  assert.deepEqual(JSON.parse(JSON.stringify(dispatched[0].commands[0].data.waterSystems)), [{ id: "pond" }]);

  const glbPatched = dispatched[0].commands[1].data.instancedGLBMeshes[0];
  assert.equal(glbPatched.customFragment, "f2");
  assert.equal(glbPatched.customFragmentWGSL, "wf2");
  assert.equal(glbPatched.customUniforms.heat, 4.2, "existing instancedGLBMeshes uniform preserved");
  assert.equal(glbPatched.customUniforms.glow, 0.35, "new uniform default merged");
  assert.equal(glbPatched.shaderLayout.surfaceTextures[0].uri, "/rock.png", "surface texture URI preserved");
});

test("dev elioSwapScript hot-swaps computeGraphs/computeParticles/waterSystems and live-patches uniforms", () => {
  const script = fs.readFileSync(path.join(__dirname, "../../dev/inject/elio_swap.js"), "utf8");
  const listeners: Record<string, (event: { data: string }) => void> = {};
  const dispatched: Dispatched[] = [];
  const origModule = { name: "ocean", kernels: { step: { wgsl: "old" } }, graphs: {} };
  const mount: { __gosxScene3DState: { computeGraphs: ComputeGraph[]; [records: string]: unknown } } = {
    __gosxScene3DState: {
      objects: new Map([["rock", { id: "rock", shaderLayout: { material: "Lava" }, customUniforms: { gain: 1 } }]]),
      points: [],
      computeGraphs: [{ id: "ocean-sim", module: origModule, params: { windSpeed: 15 } }],
      computeParticles: [{ id: "sparks", computeBackend: "elio", computeWGSL: "old-cp", renderUniforms: { drag: 0.2 } }],
      waterSystems: [{ id: "pond", computeBackend: "elio", computeSource: "water/sim.elio", simulationWGSL: "old-sim" }],
    },
  };
  const window: SwapWindow = {
    __gosx: { scene3d: { dispatchCommands(target, commands) { dispatched.push({ target, commands }); return Promise.resolve(); } } },
    __gosxDevEvents: { addEventListener(name, fn) { listeners[name] = fn; } },
  };
  const ctx = vm.createContext({ window, document: { querySelectorAll: () => [mount] }, console: { debug() {}, error() {} }, JSON, EventSource: function () {} });
  vm.runInContext(script, ctx);

  listeners.elio({
    data: JSON.stringify({
      source: "water/sim.elio",
      graphId: "ocean-sim",
      sha256: "v2hash",
      module: { kernels: { step: { wgsl: "new" } }, graphs: { "webgpu/high": {} } },
      kernels: { simulationWGSL: "new-water-sim" },
      params: { windSpeed: 5, foam: 0.8 },
    }),
  });
  assert.equal(dispatched.length, 1);
  const cmd1 = dispatched[0].commands[0];
  assert.equal(cmd1.kind, 6);
  assert.notEqual(cmd1.data.computeGraphs[0].module, origModule, "module identity changes so elio-graph rebuilds runner");
  assert.equal(cmd1.data.computeGraphs[0].module.sha256, "v2hash");
  assert.equal(cmd1.data.computeGraphs[0].params.windSpeed, 15, "live windSpeed preserved");
  assert.equal(cmd1.data.computeGraphs[0].params.foam, 0.8, "new param default merged");
  assert.equal(cmd1.data.waterSystems[0].simulationWGSL, "new-water-sim");

  // Update mount state as applySceneParticlesCommand would, then live-patch uniforms.
  mount.__gosxScene3DState.computeGraphs = cmd1.data.computeGraphs;
  const swappedModule = mount.__gosxScene3DState.computeGraphs[0].module;
  listeners["elio-uniforms"]({
    data: JSON.stringify({
      graphId: "ocean-sim",
      material: "Lava",
      params: { windSpeed: 22.5 },
    }),
  });
  assert.equal(dispatched.length, 2);
  const patchCmds = dispatched[1].commands;
  assert.equal(patchCmds[0].kind, 6);
  assert.equal(patchCmds[0].data.computeGraphs[0].module, swappedModule, "uniform live-patch keeps module identity without rebuilding pipelines");
  assert.equal(patchCmds[0].data.computeGraphs[0].params.windSpeed, 22.5);
  assert.equal(patchCmds[1].kind, 3);
  assert.equal(patchCmds[1].data.customUniforms.windSpeed, 22.5);
  assert.equal(patchCmds[1].data.customUniforms.gain, 1);
});

test("dev elio material-only uniform patch does not touch graphs or particles", () => {
  const script = fs.readFileSync(path.join(__dirname, "../../dev/inject/elio_swap.js"), "utf8");
  const dispatched: Dispatched[] = [];
  const mount = {
    __gosxScene3DState: {
      objects: new Map([["rock", { id: "rock", shaderLayout: { material: "paint" }, customUniforms: { gain: 1 } }]]),
      points: [],
      computeGraphs: [{ id: "wind", module: { name: "wind" }, params: { gain: 1 } }],
      computeParticles: [{ id: "embers", computeBackend: "elio", renderUniforms: { gain: 1 } }],
      waterSystems: [],
      postEffects: [],
    },
  };
  const window: SwapWindow = {
    __gosx: { scene3d: { dispatchCommands(target, commands) { dispatched.push({ target, commands }); return Promise.resolve(); } } },
    __gosxDevEvents: { addEventListener() {} },
  };
  const ctx = vm.createContext({ window, document: { querySelectorAll: () => [mount] }, console: { debug() {}, error() {} }, JSON, EventSource: function () {} });
  vm.runInContext(script, ctx);
  const patched = window.__gosx_dev_elio_patch_uniforms!({ material: "paint", params: { gain: 3 } });
  assert.equal(patched, 1, "only the matching material object is patched");
  assert.equal(dispatched.length, 1);
  const commands = dispatched[0].commands;
  assert.equal(commands.length, 1, "no kind:6 graph/particle command for a material-only patch");
  assert.equal(commands[0].kind, 3);
  assert.equal(commands[0].data.customUniforms.gain, 3);
});
