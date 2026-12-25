"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const { createContext } = require("./runtime-test-harness.ts");
type FakeGPUBindGroupLayoutDescriptor = import("./runtime-test-harness.ts").FakeGPUBindGroupLayoutDescriptor;
const crypto = require("node:crypto");
const { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");
const { loadMaterialOverride } = require("./scene3d-material-override-fixture.ts");
const ts = require("node:module").createRequire(path.join(__dirname, "../runtime/package.json"))("typescript");

function detailContext(backend?: string) {
  const env = createContext({});
  for (const file of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts", "11-scene-math.ts", "13-scene-material.ts", "16c1-scene-detail.ts"]) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, "bootstrap-src", file), "utf8"), env.context);
  }
  const core = fs.readFileSync(path.join(__dirname, "bootstrap-src", "10-runtime-scene-core.ts"), "utf8");
  vm.runInContext(core.slice(0, core.indexOf("// Scene3D shared API")), env.context);
  if (backend) vm.runInContext(ts.transpileModule(readSceneRendererBackendSrc(backend), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, env.context);
  return env.context;
}

test("detail defaults, explicit zero/false and exact material identity", () => {
  const c = detailContext();
  const d = c.sceneNormalizeDetail({ ground: {}, steep: {}, stochastic: false });
  assert.equal(d.ground.scale, 2); assert.equal(d.ground.normalScale, 1);
  assert.equal(d.ground.albedoMix, 0.6); assert.equal(d.ground.roughnessMix, 0.5);
  assert.equal(d.fadeStart, 8); assert.equal(d.fadeEnd, 14);
  assert.equal(d.slopeStart, 30); assert.equal(d.slopeEnd, 45);
  assert.equal(d.stochastic, false); assert.equal(d.triplanar, null);
  assert.equal(c.sceneNormalizeDetailLayer({ albedoMix: 0 }).albedoMix, 0);
  assert.notEqual(c.sceneMaterialProfileKey({ detail: d }), c.sceneMaterialProfileKey({}));
});

test("detail packs scales, fade, slope, projection, readiness and quality", () => {
  const c = detailContext();
  const data = c.sceneDetailUniformData({ ground: { scale: 3 }, steep: { scale: 4 } }, [1, 0, 1, 0, 1, 0], true);
  assert.equal(data.length, 24); assert.equal(data[0], 3); assert.equal(data[4], 4);
  assert.equal(data[8], 8); assert.equal(data[9], 14);
  assert.ok(Math.abs(data[10] - Math.PI / 6) < 1e-7);
  assert.ok(Math.abs(data[11] - Math.PI / 4) < 1e-7);
  assert.deepEqual(Array.from(data.slice(12, 16)), [1, 1, 0, 1]);
  assert.equal(data[19], 1);
  assert.equal(c.sceneDetailUniformData({ ground: {} }, [], false)[19], 0);
  assert.equal(c.sceneDetailQualityEnabled({ mode: "ladder", ladder: [{}], rungIndex: 0 }), false);
  assert.equal(c.sceneDetailQualityEnabled({ mode: "ladder", ladder: [{ detail: true }], rungIndex: 0 }), true);
  assert.equal(c.sceneDetailQualityEnabled({ enabled: true, activeProfile: { detail: false } }), false);
});

test("missing, failed and pending detail textures stay neutral through existing loaders", () => {
  const c = detailContext(); const urls: [string, string][] = [];
  const result = c.sceneDetailTextureRecords({ ground: { albedo: "/a.ktx2", normal: "/n.png", roughness: "/r.jpg" } }, (url: string, role: string) => {
    urls.push([url, role]); return { loaded: role !== "normal", failed: role === "roughness" };
  });
  assert.deepEqual(Array.from(result.masks), [1, 0, 0, 0, 0, 0]);
  assert.deepEqual(urls, [["/a.ktx2", "albedo"], ["/n.png", "normal"], ["/r.jpg", "roughness"]]);
});

test("WebGL detail is a cached compile variant with nil source unchanged", () => {
  const c = detailContext("webgl"); const base = vm.runInContext("SCENE_PBR_FRAGMENT_SOURCE", c);
  assert.equal(c.sceneWebGLDetailFragment(base, null), base);
  // Lock the base source alongside the nil-variant equality check. The browser
  // comparison also renders height and optical maps with and without detail.
  assert.equal(crypto.createHash("sha256").update(base).digest("hex"), "354c5845db763102eac1f13b9f6a5bd5764d9873983a88b140c55c8a9ed6ce91");
  const shader = c.sceneWebGLDetailFragment(base, true);
  const glWithUnits = (units: number) => ({ MAX_TEXTURE_IMAGE_UNITS: 1, getParameter: () => units });
  assert.match(c.scenePBRFragmentSourceForContext(glWithUnits(16), base), /#define GOSX_HDR_IBL 1/);
  const bounded = c.scenePBRFragmentSourceForContext(glWithUnits(16), shader);
  assert.match(bounded, /#define GOSX_HDR_IBL 0/);
  assert.match(bounded, /uniform highp sampler2DArray u_detailAtlas;/);
  assert.match(bounded, /DetailResult detailResult = detailApply/);
  assert.match(c.scenePBRFragmentSourceForContext(glWithUnits(17), shader), /#define GOSX_HDR_IBL 1/);
  c.sceneAllocateTextureUnits = () => ({ ibl: { brdfLUT: 13 }, shadows: [9, 10] });
  for (const [units, detail, minimum] of [[15, false, 16], [16, true, 17]] as const) {
    const uniforms: { detail: object | null; _gosxIBLDiagnostics?: { reason: string } } = { detail: detail ? {} : null };
    const gl = { ...glWithUnits(units), uniform1i() {}, uniform1f() {} };
    c.scenePBRUploadEnvironmentMap(gl, uniforms, { ibl: {} }, {}, [], []);
    assert.equal(uniforms._gosxIBLDiagnostics!.reason, `fragment-texture-units<${minimum}`);
  }
  assert.match(shader, /textureGrad\(u_detailAtlas/);
  assert.ok(shader.indexOf("dFdx(v_worldPosition)") < shader.indexOf("detailApply(v_worldPosition"));
  assert.match(shader, /fade > 0\.0 && u_detail\[4\]\.w > 0\.5/);
  let compilations = 0;
  c.createScenePBRProgram = () => { compilations++; return { program: {}, uniforms: {} }; };
  const resources = { programs: new Map() };
  const gl = { getUniformLocation: (_: unknown, name: string) => name };
  const first = c.sceneWebGLDetailProgram(gl, resources, "base");
  assert.equal(c.sceneWebGLDetailProgram(gl, resources, "base"), first);
  assert.equal(compilations, 1); assert.ok(resources.programs.has("base-detail"));
  assert.equal(first.uniforms.detail, "u_detail[0]");
  assert.equal(c.sceneDetailVariantKey("base", null), "base");
});

test("WebGPU detail preserves the nil shader and uses a separate array binding", () => {
  const c = detailContext("webgpu"); const base = vm.runInContext("WGSL_PBR_FRAGMENT", c);
  assert.equal(c.sceneWebGPUDetailFragment(base, null), base);
  // Keep the full PBR program stable when the detail atlas is absent.
  // Wave 45 updates the base WGSL PBR source; nil detail still leaves it byte-identical.
  assert.equal(crypto.createHash("sha256").update(base).digest("hex"), "8ae684dd43d071b168085f047628e9a97478020e68f465794f4e512e69ec062a");
  const shader = c.sceneWebGPUDetailFragment(base, true);
  assert.match(shader, /textureSampleGrad\(detailAtlas/);
  assert.match(shader, /@group\(2\) @binding\(1\) var detailAtlas: texture_2d_array/);
  const colorStart = shader.indexOf("fn gosxPBRColor(in: VertexOutput) -> vec4f {");
  const colorEnd = shader.indexOf("@fragment fn fragmentMain", colorStart);
  const color = shader.slice(colorStart, colorEnd);
  assert.ok(colorStart >= 0 && colorEnd > colorStart, "detail uses the shared PBR color function");
  assert.match(color, /let detailDx = dpdx\(in\.worldPos\);/);
  assert.match(color, /let detailDy = dpdy\(in\.worldPos\);/);
  assert.ok(color.indexOf("dpdx(in.worldPos)") < color.indexOf("if (material.hasAlbedoMap"), "derivatives precede nonuniform material branches");
  assert.ok(color.indexOf("dpdy(in.worldPos)") < color.indexOf("detailApply(in.worldPos"), "derivatives and their use share the color function scope");
  assert.match(shader, /fade > 0\.0 && detail.data\[4\]\.w > 0\.5/);
  assert.equal(c.wgpuPipelineKey(c.sceneDetailVariantKey("pbr", true), "opaque", true, "rgba8unorm", "depth24plus", 1), "pbr-detail|opaque|1|rgba8unorm|depth24plus|1");
  assert.equal(c.sceneDetailVariantKey("pbr", null), "pbr");
  const layouts: FakeGPUBindGroupLayoutDescriptor[] = [], modules: { code: string }[] = [];
  c.GPUShaderStage = { FRAGMENT: 2 };
  const device = { createBindGroupLayout: (d: FakeGPUBindGroupLayoutDescriptor) => (layouts.push(d), d), createPipelineLayout: (d: unknown) => d,
    createShaderModule: (d: { code: string }) => (modules.push(d), d), createSampler: (d: unknown) => d };
  assert.equal(c.sceneWebGPUEnsureDetailResources(device, null, [], "frame", "material", base), null);
  assert.equal(layouts.length, 0, "scenes without detail must not allocate detail resources");
  const r = c.sceneWebGPUEnsureDetailResources(device, null, [{ detail: {} }], "frame", "material", base);
  assert.equal(layouts[0].entries[1].texture!.viewDimension, "2d-array");
  assert.deepEqual(Array.from(r.pipelineLayout.bindGroupLayouts.slice(0, 2)), ["frame", "material"]);
  assert.equal(modules.length, 1); assert.equal(modules[0].code, shader);
  const bounded = { ...device, limits: { maxSampledTexturesPerShaderStage: 16 } };
  const gpu: { detailPackedLayout?: FakeGPUBindGroupLayoutDescriptor } = {};
  const compact = c.sceneWebGPUEnsureDetailResources(bounded, null, [{ detail: {} }], "frame", "material", base, gpu);
  assert.ok(gpu.detailPackedLayout);
  assert.equal(compact.pipelineLayout.bindGroupLayouts[1], gpu.detailPackedLayout);
  assert.equal(gpu.detailPackedLayout!.entries.filter(e => e.texture).length, 8);
  assert.doesNotMatch(compact.fragment.code, /specularIntensityTex|specularIntensitySamp/);
  assert.match(compact.fragment.code, /gosxLobeMap\(9, materialUV\)\.a/);
  assert.match(compact.fragment.code, /var transmissionScene/);
});

test("WebGL uploads detail controls and the atlas without rebinding base maps", () => {
  const c = detailContext("webgl"),
    calls: [params?: number[], unit?: number, bound?: [target: number, texture: object], sampler?: number, ...later: (number | number[] | [number, object])[]] = [];
  const material = { detail: { ground: { scale: 3 }, fadeStart: 5, fadeEnd: 12, slopeStart: 20, slopeEnd: 50 } };
  const atlas = { texture: {}, masks: [1, 1, 1, 0, 0, 0] };
  const gl = { TEXTURE0: 100, TEXTURE_2D_ARRAY: 7, uniform4fv: (_: string, data: Float32Array) => calls.push(Array.from(data)),
    activeTexture: (unit: number) => calls.push(unit), bindTexture: (target: number, texture: object) => calls.push([target, texture]), uniform1i: (_: string, unit: number) => calls.push(unit) };
  c.sceneWebGLUploadDetail(gl, { materials: new Map([[material, atlas]]) }, { detail: "params", detailAtlas: "atlas" }, material, true);
  assert.equal(calls[0]![0], 3); assert.equal(calls[0]![8], 5); assert.equal(calls[0]![9], 12);
  assert.ok(Math.abs(calls[0]![10] - 20 * Math.PI / 180) < 1e-7);
  assert.equal(calls[1], 115); assert.deepEqual(calls[2], [7, atlas.texture]); assert.equal(calls[3], 15);
  const samplers = new Map();
  Object.assign(gl, { TEXTURE_2D: 8, uniform3fv() {}, uniform2f() {}, uniformMatrix4fv() {},
    uniform1i: (name: string, unit: number) => samplers.set(name, unit) });
  vm.runInContext(fs.readFileSync(path.join(__dirname, "bootstrap-src", "15a1-scene-texture-budget.ts"), "utf8"), c);
  c.sceneCreateTransmissionWebGL(gl).upload({ transmissionScene: "transmission" }, {}, [], [], {});
  c.sceneWebGLUploadDetail(gl, { materials: new Map([[material, atlas]]) }, { detail: "params", detailAtlas: "atlas" }, material, true);
  assert.equal(samplers.get("transmission"), 14);
  assert.equal(samplers.get("atlas"), 15);
  assert.notEqual(samplers.get("transmission"), samplers.get("atlas"), "2D transmission and array detail samplers must not alias even with inactive transmission");
});

test("WebGPU updates a stable detail group when quality changes", () => {
  const c = detailContext("webgpu"), writes: { buffer: object; offset: number; data: number[] }[] = [];
  const material = { detail: { ground: { scale: 4 }, fadeStart: 6, fadeEnd: 13 } };
  const entry = { buffer: {}, group: {}, atlas: { masks: [1, 1, 0, 0, 0, 0] } };
  const resources = { materials: new Map([[c.sceneWebGPUDetailMaterialKey(material.detail), entry]]) };
  const device = { queue: { writeBuffer: (buffer: object, offset: number, data: Float32Array) => writes.push({ buffer, offset, data: Array.from(data) }) } };
  assert.equal(c.sceneWebGPUUploadDetail(device, resources, material, true), entry.group);
  assert.equal(c.sceneWebGPUUploadDetail(device, resources, material, false), entry.group);
  assert.equal(writes[0].buffer, entry.buffer); assert.equal(writes[0].data[0], 4);
  assert.deepEqual(writes[0].data.slice(8, 10), [6, 13]);
  assert.equal(writes[0].data[19], 1); assert.equal(writes[1].data[19], 0);
});

function modelOverrideContext() {
  const c = detailContext();
  loadMaterialOverride(c);
  return c;
}

test("Model.Detail reaches every imported primitive without replacing glTF maps", () => {
  const c = modelOverrideContext();
  const detail = { ground: { albedo: "/detail.png" } };
  const model = c.normalizeSceneModel({ src: "/asset.glb", detail: detail }, 0);
  assert.equal(model.materialOverride.detail.ground.albedo, "/detail.png");
  for (const texture of ["/a.png", "/b.ktx2"]) {
    const raw: { material: Record<string, unknown> } = { material: { kind: "standard", texture: texture, normalMap: "/base-normal.png", roughnessMap: "/base-rough.png" } };
    const primitive = c.sceneApplyMaterialOverride(raw, model);
    assert.equal(primitive.material.texture, texture);
    assert.equal(primitive.material.normalMap, "/base-normal.png");
    assert.equal(primitive.material.roughnessMap, "/base-rough.png");
    assert.equal(primitive.detail.ground.albedo, detail.ground.albedo);
    assert.equal(primitive.material.detail, model.materialOverride.detail);
    assert.equal(raw.material.detail, undefined);
  }
});

test("model overrides retain volume controls and replace embedded glTF volume", () => {
 const c=modelOverrideContext();
 for(const volume of [{thickness:2.4,attenuationDistance:3,attenuationColor:[0,0.5,1]}, {thickness:0,attenuationDistance:0,attenuationColor:[1,1,1]}]) {
  const model=c.normalizeSceneModel({src:"/glass.glb",material:{transmission:1,...volume}},0);
  assert.equal(model.materialOverride.thickness,volume.thickness);
  assert.equal(model.materialOverride.attenuationDistance,volume.attenuationDistance);
  assert.deepEqual(Array.from(model.materialOverride.attenuationColor),volume.attenuationColor);
  const primitive=c.sceneApplyMaterialOverride({material:{kind:"standard",thickness:5,attenuationDistance:8,attenuationColor:[0.3,0.3,0.3]}},model);
  assert.equal(primitive.material.thickness,volume.thickness);
  assert.deepEqual(Array.from(primitive.material.attenuationColor),volume.attenuationColor);
 }
});

test("model and instanced GLB overrides preserve the new maps without changing the imported descriptors", () => {
  const c = modelOverrideContext();
  const source = { material: { kind: "standard", textureDescriptors: {
    normal: { uri: "/original-normal" }, specularIntensity: { uri: "/original-intensity" },
  } } };
  const patch = { id: "asset", src: "/example.glb", material: { heightMap: "/raised", parallaxScale: 0.045,
    ormMap: "/packed", specularIntensityMap: "/alpha", neuralBRDF: "/light.mll",
    clearcoatRoughnessMap: "/top" } };
  const model = c.normalizeSceneModel(patch, 0);
  const group = c.normalizeSceneInstancedGLBMeshEntry({ ...patch, instances: [{ id: "one" }] }, 0);
  const [instanced] = c.sceneInstancedGLBMeshToModels(group, 0);
  for (const owner of [model, instanced]) {
    const out = c.sceneApplyMaterialOverride(source, owner);
    assert.equal(out.material.heightMap, "/raised");
    assert.equal(out.material.parallaxScale, 0.045);
    assert.equal(out.material.ormMap, "/packed");
    assert.equal(out.material.neuralBRDF, "/light.mll");
    assert.equal(out.material.textureDescriptors.normal.uri, "/original-normal");
    assert.equal(out.material.textureDescriptors.specularIntensity, undefined);
    assert.equal(out.material.specularIntensityMap, "/alpha");
  }
  assert.equal(c.sceneApplyMaterialOverride(source, model).material.clearcoatRoughnessMap, "/top");
  assert.equal(source.material.textureDescriptors.specularIntensity.uri, "/original-intensity");
});
