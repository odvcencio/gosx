// glTF loader tests (19-scene-gltf.js) — extension parsing and material mapping.
//
// The loader had no test coverage before this suite. These tests load two
// bootstrap fragments into ONE VM context, the way the shipped bundles
// concatenate them:
//   - 11-scene-math.ts   -> SCENE_IDENTITY_MAT4, sceneMat4Multiply, sceneTRSToMat4
//   - 19-scene-gltf.js   -> the GLB/glTF parser and the extension mapping
//
// The fragments declare plain top-level functions, so running them in a VM
// context publishes those functions as context globals. The tests call them
// directly. No network and no GPU is involved: every fixture is a JSON glTF
// with an inline ArrayBuffer standing in for the GLB binary chunk.
//
// Scope of these tests:
//   - KHR_materials_* factor mapping onto StandardMaterial fields
//   - KHR_texture_transform baked into the UV buffer
//   - KHR_materials_unlit selecting the flat shading path
//   - named errors for the compression extensions the loader cannot decode
//   - animation channel component width, including morph "weights" channels
//   - accessor lookup tables staying inert for inherited or unknown keys

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(__dirname, "bootstrap-src");

function readSource(name: string) {
  return fs.readFileSync(name.startsWith("../") ? path.join(__dirname, name) : path.join(srcDir, name), "utf8");
}

// Match the production TypeScript syntax before evaluating the real loader.
const { readSceneGLTFSource } = createRequire(import.meta.url)("./scene3d-test-source.ts");
const gltfSource = ts.transpileModule(readSceneGLTFSource(), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

type Context = import("node:vm").Context;
interface LoaderOptions {
  fetch?: (url: string, init: RequestInit) => Promise<object>;
  location?: { href: string };
  urlAPI?: { createObjectURL(blob: object): string };
  // Loads the scene core too, so a test can normalize what the loader returns.
  sceneRuntime?: boolean;
}
interface FakeBlob { parts: ArrayBuffer[]; type?: string; }

function createLoaderContext(options: LoaderOptions = {}) {
  const warnings: string[] = [];
  const sandbox: Context = {
    console: {
      warn: (...args: unknown[]) => warnings.push(args.join(" ")),
      error: () => {},
      log: () => {},
    },
    Math,
    JSON,
    Number,
    Object,
    Array,
    String,
    Boolean,
    isFinite,
    Float32Array,
    Uint8Array,
    Uint16Array,
    Uint32Array,
    Int8Array,
    Int16Array,
    ArrayBuffer,
    DataView,
    TextDecoder,
    Error,
    URL,
    Blob: class {
      declare parts: ArrayBuffer[]; declare type?: string;
      constructor(parts: ArrayBuffer[], options?: { type?: string }) {
        this.parts = parts;
        this.type = options && options.type;
      }
    },
    fetch: options.fetch || (() => Promise.reject(new Error("fetch not configured"))),
    location: options.location || { href: "http://localhost:3000/" },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.URL = options.urlAPI || { createObjectURL: () => "blob:fake" };

  const context = vm.createContext(sandbox);
  if (options.sceneRuntime) {
    for (const name of [
      "10-runtime-primitives.ts",
      "10-runtime-scene-utils.ts",
      "11-scene-math.ts",
      "12-scene-geometry.ts",
      "13-scene-material.ts",
    ]) {
      vm.runInContext(readSource(name), context, { filename: name });
    }
    const core = readSource("10-runtime-scene-core.ts");
    const marker = core.indexOf("// Scene3D shared API");
    assert.ok(marker >= 0, "core shared API marker located");
    vm.runInContext(core.slice(0, marker), context, { filename: "10-runtime-scene-core.ts" });
  } else {
    vm.runInContext(readSource("11-scene-math.ts"), context, { filename: "11-scene-math.ts" });
  }
  vm.runInContext(gltfSource, context, { filename: "gltf.ts" });
  return { context, sandbox, warnings };
}

// call runs one loader function inside the VM and returns a realm-free result.
function call(context: Context, expression: string) {
  return vm.runInContext(expression, context);
}

// plain strips the VM realm prototypes so node:assert can compare values.
function plain(value: unknown) {
  return JSON.parse(JSON.stringify(value));
}

// --- Fixtures ---------------------------------------------------------------

interface MaterialDocument { asset: { version: string }; materials: object[]; buffers?: object[]; bufferViews?: object[]; images?: object[]; textures?: object[]; }

// materialDoc wraps one material record in the smallest valid glTF document.
function materialDoc(material: object): MaterialDocument {
  return { asset: { version: "2.0" }, materials: [material] };
}

function extractMaterial(context: Context, material: object) {
  const doc = JSON.stringify(materialDoc(material));
  return plain(call(context, `gltfExtractMaterial(${doc}, 0, null)`));
}

function extractTexturedMaterial(context: Context) {
  const doc = {
    asset: { version: "2.0" },
    images: [
      { uri: "base.png" },
      { uri: "normal.png" },
      { uri: "metal-rough.png" },
      { uri: "ao.png" },
      { uri: "emissive.png" },
    ],
    textures: [
      { source: 0 },
      { source: 1 },
      { source: 2 },
      { source: 3 },
      { source: 4 },
    ],
    materials: [{
      pbrMetallicRoughness: {
        baseColorTexture: { index: 0 },
        metallicRoughnessTexture: { index: 2 },
      },
      normalTexture: { index: 1 },
      occlusionTexture: { index: 3 },
      emissiveTexture: { index: 4 },
    }],
  };
  return plain(call(context, `gltfExtractMaterial(${JSON.stringify(doc)}, 0, null)`));
}

// One shared image URI feeds both specular slots so the tests can pin the
// role/transfer split even when the source bytes are identical.
function extractSpecularTexturedMaterial(context: Context, imageUri: string) {
  const doc = {
    asset: { version: "2.0" },
    images: [{ uri: imageUri }],
    textures: [{ source: 0 }],
    materials: [{
      pbrMetallicRoughness: { roughnessFactor: 0.4 },
      extensions: {
        KHR_materials_specular: {
          specularFactor: 0.5,
          specularTexture: { index: 0 },
          specularColorTexture: { index: 0 },
        },
      },
    }],
  };
  return plain(call(context, `gltfExtractMaterial(${JSON.stringify(doc)}, 0, null)`));
}

test("GLB PBR factors survive object normalization and material profiling", () => {
  const { context } = createLoaderContext({ sceneRuntime: true });
  const document = {
    asset: { version: "2.0" },
    images: [{ uri: "normal.png" }, { uri: "occlusion.png" }],
    textures: [{ source: 0 }, { source: 1 }],
    materials: [
      {
        pbrMetallicRoughness: { baseColorFactor: [0.2, 0.4, 0.8, 1] },
        emissiveFactor: [0.8, 0.15, 0.05],
        extensions: { KHR_materials_emissive_strength: { emissiveStrength: 4 } },
      },
      { pbrMetallicRoughness: { baseColorFactor: [0.9, 0.7, 0.3, 1] } },
      { normalTexture: { index: 0, scale: 0 } },
      { occlusionTexture: { index: 1, strength: 0 } },
    ],
  };
  const raw = document.materials.map((_, index) => plain(call(context,
    `gltfExtractMaterial(${JSON.stringify(document)}, ${index}, null)`)));
  const normalized = raw.map((material, index) => plain(call(context,
    `normalizeSceneObject(${JSON.stringify({ kind: "mesh", material })}, ${index}, null)`)));
  const profile = (object: object) => plain(call(context,
    `sceneObjectMaterialProfile(${JSON.stringify(object)})`));

  assert.deepEqual(raw[0].emissiveColor, [0.8, 0.15, 0.05]);
  assert.equal(raw[0].emissive, 4);
  assert.deepEqual(raw[1].emissiveColor, [0, 0, 0]);
  assert.equal(raw[1].emissive, 1);
  assert.equal(raw[2].normalScale, 0);
  assert.equal(raw[3].occlusionStrength, 0);

  assert.deepEqual(normalized[0].emissiveColor, raw[0].emissiveColor);
  assert.equal(normalized[0].emissive, 4);
  assert.deepEqual(normalized[1].emissiveColor, [0, 0, 0]);
  assert.equal(normalized[2].normalScale, 0);
  assert.equal(normalized[3].occlusionStrength, 0);

  const coloredProfile = profile(normalized[0]);
  const darkProfile = profile(normalized[1]);
  assert.deepEqual(coloredProfile.emissiveColor, [0.8, 0.15, 0.05]);
  assert.equal(coloredProfile.emissive, 4);
  assert.deepEqual(darkProfile.emissiveColor, [0, 0, 0]);
  assert.notEqual(coloredProfile.key, darkProfile.key);
});

// --- KHR_materials_ior ------------------------------------------------------

// The loader owns ior normalization itself: the standalone loader context
// loads only 11-scene-math.ts + gltf.ts, so the spec contract (finite >= 1
// valid, explicit 0 = compatibility mode, everything else defaults to 1.5)
// must not lean on the scene material helpers.
test("gltfExtractMaterial normalizes KHR_materials_ior to the spec contract", () => {
  const { context } = createLoaderContext();

  // Omitted extension: no ior field; downstream normalization defaults.
  assert.equal("ior" in extractMaterial(context, { pbrMetallicRoughness: {} }), false);

  // Finite ior >= 1 is valid without the legacy max=5 truncation.
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_ior: { ior: 1 } } }).ior, 1);
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_ior: { ior: 1.33 } } }).ior, 1.33);
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_ior: { ior: 1.5 } } }).ior, 1.5);
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_ior: { ior: 2.42 } } }).ior, 2.42);
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_ior: { ior: 6 } } }).ior, 6);
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_ior: { ior: 40 } } }).ior, 40);

  // Explicit numeric zero is the glTF compatibility mode: preserved as 0,
  // never defaulted and never clamped to 1.
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_ior: { ior: 0 } } }).ior, 0);

  // 0<ior<1, negative, null, non-numeric and missing values default to 1.5.
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_ior: { ior: 0.5 } } }).ior, 1.5);
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_ior: { ior: -1 } } }).ior, 1.5);
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_ior: { ior: null } } }).ior, 1.5);
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_ior: { ior: "2.5" } } }).ior, 1.5);
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_ior: {} } }).ior, 1.5);

  // Non-finite numbers cannot travel through JSON; exercise them directly in
  // the loader realm.
  const nonFinite = call(context,
    "gltfExtractMaterial({asset:{version:'2.0'},materials:[{extensions:{'KHR_materials_ior':{ior: Infinity}}}]}, 0, null)");
  assert.equal(plain(nonFinite).ior, 1.5);
});

// --- Effective alpha mode ---------------------------------------------------

test("gltfExtractMaterial: OPAQUE forces opacity 1, other modes preserve alpha", () => {
  const { context } = createLoaderContext();

  const omitted = extractMaterial(context, { pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0] } });
  assert.equal(omitted.alphaMode, "OPAQUE");
  assert.equal(omitted.opacity, 1);
  assert.equal(omitted.color, "#ff0000");

  const opaque = extractMaterial(context, { alphaMode: "OPAQUE", pbrMetallicRoughness: { baseColorFactor: [0, 1, 0, 0.25] } });
  assert.equal(opaque.alphaMode, "OPAQUE");
  assert.equal(opaque.opacity, 1);

  const blendQuarter = extractMaterial(context, { alphaMode: "BLEND", pbrMetallicRoughness: { baseColorFactor: [0, 0, 1, 0.25] } });
  assert.equal(blendQuarter.alphaMode, "BLEND");
  assert.equal(blendQuarter.opacity, 0.25);

  const blendOne = extractMaterial(context, { alphaMode: "BLEND", pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } });
  assert.equal(blendOne.opacity, 1);

  // MASK keeps its authored alpha, gains the glTF default alphaCutoff, and
  // remains on the opaque/depth-writing route for fragment coverage testing.
  const mask = extractMaterial(context, { alphaMode: "MASK", pbrMetallicRoughness: { baseColorFactor: [1, 1, 0, 0.4] } });
  assert.equal(mask.alphaMode, "MASK");
  assert.equal(mask.opacity, 0.4);
  assert.equal(mask.alphaCutoff, 0.5);

  // The production gate itself: BLEND is always alpha, otherwise by opacity.
  assert.equal(call(context, `gltfIsAlphaMaterial({ alphaMode: "BLEND", opacity: 1 })`), true);
  assert.equal(call(context, `gltfIsAlphaMaterial({ alphaMode: "MASK", opacity: 0.4 })`), false);
  assert.equal(call(context, `gltfIsAlphaMaterial({ alphaMode: "OPAQUE", opacity: 0.5 })`), true);
  assert.equal(call(context, `gltfIsAlphaMaterial({ alphaMode: "OPAQUE", opacity: 1 })`), false);
});

// One shared in-memory scene: three primitives (points mode 0, LINE_STRIP
// mode 3, triangles mode 4) over a single 3-vertex noncollinear accessor.
function alphaSceneDoc(material: object) {
  return {
    asset: { version: "2.0" },
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [
      { attributes: { POSITION: 0 }, mode: 0, material: 0 },
      { attributes: { POSITION: 0 }, mode: 3, material: 0 },
      { attributes: { POSITION: 0 }, mode: 4, material: 0 },
    ] }],
    materials: [material],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] }],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    buffers: [{ byteLength: 36 }],
  };
}

test("gltfExtractScene propagates effective alpha to points, lines and meshes", () => {
  const { context } = createLoaderContext();
  const cases = [
    { name: "omitted-a0", material: { pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0] } }, opacity: 1, alpha: false, depthWrite: true },
    { name: "omitted-a25", material: { pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0.25] } }, opacity: 1, alpha: false, depthWrite: true },
    { name: "OPAQUE-a0", material: { alphaMode: "OPAQUE", pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0] } }, opacity: 1, alpha: false, depthWrite: true },
    { name: "OPAQUE-a25", material: { alphaMode: "OPAQUE", pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0.25] } }, opacity: 1, alpha: false, depthWrite: true },
    { name: "BLEND-a25", material: { alphaMode: "BLEND", pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0.25] } }, opacity: 0.25, alpha: true, depthWrite: false },
    { name: "BLEND-a1", material: { alphaMode: "BLEND", pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } }, opacity: 1, alpha: true, depthWrite: false },
    // MASK keeps its authored alpha and depthWrite (points gate on
    // alphaMode !== "BLEND") and stays out of the blended alpha pass, so the
    // shared predicate maps it to the opaque pass.
    { name: "MASK-a04", material: { alphaMode: "MASK", pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0.4] } }, opacity: 0.4, alpha: false, depthWrite: true },
    // BLEND with alpha 0 is still alpha (alphaMode === "BLEND" gate) and disables depthWrite.
    { name: "BLEND-a0", material: { alphaMode: "BLEND", pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0] } }, opacity: 0, alpha: true, depthWrite: false },
  ];
  for (const c of cases) {
    const doc = JSON.stringify(alphaSceneDoc(c.material));
    // Run extraction against a live VM doc object and serialize the SAME
    // object before and after, so the mutation check cannot be vacuous.
    const res = plain(call(context,
      `(function () {` +
      `  var docObj = ${doc};` +
      `  var before = JSON.stringify(docObj);` +
      `  var scene = gltfExtractScene(docObj, new Float32Array([0,0,0, 1,0,0, 0,1,0]).buffer);` +
      `  return { before: before, after: JSON.stringify(docObj), scene: scene };` +
      `})()`));
    const scene = res.scene;
    assert.equal(res.before, res.after, `${c.name}: gltfExtractScene mutated the source doc`);

    assert.equal(scene.points.length, 1);
    assert.equal(scene.points[0].opacity, c.opacity);
    assert.equal(scene.points[0].blendMode, c.alpha ? "alpha" : "");
    assert.equal(scene.points[0].depthWrite, c.depthWrite);

    assert.equal(scene.objects.length, 2);
    const lines = scene.objects.find((o: { kind: string }) => o.kind === "lines");
    const mesh = scene.objects.find((o: { kind: string }) => o.kind === "gltf-mesh");
    assert.ok(lines && mesh);
    assert.equal(lines.opacity, c.opacity);
    assert.equal(lines.blendMode, c.alpha ? "alpha" : "");
    assert.equal(mesh.renderPass, c.alpha ? "alpha" : "opaque");
    assert.equal(mesh.material.opacity, c.opacity);

    // Extraction never mutates the RGB channels (doc immutability is proven
    // by the before/after comparison above).
    assert.equal(mesh.material.color, "#ff0000");
  }
});

// --- accessor lookup tables -------------------------------------------------

// A hostile or corrupt componentType or type string must fall through to the
// pre-table defaults — scalar width 1, a Float32Array view, values copied
// through normalization unchanged — instead of matching inherited
// Object.prototype keys. The component/type/normalize tables are built
// null-prototype at construction; the interleaved row below also pins the
// second component-format lookup inside gltfReadAccessor, where byte-stride
// reads resolve both the view record and its DataView reader name from the
// same table before hitting the Float32 fallback.
test("accessor lookup tables ignore inherited and unknown keys", () => {
  const { context } = createLoaderContext();
  const result = plain(call(context, `
    var input = new Float32Array([0.25, 0.5]);
    var interleaved = new Float32Array([0.25, 42, 0.5, 43]);
    var rows = ["constructor", "toString", "__proto__", "unknown"].map(function(key) {
      return {
        key: key,
        count: gltfAccessorTypeCount(key),
        view: Array.from(gltfTypedArrayView(input.buffer, 0, key, 2)),
        normalized: Array.from(gltfNormalizeAccessorValues(input, key)),
        interleaved: Array.from(gltfReadAccessor({
          accessors: [{ bufferView: 0, byteOffset: 0, componentType: key, count: 2, type: "SCALAR" }],
          bufferViews: [{ byteOffset: 0, byteStride: 8 }],
        }, 0, interleaved.buffer)),
      };
    });
    ({ rows: rows });
  `));
  for (const row of result.rows) {
    assert.equal(row.count, 1, `${row.key} must read as one scalar component`);
    assert.deepEqual(row.view, [0.25, 0.5], `${row.key} must build a Float32Array view`);
    assert.deepEqual(row.normalized, [0.25, 0.5], `${row.key} must copy through normalization unchanged`);
    assert.deepEqual(
      row.interleaved,
      [0.25, 0.5],
      `${row.key} must read interleaved elements through the Float32 fallback`,
    );
  }
});

test("multi-buffer accessors honor buffer indices, interleaving, sparse views, animation and skin data", () => {
  const { context, sandbox } = createLoaderContext();
  const positionBuffer = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
  ]).buffer;
  const interleavedBuffer = new ArrayBuffer(3 * 16);
  const interleaved = new DataView(interleavedBuffer);
  for (let i = 0; i < 3; i++) {
    interleaved.setFloat32(i * 16, 0, true);
    interleaved.setFloat32(i * 16 + 4, 0, true);
    interleaved.setFloat32(i * 16 + 8, 1, true);
    interleaved.setFloat32(i * 16 + 12, 99, true);
  }
  const indicesBuffer = new Uint16Array([2, 1, 0]).buffer;
  const sparseIndexBuffer = new Uint8Array([2]).buffer;
  const sparseValueBuffer = new Float32Array([9, 8, 7]).buffer;
  const animationBuffer = new Float32Array([0, 1, 0, 0, 0, 1, 0, 0]).buffer;
  const inverseBindBuffer = new Float32Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    0, 0, 0, 1,
  ]).buffer;
  const buffers = [
    positionBuffer, interleavedBuffer, indicesBuffer, sparseIndexBuffer,
    sparseValueBuffer, animationBuffer, inverseBindBuffer,
  ];
  const doc = {
    asset: { version: "2.0" },
    buffers: buffers.map((buffer) => ({ byteLength: buffer.byteLength })),
    bufferViews: [
      { buffer: 0, byteLength: 36 },
      { buffer: 1, byteLength: 48, byteStride: 16 },
      { buffer: 2, byteLength: 6 },
      { buffer: 3, byteLength: 1 },
      { buffer: 4, byteLength: 12 },
      { buffer: 5, byteOffset: 0, byteLength: 8 },
      { buffer: 5, byteOffset: 8, byteLength: 24 },
      { buffer: 6, byteLength: 64 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 2, componentType: 5123, count: 3, type: "SCALAR" },
      {
        componentType: 5126,
        count: 3,
        type: "VEC3",
        sparse: {
          count: 1,
          indices: { bufferView: 3, componentType: 5121 },
          values: { bufferView: 4 },
        },
      },
      { bufferView: 5, componentType: 5126, count: 2, type: "SCALAR" },
      { bufferView: 6, componentType: 5126, count: 2, type: "VEC3" },
      { bufferView: 7, componentType: 5126, count: 1, type: "MAT4" },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2 }] }],
    nodes: [{ mesh: 0, skin: 0 }],
    scenes: [{ nodes: [0] }],
    skins: [{ joints: [0], inverseBindMatrices: 6 }],
    animations: [{
      name: "move",
      samplers: [{ input: 4, output: 5, interpolation: "LINEAR" }],
      channels: [{ sampler: 0, target: { node: 0, path: "translation" } }],
    }],
  };
  sandbox.__multiDoc = doc;
  sandbox.__multiBuffers = buffers;
  const result = plain(call(context, `
    var sparse = gltfReadAccessor(__multiDoc, 3, __multiBuffers);
    var scene = gltfExtractScene(__multiDoc, __multiBuffers);
    ({
      regular: Array.from(gltfReadAccessor(__multiDoc, 0, __multiBuffers)),
      interleaved: Array.from(gltfReadAccessor(__multiDoc, 1, __multiBuffers)),
      indices: Array.from(gltfReadAccessor(__multiDoc, 2, __multiBuffers)),
      vertexIndices: Array.from(scene.objects[0].vertices.indices || []),
      sparse: Array.from(sparse),
      positions: Array.from(scene.objects[0].vertices.positions),
      normals: Array.from(scene.objects[0].vertices.normals),
      animationTimes: Array.from(scene.animations[0].channels[0].times),
      animationValues: Array.from(scene.animations[0].channels[0].values),
      inverseBind: Array.from(scene.skins[0].inverseBindMatrices),
    });
  `));

  // The normal accessor lives in buffer 1. Reading buffer 0 by mistake would
  // produce zeros (and the interleaved sentinel would never be observed).
  assert.deepEqual(result.regular, [0, 0, 0, 1, 0, 0, 0, 1, 0]);
  assert.deepEqual(result.interleaved, [0, 0, 1, 0, 0, 1, 0, 0, 1]);
  assert.deepEqual(result.indices, [2, 1, 0]);
  assert.deepEqual(result.sparse, [0, 0, 0, 0, 0, 0, 9, 8, 7]);
  assert.deepEqual(result.vertexIndices, [2, 1, 0]);
  assert.deepEqual(result.positions, [0, 0, 0, 1, 0, 0, 0, 1, 0]);
  assert.deepEqual(result.normals, [0, 0, 1, 0, 0, 1, 0, 0, 1]);
  assert.deepEqual(result.animationTimes, [0, 1]);
  assert.deepEqual(result.animationValues, [0, 0, 0, 1, 0, 0]);
  assert.equal(result.inverseBind[0], 1);
  assert.equal(result.inverseBind[5], 1);
  assert.equal(result.inverseBind[10], 1);
  assert.equal(result.inverseBind[15], 1);
});

test("sparse overlays normalize after merging without mutating base bytes", () => {
  const { context, sandbox } = createLoaderContext();
  const base = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90]).buffer;
  const indices = new Uint8Array([1]).buffer;
  const values = new Uint8Array([255, 128, 0]).buffer;
  const doc = {
    asset: { version: "2.0" },
    buffers: [
      { byteLength: base.byteLength },
      { byteLength: indices.byteLength },
      { byteLength: values.byteLength },
    ],
    bufferViews: [
      { buffer: 0, byteLength: base.byteLength },
      { buffer: 1, byteLength: indices.byteLength },
      { buffer: 2, byteLength: values.byteLength },
    ],
    accessors: [{
      bufferView: 0,
      componentType: 5121,
      normalized: true,
      count: 3,
      type: "VEC3",
      sparse: {
        count: 1,
        indices: { bufferView: 1, componentType: 5121 },
        values: { bufferView: 2 },
      },
    }],
  };
  sandbox.__sparseDoc = doc;
  sandbox.__sparseBuffers = [base, indices, values];
  const result = plain(call(context, `
    var first = gltfReadAccessor(__sparseDoc, 0, __sparseBuffers);
    var second = gltfReadAccessor(__sparseDoc, 0, __sparseBuffers);
    ({ first: Array.from(first), second: Array.from(second), base: Array.from(new Uint8Array(__sparseBuffers[0])) });
  `));
  const expected = Array.from(new Float32Array([
    10 / 255, 20 / 255, 30 / 255, 1, 128 / 255, 0,
    70 / 255, 80 / 255, 90 / 255,
  ]));
  assert.deepEqual(result.first, expected);
  assert.deepEqual(result.second, result.first);
  assert.deepEqual(result.base, [10, 20, 30, 40, 50, 60, 70, 80, 90]);

  sandbox.__duplicateDoc = {
    buffers: [{ byteLength: 9 }, { byteLength: 2 }, { byteLength: 6 }],
    bufferViews: [
      { buffer: 0, byteLength: 9 },
      { buffer: 1, byteLength: 2 },
      { buffer: 2, byteLength: 6 },
    ],
    accessors: [{
      bufferView: 0, componentType: 5121, count: 3, type: "VEC3",
      sparse: {
        count: 2,
        indices: { bufferView: 1, componentType: 5121 },
        values: { bufferView: 2 },
      },
    }],
  };
  sandbox.__duplicateBuffers = [base, new Uint8Array([1, 1]).buffer, new Uint8Array(6).buffer];
  assert.throws(
    () => call(context, "gltfReadAccessor(__duplicateDoc, 0, __duplicateBuffers)"),
    /strictly increasing/,
  );
});

test("embedded bufferView images resolve the referenced buffer in a multi-buffer source", () => {
  const { context, sandbox } = createLoaderContext();
  const payload = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const imageBytes = new Uint8Array(3 + payload.length + 2);
  imageBytes.fill(0xee, 0, 3);
  imageBytes.set(payload, 3);
  imageBytes.fill(0xdd, 3 + payload.length);
  const buffers = [new ArrayBuffer(1), imageBytes.buffer];
  const doc = {
    asset: { version: "2.0" },
    buffers: buffers.map((buffer) => ({ byteLength: buffer.byteLength })),
    bufferViews: [{ buffer: 1, byteOffset: 3, byteLength: payload.length }],
    images: [{ bufferView: 0, mimeType: "image/png" }],
    textures: [{ source: 0 }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
  };
  const blobs: FakeBlob[] = [];
  sandbox.URL.createObjectURL = (blob: FakeBlob) => {
    blobs.push(blob);
    return "blob:multi-image-" + blobs.length;
  };
  sandbox.__imageDoc = doc;
  sandbox.__imageBuffers = buffers;
  const material = plain(call(context,
    "gltfExtractMaterial(__imageDoc, 0, __imageBuffers)"));
  assert.equal(material.texture, "blob:multi-image-1");
  assert.equal(blobs.length, 1);
  assert.equal(blobs[0].type, "image/png");
  assert.deepEqual(Array.from(new Uint8Array(blobs[0].parts[0])), payload);
});

test("single ArrayBuffer accessor callers remain compatible", () => {
  const { context, sandbox } = createLoaderContext();
  const buffer = new Float32Array([4, 5, 6]).buffer;
  sandbox.__singleDoc = {
    asset: { version: "2.0" },
    buffers: [{ byteLength: buffer.byteLength }],
    bufferViews: [{ buffer: 0, byteLength: buffer.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: "VEC3" }],
  };
  sandbox.__singleBuffer = buffer;
  assert.deepEqual(plain(call(context,
    "Array.from(gltfReadAccessor(__singleDoc, 0, __singleBuffer))")), [4, 5, 6]);
});

test("invalid buffer indices and declared ranges raise named glTF errors", () => {
  const { context } = createLoaderContext();
  assert.throws(() => call(context, `gltfReadAccessor({
    buffers: [{ byteLength: 4 }],
    bufferViews: [{ buffer: 9, byteLength: 4 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: "SCALAR" }],
  }, 0, new ArrayBuffer(4))`), /buffer 9/);
  assert.throws(() => call(context, `gltfReadAccessor({
    buffers: [{ byteLength: 4 }],
    bufferViews: [{ buffer: 0, byteLength: 8 }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 1, type: "SCALAR" }],
  }, 0, new ArrayBuffer(8))`), /bufferView 0.*bounds/);
  assert.throws(() => call(context, `gltfReadAccessor({
    buffers: [{ byteLength: 16 }],
    bufferViews: [{ buffer: 0, byteOffset: 4, byteLength: 4 }],
    accessors: [{ bufferView: 0, byteOffset: 0, componentType: 5126, count: 2, type: "SCALAR" }],
  }, 0, new ArrayBuffer(16))`), /accessor 0 exceeds bufferView 0 bounds/);
});

function networkURLAPI() {
  class LoaderURL extends URL {}
  LoaderURL.createObjectURL = () => "blob:network";
  return LoaderURL;
}

function okJSON(value: object) {
  return { ok: true, status: 200, json: async () => value };
}

function okBytes(bytes: ArrayBuffer) {
  return { ok: true, status: 200, arrayBuffer: async () => bytes };
}

function makeTestGLB(json: object, binary: Uint8Array) {
  let jsonBytes = Buffer.from(JSON.stringify(json));
  const jsonPadding = (4 - (jsonBytes.length % 4)) % 4;
  if (jsonPadding) jsonBytes = Buffer.concat([jsonBytes, Buffer.alloc(jsonPadding, 0x20)]);
  const binaryPadding = (4 - (binary.length % 4)) % 4;
  const binaryBytes = binaryPadding ? Buffer.concat([binary, Buffer.alloc(binaryPadding)]) : binary;
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonBytes.length + 8 + binaryBytes.length, 8);
  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonBytes.length, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4);
  const binaryHeader = Buffer.alloc(8);
  binaryHeader.writeUInt32LE(binaryBytes.length, 0);
  binaryHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, jsonHeader, jsonBytes, binaryHeader, binaryBytes]);
}

test(".gltf loading fetches mixed data and relative buffer URIs by index", async () => {
  const positionBytes = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
  ]).buffer;
  const indexBytes = new Uint16Array([2, 1, 0]).buffer;
  const dataURI = "data:application/octet-stream;base64," + Buffer.from(positionBytes).toString("base64");
  const modelURL = "/models/multi.gltf";
  const fetched: Array<{ url: string; init: RequestInit }> = [];
  const doc = {
    asset: { version: "2.0" },
    buffers: [
      { uri: dataURI, byteLength: positionBytes.byteLength },
      { uri: "mesh/indices.bin", byteLength: indexBytes.byteLength },
    ],
    bufferViews: [
      { buffer: 0, byteLength: positionBytes.byteLength },
      { buffer: 1, byteLength: indexBytes.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    nodes: [{ mesh: 0 }],
    scenes: [{ nodes: [0] }],
  };
  const { context } = createLoaderContext({
    location: { href: "http://localhost:3000/" },
    urlAPI: networkURLAPI(),
    fetch: async (url, init) => {
      fetched.push({ url, init });
      if (url === modelURL) return okJSON(doc);
      if (url === dataURI) return okBytes(positionBytes);
      if (url === "http://localhost:3000/models/mesh/indices.bin") return okBytes(indexBytes);
      throw new Error("unexpected fetch: " + url);
    },
  });
  const scene = await call(context,
    `sceneLoadGLTFModel(${JSON.stringify(modelURL)})`);
  assert.deepEqual(Array.from(scene.objects[0].vertices.positions), [0, 1, 0, 1, 0, 0, 0, 0, 0]);
  assert.deepEqual(fetched.map((entry) => entry.url), [
    modelURL,
    dataURI,
    "http://localhost:3000/models/mesh/indices.bin",
  ]);
  assert.ok(fetched.every((entry) => entry.init.credentials === "same-origin"));
});

test(".gltf buffer fetch failures identify the buffer index and URL", async () => {
  const dataURI = "data:application/octet-stream;base64,AAAA";
  const doc = {
    asset: { version: "2.0" },
    buffers: [
      { uri: dataURI, byteLength: 3 },
      { uri: "missing.bin", byteLength: 4 },
    ],
    scenes: [{ nodes: [] }],
    scene: 0,
    nodes: [],
  };
  const { context } = createLoaderContext({
    location: { href: "http://localhost:3000/" },
    urlAPI: networkURLAPI(),
    fetch: async (url) => {
      if (url === "/models/failure.gltf") return okJSON(doc);
      if (url === dataURI) return okBytes(new Uint8Array([1, 2, 3]).buffer);
      if (url === "http://localhost:3000/models/missing.bin") {
        return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      throw new Error("unexpected fetch: " + url);
    },
  });
  await assert.rejects(
    call(context, "sceneLoadGLTFModel('/models/failure.gltf')"),
    /Failed to fetch glTF buffer 1: http:\/\/localhost:3000\/models\/missing\.bin \(HTTP 404\)/,
  );
});

test("GLB BIN buffer 0 can share a document with external buffer 1", async () => {
  const positionBytes = Buffer.from(new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
  ]).buffer);
  const indexBytes = Buffer.from(new Uint16Array([2, 1, 0]).buffer);
  const glbBinary = Buffer.concat([positionBytes, Buffer.alloc(1)]);
  const doc = {
    asset: { version: "2.0" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
      { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
    ],
    buffers: [
      // The BIN chunk is padded from 37 declared bytes to 40, exercising the
      // allowed three-byte GLB padding while the accessor reads 36 bytes.
      { byteLength: positionBytes.length + 1 },
      { uri: "indices.bin", byteLength: indexBytes.length },
    ],
    bufferViews: [
      { buffer: 0, byteLength: positionBytes.length },
      { buffer: 1, byteLength: indexBytes.length },
    ],
  };
  const glb = makeTestGLB(doc, glbBinary);
  const shortGlb = makeTestGLB(doc, positionBytes.subarray(0, 32));
  const overpaddedGlb = makeTestGLB(doc, Buffer.concat([positionBytes, Buffer.alloc(8)]));
  const glbArrayBuffer = glb.buffer.slice(glb.byteOffset, glb.byteOffset + glb.byteLength);
  const shortGlbArrayBuffer = shortGlb.buffer.slice(shortGlb.byteOffset, shortGlb.byteOffset + shortGlb.byteLength);
  const overpaddedGlbArrayBuffer = overpaddedGlb.buffer.slice(
    overpaddedGlb.byteOffset, overpaddedGlb.byteOffset + overpaddedGlb.byteLength,
  );
  const paddedIndices = Buffer.concat([indexBytes, Buffer.alloc(3)]);
  const paddedIndicesArrayBuffer = paddedIndices.buffer.slice(
    paddedIndices.byteOffset, paddedIndices.byteOffset + paddedIndices.byteLength,
  );
  const fetched: Array<{ url: string; init: RequestInit }> = [];
  const { context } = createLoaderContext({
    location: { href: "http://localhost:3000/" },
    urlAPI: networkURLAPI(),
    fetch: async (url, init) => {
      fetched.push({ url, init });
      if (url === "/models/mixed.glb") return okBytes(glbArrayBuffer);
      if (url === "/models/short.glb") return okBytes(shortGlbArrayBuffer);
      if (url === "/models/overpadded.glb") return okBytes(overpaddedGlbArrayBuffer);
      if (url === "http://localhost:3000/models/indices.bin") {
        return okBytes(paddedIndicesArrayBuffer);
      }
      throw new Error("unexpected fetch: " + url);
    },
  });
  const scene = await call(context, "sceneLoadGLTFModel('/models/mixed.glb')");
  assert.deepEqual(Array.from(scene.objects[0].vertices.positions), [0, 1, 0, 1, 0, 0, 0, 0, 0]);
  assert.deepEqual(fetched.map((entry) => entry.url), [
    "/models/mixed.glb",
    "http://localhost:3000/models/indices.bin",
  ]);
  assert.ok(fetched.every((entry) => entry.init.credentials === "same-origin"));
  await assert.rejects(
    call(context, "sceneLoadGLTFModel('/models/short.glb')"),
    /glTF buffer 0 is shorter than declared byteLength 37/,
  );
  await assert.rejects(
    call(context, "sceneLoadGLTFModel('/models/overpadded.glb')"),
    /glTF buffer 0 embedded BIN has more than 3 padding bytes/,
  );
});

// --- KHR_materials_* factor mapping ----------------------------------------

test("gltf material without extensions keeps the base PBR mapping", () => {
  const { context } = createLoaderContext();
  const material = extractMaterial(context, {
    pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], roughnessFactor: 0.4, metallicFactor: 0.9 },
  });
  assert.equal(material.kind, "standard");
  assert.equal(material.roughness, 0.4);
  assert.equal(material.metalness, 0.9);
  assert.equal(material.clearcoat, undefined);
  assert.equal(material.sheen, undefined);
  assert.equal(material.unlit, undefined);
});

test("omitted metallicFactor and roughnessFactor default to the spec value of 1.0", () => {
  const { context } = createLoaderContext();
  // pbrMetallicRoughness present but empty: an author who wants the fully
  // rough, fully metallic default look omits both factors. The old fallback
  // of 0.0 silently turned every such asset into plastic (metalness 0).
  const empty = extractMaterial(context, { pbrMetallicRoughness: {} });
  assert.equal(empty.roughness, 1.0);
  assert.equal(empty.metalness, 1.0);

  // No pbrMetallicRoughness block at all takes the same default path.
  const none = extractMaterial(context, {});
  assert.equal(none.roughness, 1.0);
  assert.equal(none.metalness, 1.0);

  // An explicit zero must still be preserved (never re-defaulted).
  const zero = extractMaterial(context, {
    pbrMetallicRoughness: { roughnessFactor: 0, metallicFactor: 0 },
  });
  assert.equal(zero.roughness, 0);
  assert.equal(zero.metalness, 0);
});

test("normalTexture.scale and occlusionTexture.strength default to 1.0 and pass through", () => {
  const { context } = createLoaderContext();
  const defaults = extractMaterial(context, {
    normalTexture: { index: 0 },
    occlusionTexture: { index: 0 },
  });
  assert.equal(defaults.normalScale, 1.0);
  assert.equal(defaults.occlusionStrength, 1.0);

  const authored = extractMaterial(context, {
    normalTexture: { index: 0, scale: 0.5 },
    occlusionTexture: { index: 0, strength: 0.25 },
  });
  assert.equal(authored.normalScale, 0.5);
  assert.equal(authored.occlusionStrength, 0.25);

  // Materials with neither texture still get the neutral default so the
  // renderer never uploads NaN/undefined uniforms.
  const untextured = extractMaterial(context, {});
  assert.equal(untextured.normalScale, 1.0);
  assert.equal(untextured.occlusionStrength, 1.0);
});

test("glTF texture slots carry explicit color roles and transfer functions", () => {
  const { context } = createLoaderContext();
  const material = extractTexturedMaterial(context);

  assert.equal(material.texture, "base.png");
  assert.equal(material.normalMap, "normal.png");
  assert.equal(material.roughnessMap, "metal-rough.png");
  assert.equal(material.metalnessMap, "metal-rough.png");
  assert.equal(material.occlusionMap, "ao.png");
  assert.equal(material.emissiveMap, "emissive.png");

  assert.deepEqual(material.textureDescriptors, {
    baseColor: { uri: "base.png", role: "base-color", colorSpace: "srgb", channels: "rgba", view: "2d", wrapS: 10497, wrapT: 10497 },
    normal: { uri: "normal.png", role: "normal", colorSpace: "linear", channels: "rgb", view: "2d", wrapS: 10497, wrapT: 10497 },
    roughness: { uri: "metal-rough.png", role: "roughness", colorSpace: "linear", channels: "g", view: "2d", wrapS: 10497, wrapT: 10497 },
    metalness: { uri: "metal-rough.png", role: "metalness", colorSpace: "linear", channels: "b", view: "2d", wrapS: 10497, wrapT: 10497 },
    occlusion: { uri: "ao.png", role: "ambient-occlusion", colorSpace: "linear", channels: "r", view: "2d", wrapS: 10497, wrapT: 10497 },
    emissive: { uri: "emissive.png", role: "emissive", colorSpace: "srgb", channels: "rgb", view: "2d", wrapS: 10497, wrapT: 10497 },
  });
});

test("KHR_materials_specular textures resolve through the shared descriptor path", () => {
  const { context } = createLoaderContext();
  const material = extractSpecularTexturedMaterial(context, "spec.png");

  // Factors survive beside the textures.
  assert.equal(material.specularIntensity, 0.5);
  assert.deepEqual(material.specularColor, [1, 1, 1]);
  assert.equal(material.roughness, 0.4);

  // Intensity is the linear alpha mask; the colour is the sRGB F0 tint.
  assert.deepEqual(material.textureDescriptors.specularIntensity, {
    uri: "spec.png", role: "specular-intensity", colorSpace: "linear", channels: "a", view: "2d", wrapS: 10497, wrapT: 10497,
  });
  assert.deepEqual(material.textureDescriptors.specularColor, {
    uri: "spec.png", role: "specular-color", colorSpace: "srgb", channels: "rgb", view: "2d", wrapS: 10497, wrapT: 10497,
  });

  // The SAME source URI must produce two distinct roles, never a merged slot.
  assert.notEqual(
    material.textureDescriptors.specularIntensity.role,
    material.textureDescriptors.specularColor.role,
  );
  assert.equal(material.textureDescriptors.specularIntensity.uri, material.textureDescriptors.specularColor.uri);

  // Standard slots stay untouched by the specular additions.
  assert.equal("baseColor" in material.textureDescriptors, false);
});

test("KHR_materials_specular resolves data URI strings", () => {
  const { context } = createLoaderContext();
  const material = extractSpecularTexturedMaterial(context, "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(material.textureDescriptors.specularIntensity.uri, "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(material.textureDescriptors.specularColor.uri, "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(material.textureDescriptors.specularIntensity.role, "specular-intensity");
  assert.equal(material.textureDescriptors.specularColor.role, "specular-color");
});

test("KHR_materials_specular resolves bufferView-embedded images from one ArrayBuffer", () => {
  const { context, sandbox } = createLoaderContext();

  // Sentinel bytes surround the payload; the bufferView starts at a nonzero
  // offset so the extracted bytes must be an exact slice, not the whole
  // buffer. No image decoder runs here: this is URI-resolution coverage.
  const payload = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const bytes = new Uint8Array(7 + payload.length + 5);
  bytes.fill(0xee, 0, 7);
  bytes.set(payload, 7);
  bytes.fill(0xdd, 7 + payload.length);
  const buffer = bytes.buffer;

  const doc = materialDoc({
    extensions: {
      KHR_materials_specular: {
        specularFactor: 0.5,
        specularTexture: { index: 0 },
        specularColorTexture: { index: 1 },
      },
    },
  });
  doc.buffers = [{ byteLength: buffer.byteLength }];
  doc.bufferViews = [{ buffer: 0, byteOffset: 7, byteLength: payload.length }];
  doc.images = [
    { bufferView: 0, mimeType: "image/png" },
    { bufferView: 0, mimeType: "image/png" },
  ];
  doc.textures = [{ source: 0 }, { source: 1 }];

  // A Node-local variable is invisible inside vm.runInContext: bind the real
  // ArrayBuffer into the sandbox explicitly before the call.
  sandbox.__embeddedSpecBuffer = buffer;

  // Observe the Blob objects handed to URL.createObjectURL; never treat the
  // stub's return value alone as the assertion.
  const blobs: FakeBlob[] = [];
  sandbox.URL.createObjectURL = (blob: FakeBlob) => {
    blobs.push(blob);
    return "blob:fake-" + blobs.length;
  };

  const material = plain(call(context,
    `gltfExtractMaterial(${JSON.stringify(doc)}, 0, __embeddedSpecBuffer)`));

  // Both slots resolve to their own blob URL with distinct roles over the
  // same embedded bytes.
  assert.equal(material.textureDescriptors.specularIntensity.uri, "blob:fake-1");
  assert.equal(material.textureDescriptors.specularColor.uri, "blob:fake-2");
  assert.equal(material.textureDescriptors.specularIntensity.role, "specular-intensity");
  assert.equal(material.textureDescriptors.specularColor.role, "specular-color");
  assert.equal(material.textureDescriptors.specularIntensity.colorSpace, "linear");
  assert.equal(material.textureDescriptors.specularColor.colorSpace, "srgb");
  assert.equal(material.textureDescriptors.specularIntensity.channels, "a");
  assert.equal(material.textureDescriptors.specularColor.channels, "rgb");
  assert.equal(material.specularIntensity, 0.5);

  // Each captured Blob carries the expected MIME type and exactly the sliced
  // payload bytes, excluding the surrounding sentinels.
  assert.equal(blobs.length, 2);
  for (const blob of blobs) {
    assert.equal(blob.type, "image/png");
    assert.equal(blob.parts.length, 1);
    assert.deepEqual(Array.from(new Uint8Array(blob.parts[0])), payload);
  }
});

test("KHR_materials_specular keeps texture slots absent when references do not resolve", () => {
  const { context } = createLoaderContext();

  // No extension at all: neither slot nor factor field appears.
  const bare = extractMaterial(context, { pbrMetallicRoughness: {} });
  assert.equal(bare.textureDescriptors, undefined);
  assert.equal("specularIntensity" in bare, false);

  // Extension present but without texture references: factors only.
  const factorsOnly = extractMaterial(context, {
    extensions: { KHR_materials_specular: { specularFactor: 0.25 } },
  });
  assert.equal(factorsOnly.specularIntensity, 0.25);
  assert.equal(factorsOnly.textureDescriptors, undefined);

  // Out-of-range texture indices resolve to nothing and leave no slot.
  const badIndex = extractMaterial(context, {
    extensions: {
      KHR_materials_specular: {
        specularTexture: { index: 9 },
        specularColorTexture: { index: 9 },
      },
    },
  });
  assert.equal(badIndex.textureDescriptors, undefined);

  // One broken reference must not suppress the other, resolvable slot.
  const doc = {
    asset: { version: "2.0" },
    images: [{ uri: "spec-color.png" }],
    textures: [{ source: 0 }],
    materials: [{
      extensions: {
        KHR_materials_specular: {
          specularTexture: { index: 5 },
          specularColorTexture: { index: 0 },
        },
      },
    }],
  };
  const partial = plain(call(context, `gltfExtractMaterial(${JSON.stringify(doc)}, 0, null)`));
  assert.equal("specularIntensity" in partial.textureDescriptors, false);
  assert.equal(partial.textureDescriptors.specularColor.uri, "spec-color.png");
  assert.equal(partial.textureDescriptors.specularColor.role, "specular-color");
});

test("KHR_materials_clearcoat maps clearcoatFactor onto clearcoat", () => {
  const { context } = createLoaderContext();
  const material = extractMaterial(context, {
    extensions: { KHR_materials_clearcoat: { clearcoatFactor: 0.75, clearcoatRoughnessFactor: 0.2 } },
  });
  assert.equal(material.clearcoat, 0.75);
});

test("KHR_materials_clearcoat clamps an out-of-range factor to 0..1", () => {
  const { context } = createLoaderContext();
  assert.equal(extractMaterial(context, {
    extensions: { KHR_materials_clearcoat: { clearcoatFactor: 4 } },
  }).clearcoat, 1);
  assert.equal(extractMaterial(context, {
    extensions: { KHR_materials_clearcoat: { clearcoatFactor: -2 } },
  }).clearcoat, 0);
});

test("KHR_materials_sheen collapses sheenColorFactor to its peak", () => {
  const { context } = createLoaderContext();
  const material = extractMaterial(context, {
    extensions: { KHR_materials_sheen: { sheenColorFactor: [0.2, 0.6, 0.3], sheenRoughnessFactor: 0.5 } },
  });
  assert.equal(material.sheen, 0.6);
});

test("KHR_materials_transmission and KHR_materials_iridescence map straight through", () => {
  const { context } = createLoaderContext();
  const material = extractMaterial(context, {
    extensions: {
      KHR_materials_transmission: { transmissionFactor: 0.9 },
      KHR_materials_iridescence: { iridescenceFactor: 0.35 },
    },
  });
  assert.equal(material.transmission, 0.9);
  assert.equal(material.iridescence, 0.35);
});

test("KHR_materials_anisotropy projects rotation onto the signed tangent axis", () => {
  const { context } = createLoaderContext();
  // Rotation 0 points along the tangent, so the signed value stays positive.
  const tangent = extractMaterial(context, {
    extensions: { KHR_materials_anisotropy: { anisotropyStrength: 0.8, anisotropyRotation: 0 } },
  });
  assert.equal(tangent.anisotropy, 0.8);

  // Rotation pi/2 points along the bitangent, so the sign flips.
  const bitangent = extractMaterial(context, {
    extensions: { KHR_materials_anisotropy: { anisotropyStrength: 0.8, anisotropyRotation: Math.PI / 2 } },
  });
  assert.ok(Math.abs(bitangent.anisotropy + 0.8) < 1e-12, `expected -0.8, got ${bitangent.anisotropy}`);

  // Rotation pi/4 sits between both axes, so the projection reaches zero.
  const between = extractMaterial(context, {
    extensions: { KHR_materials_anisotropy: { anisotropyStrength: 0.8, anisotropyRotation: Math.PI / 4 } },
  });
  assert.ok(Math.abs(between.anisotropy) < 1e-12, `expected 0, got ${between.anisotropy}`);
});

test("emissiveFactor maps to a colour, not a scalar dropped onto emissive", () => {
  const { context } = createLoaderContext();
  // A red-only emissive on a material with no base colour texture must
  // glow red, not the grey placeholder colour: emissiveColor carries the
  // full triple, and emissive stays a pure strength multiplier (1 with no
  // KHR_materials_emissive_strength extension).
  const base = extractMaterial(context, { emissiveFactor: [0.5, 0.25, 0] });
  assert.deepEqual(base.emissiveColor, [0.5, 0.25, 0]);
  assert.equal(base.emissive, 1);

  // A material with no emissiveFactor at all still gets an explicit black
  // triple (not undefined), so the renderer can tell "authored, zero" from
  // "never set" without a truthiness check on a maybe-undefined field.
  const none = extractMaterial(context, {});
  assert.deepEqual(none.emissiveColor, [0, 0, 0]);
  assert.equal(none.emissive, 1);
});

test("KHR_materials_emissive_strength sets the strength multiplier directly", () => {
  const { context } = createLoaderContext();
  // The strength extension no longer folds through max(emissiveFactor); it
  // is carried as its own multiplier the shader applies to emissiveColor.
  const boosted = extractMaterial(context, {
    emissiveFactor: [0.5, 0.25, 0],
    extensions: { KHR_materials_emissive_strength: { emissiveStrength: 6 } },
  });
  assert.deepEqual(boosted.emissiveColor, [0.5, 0.25, 0]);
  assert.equal(boosted.emissive, 6);
});

test("emissiveFactor clamps malformed or out-of-range components independently", () => {
  const { context } = createLoaderContext();
  // A negative or non-finite component falls back to black in that channel
  // alone; the other two valid channels still come through.
  const clamped = extractMaterial(context, { emissiveFactor: [1.5, -1, "bad"] });
  assert.deepEqual(clamped.emissiveColor, [1, 0, 0]);

  // A malformed (too-short, non-array) factor falls back to black entirely.
  assert.deepEqual(extractMaterial(context, { emissiveFactor: [0.2] }).emissiveColor, [0, 0, 0]);
  assert.deepEqual(extractMaterial(context, { emissiveFactor: "red" }).emissiveColor, [0, 0, 0]);
});

test("KHR_materials_ior records the index of refraction", () => {
  const { context } = createLoaderContext();
  assert.equal(extractMaterial(context, {
    extensions: { KHR_materials_ior: { ior: 1.33 } },
  }).ior, 1.33);
  // The extension defaults to 1.5 when it omits the value.
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_ior: {} } }).ior, 1.5);
});

test("KHR_materials_unlit selects the flat shading path", () => {
  const { context } = createLoaderContext();
  assert.equal(extractMaterial(context, { extensions: { KHR_materials_unlit: {} } }).unlit, true);
});

test("KHR_materials_volume keeps scalar controls alongside specular factors", () => {
  // Volume and specular controls must coexist; omitted attenuation tint is white.
  const { context } = createLoaderContext();
  const material = extractMaterial(context, {
    extensions: {
      KHR_materials_volume: { thicknessFactor: 0.5, attenuationDistance: 2 },
      KHR_materials_specular: { specularFactor: 0.3 },
    },
  });
  assert.equal(material.thickness, 0.5);
  assert.equal(material.attenuationDistance, 2);
  assert.deepEqual(material.attenuationColor, [1, 1, 1]);
  assert.equal(material.specularIntensity, 0.3);
  assert.deepEqual(material.specularColor, [1, 1, 1]);
});

// --- KHR_materials_specular factor contract --------------------------------

// Only the factors map in this slice: the specular texture inputs are a later
// one, so the extension deliberately stays off GLTF_SUPPORTED_EXTENSIONS.
// specularIntensity and specularColor are the existing StandardMaterial
// fields the browser pipeline already renders.
test("KHR_materials_specular omission leaves both factor fields unset", () => {
  const { context } = createLoaderContext();
  const bare = extractMaterial(context, { pbrMetallicRoughness: { roughnessFactor: 0.4 } });
  assert.equal("specularIntensity" in bare, false);
  assert.equal("specularColor" in bare, false);

  // Default materials — missing or out-of-range index — omit them as well.
  const fallback = plain(call(context, `gltfExtractMaterial({ asset: { version: "2.0" } }, 7, null)`));
  assert.equal("specularIntensity" in fallback, false);
  assert.equal("specularColor" in fallback, false);
});

test("KHR_materials_specular defaults the intensity to 1 and the colour to white", () => {
  const { context } = createLoaderContext();

  // An empty extension object takes both spec defaults.
  const empty = extractMaterial(context, { extensions: { KHR_materials_specular: {} } });
  assert.equal(empty.specularIntensity, 1);
  assert.deepEqual(empty.specularColor, [1, 1, 1]);

  // Each factor defaults independently while the other is present.
  const factorOnly = extractMaterial(context, {
    extensions: { KHR_materials_specular: { specularFactor: 0.4 } },
  });
  assert.equal(factorOnly.specularIntensity, 0.4);
  assert.deepEqual(factorOnly.specularColor, [1, 1, 1]);

  const colourOnly = extractMaterial(context, {
    extensions: { KHR_materials_specular: { specularColorFactor: [0.2, 0.4, 0.6] } },
  });
  assert.equal(colourOnly.specularIntensity, 1);
  assert.deepEqual(colourOnly.specularColor, [0.2, 0.4, 0.6]);
});

test("KHR_materials_specular preserves an explicit zero intensity and black colour", () => {
  const { context } = createLoaderContext();
  const matte = extractMaterial(context, {
    extensions: {
      KHR_materials_specular: { specularFactor: 0, specularColorFactor: [0, 0, 0] },
    },
  });
  assert.equal(matte.specularIntensity, 0);
  assert.deepEqual(matte.specularColor, [0, 0, 0]);
});

test("KHR_materials_specular clamps the intensity but never the colour", () => {
  const { context } = createLoaderContext();
  // The intensity saturates over 0..1; an explicit zero survives the clamp.
  assert.equal(extractMaterial(context, {
    extensions: { KHR_materials_specular: { specularFactor: 2 } },
  }).specularIntensity, 1);
  assert.equal(extractMaterial(context, {
    extensions: { KHR_materials_specular: { specularFactor: -0.5 } },
  }).specularIntensity, 0);

  // The colour is linear RGB with no colour-space conversion and no upper
  // clamp: HDR components above 1 pass through untouched.
  const hdr = extractMaterial(context, {
    extensions: { KHR_materials_specular: { specularColorFactor: [0.5, 1, 2.5] } },
  });
  assert.deepEqual(hdr.specularColor, [0.5, 1, 2.5]);
});

test("KHR_materials_specular never coerces malformed factors", () => {
  const { context } = createLoaderContext();
  // Strings, booleans, nulls, objects and arrays must not become numbers.
  for (const bad of ["0.5", true, false, null, { factor: 0.5 }, [0.5]]) {
    const material = extractMaterial(context, {
      extensions: { KHR_materials_specular: { specularFactor: bad } },
    });
    assert.equal(
      material.specularIntensity, 1,
      `specularFactor ${JSON.stringify(bad)} must default to 1, not coerce`,
    );
  }
});

test("KHR_materials_specular rejects malformed colour triples wholesale", () => {
  const { context } = createLoaderContext();
  const badTriples = [
    null,
    "0.5,0.5,0.5",
    { r: 1, g: 1, b: 1 },
    [0.5, 0.5],
    [0.5, 0.5, 0.5, 0.5],
    [0.5, "0.5", 0.5],
    [0.5, true, 0.5],
    [0.5, null, 0.5],
    [0.5, -0.25, 0.5],
  ];
  for (const triple of badTriples) {
    const material = extractMaterial(context, {
      extensions: { KHR_materials_specular: { specularColorFactor: triple } },
    });
    assert.deepEqual(
      material.specularColor, [1, 1, 1],
      `triple ${JSON.stringify(triple)} must default whole to white`,
    );
  }

  // A malformed colour must not disturb a valid intensity beside it.
  const mixed = extractMaterial(context, {
    extensions: {
      KHR_materials_specular: { specularFactor: 0.25, specularColorFactor: [1, 2, 3, 4] },
    },
  });
  assert.equal(mixed.specularIntensity, 0.25);
  assert.deepEqual(mixed.specularColor, [1, 1, 1]);
});

test("KHR_materials_specular treats non-finite inputs as malformed", () => {
  const { context } = createLoaderContext();
  // Infinity and NaN cannot travel through JSON; exercise them in the VM.
  const nonFinite = plain(call(context, `
    gltfExtractMaterial({
      asset: { version: "2.0" },
      materials: [{
        extensions: {
          KHR_materials_specular: {
            specularFactor: Infinity,
            specularColorFactor: [0.25, NaN, 4]
          }
        }
      }]
    }, 0, null)
  `));
  assert.equal(nonFinite.specularIntensity, 1);
  assert.deepEqual(nonFinite.specularColor, [1, 1, 1]);
});

test("KHR_materials_specular colour copies never alias", () => {
  const { context } = createLoaderContext();
  const copies = plain(call(context, `
    var doc = {
      asset: { version: "2.0" },
      materials: [{
        extensions: { KHR_materials_specular: { specularColorFactor: [0.25, 0.5, 0.75] } }
      }]
    };
    var first = gltfExtractMaterial(doc, 0, null);
    var second = gltfExtractMaterial(doc, 0, null);
    var source = doc.materials[0].extensions.KHR_materials_specular.specularColorFactor;
    first.specularColor[0] = 9;
    ({
      second0: second.specularColor[0],
      source0: source[0],
      distinctCopies: first.specularColor !== second.specularColor,
      copyNotView: first.specularColor !== source
    });
  `));
  assert.equal(copies.second0, 0.25, "a second extraction must not see the mutated copy");
  assert.equal(copies.source0, 0.25, "the input document must stay untouched");
  assert.equal(copies.distinctCopies, true);
  assert.equal(copies.copyNotView, true);

  // Even the [1, 1, 1] default must be a fresh array per material.
  const defaults = plain(call(context, `
    var doc = {
      asset: { version: "2.0" },
      materials: [
        { extensions: { KHR_materials_specular: {} } },
        { extensions: { KHR_materials_specular: {} } }
      ]
    };
    var left = gltfExtractMaterial(doc, 0, null);
    var right = gltfExtractMaterial(doc, 1, null);
    left.specularColor[1] = 7;
    ({ right1: right.specularColor[1], distinct: left.specularColor !== right.specularColor });
  `));
  assert.equal(defaults.right1, 1);
  assert.equal(defaults.distinct, true);
});

test("KHR_materials_specular keeps its fields beside a non-default KHR_materials_ior", () => {
  const { context } = createLoaderContext();
  const material = extractMaterial(context, {
    extensions: {
      KHR_materials_ior: { ior: 1.33 },
      KHR_materials_specular: { specularFactor: 0.4, specularColorFactor: [0.8, 0.6, 0.4] },
    },
  });
  assert.equal(material.ior, 1.33);
  assert.equal(material.specularIntensity, 0.4);
  assert.deepEqual(material.specularColor, [0.8, 0.6, 0.4]);
});

test("gltfExtractScene propagates specular factors from a triangle material", () => {
  const { context } = createLoaderContext();
  const result = plain(call(context, `
    // One indexed triangle with a specular material, the same shape as the
    // instancing fixtures.
    var buffer = new ArrayBuffer(4 * 9 + 8);
    var floats = new Float32Array(buffer, 0, 9);
    floats.set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    var u16 = new Uint16Array(buffer, 36, 4);
    u16.set([0, 1, 2, 0]);
    var doc = {
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: "VEC3" },
        { bufferView: 0, byteOffset: 36, componentType: 5123, count: 3, type: "SCALAR" }
      ],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: buffer.byteLength }],
      materials: [{
        extensions: {
          KHR_materials_specular: { specularFactor: 0.25, specularColorFactor: [0.1, 0.2, 0.3] }
        }
      }],
      meshes: [{ name: "tri", primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0, mode: 4 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }]
    };
    var scene = gltfExtractScene(doc, buffer);
    ({
      objects: scene.objects.length,
      materials: scene.materials.length,
      intensity: scene.materials[0] ? scene.materials[0].specularIntensity : null,
      colour: scene.materials[0] ? scene.materials[0].specularColor : null
    });
  `));
  assert.equal(result.objects, 1);
  assert.equal(result.materials, 1);
  assert.equal(result.intensity, 0.25);
  assert.deepEqual(result.colour, [0.1, 0.2, 0.3]);
});

// --- KHR_texture_transform --------------------------------------------------

test("KHR_texture_transform builds the spec matrix and skips identity", () => {
  const { context } = createLoaderContext();
  assert.equal(call(context, `gltfTextureTransformMatrix({ index: 0 })`), null);
  assert.equal(
    call(context, `gltfTextureTransformMatrix({ index: 0, extensions: { KHR_texture_transform: { offset: [0, 0], scale: [1, 1], rotation: 0 } } })`),
    null,
  );
  const scaled = plain(call(
    context,
    `gltfTextureTransformMatrix({ index: 0, extensions: { KHR_texture_transform: { offset: [0.25, 0.5], scale: [2, 3] } } })`,
  ));
  assert.deepEqual(scaled, { m00: 2, m01: 0, m02: 0.25, m10: 0, m11: 3, m12: 0.5 });
});

test("KHR_texture_transform bakes offset and scale into the UV buffer", () => {
  const { context } = createLoaderContext();
  const result = plain(call(context, `
    var uvs = new Float32Array([0, 0, 1, 0, 0, 1]);
    var matrix = gltfTextureTransformMatrix({ extensions: { KHR_texture_transform: { offset: [0.1, 0.2], scale: [2, 4] } } });
    Array.from(gltfApplyTextureTransform(uvs, matrix));
  `));
  // u' = 2u + 0.1 and v' = 4v + 0.2.
  assert.equal(result.length, 6);
  assert.ok(Math.abs(result[0] - 0.1) < 1e-6);
  assert.ok(Math.abs(result[1] - 0.2) < 1e-6);
  assert.ok(Math.abs(result[2] - 2.1) < 1e-6);
  assert.ok(Math.abs(result[3] - 0.2) < 1e-6);
  assert.ok(Math.abs(result[4] - 0.1) < 1e-6);
  assert.ok(Math.abs(result[5] - 4.2) < 1e-6);
});

test("KHR_texture_transform rotation rotates UVs about the origin", () => {
  const { context } = createLoaderContext();
  const result = plain(call(context, `
    var uvs = new Float32Array([1, 0]);
    var matrix = gltfTextureTransformMatrix({ extensions: { KHR_texture_transform: { rotation: Math.PI / 2 } } });
    Array.from(gltfApplyTextureTransform(uvs, matrix));
  `));
  // A quarter turn maps (1, 0) to (0, -1) under the spec matrix.
  assert.ok(Math.abs(result[0]) < 1e-6, `u = ${result[0]}`);
  assert.ok(Math.abs(result[1] + 1) < 1e-6, `v = ${result[1]}`);
});

test("KHR_texture_transform on the base colour texture reaches the material", () => {
  const { context } = createLoaderContext();
  const material = extractMaterial(context, {
    pbrMetallicRoughness: {
      baseColorTexture: { index: 0, extensions: { KHR_texture_transform: { scale: [2, 2] } } },
    },
  });
  assert.deepEqual(material.uvTransform, { m00: 2, m01: 0, m02: 0, m10: 0, m11: 2, m12: 0 });
});

test("a scale on the normal texture alone becomes normalUVScale (a tiling detail map)", () => {
  const { context } = createLoaderContext();
  const detail = extractMaterial(context, {
    pbrMetallicRoughness: { baseColorTexture: { index: 0 } },
    normalTexture: { index: 1, extensions: { KHR_texture_transform: { scale: [60, 45] } } },
  });
  assert.deepEqual(Array.from(detail.normalUVScale), [60, 45]);
  assert.equal(detail.uvTransform, undefined, "base colour UVs stay untransformed");
  const shared = extractMaterial(context, {
    pbrMetallicRoughness: { baseColorTexture: { index: 0, extensions: { KHR_texture_transform: { scale: [2, 2] } } } },
    normalTexture: { index: 1, extensions: { KHR_texture_transform: { scale: [2, 2] } } },
  });
  assert.equal(shared.normalUVScale, undefined, "a transform shared with base colour is baked once, not applied twice");
});

test("KHR_texture_transform never writes into the shared GLB buffer", () => {
  // A tightly packed accessor hands back a Float32Array view over the binary
  // chunk. Baking the transform must copy first, or a second primitive that
  // reads the same accessor would see transformed UVs.
  const { context } = createLoaderContext();
  const result = plain(call(context, `
    // 3 positions (9 floats) then 3 UVs (6 floats), tightly packed.
    var buffer = new ArrayBuffer(4 * 15);
    var floats = new Float32Array(buffer);
    floats.set([0, 0, 0, 1, 0, 0, 0, 1, 0], 0);
    floats.set([0, 0, 1, 0, 0, 1], 9);
    var doc = {
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: "VEC3" },
        { bufferView: 1, byteOffset: 0, componentType: 5126, count: 3, type: "VEC2" }
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: 24 }
      ]
    };
    var primitive = { attributes: { POSITION: 0, TEXCOORD_0: 1 } };
    var matrix = gltfTextureTransformMatrix({ extensions: { KHR_texture_transform: { scale: [3, 3] } } });
    var first = gltfExtractMeshPrimitive(doc, primitive, buffer, matrix);
    var second = gltfExtractMeshPrimitive(doc, primitive, buffer, matrix);
    ({ first: Array.from(first.uvs), second: Array.from(second.uvs), source: Array.from(floats.subarray(9, 15)) });
  `));
  // Both reads see the same transformed UVs, and the source buffer is untouched.
  assert.deepEqual(result.first, [0, 0, 3, 0, 0, 3]);
  assert.deepEqual(result.second, [0, 0, 3, 0, 0, 3]);
  assert.deepEqual(result.source, [0, 0, 1, 0, 0, 1]);
});

// --- Compression extensions -------------------------------------------------

test("EXT_meshopt_compression names the extension when its decoder is not loaded", () => {
  const { context } = createLoaderContext();
  assert.throws(
    () => call(context, `gltfDecodeMeshoptBufferView({ buffers: [{ byteLength: 16 }] }, new ArrayBuffer(16), { extensions: { EXT_meshopt_compression: { buffer: 0, byteOffset: 0, byteLength: 16, count: 1, byteStride: 16, mode: "ATTRIBUTES" } } }, 0, "test")`),
    /EXT_meshopt_compression/,
  );
  // A plain bufferView is not decoded.
  assert.equal(call(context, `gltfDecodeMeshoptBufferView({}, null, { buffer: 0, byteOffset: 0, byteLength: 16 }, 0, "test")`), null);
});

test("KHR_draco_mesh_compression raises a named error", () => {
  const { context } = createLoaderContext();
  assert.throws(
    () => call(context, `gltfRejectCompressedPrimitive({ attributes: {}, extensions: { KHR_draco_mesh_compression: { bufferView: 0 } } })`),
    /KHR_draco_mesh_compression/,
  );
});

test("KHR_texture_basisu degrades to no texture and warns", () => {
  const { context, warnings } = createLoaderContext();
  const url = call(context, `
    gltfResolveTexture(
      { textures: [{ extensions: { KHR_texture_basisu: { source: 0 } } }], images: [{ uri: "wood.ktx2" }] },
      { index: 0 },
      null
    );
  `);
  assert.equal(url, "");
  assert.ok(
    warnings.some((line) => line.includes("KHR_texture_basisu")),
    `expected a basisu warning, got ${JSON.stringify(warnings)}`,
  );
});

test("extensionsRequired names every extension the loader lacks, by index", () => {
  // EXT_mesh_gpu_instancing moved off this list once the loader learned to read
  // it. KHR_materials_variants stays: the loader still ignores it.
  const { context } = createLoaderContext();
  assert.throws(
    () => call(context, `
      gltfCheckExtensions({
        extensionsRequired: ["KHR_materials_clearcoat", "KHR_materials_variants", "KHR_xmp_json_ld"]
      });
    `),
    (err: Error) =>
      err.message.includes('extensionsRequired[1] "KHR_materials_variants"') &&
      err.message.includes('extensionsRequired[2] "KHR_xmp_json_ld"') &&
      !err.message.includes("KHR_materials_clearcoat"),
  );
});

test("a document with no required extensions warns about nothing", () => {
  const { context, warnings } = createLoaderContext();
  call(context, `gltfCheckExtensions({ asset: { version: "2.0" } })`);
  assert.deepEqual(warnings, []);
});

// --- Animation channel widths ----------------------------------------------

test("gltfExtractAnimations records the true component count per channel", () => {
  const { context } = createLoaderContext();
  // Two keyframes. Translation carries 3 values each, rotation 4, and a morph
  // weights channel carries 5 (one per morph target).
  const animations = plain(call(context, `
    var buffer = new ArrayBuffer(4 * (2 + 6 + 8 + 10));
    var floats = new Float32Array(buffer);
    floats[0] = 0; floats[1] = 1;
    var doc = {
      accessors: [
        { bufferView: 0, componentType: 5126, count: 2, type: "SCALAR", byteOffset: 0 },
        { bufferView: 0, componentType: 5126, count: 2, type: "VEC3", byteOffset: 8 },
        { bufferView: 0, componentType: 5126, count: 2, type: "VEC4", byteOffset: 32 },
        { bufferView: 0, componentType: 5126, count: 10, type: "SCALAR", byteOffset: 64 }
      ],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: buffer.byteLength }],
      animations: [{
        name: "wave",
        samplers: [
          { input: 0, output: 1, interpolation: "LINEAR" },
          { input: 0, output: 2, interpolation: "LINEAR" },
          { input: 0, output: 3, interpolation: "LINEAR" }
        ],
        channels: [
          { sampler: 0, target: { node: 1, path: "translation" } },
          { sampler: 1, target: { node: 1, path: "rotation" } },
          { sampler: 2, target: { node: 2, path: "weights" } }
        ]
      }]
    };
    gltfExtractAnimations(doc, buffer).map(function(clip) {
      return { name: clip.name, widths: clip.channels.map(function(ch) { return ch.componentCount; }) };
    });
  `));
  assert.deepEqual(animations, [{ name: "wave", widths: [3, 4, 5] }]);
});

test('CUBICSPLINE weights channel yields componentCount 5, not 15', () => {
  const { context } = createLoaderContext();
  context.gltfReadAccessor = (gltfDocument: object, accessorIndex: number, binaryBuffer: ArrayBuffer) => accessorIndex === 0 ? new Float32Array([0, 1]) : new Float32Array(30);
  const [anim] = call(context, `gltfExtractAnimations(${JSON.stringify({ animations: [{ samplers: [{ input: 0, output: 1, interpolation: 'CUBICSPLINE' }], channels: [{ sampler: 0, target: { node: 2, path: 'weights' } }] }] })})`);
  assert.equal(anim.channels[0].componentCount, 5);
});

// --- KHR_mesh_quantization --------------------------------------------------

// quantizedDoc builds a two-triangle quad whose positions are UNSIGNED_SHORT
// lattice coordinates, normals are normalized BYTE and UVs are normalized
// UNSIGNED_SHORT. A wrapper node carries the dequantization, which is exactly
// the layout the asset pipeline writes.
//
// The quad spans x and z from 0 to 2 in world units, so the lattice step is
// 2 / 65535 and the node scale is that step.
function quantizedDocSource() {
  return `
    var step = 2 / 65535;
    // Layout: 4 positions (VEC3 u16) at 0, 4 normals (VEC3 i8) at 24,
    // 4 UVs (VEC2 u16) at 36, 6 indices (u16) at 52.
    var buffer = new ArrayBuffer(64);
    var u16 = new Uint16Array(buffer);
    var i8 = new Int8Array(buffer);
    // Corner lattice coordinates for (0,0), (0,2), (2,0), (2,2) in x and z.
    u16.set([0, 0, 0,  0, 0, 65535,  65535, 0, 0,  65535, 0, 65535], 0);
    // Normals pointing straight up, stored as normalized bytes.
    for (var v = 0; v < 4; v++) {
      i8[24 + v * 3] = 0;
      i8[24 + v * 3 + 1] = 127;
      i8[24 + v * 3 + 2] = 0;
    }
    u16.set([0, 0,  0, 65535,  65535, 0,  65535, 65535], 18);
    u16.set([0, 1, 2, 2, 1, 3], 26);
    var doc = {
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5123, count: 4, type: "VEC3",
          min: [0, 0, 0], max: [65535, 0, 65535] },
        { bufferView: 0, byteOffset: 24, componentType: 5120, normalized: true, count: 4, type: "VEC3" },
        { bufferView: 0, byteOffset: 36, componentType: 5123, normalized: true, count: 4, type: "VEC2" },
        { bufferView: 0, byteOffset: 52, componentType: 5123, count: 6, type: "SCALAR" }
      ],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 64 }],
      meshes: [{ name: "quad", primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, mode: 4
      }] }],
      nodes: [
        { name: "holder", children: [1] },
        { name: "gosx-dequantize", mesh: 0, translation: [0, 0, 0], scale: [step, step, step] }
      ],
      scenes: [{ nodes: [0] }],
      extensionsUsed: ["KHR_mesh_quantization"]
    };
  `;
}

test("KHR_mesh_quantization decodes positions through the node scale", () => {
  const { context, warnings } = createLoaderContext();
  const result = plain(call(context, quantizedDocSource() + `
    var scene = gltfExtractScene(doc, buffer);
    var object = scene.objects[0];
    ({
      count: object.vertices.count,
      indices: Array.from(object.vertices.indices || []),
      positions: Array.from(object.vertices.positions),
      normals: Array.from(object.vertices.normals),
      uvs: Array.from(object.vertices.uvs),
      objects: scene.objects.length
    });
  `));

  assert.equal(result.objects, 1);
  assert.equal(result.count, 4);
  assert.equal(result.indices.length, 6);
  // The quad corners must land on the world coordinates the lattice stands for.
  const wanted = [
    [0, 0, 0], [0, 0, 2], [2, 0, 0],
    [2, 0, 0], [0, 0, 2], [2, 0, 2],
  ];
  for (let i = 0; i < wanted.length; i++) {
    const vIdx = result.indices[i];
    for (let axis = 0; axis < 3; axis++) {
      const got = result.positions[vIdx * 3 + axis];
      assert.ok(
        Math.abs(got - wanted[i][axis]) < 1e-4,
        `corner ${i} axis ${axis} decoded ${got}, want ${wanted[i][axis]}`,
      );
    }
  }
  // Normalized BYTE normals must decode to unit length on the y axis.
  for (let i = 0; i < result.count; i++) {
    assert.ok(Math.abs(result.normals[i * 3 + 1] - 1) < 1e-6, "normal y is not one");
    assert.ok(Math.abs(result.normals[i * 3]) < 1e-6, "normal x is not zero");
  }
  // Normalized UNSIGNED_SHORT UVs must decode to the unit square.
  assert.deepEqual(result.uvs.slice(0, 4), [0, 0, 0, 1]);
  assert.deepEqual(warnings, []);
});

test("KHR_mesh_quantization in extensionsRequired raises no warning", () => {
  const { context, warnings } = createLoaderContext();
  call(context, `
    gltfCheckExtensions({
      extensionsRequired: ["KHR_mesh_quantization", "EXT_mesh_gpu_instancing"]
    });
  `);
  assert.deepEqual(warnings, [], "the loader reads both extensions, so it must not warn");
});

test("a normalized integer normal accessor comes back at unit length", () => {
  // A quantized normal decodes short of unit length. The loader must fix the
  // length, because the skinned path keeps the model-space vector.
  const { context } = createLoaderContext();
  const lengths = plain(call(context, `
    var buffer = new ArrayBuffer(16);
    var i8 = new Int8Array(buffer);
    // A diagonal direction. Each component rounds to 73 of 127, which leaves
    // the decoded vector about one percent short.
    i8[0] = 73; i8[1] = 73; i8[2] = 73;
    var doc = {
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5126, count: 1, type: "VEC3" },
        { bufferView: 0, byteOffset: 0, componentType: 5120, normalized: true, count: 1, type: "VEC3" }
      ],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 16 }]
    };
    var raw = gltfReadAccessor(doc, 1, buffer);
    var rawLength = Math.sqrt(raw[0] * raw[0] + raw[1] * raw[1] + raw[2] * raw[2]);
    var fixed = gltfRenormalizeVec3(gltfReadAccessor(doc, 1, buffer));
    var fixedLength = Math.sqrt(fixed[0] * fixed[0] + fixed[1] * fixed[1] + fixed[2] * fixed[2]);
    ({ rawLength: rawLength, fixedLength: fixedLength });
  `));
  assert.ok(Math.abs(lengths.rawLength - 1) > 1e-4, "the fixture must actually be short");
  assert.ok(Math.abs(lengths.fixedLength - 1) < 1e-6, "the loader must restore unit length");
});

// --- EXT_mesh_gpu_instancing -----------------------------------------------

test("EXT_mesh_gpu_instancing batches static rigid instances into an instanced mesh entry", () => {
  const { context } = createLoaderContext();
  const result = plain(call(context, `
    // 3 positions, then 3 instance translations, then 3 indices.
    var buffer = new ArrayBuffer(4 * 18 + 8);
    var floats = new Float32Array(buffer);
    floats.set([0, 0, 0, 1, 0, 0, 0, 1, 0], 0);
    floats.set([0, 0, 0, 10, 0, 0, 0, 0, 10], 9);
    var u16 = new Uint16Array(buffer, 4 * 18, 4);
    u16.set([0, 1, 2, 0]);
    var doc = {
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: "VEC3" },
        { bufferView: 0, byteOffset: 36, componentType: 5126, count: 3, type: "VEC3" },
        { bufferView: 0, byteOffset: 72, componentType: 5123, count: 3, type: "SCALAR" }
      ],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: buffer.byteLength }],
      meshes: [{ name: "tri", primitives: [{ attributes: { POSITION: 0 }, indices: 2, mode: 4 }] }],
      nodes: [{
        mesh: 0,
        extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 1 } } }
      }],
      scenes: [{ nodes: [0] }]
    };
    var scene = gltfExtractScene(doc, buffer);
    var mats = scene.objects[0] && scene.objects[0].instanceMatrices;
    ({
      objects: scene.objects.length,
      instancedCount: (scene.instancedMeshes || []).length,
      instanceCount: scene.objects[0] && scene.objects[0].instanceCount,
      id: scene.objects[0] && scene.objects[0].id,
      wireframe: scene.objects[0] && scene.objects[0].wireframe,
      translations: mats ? [
        [mats[12], mats[13], mats[14]],
        [mats[16 + 12], mats[16 + 13], mats[16 + 14]],
        [mats[32 + 12], mats[32 + 13], mats[32 + 14]]
      ] : []
    });
  `));
  assert.equal(result.objects, 1, "three instance translations batch into one instanced object");
  assert.equal(result.instancedCount, 1);
  assert.equal(result.instanceCount, 3);
  assert.equal(result.wireframe, false, "untextured imported triangles stay solid");
  assert.equal(result.id, "tri-prim-0");
  assert.deepEqual(result.translations, [[0, 0, 0], [10, 0, 0], [0, 0, 10]]);
});

test("a node without EXT_mesh_gpu_instancing keeps its single object id", () => {
  const { context } = createLoaderContext();
  const ids = plain(call(context, `
    var buffer = new ArrayBuffer(4 * 9 + 8);
    var floats = new Float32Array(buffer, 0, 9);
    floats.set([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    var u16 = new Uint16Array(buffer, 36, 4);
    u16.set([0, 1, 2, 0]);
    var doc = {
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: "VEC3" },
        { bufferView: 0, byteOffset: 36, componentType: 5123, count: 3, type: "SCALAR" }
      ],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: buffer.byteLength }],
      meshes: [{ name: "tri", primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }]
    };
    gltfExtractScene(doc, buffer).objects.map(function(o) { return o.id; });
  `));
  assert.deepEqual(ids, ["tri-prim-0"]);
});

test("a zero-initialized accessor over the decoded-byte budget fails before allocating", () => {
  const { context } = createLoaderContext();
  call(context, "GLTF_MAX_DECODED_ACCESSOR_BYTES = 24;");
  const result = plain(call(context, `
    (() => {
      const out = {};
      try {
        gltfReadAccessor({ accessors: [{ componentType: 5126, count: 3, type: "VEC3" }] }, 0, null);
        out.over = "no throw";
      } catch (e) { out.over = String(e && e.message || e); }
      out.within = Array.from(gltfReadAccessor({ accessors: [{ componentType: 5126, count: 2, type: "VEC3" }] }, 0, null));
      return out;
    })()
  `));
  assert.match(result.over, /budget/);
  assert.deepEqual(result.within, [0, 0, 0, 0, 0, 0]);
});

test("indexed POINTS primitives draw only the indexed points, before and after a pose", () => {
  const { context } = createLoaderContext();
  const result = plain(call(context, `
    (() => {
      var buffer = new ArrayBuffer(88);
      var f32 = new Float32Array(buffer);
      f32.set([0,0,0, 1,0,0, 0,1,0], 0);          // A B C positions
      f32.set([1,0,0, 0,1,0, 0,0,1], 9);          // A B C colors
      f32.set([5, 6, 7], 18);                     // A B C sizes
      new Uint16Array(buffer).set([2, 0], 42);    // indices C, A
      var doc = {
        asset: { version: "2.0" },
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{
          mode: 0, indices: 3,
          attributes: { POSITION: 0, COLOR_0: 1, _POINT_SIZE: 2 },
        }] }],
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0,0,0], max: [1,1,0] },
          { bufferView: 1, componentType: 5126, count: 3, type: "VEC3" },
          { bufferView: 2, componentType: 5126, count: 3, type: "SCALAR" },
          { bufferView: 3, componentType: 5123, count: 2, type: "SCALAR" },
        ],
        bufferViews: [
          { buffer: 0, byteOffset: 0, byteLength: 36 },
          { buffer: 0, byteOffset: 36, byteLength: 36 },
          { buffer: 0, byteOffset: 72, byteLength: 12 },
          { buffer: 0, byteOffset: 84, byteLength: 4 },
        ],
        buffers: [{ byteLength: 88 }],
      };
      var result = { objects: [], points: [], materials: [], skins: [], instancedMeshes: [] };
      var identity = new Float32Array(SCENE_IDENTITY_MAT4);
      gltfExtractMeshNode(doc, 0, buffer, identity, result, null, doc.nodes[0], "", 0, null, true);
      var entry = result.points[0];
      var before = {
        count: entry.count,
        positions: Array.from(entry.positions),
        colors: Array.from(entry.colors),
        sizes: Array.from(entry.sizes),
        basePositions: Array.from(entry._nodeAnim.basePositions),
      };
      var live = {
        kind: "points", nodeIndex: 0, instanceMatrix: null,
        nodeMatrix: entry._nodeAnim.nodeMatrix,
        basePositions: entry._nodeAnim.basePositions,
        object: entry, modelBase: {}, modelMatrix: null,
      };
      var moved = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 10,0,0,1]);
      var transforms = new Map();
      transforms.set(0, moved);
      gltfApplyNodeAnimPose([live], transforms);
      return { before: before, afterPositions: Array.from(entry.positions) };
    })()
  `));
  assert.equal(result.before.count, 2);
  assert.deepEqual(result.before.positions, [0, 1, 0, 0, 0, 0], "points are C then A");
  assert.deepEqual(result.before.colors, [0, 0, 1, 1, 1, 0, 0, 1], "colors follow the same order");
  assert.deepEqual(result.before.sizes, [7, 5], "sizes follow the same order");
  assert.deepEqual(result.before.basePositions, [0, 1, 0, 0, 0, 0], "retained animation positions are indexed too");
  assert.deepEqual(result.afterPositions, [10, 1, 0, 10, 0, 0], "the pose moves C then A");
});

test("rigid playback of a mirrored triangle does not flip its corrected winding twice", () => {
  const { context } = createLoaderContext();
  const result = plain(call(context, `
    (() => {
      var buffer = new ArrayBuffer(104);
      var f32 = new Float32Array(buffer);
      f32.set([0,0,0, 1,0,0, 0,1,0], 0);
      f32.set([0,0,1, 0,0,1, 0,0,1], 9);
      f32.set([0,0, 1,0, 0,1], 18);
      new Uint16Array(buffer).set([0, 1, 2], 48);
      var doc = {
        asset: { version: "2.0" },
        scenes: [{ nodes: [0] }],
        nodes: [{ mesh: 0 }],
        meshes: [{ primitives: [{
          mode: 4, indices: 3,
          attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
        }] }],
        accessors: [
          { bufferView: 0, byteOffset: 0, componentType: 5126, count: 3, type: "VEC3", min: [0,0,0], max: [1,1,0] },
          { bufferView: 0, byteOffset: 36, componentType: 5126, count: 3, type: "VEC3" },
          { bufferView: 0, byteOffset: 72, componentType: 5126, count: 3, type: "VEC2" },
          { bufferView: 0, byteOffset: 96, componentType: 5123, count: 3, type: "SCALAR" },
        ],
        bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 102 }],
        buffers: [{ byteLength: 102 }],
      };
      var mirror = new Float32Array([-1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);
      var result = { objects: [], points: [], materials: [], skins: [], instancedMeshes: [] };
      gltfExtractMeshNode(doc, 0, buffer, mirror, result, null, doc.nodes[0], "", 0, null, true);
      var object = result.objects[0];
      var show = function(c) { return Array.from(c || []); };
      var initial = {
        indices: show(object.vertices.indices),
        positions: show(object.vertices.positions),
        uvs: show(object.vertices.uvs),
        baseIndices: show(object._nodeAnim.baseIndices),
      };
      var live = {
        kind: "mesh", meta: object._nodeAnim, nodeIndex: 0, instanceMatrix: null,
        nodeMatrix: object._nodeAnim.nodeMatrix, vertices: object.vertices,
        modelLocalVertices: null, modelMatrix: null,
        lastNodeMatrix: null, lastModelMatrix: null,
      };
      var transforms = new Map();
      transforms.set(0, new Float32Array(mirror));
      gltfApplyNodeAnimPose([live], transforms);
      return {
        initial: initial,
        afterIndices: show(object.vertices.indices),
        afterPositions: show(object.vertices.positions),
        afterUVs: show(object.vertices.uvs),
      };
    })()
  `));
  assert.deepEqual(result.initial.indices, [0, 2, 1], "extraction corrects the winding once");
  assert.deepEqual(result.initial.baseIndices, [0, 1, 2], "playback retains the authored indices");
  assert.deepEqual(result.afterIndices, result.initial.indices, "playback matches the extracted winding");
  assert.deepEqual(result.afterPositions, result.initial.positions);
  assert.deepEqual(result.afterUVs, result.initial.uvs);
});

test("failed extraction revokes embedded-image blob URLs it created, on every attempt", () => {
  const created: string[] = [], revoked: string[] = [];
  let seq = 0;
  const urlAPI = {
    createObjectURL: () => { const u = "blob:img-" + (++seq); created.push(u); return u; },
    revokeObjectURL: (u: string) => revoked.push(u),
  };
  const { context } = createLoaderContext({ urlAPI });
  const docFor = () => JSON.stringify({
    asset: { version: "2.0" },
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{
      mode: 4, material: 0,
      // Metadata passes preflight. The bad index is discovered after
      // resolving the material, exercising cleanup of an actual blob URL.
      attributes: { POSITION: 0 }, indices: 1,
    }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ source: 0 }],
    images: [{ bufferView: 0, mimeType: "image/png" }],
    accessors: [
      { componentType: 5126, type: "VEC3", count: 3 },
      { bufferView: 0, componentType: 5121, type: "SCALAR", count: 3 },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 8 }],
    buffers: [{ byteLength: 8 }],
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = plain(call(context, `
      (() => {
        try {
          gltfExtractScene(${docFor()}, new Uint8Array([0, 1, 3, 0, 0, 0, 0, 0]).buffer);
          return { error: "" };
        } catch (e) { return { error: String(e && e.message || e) }; }
      })()
    `));
    assert.match(result.error, /indices.*index out of range/);
  }
  assert.equal(created.length, 2, "each attempt allocates one image URL");
  assert.deepEqual(revoked, created, "every allocated URL is revoked before the next attempt");
});
