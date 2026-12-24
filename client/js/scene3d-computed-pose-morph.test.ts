var test = require("node:test");
var assert: typeof import("node:assert/strict") = require("node:assert/strict");
var vm = require("node:vm");

var { readSceneMountSrc } = require("./runtime-test-harness.ts");
var { readSceneRendererBackendSrc } = require("./scene3d-renderer-source-set.ts");

// readSceneMountSrc joins every governed mount source (including the
// WebGL mount authority that owns computed-pose morphing);
// readSceneRendererBackendSrc("webgpu") joins the governed WebGPU renderer
// sources. Both are the shared test-harness helpers other renderer unit
// tests already use to read source text (see runtime-test-harness.ts and
// scene3d-renderer-source-set.ts).
var mountSrc = readSceneMountSrc();
var webgpuSrc = readSceneRendererBackendSrc("webgpu");

type Context = import("node:vm").Context;
interface Direction { x: number; y: number; z: number; w?: number }
type PoseMesh = { count: number; positions: Float32Array; uvs: Float32Array };
interface PoseStreams { normals?: Float32Array; tangents?: Float32Array }
interface ComputedMorph extends Record<`${"source" | "target"}${"Normals" | "Tangents"}`, Float32Array | null> {
  sourcePositions: Float32Array; targetPositions: Float32Array; _testSentinel?: string;
}
interface PosedObject { vertices: Omit<PoseMesh, "count">; computedMorph?: ComputedMorph; _computedPoseLocalPositions?: Float32Array }
// Returns the number of blended vertices. A call that blends nothing sets no computedMorph.
type ApplyMorph = (
  object: PosedObject, source: PoseMesh & PoseStreams, target: PoseMesh & PoseStreams, model: object, amount: number,
) => number;

interface TrackedBuffer { size: number; usage?: number; destroyed?: boolean; destroy(): void }
interface MorphRecord { output: TrackedBuffer; bindGroup: object | null }
interface WebGPUSandbox {
  device: object | null; meshState: object; pointsEntryGPUBuffers: Set<TrackedBuffer>;
  wgpuCreateTrackedBuffer(meshState: object, device: object | null, usage: number, bytes: number): TrackedBuffer;
  webGPUComputedMorphEnsureOutputBuffer(
    meshState: object, device: object | null, record: MorphRecord, slot: "output", count: number, components: number,
  ): TrackedBuffer;
}

function extractFn(source: string, name: string) {
  var start = source.indexOf("function " + name + "(");
  assert.ok(start >= 0, "missing " + name);
  var depth = 0;
  for (var i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (!depth) return source.slice(start, i + 1);
    }
  }
  throw new Error("unbalanced braces in " + name);
}

var fnNames = [
  "sceneComputedPoseFloat32Array",
  "sceneComputedPoseBlendArray",
  "sceneComputedPosePriorArray",
  "sceneComputedPoseApplyObjectMorph",
];

function makeSandbox() {
  var sandbox: Context = {
    sceneNumber: function (value: unknown, fallback: number) {
      var n = typeof value === "number" ? value : Number(value);
      return Number.isFinite(n) ? n : fallback;
    },
    sceneModelTransformMatrix: function () {
      return null;
    },
    sceneAffineDeterminant: function () {
      return 1;
    },
    sceneModelTransformMeshFloats: function (array: Float32Array, tupleSize: 3 | 4, fn: (x: number, y: number, z: number, w?: number) => Required<Direction>) {
      var out = new Float32Array(array.length);
      for (var i = 0; i + tupleSize - 1 < array.length; i += tupleSize) {
        var result = fn(array[i], array[i + 1], array[i + 2], tupleSize === 4 ? array[i + 3] : undefined);
        out[i] = result.x;
        out[i + 1] = result.y;
        out[i + 2] = result.z;
        if (tupleSize === 4) out[i + 3] = result.w;
      }
      return out;
    },
    sceneModelTransform: function (v: Direction) {
      return { x: v.x, y: v.y, z: v.z };
    },
    sceneNormalizeDirection: function (v: Direction) {
      var len = Math.hypot(v.x, v.y, v.z);
      if (len < 0.000001) return { x: 0, y: 0, z: 0 };
      return { x: v.x / len, y: v.y / len, z: v.z / len };
    },
    sceneObjectTransformNormal: function (model: object, v: Direction) {
      return { x: v.x, y: v.y, z: v.z };
    },
    sceneModelTransformTangents: function (tangents: Float32Array) {
      return new Float32Array(tangents);
    },
    sceneCloneModelMeshIndices: function (indices?: Uint32Array | null) {
      return indices || null;
    },
    sceneApplyModelObjectHiddenState: function () {},
  };
  var code = fnNames.map(function (name) {
    return extractFn(mountSrc, name);
  }).join("\n");
  vm.runInNewContext(code, sandbox);
  return sandbox;
}

function makeLocal(y: number): PoseMesh;
function makeLocal<Streams extends PoseStreams>(y: number, extras: Streams): PoseMesh & Streams;
function makeLocal(y: number, extras?: Record<string, Float32Array>) {
  var local: Record<string, number | Float32Array> = {
    count: 1,
    positions: new Float32Array([0.1, y, 0.2]),
    uvs: new Float32Array([0, 0]),
  };
  if (extras) {
    for (var key in extras) local[key] = extras[key];
  }
  return local;
}

test("computed pose morph: CPU blend, prior copy semantics, and computedMorph identity", function () {
  var sandbox = makeSandbox();
  var apply: ApplyMorph = sandbox.sceneComputedPoseApplyObjectMorph;
  var model = { id: "model" };
  var object: PosedObject = {
    vertices: {
      positions: new Float32Array([0.1, 0.075, 0.2]),
      uvs: new Float32Array([0, 0]),
    },
  };
  var source = makeLocal(0.075);
  var target = makeLocal(0.375);

  apply(object, source, target, model, 0.5);
  assert.ok(Math.abs(object.vertices.positions[1] - 0.225) < 1e-6);
  assert.ok(Math.abs(object.computedMorph!.targetPositions[1] - 0.375) < 1e-6);
  // sourcePositions reflects the pose PRIOR to this event's blend, not the
  // in-place cache the blend just mutated (the repeated-blend bug).
  assert.ok(Math.abs(object.computedMorph!.sourcePositions[1] - 0.075) < 1e-6);
  // sourcePositions is an independent copy, not aliased to the in-place cache.
  assert.notEqual(object.computedMorph!.sourcePositions, object._computedPoseLocalPositions);

  var morphIdentity = object.computedMorph!;
  morphIdentity._testSentinel = "retained";

  apply(object, source, target, model, 0.5);
  assert.equal(object.computedMorph, morphIdentity, "computedMorph object identity retained across events");
  assert.equal(object.computedMorph!._testSentinel, "retained", "private cache fields survive reapplication");
  assert.ok(Math.abs(object.vertices.positions[1] - 0.3) < 1e-6);
  // On the second event, sourcePositions must reflect the pose after the
  // first event's blend (0.225), not the original source (0.075) and not the
  // post-second-blend value (0.3).
  assert.ok(Math.abs(object.computedMorph!.sourcePositions[1] - 0.225) < 1e-6);
  assert.ok(Math.abs(object.computedMorph!.targetPositions[1] - 0.375) < 1e-6);
});

test("computed pose morph: missing target normals/tangents fall back to authored source, with prior semantics", function () {
  var sandbox = makeSandbox();
  var apply: ApplyMorph = sandbox.sceneComputedPoseApplyObjectMorph;
  var model = { id: "model" };
  var object: PosedObject = {
    vertices: {
      positions: new Float32Array([0.1, 0.075, 0.2]),
      uvs: new Float32Array([0, 0]),
    },
  };
  var source = makeLocal(0.075, {
    normals: new Float32Array([0, 1, 0]),
    tangents: new Float32Array([1, 0, 0, 1]),
  });
  var target = makeLocal(0.375);

  apply(object, source, target, model, 0.5);
  assert.ok(object.computedMorph!.sourceNormals, "source normals published");
  assert.ok(object.computedMorph!.targetNormals, "target normals fall back to source");
  assert.deepEqual(Array.from(object.computedMorph!.targetNormals), Array.from(source.normals));
  assert.ok(object.computedMorph!.sourceTangents, "source tangents published");
  assert.ok(object.computedMorph!.targetTangents, "target tangents fall back to source");
  assert.deepEqual(Array.from(object.computedMorph!.targetTangents), Array.from(source.tangents));
});

test("computed pose morph: absent source attributes publish null", function () {
  var sandbox = makeSandbox();
  var apply: ApplyMorph = sandbox.sceneComputedPoseApplyObjectMorph;
  var model = { id: "model" };
  var object: PosedObject = {
    vertices: {
      positions: new Float32Array([0.1, 0.075, 0.2]),
      uvs: new Float32Array([0, 0]),
    },
  };
  var source = makeLocal(0.075);
  var target = makeLocal(0.375);

  apply(object, source, target, model, 0.5);
  assert.equal(object.computedMorph!.sourceNormals, null);
  assert.equal(object.computedMorph!.targetNormals, null);
  assert.equal(object.computedMorph!.sourceTangents, null);
  assert.equal(object.computedMorph!.targetTangents, null);
});

test("webgpu morph shader: tangent-w line uses mix with no select", function () {
  var start = webgpuSrc.indexOf("var SCENE_COMPUTED_MORPH_SOURCE");
  assert.ok(start >= 0, "missing SCENE_COMPUTED_MORPH_SOURCE");
  var end = webgpuSrc.indexOf("].join(\"\\n\")", start);
  assert.ok(end > start, "unterminated shader array");
  var block = webgpuSrc.slice(start, end);
  var line = block
    .split("\n")
    .map(function (l) { return l.replace(/^\s*"|",?\s*$/g, "").trim(); })
    .find(function (l) { return l.indexOf("outTangents[t + 3u]") >= 0; });
  assert.ok(line, "missing tangent-w output line");
  assert.equal(
    line,
    "outTangents[t + 3u] = mix(sourcePacked[packed + 9u], targetPacked[packed + 9u], a) * an.w;"
  );
  assert.equal(line.indexOf("select"), -1, "tangent-w line must not use select");
});

function makeWebGPUSandbox(): WebGPUSandbox {
  var tracked = new Set<TrackedBuffer>();
  var sandbox: Context = {
    sceneNumber: function (value: unknown, fallback: number) {
      var n = typeof value === "number" ? value : Number(value);
      return Number.isFinite(n) ? n : fallback;
    },
    wgpuTrackedBufferSize: function (buffer: TrackedBuffer | null) {
      return buffer && typeof buffer.size === "number" ? buffer.size : 0;
    },
    wgpuCreateTrackedBuffer: function (meshState: object, device: object | null, usage: number, bytes: number) {
      return {
        usage: usage,
        size: bytes,
        destroyed: false,
        destroy: function () {
          this.destroyed = true;
        },
      };
    },
    GPUBufferUsage: {
      STORAGE: 128,
      VERTEX: 32,
      COPY_DST: 8,
    },
    device: null,
    meshState: { pointsEntryGPUBuffers: tracked },
    pointsEntryGPUBuffers: tracked,
  };
  vm.runInNewContext(extractFn(webgpuSrc, "webGPUComputedMorphEnsureOutputBuffer"), sandbox);
  return sandbox as WebGPUSandbox;
}

test("webgpu computed morph ensure output buffer: staleness, reuse, and undersized replacement", function () {
  var expectedUsage = 128 | 32 | 8;

  // (1) Same-size buffer absent from the renderer's tracked set is treated as
  // stale from a dead device: NOT destroyed again, bindGroup invalidated, and
  // replaced with a fresh tracked buffer.
  var sb = makeWebGPUSandbox();
  var staleBuffer = { size: 16, destroyCount: 0, destroy: function () { this.destroyCount++; } };
  var record: MorphRecord = { output: staleBuffer, bindGroup: { label: "dead-device-group" } };
  var buffer = sb.wgpuCreateTrackedBuffer(sb.meshState, sb.device, expectedUsage, 16);
  sb.pointsEntryGPUBuffers.add(buffer);
  sb.wgpuCreateTrackedBuffer = function (meshState, device, usage, bytes) {
    assert.equal(usage, expectedUsage, "replacement uses STORAGE | VERTEX | COPY_DST usage");
    assert.equal(bytes, 16, "replacement sized for count/components");
    return buffer;
  };
  var result = sb.webGPUComputedMorphEnsureOutputBuffer(sb.meshState, sb.device, record, "output", 1, 4);
  assert.equal(record.output, buffer, "stale buffer replaced and tracked via record[slot]");
  assert.equal(result, buffer, "returns the fresh buffer");
  assert.equal(record.bindGroup, null, "bindGroup invalidated on stale buffer");
  assert.equal(staleBuffer.destroyCount, 0, "stale buffer must not be destroyed again");
  assert.equal(sb.pointsEntryGPUBuffers.has(staleBuffer), false, "stale buffer never in live set");

  // (2) Adequate buffer already present in the tracked set is reused with no
  // allocation or destruction.
  sb = makeWebGPUSandbox();
  var reusable = sb.wgpuCreateTrackedBuffer(sb.meshState, sb.device, expectedUsage, 16);
  sb.pointsEntryGPUBuffers.add(reusable);
  var destroyCalls = 0;
  reusable.destroy = function () { destroyCalls++; };
  record = { output: reusable, bindGroup: { label: "live" } };
  var created = 0;
  sb.wgpuCreateTrackedBuffer = function () {
    created++;
    throw new Error("must not allocate when adequate live buffer exists");
  };
  result = sb.webGPUComputedMorphEnsureOutputBuffer(sb.meshState, sb.device, record, "output", 1, 4);
  assert.equal(result, reusable, "live adequate buffer reused");
  assert.equal(record.output, reusable);
  assert.equal(created, 0, "no allocation on reuse path");
  assert.equal(destroyCalls, 0, "no destruction on reuse path");
  assert.ok(sb.pointsEntryGPUBuffers.has(reusable), "reused buffer remains tracked");

  // (3) Undersized live buffer is removed from the set, destroyed once, and
  // replaced with a properly sized tracked buffer.
  sb = makeWebGPUSandbox();
  var undersized = sb.wgpuCreateTrackedBuffer(sb.meshState, sb.device, expectedUsage, 4);
  sb.pointsEntryGPUBuffers.add(undersized);
  var destroyed = 0;
  undersized.destroy = function () { destroyed++; };
  record = { output: undersized, bindGroup: { label: "old" } };
  var replacement = sb.wgpuCreateTrackedBuffer(sb.meshState, sb.device, expectedUsage, 16);
  sb.pointsEntryGPUBuffers.add(replacement);
  sb.wgpuCreateTrackedBuffer = function (meshState, device, usage, bytes) {
    assert.equal(usage, expectedUsage);
    assert.equal(bytes, 16, "replacement sized for larger count");
    return replacement;
  };
  result = sb.webGPUComputedMorphEnsureOutputBuffer(sb.meshState, sb.device, record, "output", 1, 4);
  assert.equal(result, replacement, "returns replacement buffer");
  assert.equal(record.output, replacement, "record tracks replacement");
  assert.equal(destroyed, 1, "undersized live buffer destroyed exactly once");
  assert.equal(record.bindGroup, null, "old bindGroup invalidated after replacement");
  assert.equal(sb.pointsEntryGPUBuffers.has(undersized), false, "undersized buffer removed from set");
  assert.ok(sb.pointsEntryGPUBuffers.has(replacement), "replacement buffer tracked in set");
});
