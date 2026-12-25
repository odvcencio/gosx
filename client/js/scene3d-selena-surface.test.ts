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
const { checkGPUBindings } = require("./webgpu-binding-check.mts");
type TestContext = import("node:test").TestContext;
type SelenaLayout = import("./runtime-test-harness.ts").SelenaLayout;

const fixture = path.join(__dirname, "testdata", "selena-surface");

function rendererContext(backend: string) {
  const env = createContext({});
  for (const file of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts", "11-scene-math.ts", "13-scene-material.ts", "16c1-scene-detail.ts", "16c2-scene-selena-lighting.ts"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "bootstrap-src", file), "utf8"), env.context);
  }
  const core = fs.readFileSync(path.join(__dirname, "bootstrap-src", "10-runtime-scene-core.ts"), "utf8");
  vm.runInContext(core.slice(0, core.indexOf("// Scene3D shared API")), env.context);
  vm.runInContext(ts.transpileModule(readSceneRendererBackendSrc(backend), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, env.context);
  return env.context;
}

interface SurfaceMaterial {
  kind: string; shaderBackend: string; customFragment: string; customFragmentWGSL: string;
  shaderLayout: SelenaLayout & { surface: { abi: string }; surfaceTextures: Array<{ name: string; uri: string; colorSpace: string }> };
  customUniforms: Record<string, string | number | number[]>;
  textureDescriptors?: Record<string, { uri: string }>;
}
function surfaceMaterial(): SurfaceMaterial {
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
function validate(t: TestContext, tool: string, args: string[], source: string, ext: string) {
  try { execFileSync(tool, ["--version"], { stdio: "ignore" }); } catch (_error) { t.skip(tool + " not on PATH"); return; }
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gosx-surface-")), "shader" + ext);
  fs.writeFileSync(file, source);
  execFileSync(tool, [...args, file], { stdio: ["ignore", "pipe", "pipe"] });
}

function between(source: string, start: string, end: string) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `missing ${start} .. ${end}`);
  return source.slice(a, b);
}

test("WebGPU diagnostics count unsupported custom hooks and accept Selena surfaces", () => {
  const c = rendererContext("webgpu");
  const surface = surfaceMaterial();
  const unsupported = { ...surface, shaderBackend: "custom" };
  const read = (material: SurfaceMaterial) => c.webGPUCustomMaterialStats([material]);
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
  const tail = (source: string) => source.slice(source.indexOf("    let V = normalize(frame.cameraPos - in.worldPos);"));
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
  const tail = (source: string) => source.slice(source.indexOf("    vec3 V = normalize(u_cameraPosition - v_worldPosition);"));
  assert.equal(tail(main), tail(base.slice(base.indexOf("void main() {"))), "everything after the material block is the standard lighting");
  validate(t, "glslangValidator", [], c.scenePBRFragmentSourceForContext({ getExtension: () => null, getParameter: () => 16 }, shader), ".frag");
});

test("a surface hook that reads geo.color owns the instance color on both backends", () => {
  const cases = [["webgpu", "WGSL_PBR_FRAGMENT", "sceneWebGPUSelenaSurfaceFragment", "customFragmentWGSL", /var albedo = gosxS\.baseColor \* in\.instanceColor\.rgb;/, /var albedo = gosxS\.baseColor;/],
    ["webgl", "SCENE_PBR_FRAGMENT_SOURCE", "sceneWebGLSelenaSurfaceFragment", "customFragment", /vec3 albedo = gosxS\.baseColor \* v_instanceColor\.rgb;/, /vec3 albedo = gosxS\.baseColor;/]] as const;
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
  const sources: string[] = [], names: string[] = [];
  const gl = new Proxy<Record<string, unknown>>({ VERTEX_SHADER: 35633, FRAGMENT_SHADER: 35632, COMPILE_STATUS: 35713, LINK_STATUS: 35714,
    createShader: (type: GLenum) => ({ type }), shaderSource: (shader: { source?: string }, source: string) => { shader.source = source; sources.push(source); },
    getShaderParameter: () => true, createProgram: () => ({}), getProgramParameter: () => true, getExtension: () => null,
    getAttribLocation: (_p: object, name: string) => (names.push(name), names.length), getUniformLocation: (_p: object, name: string) => ({ name }),
  }, { get: (target, key: string) => key in target ? target[key] : () => null });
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

interface InstancedPipeline { layout: string; vertex: { module: string }; fragment: { module: string; targets: Array<{ blend: GPUBlendState }> }; }
test("WebGPU instanced pipelines take a surface variant's layout and fragment", () => {
  const created: InstancedPipeline[] = [];
  const c = rendererContext("webgpu");
  const state = {
    pipelineCache: {}, targetFormat: "rgba8unorm", activeSampleCount: 1, selectiveBloom: false, pbrShadowsActive: true,
    pbrPipelineLayout: "pbr-layout", pbrFragmentModule: "pbr-frag", pbrInstancedVertexModule: "instanced-vertex",
    detailResources: { pipelineLayout: "detail-layout", fragment: "detail-frag" },
  };
  const device = {
    pushErrorScope() {},
    popErrorScope: async () => null,
    createRenderPipeline(desc: InstancedPipeline) { created.push(desc); return desc; },
  };
  const surface = { key: "surface0", pipelineLayout: "surface-layout", fragment: "surface-frag" };
  const create = (variant: boolean | typeof surface) => c.getPBRInstancedPipeline(state, device, "alpha", false, variant);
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
  c.sceneWebGLCreateSelenaSurfaceProgram = (_gl: object, _material: SurfaceMaterial, skinned: boolean) => { created++; return { program: { skinned }, uniforms: {}, surface: [] }; };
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

  const calls: Array<[location: string, value: number | Array<number | number[]>]> = [];
  const record = (loc: string, ...values: Array<number | number[]>) => calls.push([loc, values.length === 1 && typeof values[0] === "object" ? Array.from(values[0]) : (values.length === 1 ? values[0] : values)]);
  const upload: Record<string, typeof record> = {};
  for (const name of ["uniform1f", "uniform2f", "uniform3f", "uniform4f", "uniform1fv", "uniform2fv", "uniform3fv", "uniform4fv", "uniformMatrix3fv", "uniformMatrix4fv"]) upload[name] = record;
  const fields = material.shaderLayout.uniformBlock.fields;
  const params = fields.map((field) => ({ field, location: "selena_" + field.name }));
  c.sceneWebGLUploadSelenaSurface(upload, { surface: params }, material, (m: SurfaceMaterial, _layout: SelenaLayout, field: { name: string }) => m.customUniforms[field.name]);
  assert.deepEqual(calls.map((call) => call[0]).sort(), params.map((p) => p.location).sort());
  assert.ok(calls.some((call) => call[0] === "selena_roughness" && Math.abs(call[1] as number - 0.6) < 1e-6));
  c.sceneWebGLUploadSelenaSurface(upload, { uniforms: {} }, material, () => { throw new Error("a non-surface program uploads nothing"); });
});

interface SurfaceBuffer { desc: object; destroyed: boolean; destroy(): void; }
test("WebGPU retains one @group(2) buffer and uploads changed surface parameters", () => {
  const c = rendererContext("webgpu");
  c.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 };
  c.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  const writes: Array<[buffer: SurfaceBuffer, offset: number, values: number[]]> = [];
  const device = checkGPUBindings({
    queue: { writeBuffer(buffer: SurfaceBuffer, offset: number, data: Float32Array, start = 0, size = data.length) {
      writes.push([buffer, offset, Array.from(data.subarray(start, start + size))]);
    } },
    createBuffer: (desc: object): SurfaceBuffer => ({ desc, destroyed: false, destroy() { this.destroyed = true; } }),
    createBindGroupLayout: (desc: object) => ({ desc }), createPipelineLayout: (desc: object) => ({ desc }),
    createShaderModule: (desc: object) => ({ desc }), createBindGroup: (desc: object) => ({ desc }),
  });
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
  assert.equal(c.sceneWebGPUSelenaSurfaceGroup(device, resources, material, variant, frame), group);
  assert.equal(writes.length, 1, "one upload per frame");
  const fields: Record<string, number> = Object.fromEntries(material.shaderLayout.uniformBlock.fields.map((f) => [f.name, f.offset / 4]));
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
  c.sceneWebGPUDisposeSelenaSurfaces(resources);
  assert.equal(buffer.destroyed, true);
});

// The bundle builder packs the lazy renderer chunks: it strips shader
// indentation (and, for WebGL2, operator spacing) and renames shader locals
// unless a .replace call names them. The surface splice must still find the
// material block in the shipped text, and the names it declares must survive.
test("the surface splice matches the packed shaders in the shipped chunks", () => {
  for (const [backend, chunk, start, albedoRead, end, splice, names] of [
    ["webgpu", "bootstrap-feature-scene3d-webgpu.js", "fn gosxPBRColor(in: VertexOutput) -> vec4f {", /["`\n][ \t]*var albedo = material\.albedo;/, /["`\n]@fragment fn fragmentMain/, "sceneWebGPUSelenaSurfaceFragment",
      ["albedo", "roughness", "metalness", "volumePathLength", "ambientOcclusion", "emissiveColor", "emissiveStrength", "alphaEnabled", "coverage", "cutoff", "blendOpacity", "surfaceClearcoat", "surfaceClearcoatRoughness", "surfaceSheen", "surfaceTransmission"]],
    ["webgl", "bootstrap-feature-scene3d-webgl.js", "void main() {", /["`\n][ \t]*vec3 albedo ?= ?u_albedo;/, /["`\n][ \t]*gosxSpecularOutput ?= ?vec4\(clamp\(/, "sceneWebGLSelenaSurfaceFragment",
      ["albedo", "roughness", "metalness", "volumePathLength", "ambientOcclusion", "emissiveColor", "emissiveStrength", "masked", "blendTexAlpha", "surfaceClearcoat", "surfaceClearcoatRoughness", "surfaceSheen", "surfaceTransmission"]],
  ] as const) {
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
