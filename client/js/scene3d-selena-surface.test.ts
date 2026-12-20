"use strict";
// Selena surface-kind materials: both renderers splice the material's hook
// into their standard PBR fragment in place of the material block, so the
// surface shares the standard lighting. The hook fixture comes from
// scene/testdata/selena/surface-rock.sel; scene/selena_surface_test.go keeps it
// in step with the Selena compiler.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path"), vm = require("node:vm");
const { readBuilt } = require("./built-runtime.ts");
const { execFileSync } = require("node:child_process");
const { createContext } = require("./runtime-test-harness.ts");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const ts = require("node:module").createRequire(path.join(__dirname, "../runtime/package.json"))("typescript");

const fixture = path.join(__dirname, "testdata", "selena-surface");

function rendererContext(backend) {
  const env = createContext({});
  for (const file of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts", "11-scene-math.ts", "13-scene-material.ts", "16c1-scene-detail.ts", "16c2-scene-selena-lighting.ts"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "bootstrap-src", file), "utf8"), env.context);
  }
  const core = fs.readFileSync(path.join(__dirname, "bootstrap-src", "10-runtime-scene-core.ts"), "utf8");
  vm.runInContext(core.slice(0, core.indexOf("// Scene3D shared API")), env.context);
  vm.runInContext(ts.transpileModule(readSceneRendererBackendSrc(backend), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, env.context);
  return env.context;
}

function surfaceMaterial() {
  return {
    kind: "custom", shaderBackend: "selena",
    shaderLayout: JSON.parse(fs.readFileSync(path.join(fixture, "rock.layout.json"), "utf8")),
    customFragment: fs.readFileSync(path.join(fixture, "rock.glsl"), "utf8"),
    customFragmentWGSL: fs.readFileSync(path.join(fixture, "rock.wgsl"), "utf8"),
    customUniforms: { albedo: "/rock.png", tint: [0.9, 0.85, 0.8], roughness: 0.6 },
  };
}

// validate runs a real shader compiler when it is installed, like the other
// shader tests; CI's shader-validation job installs naga.
function validate(t, tool, args, source, ext) {
  try { execFileSync(tool, ["--version"], { stdio: "ignore" }); } catch (_error) { t.skip(tool + " not on PATH"); return; }
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gosx-surface-")), "shader" + ext);
  fs.writeFileSync(file, source);
  execFileSync(tool, [...args, file], { stdio: ["ignore", "pipe", "pipe"] });
}

function between(source, start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `missing ${start} .. ${end}`);
  return source.slice(a, b);
}

test("WebGPU diagnostics count unsupported custom hooks and accept Selena surfaces", () => {
  const c = rendererContext("webgpu");
  const surface = surfaceMaterial();
  const unsupported = { ...surface, shaderBackend: "custom" };
  const read = (material) => c.webGPUCustomMaterialStats([material]);
  for (const key of ["customMaterialFallbacks", "customWGSLFallbacks", "customUniformFallbacks"]) {
    assert.equal(read(surface)[key], 0, key);
    assert.equal(read(unsupported)[key], 1, key);
  }
});

test("WebGPU splices the surface hook into the standard PBR fragment", (t) => {
  const c = rendererContext("webgpu");
  const base = vm.runInContext("WGSL_PBR_FRAGMENT", c);
  const shader = c.sceneWebGPUSelenaSurfaceFragment(base, surfaceMaterial());
  assert.match(shader, /fn selenaSurface\(selenaGeo : SelenaSurfaceGeo\) -> SelenaSurface/);
  assert.match(shader, /@group\(2\) @binding\(0\) var<uniform> selenaParams : SelenaSurfaceParams;/);
  // The hook's texture names become the standard material slot bindings.
  assert.match(shader, /textureSample\(albedoTex, albedoSamp, selenaGeo\.uv\)/);
  assert.doesNotMatch(shader, /selenaSurfaceTex0/);
  const color = between(shader, "fn gosxPBRColor(in: VertexOutput) -> vec4f {", "@fragment fn fragmentMain");
  assert.match(color, /let gosxS = selenaSurface\(SelenaSurfaceGeo\(in\.worldPos, normalize\(in\.normal\), in\.uv/);
  assert.match(color, /var N = normalize\(gosxS\.normal\);/);
  assert.match(color, /let surfaceClearcoat = gosxS\.clearcoat;/);
  assert.match(color, /var surfaceClearcoatRoughness = gosxS\.clearcoatRoughness;/);
  assert.match(color, /var surfaceTransmission = gosxS\.transmission;/);
  assert.doesNotMatch(color, /let surfaceClearcoatRoughness\b/);
  assert.doesNotMatch(color, /let surfaceTransmission\b/);
  // The material block is gone; the standard lighting is untouched.
  assert.doesNotMatch(color, /material\.albedo|textureSample\(albedoTex|material\.hasNormalMap/);
  for (const shared of ["gosxLayerSetup(NoV, roughness, F0, surfaceClearcoat, surfaceClearcoatRoughness)", "gosxDirectBRDF(N, V, L,", "gosxImageLight(N, V, NoV,", "shadowSlotFactor(", "fog.hasFog"]) {
    assert.ok(color.includes(shared), "surface variant keeps " + shared);
  }
  const standard = between(base, "fn gosxPBRColor(in: VertexOutput) -> vec4f {", "@fragment fn fragmentMain");
  const tail = (source) => source.slice(source.indexOf("    let V = normalize(frame.cameraPos - in.worldPos);"));
  assert.equal(tail(color), tail(standard), "everything after the material block is the standard lighting");
  validate(t, "naga", [], shader, ".wgsl");
});

test("WebGL splices the surface hook into the standard PBR fragment", (t) => {
  const c = rendererContext("webgl");
  const base = vm.runInContext("SCENE_PBR_FRAGMENT_SOURCE", c);
  const shader = c.sceneWebGLSelenaSurfaceFragment(base, surfaceMaterial());
  assert.match(shader, /#define selenaSurfaceTex0 u_albedoMap\n/);
  assert.match(shader, /uniform vec3 selena_tint;/);
  assert.match(shader, /SelenaSurface selenaSurface\(SelenaSurfaceGeo selenaGeo\)/);
  const main = shader.slice(shader.indexOf("void main() {"));
  assert.match(main, /SelenaSurface gosxS = selenaSurface\(SelenaSurfaceGeo\(v_worldPosition, normalize\(v_normal\), v_uv/);
  assert.match(main, /if \(u_unlit\) \{/, "the unlit branch stays");
  assert.doesNotMatch(main, /vec3 albedo = u_albedo;|u_hasAlbedoMap|u_hasNormalMap/);
  const tail = (source) => source.slice(source.indexOf("    vec3 V = normalize(u_cameraPosition - v_worldPosition);"));
  assert.equal(tail(main), tail(base.slice(base.indexOf("void main() {"))), "everything after the material block is the standard lighting");
  validate(t, "glslangValidator", [], c.scenePBRFragmentSourceForContext({ getExtension: () => null, getParameter: () => 16 }, shader), ".frag");
});

test("a surface hook that reads geo.color owns the instance color on both backends", () => {
  const cases = [["webgpu", "WGSL_PBR_FRAGMENT", "sceneWebGPUSelenaSurfaceFragment", "customFragmentWGSL", /var albedo = gosxS\.baseColor \* in\.instanceColor\.rgb;/, /var albedo = gosxS\.baseColor;/],
    ["webgl", "SCENE_PBR_FRAGMENT_SOURCE", "sceneWebGLSelenaSurfaceFragment", "customFragment", /vec3 albedo = gosxS\.baseColor \* v_instanceColor\.rgb;/, /vec3 albedo = gosxS\.baseColor;/]];
  for (const [backend, base, splice, field, multiplied, owned] of cases) {
    const c = rendererContext(backend);
    const source = vm.runInContext(base, c);
    const plain = surfaceMaterial();
    assert.doesNotMatch(plain[field], /selenaGeo\.color/);
    assert.match(c[splice](source, plain), multiplied, backend + ": a hook that ignores geo.color keeps the multiply");
    const reads = surfaceMaterial();
    reads[field] = reads[field].replace(/(\n  \w+ c = )/, "$1selenaGeo.color.rgb * ");
    assert.match(reads[field], /selenaGeo\.color\.rgb/);
    const shader = c[splice](source, reads);
    assert.match(shader, owned, backend + ": a hook that reads geo.color gets no multiply");
    assert.doesNotMatch(shader, /baseColor \* (in|v)_?\.?instanceColor/);
    assert.match(shader, /instanceColor\.a/, "the alpha coverage term stays");
  }
});

test("WebGL builds an instanced surface program from the instanced vertex stage", () => {
  const c = rendererContext("webgl");
  const sources = [], names = [];
  const gl = new Proxy({ VERTEX_SHADER: 35633, FRAGMENT_SHADER: 35632, COMPILE_STATUS: 35713, LINK_STATUS: 35714,
    createShader: (type) => ({ type }), shaderSource: (shader, source) => { shader.source = source; sources.push(source); },
    getShaderParameter: () => true, createProgram: () => ({}), getProgramParameter: () => true, getExtension: () => null,
    getAttribLocation: (_p, name) => (names.push(name), names.length), getUniformLocation: (_p, name) => ({ name }),
  }, { get: (target, key) => key in target ? target[key] : () => null });
  const cache = new Map();
  const material = surfaceMaterial();
  const info = c.sceneWebGLSelenaSurfaceProgram(gl, cache, material, "instanced");
  assert.ok(info && info.program, "an instanced surface program is built and ready");
  assert.match(sources[0], /a_instanceMatrix/, "the vertex stage is the instanced one");
  assert.match(sources[1], /SelenaSurface gosxS = selenaSurface\(/, "the fragment carries the hook");
  assert.ok(info.attributes.instanceMatrix >= 0 && info.attributes.instanceColor >= 0 && info.uniforms.hasInstanceColor, "instanced locations are cached");
  assert.ok(Array.isArray(info.surface) && info.surface.length > 0, "the hook's params are bound");
  assert.equal(c.sceneWebGLSelenaSurfaceProgram(gl, cache, material, "instanced"), info, "one program per hook");
  const plain = c.sceneWebGLSelenaSurfaceProgram(gl, cache, material, false);
  assert.notEqual(plain, info, "instanced and static programs are cached apart");
  assert.equal(c.sceneWebGLSelenaSurfaceProgram(gl, cache, { kind: "standard" }, "instanced"), null);
  assert.equal(c.sceneWebGLSelenaSurfaceProgram(gl, cache, null, "instanced"), null);
});

test("WebGPU instanced pipelines take a surface variant's layout and fragment", () => {
  const created = [];
  const c = rendererContext("webgpu");
  const state = {
    pipelineCache: {}, targetFormat: "rgba8unorm", activeSampleCount: 1, selectiveBloom: false, pbrShadowsActive: true,
    pbrPipelineLayout: "pbr-layout", pbrFragmentModule: "pbr-frag", pbrInstancedVertexModule: "instanced-vertex",
    detailResources: { pipelineLayout: "detail-layout", fragment: "detail-frag" },
  };
  const device = {
    pushErrorScope() {},
    popErrorScope: async () => null,
    createRenderPipeline(desc) { created.push(desc); return desc; },
  };
  const surface = { key: "surface0", pipelineLayout: "surface-layout", fragment: "surface-frag" };
  const create = (variant) => c.getPBRInstancedPipeline(state, device, "alpha", false, variant);
  const plain = create(false), detail = create(true), hooked = create(surface);
  assert.deepEqual(created.map(desc => [desc.layout, desc.fragment.module]), [["pbr-layout", "pbr-frag"], ["detail-layout", "detail-frag"], ["surface-layout", "surface-frag"]]);
  assert.ok(created.every(desc => desc.vertex.module === "instanced-vertex"), "every variant uses the instanced vertex stage");
  assert.equal(created[2].fragment.targets[0].blend.color.srcFactor, "src-alpha");
  assert.equal(create(surface), hooked, "one pipeline per variant");
  assert.equal(new Set([plain, detail, hooked]).size, 3);
  // The surface fragment reads these vertex outputs; the instanced vertex stage must declare them.
  const vertex = vm.runInContext("WGSL_PBR_INSTANCED_VERTEX", c);
  const output = between(vertex, "struct VertexOutput {", "};");
  for (const field of ["worldPos", "normal", "uv", "tangent", "bitangent", "instanceColor"]) assert.ok(output.includes(field + ":"), "VertexOutput has " + field);
});

test("both standard fragments still validate with the shared BRDF", (t) => {
  validate(t, "naga", [], vm.runInContext("WGSL_PBR_FRAGMENT", rendererContext("webgpu")), ".wgsl");
  validate(t, "glslangValidator", [], vm.runInContext("SCENE_PBR_FRAGMENT_SOURCE", rendererContext("webgl")), ".frag");
});

test("only usable surface-kind Selena materials take the surface path", () => {
  for (const [backend, hook, field] of [["webgpu", "sceneWebGPUSelenaSurfaceHook", "customFragmentWGSL"], ["webgl", "sceneWebGLSelenaSurfaceHook", "customFragment"]]) {
    const c = rendererContext(backend);
    const surface = surfaceMaterial();
    assert.ok(c[hook](surface).includes("selenaSurface("));
    assert.equal(c[hook]({ ...surface, shaderBackend: "" }), "");
    assert.equal(c[hook]({ ...surface, shaderLayout: { ...surface.shaderLayout, kind: "mesh" } }), "");
    assert.equal(c[hook]({ ...surface, shaderLayout: { ...surface.shaderLayout, surface: { ...surface.shaderLayout.surface, abi: "selena.surface.v2" } } }), "");
    assert.equal(c[hook]({ ...surface, [field]: "  " }), "");
    assert.equal(c[hook](null), "");
  }
  const c = rendererContext("webgpu");
  assert.equal(c.sceneWebGPUIsSelenaMaterial(surfaceMaterial()), false, "a surface hook is not a full Selena pipeline");
});

test("surface textures ride the standard slots with their color space and REPEAT wrap", () => {
  for (const [backend, map] of [["webgpu", "sceneWebGPUSelenaSurfaceTextures"], ["webgl", "sceneWebGLSelenaSurfaceTextures"]]) {
    const c = rendererContext(backend);
    const material = surfaceMaterial();
    material.textureDescriptors = { thickness: { uri: "/t.png" }, normal: { uri: "/stale.png" } };
    material.shaderLayout.surfaceTextures = [{ name: "albedo", uri: " /rock.png ", colorSpace: "srgb" }, { name: "rough", uri: "/r.png", colorSpace: "linear" }];
    c[map](material);
    const d = material.textureDescriptors;
    assert.deepEqual({ ...d.baseColor }, { uri: "/rock.png", role: "base-color", colorSpace: "srgb", view: "2d", wrapS: 10497, wrapT: 10497 });
    assert.deepEqual({ ...d.normal }, { uri: "/r.png", role: "data", colorSpace: "linear", view: "2d", wrapS: 10497, wrapT: 10497 });
    assert.equal(d.roughness, undefined);
    assert.equal(d.thickness.uri, "/t.png", "unrelated slots survive");
    const first = material.textureDescriptors;
    c[map](material);
    assert.equal(material.textureDescriptors, first, "the mapping runs once per material record");
  }
});

test("WebGL picks the surface program, waits for it, and uploads prefixed params", () => {
  const c = rendererContext("webgl");
  let created = 0;
  c.sceneWebGLCreateSelenaSurfaceProgram = (_gl, _material, skinned) => { created++; return { program: { skinned }, uniforms: {}, surface: [] }; };
  const cache = new Map(), gl = {};
  const custom = () => "custom";
  const material = surfaceMaterial();
  const info = c.sceneWebGLAuthoredProgram(gl, cache, material, false, custom);
  assert.equal(info.program.skinned, false);
  assert.equal(c.sceneWebGLAuthoredProgram(gl, cache, material, false, custom), info);
  assert.equal(c.sceneWebGLAuthoredProgram(gl, cache, material, true, custom).program.skinned, true);
  assert.equal(created, 2, "one program per hook and skinning variant");
  assert.equal(c.sceneWebGLAuthoredProgram(gl, cache, { kind: "custom" }, false, custom), "custom");
  assert.equal(c.sceneWebGLAuthoredProgram(gl, cache, { kind: "custom" }, true, custom), null);

  const calls = [];
  const record = (loc, ...values) => calls.push([loc, values.length === 1 && typeof values[0] === "object" ? Array.from(values[0]) : (values.length === 1 ? values[0] : values)]);
  const upload = {};
  for (const name of ["uniform1f", "uniform2f", "uniform3f", "uniform4f", "uniform1fv", "uniform2fv", "uniform3fv", "uniform4fv", "uniformMatrix3fv", "uniformMatrix4fv"]) upload[name] = record;
  const fields = material.shaderLayout.uniformBlock.fields;
  const params = fields.map((field) => ({ field, location: "selena_" + field.name }));
  c.sceneWebGLUploadSelenaSurface(upload, { surface: params }, material, (m, _layout, field) => m.customUniforms[field.name]);
  assert.deepEqual(calls.map((call) => call[0]).sort(), params.map((p) => p.location).sort());
  assert.ok(calls.some((call) => call[0] === "selena_roughness" && Math.abs(call[1] - 0.6) < 1e-6));
  c.sceneWebGLUploadSelenaSurface(upload, { uniforms: {} }, material, () => { throw new Error("a non-surface program uploads nothing"); });
});

test("WebGPU surface alpha cutoff is an explicit fragment variant", (t) => {
  const c = rendererContext("webgpu");
  const base = vm.runInContext("WGSL_PBR_FRAGMENT", c);
  c.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
  c.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  const device = {
    createBuffer: (desc) => ({ desc, destroyed: false, destroy() { this.destroyed = true; } }),
    createBindGroupLayout: (desc) => ({ desc }), createPipelineLayout: (desc) => ({ desc }),
    createShaderModule: (desc) => ({ desc }), createBindGroup: (desc) => ({ desc }),
  };
  const resources = c.sceneWebGPUSelenaSurfaceResources();
  const material = surfaceMaterial();
  const variant = (source) => c.sceneWebGPUSelenaSurfaceVariant(device, resources, material, "frame", "material", source);

  const defaultVariant = variant(base);
  const defaultCode = defaultVariant.fragment.desc.code;
  const alphaCheck = "if (alphaEnabled && coverage < cutoff) { discard; }";
  assert.ok(!defaultCode.includes(alphaCheck));

  material.alphaCutoff = 0;
  const explicitZero = variant(base);
  const explicitCode = explicitZero.fragment.desc.code;
  assert.notEqual(explicitCode, defaultCode);
  assert.ok(explicitCode.includes(alphaCheck));

  material.alphaCutoff = 0.5;
  const explicitHalf = variant(base);
  assert.strictEqual(explicitHalf, explicitZero, "explicit alpha cutoff values share a fragment variant");
  assert.equal(explicitHalf.fragment.desc.code, explicitCode);

  delete material.alphaCutoff;
  const zeroSlotDefault = c.sceneWebGPUSelenaSurfaceVariantLookup(device, resources, material, ["frame", "material"], { fragment: base, vertex: "", instanced: "" }, false, true);
  const zeroSlotDefaultCode = zeroSlotDefault.fragment.desc.code;
  assert.ok(!zeroSlotDefaultCode.includes("discard"));
  assert.ok(defaultCode.includes("gosxObject.cut[1]"), "default variant retains cutaway handling");
  assert.strictEqual(variant(base), defaultVariant, "removing the alpha cutoff returns the original variant");

  material.alphaCutoff = 0.5;
  const zeroSlotHalf = c.sceneWebGPUSelenaSurfaceVariantLookup(device, resources, material, ["frame", "material"], { fragment: base, vertex: "", instanced: "" }, false, true);
  const zeroSlotHalfCode = zeroSlotHalf.fragment.desc.code;
  assert.ok(zeroSlotHalfCode.includes(alphaCheck));
  assert.ok(!zeroSlotHalfCode.includes("gosxObject.cut[1]"));

  validate(t, "naga", [], defaultCode, ".wgsl");
  validate(t, "naga", [], explicitCode, ".wgsl");
  validate(t, "naga", [], zeroSlotDefaultCode, ".wgsl");
  validate(t, "naga", [], zeroSlotHalfCode, ".wgsl");
});

test("WebGPU surface variants simplify lobes only when anisotropy and iridescence are unused", () => {
  const c = rendererContext("webgpu");
  const base = vm.runInContext("WGSL_PBR_FRAGMENT", c);
  c.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
  c.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  const device = {
    createBuffer: (desc) => ({ desc, destroyed: false, destroy() { this.destroyed = true; } }),
    createBindGroupLayout: (desc) => ({ desc }), createPipelineLayout: (desc) => ({ desc }),
    createShaderModule: (desc) => ({ desc }), createBindGroup: (desc) => ({ desc }),
  };
  const resources = c.sceneWebGPUSelenaSurfaceResources();
  const material = surfaceMaterial();
  const variant = () => c.sceneWebGPUSelenaSurfaceVariant(device, resources, material, "frame", "material", base);
  const simplified = "const gosxUseAnisotropy: bool = false;";

  const original = variant();
  assert.ok(original.fragment.desc.code.includes(simplified), "v1's explicit outputs simplify unused lobes");
  assert.ok(original.fragment.desc.code.includes("let iridescence = clamp(0.0, 0.0, 1.0)"), "the simplified variant specializes unused iridescence");
  material.iridescence = 0.4;
  const generic = variant();
  assert.ok(generic.fragment.desc.code.includes("let iridescence = clamp(material.iridescence, 0.0, 1.0)"), "the generic variant reads material iridescence");
  delete material.iridescence;
  material.anisotropy = 0;
  material.iridescence = 0;
  assert.strictEqual(variant(), original, "zero-valued surface scalars share the simplified cache entry");
  delete material.anisotropy;
  delete material.iridescence;
  for (const [field, value] of [["anisotropy", 0.4], ["iridescence", 0.4]]) {
    material[field] = value;
    assert.ok(!variant().fragment.desc.code.includes(simplified), field + " keeps general lobes");
    material[field] = 0;
    assert.strictEqual(variant(), original, field + " returning to zero reuses the simplified cache entry");
    delete material[field];
  }
  material.anisotropyMap = "/anisotropy.png";
  assert.ok(!variant().fragment.desc.code.includes(simplified), "an anisotropy map keeps general lobes");
  delete material.anisotropyMap;

  const explicitOutput = surfaceMaterial();
  explicitOutput.shaderLayout.surface.outputs = ["baseColor"];
  assert.ok(c.sceneWebGPUSelenaSurfaceVariantOptions(explicitOutput, explicitOutput.shaderLayout.surface, false).simpleLobes, "explicit outputs without either lobe allow simplification");
  for (const output of ["anisotropy", "iridescence"]) {
    const withLobe = surfaceMaterial();
    withLobe.shaderLayout.surface.outputs = [output];
    assert.equal(c.sceneWebGPUSelenaSurfaceVariantOptions(withLobe, withLobe.shaderLayout.surface, false).simpleLobes, false, "explicit " + output + " output preserves general lobes");
  }
  for (const [abi, version] of [["selena.surface.v2", 2], ["selena.surface.v3", 3]]) {
    const omitted = surfaceMaterial();
    omitted.shaderLayout.surface.abi = abi;
    omitted.shaderLayout.surface.version = version;
    delete omitted.shaderLayout.surface.outputs;
    const omittedOptions = c.sceneWebGPUSelenaSurfaceVariantOptions(omitted, omitted.shaderLayout.surface, false);
    assert.equal(omittedOptions.simpleLobes, false, abi + " with omitted outputs preserves general lobes");
    assert.equal(c.sceneWebGPUSelenaSurfaceMeta(omitted).version, version, abi + " omitted metadata selects version " + version);
    const explicit = surfaceMaterial();
    explicit.shaderLayout.surface.abi = abi;
    explicit.shaderLayout.surface.version = version;
    explicit.shaderLayout.surface.outputs = ["baseColor"];
    const explicitOptions = c.sceneWebGPUSelenaSurfaceVariantOptions(explicit, explicit.shaderLayout.surface, false);
    assert.equal(explicitOptions.simpleLobes, true, abi + " explicit outputs permit simplification");
    assert.equal(c.sceneWebGPUSelenaSurfaceMeta(explicit).version, version, abi + " explicit metadata selects version " + version);
  }
});

test("WebGPU Selena hard-cascade-pair resource specializes and reuses fragment variants", () => {
  const c = rendererContext("webgpu");
  const base = vm.runInContext("WGSL_PBR_FRAGMENT", c);
  c.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
  c.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  const device = {
    createBuffer: (desc) => ({ desc, destroyed: false, destroy() { this.destroyed = true; } }),
    createBindGroupLayout: (desc) => ({ desc }), createPipelineLayout: (desc) => ({ desc }),
    createShaderModule: (desc) => ({ desc }), createBindGroup: (desc) => ({ desc }),
  };
  const resources = c.sceneWebGPUSelenaSurfaceResources();
  const material = surfaceMaterial();
  const layouts = ["frame", "material"];
  const modules = { fragment: base, vertex: "", instanced: "" };
  const lookup = () => c.sceneWebGPUSelenaSurfaceVariantLookup(device, resources, material, layouts, modules, false, true);
  const condition = (enabled) => "const gosxHardCascadePair: bool = " + enabled + ";";

  const original = lookup();
  const originalCode = original.fragment.desc.code;
  assert.ok(originalCode.includes(condition("false")), "the default variant disables hard cascade pairs");

  resources.hardCascadePair = true;
  const paired = lookup();
  const pairedCode = paired.fragment.desc.code;
  assert.notStrictEqual(paired, original, "enabling hard cascade pairs compiles a fresh variant");
  assert.ok(pairedCode.includes(condition("true")));
  assert.strictEqual(lookup(), paired, "the enabled variant is reused");
  assert.match(pairedCode, /if \(material\.receiveShadow != 0u && i32\(i\) == shadow\.lightIndex\.x\) \{ shadowAtten = shadowSlotFactor\(shadowMap0, shadowSampler0, shadow\.slot0, in\.worldPos\); \}/, "primary shadow map sampling is gated by material.receiveShadow");
  assert.match(pairedCode, /if \(!gosxHardCascadePair && material\.receiveShadow != 0u && i32\(i\) == shadow\.lightIndex\.y\) \{ shadowAtten = shadowSlotFactor\(shadowMap1, shadowSampler1, shadow\.slot1, in\.worldPos\); \}/, "secondary shadow map sampling is guarded by hard-cascade-pair mode");
  assert.ok(pairedCode.includes("var atlasAtten: f32 = 1.0;"), "atlas attenuation is initialized");
  assert.match(pairedCode, /if \(!gosxHardCascadePair && material\.receiveShadow != 0u && shadowAtlas\.lightCount > 0u\) \{ atlasAtten = gosxSampleShadowAtlas\(i32\(i\), in\.worldPos\); \}/, "atlas sampling is guarded by hard-cascade-pair mode");
  assert.ok(pairedCode.includes("    if (gosxHardCascadePair) {"), "paired variant specializes cascade selection");
  assert.match(pairedCode, /if \(c == 0u\) \{ let first = shadowCascadeTaps\(map, samp, slot, 0u, worldPos\); if \(t <= 0\.0\) \{ return first; \} return mix\(first, shadowCascadeTaps\(map, samp, slot, 1u, worldPos\), t\); \}/, "cascade taps for 0u and 1u are mixed");
  assert.ok(pairedCode.includes("shadowCascadeTaps(map, samp, slot, 1u, worldPos); if (t > 0.0) { return mix(last, 1.0, t); }"), "the second cascade tap blends to fully lit");
  for (let i = 0; i < 4; i++) {
    assert.ok(pairedCode.includes(`textureSampleCompareLevel(map, samp, clamp(uv + kShadowHard4[${i}] * texel`), `hard-shadow tap ${i} remains available`);
  }

  resources.hardCascadePair = false;
  assert.strictEqual(lookup(), original, "disabling hard cascade pairs returns the exact original variant");
  resources.hardCascadePair = undefined;
  assert.strictEqual(lookup(), original, "an undefined resource also returns the original variant");
});

test("WebGPU surface rect-area census specializes variants only after confirmation", () => {
  const c = rendererContext("webgpu");
  const base = vm.runInContext("WGSL_PBR_FRAGMENT", c).replaceAll("lightType", "_l");
  c.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
  c.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  const device = {
    createBuffer: (desc) => ({ desc, destroyed: false, destroy() { this.destroyed = true; } }),
    createBindGroupLayout: (desc) => ({ desc }), createPipelineLayout: (desc) => ({ desc }),
    createShaderModule: (desc) => ({ desc }), createBindGroup: (desc) => ({ desc }),
  };
  const resources = c.sceneWebGPUSelenaSurfaceResources();
  const material = surfaceMaterial();
  const layouts = ["frame", "material"];
  const modules = { fragment: base, vertex: "", instanced: "" };
  const lookup = () => c.sceneWebGPUSelenaSurfaceVariantLookup(device, resources, material, layouts, modules, false, true);
  const fullCondition = "const gosxUseRectArea: bool = true;";
  const simplifiedCondition = "const gosxUseRectArea: bool = false;";

  const original = lookup();
  const originalCode = original.fragment.desc.code;
  assert.ok(originalCode.includes(fullCondition), "before census confirmation the full rect-area code is retained");
  assert.ok(!originalCode.includes(simplifiedCondition));
  const unknownResources = c.sceneWebGPUSelenaSurfaceResources();
  const unknownMaterial = surfaceMaterial();
  const unknownLookup = () => c.sceneWebGPUSelenaSurfaceVariantLookup(device, unknownResources, unknownMaterial, layouts, modules, false, true);
  const unknownOriginal = unknownLookup();
  c.sceneWebGPUSelenaSurfaceFrame(unknownResources, {});
  assert.strictEqual(unknownLookup(), unknownOriginal, "an unknown host does not specialize or stale the memo");
  c.sceneWebGPUSelenaSurfaceFrame(unknownResources, { rectArea: null });
  assert.strictEqual(unknownLookup(), unknownOriginal, "an unknown rect-area count keeps the full variant");

  c.sceneWebGPUSelenaSurfaceFrame(resources, { rectArea: 0 });
  const noRect = lookup();
  const noRectCode = noRect.fragment.desc.code;
  assert.notStrictEqual(noRect, original);
  assert.ok(noRectCode.includes(simplifiedCondition), "a confirmed zero count compiles the rect-area branch away");
  assert.ok(noRectCode.includes("gosxUseRectArea && _l == 5u"), "specialization preserves the rect-area guard under local minification");
  for (let i = 0; i < 3; i++) {
    c.sceneWebGPUSelenaSurfaceFrame(resources, { rectArea: 0 });
    assert.strictEqual(lookup(), noRect, "repeated zero frames reuse the simplified variant");
  }

  c.sceneWebGPUSelenaSurfaceFrame(resources, { rectArea: 1 });
  const withRect = lookup();
  assert.notStrictEqual(withRect, noRect);
  assert.strictEqual(withRect, original, "a positive count returns to the original full variant");
  assert.ok(withRect.fragment.desc.code.includes(fullCondition));
  assert.ok(!withRect.fragment.desc.code.includes(simplifiedCondition));
  for (let i = 0; i < 3; i++) {
    c.sceneWebGPUSelenaSurfaceFrame(resources, { rectArea: 0 });
    assert.strictEqual(lookup(), withRect, "the full variant stays sticky after a positive count");
  }

  const unconfirmedResources = c.sceneWebGPUSelenaSurfaceResources();
  const unconfirmedMaterial = surfaceMaterial();
  c.sceneWebGPUSelenaSurfaceFrame(unconfirmedResources);
  const unconfirmed = c.sceneWebGPUSelenaSurfaceVariantLookup(device, unconfirmedResources, unconfirmedMaterial, layouts, modules, false, true);
  assert.ok(unconfirmed.fragment.desc.code.includes(fullCondition), "a resource with no census remains full");
  assert.ok(!unconfirmed.fragment.desc.code.includes(simplifiedCondition));
});

test("WebGPU reuses surface variants by hook string without retaining hook text in cache keys", () => {
  const c = rendererContext("webgpu");
  c.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
  c.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  const device = {
    queue: { writeBuffer() {} },
    createBuffer: (desc) => ({ desc, destroyed: false, destroy() { this.destroyed = true; } }),
    createBindGroupLayout: (desc) => ({ desc }), createPipelineLayout: (desc) => ({ desc }),
    createShaderModule: (desc) => ({ desc }), createBindGroup: (desc) => ({ desc }),
  };
  const resources = c.sceneWebGPUSelenaSurfaceResources();
  const base = vm.runInContext("WGSL_PBR_FRAGMENT", c);
  const hook = surfaceMaterial().customFragmentWGSL.trim();
  const variant = (hookText) => {
    const material = { ...surfaceMaterial(), customFragmentWGSL: hookText };
    return c.sceneWebGPUSelenaSurfaceVariant(device, resources, material, "frame", "material", base);
  };
  const first = variant(hook);
  assert.equal(variant((" " + hook).slice(1)), first, "identical cloned hook strings share the cached variant");
  const changed = variant(hook + "\n// distinct");
  assert.notEqual(changed, first, "a changed fragment hook gets a distinct variant");
  assert.equal(variant(hook), first, "switching back to the original hook reuses its variant");
  assert.ok(Array.from(resources.variants.keys()).every((key) => !String(key).includes(hook)), "variant cache keys do not retain the full customFragmentWGSL text");
  c.sceneWebGPUDisposeSelenaSurfaces(resources);
});

test("WebGPU retires idle Selena surface state and clears hook IDs on disposal", () => {
  const c = rendererContext("webgpu");
  c.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
  c.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  const device = {
    queue: { writeBuffer() {} },
    createBuffer: (desc) => ({ desc, destroyed: false, destroy() { this.destroyed = true; } }),
    createBindGroupLayout: (desc) => ({ desc }), createPipelineLayout: (desc) => ({ desc }),
    createShaderModule: (desc) => ({ desc }), createBindGroup: (desc) => ({ desc }),
  };
  const resources = c.sceneWebGPUSelenaSurfaceResources();
  const base = vm.runInContext("WGSL_PBR_FRAGMENT", c);
  const idleMaterial = surfaceMaterial();
  const liveMaterial = surfaceMaterial();
  const variant = (material) => c.sceneWebGPUSelenaSurfaceVariant(device, resources, material, "frame", "material", base);
  const frame = { time: 0 };
  const idleGroup = c.sceneWebGPUSelenaSurfaceGroup(device, resources, idleMaterial, variant(idleMaterial), frame);
  const liveVariant = variant(liveMaterial);
  const liveGroup = c.sceneWebGPUSelenaSurfaceGroup(device, resources, liveMaterial, liveVariant, frame);
  const bufferOf = (group) => group.desc.entries.find((entry) => entry.resource && entry.resource.buffer).resource.buffer;
  const idleBuffer = bufferOf(idleGroup);
  const liveBuffer = bufferOf(liveGroup);
  let invalidations = 0;
  const bundles = { invalidate() { invalidations++; } };
  for (let i = 0; i < 193; i++) {
    assert.equal(c.sceneWebGPUSelenaSurfaceGroup(device, resources, liveMaterial, liveVariant, frame), liveGroup, "the active material keeps its bind group stable");
    c.sceneWebGPUSelenaSurfaceFrame(resources, undefined, bundles);
  }
  assert.equal(idleBuffer.destroyed, true, "the idle material's state buffer is retired");
  assert.equal(liveBuffer.destroyed, false, "the active material's state buffer remains live");
  assert.ok(invalidations > 0, "retiring cached state invalidates render bundles");
  assert.equal(c.sceneWebGPUSelenaSurfaceGroup(device, resources, liveMaterial, liveVariant, frame), liveGroup, "the live bind group remains stable after retirement");
  const rebound = c.sceneWebGPUSelenaSurfaceGroup(device, resources, idleMaterial, variant(idleMaterial), frame);
  assert.notEqual(rebound, idleGroup, "rebinding a retired material creates a fresh group");
  assert.equal(bufferOf(rebound).destroyed, false, "the new group's state buffer is usable");
  assert.ok(resources.hookIds.size > 0);
  c.sceneWebGPUDisposeSelenaSurfaces(resources);
  assert.equal(resources.hookIds.size, 0, "disposing surfaces clears the hook ID map");
});

test("WebGPU retains one @group(2) buffer and uploads changed surface parameters", () => {
  const c = rendererContext("webgpu");
  c.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
  c.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  const writes = [];
  const device = {
    queue: { writeBuffer(buffer, offset, data, start = 0, size = data.length) {
      writes.push([buffer, offset, Array.from(data.subarray(start, start + size))]);
    } },
    createBuffer: (desc) => ({ desc, destroyed: false, destroy() { this.destroyed = true; } }),
    createBindGroupLayout: (desc) => ({ desc }), createPipelineLayout: (desc) => ({ desc }),
    createShaderModule: (desc) => ({ desc }), createBindGroup: (desc) => ({ desc }),
  };
  const resources = c.sceneWebGPUSelenaSurfaceResources();
  const material = surfaceMaterial();
  const variant = c.sceneWebGPUSelenaSurfaceVariant(device, resources, material, "frame", "material", vm.runInContext("WGSL_PBR_FRAGMENT", c));
  assert.deepEqual(Array.from(variant.pipelineLayout.desc.bindGroupLayouts.slice(0, 2)), ["frame", "material"]);
  assert.equal(variant.pipelineLayout.desc.bindGroupLayouts.length, 3);
  assert.equal(c.sceneWebGPUSelenaSurfaceVariant(device, resources, surfaceMaterial(), "frame", "material", ""), variant, "materials with one hook share a variant");
  assert.equal(c.sceneWebGPUSelenaSurfaceVariant(device, resources, { kind: "standard" }, "frame", "material", ""), null);
  const frame = { time: 0 };
  c.sceneWebGPUSelenaSurfaceFrame(resources);
  const group = c.sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame);
  const layout = material.shaderLayout;
  let layoutReads = 0;
  Object.defineProperty(material, "shaderLayout", {
    configurable: true,
    enumerable: true,
    get() { layoutReads++; return layout; },
  });
  assert.equal(c.sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame), group);
  assert.equal(layoutReads, 0, "a repeated same-frame call does not read the shader layout");
  Object.defineProperty(material, "shaderLayout", { configurable: true, enumerable: true, writable: true, value: layout });
  assert.equal(writes.length, 1, "one upload per frame");
  const fields = Object.fromEntries(material.shaderLayout.uniformBlock.fields.map((f) => [f.name, f.offset / 4]));
  const data = writes[0][2];
  assert.ok(Math.abs(data[fields.roughness] - 0.6) < 1e-6);
  assert.deepEqual(data.slice(fields.tint, fields.tint + 3).map((v) => Math.round(v * 100) / 100), [0.9, 0.85, 0.8]);
  c.sceneWebGPUSelenaSurfaceFrame(resources);
  c.sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame);
  assert.equal(writes.length, 1, "unchanged parameters stay on the GPU");
  const buffer = writes[0][0];
  material.customUniforms.roughness = 0.25;
  c.sceneWebGPUSelenaSurfaceFrame(resources);
  assert.equal(c.sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame), group);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], [buffer, fields.roughness * 4, [0.25]]);
  for (let i = 0; i < 20; i++) {
    c.sceneWebGPUSelenaSurfaceFrame(resources);
    assert.equal(c.sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame), group);
  }
  assert.equal(writes.length, 2, "many unchanged frames reuse the same group without uploads");
  material.customUniforms.tint[1] = 0.5;
  c.sceneWebGPUSelenaSurfaceFrame(resources);
  assert.equal(c.sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame), group);
  assert.equal(writes.length, 3, "an in-place uniform mutation uploads once");
  assert.deepEqual(writes[2], [buffer, (fields.tint + 1) * 4, [0.5]]);
  material.customUniforms = { ...material.customUniforms, roughness: 0.4 };
  c.sceneWebGPUSelenaSurfaceFrame(resources);
  assert.equal(c.sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame), group);
  assert.equal(writes.length, 4, "replacing the uniforms object uploads its changed value");
  assert.deepEqual(writes[3], [buffer, fields.roughness * 4, [Math.fround(0.4)]]);
  material.shaderLayout.uniformBlock.fields.push(null, {});
  material.customUniforms.roughness = 0.3;
  c.sceneWebGPUSelenaSurfaceFrame(resources);
  assert.equal(c.sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame), group, "malformed appended fields are skipped during changed uploads");
  c.sceneWebGPUDisposeSelenaSurfaces(resources);
  assert.equal(buffer.destroyed, true);
});

test("WebGPU surface groups upload vec2/3/4 arrays, mutations, finite values, and hex colors", () => {
  const c = rendererContext("webgpu");
  c.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
  c.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  const writes: [unknown, number, number[]][] = [];
  const device = {
    queue: { writeBuffer(buffer: unknown, offset: number, data: Float32Array, start = 0, size = data.length) {
      writes.push([buffer, offset, Array.from(data.subarray(start, start + size))]);
    } },
    createBuffer: (desc: any) => ({ desc, destroyed: false, destroy() { this.destroyed = true; } }),
    createBindGroupLayout: (desc: any) => ({ desc }), createPipelineLayout: (desc: any) => ({ desc }),
    createShaderModule: (desc: any) => ({ desc }), createBindGroup: (desc: any) => ({ desc }),
  };
  const resources = c.sceneWebGPUSelenaSurfaceResources();
  const material: any = surfaceMaterial();
  material.shaderLayout = {
    ...material.shaderLayout,
    uniformBlock: {
      ...material.shaderLayout.uniformBlock,
      fields: [
        { name: "pair", type: "vec2", offset: 0, size: 8 },
        { name: "tint", type: "vec3", offset: 16, size: 12 },
        { name: "quad", type: "vec4", offset: 32, size: 16 },
        { name: "time", type: "float", offset: 48, size: 4 },
      ],
      size: 64,
    },
  };
  const pair = [1, 2];
  const tint = vm.runInContext("new Float32Array([0.1, 0.2, 0.3])", c) as Float32Array;
  const quad = new Float32Array([4, 5, 6, 7]);
  material.customUniforms = { pair, tint, quad };
  const variant = c.sceneWebGPUSelenaSurfaceVariant(device, resources, material, "frame", "material", vm.runInContext("WGSL_PBR_FRAGMENT", c));
  const frame: { time: number } = { time: 1.25 };
  const group = c.sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame);
  const fields: { pair: number; tint: number; quad: number; time: number } = { pair: 0, tint: 4, quad: 8, time: 12 };
  const stored = (): Float32Array => {
    const floats = new Float32Array(16);
    for (const [_buffer, offset, values] of writes) floats.set(values, offset / 4);
    return floats;
  };
  let data = stored();
  assert.deepEqual(Array.from(data.slice(fields.pair, fields.pair + 2)), [1, 2]);
  assert.equal(data[fields.time], 1.25, "renderer-owned frame time is uploaded as a float");
  assert.deepEqual(Array.from(data.slice(fields.tint, fields.tint + 3)), Array.from(tint));
  assert.deepEqual(Array.from(data.slice(fields.quad, fields.quad + 4)), Array.from(quad));

  frame.time = 2.5;
  pair[1] = 3;
  tint[2] = 0.75;
  quad[0] = 8;
  c.sceneWebGPUSelenaSurfaceFrame(resources);
  assert.equal(c.sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame), group);
  data = stored();
  assert.equal(data[fields.pair + 1], 3, "in-place array changes reach the buffer");
  assert.equal(data[fields.time], 2.5, "changing frame.time updates the renderer-owned float");
  assert.equal(data[fields.tint + 2], 0.75, "in-place Float32Array changes reach the buffer");
  assert.equal(data[fields.quad], 8, "vec4 Float32Array changes reach the buffer");
  assert.strictEqual(material.customUniforms.pair, pair, "array-valued fields remain intact and separate from frame time");
  assert.strictEqual(material.customUniforms.tint, tint, "typed-array fields remain intact");
  assert.strictEqual(material.customUniforms.quad, quad, "vec4 typed-array fields remain intact");

  pair[0] = NaN;
  tint[1] = Infinity;
  quad[2] = -Infinity;
  c.sceneWebGPUSelenaSurfaceFrame(resources);
  c.sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame);
  data = stored();
  assert.equal(data[fields.pair], 0, "nonfinite vec2 components upload as zero");
  assert.equal(data[fields.tint + 1], 0, "nonfinite vec3 components upload as zero");
  assert.equal(data[fields.quad + 2], 0, "nonfinite vec4 components upload as zero");
  assert.ok(Array.from(data).every(Number.isFinite), "the uniform buffer contains no nonfinite values");

  material.customUniforms.tint = "#336699";
  c.sceneWebGPUSelenaSurfaceFrame(resources);
  c.sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame);
  data = stored();
  const hex = Array.from(data.slice(fields.tint, fields.tint + 3));
  assert.ok(hex.every((value, i) => Math.abs(value - [0x33, 0x66, 0x99][i] / 255) < 1e-7), "switching the vec3 value back to hex uploads its color");
  assert.equal(frame.time, 2.5, "surface uploads preserve renderer-owned frame time");
  c.sceneWebGPUDisposeSelenaSurfaces(resources);
});

// The bundle builder packs the lazy renderer chunks: it strips shader
// indentation (and, for WebGL2, operator spacing) and renames shader locals
// unless a .replace call names them. The surface splice must still find the
// material block in the shipped text, and the names it declares must survive.
test("the surface splice matches the packed shaders in the shipped chunks", () => {
  for (const [backend, chunk, start, albedoRead, end, splice, names] of [
    ["webgpu", "bootstrap-feature-scene3d-webgpu.js", "fn gosxPBRColor(in: VertexOutput) -> vec4f {", /["`\n][ \t]*var albedo = material\.albedo;/, /["`\n]@fragment fn fragmentMain/, "sceneWebGPUSelenaSurfaceFragment",
      ["albedo", "roughness", "metalness", "volumePathLength", "ambientOcclusion", "emissiveColor", "emissiveStrength", "alphaEnabled", "coverage", "cutoff", "blendOpacity", "surfaceClearcoat", "surfaceClearcoatRoughness", "surfaceSheen", "surfaceTransmission"]],
    ["webgl", "bootstrap-feature-scene3d-webgl.js", "void main() {", /["`\n][ \t]*vec3 albedo ?= ?u_albedo;/, /["`\n][ \t]*gosxSpecularOutput ?= ?vec4\(max\(/, "sceneWebGLSelenaSurfaceFragment",
      ["albedo", "roughness", "metalness", "volumePathLength", "ambientOcclusion", "emissiveColor", "emissiveStrength", "masked", "blendTexAlpha", "surfaceClearcoat", "surfaceClearcoatRoughness", "surfaceSheen", "surfaceTransmission"]],
  ]) {
    const code = readBuilt(chunk);
    // The shipped PBR fragment packs multiline shader runs into backtick template
    // literals or JSON string literals. Find its albedo read, entry line, and end.
    const read = code.search(albedoRead);
    assert.ok(read >= 0, `${chunk} ships the ${backend} PBR fragment`);
    const at = code.lastIndexOf(start, read);
    const stop = read + code.slice(read).search(end);
    assert.ok(at >= 0 && stop > read, `${chunk} PBR fragment bounds`);
    const body = code.slice(at, stop).replace(/["`],\s*(?:[A-Za-z_$][\w$]*,\s*)*["`]/g, "\n").replace(/^["`]|["`]$/g, "").replace(/\\"/g, '"');
    const c = rendererContext(backend);
    const spliced = c[splice](body, surfaceMaterial());
    const split = spliced.search(/(?:vec3|let) V ?= ?normalize/);
    for (const name of names) {
      assert.match(spliced.slice(0, split), new RegExp("\\b" + name + "\\b"), `${backend} surface block declares ${name}`);
    }
    for (const name of ["surfaceClearcoat", "surfaceTransmission", "ambientOcclusion", "emissiveColor", "roughness", "albedo"]) {
      assert.match(spliced.slice(split), new RegExp("\\b" + name + "\\b"), `${backend} packed lighting still reads ${name}`);
    }
  }
});

test("WebGL2 shadow-casting retained skinned Selena surface keeps normals/uvs/tangents and rebinds textures across programs", () => {
  const env = createContext({});
  const c: any = env.context;
  vm.runInContext(readBuilt("bootstrap-runtime.js"), c, { filename: "bootstrap-runtime.js" });
  vm.runInContext(readBuilt("bootstrap-feature-scene3d.js"), c, { filename: "bootstrap-feature-scene3d.js" });
  vm.runInContext(readBuilt("bootstrap-feature-scene3d-webgl.js"), c, { filename: "bootstrap-feature-scene3d-webgl.js" });
  const VMFloat32Array: any = vm.runInContext("Float32Array", c);
  const VMUint32Array: any = vm.runInContext("Uint32Array", c);

  let nextProg = 1, nextVAO = 1, nextTex = 1, nextBuf = 1;
  let activeProg: any = null;
  let activeVAO: any = null;
  let activeTexUnit = 0;
  const vaoState = new Map<any, Set<number>>();
  const defaultEnabled = new Set<number>();
  const unitTextures = new Map<number, any>();
  const draws: any[] = [];

  const getEnabledSet = (): Set<number> => {
    if (!activeVAO) return defaultEnabled;
    let s = vaoState.get(activeVAO);
    if (!s) { s = new Set<number>(); vaoState.set(activeVAO, s); }
    return s;
  };

  c.WebGL2RenderingContext = function MockWebGL2() {};
  const progMeta = new Map<any, any>();
  const glTarget: Record<string, any> = Object.assign(Object.create(c.WebGL2RenderingContext.prototype), {
    VERTEX_SHADER: 35633, FRAGMENT_SHADER: 35632, COMPILE_STATUS: 35713, LINK_STATUS: 35714,
    ARRAY_BUFFER: 34962, ELEMENT_ARRAY_BUFFER: 34963, UNIFORM_BUFFER: 35345,
    STATIC_DRAW: 35044, DYNAMIC_DRAW: 35048, FLOAT: 5126, UNSIGNED_INT: 5125, UNSIGNED_BYTE: 5121,
    TRIANGLES: 4, TEXTURE_2D: 3553, TEXTURE_2D_ARRAY: 35866, TEXTURE_CUBE_MAP: 34067,
    TEXTURE0: 33984, RGBA: 6408, RGBA8: 32856, DEPTH_COMPONENT24: 33190, DEPTH_COMPONENT: 6402,
    FRAMEBUFFER: 36160, FRAMEBUFFER_COMPLETE: 36053, COLOR_ATTACHMENT0: 36064, DEPTH_ATTACHMENT: 36096,
    MAX_TEXTURE_IMAGE_UNITS: 34930, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 35661,
    MAX_VERTEX_UNIFORM_VECTORS: 36347, MAX_UNIFORM_BUFFER_BINDINGS: 35375,
    MAX_DRAW_BUFFERS: 34852, MAX_COLOR_ATTACHMENTS: 36063, MAX_SAMPLES: 36183,
    TEXTURE_BINDING_2D: 32873, TEXTURE_BINDING_CUBE_MAP: 34068,
    INVALID_INDEX: 0xffffffff,
    drawingBufferWidth: 320, drawingBufferHeight: 180,
    getParameter: (p: number) => {
      if (p === 32873) return unitTextures.get(activeTexUnit) || null;
      if (p === 34930 || p === 35661) return 16;
      if (p === 36347) return 1024;
      if (p === 35375 || p === 34852 || p === 36063) return 8;
      if (p === 36183) return 4;
      return 0;
    },
    getExtension: () => null,
    createShader: (type: number) => ({ type, source: "" }),
    shaderSource: (sh: any, src: string) => { sh.source = src; },
    getShaderParameter: () => true,
    createProgram: () => {
      const p = { id: nextProg++, attribs: new Map<string, number>(), uniforms: new Map<string, any>(), isSurface: false, isSkinned: false, isShadow: false };
      progMeta.set(p, p);
      return p;
    },
    attachShader: (p: any, sh: any) => {
      if (sh.source.includes("selenaSurface")) p.isSurface = true;
      if (sh.source.includes("a_joints")) p.isSkinned = true;
      if (sh.source.includes("u_lightSpaceMatrix") && !sh.source.includes("gosxDirectBRDF")) p.isShadow = true;
    },
    getProgramParameter: () => true,
    useProgram: (p: any) => { activeProg = p; },
    getAttribLocation: (p: any, name: string) => {
      if (!p) return -1;
      if (!p.attribs.has(name)) {
        const order = ["a_position", "a_normal", "a_uv", "a_tangent", "a_joints", "a_weights", "a_uv1", "a_instanceMatrix", "a_instanceColor"];
        p.attribs.set(name, order.indexOf(name));
      }
      return p.attribs.get(name);
    },
    getUniformLocation: (p: any, name: string) => {
      if (!p) return null;
      if (!p.uniforms.has(name)) p.uniforms.set(name, { progId: p.id, name, val: null });
      return p.uniforms.get(name);
    },
    getUniformBlockIndex: () => 0,
    uniformBlockBinding: () => {},
    uniform1i: (loc: any, v: number) => { if (loc) loc.val = v; },
    createVertexArray: () => ({ id: nextVAO++ }),
    bindVertexArray: (vao: any) => { activeVAO = vao; },
    enableVertexAttribArray: (loc: number) => { if (loc >= 0) getEnabledSet().add(loc); },
    disableVertexAttribArray: (loc: number) => { if (loc >= 0) getEnabledSet().delete(loc); },
    createBuffer: () => ({ id: nextBuf++ }),
    createTexture: () => ({ id: nextTex++ }),
    activeTexture: (unit: number) => { activeTexUnit = unit - 33984; },
    bindTexture: (_target: number, tex: any) => { unitTextures.set(activeTexUnit, tex || null); },
    createFramebuffer: () => ({}),
    checkFramebufferStatus: () => 36053,
    drawElements: (_mode: number, count: number) => {
      if (activeProg && activeProg.isSurface) {
        const inv = new Map<number, string>(Array.from(activeProg.attribs.entries() as Iterable<[string, number]>).map(([k, v]) => [v, k]));
        draws.push({
          count,
          vaoId: activeVAO ? activeVAO.id : 0,
          enabled: Array.from(getEnabledSet()).map((loc) => inv.get(loc)).sort(),
          albedoSampler: activeProg.uniforms.get("u_albedoMap")?.val ?? null,
          normalSampler: activeProg.uniforms.get("u_normalMap")?.val ?? null,
          unit0Tex: unitTextures.get(0)?.id || 0,
          unit1Tex: unitTextures.get(1)?.id || 0,
        });
      }
    },
  });
  const gl = new Proxy(glTarget, { get: (target: Record<string, any>, key: string) => (key in target ? target[key] : () => null) });

  const canvas = { width: 320, height: 180, clientWidth: 320, clientHeight: 180, getContext: () => gl };
  const renderer = c.__gosx_scene3d_webgl_api.createScenePBRRendererOrFallback(gl, canvas);
  assert.ok(renderer, "WebGL2 PBR renderer must initialize");

  const surfaceMat = {
    ...surfaceMaterial(),
    texture: "/kit-albedo.png",
    normalMap: "/kit-normal.png",
    opacity: 1,
    alphaMode: "opaque",
  };
  const staticMat = {
    kind: "standard",
    color: [0.5, 0.5, 0.5],
    texture: "/stadium.png",
    opacity: 1,
    alphaMode: "opaque",
  };

  const athleteVerts = {
    positions: new VMFloat32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
    normals: new VMFloat32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
    uvs: new VMFloat32Array([0, 0, 1, 0, 0, 1]),
    tangents: new VMFloat32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]),
    joints: new VMFloat32Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    weights: new VMFloat32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]),
    indices: new VMUint32Array([0, 1, 2]),
  };
  const identity16 = new VMFloat32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  const bundle = {
    camera: { x: 0, y: 2, z: 6, rotationX: -0.2, rotationY: 0, rotationZ: 0, fov: 50, near: 0.1, far: 100 },
    environment: { ambient: 0.4 },
    lights: [{ kind: "directional", directionX: -0.4, directionY: -1, directionZ: -0.3, color: [1, 1, 1], intensity: 2, castShadow: true }],
    materials: [staticMat, surfaceMat],
    worldMeshPositions: new VMFloat32Array([-5, 0, -5, 5, 0, -5, 0, 0, 5]),
    worldMeshNormals: new VMFloat32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]),
    worldMeshUVs: new VMFloat32Array([0, 0, 1, 0, 0.5, 1]),
    meshObjects: [
      { id: "stadium", materialIndex: 0, vertexOffset: 0, vertexCount: 3, castShadow: false, receiveShadow: true, bounds: { minX: -5, minY: -1, minZ: -5, maxX: 5, maxY: 1, maxZ: 5 } },
      {
        id: "athlete-0",
        materialIndex: 1,
        directVertices: true,
        retainedGeometry: true,
        geometryRevision: 0,
        vertexOffset: 0,
        vertexCount: 3,
        vertices: athleteVerts,
        modelMatrix: identity16,
        skin: { jointMatrices: identity16, jointCount: 1 },
        castShadow: true,
        receiveShadow: true,
        bounds: { minX: -1, minY: -1, minZ: -1, maxX: 2, maxY: 2, maxZ: 2 },
      },
    ],
  };

  renderer.render(bundle, { width: 320, height: 180 }, { time: 0.016, sceneTime: 0.016 });
  renderer.render(bundle, { width: 320, height: 180 }, { time: 0.032, sceneTime: 0.032 });

  assert.equal(draws.length, 2, "athlete must draw in both frames");
  const expectedAttribs = ["a_joints", "a_normal", "a_position", "a_tangent", "a_uv", "a_weights"];
  assert.deepEqual(draws[0].enabled, expectedAttribs, "Frame 1 color pass must upload and enable normals/uvs/tangents after shadow pass");
  assert.deepEqual(draws[1].enabled, expectedAttribs, "Frame 2 cached Direct VAO must preserve all 6 skinned attributes");
  assert.ok(draws[0].vaoId > 0 && draws[0].vaoId === draws[1].vaoId, "Frame 2 must reuse the complete cached Direct VAO");
  assert.equal(draws[0].albedoSampler, 0, "Selena surface albedo sampler must bind to unit 0 even while texture loads");
  assert.equal(draws[0].normalSampler, 1, "Selena surface normal sampler must bind to unit 1 (not alias unit 0) even while texture loads");
  assert.ok(draws[0].unit0Tex > 0 && draws[0].unit1Tex > 0, "placeholder textures must be bound on both units 0 and 1");
  assert.equal(draws[1].unit0Tex, draws[0].unit0Tex, "Frame 2 must rebind Selena surface unit 0 after static PBR draw");
  assert.equal(draws[1].unit1Tex, draws[0].unit1Tex, "Frame 2 must rebind Selena surface unit 1 after static PBR draw");
});

test("RemoveObject + CreateObject preserves previous texture metadata without chaining and avoids placeholder flash", () => {
  const c: any = createContext({}).context;
  for (const file of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts", "11-scene-math.ts", "12-scene-geometry.ts", "13-scene-material.ts", "16c1-scene-detail.ts", "16c2-scene-selena-lighting.ts"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "bootstrap-src", file), "utf8"), c);
  }
  const core = fs.readFileSync(path.join(__dirname, "bootstrap-src", "10-runtime-scene-core.ts"), "utf8");
  vm.runInContext(core.slice(0, core.indexOf("// Scene3D shared API")), c);
  const state = vm.runInContext("({ objects: new Map(), labels: new Map(), sprites: new Map(), html: new Map(), lights: new Map(), ribbons: new Map(), materials: [] })", c);
  c.applySceneCommands(state, [
    { kind: 0, objectId: "board", data: { geometry: "box", props: { width: 2, height: 1, depth: 0.1, texture: "/old-board.png" } } },
  ]);
  c.applySceneCommands(state, [
    { kind: 1, objectId: "board" },
    { kind: 0, objectId: "board", data: { geometry: "box", props: { width: 2, height: 1, depth: 0.1, texture: "/new-board.png" } } },
  ]);
  const updated = state.objects.get("board");
  assert.equal(updated.texture, "/new-board.png");
  assert.equal(updated._previousMaterial.texture, "/old-board.png");
  assert.equal(updated._previousMaterial._previousMaterial, undefined);

  const updatedProfile = c.sceneObjectMaterialProfile(updated);
  assert.equal(updatedProfile._previousMaterial.texture, "/old-board.png");
  const withoutHistory = { ...updated };
  delete withoutHistory._previousMaterial;
  const withoutHistoryProfile = c.sceneObjectMaterialProfile(withoutHistory);
  assert.notEqual(c.sceneMaterialProfileKey(updatedProfile), c.sceneMaterialProfileKey(withoutHistoryProfile));
  assert.equal(withoutHistoryProfile._previousMaterial, undefined);

  const unrelated = { ...updated, _previousMaterial: { ...updated._previousMaterial, texture: "/other-old-board.png" } };
  const unrelatedProfile = c.sceneObjectMaterialProfile(unrelated);
  assert.equal(unrelated.texture, "/new-board.png");
  assert.notEqual(c.sceneMaterialProfileKey(updatedProfile), c.sceneMaterialProfileKey(unrelatedProfile));
  assert.equal(updated._previousMaterial.texture, "/old-board.png");

  const old = {
    textureDescriptors: {
      baseColor: { uri: "/old-albedo.png", sampler: { wrapS: "repeat", wrapT: "clamp" } },
    },
    shaderLayout: { textures: [{ name: "albedo" }, { name: "normal" }] },
    customUniforms: {
      albedo: "/old-custom-albedo.png",
      normal: "/shared-normal.png",
      label: "old-label",
      strength: 2,
      external: "gosx:data:external",
    },
  };
  const next = {
    texture: "/new-albedo.png",
    shaderLayout: { textures: [{ name: "albedo" }, { name: "normal" }] },
    customUniforms: {
      albedo: "/new-custom-albedo.png",
      normal: "/shared-normal.png",
      label: "new-label",
      strength: 4,
      external: "gosx:data:external",
    },
  };
  const previous = c.scenePreviousMaterialSnapshot(old, next);
  assert.equal(previous.textureDescriptors.baseColor.uri, "/old-albedo.png");
  assert.deepEqual(previous.textureDescriptors.baseColor.sampler, { wrapS: "repeat", wrapT: "clamp" });
  assert.equal(previous.customUniforms.albedo, "/old-custom-albedo.png");
  assert.equal(previous.customUniforms.normal, undefined);
  assert.equal(previous.customUniforms.label, undefined);
  assert.equal(previous.customUniforms.strength, undefined);
  assert.equal(previous.customUniforms.external, undefined);
  assert.equal(previous._previousMaterial, undefined);

  const current = { ...next, _previousMaterial: previous };
  const recolored = { ...current, color: "red" };
  assert.deepEqual(c.scenePreviousMaterialSnapshot(current, recolored), previous);
  assert.deepEqual(c.scenePreviousMaterialSnapshot(current, current), previous);
  assert.equal(c.scenePreviousMaterialSnapshot({ color: "blue" }, { color: "red" }), null);
  assert.equal(c.scenePreviousMaterialSnapshot({ color: "blue" }, { color: "blue" }), null);
  assert.equal(c.scenePreviousMaterialSnapshot(current, {
    ...current,
    texture: "",
    customUniforms: { ...current.customUniforms, albedo: "", normal: "" },
  }), null);
  const changedAgain = c.scenePreviousMaterialSnapshot(current, { ...current, texture: "/another-albedo.png" });
  assert.equal(changedAgain.texture, "/new-albedo.png");
  assert.equal(changedAgain.textureDescriptors, undefined);
  assert.equal(changedAgain._previousMaterial, undefined);
});
