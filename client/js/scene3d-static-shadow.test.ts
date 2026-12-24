"use strict";
// Static shadow layer (scene.Mesh.StaticShadow): a mesh marked staticShadow casts into one extra depth layer
// per directional shadow light instead of the cascades. The layer is drawn when the light direction, the map
// size or a static caster changes, and the receivers take the darker of the cascades and the layer.
//
// Layers of evidence here: the pure helpers, the WebGPU renderer on the fake device (passes, layers, uniforms,
// draws), the WebGL2 renderer on the fake context (framebuffer layers, uniforms, draws), and the shader text.
// None of these measure pixels; e2e/scene3d_static_shadow_e2e_test.go does that on a real GPU.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("../runtime/node_modules/typescript");
const { FakeWebGLContext, FakeElement, createContext, runScript, bootstrapSource, flushAsyncWork, createBoardWebGPUHarness, shadowUniformState,
  makeFakeGPUDevice, scene3dWebGLSplitManifest, installManualRAF, bootstrapRuntimeSource, bootstrapFeatureScene3DSource, flushSceneInitialFrameBoundary } = require("./runtime-test-harness.ts");
const { readBuilt } = require("./built-runtime.ts");

type VMContext = import("node:vm").Context;
type BoardWebGPUHarness = import("./runtime-test-harness.ts").BoardWebGPUHarness;
type Bounds = import("./runtime-test-harness.ts").Bounds;
type FakeGPUDevice = import("./runtime-test-harness.ts").FakeGPUDevice;
type FakeGPUPass = import("./runtime-test-harness.ts").FakeGPUPass;
type SceneDrawBundle = import("./runtime-test-harness.ts").SceneDrawBundle;
type SceneFrameAPI = import("./runtime-test-harness.ts").SceneFrameAPI;
type SceneObjectRecord = import("./runtime-test-harness.ts").SceneObjectRecord;
type ScenePostEffect = import("./runtime-test-harness.ts").ScenePostEffect;
type Vector3 = import("./runtime-test-harness.ts").Vector3;

interface ShadowMesh {
  id: string; castShadow?: boolean; staticShadow?: boolean;
  vertexOffset: number; vertexCount: number;
  bounds?: Partial<Bounds>; modelMatrix?: Float32Array; geometryRevision?: number;
  directVertices?: boolean; vertices?: { positions: Float32Array; indices: Uint32Array; immutable: boolean; revision: number };
  viewCulled?: boolean; shadowCulled?: boolean; depthNear?: number;
  skin?: object; _crowdSkin?: object; _crowdBatch?: boolean; _worldBakedBounds?: boolean;
}
interface ShadowFrame { worldMeshPositions?: number[] | Float32Array; meshObjects: ShadowMesh[] }
interface MaskedFrame {
  materials: { alphaCutoff: number; opacity?: number; textureDescriptors?: { baseColor: { uri: string } } }[];
  instancedMeshes: { castShadow: boolean; materialIndex: number; colors: number[] }[];
}
interface ShadowLight { kind: string; directionX?: number; directionY?: number; directionZ?: number }
interface StaticShadowHelpers {
  sceneShadowIsStaticCaster(mesh: ShadowMesh | null): boolean;
  sceneShadowComputeBounds(bundle: ShadowFrame, staticOnly: boolean): Bounds | null;
  sceneShadowStaticLightSpaceMatrix(light: ShadowLight, bounds: Bounds | null): object | null;
  sceneShadowStaticKey(bundle: ShadowFrame, light: ShadowLight, size: number): number;
  sceneShadowMaskKey(bundle: MaskedFrame, revision: number, active?: boolean): number;
}

function loadHelpers(): StaticShadowHelpers {
  const source = fs.readFileSync(path.join(__dirname, "bootstrap-src/16c-scene-shared-pbr.ts"), "utf8");
  const start = source.indexOf("  // --- Static shadow layer");
  const end = source.indexOf("  // Compute the AABB of all objects in the bundle.");
  assert.ok(start > 0 && end > start, "the static shadow helpers moved");
  const boundsStart = source.indexOf("  function sceneShadowComputeBounds(");
  const boundsEnd = source.indexOf("\n  }\n", boundsStart) + 4;
  const context: VMContext = { Math, Float64Array, Uint32Array, isFinite, Number };
  vm.createContext(context);
  vm.runInContext([
    "function sceneNumber(v, f) { const n = Number(v); return Number.isFinite(n) ? n : f; }",
    "function sceneShadowLightSpaceMatrix(light, bounds) { return { light, bounds }; }",
    ts.transpileModule(source.slice(start, end) + source.slice(boundsStart, boundsEnd), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
    "globalThis.api = { sceneShadowIsStaticCaster, sceneShadowComputeBounds, sceneShadowStaticLightSpaceMatrix, sceneShadowStaticKey, sceneShadowMaskKey };",
  ].join("\n"), context);
  return context.api;
}

const helpers = loadHelpers();
const mesh = (id: string, extra: Partial<ShadowMesh> = {}): ShadowMesh => ({ id, castShadow: true, staticShadow: true, vertexOffset: 0, vertexCount: 3,
  bounds: { minX: -1, minY: 0, minZ: -1, maxX: 1, maxY: 2, maxZ: 1 }, _worldBakedBounds: true, ...extra });

test("masked shadows track coverage, instance alpha and upload completion", () => {
  const mask = helpers.sceneShadowMaskKey;
  const surface = { alphaCutoff: 0, opacity: 1, textureDescriptors: { baseColor: { uri: "a.png" } } };
  const group = { castShadow: true, materialIndex: 0, colors: [1, 1, 1, 1, 1, 1, 1, 0.6] };
  const bundle = { materials: [surface, { alphaCutoff: 0 }], instancedMeshes: [group] };
  assert.equal(mask(bundle, 1), 0);
  surface.alphaCutoff = 0.5;
  const initial = mask(bundle, 1);
  assert.notEqual(initial, 0);
  assert.equal(mask(bundle, 1, false), 0);
  assert.notEqual(mask(bundle, 2), initial);
  group.colors[0] = 0.8;
  assert.equal(mask(bundle, 1), initial, "color does not change coverage");
  group.colors[7] = 0.1;
  assert.notEqual(mask(bundle, 1), initial);
  group.colors[7] = 0.6;
  group.materialIndex = 1;
  assert.notEqual(mask(bundle, 1), initial);
  group.materialIndex = 0;
  surface.opacity = 0.4;
  assert.notEqual(mask(bundle, 1), initial);
  surface.opacity = 1;
  surface.textureDescriptors.baseColor.uri = "b.png";
  assert.notEqual(mask(bundle, 1), initial);
  surface.textureDescriptors.baseColor.uri = "a.png";
  assert.equal(mask(bundle, 1), initial);
  surface.alphaCutoff = 0.1;
  assert.notEqual(mask(bundle, 1), initial);
});

test("only a static, casting, unskinned, uncrowded mesh is a static caster", () => {
  const is = helpers.sceneShadowIsStaticCaster;
  assert.equal(is(mesh("a")), true);
  assert.equal(is(mesh("a", { staticShadow: false })), false, "the flag is opt-in");
  assert.equal(is(mesh("a", { castShadow: false })), false, "it needs castShadow");
  assert.equal(is(mesh("a", { skin: {} })), false, "a skinned mesh moves");
  assert.equal(is(mesh("a", { _crowdBatch: true })), false);
  assert.equal(is(mesh("a", { _crowdSkin: {} })), false);
  assert.equal(is(mesh("a", { shadowCulled: true })), false, "an author-hidden caster casts nothing");
  assert.equal(is(mesh("a", { viewCulled: true, shadowCulled: false })), true, "the camera's frustum cull does not decide it");
  assert.equal(is(null), false);
});

test("static bounds cover only the static casters and ignore camera culling", () => {
  const bundle = { worldMeshPositions: [], meshObjects: [
    mesh("bowl", { bounds: { minX: -50, minY: 0, minZ: -40, maxX: 50, maxY: 30, maxZ: 40 }, viewCulled: true, shadowCulled: false }),
    mesh("mover", { staticShadow: false, bounds: { minX: 900, minY: 0, minZ: 900, maxX: 901, maxY: 1, maxZ: 901 } }),
  ] };
  assert.deepEqual({ ...helpers.sceneShadowComputeBounds(bundle, true) }, { minX: -50, minY: 0, minZ: -40, maxX: 50, maxY: 30, maxZ: 40 });
  assert.equal(helpers.sceneShadowComputeBounds({ worldMeshPositions: [], meshObjects: [mesh("m", { staticShadow: false })] }, true), null, "no static caster, no layer");
});

test("only a directional light gets a static fit", () => {
  const bounds = { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 };
  assert.ok(helpers.sceneShadowStaticLightSpaceMatrix({ kind: "directional" }, bounds));
  assert.equal(helpers.sceneShadowStaticLightSpaceMatrix({ kind: "spot" }, bounds), null);
  assert.equal(helpers.sceneShadowStaticLightSpaceMatrix({ kind: "directional" }, null), null);
});

test("the static key changes with the light, the size and a static caster, and not with anything else", () => {
  const light = { kind: "directional", directionX: 0.3, directionY: -1, directionZ: 0.1 };
  const bundle = (extra: Partial<ShadowMesh> = {}): ShadowFrame => ({ worldMeshPositions: new Float32Array(9).fill(1), meshObjects: [
    mesh("bowl", { modelMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), ...extra }),
    { id: "player", castShadow: true, vertexOffset: 3, vertexCount: 3 },
  ] });
  const key = (b: ShadowFrame, l = light, size = 1024) => helpers.sceneShadowStaticKey(b, l, size);
  const base = key(bundle());
  assert.equal(key(bundle()), base, "an identical frame keeps the key");
  assert.notEqual(key(bundle(), { ...light, directionX: 0.31 }), base, "the light direction");
  assert.notEqual(key(bundle(), light, 2048), base, "the map size");
  assert.notEqual(key(bundle({ bounds: { minX: -1, minY: 0, minZ: -1, maxX: 1, maxY: 3, maxZ: 1 } })), base, "a static caster's bounds");
  assert.notEqual(key(bundle({ geometryRevision: 2 })), base, "a static caster's geometry");
  assert.notEqual(key(bundle({ modelMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 4, 0, 0, 1]) })), base, "a static caster's transform");
  const retained = bundle({ directVertices: true, vertices: { positions: new Float32Array(9), indices: new Uint32Array([0, 1, 2]), immutable: true, revision: 0 } });
  const retainedKey = key(retained);
  const original = retained.meshObjects[0].vertices!;
  retained.meshObjects[0].vertices = { ...original, indices: new Uint32Array([2, 1, 0]) };
  assert.notEqual(key(retained), retainedKey, "replacement retained topology can have the same revision and bounds");
  const large = bundle({ vertexCount: 192 });
  large.worldMeshPositions = new Float32Array(192 * 3);
  const prior = key(large);
  large.worldMeshPositions[3] = 0.5;
  assert.notEqual(key(large), prior, "interior motion beyond the first triangle vertex changes the key");
  const moved = bundle(); moved.meshObjects[1].vertexOffset = 6; moved.meshObjects[1].bounds = { minX: 5 };
  assert.equal(key(moved), base, "a moving caster does not touch the static layer");
  const withCamera = bundle({ viewCulled: true, shadowCulled: false, depthNear: 7 });
  assert.equal(key(withCamera), base, "the camera does not touch it");
});

// Round numbers and mirrored places differ only in the top bits of a float.
test("every place on a grid of round positions has a static key of its own", () => {
  const light = { kind: "directional", directionX: 0.3, directionY: -1, directionZ: 0.1 };
  const steps = Array.from({ length: 21 }, (_, i) => i - 10);
  const keys = new Set<number>();
  for (const x of steps) for (const y of steps) for (const z of steps) {
    keys.add(helpers.sceneShadowStaticKey({ meshObjects: [mesh("box", {
      bounds: { minX: x - 1, minY: y - 1, minZ: z - 1, maxX: x + 1, maxY: y + 1, maxZ: z + 1 },
      modelMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]),
    })] }, light, 1024));
  }
  assert.equal(keys.size, 21 ** 3);
});

// --- WebGPU ---------------------------------------------------------------

interface ShadowDevice<View> { createTexture(desc: { size: number[] }): { createView(desc?: GPUTextureViewDescriptor): View } }
interface ShadowSlot<View> {
  hasStatic: boolean; staticView: View | null;
  cascades: { lightMatrix: Float32Array | null; splitFar: number; biasScale: number }[];
}
interface CascadedShadowAPI {
  wgpuEnsureShadowSlot<View>(device: ShadowDevice<View>, previous: ShadowSlot<View> | null, size: number, layers: number,
    destroy: (texture: object) => void, withStatic?: boolean): ShadowSlot<View>;
  wgpuFitStaticShadow(slot: ShadowSlot<object>, light: object, rawMatrix: Float32Array, staticBounds: Partial<Bounds> | null): boolean;
  wgpuPackShadowUniforms(f: Float32Array, i32: Int32Array, slots: (ShadowSlot<object> | null)[], lightIndices: number[],
    lights: { shadowBias: number }[]): number[] | null;
  WGSL_SHADOW_UNIFORMS_STRUCT: string; WGSL_SHADOW_CASCADE_FNS: string; SCENE_WEBGPU_SHADOW_UNIFORM_BYTES: number;
}

function loadCSM(): CascadedShadowAPI {
  const source = fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", "webgpu-shadows.ts"), "utf8");
  const context: VMContext = { GPUTextureUsage: { RENDER_ATTACHMENT: 0x10, TEXTURE_BINDING: 0x4 }, Float32Array, Int32Array, Uint32Array, Math };
  vm.createContext(context);
  vm.runInContext([
    "function sceneNumber(v, f) { const n = Number(v); return Number.isFinite(n) ? n : f; }",
    "function sceneMat4MultiplyInto() {}",
    "function sceneShadowCascadeBiasScale() { return 1; }",
    "function sceneShadowStaticLightSpaceMatrix(light, bounds) { return bounds ? new Float32Array(16).fill(2) : null; }",
    "function sceneWebGPUShadowDepthMatrix(m) { return Float32Array.from(m); }",
    ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText,
    "globalThis.csm = { wgpuEnsureShadowSlot, wgpuFitStaticShadow, wgpuPackShadowUniforms, WGSL_SHADOW_UNIFORMS_STRUCT, WGSL_SHADOW_CASCADE_FNS, SCENE_WEBGPU_SHADOW_UNIFORM_BYTES };",
  ].join("\n"), context);
  return context.csm;
}
const csm = loadCSM();

test("a slot with a static layer has one more depth layer, at the index after the cascades", () => {
  const created: { size: number[] }[] = [];
  const device: ShadowDevice<{ v?: GPUTextureViewDescriptor }> = { createTexture(desc) { created.push(desc); return { createView: (v) => ({ v }) }; } };
  const destroyed: object[] = [];
  const slot = csm.wgpuEnsureShadowSlot(device, null, 512, 3, (t) => destroyed.push(t), true);
  assert.deepEqual(Array.from(created[0].size), [512, 512, 4]);
  assert.equal(slot.hasStatic, true);
  assert.equal(slot.staticView!.v!.baseArrayLayer, 3, "the static layer follows the three cascades");
  assert.equal(csm.wgpuEnsureShadowSlot(device, slot, 512, 3, (t) => destroyed.push(t), true), slot, "a matching slot is reused");
  const plain = csm.wgpuEnsureShadowSlot(device, slot, 512, 3, (t) => destroyed.push(t));
  assert.notEqual(plain, slot, "dropping the static casters rebuilds the texture without the layer");
  assert.equal(destroyed.length, 1);
  assert.deepEqual(Array.from(created[1].size), [512, 512, 3]);
  assert.equal(plain.hasStatic, false);
  assert.equal(plain.staticView, null);
});

test("the packed uniforms carry the static layer only while it holds a map", () => {
  const buffer = new ArrayBuffer(csm.SCENE_WEBGPU_SHADOW_UNIFORM_BYTES);
  const f = new Float32Array(buffer), i32 = new Int32Array(buffer);
  const device = { createTexture: () => ({ createView: () => ({}) }) };
  const slot = csm.wgpuEnsureShadowSlot(device, null, 256, 2, () => {}, true);
  slot.cascades.forEach((c) => { c.lightMatrix = new Float32Array(16).fill(1); c.splitFar = 10; c.biasScale = 1; });
  const light = { shadowBias: 0.004 };
  csm.wgpuPackShadowUniforms(f, i32, [slot, null], [0, -1], [light]);
  assert.equal(f[96], 0, "before the layer is fitted the flag is off");
  assert.equal(csm.wgpuFitStaticShadow(slot, light, new Float32Array(16), { minX: 0 }), true);
  csm.wgpuPackShadowUniforms(f, i32, [slot, null], [0, -1], [light]);
  assert.deepEqual([f[96], f[97]], [1, 1]);
  assert.deepEqual(Array.from(f.slice(80, 96)), Array(16).fill(2), "the static matrix sits after the cascade lanes");
  assert.equal(f[68], 2, "the cascade count stays the static layer's index");
  assert.equal(i32[200], 0);
  assert.equal(csm.wgpuFitStaticShadow(slot, light, new Float32Array(16), null), false);
  csm.wgpuPackShadowUniforms(f, i32, [slot, null], [0, -1], [light]);
  assert.equal(f[96], 0, "a light without a fit turns the layer off, so static casters shadow through the cascades");
  const second = csm.wgpuEnsureShadowSlot(device, null, 256, 1, () => {}, true);
  second.cascades[0].lightMatrix = new Float32Array(16).fill(1);
  csm.wgpuFitStaticShadow(second, light, new Float32Array(16), { minX: 0 });
  csm.wgpuPackShadowUniforms(f, i32, [null, second], [-1, 0], [light]);
  assert.equal(f[100 + 96], 1, "slot 1 has its own static lanes");
});

test("the WGSL reads the static layer after the cascades and keeps the darker result", () => {
  assert.match(csm.WGSL_SHADOW_UNIFORMS_STRUCT, /staticMatrix: mat4x4f,\s*staticParams: vec4f/);
  const wgsl = csm.WGSL_SHADOW_CASCADE_FNS;
  assert.match(wgsl, /fn shadowSlotFactor\(map: texture_depth_2d_array, samp: sampler_comparison, slot: ShadowCascades, worldPos: vec3f\) -> f32/);
  assert.match(wgsl, /fn shadowSlotCascadeFactor\(/);
  assert.match(wgsl, /if \(slot\.staticParams\.x > 0\.5\) \{ factor = min\(factor, shadowStaticTaps\(map, samp, slot, worldPos\)\); \}/);
  assert.match(wgsl, /shadowMapTaps\(map, samp, slot, ndc, slot\.staticParams\.y, i32\(slot\.params\.x\)\)/, "the layer index is the cascade count");
  assert.match(wgsl, /ndc\.z = clamp\(ndc\.z, 0\.0, 1\.0\);/, "a receiver past the far plane clamps instead of leaving the map");
});

function staticBundle(api: SceneFrameAPI, lights: object[], { casterX = -60, staticShadow = true } = {}) {
  const state = api.createSceneState({
    scene: {
      materials: [{ id: "m", color: "#ffffff", roughness: 1 }],
      objects: [
        { id: "bowl", kind: "box", width: 6, height: 6, depth: 6, x: casterX, y: 40, material: "m", wireframe: false, castShadow: true, staticShadow },
        { id: "player", kind: "box", width: 1, height: 2, depth: 1, y: 1, material: "m", wireframe: false, castShadow: true, receiveShadow: true },
        { id: "ground", kind: "box", width: 40, height: 0.1, depth: 40, y: 0, material: "m", wireframe: false, receiveShadow: true },
      ],
      lights,
    },
  }, { tier: "full" });
  return api.createSceneRenderBundle(
    64, 64, "#000000",
    { x: 0, y: 3, z: 8, fov: 60, near: 0.1, far: 100 },
    api.sceneStateObjectsWithMaterials(state), [], [], [], api.sceneStateLights(state), {},
    0, [], [], [], [], [], 0, false,
  );
}

async function harness(configure?: (device: FakeGPUDevice) => void) {
  return createBoardWebGPUHarness({ fresh: true, configureDevice(device) {
    configure?.(device);
    const create = device.createTexture.bind(device);
    device.createTexture = (desc) => {
      const texture = create(desc), view = texture.createView;
      texture.createView = (viewDesc) => Object.assign(view.call(texture, viewDesc), { desc: viewDesc || null, texture });
      return texture;
    };
  } });
}
const shadowPasses = (h: BoardWebGPUHarness, start: number) => h.fake.state.renderPasses.slice(start).filter((pass) => {
  const view = pass.descriptor && pass.descriptor.depthStencilAttachment && pass.descriptor.depthStencilAttachment.view;
  return pass.descriptor.colorAttachments.length === 0 && view && view.texture && view.texture.desc.label === "gosx-shadow-cascades";
});
const layerOf = (pass: FakeGPUPass) => pass.descriptor.depthStencilAttachment!.view.desc!.baseArrayLayer;
const sun = (extra = {}) => ({ id: "sun", kind: "directional", castShadow: true, directionX: 0.6, directionY: -0.8, directionZ: 0, shadowSize: 512, shadowCascades: 2, ...extra });

test("WebGPU draws the static layer once, keeps static casters out of the cascades, and redraws on a change", async () => {
  const h = await harness();
  try {
    const api = h.env.context.__gosx_scene3d_api;
    const render = (bundle: SceneDrawBundle) => {
      const start = h.fake.state.renderPasses.length; h.renderer.render(bundle, { width: 64, height: 64 }, { nowMS: 0, active: true }); return shadowPasses(h, start); };

    let passes = render(staticBundle(api, [sun()]));
    assert.deepEqual(passes.map(layerOf), [2, 0, 1], "the static layer, then the two cascades");
    const texture = h.fake.state.textures.find((t) => t.desc && t.desc.label === "gosx-shadow-cascades")!;
    assert.deepEqual(Array.from(texture.desc.size), [512, 512, 3], "two cascades and the static layer");
    assert.equal(passes[0].draws.length, 1, "the static layer draws the bowl and nothing else");
    assert.ok(passes[1].draws.length >= 1 && passes[2].draws.length >= 1, "the cascades still draw the moving caster");
    const { f } = shadowUniformState(h.fake);
    assert.deepEqual([f[96], f[68]], [1, 2], "the receivers read the layer at index 2");
    assert.equal(h.mount.getAttribute("data-gosx-scene3d-webgpu-static-shadow-passes"), "1");
    assert.equal(h.mount.getAttribute("data-gosx-scene3d-webgpu-static-shadow-layers"), "1");

    passes = render(staticBundle(api, [sun()]));
    assert.deepEqual(passes.map(layerOf), [0, 1], "an identical frame redraws only the cascades");
    assert.equal(h.mount.getAttribute("data-gosx-scene3d-webgpu-static-shadow-passes"), "1");

    passes = render(staticBundle(api, [sun({ directionX: 0.5 })]));
    assert.deepEqual(passes.map(layerOf), [2, 0, 1], "a new light direction redraws the layer");

    passes = render(staticBundle(api, [sun({ directionX: 0.5 })], { casterX: -62 }));
    assert.deepEqual(passes.map(layerOf), [2, 0, 1], "a moved static caster redraws the layer");
    assert.equal(h.mount.getAttribute("data-gosx-scene3d-webgpu-static-shadow-passes"), "3");

    passes = render(staticBundle(api, [sun({ directionX: 0.5 })], { casterX: -62, staticShadow: false }));
    assert.deepEqual(passes.map(layerOf), [0, 1], "without the flag there is no layer");
    assert.ok(passes.every((pass) => pass.draws.length >= 2), "and the bowl casts through the cascades again");
    assert.deepEqual(Array.from(h.fake.state.textures.filter((t) => t.desc && t.desc.label === "gosx-shadow-cascades").at(-1)!.desc.size), [512, 512, 2]);
  } finally { h.renderer.dispose(); }
});

test("WebGPU retries a static layer interrupted by pending pipeline validation", async () => {
  let interrupt = true;
  const h = await harness(device => {
    const create = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (desc) => {
      const encoder = create(desc);
      const begin = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = (pass) => {
        const view = pass.depthStencilAttachment?.view;
        if (interrupt && view?.texture?.desc?.label === "gosx-shadow-cascades" && view.desc!.baseArrayLayer === 2) {
          interrupt = false;
          throw Object.assign(new Error("shadow pipeline pending"), { pipelineValidation: true });
        }
        return begin(pass);
      };
      return encoder;
    };
  });
  try {
    const bundle = staticBundle(h.env.context.__gosx_scene3d_api, [sun()]);
    bundle.expensivePassCadence = 4; // an interrupted frame does not count as the frame that drew the map
    const render = () => h.renderer.render(bundle, { width: 64, height: 64 }, { nowMS: 0, active: true });
    assert.equal(render(), "pending");
    const start = h.fake.state.renderPasses.length;
    render();
    assert.deepEqual(shadowPasses(h, start).map(layerOf), [2, 0, 1]);
  } finally { h.renderer.dispose(); }
});

test("WebGPU holds a shadow map, and the matrices it was drawn with, between the frames that a rung redraws it in", async () => {
  const h = await harness();
  try {
    const api = h.env.context.__gosx_scene3d_api;
    const render = (lights: object[], cadence = 4, worldOrigin: Vector3 | null = null) => {
      const bundle = staticBundle(api, lights), start = h.fake.state.renderPasses.length;
      Object.assign(bundle, { expensivePassCadence: cadence, worldOrigin });
      h.renderer.render(bundle, { width: 64, height: 64 }, { nowMS: 0, active: true });
      return shadowPasses(h, start).map(layerOf);
    };
    const matrices = () => Array.from(shadowUniformState(h.fake).f.slice(0, 32));

    // The light turns a little in every frame.
    let drawn: unknown[] = [];
    for (let frame = 0; frame < 9; frame++) {
      const passes = render([sun({ directionX: 0.6 - frame * 0.02 })]);
      if (frame % 4 === 0) {
        assert.deepEqual(passes, [2, 0, 1], "frame " + frame + " redraws the static layer and both cascades");
        assert.notDeepEqual(matrices(), drawn);
        drawn = matrices();
      } else {
        assert.deepEqual(passes, [], "frame " + frame + " keeps the map");
        assert.deepEqual(matrices(), drawn, "and reads it with the matrices it was drawn with");
        assert.equal(h.mount.getAttribute("data-gosx-scene3d-webgpu-static-shadow-layers"), "1");
      }
    }

    const spot = { id: "spot", kind: "spot", castShadow: true, x: 0, y: 12, z: 0, directionX: 0, directionY: -1, directionZ: 0, angle: 0.8, range: 40, shadowSize: 512 };
    const lamp = { ...spot, id: "lamp", x: 3 };
    assert.deepEqual(render([spot, lamp]), [0, 0], "new maps are drawn at once");
    assert.deepEqual(render([spot, lamp]), []);
    assert.deepEqual(render([lamp]), [0], "a light does not take over the map of another one");
    assert.deepEqual(render([lamp]), []);
    assert.deepEqual(render([lamp], 4, { x: 64, y: 0, z: 0 }), [0], "a map does not outlive the floating origin it was drawn for");
    assert.deepEqual(render([lamp], 4, { x: 64, y: 0, z: 0 }), []);
    assert.deepEqual(render([lamp], 1, { x: 64, y: 0, z: 0 }), [0], "a rung without a cadence draws every frame");
  } finally { h.renderer.dispose(); }
});

// mountedFrames mounts a page with one box under a sun and a quality rung that
// redraws shadows every fourth frame. It returns, for each of the next 120
// animation frames, whether the picture and the shadow map were drawn.
async function mountedFrames(box: Partial<SceneObjectRecord>, postEffects: ScenePostEffect[] = []) {
  const mount = new FakeElement("div", null), fake = makeFakeGPUDevice({ renderBundles: true });
  mount.id = "scene-cadence";
  const chunks = Object.fromEntries(["engines", "scene3d-webgpu", "scene3d-postfx-webgpu", "scene3d-webgpu-post", "scene3d-compute", "scene3d-shadows"].map((name) =>
    [`/gosx/bootstrap-feature-${name}.js`, { text: readBuilt(`bootstrap-feature-${name}.js`) }]));
  const env = createContext({ elements: [mount], enableWebGPU: true, enableWebGL2: true, fetchRoutes: chunks,
    navigatorGPU: { requestAdapter: async () => ({ features: new Set(), limits: {}, requestDevice: async () => fake.device }), getPreferredCanvasFormat: () => "rgba8unorm" },
    createWebGPUContext: () => ({ configure() {}, unconfigure() {}, getCurrentTexture: () => ({ createView: () => ({}) }) }),
    manifest: scene3dWebGLSplitManifest(mount.id, { preferWebGPU: true, autoRotate: false, capabilityTier: "full", camera: { x: 0, y: 1.5, z: 6, fov: 60 },
      scene: { backendCaps: { capable: ["webgpu", "webgl"], degraded: {}, reasons: [] }, postEffects,
        qualityLadder: [{ name: "only", expensivePassCadence: 4, postEffects: ["taa"] }],
        lights: [{ id: "sun", kind: "directional", castShadow: true, directionX: 0.3, directionY: -1, shadowSize: 512 }],
        objects: [{ id: "box", kind: "box", width: 1, height: 1, depth: 1, castShadow: true, receiveShadow: true, ...box }] } }) });
  Object.assign(env.context, { GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 } });
  const raf = installManualRAF(env.context);
  runScript(bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  runScript(bootstrapFeatureScene3DSource, env.context, "bootstrap-feature-scene3d.js");
  await flushAsyncWork(); await flushSceneInitialFrameBoundary(raf); await flushAsyncWork();
  const frames: { picture: boolean; shadow: boolean }[] = [];
  for (let frame = 1; frame <= 120; frame++) {
    const start = fake.state.renderPasses.length;
    raf.flush(frame * 16); await flushAsyncWork();
    const passes = fake.state.renderPasses.slice(start).map((pass) => pass.descriptor);
    frames.push({ picture: passes.some((p) => p.colorAttachments.length > 0), shadow: passes.some((p) => p.colorAttachments.length === 0) });
  }
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-loop"), "stopped");
  return frames;
}

test("a scene that stops moving draws its shadows once more, whatever frame it stops in", async () => {
  // One of the four durations ends in the frame that redraws the map anyway.
  for (const duration of [400, 416, 432, 448]) {
    const frames = await mountedFrames({ x: 3, transition: { in: { duration, easing: "linear" } }, inState: { x: -3 } });
    const last = frames.findLastIndex((frame) => frame.picture);
    assert.ok(last * 16 >= duration - 32, "the box moved for " + duration + " ms, the last picture is frame " + last);
    assert.ok(frames.slice(0, last).some((frame) => frame.picture && !frame.shadow), "the rung keeps the map in some frames");
    assert.equal(frames.findLastIndex((frame) => frame.shadow), last, "the last picture has a fresh map after " + duration + " ms");
  }
});

test("a still scene with temporal anti-aliasing stops drawing when a rung keeps shadow maps", async () => {
  const frames = await mountedFrames({}, [{ kind: "taa" }]);
  const drawn = frames.filter((frame) => frame.picture).length;
  assert.ok(drawn >= 32 && drawn <= 48, drawn + " pictures");
});

test("WebGPU spot lights have no static layer and shadow static casters through their one map", async () => {
  const h = await harness();
  try {
    const api = h.env.context.__gosx_scene3d_api;
    const start = h.fake.state.renderPasses.length;
    const spot = { id: "spot", kind: "spot", castShadow: true, x: 0, y: 12, z: 0, directionX: 0, directionY: -1, directionZ: 0, angle: 0.8, range: 40, shadowSize: 512 };
    h.renderer.render(staticBundle(api, [spot], { casterX: 0 }), { width: 64, height: 64 }, { nowMS: 0, active: true });
    const passes = shadowPasses(h, start);
    assert.equal(passes.length, 1);
    assert.ok(passes[0].draws.length >= 2, "the flagged mesh is drawn into the spot's map");
    assert.deepEqual(Array.from(h.fake.state.textures.find((t) => t.desc && t.desc.label === "gosx-shadow-cascades")!.desc.size), [512, 512, 1]);
  } finally { h.renderer.dispose(); }
});

// --- WebGL2 ---------------------------------------------------------------

async function mountWebGLStaticScene(staticShadow: boolean) {
  class GL extends FakeWebGLContext {
    MAX_TEXTURE_IMAGE_UNITS: number;
    constructor() { super(); this.MAX_TEXTURE_IMAGE_UNITS = 0x8872; }
    getParameter(param: number) { return param === this.MAX_TEXTURE_IMAGE_UNITS ? 32 : super.getParameter(param); }
  }
  const mount = new FakeElement("div", null);
  mount.id = "scene-static-shadow-root";
  const env = createContext({
    elements: [mount], enableWebGL2: true, disableCanvas2D: true, createWebGL2Context: () => new GL(),
    manifest: { engines: [{ id: "gosx-engine-static-shadow", component: "GoSXScene3D", kind: "surface", mountId: "scene-static-shadow-root", props: {
      width: 320, height: 180, camera: { x: 0, y: 0, z: 6, near: 0.1, far: 100, fov: 72 },
      scene: {
        lights: [{ id: "sun", kind: "directional", castShadow: true, shadowCascades: 2, shadowSize: 256, directionX: 0.6, directionY: -0.8, directionZ: 0 }],
        objects: [{ id: "bowl", kind: "gltf-mesh", materialKind: "pbr", castShadow: true, receiveShadow: true, staticShadow,
          vertices: { count: 3, positions: [0, 1, 0, -1, -1, 0, 1, -1, 0], normals: [0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0.5, 1, 0, 0, 1, 0] } }],
      } } }] },
  });
  env.context.WebGL2RenderingContext = GL;
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  await flushAsyncWork();
  return { mount, gl: mount.children[0].getContext("webgl2")!, env };
}

test("WebGL2 holds the static layer as one more array layer and draws it once", async () => {
  const { mount, gl, env } = await mountWebGLStaticScene(true);
  assert.equal(mount.getAttribute("data-gosx-scene3d-renderer"), "webgl");
  const layers = gl.ops.filter((op) => op[0] === "framebufferTextureLayer").map((op) => op[5]);
  assert.deepEqual(layers, [0, 1, 2], "two cascades, then the static layer");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgl-static-shadow-layers"), "1");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgl-static-shadow-passes"), "1");
  const enabled = gl.ops.filter((op) => op[0] === "uniform2f" && op[1] === "u_staticShadow0").at(-1);
  assert.equal(enabled && enabled[2], 1, "the receiver shader is told the layer holds a map");
  assert.equal(env.consoleLogs.error.length, 0);
});

test("WebGL2 without the flag allocates no static layer", async () => {
  const { mount, gl, env } = await mountWebGLStaticScene(false);
  assert.deepEqual(gl.ops.filter((op) => op[0] === "framebufferTextureLayer").map((op) => op[5]), [0, 1]);
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgl-static-shadow-layers") || "0", "0");
  assert.equal(mount.getAttribute("data-gosx-scene3d-webgl-static-shadow-passes") || "0", "0");
  assert.equal(env.consoleLogs.error.length, 0);
});
