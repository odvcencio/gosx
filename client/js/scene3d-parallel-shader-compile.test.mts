import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import { readBuilt } from "./built-runtime.mts";
import type { FakeElement, FakeProgram, FakeWebGLContext as FakeWebGLContextInstance, SceneBundleRecord, SceneMeshObject, WebGLSceneRenderer } from "./runtime-test-harness.ts";
type TestContext = import("node:test").TestContext;
type VMContext = import("node:vm").Context;
const require = createRequire(import.meta.url);
const requireRuntime = createRequire(new URL("../runtime/package.json", import.meta.url));
const ts = requireRuntime("typescript");
function runSource(source: string, context: VMContext) {
  return vm.runInContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
}
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const { FakeWebGLContext, createContext, installManualRAF, runScript, flushAsyncWork,
  bootstrapRuntimeSource, freshFeatureBundleSource, makePointsBundle, makeComputeParticleBundle,
} = require("./runtime-test-harness.ts");
const webglSource = readSceneRendererBackendSrc("webgl");

function sourceBetween(source: string, start: string, end: string) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `missing source range ${start} -> ${end}`);
  return source.slice(from, to);
}

const initialProgramSource = sourceBetween(
  webglSource,
  "const scenePBRInitialPrograms",
  "function scenePBRCompileShader",
);
const baseFactorySource = sourceBetween(
  webglSource,
  "function createScenePBRProgram",
  "function sceneSelenaMaterialLayout",
);
const instancedFactorySource = sourceBetween(
  webglSource,
  "function createScenePBRInstancedProgram",
  "// Initial WebGL2 programs",
);
const contextSource = sourceBetween(
  webglSource,
  "var scenePBRPostCanvasAntialiasFallback",
  "// Try to create a PBR renderer",
);
const canvasAntialiasStateSource = sourceBetween(webglSource,
  "var scenePBRPostCanvasAntialiasFallback", "function scenePBRCanvasAntialias");
const rendererFactorySource = sourceBetween(
  webglSource,
  "function createScenePBRRendererOrFallback",
  "if (typeof window !== \"undefined\")",
);

interface HarnessShader { kind: "shader"; id: number; type: GLenum }
interface HarnessProgram { kind: "program"; id: number }
interface HarnessLocation { program: HarnessProgram; name: string }
interface ProgramGL {
  [member: string]: unknown; // the tests add the draw calls by name
  VERTEX_SHADER: GLenum; FRAGMENT_SHADER: GLenum; LINK_STATUS: GLenum; COMPILE_STATUS: GLenum;
  createShader(type: GLenum): HarnessShader;
  shaderSource(shader: HarnessShader, source: string): void;
  compileShader(shader: HarnessShader): void;
  deleteShader(shader: HarnessShader): void;
  getShaderParameter(shader: HarnessShader, parameter: GLenum): boolean;
  createProgram(): HarnessProgram;
  attachShader(program: HarnessProgram, shader: HarnessShader): void;
  linkProgram(program: HarnessProgram): void;
  deleteProgram(program: HarnessProgram): void;
  getProgramParameter(program: HarnessProgram, parameter: GLenum): boolean;
  getExtension(name: string): object | null;
  getAttribLocation(program: HarnessProgram, name: string): GLint;
  getUniformLocation(program: HarnessProgram, name: string): HarnessLocation;
}
// The calls that a test looks for. Shaders and programs are recorded by id, the added draw calls with what they were given.
interface HarnessCalls {
  createShader: [shader: number]; deleteShader: [shader: number]; shaderSource: [shader: number, source: string];
  getShaderParameter: [shader: number, parameter: GLenum];
  createProgram: [program: number]; linkProgram: [program: number]; deleteProgram: [program: number];
  getProgramParameter: [program: number, parameter: GLenum];
  getAttribLocation: [program: number, name: string]; getUniformLocation: [program: number, name: string];
  syncCompile: [type: GLenum]; syncLink: []; programReadyEvent: [type: string, bubbles: boolean];
  useProgram: [program: HarnessProgram | null]; uniform1f: [location: HarnessLocation | null, value: number];
  uniformMatrix4fv: [location: HarnessLocation | null, transpose: boolean, value: Float32Array]; drawArrays: [mode: GLenum, first: number, count: number];
}
type ShaderHarness = ReturnType<typeof shaderHarness>;

function shaderHarness({ extension = true, linkOK = true, scheduler = false } = {}) {
  let sequence = 0;
  let complete = false;
  let current = true;
  const calls: Array<[name: string, ...args: unknown[]]> = [];
  const scheduled = new Map<number, () => void>();
  let scheduleID = 0;
  const completionStatus = 91;
  const gl: ProgramGL = {
    canvas: { dispatchEvent(event: Event) { calls.push(["programReadyEvent", event.type, event.bubbles]); } },
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    LINK_STATUS: 3,
    COMPILE_STATUS: 4,
    createShader(type) {
      const shader: HarnessShader = { kind: "shader", id: ++sequence, type };
      calls.push(["createShader", shader.id]);
      return shader;
    },
    shaderSource(shader, source) { calls.push(["shaderSource", shader.id, source]); },
    compileShader(shader) { calls.push(["compileShader", shader.id]); },
    createProgram() {
      const program: HarnessProgram = { kind: "program", id: ++sequence };
      calls.push(["createProgram", program.id]);
      return program;
    },
    attachShader(program, shader) { calls.push(["attachShader", program.id, shader.id]); },
    linkProgram(program) { calls.push(["linkProgram", program.id]); },
    getProgramParameter(program, parameter) {
      calls.push(["getProgramParameter", program.id, parameter]);
      if (parameter === completionStatus) return complete;
      if (parameter === this.LINK_STATUS) return linkOK;
      throw new Error(`unexpected program parameter ${parameter}`);
    },
    getShaderParameter(shader, parameter) {
      calls.push(["getShaderParameter", shader.id, parameter]);
      return parameter === this.COMPILE_STATUS;
    },
    getProgramInfoLog() { return "link failed"; },
    getShaderInfoLog() { return "compile failed"; },
    deleteProgram(program) { calls.push(["deleteProgram", program.id]); },
    deleteShader(shader) { calls.push(["deleteShader", shader.id]); },
    getExtension(name) {
      calls.push(["getExtension", name]);
      return extension ? { COMPLETION_STATUS_KHR: completionStatus } : null;
    },
    isContextLost() { return false; },
    getAttribLocation(program, name) {
      calls.push(["getAttribLocation", program.id, name]);
      return 1;
    },
    getUniformLocation(program, name) {
      calls.push(["getUniformLocation", program.id, name]);
      return { program, name };
    },
  };
  const context: VMContext = vm.createContext({
    console,
    WeakMap,
    Promise,
    Date,
    Event,
    SCENE_PBR_VERTEX_SOURCE: "base vertex",
    SCENE_PBR_CROWD_VERTEX_SOURCE: "crowd vertex",
    SCENE_PBR_INSTANCED_VERTEX_SOURCE: "instanced vertex",
    SCENE_PBR_FRAGMENT_SOURCE: "fragment",
    scenePBRFragmentSourceForContext: (_gl: object, source: string) => source,
    scenePBRCacheBaseUniforms: (targetGL: ProgramGL, program: HarnessProgram) => ({ model: targetGL.getUniformLocation(program, "u_model") }),
    requestAnimationFrame(callback: () => void) {
      const id = ++scheduleID;
      scheduled.set(id, callback);
      return id;
    },
    cancelAnimationFrame(id: number) { scheduled.delete(id); },
    setTimeout(callback: () => void) {
      const id = ++scheduleID;
      scheduled.set(id, callback);
      return id;
    },
    clearTimeout(id: number) { scheduled.delete(id); },
  });
  runSource(sourceBetween(webglSource, "function scenePBRProgramLocations", "function scenePBRCompileShader"), context);
  runSource(sourceBetween(webglSource, "function sceneWebGLNow", "// One elapsed query covers"), context);
  runSource(initialProgramSource, context);
  runSource(canvasAntialiasStateSource, context);
  runSource(baseFactorySource, context);
  runSource(instancedFactorySource, context);
  if (scheduler) {
    runSource(sourceBetween(webglSource, "function scenePBRCompileShader", "// --- Light Uniform Upload"), context);
  } else {
  context.scenePBRCompileShader = (targetGL: ProgramGL, type: GLenum) => {
    calls.push(["syncCompile", type]);
    return targetGL.createShader(type);
  };
  context.scenePBRLinkProgram = (targetGL: ProgramGL) => {
    calls.push(["syncLink"]);
    return targetGL.createProgram();
  };
  }
  return {
    context,
    gl,
    calls,
    setComplete(value: boolean) { complete = value; },
    setCurrent(value: boolean) { current = value; },
    isCurrent() { return current; },
    flushScheduled() {
      const first = scheduled.entries().next().value;
      assert.ok(first, "expected a scheduled poll");
      scheduled.delete(first[0]);
      first[1]();
    },
  };
}

function callsNamed<Name extends keyof HarnessCalls>(harness: ShaderHarness, name: Name) {
  return harness.calls.filter((call): call is [name: Name, ...args: HarnessCalls[Name]] => call[0] === name);
}

function parallelRendererHarness(extension = true, compiled = false) {
  let complete = false;
  const env = createContext({ enableWebGL2: true, disableCanvas2D: true });
  env.context.WebGL2RenderingContext = FakeWebGLContext;
  const raf = installManualRAF(env.context);
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  for (const name of ["scene3d", "scene3d-compute", "scene3d-webgl", "scene3d-webgl-ocean"]) {
    const source = compiled
      ? readBuilt(`bootstrap-feature-${name}.js`)
      : freshFeatureBundleSource(name);
    runScript(source, env.context, name + ".js");
  }
  const canvas = env.document.createElement("canvas");
  canvas.width = 320; canvas.height = 180;
  const gl = new FakeWebGLContext();
  gl.canvas = canvas;
  const getExtension = gl.getExtension.bind(gl);
  const getProgramParameter = gl.getProgramParameter.bind(gl);
  gl.getExtension = name => name === "KHR_parallel_shader_compile"
    ? (extension ? { COMPLETION_STATUS_KHR: 91 } : null) : getExtension(name);
  gl.getProgramParameter = (program, parameter) => parameter === 91 ? complete : getProgramParameter(program, parameter);
  const renderer: WebGLSceneRenderer = env.context.__gosx_scene3d_webgl_api.createScenePBRRendererOrFallback(gl, canvas, {});
  assert.ok(renderer);
  return { env, canvas, gl, renderer, raf, setComplete(value: boolean) { complete = value; } };
}

const gpuCreationOps = new Set(["createProgram", "createShader", "createTexture", "createFramebuffer", "createBuffer", "createVertexArray"]);
function gpuCreations(gl: FakeWebGLContextInstance) {
  return gl.ops.filter(op => gpuCreationOps.has(op[0])).length;
}

function synchronousPBRBundle(kind: string, Float32Array: Float32ArrayConstructor) {
  const bundle = makePointsBundle(null);
  bundle.points = [];
  const identity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const vertices: Record<string, Float32Array> = {
    positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new Float32Array(6),
  };
  const object: SceneMeshObject = {
    id: "synchronous-pbr", vertexOffset: 0, vertexCount: 3, materialIndex: 0,
    directVertices: true, retainedGeometry: true, vertices, modelMatrix: identity,
  };
  const material: SceneBundleRecord = { kind: "standard", color: "#ffffff", opacity: 1 };
  if (kind === "custom") {
    material.kind = "custom";
    material.customVertex = "float syncFactoryMarker = 0.125; position.x += syncFactoryMarker;";
  } else if (kind === "skinned") {
    vertices.joints = new Float32Array(12);
    vertices.weights = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
    object.skin = { jointMatrices: identity };
  } else {
    vertices.joints = new Float32Array(12);
    vertices.weights = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
    object._crowdMotion = {
      atlas: { id: "synchronous-atlas", width: 4, height: 1, data: identity },
      clipTable: { count: 1, data: new Float32Array([0, 1, 1, 1]) },
      record: new Float32Array([0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 1]), dirty: true,
    };
  }
  bundle.worldMeshPositions = vertices.positions;
  bundle.worldMeshNormals = vertices.normals;
  bundle.worldMeshColors = new Float32Array(12).fill(1);
  bundle.meshObjects = [object];
  bundle.materials = [material];
  return bundle;
}

for (const compiled of [false, true]) {
  for (const [kind, marker] of [
    ["custom", "syncFactoryMarker"],
    ["skinned", "u_jointMatrices[64]"],
    ["crowd-motion", "u_crowdClipTable"],
  ]) {
    test(`${compiled ? "release bundle" : "fresh source"} ${kind} PBR renders and disposes without parallel shader compilation`, t => {
      const h = parallelRendererHarness(false, compiled);
      t.after(() => h.renderer.dispose());
      if (kind === "crowd-motion") {
        Object.assign(h.gl, { MAX_TEXTURE_SIZE: 3379, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 35661, MAX_VERTEX_TEXTURE_IMAGE_UNITS: 35660, MAX_TEXTURE_IMAGE_UNITS: 34930 });
        const getParameter = h.gl.getParameter.bind(h.gl);
        const limits = new Map([[h.gl.MAX_TEXTURE_SIZE, 4096], [h.gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS, 32], [h.gl.MAX_VERTEX_TEXTURE_IMAGE_UNITS, 16], [h.gl.MAX_TEXTURE_IMAGE_UNITS, 16]]);
        h.gl.getParameter = parameter => limits.has(parameter) ? limits.get(parameter) : getParameter(parameter);
        h.gl.pixelStorei = (...args) => h.gl.ops.push(["pixelStorei", ...args]);
        h.gl.NO_ERROR = 0;
        h.gl.getError = () => h.gl.NO_ERROR;
      }
      const drawnPrograms: Array<FakeProgram | null> = [], deletedPrograms = new Set(), deletedShaders = new Set();
      for (const name of ["drawArrays", "drawElements", "drawArraysInstanced", "drawElementsInstanced"] as const) {
        const draw: (...args: number[]) => void = h.gl[name].bind(h.gl);
        h.gl[name] = (...args: number[]) => { drawnPrograms.push(h.gl._activeProgram); return draw(...args); };
      }
      const deleteProgram = h.gl.deleteProgram.bind(h.gl), deleteShader = h.gl.deleteShader.bind(h.gl);
      h.gl.deleteProgram = program => { deletedPrograms.add(program); deleteProgram(program); };
      h.gl.deleteShader = shader => { deletedShaders.add(shader); deleteShader(shader); };
      h.renderer.render(synchronousPBRBundle(kind, vm.runInContext("Float32Array", h.env.context)), { width: 320, height: 180 });
      const program = h.gl.programMatching(marker);
      assert.ok(program, "the mesh's PBR shader is compiled");
      assert.ok(drawnPrograms.includes(program), "the mesh draws with its compiled program");
      h.renderer.dispose();
      assert.ok(deletedPrograms.has(program), "disposal releases the mesh's program");
      assert.equal(program.attached.length, 2);
      for (const shader of program.attached) {
        assert.ok(deletedShaders.has(shader), "disposal releases each attached shader");
      }
    });
  }
}

for (const extension of [false, true]) {
  test(`release bundle renders and reuses resources after shader completion (parallel=${extension})`, t => {
    const h = parallelRendererHarness(extension, true);
    t.after(() => h.renderer.dispose());
    const bundle = makePointsBundle({ id: "release-point", count: 1, positions: [0, 0, 0] });
    const viewport = { width: 320, height: 180 };
    h.renderer.render(bundle, viewport);
    if (extension) {
      assert.equal(h.gl.ops.filter(op => /^(drawArrays|drawElements)$/.test(op[0])).length, 0);
    }
    h.setComplete(true);
    h.raf.flush(16);
    h.renderer.render(bundle, viewport);
    h.raf.flush(32);
    h.renderer.render(bundle, viewport);
    assert.ok(h.gl.ops.some(op => /^(drawArrays|drawElements)$/.test(op[0])), "the compiled shader queue reaches drawing");
    const initial = gpuCreations(h.gl);
    for (let frame = 0; frame < 3; frame++) {
      h.renderer.render(bundle, viewport);
      h.raf.flush(48 + frame * 16);
    }
    assert.equal(gpuCreations(h.gl), initial, "compiled caches and dynamic VBO slots retain their resources");
    h.renderer.dispose();
    assert.ok(h.gl.ops.some(op => op[0] === "deleteProgram"), "compiled program records release their shaders");
  });
}
for (const compiled of [false, true]) {
  test(`${compiled ? "release bundle" : "fresh source"} Selena meshes wait for compiled attribute metadata`, t => {
    const h = parallelRendererHarness(true, compiled);
    t.after(() => h.renderer.dispose());
    h.setComplete(true);
    h.raf.flush(16);
    let variantComplete = false;
    const getParameter = h.gl.getProgramParameter.bind(h.gl);
    h.gl.getProgramParameter = (program, parameter) => parameter === 91 && program!.attached.some(shader => shader.source!.includes("selenaVariantReadinessProbe"))
      ? variantComplete : getParameter(program, parameter);
    const getExtension = h.gl.getExtension.bind(h.gl);
    h.gl.getExtension = name => name === "EXT_color_buffer_float" ? {} : getExtension(name);
    h.gl.clearBufferfv = (...args) => h.gl.ops.push(["clearBufferfv", ...args]);
    h.gl.deleteRenderbuffer = (...args) => h.gl.ops.push(["deleteRenderbuffer", ...args]);
    const bundle = synchronousPBRBundle("custom", vm.runInContext("Float32Array", h.env.context));
    Object.assign(bundle.materials[0], {
      shaderBackend: "selena",
      customVertex: "in vec3 position; void main() { float selenaReadinessProbe = 0.125; gl_Position = vec4(position, 1.0); }",
      customFragment: "out vec4 fragColor; void main() { fragColor = vec4(1.0); }",
      specularFragmentGLSL: "layout(location=0) out vec4 fragColor; layout(location=1) out vec4 specularColor; void main() { float selenaVariantReadinessProbe = 0.125; fragColor = vec4(1.0); specularColor = vec4(selenaVariantReadinessProbe); }",
      shaderLayout: { attributes: [{ name: "position", type: "vec3" }], uniformBlock: { fields: [] } },
    });
    bundle.postEffects = [{ kind: "bloom", source: "specular", intensity: 0.1 }];
    const drawn: Array<FakeProgram | null> = [], draw = h.gl.drawArrays.bind(h.gl);
    h.gl.drawArrays = (...args) => { drawn.push(h.gl._activeProgram); return draw(...args); };
    const viewport = { width: 320, height: 180 };
    assert.doesNotThrow(() => h.renderer.render(bundle, viewport));
    h.raf.flush(24);
    assert.doesNotThrow(() => h.renderer.render(bundle, viewport));
    const program = h.gl.programMatching("selenaVariantReadinessProbe");
    assert.ok(program, "the authored material submits its shader");
    assert.ok(!drawn.includes(program), "the pending shader never reaches binding or drawing");
    h.raf.flush(32);
    assert.doesNotThrow(() => h.renderer.render(bundle, viewport));
    assert.ok(!drawn.includes(program), "cached pending metadata stays deferred");
    variantComplete = true;
    h.raf.flush(48);
    assert.doesNotThrow(() => h.renderer.render(bundle, viewport));
    assert.ok(drawn.includes(program), "the authored material draws after metadata initializes");
  });
}

test("detail meshes wait for parallel linking before uploading lights and drawing", t => {
  const h = parallelRendererHarness();
  t.after(() => h.renderer.dispose());
  h.setComplete(true);
  h.raf.flush(16);
  h.setComplete(false);
  const api = h.env.context.__gosx_scene3d_api;
  const objects = [{ id: "detail", kind: "mesh", color: "red", detail: { ground: { albedo: "/sand.png", scale: 3 } }, vertices: {
    count: 3, positions: [-1,-1,0,1,-1,0,0,1,0], normals: [0,0,1,0,0,1,0,0,1], uvs: [0,0,1,0,0.5,1],
  } }];
  const bundle = api.createSceneRenderBundle(64,64,"#000000",{x:0,y:0,z:5,fov:60,near:0.1,far:100},objects,[],[],[],[],{},0,[],[],[],[],[],0,false);
  const draws: Array<FakeProgram | null> = [], draw = h.gl.drawArrays.bind(h.gl);
  h.gl.drawArrays = (...args) => { draws.push(h.gl._activeProgram); return draw(...args); };
  assert.doesNotThrow(() => h.renderer.render(bundle, { width: 64, height: 64 }));
  h.setComplete(true);
  h.raf.flush(32);
  h.setComplete(false);
  assert.doesNotThrow(() => h.renderer.render(bundle, { width: 64, height: 64 }));
  const program = h.gl.programs.find(program => program.attached.some(shader => shader.source!.includes("DetailResult detailResult = detailApply")));
  assert.ok(program, "the detailed mesh submits its shader");
  assert.ok(!draws.includes(program), "an unfinished detail shader never draws");
  h.setComplete(true);
  h.raf.flush(48);
  assert.doesNotThrow(() => h.renderer.render(bundle, { width: 64, height: 64 }));
  assert.ok(draws.includes(program), "the mesh draws after the uniforms are initialized");
});

test("ocean locations and draws wait for parallel shader completion", t => {
  const h = parallelRendererHarness();
  t.after(() => h.renderer.dispose());
  h.setComplete(true);
  h.raf.flush(16);
  const bundle = makePointsBundle(null);
  bundle.points = [];
  h.renderer.render(bundle, {width:320,height:180});
  h.setComplete(false);
  const locations: string[] = [], draws: number[] = [];
  const getUniformLocation = h.gl.getUniformLocation.bind(h.gl), drawArrays = h.gl.drawArrays.bind(h.gl);
  h.gl.getUniformLocation = (program, name) => {
    if (program!.attached.some(shader => shader.source!.includes("u_ocean[35]"))) locations.push(name);
    return getUniformLocation(program, name);
  };
  h.gl.drawArrays = (mode, first, count) => {
    if (h.gl._activeProgram!.attached.some(shader => shader.source!.includes("u_ocean[35]"))) draws.push(count);
    drawArrays(mode, first, count);
  };
  bundle.environment.ocean = {level:0,waveHeight:0.8,extent:4000};
  h.renderer.render(bundle, {width:320,height:180});
  assert.deepEqual(locations, [], "pending ocean programs cannot query locations");
  assert.deepEqual(draws, [], "pending ocean programs cannot draw");
  h.setComplete(true);
  h.raf.flush(32);
  h.renderer.render(bundle, {width:320,height:180});
  assert.deepEqual(locations, ["u_viewProj", "u_ocean[0]", "u_bathymetry"]);
  assert.equal(draws.length, 1, "the completed ocean shader draws its grid");
  assert.ok(draws[0] > 3);
});

function cssPostRendererHarness(extension: boolean) {
  const h = parallelRendererHarness(extension);
  const bundle = makePointsBundle({ id: "css-point", count: 1, positions: [0, 0, 0] });
  const viewport = { width: 320, height: 180 };
  h.setComplete(true);
  h.raf.flush(16);
  h.renderer.render(bundle, viewport);
  h.raf.flush(32);
  h.renderer.render(bundle, viewport);
  const mount = h.env.document.createElement("div");
  mount.computedStyle = { "--scene-filter": "vignette(intensity 0.5)" };
  mount.__gosxScene3DCSSRevision = 1;
  mount.appendChild(h.canvas);
  h.gl.ops.length = 0;
  return { ...h, bundle, viewport };
}

test("CSS-only post programs prepare before readiness and skip pending draws", t => {
  const h = cssPostRendererHarness(true);
  t.after(() => h.renderer.dispose());
  h.setComplete(false);
  h.renderer.render(h.bundle, h.viewport);
  assert.ok(h.gl.ops.some(op => op[0] === "createProgram"), "CSS submits post programs before checking readiness");
  assert.equal(h.gl.ops.filter(op => /^(useProgram|drawArrays|drawElements|getUniformLocation|getAttribLocation|uniform)/.test(op[0])).length,
    0, "CSS post effects cannot draw or query locations before completion");
  h.setComplete(true);
  h.raf.flush(48);
  h.renderer.render(h.bundle, h.viewport);
  assert.ok(h.gl.ops.some(op => op[0] === "drawArrays" && op[1] === h.gl.TRIANGLE_STRIP));
});

for (const extension of [false, true]) {
  test(`CSS-only post resources are reused across frames (parallel=${extension})`, t => {
    const h = cssPostRendererHarness(extension);
    t.after(() => h.renderer.dispose());
    h.renderer.render(h.bundle, h.viewport);
    h.raf.flush(48);
    h.renderer.render(h.bundle, h.viewport);
    const initial = gpuCreations(h.gl);
    const perFrame = [];
    for (let frame = 0; frame < 3; frame++) {
      const before = gpuCreations(h.gl);
      h.renderer.render(h.bundle, h.viewport);
      h.raf.flush(64 + frame * 16);
      perFrame.push(gpuCreations(h.gl) - before);
    }
    t.diagnostic(`CSS post GPU resource creations: initial=${initial}, subsequent_frames=${perFrame.join(",")}`);
    assert.deepEqual(perFrame, [0, 0, 0], "completed CSS effects retain their programs, buffers, textures and framebuffers");
  });
}

// A scene mounted on a driver that links shaders in the background. Programs
// stay pending until `complete` is set.
async function mountWithBackgroundLinking(t: TestContext, programLinks: (sources: string) => boolean) {
  const driver = { complete: false };
  const contexts: Array<FakeWebGLContextInstance & { getFramebufferAttachmentParameter?(): GLenum }> = [];
  const env = createContext({ disableCanvas2D: true, createWebGL2Context() {
    const gl = new FakeWebGLContext();
    contexts.push(gl);
    const getExtension = gl.getExtension.bind(gl);
    const getProgramParameter = gl.getProgramParameter.bind(gl);
    gl.getExtension = name => name === "KHR_parallel_shader_compile" ? { COMPLETION_STATUS_KHR: 91 } : getExtension(name);
    gl.getProgramParameter = (program, parameter) => parameter === 91 ? driver.complete
      : (parameter === gl.LINK_STATUS && !programLinks(gl.programShaderSources(program)) ? false : getProgramParameter(program, parameter));
    return gl;
  } });
  env.context.WebGL2RenderingContext = FakeWebGLContext;
  env.context.Event = Event;
  const createElement = env.document.createElement.bind(env.document);
  env.document.createElement = tag => {
    const element = createElement(tag);
    if (tag === "canvas") {
      const dispatch = element.dispatchEvent.bind(element);
      element.dispatchEvent = event => {
        const result = dispatch(event);
        if (event.bubbles && element.parentNode) (element.parentNode as FakeElement).dispatchEvent(event);
        return result;
      };
      const getContext = element.getContext.bind(element);
      element.getContext = ((...args: Parameters<typeof getContext>) => {
        const gl = getContext(...args);
        if (gl instanceof FakeWebGLContext) gl.canvas = element;
        return gl;
      }) as FakeElement["getContext"];
    }
    return element;
  };
  const raf = installManualRAF(env.context);
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  let factory!: (context: object) => Promise<{ dispose(): void }>;
  const register = env.context.__gosx_register_engine_factory;
  env.context.__gosx_register_engine_factory = (name: string, value: typeof factory) => {
    if (name === "GoSXScene3D") factory = value;
    register(name, value);
  };
  for (const name of ["scene3d", "scene3d-webgl"]) runScript(freshFeatureBundleSource(name), env.context, name + ".js");
  // Exercise the cold factory path also used for registry creation and restoration.
  const webglAPI = env.context.__gosx_scene3d_webgl_api;
  webglAPI.prepareScenePBRInitialRenderer = null;
  // A page runs one copy of the renderer. The test page's loader would add the built one, with a link queue of its own.
  Object.defineProperty(env.context, "__gosx_scene3d_webgl_api", { get: () => webglAPI, set() {} });
  const mount = env.document.createElement("div");
  env.document.body.appendChild(mount);
  const pending = factory({ mount, emit() {}, props: { width: 320, height: 180, forceWebGL: true,
    objects: [{ id: "fallback-box", kind: "box", width: 1, height: 1, depth: 1, color: "#ffffff" }] } });
  for (let frame = 0; frame < 8; frame++) { await flushAsyncWork(); raf.flush(16 + frame * 16); }
  const controller = await pending;
  t.after(() => controller.dispose());
  let now = 160;
  async function frames(count: number) { for (; count > 0; count--, now += 16) { raf.flush(now); await flushAsyncWork(); } }
  return { env, contexts, mount, driver, frames };
}

test("a rejected asynchronous base shader recovers through the mounted legacy fallback", async t => {
  const { contexts, mount, driver, frames } = await mountWithBackgroundLinking(t, sources => !sources.includes("u_normalUVScale") || sources.includes("a_instanceMatrix"));
  const initial = contexts.find(gl => gl.programMatching("u_normalUVScale"));
  assert.ok(initial, "the cold renderer submitted its base PBR program");
  assert.equal(initial.ops.filter(op => op[0] === "drawArrays").length, 0, "the pending base program does not draw");
  driver.complete = true;
  await frames(8);
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback"), "webgl-shader-failed", "required-program failure reaches the mount fallback ladder");
  const fallback = contexts.find(gl => gl !== initial && gl.programs.length > 0);
  assert.ok(fallback, "legacy fallback owns a fresh canvas/context");
  assert.ok(fallback.ops.some(op => op[0] === "drawArrays" || op[0] === "drawElements"), "fallback renders after its own programs complete");
  assert.ok(initial.ops.some(op => op[0] === "deleteBuffer"), "failed PBR resources are released");
});

// The renderer is replaced on its own context once the effect's chunk is there.
test("an effect switched on later draws when the driver links shaders in the background", async (t) => {
  const { env, contexts, mount, driver, frames } = await mountWithBackgroundLinking(t, () => true);
  const gl = contexts.find((candidate) => candidate.programMatching("u_normalUVScale"))!;
  driver.complete = true;
  await frames(8);
  const draws = () => gl.ops.filter((op) => op[0] === "drawArrays" || op[0] === "drawElements").length;
  assert.ok(draws() > 0, "the scene draws before the effect");
  driver.complete = false;
  gl.getFramebufferAttachmentParameter = () => gl.NONE;
  runScript(freshFeatureBundleSource("scene3d-screen-fx"), env.context, "scene3d-screen-fx.js");
  mount.dispatchEvent(new env.context.CustomEvent("gosx:scene3d:commands", { detail: { revision: 1, commands: [{ kind: 7, data: { postEffects: [{ kind: "wboit" }, { kind: "toneMapping" }] } }] } }));
  await frames(8);
  const before = draws();
  driver.complete = true;
  await frames(8);
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer-fallback") || "", "", "the new renderer stays");
  assert.ok(draws() > before, "the new renderer draws");
});

test("authored compute-particle shaders prepare before readiness and never draw while pending", () => {
  const h = parallelRendererHarness();
  h.setComplete(true);
  h.raf.flush(16);
  // Warm the builtin program so it cannot hide a late authored compilation.
  const viewport = { width: 320, height: 180 };
  const warmBundle = makePointsBundle({ id: "warm", count: 1, positions: [0, 0, 0] });
  h.renderer.render(warmBundle, viewport);
  h.raf.flush(32);
  h.renderer.render(warmBundle, viewport);
  h.gl.ops.length = 0;
  h.setComplete(false);
  const bundle = makeComputeParticleBundle({
    id: "authored-compute", count: 4,
    emitter: { kind: "point", lifetime: 10 }, material: { color: "#ffffff", size: 2 },
    renderVertex: "attribute vec3 a_position; void main() { gl_Position = vec4(a_position, 1.0); gl_PointSize = 2.0; }",
    renderFragment: "precision mediump float; uniform float brightness; void main() { gl_FragColor = vec4(brightness); }",
    renderUniforms: { brightness: 1.25 },
  });
  assert.equal(h.renderer.render(bundle, viewport), "pending");
  assert.ok(h.gl.programMatching("uniform float brightness"), "the authored shader is submitted before the frame check");
  assert.equal(h.gl.ops.filter(op => op[0] === "useProgram" || op[0] === "drawArrays").length, 0);
  assert.equal(h.gl.ops.filter(op => op[0] === "getUniformLocation" || op[0] === "getAttribLocation").length, 0);
  h.raf.flush(48);
  assert.equal(h.renderer.render(bundle, viewport), "pending");
  assert.equal(h.gl.ops.filter(op => op[0] === "drawArrays").length, 0, "unfinished programs keep the frame parked");
  h.setComplete(true);
  h.raf.flush(64);
  assert.equal(h.renderer.render(bundle, viewport), "submitted");
  assert.ok(h.gl.ops.some(op => op[0] === "drawArrays" && op[1] === h.gl.POINTS && op[3] === 4));
  assert.ok(h.gl.ops.some(op => op[0] === "uniform1f" && op[1] === "brightness" && op[2] === 1.25));
  h.renderer.dispose();
});

test("imported-mesh batching becomes available after parallel compilation completes", () => {
  for (const extension of [false, true]) {
    const h = parallelRendererHarness(extension);
    if (extension) {
      assert.equal(h.renderer.supportsRigidImportedBatches, false);
      h.setComplete(true);
      h.raf.flush(16);
    }
    assert.equal(h.renderer.supportsRigidImportedBatches, true, "completed programs preserve imported-mesh batching");
    h.renderer.dispose();
  }
});

test("parallel startup waits for completion before link status or location queries", async () => {
  const h = shaderHarness();
  const pending = h.context.prepareScenePBRInitialPrograms(h.gl, { crowd: true, isCurrent: h.isCurrent });
  assert.equal(callsNamed(h, "createProgram").length, 2);
  assert.equal(callsNamed(h, "getProgramParameter").every(call => call[2] === 91), true);
  assert.equal(callsNamed(h, "getAttribLocation").length, 0);
  assert.equal(callsNamed(h, "getUniformLocation").length, 0);

  h.setComplete(true);
  h.flushScheduled();
  const owner = await pending;
  assert.ok(owner);
  assert.equal(callsNamed(h, "getProgramParameter").filter(call => call[2] === h.gl.LINK_STATUS).length, 2);
  assert.equal(callsNamed(h, "getAttribLocation").length, 0);
  assert.equal(callsNamed(h, "getUniformLocation").length, 0);

  const base = h.context.createScenePBRProgram(h.gl);
  const crowd = h.context.createScenePBRInstancedProgram(h.gl, true);
  assert.ok(base && crowd);
  assert.equal(base.initialProgramOwner, owner);
  assert.ok(callsNamed(h, "getAttribLocation").length > 0);
  assert.ok(callsNamed(h, "getUniformLocation").length > 0);
});

test("completed records are context-local and consumed once", async () => {
  const h = shaderHarness();
  const pending = h.context.prepareScenePBRInitialPrograms(h.gl, { crowd: true, isCurrent: h.isCurrent });
  h.setComplete(true);
  h.flushScheduled();
  await pending;

  const other = shaderHarness().gl;
  assert.equal(h.context.scenePBRTakeInitialProgram(other, "base"), null);
  assert.ok(h.context.createScenePBRProgram(h.gl));
  assert.equal(callsNamed(h, "syncCompile").length, 0);
  assert.ok(h.context.createScenePBRProgram(h.gl));
  assert.equal(callsNamed(h, "syncCompile").length, 2);
  assert.equal(callsNamed(h, "syncLink").length, 1);
});

test("unsupported extension performs no speculative shader allocation and uses sync factory", async () => {
  const h = shaderHarness({ extension: false });
  assert.equal(await h.context.prepareScenePBRInitialPrograms(h.gl, { crowd: true }), false);
  assert.equal(callsNamed(h, "createShader").length, 0);
  assert.ok(h.context.createScenePBRProgram(h.gl));
  assert.equal(callsNamed(h, "syncCompile").length, 2);
});

test("link failure and cancellation delete every owned object exactly once", async () => {
  const failed = shaderHarness({ linkOK: false });
  const failedPending = failed.context.prepareScenePBRInitialPrograms(failed.gl, { crowd: true });
  failed.setComplete(true);
  failed.flushScheduled();
  assert.equal(await failedPending, null);
  assert.equal(callsNamed(failed, "deleteProgram").length, 2);
  assert.equal(callsNamed(failed, "deleteShader").length, 4);
  failed.context.discardScenePBRInitialPrograms(failed.gl);
  assert.equal(callsNamed(failed, "deleteProgram").length, 2);

  const cancelled = shaderHarness();
  const cancelledPending = cancelled.context.prepareScenePBRInitialPrograms(cancelled.gl, {
    crowd: true,
    isCurrent: cancelled.isCurrent,
  });
  cancelled.setCurrent(false);
  cancelled.flushScheduled();
  assert.equal(await cancelledPending, null);
  assert.equal(callsNamed(cancelled, "deleteProgram").length, 2);
  assert.equal(callsNamed(cancelled, "deleteShader").length, 4);
  cancelled.context.discardScenePBRInitialPrograms(cancelled.gl);
  assert.equal(callsNamed(cancelled, "deleteProgram").length, 2);
});

test("constructor failure after base consume releases all warm records", async () => {
  const h = shaderHarness();
  const pending = h.context.prepareScenePBRInitialPrograms(h.gl, { crowd: true });
  h.setComplete(true);
  h.flushScheduled();
  await pending;
  h.context.WebGL2RenderingContext = class {
    static [Symbol.hasInstance](value: unknown) { return value === h.gl; }
  };
  h.context.createScenePBRRenderer = (targetGL: ProgramGL) => {
    assert.ok(h.context.scenePBRTakeInitialProgram(targetGL, "base"));
    throw new Error("constructor failed after consume");
  };
  runSource(rendererFactorySource, h.context);
  assert.equal(h.context.createScenePBRRendererOrFallback(h.gl, {}, {}), null);
  assert.equal(callsNamed(h, "deleteProgram").length, 2);
  assert.equal(callsNamed(h, "deleteShader").length, 4);
  h.context.scenePBRDisposeInitialOwner(h.gl, h.context.scenePBRInitialProgramOwner(h.gl));
  assert.equal(callsNamed(h, "deleteProgram").length, 2);
});

test("an old owner cannot discard a newer preparation on the same context", async () => {
  const h = shaderHarness();
  const firstPending = h.context.prepareScenePBRInitialPrograms(h.gl, { crowd: true });
  h.setComplete(true);
  h.flushScheduled();
  const firstOwner = await firstPending;
  assert.ok(firstOwner);

  h.setComplete(false);
  const secondPending = h.context.prepareScenePBRInitialPrograms(h.gl, { crowd: true });
  const deletesAfterSupersede = callsNamed(h, "deleteProgram").length;
  h.context.discardScenePBRInitialPrograms(h.gl, firstOwner);
  assert.equal(callsNamed(h, "deleteProgram").length, deletesAfterSupersede);
  h.setComplete(true);
  h.flushScheduled();
  assert.ok(await secondPending);
  assert.ok(h.context.scenePBRTakeInitialProgram(h.gl, "base"));
});

test("a null sync-renderer owner cannot discard a pending preparation", async () => {
  const h = shaderHarness();
  const pending = h.context.prepareScenePBRInitialPrograms(h.gl, { crowd: true });
  h.context.discardScenePBRInitialPrograms(h.gl, null);
  assert.equal(callsNamed(h, "deleteProgram").length, 0);
  h.setComplete(true);
  h.flushScheduled();
  assert.ok(await pending);
  assert.ok(h.context.scenePBRTakeInitialProgram(h.gl, "base"));
});

test("consume rejects a stale owner before any location lookup", async () => {
  const h = shaderHarness();
  const pending = h.context.prepareScenePBRInitialPrograms(h.gl, { isCurrent: h.isCurrent });
  h.setComplete(true);
  h.flushScheduled();
  await pending;
  h.setCurrent(false);
  assert.equal(h.context.createScenePBRProgram(h.gl), null);
  assert.equal(callsNamed(h, "getAttribLocation").length, 0);
  assert.equal(callsNamed(h, "getUniformLocation").length, 0);
  assert.equal(callsNamed(h, "syncCompile").length, 0);
});

test("initial context options are reused and crowd warming is narrowly requested", async () => {
  const context = vm.createContext({
    sceneNumber: (value: unknown, fallback: number) => Number.isFinite(Number(value)) ? Number(value) : fallback,
    sceneBool: (value: unknown, fallback: boolean) => value == null ? fallback : Boolean(value),
    sceneCanvasAlpha: (props: { alpha?: boolean } | null) => Boolean(props && props.alpha),
    prepareScenePBRInitialPrograms: async (gl: object) => ({ gl }),
  });
  runSource(contextSource, context);

  const gl = {};
  const requests: Array<{ kind: string; options: WebGLContextAttributes }> = [];
  const canvas = { getContext(kind: string, options: WebGLContextAttributes) { requests.push({ kind, options }); return gl; } };
  const prepared = await context.prepareScenePBRInitialRenderer(
    canvas,
    { alpha: true, msaaSamples: 1 },
    { tier: "full" },
    {},
  );
  assert.equal(prepared.gl, gl);
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [{
    kind: "webgl2",
    options: {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: true,
      powerPreference: "high-performance",
    },
  }]);
  assert.equal(context.scenePBRInitialRequestsCrowd({ scene: { models: [{ src: "/static.glb" }] } }, null), false);
  assert.equal(context.scenePBRInitialRequestsCrowd({
    scene: { instancedGLBMeshes: [{ src: "/rig.glb", instances: [{ animation: "Walk" }] }] },
  }, null), true);
  assert.equal(context.scenePBRInitialRequestsCrowd({
    scene: { instancedGLBMeshes: [{ src: "/rig.glb", instances: [{}] }] },
  }, null), false);
});

test("mount fences private hydration state at the new async abandonment boundary", () => {
  const mountSource = fs.readFileSync(new URL("../runtime/scene3d/mount.ts", import.meta.url), "utf8");
  assert.match(mountSource, /await prepareSceneInitialWebGLRenderer\([\s\S]*?if \(!scene3DFactoryOwned\(\)\) \{[\s\S]*?discardSceneInitialWebGLRenderer\(initialShaderPreparation\);[\s\S]*?invalidateSceneModelHydration\(sceneState\);[\s\S]*?settleSceneModelTextureVariantScope/);
  assert.match(mountSource, /catch \(error\) \{\s*discardSceneInitialWebGLRenderer\(initialShaderPreparation\);/);
});

function submitProgram(h: ShaderHarness, label: string): HarnessProgram {
  const vertex = h.context.scenePBRCompileShader(h.gl, h.gl.VERTEX_SHADER, label + " vertex");
  const fragment = h.context.scenePBRCompileShader(h.gl, h.gl.FRAGMENT_SHADER, label + " fragment");
  return h.context.scenePBRLinkProgram(h.gl, vertex, fragment, label);
}

function pointsHarness(h: ShaderHarness) {
  for (const name of ["enable", "disable", "useProgram", "uniformMatrix4fv", "uniform1f", "uniform1i",
    "uniform3f", "uniform4f", "depthMask", "depthFunc", "bindBuffer", "enableVertexAttribArray",
    "vertexAttribPointer", "disableVertexAttribArray", "vertexAttrib1f", "vertexAttrib4f", "drawArrays"]) {
    h.gl[name] = (...args: unknown[]) => h.calls.push([name, ...args]);
  }
  h.gl.POINTS = 100;
  Object.assign(h.context, {
    gl: h.gl, program: {}, pointsAuthoredGLPrograms: new Map(),
    sceneWebGLNormalizeCustomShaderSource: (source: string) => source,
    sceneNumber: (value: unknown, fallback: number) => typeof value === "number" ? value : fallback,
    sceneColorRGBA: (_value: unknown, fallback: number[]) => fallback,
    clamp01: (value: number) => Math.max(0, Math.min(1, value)),
    scenePointStyleCode: () => 0,
    sceneEulerMatrixInto() {}, sceneWebGLUploadPointModelMatrix() {},
    ensureStaticPointVBO: () => ({}),
    webglRenderTruthStats: { pointsSubmitted: 0, pointInstancesSubmitted: 0, pointsDrawn: 0, pointInstancesDrawn: 0 },
    webglComputeParticleDrawStats: { drawEntries: 0, drawInstances: 0, drawCalls: 0,
      authoredDrawEntries: 0, authoredDrawInstances: 0, authoredDrawCalls: 0 },
    ensurePointsProgram: () => { throw new Error("authored particles must prepare their own program"); },
    // Soft particles and point-array caching live in their own modules.
    softParticles: { program: () => null, bind() {}, used: () => false }, textureCache: { _sceneTextureEpoch: 0 },
    sceneWebGLCachePointArrays() {},
  });
  runSource(sourceBetween(webglSource, "function sceneSelenaUploadScalar", "// Degraded resolver used only"), h.context);
  runSource(sourceBetween(webglSource, "function scenePointsProgramInfo", "// Compile the instanced PBR vertex shader"), h.context);
  runSource(sourceBetween(webglSource, "function failPointsAuthoredGLProgram", "function drawPointsEntries("), h.context);
  runSource(sourceBetween(webglSource, "function drawPointsEntries(", "// Ensure the instanced PBR program"), h.context);
  runSource(sourceBetween(webglSource, "function sceneWebGLCachedUniformLocation", "function sceneWebGLSyncElioGraphs"), h.context);
  return {
    ensurePointsAuthoredGLProgram: h.context.ensurePointsAuthoredGLProgram,
    ensurePointsProgram: h.context.ensurePointsProgram,
    skyResources: {},
  };
}

test("compute-particle preparation submits authored programs before frame readiness", () => {
  const h = shaderHarness({ scheduler: true });
  const hooks = pointsHarness(h);
  const entries = ["sparks", ""].map(id => ({ id, renderVertex: "particle vertex",
    renderFragment: "particle fragment", renderUniforms: { brightness: 1.25 } }));
  h.context.scenePBRPrepareBundlePrograms(h.gl, { computeParticles: entries }, hooks);
  assert.equal(callsNamed(h, "linkProgram").length, 2);
  assert.deepEqual(callsNamed(h, "shaderSource").map(call => call[2]),
    ["particle vertex", "particle fragment", "particle vertex", "particle fragment"]);
  assert.ok(h.context.pointsAuthoredGLPrograms.has("sparks\x00particle vertex\x00particle fragment"));
  assert.ok(h.context.pointsAuthoredGLPrograms.has("scene-compute-points-1\x00particle vertex\x00particle fragment"));
  assert.equal(h.context.scenePBRFrameProgramsReady(h.gl, {}), false);
  h.flushScheduled();
  assert.equal(callsNamed(h, "getAttribLocation").length, 0);
  assert.equal(callsNamed(h, "getUniformLocation").length, 0);
  assert.equal(h.context.scenePBRFrameProgramsReady(h.gl, {}), false);
  h.setComplete(true);
  h.flushScheduled();
  assert.equal(h.context.scenePBRFrameProgramsReady(h.gl, {}), true);
  assert.ok(callsNamed(h, "getAttribLocation").length > 0);
});

test("points draw skips a late authored program until completion without querying uniforms", () => {
  const h = shaderHarness({ scheduler: true });
  pointsHarness(h);
  const entry = { id: "sparks", count: 1, customVertex: "particle vertex", customFragment: "particle fragment",
    customUniforms: { brightness: 1.25 }, _cachedPos: new Float32Array([0, 0, 0]), _computeParticlesSynthetic: true };
  const draw = () => h.context.drawPointsEntries(h.gl, [entry], {}, new Float32Array(16), new Float32Array(16), 2, 180);
  draw();
  assert.equal(callsNamed(h, "useProgram").some(call => call[1]?.kind === "program"), false);
  assert.equal(callsNamed(h, "uniformMatrix4fv").length, 0);
  assert.equal(callsNamed(h, "getUniformLocation").length, 0);
  assert.equal(callsNamed(h, "drawArrays").length, 0);
  h.flushScheduled();
  draw();
  assert.equal(callsNamed(h, "drawArrays").length, 0);
  h.setComplete(true);
  h.flushScheduled();
  draw();
  assert.equal(callsNamed(h, "linkProgram").length, 1, "later draws reuse the completed program");
  assert.equal(callsNamed(h, "drawArrays").length, 1);
  assert.ok(callsNamed(h, "uniform1f").some(call => call[1]?.name === "brightness" && call[2] === 1.25));
  assert.equal(h.context.webglComputeParticleDrawStats.authoredDrawCalls, 1);
});

function importedBatchCapabilityHarness(h: ShaderHarness) {
  Object.assign(h.context, {
    gl: h.gl, instancedProgram: null, instancedProgramFailed: false,
    textureCache: Object.assign(new Map(), { _gosxGeneration: { disposed: false } }),
    createSceneWebGLFrameTimer: () => ({}),
    prepareCrowdAtlas() {}, prepareCrowdMotionShaders() {}, diagnostics() {}, textureVariantContext: {},
  });
  runSource(sourceBetween(webglSource, "function ensureInstancedProgram()", "// Look up or generate geometry for an instanced mesh entry."), h.context);
  runSource("function createCapabilityRenderer() {" + sourceBetween(webglSource,
    "function renderSurfaces(", "function sceneWebGLCommandSequence"), h.context);
  return h.context.createCapabilityRenderer();
}

test("imported-mesh batching becomes available after instanced program completion", () => {
  const h = shaderHarness({ scheduler: true });
  const renderer = importedBatchCapabilityHarness(h);
  assert.equal(renderer.supportsRigidImportedBatches, false);
  assert.equal(callsNamed(h, "getAttribLocation").length, 0);
  h.flushScheduled();
  assert.equal(renderer.supportsRigidImportedBatches, false);
  h.setComplete(true);
  h.flushScheduled();
  assert.equal(renderer.supportsRigidImportedBatches, true);
  assert.equal(callsNamed(h, "linkProgram").length, 1);
});

test("imported-mesh batching preserves synchronous readiness and rejects failed parallel links", () => {
  const sync = shaderHarness({ scheduler: true, extension: false });
  assert.equal(importedBatchCapabilityHarness(sync).supportsRigidImportedBatches, true);
  const failed = shaderHarness({ scheduler: true, linkOK: false });
  const renderer = importedBatchCapabilityHarness(failed);
  assert.equal(renderer.supportsRigidImportedBatches, false);
  failed.setComplete(true);
  failed.flushScheduled();
  assert.equal(renderer.supportsRigidImportedBatches, false);
});

function waterPassHarness(h: ShaderHarness, program: HarnessProgram) {
  for (const name of ["bindFramebuffer", "viewport", "disable", "useProgram", "activeTexture", "bindTexture", "bindVertexArray", "drawArrays"]) {
    h.gl[name] = (...args: unknown[]) => h.calls.push([name, ...args]);
  }
  Object.assign(h.context, {
    gl: h.gl, programs: { simulation: { program, descriptor: {} } },
    states: [{ tex: {}, fbo: {} }, { tex: {}, fbo: {} }], current: 0,
    resolution: 64, emptyVAO: {}, sceneWaterApplyPassUniforms() {},
  });
  runSource(sourceBetween(webglSource, "function runPass(", "var normalDirty"), h.context);
}

test("all programs submit before polling and defer locations until completion", () => {
  const h = shaderHarness({ scheduler: true });
  const programs = ["shadow", "points", "Selena"].map(label => submitProgram(h, label));
  const info = h.context.scenePBRDeferredProgramInfo(h.gl, programs[1], () => ({
    program: programs[1], attributes: { position: h.gl.getAttribLocation(programs[1], "a_position") },
    uniforms: { model: h.gl.getUniformLocation(programs[1], "u_model") },
  }));
  const attributes = info.attributes, uniforms = info.uniforms;
  assert.equal(callsNamed(h, "linkProgram").length, 3);
  assert.equal(callsNamed(h, "getProgramParameter").length, 0);
  assert.equal(callsNamed(h, "getShaderParameter").length, 0);
  assert.equal(callsNamed(h, "getAttribLocation").length, 0);
  h.flushScheduled();
  assert.equal(callsNamed(h, "getProgramParameter").length, 3);
  assert.ok(callsNamed(h, "getProgramParameter").every(call => call[2] === 91));
  assert.ok(programs.every(program => !h.context.scenePBRProgramReady(h.gl, program)));
  assert.equal(callsNamed(h, "programReadyEvent").length, 0);
  h.setComplete(true);
  h.flushScheduled();
  assert.ok(programs.every(program => h.context.scenePBRProgramReady(h.gl, program)));
  assert.equal(info.attributes, attributes);
  assert.equal(info.uniforms, uniforms);
  assert.equal(info.attributes.position, 1);
  assert.ok(info.uniforms.model);
  assert.equal(h.context.scenePBRProgramsPending(h.gl), false);
  assert.deepEqual(callsNamed(h, "programReadyEvent"), [["programReadyEvent", "gosx:scene3d:program-ready", true]]);
});

test("water does not bind or draw an unfinished program and draws after ready polling", () => {
  const h = shaderHarness({ scheduler: true });
  const program = submitProgram(h, "water");
  waterPassHarness(h, program);
  assert.equal(h.context.runPass("simulation", {}), false);
  assert.equal(callsNamed(h, "useProgram").length, 0);
  assert.equal(callsNamed(h, "drawArrays").length, 0);
  h.flushScheduled();
  assert.equal(h.context.runPass("simulation", {}), false);
  h.setComplete(true);
  h.flushScheduled();
  assert.equal(h.context.runPass("simulation", {}), true);
  assert.equal(callsNamed(h, "drawArrays").length, 1);
});

test("scheduler retains synchronous compilation without the extension", () => {
  const h = shaderHarness({ scheduler: true, extension: false });
  const program = submitProgram(h, "fallback");
  assert.equal(callsNamed(h, "getShaderParameter").length, 2);
  assert.equal(callsNamed(h, "getProgramParameter").filter(call => call[2] === h.gl.LINK_STATUS).length, 1);
  assert.equal(h.context.scenePBRProgramReady(h.gl, program), true);
  assert.equal(h.context.scenePBRProgramsPending(h.gl), false);
  waterPassHarness(h, program);
  assert.equal(h.context.runPass("simulation", {}), true);
});

test("failed links and disposed queues never draw", () => {
  for (const dispose of [false, true]) {
    const h = shaderHarness({ scheduler: true, linkOK: false });
    const program = submitProgram(h, "failure");
    waterPassHarness(h, program);
    if (dispose) h.context.scenePBRDisposeProgramQueue(h.gl);
    else { h.setComplete(true); h.flushScheduled(); }
    assert.equal(h.context.runPass("simulation", {}), false);
    assert.equal(callsNamed(h, "drawArrays").length, 0);
    assert.equal(h.context.scenePBRProgramsPending(h.gl), false);
  }
});

test("custom post link failures report once after completion", () => {
  const h = shaderHarness({ scheduler: true, linkOK: false });
  const warnings: string[][] = [];
  const records: string[][] = [];
  h.context.console = { warn: (...args: string[]) => warnings.push(args) };
  const program = submitProgram(h, "custom post");
  const failures: Record<string, boolean> = {};
  const truth = { record: (...args: string[]) => records.push(args) };
  const report = (name: string) => h.context.scenePBRReportCustomPostFailure(name, failures, truth);
  const pass = { program };
  assert.equal(h.context.scenePBRCustomPostPassReady(h.gl, pass, "lens", report), false);
  assert.equal(records.length, 0);
  h.setComplete(true);
  h.flushScheduled();
  assert.equal(h.context.scenePBRCustomPostPassReady(h.gl, pass, "lens", report), false);
  assert.equal(h.context.scenePBRCustomPostPassReady(h.gl, pass, "lens", report), false);
  assert.deepEqual(records, [["post-compile-failed", "webgl customPost lens"]]);
  assert.equal(warnings.filter(args => args[0].includes("custom post pass")).length, 1);
  assert.equal(failures.lens, true);
});

test("GLSL ES 3.00 normalization keeps version first and matches integer precision", () => {
  const context = vm.createContext({});
  runSource(sourceBetween(webglSource, "function sceneWebGLNormalizeCustomShaderSource(", "// createSceneCustomPostProgram"), context);
  const normalize = context.sceneWebGLNormalizeCustomShaderSource;
  for (const precision of ["", "precision mediump int;\n", "precision highp int;\n"]) {
    const normalized = normalize("#version 300 es\nprecision highp float;\n" + precision + "uniform bool u_hasFog;\nvoid main() {}");
    assert.ok(normalized.startsWith("#version 300 es\n"));
    assert.equal((normalized.match(/precision highp int;/g) || []).length, 1);
    assert.equal(normalize(normalized), normalized);
  }
  assert.match(normalize("#version 300 es"), /^#version 300 es\nprecision highp int;/);
  assert.match(normalize("precision mediump float;\nvoid main() {}"), /precision highp float;\nprecision highp int;/);
});

for (const compiled of [false, true]) {
  test(`${compiled ? "release bundle" : "fresh source"} streamed PBR keeps the position attribute enabled`, () => {
    const h = parallelRendererHarness(false, compiled);
    const bundle = synchronousPBRBundle("custom", vm.runInContext("Float32Array", h.env.context));
    bundle.materials = [{ kind: "standard", color: "#ffffff", unlit: true }];
    const mesh = bundle.meshObjects[0];
    mesh.directVertices = false;
    mesh.retainedGeometry = false;
    delete mesh.vertices;
    const enabled = new Set();
    const enable = h.gl.enableVertexAttribArray.bind(h.gl);
    const disable = h.gl.disableVertexAttribArray.bind(h.gl);
    // WebIDL converts an absent attribute location to GLuint(0).
    h.gl.enableVertexAttribArray = loc => { enabled.add(Number(loc) >>> 0); enable(loc); };
    h.gl.disableVertexAttribArray = loc => { enabled.delete(Number(loc) >>> 0); disable(loc); };
    let draws = 0;
    const draw = h.gl.drawArrays.bind(h.gl);
    h.gl.drawArrays = (mode, first, count) => {
      if (mode === h.gl.TRIANGLES && count === 3) {
        draws++;
        assert.equal(enabled.has(0), true, "the position stream must reach the draw; missing skin attributes must not disable it");
      }
      draw(mode, first, count);
    };
    h.renderer.render(bundle, { width: 320, height: 180 });
    assert.ok(draws > 0, "the streamed mesh must draw");
    h.renderer.dispose();
  });
}
