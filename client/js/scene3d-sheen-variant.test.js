"use strict";
// The cloth sheen lobe is a compile-time variant of the PBR fragment shader,
// chosen per material by StandardMaterial.SheenModel. A material that does not
// name the model must compile the exact shader text it compiled before the
// variant existed; these tests hold that, and hold the lobe's energy.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const crypto = require("node:crypto");
const { createContext, FakeWebGLContext } = require("./runtime-test-harness.js");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.js");
const ts = require("node:module").createRequire(path.join(__dirname, "../runtime/package.json"))("typescript");

const BASELINE = path.join(__dirname, "testdata", "sheen-variant", "baseline.json");
const sha = (text) => crypto.createHash("sha256").update(text).digest("hex");

function load(backend) {
  const env = createContext({});
  for (const file of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts", "11-scene-math.ts", "13-scene-material.ts", "16c1-scene-detail.ts"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "bootstrap-src", file), "utf8"), env.context);
  }
  const core = fs.readFileSync(path.join(__dirname, "bootstrap-src", "10-runtime-scene-core.ts"), "utf8");
  vm.runInContext(core.slice(0, core.indexOf("// Scene3D shared API")), env.context);
  vm.runInContext(ts.transpileModule(readSceneRendererBackendSrc(backend), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, env.context);
  return env.context;
}

// webglPrograms compiles each program kind through its own factory against a
// recording context and returns the sha256 of every shader text it was given.
function webglPrograms(c, options = {}) {
  const gl = new FakeWebGLContext({});
  let sources = [];
  const record = gl.shaderSource.bind(gl);
  gl.shaderSource = (shader, text) => { sources.push(sha(text)); record(shader, text); };
  const out = {};
  const kinds = {
    base: (...a) => c.createScenePBRProgram(gl, ...a),
    skinned: (...a) => c.createScenePBRSkinnedProgram(gl, ...a),
    instanced: (...a) => c.createScenePBRInstancedProgram(gl, false, ...a),
    crowd: (...a) => c.createScenePBRInstancedProgram(gl, true, ...a),
    motion: (...a) => c.createScenePBRCrowdMotionProgram(gl, ...a),
  };
  for (const [kind, make] of Object.entries(kinds)) {
    for (const detail of [false, true]) {
      sources = [];
      const program = options.sheen ? options.make(kind, detail, gl) : make(detail);
      assert.ok(program, `${kind}${detail ? " with detail" : ""} compiled`);
      out[kind + (detail ? "+detail" : "")] = sources.slice();
    }
  }
  return out;
}

function webgpuModules(c) {
  const base = vm.runInContext("WGSL_PBR_FRAGMENT", c);
  return {
    full: sha(base),
    unshadowed: sha(c.wgpuUnshadowedPBRFragment(base)),
    detail: sha(c.sceneWebGPUDetailFragment(base, true)),
  };
}

function captured() {
  return { webgl: webglPrograms(load("webgl")), webgpu: webgpuModules(load("webgpu")) };
}

if (process.env.GOSX_SHEEN_BASELINE === "write") {
  fs.writeFileSync(BASELINE, JSON.stringify(captured(), null, 2) + "\n");
}

test("a material that names no sheen model compiles the shader text it compiled before the variant existed", () => {
  const want = JSON.parse(fs.readFileSync(BASELINE, "utf8"));
  assert.deepEqual(captured(), want);
});

// --- the variant itself ----------------------------------------------------

test("a material picks the variant from its sheen model and its sheen", () => {
  const c = load("webgl");
  const pick = (m) => c.sceneMaterialShaderVariant(m);
  assert.equal(pick(null), "");
  assert.equal(pick({ sheen: 0.6 }), "", "no model: the rim glow keeps the shared program");
  assert.equal(pick({ sheen: 0.6, sheenModel: "" }), "");
  assert.equal(pick({ sheen: 0.6, sheenModel: "velvet" }), "", "an unknown model reads as none; Go rejects it by name");
  assert.equal(pick({ sheen: 0, sheenModel: "charlie" }), "", "no sheen: the lobe adds nothing, so the shared program draws the same pixels");
  assert.equal(pick({ sheen: 0.6, sheenModel: "charlie" }), "sheen-charlie");
  assert.equal(pick({ sheen: 0.6, sheenModel: " charlie " }), "sheen-charlie");
  assert.notEqual(c.sceneMaterialProfileKey({ sheen: 0.6, sheenModel: "charlie" }), c.sceneMaterialProfileKey({ sheen: 0.6 }), "the model is part of the cached material's identity");
});

test("the splice names a variant whose anchor moved", () => {
  const c = load("webgl");
  assert.equal(c.sceneShaderSplice("a b c", [], "x"), "a b c");
  assert.equal(c.sceneShaderSplice("a b c", [["b", "B"]], "x"), "a B c");
  assert.throws(() => c.sceneShaderSplice("a b c", [["z", "Z"]], "demo"), /demo variant: anchor must appear exactly once: z/);
  assert.throws(() => c.sceneShaderSplice("a b b", [["b", "B"]], "demo"), /demo variant: anchor must appear exactly once: b/);
});

const LOBE_NAMES = ["gosxSheenLobe", "gosxSheenAlbedo"];

test("WebGL: the lobe is in the sheen programs of every kind and in no other", () => {
  const c = load("webgl");
  const base = vm.runInContext("SCENE_PBR_FRAGMENT_SOURCE", c);
  for (const name of LOBE_NAMES) assert.ok(!base.includes(name), `the shared fragment has no ${name}`);
  assert.equal(c.sceneWebGLSheenFragment(base, false), base, "sheen off returns the source itself");
  const variant = c.sceneWebGLSheenFragment(base, true);
  for (const name of LOBE_NAMES) assert.ok(variant.includes(name), `the sheen variant carries ${name}`);
  assert.match(variant, /if \(u_lightModel == 1 && sheen > 0\.0001\)/);
  assert.match(variant, /else if \(sheen > 0\.0001\) \{\n\s+float velvet = pow\(1\.0 - NoV, 3\.0\) \* sheen;/, "the legacy light model keeps its glow");
  // Every kind compiles with the lobe, with and without the detail atlas, and the lobe never reaches a plain program.
  const programs = webglPrograms(c, { sheen: true, make: (kind, detail, gl) => {
    const make = { base: () => c.createScenePBRProgram(gl, detail, null, true), skinned: () => c.createScenePBRSkinnedProgram(gl, detail, null, true),
      instanced: () => c.createScenePBRInstancedProgram(gl, false, detail, true), crowd: () => c.createScenePBRInstancedProgram(gl, true, detail, true),
      motion: () => c.createScenePBRCrowdMotionProgram(gl, detail, true) }[kind];
    return make();
  } });
  const plain = JSON.parse(fs.readFileSync(BASELINE, "utf8")).webgl;
  assert.deepEqual(Object.keys(programs), Object.keys(plain));
  for (const kind of Object.keys(programs)) {
    assert.equal(programs[kind][0], plain[kind][0], `${kind}: the vertex shader is unchanged`);
    assert.notEqual(programs[kind][1], plain[kind][1], `${kind}: the fragment shader is the sheen variant`);
  }
});

test("WebGL: the one selection helper returns a program only for a material that needs a variant, and caches it by kind and variant", () => {
  const c = load("webgl");
  const gl = new FakeWebGLContext({});
  const resources = { programs: new Map() };
  const cloth = { sheen: 0.7, sheenModel: "charlie" };
  assert.equal(c.sceneWebGLMaterialProgram(gl, resources, "base", {}), null);
  assert.equal(c.sceneWebGLMaterialProgram(gl, resources, "base", { sheen: 0.7 }), null, "the rim glow keeps the shared program");
  const first = c.sceneWebGLMaterialProgram(gl, resources, "skinned", cloth);
  assert.ok(first);
  assert.equal(c.sceneWebGLMaterialProgram(gl, resources, "skinned", cloth), first);
  assert.notEqual(c.sceneWebGLMaterialProgram(gl, resources, "base", cloth), first, "each kind has its own program");
  const detailed = c.sceneWebGLMaterialProgram(gl, resources, "skinned", { ...cloth, detail: {} });
  assert.notEqual(detailed, first, "detail with sheen has its own key");
  assert.ok(detailed.uniforms.detailAtlas !== undefined, "and its detail uniforms");
  assert.equal(first.uniforms.detailAtlas, undefined, "a sheen-only program has none");
  assert.deepEqual([...resources.programs.keys()].sort(), ["base+sheen-charlie", "skinned+sheen-charlie", "skinned-detail+sheen-charlie"]);
});

test("WebGPU: the lobe is in the sheen modules of every shadow and detail state and in no other", () => {
  const c = load("webgpu");
  const base = vm.runInContext("WGSL_PBR_FRAGMENT", c);
  for (const name of LOBE_NAMES) assert.ok(!base.includes(name));
  assert.equal(c.sceneWebGPUSheenFragment(base, false), base);
  for (const [label, source] of [["full", base], ["unshadowed", c.wgpuUnshadowedPBRFragment(base)], ["detail", c.sceneWebGPUDetailFragment(base, true)]]) {
    const variant = c.sceneWebGPUSheenFragment(source, true);
    for (const name of LOBE_NAMES) assert.ok(variant.includes(name), `${label}: ${name}`);
    assert.match(variant, /if \(env\.lightModel == 1u && sheen > 0\.0001\)/);
    assert.ok(!variant.includes("= shadowSlotFactor(") || label !== "unshadowed", "the unshadowed module stays unshadowed");
  }
});

// --- energy -----------------------------------------------------------------

// shaderFunction reads one scalar function out of GLSL or WGSL text and
// returns it as a JavaScript function over the same arguments, so the test
// runs the shader's own arithmetic.
function shaderFunction(text, name, wgsl) {
  const head = wgsl ? new RegExp(`fn ${name}\\(([^)]*)\\) -> f32 \\{`) : new RegExp(`float ${name}\\(([^)]*)\\) \\{`);
  const m = head.exec(text);
  assert.ok(m, `${name} is in the shader text`);
  const params = m[1].split(",").map((p) => (wgsl ? p.split(":")[0] : p.trim().split(/\s+/)[1]).trim());
  let depth = 1, i = m.index + m[0].length;
  const start = i;
  while (depth > 0) { const ch = text[i++]; if (ch === "{") depth++; else if (ch === "}") depth--; }
  let body = text.slice(start, i - 1);
  body = wgsl ? body.replace(/\blet (\w+) =/g, "const $1 =") : body.replace(/\bfloat (\w+) =/g, "const $1 =");
  const prelude = "const PI = Math.PI, clamp = (x, a, b) => Math.min(Math.max(x, a), b), max = Math.max, min = Math.min, pow = Math.pow, exp = Math.exp;";
  return new Function(...params, prelude + body);
}

function lobes() {
  const glsl = vm.runInContext("GLSL_SHEEN_CHARLIE", load("webgl")), wgsl = vm.runInContext("WGSL_SHEEN_CHARLIE", load("webgpu"));
  return {
    glsl: { lobe: shaderFunction(glsl, "gosxSheenLobe", false), albedo: shaderFunction(glsl, "gosxSheenAlbedo", false) },
    wgsl: { lobe: shaderFunction(wgsl, "gosxSheenLobe", true), albedo: shaderFunction(wgsl, "gosxSheenAlbedo", true) },
  };
}

// albedoOf integrates the lobe over the hemisphere with the cosine of the light, for a view at cosine NoV.
function albedoOf(lobe, NoV, roughness, n = 240) {
  const sinV = Math.sqrt(1 - NoV * NoV);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const theta = ((i + 0.5) / n) * (Math.PI / 2), NoL = Math.cos(theta), sinL = Math.sin(theta);
    for (let j = 0; j < 2 * n; j++) {
      const phi = ((j + 0.5) / (2 * n)) * 2 * Math.PI;
      const hx = sinV + sinL * Math.cos(phi), hy = sinL * Math.sin(phi), hz = NoV + NoL;
      const NoH = hz / Math.hypot(hx, hy, hz);
      sum += lobe(NoH, NoV, NoL, roughness) * NoL * sinL;
    }
  }
  return sum * (Math.PI / 2 / n) * (Math.PI / n);
}

test("the lobe's directional albedo is at most 1 and the fit that scales the base layer agrees with it within 5 percent", () => {
  const { glsl } = lobes();
  for (const roughness of [0.4, 0.6, 0.85]) {
    for (const NoV of [0.2, 0.5, 0.8]) {
      const integral = albedoOf(glsl.lobe, NoV, roughness), fit = glsl.albedo(NoV, roughness);
      assert.ok(integral <= 1 && fit <= 1, `albedo stays at or under 1 (roughness ${roughness}, NoV ${NoV}): integral ${integral}, fit ${fit}`);
      assert.ok(integral >= 0.05, "the point is one where the lobe carries energy");
      assert.ok(Math.abs(fit - integral) <= 0.05 * integral, `roughness ${roughness}, NoV ${NoV}: fit ${fit.toFixed(4)} vs integral ${integral.toFixed(4)}`);
    }
  }
});

test("the albedo bound holds over the whole range the lobe is used in, down to a grazing view", () => {
  const { glsl } = lobes();
  let worst = 0;
  for (const roughness of [0.35, 0.45, 0.6, 0.8, 1]) {
    for (const NoV of [0.005, 0.02, 0.1, 0.3, 0.6, 0.9, 1]) {
      const integral = albedoOf(glsl.lobe, NoV, roughness, 160), fit = glsl.albedo(NoV, roughness);
      worst = Math.max(worst, integral, fit);
      assert.ok(Math.abs(fit - integral) <= 0.01 + 0.05 * integral, `roughness ${roughness}, NoV ${NoV}: fit ${fit} vs integral ${integral}`);
    }
  }
  assert.ok(worst <= 0.95, `the largest albedo is ${worst}; the base layer keeps at least 5 percent`);
});

test("the WGSL lobe and fit are the GLSL ones", () => {
  const { glsl, wgsl } = lobes();
  for (const roughness of [0.35, 0.5, 0.8, 1]) {
    for (const NoV of [0, 0.1, 0.5, 1]) {
      assert.equal(wgsl.albedo(NoV, roughness), glsl.albedo(NoV, roughness));
      for (const NoH of [0.3, 0.9, 0.999]) assert.equal(wgsl.lobe(NoH, NoV, 0.4, roughness), glsl.lobe(NoH, NoV, 0.4, roughness));
    }
  }
});

// --- the renderers choose it per material ----------------------------------

const { createBoardWebGPUHarness, createWebGLRendererForPost, flushAsyncWork } = require("./runtime-test-harness.js");

function clothBundle(api, materials) {
  const triangle = { positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 0, 1, 0, 0.5, 1], count: 3 };
  const objects = materials.map((material, i) => api.normalizeSceneObject({ id: "cloth" + i, kind: "mesh", width: 1, height: 1, depth: 1, wireframe: false, vertices: triangle, materialKind: "standard", x: i, ...material }, i, null));
  return api.createSceneRenderBundle(64, 64, "#000000", { x: 0, y: 0, z: 5, fov: 60, near: 0.1, far: 100 }, objects, [], [], [], [], {}, 0, [], [], [], [], [], 0, false);
}

const PLAIN = { sheen: 0.6, roughness: 0.7 };
const CLOTH = { sheen: 0.6, roughness: 0.7, sheenModel: "charlie" };

// Each renderer test runs on the shipped feature chunks as well as on the
// sources: the build packs the shader text of the shipped chunks, and a splice
// that anchors on text the packer rewrote would throw there and draw nothing.
for (const shipped of [false, true]) test(`WebGL draws a material that names the model with the lobe, and every other with the shared program (${shipped ? "shipped chunks" : "sources"})`, async (t) => {
  const h = createWebGLRendererForPost(shipped ? { shipped } : { fresh: true });
  t.after(() => h.renderer.dispose());
  const api = h.env.context.__gosx_scene3d_api;
  const gl = h.canvas.getContext("webgl2");
  const sources = [];
  const record = gl.shaderSource.bind(gl);
  gl.shaderSource = (shader, text) => { sources.push(text); record(shader, text); };
  const withLobe = () => sources.filter((text) => text.includes("gosxSheenLobe")).length;
  const bundle = clothBundle(api, [PLAIN]);
  assert.equal(bundle.materials[0].sheenModel, "", "the profile carries no model");
  h.renderer.render(bundle, { width: 64, height: 64 }); await flushAsyncWork(); h.renderer.render(bundle, { width: 64, height: 64 });
  assert.equal(withLobe(), 0, "no program with the lobe for a material that names no model");
  const cloth = clothBundle(api, [CLOTH]);
  assert.equal(cloth.materials[0].sheenModel, "charlie");
  assert.notEqual(cloth.materials[0].key, bundle.materials[0].key, "the model is part of the material's identity");
  h.renderer.render(cloth, { width: 64, height: 64 }); await flushAsyncWork(); h.renderer.render(cloth, { width: 64, height: 64 });
  assert.equal(withLobe(), 1, "one sheen program compiles on first use");
  h.renderer.render(cloth, { width: 64, height: 64 });
  assert.equal(withLobe(), 1, "and is reused");
});

for (const fresh of [true, false]) test(`WebGPU builds the sheen module for a material that names the model and no other (${fresh ? "sources" : "shipped chunks"})`, async (t) => {
  const h = await createBoardWebGPUHarness({ fresh });
  t.after(() => h.renderer.dispose());
  const api = h.env.context.__gosx_scene3d_api;
  const modules = () => h.fake.state.shaderModules.filter((m) => m.code && m.code.includes("gosxSheenLobe"));
  const plain = clothBundle(api, [PLAIN]);
  h.renderer.render(plain, { width: 64, height: 64 }); await flushAsyncWork(); h.renderer.render(plain, { width: 64, height: 64 });
  assert.equal(modules().length, 0, "no module with the lobe for a material that names no model");
  const cloth = clothBundle(api, [CLOTH]);
  h.renderer.render(cloth, { width: 64, height: 64 }); await flushAsyncWork(); h.renderer.render(cloth, { width: 64, height: 64 });
  assert.ok(modules().length >= 1, "a sheen module exists once a cloth material draws");
  assert.ok(modules().every((m) => /^pbr-frag-sheen-charlie/.test(m.label)), "labelled by variant");
  const n = modules().length;
  h.renderer.render(cloth, { width: 64, height: 64 });
  assert.equal(modules().length, n, "and is built once");
});
