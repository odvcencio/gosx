// glTF morph-target tests — static folding inside primitive extraction.
//
// These tests follow the same pattern as 19-scene-gltf.test.mts: bootstrap
// fragments load into ONE VM context and the tests call the loader functions
// directly. Every fixture is a small JSON glTF whose binary chunk is built
// inside the VM, so typed-array identity matches the loader's realm. No
// network and no GPU involved.
//
// Scope of these tests (static morph-target checkpoint):
//   - primitive.targets POSITION/NORMAL/TANGENT deltas folded into fresh,
//     owned primitive-local streams during gltfExtractMeshPrimitive
//   - index-map application so delta vertex indices[v] feeds corner v
//   - node default weights overriding mesh default weights (resolved before
//     primitive extraction)
//   - additive weighted-delta accumulation across multiple targets
//   - short, long, zero, and non-finite authored weight lists
//   - malformed target accessors and short delta accessors degrade safely
//   - incomplete trailing destination vertices are never folded nor copied
//   - weighted deltas folded BEFORE any node/world transform (Khronos glTF
//     2.0 ordering), proven under a non-uniform node scale where a
//     transform-deltas-separately order produced wrong normals/tangents
//   - morphed position/normal/tangent data with tangent w preserved
//   - UV data untouched by morph handling; inputs never mutated
//   - static morph metadata never leaks onto extracted geometry or objects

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

function readSource(name) {
  return fs.readFileSync(name.startsWith("../") ? path.join(__dirname, name) : path.join(srcDir, name), "utf8");
}

// Match the production TypeScript syntax before evaluating the real loader.
const gltfSource = ts.transpileModule(readSource("../runtime/scene3d/gltf.ts"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function createLoaderContext() {
  const warnings = [];
  const sandbox = {
    console: {
      warn: (...args) => warnings.push(args.join(" ")),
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
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;

  const context = vm.createContext(sandbox);
  vm.runInContext(readSource("11-scene-math.ts"), context, { filename: "11-scene-math.ts" });
  vm.runInContext(gltfSource, context, { filename: "gltf.ts" });
  return { context };
}

// call runs one expression inside the VM and returns a realm-free result.
function call(context, expression) {
  return vm.runInContext(expression, context);
}

// plain deep-copies a value out of the loader's VM realm into ordinary
// host-realm objects so assert.deepEqual compares like with like. Every value
// handed here is JSON-safe by construction: the VM expressions flatten typed
// arrays with Array.from before returning them.
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

// --- Fixture ----------------------------------------------------------------
//
// One triangle, three base vertices, referenced through indices [1, 2, 0] so
// the flat per-corner streams exercise index-map application. Two morph
// targets:
//
//   target 0: POSITION/NORMAL/TANGENT deltas (distinct per vertex)
//   target 1: POSITION/NORMAL deltas only (no tangent channel)
//
// Buffer layout (one bufferView over everything):
//   bytes   0-143  base floats: 3x POSITION, 3x NORMAL, 3x TANGENT(vec4),
//                  3x UV = 9 + 9 + 12 + 6 = 36 floats
//   bytes 144-323  target floats: t0 pos(9) nrm(9) tan(9), t1 pos(9) nrm(9);
//                  morph TANGENT deltas are VEC3 like every other delta
//   bytes 324-329  indices [1, 2, 0] as UINT16

const BASE_POSITIONS = [0, 0, 0, 1, 0, 0, 0, 1, 0];
const BASE_NORMALS = [0, 0, 1, 0, 0, 1, 0, 0, 1];
const BASE_TANGENTS = [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1];
const BASE_UVS = [0, 0, 1, 0, 0, 1];
const TARGET0_POSITIONS = [0.5, 0, 0, 0, 0.5, 0, 0, 0, 0.5];
const TARGET0_NORMALS = [0, 0, 0.25, 0, 0, 0.25, 0, 0, 0.25];
// Three xyz direction deltas per vertex; there is no authored w component.
const TARGET0_TANGENTS = [0, 1, 0, 0, 1, 0, 0, 1, 0];
const TARGET1_POSITIONS = [0, 0.25, 0, 0, 0.25, 0, 0, 0, 0.25];
const TARGET1_NORMALS = [0.5, 0, 0, 0.5, 0, 0, 0.5, 0, 0];

// Float payload in accessor order; offsets below are derived from it.
const FIXTURE_FLOATS = [
  ...BASE_POSITIONS,      // accessor 0 POSITION
  ...BASE_NORMALS,        // accessor 1 NORMAL
  ...BASE_TANGENTS,       // accessor 2 TANGENT
  ...BASE_UVS,            // accessor 3 TEXCOORD_0
  ...TARGET0_POSITIONS,   // accessor 5 (byte 144)
  ...TARGET0_NORMALS,     // accessor 6 (byte 180)
  ...TARGET0_TANGENTS,    // accessor 7 (byte 216, VEC3)
  ...TARGET1_POSITIONS,   // accessor 8 (byte 252)
  ...TARGET1_NORMALS,     // accessor 9 (byte 288)
];

// Indices sit right after the float payload inside the same bufferView.
const INDICES_BYTE_OFFSET = FIXTURE_FLOATS.length * 4;

function vec3(byteOffset) {
  return { bufferView: 0, byteOffset, componentType: 5126, count: 3, type: "VEC3" };
}

function morphDoc(meshWeights, nodeTransforms) {
  var nodes = [
    { mesh: 0 },
    { mesh: 0, weights: meshWeights.node },
  ];
  if (nodeTransforms) {
    for (var i = 0; i < nodeTransforms.length && i < nodes.length; i++) {
      Object.assign(nodes[i], nodeTransforms[i] || {});
    }
  }
  return {
    asset: { version: "2.0" },
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: FIXTURE_FLOATS.length * 4 + 8 }],
    accessors: [
      vec3(0),
      vec3(36),
      { bufferView: 0, byteOffset: 72, componentType: 5126, count: 3, type: "VEC4" },
      { bufferView: 0, byteOffset: 120, componentType: 5126, count: 3, type: "VEC2" },
      { bufferView: 0, byteOffset: INDICES_BYTE_OFFSET, componentType: 5123, count: 3, type: "SCALAR" },
      vec3(144),
      vec3(180),
      { bufferView: 0, byteOffset: 216, componentType: 5126, count: 3, type: "VEC3" },
      vec3(252),
      vec3(288),
    ],
    meshes: [{
      name: "tri",
      weights: meshWeights.mesh,
      primitives: [{
        attributes: { POSITION: 0, NORMAL: 1, TANGENT: 2, TEXCOORD_0: 3 },
        indices: 4,
        mode: 4,
        targets: [
          { POSITION: 5, NORMAL: 6, TANGENT: 7 },
          { POSITION: 8, NORMAL: 9 },
        ],
      }],
    }],
    nodes: nodes,
    scenes: [{ nodes: [0, 1] }],
  };
}

// Builds the binary chunk and document inside the VM and stashes them on the
// sandbox global so several tests can share one extraction.
function loadFixture(context, meshWeights, nodeTransforms) {
  call(context, `
    var floats = ${JSON.stringify(FIXTURE_FLOATS)};
    var indices = [1, 2, 0];
    var buffer = new ArrayBuffer(floats.length * 4 + 8);
    new Float32Array(buffer, 0, floats.length).set(floats);
    new Uint16Array(buffer, floats.length * 4, 3).set(indices);
    var morphDoc = ${JSON.stringify(morphDoc(meshWeights, nodeTransforms))};
    var morphScene = null;
  `);
}

// Extracted flat corners after the [1, 2, 0] index fan-out: corner k carries
// source vertex indices[k].
const FLAT_TARGET0_POSITIONS = [0, 0.5, 0, 0, 0, 0.5, 0.5, 0, 0];

// Expands an indexed stream back into corner order when preserved indices exist,
// so oracle tests check exact per-corner values end to end.
function cornerStream(geom, key, stride) {
  const arr = geom[key];
  if (!arr || !geom.indices) return arr;
  const out = [];
  for (let i = 0; i < geom.indices.length; i++) {
    const v = geom.indices[i];
    for (let k = 0; k < stride; k++) out.push(arr[v * stride + k]);
  }
  return out;
}

// --- primitive-level fold ------------------------------------------------------

test("indexed morph targets fold into owned primitive-local streams through the index map", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: null });
  const result = plain(call(context, `
    var geometry = gltfExtractMeshPrimitive(
      morphDoc, morphDoc.meshes[0].primitives[0], buffer, null, [0.5, 0.25]);
    ({
      count: geometry.indices ? geometry.indices.length : geometry.count,
      indices: geometry.indices ? Array.from(geometry.indices) : null,
      positions: Array.from(geometry.positions),
      normals: Array.from(geometry.normals),
      tangents: Array.from(geometry.tangents),
      uvs: Array.from(geometry.uvs),
      ownedStreams: geometry.positions.buffer !== buffer
        && geometry.normals.buffer !== buffer
        && geometry.tangents.buffer !== buffer,
      noMetadata: !Object.prototype.hasOwnProperty.call(geometry, "morphTargets")
        && !Object.prototype.hasOwnProperty.call(geometry, "morphWeights"),
      sourceUntouched: Array.from(new Float32Array(buffer, 0, floats.length))
        .every(function(v, i) { return v === floats[i]; }),
    });
  `));
  const round6 = (arr) => arr.map((v) => Math.round(v * 1e6) / 1e6);

  assert.equal(result.count, 3);
  assert.deepEqual(result.indices, [1, 2, 0]);
  // Additive bake with mesh defaults [0.5, 0.25]: base corner + 0.5*target0 +
  // 0.25*target1 per expanded corner. Corners descend from indices [1, 2, 0].
  assert.deepEqual(round6(cornerStream(result, "positions", 3)), [
    1, 0.3125, 0,
    0, 1, 0.3125,
    0.25, 0.0625, 0,
  ]);
  // Primitive extraction deliberately exposes additive primitive-local
  // normal sums before later world-transform normalization: raw fold is
  // base + 0.5*target0 + 0.25*target1 = [0.125, 0, 1.125].
  assert.deepEqual(round6(cornerStream(result, "normals", 3)), [
    0.125, 0, 1.125,
    0.125, 0, 1.125,
    0.125, 0, 1.125,
  ]);
  // Tangent xyz shifts by 0.5*(0,1,0); authored w=1 survives untouched.
  assert.deepEqual(round6(cornerStream(result, "tangents", 4)), [
    1, 0.5, 0, 1,
    1, 0.5, 0, 1,
    1, 0.5, 0, 1,
  ]);
  // UV corners are untouched by morph folding and still fan out via indices.
  assert.deepEqual(cornerStream(result, "uvs", 2), [1, 0, 0, 1, 0, 0]);

  // The fold hands back fresh copies, not views over the shared GLB buffer,
  // and reading targets never mutates the binary payload itself.
  assert.equal(result.ownedStreams, true);
  assert.equal(result.noMetadata, true);
  assert.equal(result.sourceUntouched, true);
});

test("unindexed primitives fold owned target copies without an index map", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [1, 0], node: null });
  const result = plain(call(context, `
    var unindexed = Object.assign({}, morphDoc.meshes[0].primitives[0], { indices: undefined });
    var geometry = gltfExtractMeshPrimitive(morphDoc, unindexed, buffer, null, [1, 0]);
    ({
      positions: Array.from(geometry.positions),
      normals: Array.from(geometry.normals),
      owned: geometry.positions.buffer !== buffer,
    });
  `));
  const round6 = (arr) => arr.map((v) => Math.round(v * 1e6) / 1e6);

  // Vertex v pairs directly with target vertex v at weight 1:
  // base + flat target0 = [0.5,0,0], [1,0.5,0], [0,1,0.5].
  assert.deepEqual(round6(result.positions), [
    0.5, 0, 0,
    1, 0.5, 0,
    0, 1, 0.5,
  ]);
  // Base normal (0,0,1) plus target0's (0,0,0.25) per vertex.
  assert.deepEqual(round6(result.normals), [
    0, 0, 1.25,
    0, 0, 1.25,
    0, 0, 1.25,
  ]);
  // Even on the unindexed path the folded stream detaches from the GLB view.
  assert.equal(result.owned, true);
});

// --- node-over-mesh default weights -------------------------------------------

test("node weights override mesh defaults on baked object vertices", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: [1, 0] });
  const result = plain(call(context, `
    var scene = gltfExtractScene(morphDoc, buffer);
    ({
      objectCount: scene.objects.length,
      indices: scene.objects[0].vertices.indices ? Array.from(scene.objects[0].vertices.indices) : null,
      meshDefaultPositions: Array.from(scene.objects[0].vertices.positions),
      nodeOverridePositions: Array.from(scene.objects[1].vertices.positions),
      leakedMetadata: scene.objects.some(function(o) {
        return Object.prototype.hasOwnProperty.call(o.vertices, "morphTargets")
          || Object.prototype.hasOwnProperty.call(o.vertices, "morphWeights");
      }),
    });
  `));
  const round6 = (arr) => arr.map((v) => Math.round(v * 1e6) / 1e6);

  assert.equal(result.objectCount, 2);
  // Both nodes sit under an identity transform here, so baked object-space
  // positions equal primitive-local base + weighted deltas exactly.
  // A plain node keeps the mesh's own default weights [0.5, 0.25].
  assert.deepEqual(round6(cornerStream({ positions: result.meshDefaultPositions, indices: result.indices }, "positions", 3)), [
    1, 0.3125, 0,
    0, 1, 0.3125,
    0.25, 0.0625, 0,
  ]);
  // A node instantiating the mesh overrides them wholesale with [1, 0]
  // (glTF 2.0).
  assert.deepEqual(round6(cornerStream({ positions: result.nodeOverridePositions, indices: result.indices }, "positions", 3)), [
    1, 0.5, 0,
    0, 1, 0.5,
    0.5, 0, 0,
  ]);
  // Static morph metadata is fully consumed during extraction: nothing rides
  // on the extracted objects' vertices.
  assert.equal(result.leakedMetadata, false);

  // Short authored lists leave trailing targets at zero rather than leaking;
  // extra node entries are truncated to the target count.
  const partial = plain((() => {
    const { context: ctx } = createLoaderContext();
    loadFixture(ctx, { mesh: [0.75], node: [0.5, 0.5, 0.125] });
    return JSON.parse(JSON.stringify(call(ctx, `
      var scene = gltfExtractScene(morphDoc, buffer);
      ({
        indices: scene.objects[0].vertices.indices ? Array.from(scene.objects[0].vertices.indices) : null,
        paddedMesh: Array.from(scene.objects[0].vertices.positions),
        truncatedNode: Array.from(scene.objects[1].vertices.positions),
      });
    `)));
  })());
  const t0Flat = FLAT_TARGET0_POSITIONS;
  assert.deepEqual(round6(cornerStream({ positions: partial.paddedMesh, indices: partial.indices }, "positions", 3)), [
    1 + 0.75 * t0Flat[0], 0 + 0.75 * t0Flat[1], 0 + 0.75 * t0Flat[2],
    0 + 0.75 * t0Flat[3], 1 + 0.75 * t0Flat[4], 0 + 0.75 * t0Flat[5],
    0 + 0.75 * t0Flat[6], 0 + 0.75 * t0Flat[7], 0 + 0.75 * t0Flat[8],
  ]);
  // Target 1 flat corner positions: c0=(0,0.25,0), c1=(0,0,0.25), c2=(0,0.25,0).
  assert.deepEqual(round6(cornerStream({ positions: partial.truncatedNode, indices: partial.indices }, "positions", 3)), [
    1 + 0.5 * t0Flat[0] + 0.5 * 0,     0 + 0.5 * t0Flat[1] + 0.5 * 0.25, 0 + 0.5 * t0Flat[2] + 0.5 * 0,
    0 + 0.5 * t0Flat[3] + 0.5 * 0,     1 + 0.5 * t0Flat[4] + 0.5 * 0,    0 + 0.5 * t0Flat[5] + 0.5 * 0.25,
    0 + 0.5 * t0Flat[6] + 0.5 * 0,     0 + 0.5 * t0Flat[7] + 0.5 * 0.25, 0 + 0.5 * t0Flat[8] + 0.5 * 0,
  ]);
});

test("zero and non-finite weights are skipped without touching their channels", () => {
  // Zero-weight target 1 ([1, 0]) applies only target 0 — already exercised by
  // the node-override case above. Here both entries are non-finite: nothing
  // applies, and the pure base surface survives untouched.
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [], node: null });
  const result = plain(call(context, `
    morphDoc.meshes[0].weights = [Infinity, NaN];
    var scene = gltfExtractScene(morphDoc, buffer);
    ({
      indices: scene.objects[0].vertices.indices ? Array.from(scene.objects[0].vertices.indices) : null,
      positions: Array.from(scene.objects[0].vertices.positions),
      normals: Array.from(scene.objects[0].vertices.normals),
      uvs: Array.from(scene.objects[0].vertices.uvs),
    });
  `));
  const round6 = (arr) => arr.map((v) => Math.round(v * 1e6) / 1e6);

  assert.deepEqual(round6(cornerStream(result, "positions", 3)), [
    1, 0, 0,
    0, 1, 0,
    0, 0, 0,
  ]);
  assert.deepEqual(round6(cornerStream(result, "normals", 3)), [
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
  ]);
  // Corner order still descends from indices [1, 2, 0].
  assert.deepEqual(cornerStream(result, "uvs", 2), [1, 0, 0, 1, 0, 0]);
});

test("a finite entry next to a non-finite one applies positionally", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [], node: null });
  const result = plain(call(context, `
    // Target 0 is rejected as non-finite; target 1 applies at weight 1.
    morphDoc.meshes[0].weights = [NaN, 1];
    var scene = gltfExtractScene(morphDoc, buffer);
    ({
      indices: scene.objects[0].vertices.indices ? Array.from(scene.objects[0].vertices.indices) : null,
      positions: Array.from(scene.objects[0].vertices.positions),
    });
  `));
  const round6 = (arr) => arr.map((v) => Math.round(v * 1e6) / 1e6);

  // base + flat target1: c0=(0,0.25,0), c1=(0,0,0.25), c2=(0,0.25,0).
  assert.deepEqual(round6(cornerStream(result, "positions", 3)), [
    1, 0.25, 0,
    0, 1, 0.25,
    0, 0.25, 0,
  ]);
});

// --- full pipeline at extraction level ----------------------------------------

test("default weights fold onto morphed position/normal/tangent data per node", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: [1, 0] });
  // Morph targets and weights are consumed during extraction: the object
  // vertices arrive already baked with multiple targets accumulating
  // additively per node.
  const result = plain(call(context, `
    var scene = gltfExtractScene(morphDoc, buffer);
    function read(vertices) {
      return {
        indices: vertices.indices ? Array.from(vertices.indices) : null,
        positions: Array.from(vertices.positions),
        normals: Array.from(vertices.normals),
        tangents: Array.from(vertices.tangents),
        uvs: Array.from(vertices.uvs),
        leakedMetadata: Object.prototype.hasOwnProperty.call(vertices, "morphTargets")
          || Object.prototype.hasOwnProperty.call(vertices, "morphWeights"),
      };
    }
    ({ meshDefault: read(scene.objects[0].vertices), nodeOverride: read(scene.objects[1].vertices) });
  `));
  const round6 = (arr) => arr.map((v) => Math.round(v * 1e6) / 1e6);

  // Mesh-default weights [0.5, 0.25]: both nodes sit under an identity
  // transform, so object-space data equals the primitive-local bake.
  assert.deepEqual(round6(cornerStream(result.meshDefault, "positions", 3)), [
    1, 0.3125, 0,
    0, 1, 0.3125,
    0.25, 0.0625, 0,
  ]);
  // Baked normals are normalized after folding: raw sum is [0.125, 0, 1.125].
  const nLen = Math.sqrt(0.125 ** 2 + 1.125 ** 2);
  assert.deepEqual(round6(cornerStream(result.meshDefault, "normals", 3)), [
    round6([0.125 / nLen])[0], 0, round6([1.125 / nLen])[0],
    round6([0.125 / nLen])[0], 0, round6([1.125 / nLen])[0],
    round6([0.125 / nLen])[0], 0, round6([1.125 / nLen])[0],
  ]);
  // Tangent xyz follows the linear transform and is then independently
  // Gram-Schmidt orthogonalized against the inverse-transpose normal.
  const normal = [1 / Math.sqrt(82), 0, 9 / Math.sqrt(82)];
  const dot = normal[0];
  const tangent = [1 - normal[0] * dot, 0.5, -normal[2] * dot];
  const tLen = Math.hypot(...tangent);
  assert.deepEqual(round6(cornerStream(result.meshDefault, "tangents", 4)), [
    ...round6(tangent.map((v) => v / tLen)), 1,
    ...round6(tangent.map((v) => v / tLen)), 1,
    ...round6(tangent.map((v) => v / tLen)), 1,
  ]);

  // Node override [1, 0]: only target 0 applies, at full weight.
  assert.deepEqual(round6(cornerStream(result.nodeOverride, "positions", 3)), [
    1, 0.5, 0,
    0, 1, 0.5,
    0.5, 0, 0,
  ]);
  // Raw baked normal [0, 0, 1.25] normalizes back to +Z.
  assert.deepEqual(round6(cornerStream(result.nodeOverride, "normals", 3)), [
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
  ]);
  // Raw baked tangent xyz [1, 1, 0] normalizes; w stays 1.
  assert.deepEqual(round6(cornerStream(result.nodeOverride, "tangents", 4)), [
    round6([Math.SQRT1_2])[0], round6([Math.SQRT1_2])[0], 0, 1,
    round6([Math.SQRT1_2])[0], round6([Math.SQRT1_2])[0], 0, 1,
    round6([Math.SQRT1_2])[0], round6([Math.SQRT1_2])[0], 0, 1,
  ]);

  // Both nodes keep their original UV corners: morph handling never touches
  // texture coordinates.
  const expectedUvs = [1, 0, 0, 1, 0, 0];
  assert.deepEqual(cornerStream(result.meshDefault, "uvs", 2), expectedUvs);
  assert.deepEqual(cornerStream(result.nodeOverride, "uvs", 2), expectedUvs);

  // Index-driven corner order is preserved end to end: the first baked corner
  // descends from source vertex 1, not vertex 0.
  assert.deepEqual(round6(cornerStream(result.meshDefault, "positions", 3).slice(0, 3)), [1, 0.3125, 0]);

  // Static morph metadata is consumed during extraction: nothing rides on
  // either node's vertices.
  assert.equal(result.meshDefault.leakedMetadata, false);
  assert.equal(result.nodeOverride.leakedMetadata, false);
});

// --- pre-transform bake under a non-uniform node scale ------------------------

test("non-uniform node scale transforms primitive-local baked morph data", () => {
  const { context } = createLoaderContext();
  // Scale only the mesh-default node; extraction runs exactly once through
  // gltfExtractScene, so any correct result must come from morphing BEFORE
  // the world transform (Khronos ordering).
  loadFixture(context, { mesh: [0.5, 0.25], node: [1, 0] }, [{ scale: [2, 3, 4] }]);
  const result = plain(call(context, `
    var scene = gltfExtractScene(morphDoc, buffer);
    var vertices = scene.objects[0].vertices;
    ({
      indices: vertices.indices ? Array.from(vertices.indices) : null,
      positions: Array.from(vertices.positions),
      normals: Array.from(vertices.normals),
      tangents: Array.from(vertices.tangents),
      leakedMetadata: Object.prototype.hasOwnProperty.call(vertices, "morphTargets")
        || Object.prototype.hasOwnProperty.call(vertices, "morphWeights"),
    });
  `));
  const round6 = (arr) => arr.map((v) => Math.round(v * 1e6) / 1e6);

  // Primitive-local baked positions (identity case above) scaled by [2,3,4]:
  // [1,0.3125,0] -> [2,0.9375,0]; [0,1,0.3125] -> [0,3,1.25];
  // [0.25,0.0625,0] -> [0.5,0.1875,0]. Morphing happened before scaling.
  assert.deepEqual(round6(cornerStream(result, "positions", 3)), [
    2, 0.9375, 0,
    0, 3, 1.25,
    0.5, 0.1875, 0,
  ]);

  // Normals go through the inverse-transpose of the diagonal scale, i.e.
  // component-wise division, then renormalize: normalize([0.125/2, 0/3,
  // 1.125/4]). Transforming deltas separately would fold [0.125, 0, 1.125]
  // AFTER normalization or skip the inverse-transpose and produce a different
  // direction here.
  const nl = Math.sqrt((0.125 / 2) ** 2 + (1.125 / 4) ** 2);
  assert.deepEqual(round6(cornerStream(result, "normals", 3)), [
    round6([(0.125 / 2) / nl])[0], 0, round6([(1.125 / 4) / nl])[0],
    round6([(0.125 / 2) / nl])[0], 0, round6([(1.125 / 4) / nl])[0],
    round6([(0.125 / 2) / nl])[0], 0, round6([(1.125 / 4) / nl])[0],
  ]);

  // Tangents take the forward linear transform, then Gram-Schmidt against
  // the exact normal. This independent oracle would fail if the old plain
  // mat3-normal path or a missing orthogonalization were restored.
  const n = [2 / Math.sqrt(85), 0, 9 / Math.sqrt(85)];
  const rawT = [2, 1.5, 0];
  const ndot = n[0] * rawT[0];
  const orthoT = [rawT[0] - n[0] * ndot, rawT[1], -n[2] * ndot];
  const orthoLen = Math.hypot(...orthoT);
  const expectedT = round6(orthoT.map((v) => v / orthoLen));
  assert.deepEqual(round6(cornerStream(result, "tangents", 4)), [
    ...expectedT, 1,
    ...expectedT, 1,
    ...expectedT, 1,
  ]);

  // The bake payload was consumed during extraction even under a transform.
  assert.equal(result.leakedMetadata, false);
});

// --- malformed accessors and length bounds ------------------------------------

test("missing and short morph accessors fail preflight at the affected target", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0, 1], node: null }, null);
  for (const id of [99, 10]) {
    assert.throws(() => call(context, `
      morphDoc.accessors[10] = {
        bufferView: 0, byteOffset: 144, componentType: 5126, count: 2, type: "VEC3",
      };
      morphDoc.meshes[0].primitives[0].targets[1].POSITION = ${id};
      gltfExtractScene(morphDoc, buffer);
    `), /meshes\[0\].primitives\[0\].targets\[1\].POSITION/);
  }
});

test("primitive folding remains safe for malformed and short inputs below document preflight", () => {
  // Target 0's channels are malformed (skipped below); target 1 carries the
  // short POSITION accessor that must degrade safely.
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0, 1], node: null });
  const result = plain(call(context, `
    // Target 0 names an accessor that does not exist: its channels are
    // skipped instead of poisoning the streams. Target 1's POSITION points
    // at a deliberately short two-vertex accessor; its NORMAL stays valid.
    morphDoc.meshes[0].primitives[0].targets[0] = { POSITION: 99, NORMAL: 99, TANGENT: 99 };
    morphDoc.accessors.push({
      bufferView: 0, byteOffset: 144, componentType: 5126, count: 2, type: "VEC3",
    });
    morphDoc.meshes[0].primitives[0].targets[1].POSITION = 10;
    var vertices = gltfExtractMeshPrimitive(morphDoc, morphDoc.meshes[0].primitives[0], buffer, null, [0, 1]);
    var positions = Array.from(vertices.positions);
    var normals = Array.from(vertices.normals);
    ({
      indices: vertices.indices ? Array.from(vertices.indices) : null,
      positions: positions,
      allFinite: positions.every(function(v) { return isFinite(v); })
        && normals.every(function(v) { return isFinite(v); }),
    });
  `));
  const round6 = (arr) => arr.map((v) => Math.round(v * 1e6) / 1e6);

  // Accessor 10 holds two vertices over TARGET0_POSITIONS bytes: v0=(0.5,0,0),
  // v1=(0,0.5,0). With indices [1,2,0]: corner 0 reads d=1 (+0,0.5,0),
  // corner 1 reads d=2 which is past the short accessor and is LEFT UNTOUCHED,
  // corner 2 reads d=0 (+0.5,0,0).
  assert.equal(result.allFinite, true);
  assert.deepEqual(round6(cornerStream(result, "positions", 3)), [
    1, 0.5, 0,
    0, 1, 0,
    0.5, 0, 0,
  ]);
});

// --- incomplete destination vertices ------------------------------------------

// dstVertices is floor(values.length / stride), so a trailing base fragment
// narrower than one full three-float vertex is never folded. With zero
// complete vertices the fold cannot write a single corner: no stream copy is
// allocated and the shared GLB view is handed back by identity. With one
// complete vertex plus a one-float fragment, only that vertex folds and the
// fragment float survives into the owned copy.
test("incomplete trailing destination vertices stay untouched and uncopied", () => {
  const { context } = createLoaderContext();
  const result = plain(call(context, `
    var gltf = {
      accessors: [{ bufferView: 0, byteOffset: 0, componentType: 5126, count: 2, type: "VEC3" }],
      bufferViews: [{ byteOffset: 0 }],
    };
    var primitive = { targets: [{ POSITION: 0 }] };
    var deltas = new Float32Array([10, 20, 30, 40, 50, 60]);
    var fragmentOnly = new Float32Array([1, 2]);
    var oneVertexPlusFragment = new Float32Array([1, 2, 3, 4]);
    var fragmentStreams = gltfFoldMorphTargets(
      gltf, primitive, deltas.buffer, null, fragmentOnly, null, null, [1]);
    var foldedStreams = gltfFoldMorphTargets(
      gltf, primitive, deltas.buffer, null, oneVertexPlusFragment, null, null, [1]);
    ({
      fragmentSameObject: fragmentStreams[0] === fragmentOnly,
      fragment: Array.from(fragmentStreams[0]),
      fragmentInputUntouched: Array.from(fragmentOnly),
      foldedSameObject: foldedStreams[0] === oneVertexPlusFragment,
      folded: Array.from(foldedStreams[0]),
      foldedInputUntouched: Array.from(oneVertexPlusFragment),
    });
  `));
  assert.equal(result.fragmentSameObject, true, "no complete destination vertex means no copy");
  assert.deepEqual(result.fragment, [1, 2], "a two-float fragment cannot hold a stride, so nothing folds");
  assert.deepEqual(result.fragmentInputUntouched, [1, 2], "the shared GLB bytes stay untouched");
  assert.equal(result.foldedSameObject, false, "one writable corner detaches the stream from the shared view");
  assert.deepEqual(result.folded, [11, 22, 33, 4], "only the first complete vertex folds; the fragment float survives");
  assert.deepEqual(result.foldedInputUntouched, [1, 2, 3, 4], "the original shared view stays untouched");
});

// --- fallback normals describe the morphed surface ---------------------------
//
// Regression guard: with no authored NORMAL the loader generates flat
// fallback normals, and it used to generate them from the BASE positions
// before gltfFoldMorphTargets ran. A POSITION-only morph target therefore
// deformed the triangle while every corner kept the undeformed face
// normal, and computed tangents inherited that stale basis. The fix
// generates the fallback after the fold, from the final primitive-local
// positions.
//
// The expected normals below are derived independently from the expected
// deformed corners with plain cross-product/normalize math in this test
// realm; the production gltfGenerateFlatNormals helper is never called.

// Loads the shared fixture, then strips the authored NORMAL/TANGENT
// attribute references and keeps POSITION-only targets, so extraction
// must fall back to generated normals.
function loadPositionOnlyMorphFixture(context, weights) {
  loadFixture(context, { mesh: weights, node: null });
  call(context, `
    delete morphDoc.meshes[0].primitives[0].attributes.NORMAL;
    delete morphDoc.meshes[0].primitives[0].attributes.TANGENT;
    morphDoc.meshes[0].primitives[0].targets = [{ POSITION: 5 }, { POSITION: 8 }];
  `);
}

// Independent face normal of the triangle (a, b, c), computed here rather
// than through any production helper.
function faceNormalFromCorners(a, b, c) {
  const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  const n = [
    e1[1] * e2[2] - e1[2] * e2[1],
    e1[2] * e2[0] - e1[0] * e2[2],
    e1[0] * e2[1] - e1[1] * e2[0],
  ];
  const len = Math.sqrt(n[0] * n[0] + n[1] * n[1] + n[2] * n[2]);
  return [n[0] / len, n[1] / len, n[2] / len];
}

const morphRound6 = (arr) => arr.map((v) => Math.round(v * 1e6) / 1e6);
// Face normal of the undeformed fixture triangle.
const UNDEFORMED_NORMAL = [0, 0, 1];

// --- no base NORMAL ignores authored and morph tangents (glTF 2.0) ----------
//
// The spec requires calculated flat normals when NORMAL is absent and says
// authored tangents and morph TANGENT displacement must be ignored. This
// fixture restores TANGENT streams (base VEC4 and morph VEC3 delta) on the
// POSITION-only fixture, pointing at a sentinel direction that cannot
// describe the triangle, and proves extraction computes its tangent basis
// from the deformed geometry instead of forwarding the sentinels.

// Reuses loadPositionOnlyMorphFixture (which strips NORMAL and TANGENT),
// then re-adds deliberately incompatible sentinel TANGENT streams.
function loadNoNormalWithTangentSentinels(context, weights) {
  loadPositionOnlyMorphFixture(context, weights);
  call(context, `
    morphDoc.meshes[0].primitives[0].attributes.TANGENT = 2;
    morphDoc.meshes[0].primitives[0].targets[0].TANGENT = 7;
    // Base VEC4 TANGENT lives at byte 72; morph VEC3 delta at byte 216.
    new Float32Array(buffer, 72, 12).set(
      [0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1]);
    new Float32Array(buffer, 216, 9).set(
      [0, 0, -1, 0, 0, -1, 0, 0, -1]);
  `);
}

test("no authored NORMAL: authored and morph tangents are ignored, basis is computed", () => {
  const cases = [
    { name: "indexed", unindexed: false,
      corners: [[1, 0.5, 0], [0, 1, 0.5], [0.5, 0, 0]] },
    { name: "unindexed", unindexed: true,
      corners: [[0.5, 0, 0], [1, 0.5, 0], [0, 1, 0.5]] },
  ];
  for (const { name, unindexed, corners } of cases) {
    const { context } = createLoaderContext();
    loadNoNormalWithTangentSentinels(context, [1, 0]);
    if (unindexed) {
      call(context, "delete morphDoc.meshes[0].primitives[0].indices;");
    }
    const result = plain(call(context, `
      var geometry = gltfExtractMeshPrimitive(
        morphDoc, morphDoc.meshes[0].primitives[0], buffer, null, [1, 0]);
      ({
        positions: Array.from(geometry.positions),
        normals: Array.from(geometry.normals),
        tangents: Array.from(geometry.tangents),
        sourceTangents: Array.from(new Float32Array(buffer, 72, 12)),
      });
    `));

    const expectedNormal = faceNormalFromCorners(...corners);
    for (let k = 0; k < 3; k++) {
      assert.deepStrictEqual(
        morphRound6(result.positions.slice(k * 3, k * 3 + 3)),
        morphRound6(corners[k]), `${name}: deformed corner`);
      const n = result.normals.slice(k * 3, k * 3 + 3);
      assert.deepStrictEqual(morphRound6(n), morphRound6(expectedNormal),
        `${name}: flat normal from deformed surface`);
      const t = result.tangents.slice(k * 4, k * 4 + 4);
      assert.strictEqual(t[3], 1, `${name}: tangent handedness`);
      const len = Math.hypot(t[0], t[1], t[2]);
      assert.ok(Math.abs(len - 1) < 1e-6, `${name}: tangent is unit`);
      const dot = t[0] * n[0] + t[1] * n[1] + t[2] * n[2];
      assert.ok(Math.abs(dot) < 1e-6, `${name}: tangent orthogonal to normal`);
      // The [0,0,1] sentinel direction must not leak into the output.
      assert.ok(
        Math.abs(t[0]) + Math.abs(t[1]) + Math.abs(t[2] - 1) > 0.5,
        `${name}: sentinel tangent leaked`);
    }
    // The shared GLB buffer's authored TANGENT stream was never rewritten.
    assert.deepStrictEqual(
      morphRound6(result.sourceTangents),
      [0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1, 1],
      `${name}: source tangent stream unchanged`);
  }
});

test("indexed POSITION-only morphs regenerate fallback normals from the deformed surface", () => {
  const { context } = createLoaderContext();
  loadPositionOnlyMorphFixture(context, [1, 0]);
  const result = plain(call(context, `
    var geometry = gltfExtractMeshPrimitive(
      morphDoc, morphDoc.meshes[0].primitives[0], buffer, null, [1, 0]);
    ({
      positions: Array.from(geometry.positions),
      normals: Array.from(geometry.normals),
      noMetadata: !Object.prototype.hasOwnProperty.call(geometry, "morphTargets")
        && !Object.prototype.hasOwnProperty.call(geometry, "morphWeights"),
      sourceUntouched: Array.from(new Float32Array(buffer, 0, floats.length))
        .every(function(v, i) { return v === floats[i]; }),
    });
  `));

  // Weight [1, 0] folds only target 0's POSITION deltas. Base vertices
  // (0,0,0), (1,0,0), (0,1,0) become (0.5,0,0), (1,0.5,0), (0,1,0.5), and
  // the [1, 2, 0] index fan-out orders the corners v1, v2, v0.
  const deformedCorners = [
    [1, 0.5, 0],
    [0, 1, 0.5],
    [0.5, 0, 0],
  ];
  const expectedNormal = faceNormalFromCorners(
    deformedCorners[0], deformedCorners[1], deformedCorners[2]);

  assert.deepEqual(morphRound6(result.positions), morphRound6(deformedCorners.flat()));
  assert.equal(result.noMetadata, true);
  assert.equal(result.sourceUntouched, true);

  // Every corner carries the deformed face normal, which differs from the
  // undeformed (0, 0, 1) the pre-fold fallback used to hand back.
  for (let v = 0; v < 3; v++) {
    const corner = morphRound6(result.normals.slice(v * 3, v * 3 + 3));
    assert.deepEqual(corner, morphRound6(expectedNormal), `corner ${v} matches the deformed face normal`);
    assert.notDeepEqual(corner, UNDEFORMED_NORMAL, `corner ${v} differs from the undeformed normal`);
  }
});

test("unindexed POSITION-only morphs regenerate fallback normals from the deformed surface", () => {
  const { context } = createLoaderContext();
  loadPositionOnlyMorphFixture(context, [1, 0]);
  const result = plain(call(context, `
    var unindexed = Object.assign({}, morphDoc.meshes[0].primitives[0], { indices: undefined });
    var geometry = gltfExtractMeshPrimitive(morphDoc, unindexed, buffer, null, [1, 0]);
    ({
      positions: Array.from(geometry.positions),
      normals: Array.from(geometry.normals),
    });
  `));

  // Vertex v pairs directly with target vertex v: (0,0,0), (1,0,0), (0,1,0)
  // become (0.5,0,0), (1,0.5,0), (0,1,0.5). This is the same deformed
  // triangle as the indexed case up to a cyclic corner shift, so the
  // independent cross product lands on the same face normal.
  const deformedCorners = [
    [0.5, 0, 0],
    [1, 0.5, 0],
    [0, 1, 0.5],
  ];
  const expectedNormal = faceNormalFromCorners(
    deformedCorners[0], deformedCorners[1], deformedCorners[2]);

  assert.deepEqual(morphRound6(result.positions), morphRound6(deformedCorners.flat()));

  for (let v = 0; v < 3; v++) {
    const corner = morphRound6(result.normals.slice(v * 3, v * 3 + 3));
    assert.deepEqual(corner, morphRound6(expectedNormal), `corner ${v} matches the deformed face normal`);
    assert.notDeepEqual(corner, UNDEFORMED_NORMAL, `corner ${v} differs from the undeformed normal`);
  }
});

test("zero-weight POSITION-only morphs keep the base fallback normals and the shared source", () => {
  const { context } = createLoaderContext();
  loadPositionOnlyMorphFixture(context, [0, 0]);
  const result = plain(call(context, `
    var geometry = gltfExtractMeshPrimitive(
      morphDoc, morphDoc.meshes[0].primitives[0], buffer, null, [0, 0]);
    ({
      positions: Array.from(geometry.positions),
      normals: Array.from(geometry.normals),
      ownedStreams: geometry.positions.buffer !== buffer
        && geometry.normals.buffer !== buffer,
      sourceUntouched: Array.from(new Float32Array(buffer, 0, floats.length))
        .every(function(v, i) { return v === floats[i]; }),
    });
  `));

  // No effective fold: the expanded base corners (1,0,0), (0,1,0), (0,0,0)
  // keep the undeformed face normal on every corner, the fallback streams
  // are owned copies, and the shared GLB bytes are never written.
  const baseNormal = faceNormalFromCorners([1, 0, 0], [0, 1, 0], [0, 0, 0]);
  assert.deepEqual(morphRound6(baseNormal), [0, 0, 1]);
  assert.deepEqual(morphRound6(result.positions), [1, 0, 0, 0, 1, 0, 0, 0, 0]);
  assert.deepEqual(morphRound6(result.normals), [0, 0, 1, 0, 0, 1, 0, 0, 1]);
  assert.equal(result.ownedStreams, true);
  assert.equal(result.sourceUntouched, true);
});

test("reflected shear reverses complete triangles and preserves the tangent frame", () => {
  const { context } = createLoaderContext();
  const result = plain(call(context, `(() => {
    const positions = new Float32Array([0,0,0, 0,1,0, -1,0,1]);
    const normals = new Float32Array([1,0,1, 1,0,1, 1,0,1]);
    const tangents = new Float32Array([0,1,0,1, 0,1,0,1, 0,1,0,1]);
    const uvs = new Float32Array([0,0, 1,0, 0,1]);
    // Rows [-2,1,0; 0,3,0; 0,0,1]: non-orthogonal columns and det -6.
    const matrix = new Float64Array([-2,0,0,0, 1,3,0,0, 0,0,1,0, 0,0,0,1]);
    const out = gltfTransformMorphedStreams({positions,normals,tangents,uvs}, matrix);
    return {positions:Array.from(out.positions), normals:Array.from(out.normals), tangents:Array.from(out.tangents), uvs:Array.from(out.uvs)};
  })()`));
  assert.deepEqual(result.positions, [0, 0, 0, 2, 0, 1, 1, 3, 0]);
  assert.deepEqual(result.uvs, [0, 0, 0, 1, 1, 0]);
  const n = [-3 / Math.sqrt(46), 1 / Math.sqrt(46), 6 / Math.sqrt(46)];
  const t = [1 / Math.sqrt(10), 3 / Math.sqrt(10), 0];
  for (let vertex = 0; vertex < 3; vertex++) {
    assert.deepEqual(morphRound6(result.normals.slice(vertex * 3, vertex * 3 + 3)), morphRound6(n));
    assert.deepEqual(morphRound6(result.tangents.slice(vertex * 4, vertex * 4 + 3)), morphRound6(t));
    assert.equal(result.tangents[vertex * 4 + 3], -1);
  }
  const edge1 = result.positions.slice(3, 6);
  const edge2 = result.positions.slice(6, 9);
  const face = [
    edge1[1] * edge2[2] - edge1[2] * edge2[1],
    edge1[2] * edge2[0] - edge1[0] * edge2[2],
    edge1[0] * edge2[1] - edge1[1] * edge2[0],
  ];
  assert.ok(face[0] * n[0] + face[1] * n[1] + face[2] * n[2] > 0, "reflected face stays front-facing");
});

// --- per-model morph weights (Model.MorphWeights) -----------------------------

test("a retained load keeps morph targets and their names for per-model weights", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: null });
  const result = plain(call(context, `
    morphDoc.meshes[0].extras = { targetNames: ["mass", "belly"] };
    var plainScene = gltfExtractScene(morphDoc, buffer);
    var kept = gltfExtractScene(morphDoc, buffer, true);
    var after = gltfExtractScene(morphDoc, buffer);
    ({
      plainMeta: Boolean(plainScene.objects[0]._morphAnim),
      keptNames: kept.objects[0]._morphAnim && kept.objects[0]._morphAnim.targetNames,
      keptDefaults: kept.objects[0]._morphAnim && kept.objects[0]._morphAnim.defaults,
      samePositions: JSON.stringify(Array.from(kept.objects[0].vertices.positions)) === JSON.stringify(Array.from(plainScene.objects[0].vertices.positions)),
      afterMeta: Boolean(after.objects[0]._morphAnim),
    });
  `));
  assert.equal(result.plainMeta, false, "a plain load folds static targets and drops them");
  assert.deepEqual(result.keptNames, ["mass", "belly"]);
  assert.deepEqual(result.keptDefaults, [0.5, 0.25]);
  assert.equal(result.samePositions, true, "the kept copy starts at the authored shape");
  assert.equal(result.afterMeta, false, "the flag does not leak into the next load");
});

test("per-model morph weights fold per instance, by name or index, and only when they change", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: null });
  const result = plain(call(context, `
    morphDoc.meshes[0].extras = { targetNames: ["mass", "belly"] };
    var meta = gltfExtractScene(morphDoc, buffer, true).objects[0]._morphAnim;
    function entry() {
      // As the mount builds it: the extracted, authored fold.
      return { meta: meta, vertices: { positions: gltfFoldAnimatedMorphStreams(meta, meta.defaults).positions }, skinned: true, lastWeights: meta.defaults.slice() };
    }
    function fold(weights) { return Array.from(gltfFoldAnimatedMorphStreams(meta, weights).positions); }
    var a = entry(), b = entry();
    var heavy = { mass: 1 };
    gltfApplyAnimatedMorphPose([a], null, null, heavy);
    gltfApplyAnimatedMorphPose([b], null, null, null);
    var aHeavy = Array.from(a.vertices.positions);
    var bAuthored = Array.from(b.vertices.positions);
    var heavyArray = a.vertices.positions;
    gltfApplyAnimatedMorphPose([a], null, null, heavy);
    var unchanged = a.vertices.positions === heavyArray;
    gltfApplyAnimatedMorphPose([a], null, null, { mass: 0, belly: 0 });
    var slim = Array.from(a.vertices.positions);
    gltfApplyAnimatedMorphPose([a], null, null, { nope: 1, mass: NaN });
    var ignored = Array.from(a.vertices.positions);
    var animated = new Map([[meta.nodeIndex, { weights: [0.75, 0.25] }]]);
    var c = entry();
    gltfApplyAnimatedMorphPose([c], animated, null, heavy);
    var clipWins = Array.from(c.vertices.positions);
    meta.targetNames = null;
    var d = entry();
    gltfApplyAnimatedMorphPose([d], null, null, { "0": 1 });
    var byIndex = Array.from(d.vertices.positions);
    ({ aHeavy, bAuthored, unchanged, slim, ignored, clipWins, byIndex,
       wantHeavy: fold([1, 0.25]), wantSlim: fold([0, 0]), wantAuthored: fold([0.5, 0.25]), wantClip: fold([0.75, 0.25]) });
  `));
  const r6 = (arr) => arr.map((v) => Math.round(v * 1e6) / 1e6);
  assert.deepEqual(r6(result.aHeavy), r6(result.wantHeavy), "mass overrides target 0; belly keeps its authored weight");
  assert.deepEqual(r6(result.bAuthored), r6(result.wantAuthored), "an instance without weights keeps the authored shape");
  assert.equal(result.unchanged, true, "the same weights object does not fold again");
  assert.deepEqual(r6(result.slim), r6(result.wantSlim));
  assert.deepEqual(r6(result.ignored), r6(result.wantAuthored), "unknown names and non-finite values fall back to authored");
  assert.deepEqual(r6(result.clipWins), r6(result.wantClip), "an animated weight wins over the model's own");
  assert.deepEqual(r6(result.byIndex), r6(result.wantHeavy), "without names a whole-number key picks by index");
});

test("a skinned morph snapshot advances its revision only when a fold writes new streams", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: null });
  const result = plain(call(context, `
    morphDoc.meshes[0].extras = { targetNames: ["mass", "belly"] };
    var meta = gltfExtractScene(morphDoc, buffer, true).objects[0]._morphAnim;
    function entry(vertices) {
      vertices.positions = gltfFoldAnimatedMorphStreams(meta, meta.defaults).positions;
      return { meta: meta, vertices: vertices, skinned: true, lastWeights: meta.defaults.slice() };
    }
    var snap = entry({ immutable: true, revision: 0 }), loose = entry({});
    var heavy = { mass: 1 };
    var revisions = [];
    gltfApplyAnimatedMorphPose([snap, loose], null, null, heavy);
    revisions.push(snap.vertices.revision);
    gltfApplyAnimatedMorphPose([snap, loose], null, null, heavy);
    revisions.push(snap.vertices.revision);
    gltfApplyAnimatedMorphPose([snap, loose], null, null, { mass: 0 });
    revisions.push(snap.vertices.revision);
    ({ revisions: revisions, looseRevision: loose.vertices.revision });
  `));
  assert.deepEqual(result.revisions, [1, 1, 2], "one revision per fold, none for the same weights");
  assert.equal(result.looseRevision, undefined, "a mutable stream keeps no revision");
});

test("gear merged into a skinned morph entry rides after the body and survives a fold", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: null });
  const r = plain(call(context, `
    morphDoc.meshes[0].extras = { targetNames: ["mass", "belly"] };
    var meta = gltfExtractScene(morphDoc, buffer, true).objects[0]._morphAnim;
    var f0 = gltfFoldAnimatedMorphStreams(meta, meta.defaults);
    var n = f0.positions.length / 3;
    var vertices = { count: n, positions: f0.positions, normals: f0.normals, tangents: f0.tangents, uvs: new Float32Array(n * 2).fill(0.5),
      joints: new Float32Array(n * 4), weights: new Float32Array(n * 4).fill(1), indices: null, immutable: true, revision: 0 };
    var entry = { meta: meta, vertices: vertices, skinned: true, lastWeights: meta.defaults.slice() };
    var piece = { count: 3, positions: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), normals: new Float32Array(9).fill(0.25), uvs: new Float32Array(6).fill(0.75),
      joints: new Float32Array(12).fill(2), weights: new Float32Array(12).fill(1), tangents: null, indices: null };
    gltfMergeGear(entry, [piece]);
    var merged = { count: vertices.count, positions: Array.from(vertices.positions), tail: Array.from(vertices.positions.slice(n * 3)),
      tailJoints: Array.from(vertices.joints.slice(n * 4, n * 4 + 4)), tailUV: Array.from(vertices.uvs.slice(n * 2, n * 2 + 2)),
      tailTangent: Array.from(vertices.tangents.slice(n * 4, n * 4 + 4)), revision: vertices.revision, n: n, body: Array.from(f0.positions) };
    gltfApplyAnimatedMorphPose([entry], null, null, { mass: 1 });
    var heavy = gltfFoldAnimatedMorphStreams(meta, [1, 0.25]);
    var folded = { count: vertices.count, head: Array.from(vertices.positions.slice(0, n * 3)), tail: Array.from(vertices.positions.slice(n * 3)),
      revision: vertices.revision, want: Array.from(heavy.positions) };
    gltfMergeGear(entry, []);
    var restored = { count: vertices.count, positions: Array.from(vertices.positions), revision: vertices.revision };
    ({ merged: merged, folded: folded, restored: restored });
  `));
  const r6 = (a) => a.map((v) => Math.round(v * 1e6) / 1e6);
  assert.equal(r.merged.count, r.merged.n + 3);
  assert.deepEqual(r6(r.merged.positions.slice(0, r.merged.n * 3)), r6(r.merged.body), "the body part is untouched");
  assert.deepEqual(r.merged.tail, [1, 2, 3, 4, 5, 6, 7, 8, 9], "the gear follows the body");
  assert.deepEqual(r.merged.tailJoints, [2, 2, 2, 2], "the gear keeps its own joint");
  assert.deepEqual(r.merged.tailUV, [0.75, 0.75]);
  assert.deepEqual(r.merged.tailTangent, [1, 0, 0, 1], "a piece without tangents gets a default");
  assert.equal(r.merged.revision, 1);
  assert.equal(r.folded.count, r.merged.n + 3);
  assert.deepEqual(r6(r.folded.head), r6(r.folded.want), "a fold rewrites the body part");
  assert.deepEqual(r.folded.tail, [1, 2, 3, 4, 5, 6, 7, 8, 9], "and leaves the gear alone");
  assert.equal(r.folded.revision, 2);
  assert.equal(r.restored.count, r.merged.n, "no gear leaves the body alone");
  assert.deepEqual(r6(r.restored.positions), r6(r.folded.want));
  assert.equal(r.restored.revision, 3);
});

test("gear merge folds supplied model weights and preserves fused streams for an unchanged pose", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: null });
  const r = plain(call(context, `
    morphDoc.meshes[0].extras = { targetNames: ["mass", "belly"] };
    var meta = gltfExtractScene(morphDoc, buffer, true).objects[0]._morphAnim;
    function makeEntry() {
      var initial = gltfFoldAnimatedMorphStreams(meta, meta.defaults);
      var n = initial.positions.length / 3;
      var vertices = { count: n, positions: initial.positions, normals: initial.normals, tangents: initial.tangents,
        uvs: new Float32Array(n * 2), joints: new Float32Array(n * 4), weights: new Float32Array(n * 4).fill(1),
        indices: null, immutable: true, revision: 0 };
      return { meta: meta, vertices: vertices, skinned: true, lastWeights: meta.defaults.slice() };
    }
    function piece(base) {
      return { count: 3, positions: new Float32Array([base, base + 1, base + 2, base + 3, base + 4, base + 5, base + 6, base + 7, base + 8]),
        normals: new Float32Array(9).fill(base / 10), tangents: new Float32Array(12).fill(base / 20),
        uvs: new Float32Array(6).fill(base / 100), joints: new Float32Array(12).fill(2), weights: new Float32Array(12).fill(1), indices: null };
    }
    var fused = makeEntry(), ordinary = makeEntry(), gearA = piece(10), gearB = piece(30);
    var weightsA = { mass: 1 }, weightsB = { mass: 0 };
    gltfMergeGear(fused, [gearA], weightsA);
    var previous = [fused.vertices.positions, fused.vertices.normals, fused.vertices.tangents];
    var previousValues = previous.map(function(stream) { return Array.from(stream); });
    gltfMergeGear(fused, [gearB], weightsB);
    var merged = [fused.vertices.positions, fused.vertices.normals, fused.vertices.tangents];
    var mergedValues = merged.map(function(stream) { return Array.from(stream); });
    gltfMergeGear(ordinary, [gearB]);
    gltfApplyAnimatedMorphPose([ordinary], null, null, weightsB);
    var expected = [ordinary.vertices.positions, ordinary.vertices.normals, ordinary.vertices.tangents].map(function(stream) { return Array.from(stream); });
    gltfApplyAnimatedMorphPose([fused], null, null, weightsB);
    ({ n: fused.vertices.count - gearB.count, previousValues: previousValues,
      previousActual: previous.map(function(stream) { return Array.from(stream); }),
      mergedValues: mergedValues, mergedActual: merged.map(function(stream) { return Array.from(stream); }),
      expected: expected, actual: [fused.vertices.positions, fused.vertices.normals, fused.vertices.tangents].map(function(stream) { return Array.from(stream); }),
      stable: merged.every(function(stream, i) { return stream === [fused.vertices.positions, fused.vertices.normals, fused.vertices.tangents][i]; }),
      tail: Array.from(fused.vertices.positions.slice(fused.vertices.count * 3 - 9)) });
  `));
  assert.equal(r.n, 3, "the immutable skinned entry matches the initialized three-vertex morph metadata");
  assert.deepEqual(r.previousActual, r.previousValues, "the prior gear-A snapshot remains untouched after selecting gear B");
  assert.deepEqual(r.mergedValues, r.expected, "the gear-B merge applies its supplied model weights");
  assert.deepEqual(r.actual, r.expected, "weighted gear-B merge matches an ordinary merge followed by the same morph pose");
  assert.deepEqual(r.mergedActual, r.mergedValues, "the merged snapshot remains untouched by the repeated pose");
  assert.equal(r.stable, true, "reapplying identical model weights keeps the actual merged stream identities");
  assert.deepEqual(r.tail, [30, 31, 32, 33, 34, 35, 36, 37, 38], "the selected gear-B tail is retained");
});

test("a body morph fold reuses unchanged merged gear streams but replaces them for new equipment", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: null });
  const r = plain(call(context, `
    morphDoc.meshes[0].extras = { targetNames: ["mass", "belly"] };
    var meta = gltfExtractScene(morphDoc, buffer, true).objects[0]._morphAnim;
    var f0 = gltfFoldAnimatedMorphStreams(meta, meta.defaults), n = f0.positions.length / 3;
    var vertices = { count: n, positions: f0.positions, normals: f0.normals, tangents: f0.tangents,
      uvs: new Float32Array(n * 2).fill(0.2), uvs1: new Float32Array(n * 2).fill(0.3),
      colors: new Float32Array(n * 4).fill(0.4), joints: new Float32Array(n * 4), weights: new Float32Array(n * 4).fill(1),
      indices: new Uint16Array([1, 2, 0]), immutable: true, revision: 0 };
    var entry = { meta: meta, vertices: vertices, skinned: true, lastWeights: meta.defaults.slice() };
    function piece(uv, indices) { return { count: 3, positions: new Float32Array(9).fill(7), normals: new Float32Array(9).fill(0.5),
      tangents: null, uvs: new Float32Array(6).fill(uv), uvs1: new Float32Array(6).fill(uv + 0.1),
      colors: new Float32Array(12).fill(uv + 0.2), joints: new Float32Array(12).fill(2), weights: new Float32Array(12).fill(1), indices: new Uint16Array(indices) }; }
    gltfMergeGear(entry, [piece(0.6, [2, 0, 1])]);
    var wantFirst = gltfFoldAnimatedMorphStreams(meta, [1, 0.25]);
    var wantSecond = gltfFoldAnimatedMorphStreams(meta, [0, 0.25]);
    var oldPositions = vertices.positions, oldPositionValues = Array.from(oldPositions);
    var oldMorphStreams = [vertices.positions, vertices.normals, vertices.tangents];
    var oldMorphValues = oldMorphStreams.map(function(stream) { return Array.from(stream); });
    var stable = [vertices.uvs, vertices.uvs1, vertices.colors, vertices.joints, vertices.weights, vertices.indices];
    vertices._bounds = { stale: true }; vertices._localBounds = { stale: true }; vertices._skinnedLocalBounds = { stale: true };
    gltfApplyAnimatedMorphPose([entry], null, null, { mass: 1 });
    var firstPositions = vertices.positions, firstSnapshot = Array.from(firstPositions);
    var first = { positions: Array.from(vertices.positions), normals: Array.from(vertices.normals), tangents: Array.from(vertices.tangents), revision: vertices.revision };
    gltfApplyAnimatedMorphPose([entry], null, null, { mass: 0 });
    var secondSnapshot = { changed: vertices.positions !== firstPositions, firstUntouched: JSON.stringify(Array.from(firstPositions)) === JSON.stringify(firstSnapshot),
      positions: Array.from(vertices.positions), normals: Array.from(vertices.normals), tangents: Array.from(vertices.tangents), revision: vertices.revision,
      bodyLengths: [entry.body.positions.length, entry.body.normals.length, entry.body.tangents.length],
      streamLengths: [vertices.positions.length, vertices.normals.length, vertices.tangents.length],
      streamBytes: [vertices.positions.byteLength, vertices.normals.byteLength, vertices.tangents.byteLength],
      bodyBufferBytes: [entry.body.positions.buffer.byteLength, entry.body.normals.buffer.byteLength, entry.body.tangents.buffer.byteLength],
      avoidedBytes: [n * 3 * 4, n * 3 * 4, n * 4 * 4],
      bodyOffsets: [entry.body.positions.byteOffset, entry.body.normals.byteOffset, entry.body.tangents.byteOffset],
      bodySharesMerged: [entry.body.positions.buffer === vertices.positions.buffer, entry.body.normals.buffer === vertices.normals.buffer, entry.body.tangents.buffer === vertices.tangents.buffer],
      tailTangent: Array.from(vertices.tangents.slice(n * 4)),
      stable: stable.every(function(stream, i) { return stream === [vertices.uvs, vertices.uvs1, vertices.colors, vertices.joints, vertices.weights, vertices.indices][i]; }),
      indices: Array.from(vertices.indices), count: vertices.count,
      boundsDropped: !("_bounds" in vertices) && !("_localBounds" in vertices) && !("_skinnedLocalBounds" in vertices) };
    var beforeSwap = [vertices.uvs, vertices.uvs1, vertices.colors, vertices.joints, vertices.weights, vertices.indices];
    var oldGearStreams = [vertices.positions, vertices.normals, vertices.tangents];
    var oldGearValues = oldGearStreams.map(function(stream) { return Array.from(stream); });
    var oldLastFolded = entry.lastFolded;
    gltfMergeGear(entry, [piece(0.8, [0, 1, 2])]);
    var replacement = { changed: beforeSwap.every(function(stream, i) { return stream !== [vertices.uvs, vertices.uvs1, vertices.colors, vertices.joints, vertices.weights, vertices.indices][i]; }),
      positions: Array.from(vertices.positions), replacementIndices: Array.from(vertices.indices), replacementUV: Array.from(vertices.uvs.slice(n * 2)), replacementRevision: vertices.revision,
      bodyBacking: [entry.body.positions.buffer.byteLength, entry.body.normals.buffer.byteLength, entry.body.tangents.buffer.byteLength],
      bodySharesMerged: [entry.body.positions.buffer === vertices.positions.buffer, entry.body.normals.buffer === vertices.normals.buffer, entry.body.tangents.buffer === vertices.tangents.buffer],
      foldedBacking: [entry.lastFolded.positions.buffer.byteLength, entry.lastFolded.normals.buffer.byteLength, entry.lastFolded.tangents.buffer.byteLength],
      foldedSharesMerged: [entry.lastFolded.positions.buffer === vertices.positions.buffer, entry.lastFolded.normals.buffer === vertices.normals.buffer, entry.lastFolded.tangents.buffer === vertices.tangents.buffer],
      lastFoldedChanged: entry.lastFolded !== oldLastFolded,
      releasedOld: [entry.body.positions.buffer !== oldGearStreams[0].buffer && entry.lastFolded.positions.buffer !== oldGearStreams[0].buffer,
        entry.body.normals.buffer !== oldGearStreams[1].buffer && entry.lastFolded.normals.buffer !== oldGearStreams[1].buffer,
        entry.body.tangents.buffer !== oldGearStreams[2].buffer && entry.lastFolded.tangents.buffer !== oldGearStreams[2].buffer] };
    var replacementSnapshot = vertices.positions;
    var replacementMorphStreams = [vertices.positions, vertices.normals, vertices.tangents];
    var replacementMorphValues = replacementMorphStreams.map(function(stream) { return Array.from(stream); });
    var replacementLastFolded = entry.lastFolded;
    gltfMergeGear(entry, []);
    ({ oldPositions: Array.from(oldPositions), oldPositionValues: oldPositionValues, oldUntouched: JSON.stringify(Array.from(oldPositions)) === JSON.stringify(oldPositionValues),
      oldMorphValues: oldMorphValues, oldMorphActual: oldMorphStreams.map(function(stream) { return Array.from(stream); }),
      oldGearValues: oldGearValues, oldGearActual: oldGearStreams.map(function(stream) { return Array.from(stream); }),
      wantFirst: { positions: Array.from(wantFirst.positions), normals: Array.from(wantFirst.normals), tangents: Array.from(wantFirst.tangents) },
      wantSecond: { positions: Array.from(wantSecond.positions), normals: Array.from(wantSecond.normals), tangents: Array.from(wantSecond.tangents) },
      first: first, second: secondSnapshot, replacement: replacement,
      replacementUntouched: Array.from(replacementSnapshot).join(",") === replacement.positions.join(","),
      replacementMorphUntouched: replacementMorphStreams.every(function(stream, i) { return JSON.stringify(Array.from(stream)) === JSON.stringify(replacementMorphValues[i]); }),
      removed: { count: vertices.count, positions: Array.from(vertices.positions), revision: vertices.revision,
        lengths: [vertices.positions.length, vertices.normals.length, vertices.tangents.length],
        bytes: [vertices.positions.byteLength, vertices.normals.byteLength, vertices.tangents.byteLength],
        backing: [vertices.positions.buffer.byteLength, vertices.normals.buffer.byteLength, vertices.tangents.buffer.byteLength],
        bodyBacking: [entry.body.positions.buffer.byteLength, entry.body.normals.buffer.byteLength, entry.body.tangents.buffer.byteLength],
        foldedBacking: [entry.lastFolded.positions.buffer.byteLength, entry.lastFolded.normals.buffer.byteLength, entry.lastFolded.tangents.buffer.byteLength],
        foldedSharesBody: [entry.lastFolded.positions.buffer === entry.body.positions.buffer, entry.lastFolded.normals.buffer === entry.body.normals.buffer, entry.lastFolded.tangents.buffer === entry.body.tangents.buffer],
        lastFoldedChanged: entry.lastFolded !== replacementLastFolded,
        releasedOld: [entry.body.positions.buffer !== replacementMorphStreams[0].buffer && entry.lastFolded.positions.buffer !== replacementMorphStreams[0].buffer,
          entry.body.normals.buffer !== replacementMorphStreams[1].buffer && entry.lastFolded.normals.buffer !== replacementMorphStreams[1].buffer,
          entry.body.tangents.buffer !== replacementMorphStreams[2].buffer && entry.lastFolded.tangents.buffer !== replacementMorphStreams[2].buffer] } });
  `));
  assert.equal(r.oldUntouched, true, "the pre-merge published snapshot remains unchanged");
  assert.deepEqual(r.first.positions.slice(0, r.wantFirst.positions.length), r.wantFirst.positions, "the first merged fold matches a regular body fold");
  assert.equal(r.second.changed, true, "a second changed pose publishes a distinct merged snapshot");
  assert.equal(r.second.firstUntouched, true, "the first merged snapshot stays immutable across the next fold");
  assert.deepEqual(r.second.positions.slice(0, r.wantSecond.positions.length), r.wantSecond.positions, "the second merged fold matches a regular body fold");
  assert.deepEqual(r.second.normals.slice(0, r.wantSecond.normals.length), r.wantSecond.normals);
  assert.deepEqual(r.second.tangents.slice(0, r.wantSecond.tangents.length), r.wantSecond.tangents);
  assert.deepEqual(r.second.tailTangent, [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], "missing gear tangents retain full-merge defaults");
  assert.equal(r.second.stable, true, "UV, UV1, color, skin and indexed streams are reused");
  assert.deepEqual(r.second.indices, [1, 2, 0, 5, 3, 4], "the indexed body and gear output stays intact");
  assert.equal(r.second.count, 6);
  assert.equal(r.second.revision, 3);
  assert.deepEqual(r.second.bodyLengths, [r.wantSecond.positions.length, r.wantSecond.normals.length, r.wantSecond.tangents.length]);
  assert.deepEqual(r.second.streamLengths, [(r.second.count * 3), (r.second.count * 3), (r.second.count * 4)]);
  assert.deepEqual(r.second.streamBytes, r.second.streamLengths.map((length) => length * 4));
  assert.deepEqual(r.second.bodyBufferBytes, r.second.streamBytes, "body prefix views share only their current merged streams");
  assert.deepEqual(r.second.bodyOffsets, [0, 0, 0], "the body aliases only the exact prefix");
  assert.deepEqual(r.second.bodySharesMerged, [true, true, true], "each body prefix shares only its own published merged stream");
  assert.deepEqual(r.second.avoidedBytes, [36, 36, 48]);
  assert.equal(r.second.avoidedBytes.reduce((sum, bytes) => sum + bytes, 0), 120, "direct folding avoids a temporary full body copy");
  assert.equal(r.second.boundsDropped, true, "the fold invalidates cached bounds");
  assert.deepEqual(r.oldPositionValues, Array.from(r.oldPositions), "the pre-merge published snapshot remains unchanged");
  assert.deepEqual(r.replacement.replacementIndices, [1, 2, 0, 3, 4, 5]);
  assert.deepEqual(r.replacement.replacementUV, Array(6).fill(Math.fround(0.8)));
  assert.equal(r.replacement.replacementRevision, 4);
  assert.equal(r.replacement.changed, true, "gear replacement rebuilds the static streams");
  assert.deepEqual(r.replacement.positions.slice(0, r.wantSecond.positions.length), r.wantSecond.positions, "the replacement keeps the current body pose");
  assert.deepEqual(r.replacement.bodyBacking, [72, 72, 96], "replacement body views retain only the new merged allocations");
  assert.deepEqual(r.replacement.bodySharesMerged, [true, true, true], "replacement body prefixes rebase onto the new merged streams");
  assert.deepEqual(r.replacement.foldedBacking, [72, 72, 96], "the cached fold no longer retains old gear tails");
  assert.deepEqual(r.replacement.foldedSharesMerged, [true, true, true], "the cached fold is rebased onto the new merged streams");
  assert.equal(r.replacement.lastFoldedChanged, true, "replacement publishes a new cached-fold object");
  assert.deepEqual(r.replacement.releasedOld, [true, true, true], "replacement releases old buffers from body and cache");
  assert.equal(r.replacementUntouched, true, "gear replacement does not mutate the prior merged snapshot");
  assert.equal(r.replacementMorphUntouched, true, "all prior merged streams remain unchanged across replacement and removal");
  assert.equal(r.removed.count, 3, "removing gear restores the body alone");
  assert.deepEqual(r.removed.positions, r.wantSecond.positions);
  assert.deepEqual(r.removed.lengths, [9, 9, 12]);
  assert.deepEqual(r.removed.bytes, [36, 36, 48]);
  assert.deepEqual(r.removed.backing, r.removed.bytes, "unmerge detaches body prefixes from obsolete gear storage");
  assert.deepEqual(r.removed.bodyBacking, r.removed.bytes, "body-only streams have exact-sized backing");
  assert.deepEqual(r.removed.foldedBacking, r.removed.bytes, "the cached fold does not retain removed gear tails");
  assert.deepEqual(r.removed.foldedSharesBody, [true, true, true], "the cached fold follows body-only streams");
  assert.equal(r.removed.lastFoldedChanged, true, "removal publishes a new cached-fold object");
  assert.deepEqual(r.removed.releasedOld, [true, true, true], "removal releases replacement buffers from body and cache");
  assert.deepEqual(r.oldMorphActual, r.oldMorphValues, "original published morph streams stay untouched");
  assert.deepEqual(r.oldGearActual, r.oldGearValues, "pre-swap merged streams stay untouched");
  assert.equal(r.removed.revision, 5);
});

test("immutable gear morph merges reuse only matching static streams across A-B-A", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: null });
  const r = plain(call(context, `
    morphDoc.meshes[0].extras = { targetNames: ["mass", "belly"] };
    var meta = gltfExtractScene(morphDoc, buffer, true).objects[0]._morphAnim;
    var body = gltfFoldAnimatedMorphStreams(meta, meta.defaults), n = body.positions.length / 3;
    var vertices = { count: n, positions: body.positions, normals: body.normals, tangents: body.tangents,
      uvs: new Float32Array(n * 2).fill(0.1), joints: new Float32Array(n * 4).fill(0),
      weights: new Float32Array(n * 4).fill(1), indices: new Uint16Array([1, 2, 0]), immutable: true, revision: 0 };
    var entry = { meta: meta, vertices: vertices, skinned: true, lastWeights: meta.defaults.slice() };
    function piece(uv, joint, weight, index, position) {
      return { count: 3, positions: new Float32Array(9).fill(position), normals: new Float32Array(9).fill(position / 10),
        uvs: new Float32Array(6).fill(uv), joints: new Float32Array(12).fill(joint), weights: new Float32Array(12).fill(weight),
        indices: new Uint16Array(index), immutable: true, revision: 0 };
    }
    var A = piece(0.25, 2, 0.5, [2, 0, 1], 10), B = piece(0.75, 5, 0.75, [1, 2, 0], 20);
    function streams() { return [vertices.uvs, vertices.joints, vertices.weights, vertices.indices]; }
    function values(xs) { return xs.map(function(x) { return Array.from(x); }); }
    function snapshot() { return { streams: streams(), values: values(streams()), positions: vertices.positions, positionValues: Array.from(vertices.positions) }; }
    gltfMergeGear(entry, [A]); var firstA = snapshot();
    gltfMergeGear(entry, [B]); var atB = snapshot();
    gltfMergeGear(entry, [A]); var returnedA = snapshot();
    var returnedAStaticReused = returnedA.streams.every(function(x, i) { return x === firstA.streams[i]; });
    var returnedANewPositions = returnedA.positions !== firstA.positions && returnedA.positions !== atB.positions;
    var returnedAStreamAliasesB = returnedA.streams.some(function(stream) { return atB.streams.some(function(other) { return stream === other; }); });
    A.revision = 1; A.joints[0] = 9; A.uvs[0] = 0.4; A.indices[0] = 0; A.indices[1] = 2;
    gltfMergeGear(entry, [B]); gltfMergeGear(entry, [A]); var bumpedA = snapshot();
    var revisionInvalidated = bumpedA.streams.every(function(x, i) { return x !== returnedA.streams[i]; });
    A.immutable = false; A.revision = 2; A.weights[0] = 0.25;
    gltfMergeGear(entry, [B]); gltfMergeGear(entry, [A]); var mutableA = snapshot();
    var mutableInvalidated = mutableA.streams.every(function(x, i) { return x !== bumpedA.streams[i]; });
    A.immutable = true; A.revision = 3;
    gltfMergeGear(entry, [A]); var identityBase = snapshot();
    A.uvs = new Float32Array(6).fill(0.6);
    gltfMergeGear(entry, [B]); gltfMergeGear(entry, [A]); var identityA = snapshot();
    var identityInvalidated = identityA.streams.every(function(x, i) { return x !== identityBase.streams[i]; });
    function unchanged(s) { return JSON.stringify(Array.from(s.positions)) === JSON.stringify(s.positionValues) &&
      s.streams.every(function(x, i) { return JSON.stringify(Array.from(x)) === JSON.stringify(s.values[i]); }); }
    ({ n: n, firstA: firstA, atB: atB, returnedA: returnedA, returnedAStaticReused: returnedAStaticReused,
      returnedANewPositions: returnedANewPositions, returnedAStreamAliasesB: returnedAStreamAliasesB, revisionInvalidated: revisionInvalidated, bumpedA: bumpedA,
      mutableInvalidated: mutableInvalidated, mutableA: mutableA, identityInvalidated: identityInvalidated,
      identityA: identityA, snapshotsUntouched: [firstA, atB, returnedA, bumpedA, mutableA, identityBase].every(unchanged), body: Array.from(body.positions) });
  `));
  assert.equal(r.returnedAStaticReused, true, "returning from B to immutable A reuses A's exact static stream arrays");
  assert.equal(r.returnedANewPositions, true, "positions are rebuilt rather than reused from either published merge");
  assert.equal(r.returnedAStreamAliasesB, false, "returning to A does not alias B's current static streams");
  assert.deepEqual(r.returnedA.positionValues.slice(0, r.n * 3), r.body);
  assert.deepEqual(r.returnedA.positionValues.slice(r.n * 3), Array(9).fill(10));
  assert.deepEqual(r.atB.positionValues.slice(r.n * 3), Array(9).fill(20));
  assert.deepEqual(r.returnedA.values[0], Array(r.n * 2).fill(Math.fround(0.1)).concat(Array(6).fill(Math.fround(0.25))));
  assert.deepEqual(r.returnedA.values[1], Array(r.n * 4).fill(0).concat(Array(12).fill(2)));
  assert.deepEqual(r.returnedA.values[2], Array(r.n * 4).fill(1).concat(Array(12).fill(0.5)));
  assert.deepEqual(r.returnedA.values[3], [1, 2, 0, 5, 3, 4]);
  assert.notDeepEqual(r.atB.values[1].slice(r.n * 4), r.returnedA.values[1].slice(r.n * 4));
  assert.deepEqual(r.atB.values[0], Array(r.n * 2).fill(Math.fround(0.1)).concat(Array(6).fill(Math.fround(0.75))));
  assert.deepEqual(r.atB.values[1], Array(r.n * 4).fill(0).concat(Array(12).fill(5)));
  assert.deepEqual(r.atB.values[2], Array(r.n * 4).fill(1).concat(Array(12).fill(0.75)));
  assert.deepEqual(r.atB.values[3], [1, 2, 0, 4, 5, 3]);
  assert.equal(r.revisionInvalidated, true, "bumping A's revision invalidates cached static streams");
  assert.deepEqual(r.bumpedA.values[0].slice(r.n * 2), [Math.fround(0.4), ...Array(5).fill(Math.fround(0.25))]);
  assert.deepEqual(r.bumpedA.values[1].slice(r.n * 4), [9, ...Array(11).fill(2)]);
  assert.deepEqual(r.bumpedA.values[3], [1, 2, 0, 3, 5, 4]);
  assert.equal(r.mutableInvalidated, true, "mutable gear streams are not reused as immutable cache entries");
  assert.deepEqual(r.mutableA.values[2].slice(r.n * 4), [Math.fround(0.25), ...Array(11).fill(Math.fround(0.5))]);
  assert.equal(r.identityInvalidated, true, "changing an immutable stream identity invalidates the cached merge");
  assert.deepEqual(r.identityA.values[0].slice(r.n * 2), Array(6).fill(Math.fround(0.6)));
  assert.equal(r.snapshotsUntouched, true, "A/B published position and static snapshots remain unchanged");
});

test("immutable gear static cache returns A across two intermediate sets without reusing published merges", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: null });
  const r = plain(call(context, `
    morphDoc.meshes[0].extras = { targetNames: ["mass", "belly"] };
    var meta = gltfExtractScene(morphDoc, buffer, true).objects[0]._morphAnim;
    var body = gltfFoldAnimatedMorphStreams(meta, meta.defaults), n = body.positions.length / 3;
    var vertices = { count: n, positions: body.positions, normals: body.normals, tangents: body.tangents,
      uvs: new Float32Array(n * 2).fill(0.1), joints: new Float32Array(n * 4),
      weights: new Float32Array(n * 4).fill(1), indices: new Uint16Array([1, 2, 0]), immutable: true, revision: 0 };
    var entry = { meta: meta, vertices: vertices, skinned: true, lastWeights: meta.defaults.slice() };
    function piece(uv, joint, index, position) {
      return { count: 3, positions: new Float32Array(9).fill(position), normals: new Float32Array(9).fill(position / 10),
        tangents: new Float32Array(12).fill(position / 20), uvs: new Float32Array(6).fill(uv),
        joints: new Float32Array(12).fill(joint), weights: new Float32Array(12).fill(0.5), indices: new Uint16Array(index), immutable: true, revision: 0 };
    }
    var A = piece(0.25, 2, [2, 0, 1], 10), B = piece(0.5, 3, [1, 2, 0], 20), C = piece(0.75, 5, [0, 1, 2], 30);
    function staticStreams() { return [vertices.uvs, vertices.joints, vertices.weights, vertices.indices]; }
    function dynamicStreams() { return [vertices.positions, vertices.normals, vertices.tangents]; }
    function values(streams) { return streams.map(function(stream) { return Array.from(stream); }); }
    function snapshot() { return { statics: staticStreams(), staticValues: values(staticStreams()), dynamics: dynamicStreams(), dynamicValues: values(dynamicStreams()) }; }
    gltfMergeGear(entry, [A]); var firstA = snapshot();
    gltfMergeGear(entry, [B]); var atB = snapshot();
    gltfMergeGear(entry, [C]); var atC = snapshot();
    gltfMergeGear(entry, [A]); var returnedA = snapshot();
    var cacheRef = entry.mergedStaticCache, cached = cacheRef && typeof cacheRef.deref === "function" ? cacheRef.deref() : null;
    var priorRef = entry.mergedStaticPrior, priorCached = priorRef && typeof priorRef.deref === "function" ? priorRef.deref() : null;
    var cachedShape = !!cached && typeof cached.key === "string" && typeof cached.bytes === "number" && cached.streams &&
      [cached.streams.uvs, cached.streams.joints, cached.streams.weights, cached.streams.indices].every(ArrayBuffer.isView);
    var cacheBytes = cached && cached.bytes, priorCacheBytes = priorCached && priorCached.bytes;
    var cacheMatchesC = !!cached && [cached.streams.uvs, cached.streams.joints, cached.streams.weights, cached.streams.indices].every(function(stream, i) { return stream === atC.statics[i]; });
    var priorCacheMatchesB = !!priorCached && [priorCached.streams.uvs, priorCached.streams.joints, priorCached.streams.weights, priorCached.streams.indices].every(function(stream, i) { return stream === atB.statics[i]; });
    var aggregateCacheBytes = (cacheBytes || 0) + (priorCacheBytes || 0);
    var cacheWithinBudget = aggregateCacheBytes <= GLTF_MERGED_STATIC_LIMIT;
    cached = null; priorCached = null;
    var returnedAStaticReused = returnedA.statics.every(function(stream, i) { return stream === firstA.statics[i]; });
    var noIntermediateAliases = returnedA.statics.every(function(stream) { return atB.statics.indexOf(stream) < 0 && atC.statics.indexOf(stream) < 0; });
    var newDynamic = returnedA.dynamics.every(function(stream) { return firstA.dynamics.indexOf(stream) < 0 && atB.dynamics.indexOf(stream) < 0 && atC.dynamics.indexOf(stream) < 0; });
    var byteCount = returnedA.statics.reduce(function(sum, stream) { return sum + stream.byteLength; }, 0);
    var beforeRevision = returnedA;
    A.revision = 1; A.uvs[0] = 0.4; A.joints[0] = 9; A.indices.set([0, 2, 1]);
    gltfMergeGear(entry, [B]); gltfMergeGear(entry, [C]); gltfMergeGear(entry, [A]); var revisedA = snapshot();
    ({ n: n, firstA: firstA, atB: atB, atC: atC, returnedA: returnedA, revisedA: revisedA,
      returnedAStaticReused: returnedAStaticReused, noIntermediateAliases: noIntermediateAliases, newDynamic: newDynamic,
      revisionInvalidated: revisedA.statics.every(function(stream, i) { return stream !== beforeRevision.statics[i]; }),
      weakCache: !!cacheRef && typeof cacheRef.deref === "function" && !Object.prototype.hasOwnProperty.call(cacheRef, "streams") &&
        !!priorRef && typeof priorRef.deref === "function" && !Object.prototype.hasOwnProperty.call(priorRef, "streams"),
      cachedShape: cachedShape, cacheMatchesC: cacheMatchesC, priorCacheMatchesB: priorCacheMatchesB,
      cacheBytes: cacheBytes, priorCacheBytes: priorCacheBytes, aggregateCacheBytes: aggregateCacheBytes,
      cacheWithinBudget: cacheWithinBudget, cacheLimit: GLTF_MERGED_STATIC_LIMIT, byteCount: byteCount,
      snapshotsUntouched: [firstA, atB, atC, returnedA].every(function(s) {
        return JSON.stringify(values(s.statics)) === JSON.stringify(s.staticValues) && JSON.stringify(values(s.dynamics)) === JSON.stringify(s.dynamicValues);
      }) });
  `));
  assert.equal(r.returnedAStaticReused, true, "A's immutable UV, joint, weight, and index streams survive B and C");
  assert.equal(r.noIntermediateAliases, true, "returning to A does not alias either intermediate static set");
  assert.equal(r.newDynamic, true, "each published dynamic merge is rebuilt rather than reused");
  assert.deepEqual(r.returnedA.staticValues[0].slice(r.n * 2), Array(6).fill(Math.fround(0.25)));
  assert.deepEqual(r.returnedA.staticValues[1].slice(r.n * 4), Array(12).fill(2));
  assert.deepEqual(r.returnedA.staticValues[2].slice(r.n * 4), Array(12).fill(0.5));
  assert.deepEqual(r.returnedA.staticValues[3], [1, 2, 0, 5, 3, 4]);
  assert.equal(r.revisionInvalidated, true, "a changed immutable revision cannot reuse A's stale static streams");
  assert.deepEqual(r.revisedA.staticValues[0].slice(r.n * 2), [Math.fround(0.4), ...Array(5).fill(Math.fround(0.25))]);
  assert.deepEqual(r.revisedA.staticValues[1].slice(r.n * 4), [9, ...Array(11).fill(2)]);
  assert.deepEqual(r.revisedA.staticValues[3], [1, 2, 0, 3, 5, 4]);
  assert.equal(r.weakCache, true, "the cache handle does not strongly own its static streams");
  assert.equal(r.cachedShape, true, "the live cache entry keeps its stream snapshot and byte count behind a weak handle");
  assert.equal(r.cacheMatchesC, true, "the outgoing weak cache entry retains the C arrays");
  assert.equal(r.priorCacheMatchesB, true, "the prior weak cache entry retains the B arrays");
  assert.ok(r.cacheBytes > 0 && r.priorCacheBytes > 0, "both cached snapshots have measurable byte counts");
  assert.equal(r.cacheWithinBudget, true, "the C and B weak cache entries fit within the existing aggregate static-stream limit");
  assert.ok(r.aggregateCacheBytes <= r.cacheLimit, "the measured aggregate cached bytes do not exceed GLTF_MERGED_STATIC_LIMIT");
  assert.equal(r.snapshotsUntouched, true, "all published dynamic and static snapshots remain unchanged");
});

test("immutable gear stream cache rebuilds deterministically after simulated WeakRef eviction", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: null });
  const r = plain(call(context, `
    morphDoc.meshes[0].extras = { targetNames: ["mass", "belly"] };
    var meta = gltfExtractScene(morphDoc, buffer, true).objects[0]._morphAnim;
    var body = gltfFoldAnimatedMorphStreams(meta, meta.defaults), n = body.positions.length / 3;
    var vertices = { count: n, positions: body.positions, normals: body.normals, tangents: body.tangents,
      uvs: new Float32Array(n * 2).fill(0.1), joints: new Float32Array(n * 4).fill(0),
      weights: new Float32Array(n * 4).fill(1), indices: new Uint16Array([1, 2, 0]), immutable: true, revision: 0 };
    var entry = { meta: meta, vertices: vertices, skinned: true, lastWeights: meta.defaults.slice() };
    function cachedStreams(s) { return [s.uvs, s.joints, s.weights, s.indices]; }
    function piece(uv, joint, weight, index, position) {
      return { count: 3, positions: new Float32Array(9).fill(position), normals: new Float32Array(9).fill(position / 10),
        uvs: new Float32Array(6).fill(uv), joints: new Float32Array(12).fill(joint), weights: new Float32Array(12).fill(weight),
        indices: new Uint16Array(index), immutable: true, revision: 0 };
    }
    var A = piece(0.25, 2, 0.5, [2, 0, 1], 10), B = piece(0.75, 5, 0.75, [1, 2, 0], 20);
    function streams() { return [vertices.uvs, vertices.joints, vertices.weights, vertices.indices]; }
    function values(xs) { return xs.map(function(x) { return Array.from(x); }); }
    function snapshot() { return { streams: streams(), values: values(streams()), positions: Array.from(vertices.positions) }; }
    function unchanged(s) { return JSON.stringify(values(s.streams)) === JSON.stringify(s.values); }
    gltfMergeGear(entry, [A]); var firstA = snapshot();
    gltfMergeGear(entry, [B]); var atB = snapshot();
    var cacheRef = entry.mergedStaticCache;
    var derefCallable = !!cacheRef && typeof cacheRef.deref === "function";
    var hot = derefCallable ? cacheRef.deref() : null;
    var hotShape = !!hot && typeof hot.key === "string" && hot.streams && cachedStreams(hot.streams).every(function(x) { return ArrayBuffer.isView(x); }) && typeof hot.bytes === "number";
    gltfMergeGear(entry, [A]); var warmA = snapshot();
    var warmReused = !!hot && warmA.streams.every(function(stream, i) { return stream === cachedStreams(hot.streams)[i] && stream === firstA.streams[i]; });
    gltfMergeGear(entry, [B]); var secondB = snapshot();
    var cachedAlternative = entry.mergedStaticCache && typeof entry.mergedStaticCache.deref === "function" ? entry.mergedStaticCache.deref() : null;
    var cachedAlternativeIsA = !!cachedAlternative && cachedStreams(cachedAlternative.streams).every(function(stream, i) { return stream === warmA.streams[i]; });
    entry.mergedStaticCache = { deref: function() { return undefined; } };
    gltfMergeGear(entry, [A]); var coldA = snapshot();
    ({ n: n, derefCallable: derefCallable, hotShape: hotShape, warmReused: warmReused,
      coldRebuilt: !!cachedAlternative && coldA.streams.every(function(stream, i) { return stream !== cachedStreams(cachedAlternative.streams)[i]; }),
      cachedAlternativeIsA: cachedAlternativeIsA, firstA: firstA, atB: atB, warmA: warmA, secondB: secondB, coldA: coldA,
      snapshotsUntouched: [firstA, atB, warmA, secondB].every(unchanged) });
  `));
  assert.equal(r.derefCallable, true, "the static cache holds a WeakRef-like deref handle");
  assert.equal(r.hotShape, true, "deref returns a live { key, streams, bytes } snapshot");
  assert.equal(r.warmReused, true, "a hot cache snapshot reuses the exact A streams");
  assert.equal(r.cachedAlternativeIsA, true, "the alternative A snapshot is cached before eviction");
  assert.equal(r.coldRebuilt, true, "an evicted snapshot causes new static stream identities");
  assert.deepEqual(r.coldA.values[0], Array(r.n * 2).fill(Math.fround(0.1)).concat(Array(6).fill(Math.fround(0.25))));
  assert.deepEqual(r.coldA.values[1], Array(r.n * 4).fill(0).concat(Array(12).fill(2)));
  assert.deepEqual(r.coldA.values[2], Array(r.n * 4).fill(1).concat(Array(12).fill(0.5)));
  assert.deepEqual(r.coldA.values[3], [1, 2, 0, 5, 3, 4]);
  assert.deepEqual(r.coldA.positions.slice(r.n * 3), Array(9).fill(10), "the rebuilt A position tail has exact content");
  assert.equal(r.snapshotsUntouched, true, "warm, B, and prior A snapshots remain immutable after cold rebuilding");
});

test("a frame folds at most four skinned morph entries and the rest fold on the next pose", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: null });
  const r = plain(call(context, `
    morphDoc.meshes[0].extras = { targetNames: ["mass", "belly"] };
    var meta = gltfExtractScene(morphDoc, buffer, true).objects[0]._morphAnim;
    function entry() {
      return { meta: meta, vertices: { positions: gltfFoldAnimatedMorphStreams(meta, meta.defaults).positions }, skinned: true, lastWeights: meta.defaults.slice() };
    }
    var heavy = { mass: 1 };
    var entries = [];
    for (var i = 0; i < 6; i++) entries.push(entry());
    var folded = function() { return entries.filter(function(e) { return e.lastFolded; }).length; };
    var now = 1000;
    globalThis.performance = { now: function() { return now; } };
    for (var i = 0; i < 6; i++) gltfApplyAnimatedMorphPose([entries[i]], null, null, heavy);
    var first = folded();
    now += 20;
    for (var i = 0; i < 6; i++) gltfApplyAnimatedMorphPose([entries[i]], null, null, heavy);
    var second = folded();
    ({ first: first, second: second });
  `));
  assert.equal(r.first, 4, "four fold in the first frame");
  assert.equal(r.second, 6, "the other two fold in the next frame");
});

test("merged normals and tangents equal the unmerged ones for the body and for the gear, after a merge, a fold and a substitution", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: null });
  const r = plain(call(context, `
    morphDoc.meshes[0].extras = { targetNames: ["mass", "belly"] };
    var meta = gltfExtractScene(morphDoc, buffer, true).objects[0]._morphAnim;
    var f0 = gltfFoldAnimatedMorphStreams(meta, meta.defaults);
    var n = f0.positions.length / 3;
    var vertices = { count: n, positions: f0.positions, normals: f0.normals, tangents: f0.tangents, uvs: new Float32Array(n * 2),
      joints: new Float32Array(n * 4), weights: new Float32Array(n * 4).fill(1), indices: null, immutable: true, revision: 0 };
    var entry = { meta: meta, vertices: vertices, skinned: true, lastWeights: meta.defaults.slice() };
    function piece(count, normal, tangent) {
      var normals = new Float32Array(count * 3), tangents = new Float32Array(count * 4);
      for (var i = 0; i < count; i++) { normals.set(normal, i * 3); tangents.set(tangent, i * 4); }
      return { count: count, positions: new Float32Array(count * 3), normals: normals, uvs: new Float32Array(count * 2),
        joints: new Float32Array(count * 4), weights: new Float32Array(count * 4).fill(1), tangents: tangents, indices: null };
    }
    function parts() { return { head: Array.from(vertices.normals.slice(0, n * 3)), headT: Array.from(vertices.tangents.slice(0, n * 4)),
      tail: Array.from(vertices.normals.slice(n * 3)), tailT: Array.from(vertices.tangents.slice(n * 4)), count: vertices.count }; }
    var mask = piece(3, [0, 0, 1], [1, 0, 0, -1]), glove = piece(2, [0, 1, 0], [0, 0, 1, 1]);
    gltfMergeGear(entry, [mask]);
    var afterMerge = parts();
    gltfApplyAnimatedMorphPose([entry], null, null, { mass: 1 });
    var heavy = gltfFoldAnimatedMorphStreams(meta, [1, 0.25]);
    var afterFold = parts();
    gltfMergeGear(entry, [glove, mask]);
    var afterSwap = parts();
    gltfMergeGear(entry, []);
    var bare = parts();
    ({ n: n, base: Array.from(f0.normals), baseT: Array.from(f0.tangents), heavy: Array.from(heavy.normals), heavyT: Array.from(heavy.tangents),
       afterMerge: afterMerge, afterFold: afterFold, afterSwap: afterSwap, bare: bare });
  `));
  const r6 = (a) => a.map((v) => Math.round(v * 1e6) / 1e6);
  assert.deepEqual(r6(r.afterMerge.head), r6(r.base), "the body normals survive the merge");
  assert.deepEqual(r6(r.afterMerge.headT), r6(r.baseT), "and its tangents");
  assert.deepEqual(r.afterMerge.tail, [0, 0, 1, 0, 0, 1, 0, 0, 1], "the gear keeps its own normals");
  assert.deepEqual(r.afterMerge.tailT, [1, 0, 0, -1, 1, 0, 0, -1, 1, 0, 0, -1], "and tangent handedness");
  assert.deepEqual(r6(r.afterFold.head), r6(r.heavy), "a fold rewrites the body normals");
  assert.deepEqual(r6(r.afterFold.headT), r6(r.heavyT), "and tangents");
  assert.deepEqual(r.afterFold.tail, r.afterMerge.tail, "and leaves the gear alone");
  assert.deepEqual(r.afterSwap.tail, [0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1], "a substitution brings the new gear's normals in order");
  assert.deepEqual(r6(r.afterSwap.head), r6(r.heavy), "the body keeps its folded normals through it");
  assert.equal(r.bare.count, r.n);
  assert.deepEqual(r6(r.bare.head), r6(r.heavy), "bare again, the body normals are the folded ones");
});
