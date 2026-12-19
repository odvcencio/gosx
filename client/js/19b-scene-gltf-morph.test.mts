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

test("indexed and unindexed gear preserve the active morph through rebasing and removal", () => {
  for (const IndexArray of [Uint32Array, Uint16Array]) {
    const { context } = createLoaderContext();
    loadFixture(context, { mesh: [0.5, 0.25], node: null });
    const r = plain(call(context, `
      morphDoc.meshes[0].extras = { targetNames: ["mass", "belly"] };
      var meta = gltfExtractScene(morphDoc, buffer, true).objects[0]._morphAnim;
      var f0 = gltfFoldAnimatedMorphStreams(meta, meta.defaults);
      var n = f0.positions.length / 3;
      var bodyIndices = new ${IndexArray.name}([2, 0, 1]);
      var vertices = { count: n, positions: f0.positions, normals: f0.normals, tangents: f0.tangents, uvs: new Float32Array(n * 2).fill(0.5),
        joints: new Float32Array(n * 4), weights: new Float32Array(n * 4).fill(1), indices: bodyIndices, immutable: true, revision: 0 };
      var entry = { meta: meta, vertices: vertices, skinned: true, lastWeights: meta.defaults.slice() };
      var indexed = { count: 3, positions: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9]), normals: new Float32Array(9).fill(0.25), uvs: new Float32Array(6).fill(0.75),
        joints: new Float32Array(12).fill(2), weights: new Float32Array(12).fill(1), tangents: null, indices: new Uint16Array([2, 0, 1]) };
      var unindexed = { count: 3, positions: new Float32Array([11, 12, 13, 14, 15, 16, 17, 18, 19]), normals: new Float32Array(9), uvs: new Float32Array(6),
        joints: new Float32Array(12), weights: new Float32Array(12).fill(1), tangents: null, indices: null };
      var empty = { count: 0, positions: new Float32Array(0), normals: new Float32Array(0), uvs: new Float32Array(0),
        joints: new Float32Array(0), weights: new Float32Array(0), tangents: null, indices: null };
      var inputPositions = Array.from(indexed.positions);
      var unindexedPositions = Array.from(unindexed.positions);
      gltfMergeGear(entry, [indexed, empty, unindexed]);
      var mergedPositions = vertices.positions;
      var mergedJoints = vertices.joints;
      var merged = { count: vertices.count, indices: Array.from(vertices.indices), positions: Array.from(vertices.positions), tail: Array.from(vertices.positions.slice(n * 3)),
        tailJoints: Array.from(vertices.joints.slice(n * 4, n * 4 + 4)), tailUV: Array.from(vertices.uvs.slice(n * 2, n * 2 + 2)),
        tailTangent: Array.from(vertices.tangents.slice(n * 4, n * 4 + 4)), revision: vertices.revision, n: n, body: Array.from(f0.positions),
        bodyIndices: Array.from(bodyIndices), indexedInput: inputPositions, inputPositions: Array.from(indexed.positions), inputIndices: Array.from(indexed.indices),
        unindexedPositions: Array.from(unindexed.positions), unindexedInput: unindexedPositions };
      gltfApplyAnimatedMorphPose([entry], null, null, { mass: 1 });
      var heavy = gltfFoldAnimatedMorphStreams(meta, [1, 0.25]);
      var folded = { count: vertices.count, head: Array.from(vertices.positions.slice(0, n * 3)), tail: Array.from(vertices.positions.slice(n * 3)),
        revision: vertices.revision, want: Array.from(heavy.positions), positionsSameAfterFold: vertices.positions === mergedPositions,
        jointsSameAfterFold: vertices.joints === mergedJoints };
      gltfMergeGear(entry, []);
      var restored = { count: vertices.count, indices: Array.from(vertices.indices), positions: Array.from(vertices.positions), revision: vertices.revision };
      ({ merged: merged, folded: folded, restored: restored });
    `));
    const r6 = (a) => a.map((v) => Math.round(v * 1e6) / 1e6);
    assert.equal(r.merged.count, r.merged.n + 6);
    assert.deepEqual(r.merged.indices, [2, 0, 1, 5, 3, 4, 6, 7, 8], "indexed gear rebases and unindexed gear gets sequential indices");
    assert.deepEqual(r6(r.merged.positions.slice(0, r.merged.n * 3)), r6(r.merged.body), "the body part is untouched");
    assert.deepEqual(r.merged.tail, [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14, 15, 16, 17, 18, 19], "gear follows the body");
    assert.deepEqual(r.merged.tailJoints, [2, 2, 2, 2], "the gear keeps its own joint");
    assert.deepEqual(r.merged.tailUV, [0.75, 0.75]);
    assert.deepEqual(r.merged.tailTangent, [1, 0, 0, 1], "pieces without tangents get a default");
    assert.equal(r.merged.revision, 1);
    assert.deepEqual(r.merged.inputPositions, r.merged.indexedInput, "merging never overwrites caller position inputs");
    assert.deepEqual(r.merged.inputIndices, [2, 0, 1], "merging never overwrites caller indices");
    assert.deepEqual(r.merged.unindexedPositions, r.merged.unindexedInput);
    assert.equal(r.folded.count, r.merged.n + 6);
    assert.deepEqual(r6(r.folded.head), r6(r.folded.want), "a fold rewrites the body part");
    assert.deepEqual(r.folded.tail, r.merged.tail, "folding leaves the gear alone");
    assert.equal(r.folded.revision, 2);
    assert.equal(r.folded.positionsSameAfterFold, true);
    assert.equal(r.folded.jointsSameAfterFold, true);
    assert.equal(r.restored.count, r.merged.n);
    assert.deepEqual(r.restored.indices, r.merged.bodyIndices);
    assert.deepEqual(r6(r.restored.positions), r6(r.folded.want), "removing gear preserves the active morph");
    assert.equal(r.restored.revision, 3);
  }
});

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

test("gear merge reuses per-entry stream buffers and clears missing same-size gear attributes", () => {
  const { context } = createLoaderContext();
  const r = plain(call(context, `
    function makeEntry(base) {
      var body = { count: 1, positions: new Float32Array([base, 2, 3]), normals: new Float32Array([0, 1, 0]),
        uvs: new Float32Array([0.25, 0.5]), tangents: new Float32Array([1, 0, 0, 1]), joints: new Float32Array([1, 0, 0, 0]),
        weights: new Float32Array([1, 0, 0, 0]), indices: new Uint16Array([0]) };
      var vertices = Object.assign({ immutable: true, revision: 0 }, body);
      return { body: body, vertices: vertices, entry: { body: body, vertices: vertices, skinned: true } };
    }
    var a = makeEntry(10);
    var first = { count: 2, positions: new Float32Array([4, 5, 6, 7, 8, 9]), normals: new Float32Array(6).fill(0.5),
      uvs: new Float32Array(4).fill(0.75), tangents: new Float32Array(8).fill(0.5), joints: new Float32Array(8).fill(2),
      weights: new Float32Array(8).fill(1), colors: new Float32Array(8).fill(0.25), indices: new Uint16Array([0, 1]) };
    gltfMergeGear(a.entry, [first]);
    var posBuffer = a.vertices.positions.buffer, indexBuffer = a.vertices.indices.buffer;
    var oldPositions = a.vertices.positions, oldIndices = a.vertices.indices;
    var second = { count: 2, positions: new Float32Array([14, 15, 16, 17, 18, 19]), indices: new Uint16Array([0, 1]) };
    gltfMergeGear(a.entry, [second]);
    var sameSize = { positions: Array.from(a.vertices.positions), normals: Array.from(a.vertices.normals), uvs: Array.from(a.vertices.uvs),
      tangents: Array.from(a.vertices.tangents), joints: Array.from(a.vertices.joints), colorsAbsent: a.vertices.colors === undefined,
      freshViews: a.vertices.positions !== oldPositions && a.vertices.indices !== oldIndices,
      exactLengths: a.vertices.positions.length === 9 && a.vertices.indices.length === 3,
      sameBuffers: a.vertices.positions.buffer === posBuffer && a.vertices.indices.buffer === indexBuffer };
    var smaller = { count: 1, positions: new Float32Array([20, 21, 22]), indices: new Uint16Array([0]) };
    var oldSmallPositions = a.vertices.positions, oldSmallIndices = a.vertices.indices;
    gltfMergeGear(a.entry, [smaller]);
    var shrink = { positionsLength: a.vertices.positions.length, indicesLength: a.vertices.indices.length,
      freshViews: a.vertices.positions !== oldSmallPositions && a.vertices.indices !== oldSmallIndices,
      sameBuffers: a.vertices.positions.buffer === posBuffer && a.vertices.indices.buffer === indexBuffer };
    var b = makeEntry(100), other = { count: 2, positions: new Float32Array([104, 105, 106, 107, 108, 109]), indices: new Uint16Array([0, 1]) };
    gltfMergeGear(b.entry, [other]);
    ({ sameSize: sameSize, shrink: shrink, revision: a.vertices.revision, independent: a.vertices.positions.buffer !== b.vertices.positions.buffer,
      otherHead: Array.from(b.vertices.positions.slice(0, 3)), noAliases: a.vertices.positions !== a.body.positions && a.vertices.positions !== smaller.positions &&
        a.vertices.indices !== a.body.indices && a.vertices.indices !== first.indices && a.vertices.indices !== second.indices && a.vertices.indices !== smaller.indices });
  `));
  assert.deepEqual(r.sameSize.positions, [10, 2, 3, 14, 15, 16, 17, 18, 19]);
  assert.deepEqual(r.sameSize.normals, [0, 1, 0, 0, 1, 0, 0, 1, 0]);
  assert.deepEqual(r.sameSize.uvs, [0.25, 0.5, 0, 0, 0, 0]);
  assert.deepEqual(r.sameSize.tangents, [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]);
  assert.deepEqual(r.sameSize.joints, [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(r.sameSize.colorsAbsent, true);
  assert.equal(r.sameSize.freshViews, true);
  assert.equal(r.sameSize.exactLengths, true);
  assert.equal(r.sameSize.sameBuffers, true);
  assert.deepEqual(r.shrink, { positionsLength: 6, indicesLength: 2, freshViews: true, sameBuffers: true });
  assert.equal(r.revision, 3);
  assert.equal(r.independent, true);
  assert.deepEqual(r.otherHead, [100, 2, 3]);
  assert.equal(r.noAliases, true);
});

test("gear merge protects aliased piece views and retires oversized backing buffers", () => {
  const { context } = createLoaderContext();
  const r = plain(call(context, `
    var body = { count: 1, positions: new Float32Array([1, 2, 3]), indices: new Uint16Array([0]) };
    var vertices = Object.assign({ immutable: true, revision: 0 }, body);
    var entry = { body: body, vertices: vertices, skinned: true };
    gltfMergeGear(entry, [{ count: 2, positions: new Float32Array([4, 5, 6, 7, 8, 9]), indices: new Uint16Array([0, 1]) }]);
    var oldPositions = vertices.positions, oldIndices = vertices.indices;
    var oldPositionValues = Array.from(oldPositions), oldIndexValues = Array.from(oldIndices);
    var positionPiece = oldPositions.subarray(3, 9), indexPiece = oldIndices.subarray(1, 3);
    var positionPieceValues = Array.from(positionPiece), indexPieceValues = Array.from(indexPiece);
    gltfMergeGear(entry, [{ count: 2, positions: positionPiece, indices: indexPiece }]);
    var aliasedMerge = {
      pieceViewsUseOldBuffers: positionPiece.buffer === oldPositions.buffer && indexPiece.buffer === oldIndices.buffer,
      oldViewsUnchanged: JSON.stringify(Array.from(oldPositions)) === JSON.stringify(oldPositionValues) &&
        JSON.stringify(Array.from(oldIndices)) === JSON.stringify(oldIndexValues),
      pieceViewsUnchanged: JSON.stringify(Array.from(positionPiece)) === JSON.stringify(positionPieceValues) &&
        JSON.stringify(Array.from(indexPiece)) === JSON.stringify(indexPieceValues),
      outputBuffersDetached: vertices.positions.buffer !== positionPiece.buffer && vertices.indices.buffer !== indexPiece.buffer
    };
    gltfMergeGear(entry, [{ count: 127, positions: new Float32Array(381), indices: new Uint16Array(127) }]);
    var largePositionBuffer = vertices.positions.buffer, largeIndexBuffer = vertices.indices.buffer;
    var largeSizes = { positions: vertices.positions.length, indices: vertices.indices.length,
      positionBytes: largePositionBuffer.byteLength, indexBytes: largeIndexBuffer.byteLength };
    gltfMergeGear(entry, [{ count: 2, positions: new Float32Array([20, 21, 22, 23, 24, 25]), indices: new Uint16Array([0, 1]) }]);
    ({ aliasedMerge: aliasedMerge, largeSizes: largeSizes,
      shrunk: { positions: vertices.positions.length, indices: vertices.indices.length,
        retiredPositionBacking: vertices.positions.buffer !== largePositionBuffer,
        retiredIndexBacking: vertices.indices.buffer !== largeIndexBuffer } });
  `));
  assert.deepEqual(r.aliasedMerge, {
    pieceViewsUseOldBuffers: true,
    oldViewsUnchanged: true,
    pieceViewsUnchanged: true,
    outputBuffersDetached: true
  });
  assert.equal(r.largeSizes.positions, 384);
  assert.equal(r.largeSizes.indices, 128);
  assert.ok(r.largeSizes.positionBytes >= 1536);
  assert.ok(r.largeSizes.indexBytes >= 256);
  assert.deepEqual(r.shrunk, { positions: 9, indices: 3, retiredPositionBacking: true, retiredIndexBacking: true });
});

test("gear merge preserves indexed and non-indexed offsets across shrink, grow, and restore", () => {
  const { context } = createLoaderContext();
  const r = plain(call(context, `
    var body = { count: 2, positions: new Float32Array([1, 2, 3, 4, 5, 6]), indices: new Uint16Array([0, 1]) };
    var vertices = Object.assign({ immutable: true, revision: 0 }, body);
    var entry = { body: body, vertices: vertices, skinned: true };
    var piece = { count: 2, positions: new Float32Array(6), indices: null };
    gltfMergeGear(entry, [piece]);
    var nonindexed = Array.from(vertices.indices);
    piece = { count: 1, positions: new Float32Array(3), indices: new Uint16Array([0]) };
    gltfMergeGear(entry, [piece]);
    var shrunk = Array.from(vertices.indices);
    piece = { count: 3, positions: new Float32Array(9), indices: new Uint16Array([2, 0]) };
    gltfMergeGear(entry, [piece]);
    var grown = Array.from(vertices.indices);
    gltfMergeGear(entry, []);
    var restored = { count: vertices.count, indicesSame: vertices.indices === body.indices, positionsSame: vertices.positions === body.positions,
      indices: Array.from(vertices.indices), revision: vertices.revision };
    var plainBody = { count: 2, positions: new Float32Array(6), indices: null };
    var plainVertices = Object.assign({ immutable: true, revision: 0 }, plainBody);
    var plainEntry = { body: plainBody, vertices: plainVertices, skinned: true };
    gltfMergeGear(plainEntry, [{ count: 2, positions: new Float32Array(6), indices: new Uint16Array([1]) }]);
    ({ nonindexed: nonindexed, shrunk: shrunk, grown: grown, restored: restored, plainBodyIndices: Array.from(plainVertices.indices) });
  `));
  assert.deepEqual(r.nonindexed, [0, 1, 2, 3]);
  assert.deepEqual(r.shrunk, [0, 1, 2]);
  assert.deepEqual(r.grown, [0, 1, 4, 2]);
  assert.deepEqual(r.restored, { count: 2, indicesSame: true, positionsSame: true, indices: [0, 1], revision: 4 });
  assert.deepEqual(r.plainBodyIndices, [0, 1, 3]);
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
    var mergedPositions = vertices.positions;
    var mergedJoints = vertices.joints;
    var merged = { count: vertices.count, positions: Array.from(vertices.positions), tail: Array.from(vertices.positions.slice(n * 3)),
      tailJoints: Array.from(vertices.joints.slice(n * 4, n * 4 + 4)), tailUV: Array.from(vertices.uvs.slice(n * 2, n * 2 + 2)),
      tailTangent: Array.from(vertices.tangents.slice(n * 4, n * 4 + 4)), revision: vertices.revision, n: n, body: Array.from(f0.positions) };
    gltfApplyAnimatedMorphPose([entry], null, null, { mass: 1 });
    var heavy = gltfFoldAnimatedMorphStreams(meta, [1, 0.25]);
    var folded = { count: vertices.count, head: Array.from(vertices.positions.slice(0, n * 3)), tail: Array.from(vertices.positions.slice(n * 3)),
      revision: vertices.revision, want: Array.from(heavy.positions), positionsSameAfterFold: vertices.positions === mergedPositions,
      jointsSameAfterFold: vertices.joints === mergedJoints };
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
  assert.equal(r.folded.positionsSameAfterFold, true, "a fold keeps the merged positions array");
  assert.equal(r.folded.jointsSameAfterFold, true, "a fold keeps the merged joints array");
  assert.equal(r.restored.count, r.merged.n, "no gear leaves the body alone");
  assert.deepEqual(r6(r.restored.positions), r6(r.folded.want));
  assert.equal(r.restored.revision, 3);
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

test("a shared morph meta folds two merged skinned entries without touching gear or old bare buffers", () => {
  const { context } = createLoaderContext();
  loadFixture(context, { mesh: [0.5, 0.25], node: null });
  const r = plain(call(context, `
    morphDoc.meshes[0].extras = { targetNames: ["mass", "belly"] };
    var meta = gltfExtractScene(morphDoc, buffer, true).objects[0]._morphAnim;
    meta.baseTangents = null;
    var initialA = gltfFoldAnimatedMorphStreams(meta, meta.defaults);
    var initialB = gltfFoldAnimatedMorphStreams(meta, meta.defaults);
    var probeA = gltfFoldAnimatedMorphStreams(meta, meta.defaults);
    var probeB = gltfFoldAnimatedMorphStreams(meta, meta.defaults);
    var n = initialA.positions.length / 3;
    function entryFor(folded) {
      var vertices = { count: n, positions: folded.positions, normals: folded.normals, tangents: folded.tangents,
        uvs: new Float32Array(n * 2).fill(0.5), joints: new Float32Array(n * 4), weights: new Float32Array(n * 4).fill(1),
        indices: null, immutable: true, revision: 0 };
      return { meta: meta, vertices: vertices, skinned: true, lastWeights: meta.defaults.slice() };
    }
    function gear(offset) {
      return { count: 3, positions: new Float32Array([1 + offset, 2, 3, 4 + offset, 5, 6, 7 + offset, 8, 9]),
        normals: new Float32Array(9).fill(0.25), uvs: new Float32Array(6).fill(0.75), joints: new Float32Array(12).fill(2 + offset),
        weights: new Float32Array(12).fill(1), tangents: null, indices: null };
    }
    var entryA = entryFor(initialA), entryB = entryFor(initialB);
    var pieceA = gear(0), pieceB = gear(20);
    gltfMergeGear(entryA, [pieceA]);
    gltfMergeGear(entryB, [pieceB]);
    var verticesA = entryA.vertices, verticesB = entryB.vertices;
    var positionsBacking = verticesA.positions, normalsBacking = verticesA.normals, tangentsBacking = verticesA.tangents;
    var otherBefore = { positions: Array.from(verticesB.positions), normals: Array.from(verticesB.normals), tangents: Array.from(verticesB.tangents),
      positionBacking: verticesB.positions, normalBacking: verticesB.normals, tangentBacking: verticesB.tangents };
    gltfApplyAnimatedMorphPose([entryA], null, null, { mass: 0.5 });
    gltfApplyAnimatedMorphPose([entryA], null, null, { mass: 1 });
    var expected = gltfFoldAnimatedMorphStreams(meta, [1, 0.25]);
    var afterSecond = { headPositions: Array.from(verticesA.positions.slice(0, n * 3)),
      headNormals: Array.from(verticesA.normals.slice(0, n * 3)), headTangents: Array.from(verticesA.tangents.slice(0, n * 4)),
      tailPositions: Array.from(verticesA.positions.slice(n * 3)), tailNormals: Array.from(verticesA.normals.slice(n * 3)),
      tailTangents: Array.from(verticesA.tangents.slice(n * 4)), samePositions: verticesA.positions === positionsBacking,
      sameNormals: verticesA.normals === normalsBacking, sameTangents: verticesA.tangents === tangentsBacking,
      expectedPositions: Array.from(expected.positions), expectedNormals: Array.from(expected.normals), expectedTangents: Array.from(expected.tangents),
      otherUnchanged: verticesB.positions === otherBefore.positionBacking && verticesB.normals === otherBefore.normalBacking &&
        verticesB.tangents === otherBefore.tangentBacking && JSON.stringify(Array.from(verticesB.positions)) === JSON.stringify(otherBefore.positions) &&
        JSON.stringify(Array.from(verticesB.normals)) === JSON.stringify(otherBefore.normals) &&
        JSON.stringify(Array.from(verticesB.tangents)) === JSON.stringify(otherBefore.tangents) };
    gltfMergeGear(entryA, []);
    var barePositions = verticesA.positions, bareNormals = verticesA.normals, bareTangents = verticesA.tangents;
    var bareSnapshot = { positions: Array.from(barePositions), normals: Array.from(bareNormals), tangents: Array.from(bareTangents) };
    gltfMergeGear(entryA, [pieceA]);
    gltfApplyAnimatedMorphPose([entryA], null, null, { mass: 0.75 });
    var bareUnchanged = JSON.stringify(Array.from(barePositions)) === JSON.stringify(bareSnapshot.positions) &&
      JSON.stringify(Array.from(bareNormals)) === JSON.stringify(bareSnapshot.normals) &&
      JSON.stringify(Array.from(bareTangents)) === JSON.stringify(bareSnapshot.tangents);
    ({ n: n, tailA: afterSecond.tailPositions, tailNormals: afterSecond.tailNormals, tailTangents: afterSecond.tailTangents,
      afterSecond: afterSecond, bareUnchanged: bareUnchanged,
      probeNoAlias: probeA.positions !== probeB.positions && probeA.positions.buffer !== probeB.positions.buffer &&
        probeA.normals !== probeB.normals && probeA.normals.buffer !== probeB.normals.buffer &&
        probeA.tangents !== probeB.tangents && probeA.tangents.buffer !== probeB.tangents.buffer,
      tailWant: Array.from(pieceA.positions), tailNormalWant: Array.from(pieceA.normals),
      tailTangentWant: [1, 0, 0, 1], otherTail: Array.from(otherBefore.positions.slice(n * 3)),
      otherTailWant: Array.from(pieceB.positions) });
  `));
  const r6 = (a) => a.map((v) => Math.round(v * 1e6) / 1e6);
  assert.deepEqual(r6(r.afterSecond.headPositions), r6(r.afterSecond.expectedPositions), "the second weight fold rewrites the body positions");
  assert.deepEqual(r6(r.afterSecond.headNormals), r6(r.afterSecond.expectedNormals), "body normals follow the shared morph meta");
  assert.deepEqual(r6(r.afterSecond.headTangents), r6(r.afterSecond.expectedTangents), "generated body tangents follow the fold");
  assert.deepEqual(r.afterSecond.tailPositions, r.tailWant, "the first actor's gear stays after its body");
  assert.deepEqual(r.afterSecond.tailNormals, new Array(9).fill(0.25));
  assert.deepEqual(r.afterSecond.tailTangents, [1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], "gear without tangents keeps the generated default");
  assert.equal(r.afterSecond.samePositions, true);
  assert.equal(r.afterSecond.sameNormals, true);
  assert.equal(r.afterSecond.sameTangents, true, "generated tangents retain their merged backing through the second true fold");
  assert.equal(r.afterSecond.otherUnchanged, true, "folding one actor leaves the other actor unchanged");
  assert.deepEqual(r.otherTail, r.otherTailWant, "the other actor's distinct gear remains in place");
  assert.equal(r.bareUnchanged, true, "re-equipping and folding does not mutate the old bare buffers");
  assert.equal(r.probeNoAlias, true, "standalone folds return independent position, normal and tangent buffers");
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
