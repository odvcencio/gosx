// Animation mixer tests (19a-scene-animation.js) — keyframe channel widths.
//
// The mixer used to assume every non-rotation channel held three values. A glTF
// morph "weights" channel holds one value per morph target, so the mixer read
// past the keyframe and mixed the wrong numbers. These tests pin the width
// resolution and the interpolation at each width.
//
// Later tests also pin the browser-facing WASM transport (wasmClipJSON /
// wasmDecodePose): the weightCount clip-JSON key and the packed scalar weight
// records decoded alongside TRS writes.
//
// The fragment declares plain top-level functions, so running it in a VM
// context publishes them as context globals. 11-scene-math.ts supplies the
// shared scratch buffers and the matrix helpers the fragment expects.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const { readSceneMountWebGLSource } = createRequire(import.meta.url)('./scene3d-test-source.ts');

const ts = createRequire(new URL("../runtime/package.json", import.meta.url))("typescript");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(__dirname, "bootstrap-src");

type Context = import("node:vm").Context;

function readSource(name: string) {
  if (name.endsWith("mount-webgl.ts")) return readSceneMountWebGLSource();
  return fs.readFileSync(name.startsWith("../") ? path.join(__dirname, name) : path.join(srcDir, name), "utf8");
}

function createMixerContext() {
  const sandbox: Context = {
    __gosx_scene3d_api: {},
    console: { warn: () => {}, error: () => {}, log: () => {} },
    Math,
    JSON,
    Number,
    Object,
    Array,
    Map,
    Set,
    Float32Array,
    Float64Array,
    isFinite,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(readSource("11-scene-math.ts"), context, { filename: "11-scene-math.ts" });
  vm.runInContext(ts.transpileModule(readSource("../runtime/scene3d/animation.ts"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context, { filename: "animation.ts" });
  return { context, sandbox };
}

function run(context: Context, expression: string) {
  return JSON.parse(JSON.stringify(vm.runInContext(expression, context)));
}

test("cloned five-weight channel preserves componentCount and owns buffer copies", () => {
  const { context } = createMixerContext();
  vm.runInContext(readSource("10-runtime-scene-utils.ts"), context);
  vm.runInContext(ts.transpileModule(readSource("../runtime/scene3d/mount-webgl.ts"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
  const out = run(context, `(() => {
    const times = new Float32Array([0, 1]);
    const values = new Float32Array(10);
    const channel = { targetID: 3, property: "weights", componentCount: 5, times, values };
    const copy = sceneCloneModelAnimations([{ name: "w5", duration: 2, channels: [channel] }])[0].channels[0];
    return { count: copy.componentCount, len: copy.values.length, sharedTimes: copy.times === times, sharedValues: copy.values === values };
  })()`);
  assert.equal(out.count, 5);
  assert.equal(out.len, 10);
  assert.equal(out.sharedTimes, false);
  assert.equal(out.sharedValues, false);
});

test("sceneAnimChannelWidth reads the declared component count", () => {
  const { context } = createMixerContext();
  assert.equal(vm.runInContext(`sceneAnimChannelWidth({ property: "weights", componentCount: 7 })`, context), 7);
});

test("sceneAnimChannelWidth falls back to the TRS widths", () => {
  const { context } = createMixerContext();
  assert.equal(vm.runInContext(`sceneAnimChannelWidth({ property: "rotation" })`, context), 4);
  assert.equal(vm.runInContext(`sceneAnimChannelWidth({ property: "translation" })`, context), 3);
  assert.equal(vm.runInContext(`sceneAnimChannelWidth({ property: "scale" })`, context), 3);
});

test("a translation channel still interpolates three values", () => {
  const { context } = createMixerContext();
  const value = run(context, `
    var channel = {
      property: "translation",
      componentCount: 3,
      times: new Float32Array([0, 1]),
      values: new Float32Array([0, 0, 0, 2, 4, 6]),
      interpolation: "LINEAR"
    };
    Array.from(sceneAnimInterpolateChannel(channel, 0.5)).slice(0, 3);
  `);
  assert.deepEqual(value, [1, 2, 3]);
});

test("a morph weights channel interpolates every target weight", () => {
  const { context } = createMixerContext();
  const value = run(context, `
    var channel = {
      property: "weights",
      componentCount: 5,
      times: new Float32Array([0, 1]),
      values: new Float32Array([0, 0, 0, 0, 0, 1, 0.5, 0.25, 0.125, 0]),
      interpolation: "LINEAR"
    };
    Array.from(sceneAnimInterpolateChannel(channel, 0.5));
  `);
  assert.deepEqual(value, [0.5, 0.25, 0.125, 0.0625, 0]);
});

test("a morph weights channel clamps before the first and after the last key", () => {
  const { context } = createMixerContext();
  const before = run(context, `
    var channel = {
      property: "weights",
      componentCount: 4,
      times: new Float32Array([1, 2]),
      values: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]),
      interpolation: "LINEAR"
    };
    Array.from(sceneAnimInterpolateChannel(channel, 0));
  `);
  assert.deepEqual(before, [1, 2, 3, 4]);

  const after = run(context, `
    var channel = {
      property: "weights",
      componentCount: 4,
      times: new Float32Array([1, 2]),
      values: new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]),
      interpolation: "LINEAR"
    };
    Array.from(sceneAnimInterpolateChannel(channel, 9));
  `);
  assert.deepEqual(after, [5, 6, 7, 8]);
});

test("a wide channel reuses one cached scratch buffer per channel", () => {
  const { context } = createMixerContext();
  const sameBuffer = vm.runInContext(`
    var channel = {
      property: "weights",
      componentCount: 6,
      times: new Float32Array([0, 1]),
      values: new Float32Array(12),
      interpolation: "LINEAR"
    };
    var first = sceneAnimInterpolateChannel(channel, 0.25);
    var second = sceneAnimInterpolateChannel(channel, 0.75);
    first === second && first.length === 6;
  `, context);
  assert.equal(sameBuffer, true);
});

test("the mixer blends a weights channel at its true width", () => {
  const { context } = createMixerContext();
  const applied = run(context, `
    var mixer = createSceneAnimationMixer();
    mixer.addClip("blink", {
      duration: 1,
      channels: [{
        targetID: 3,
        property: "weights",
        componentCount: 4,
        times: new Float32Array([0, 1]),
        values: new Float32Array([0, 0, 0, 0, 1, 1, 1, 1]),
        interpolation: "LINEAR"
      }]
    });
    mixer.play("blink", { fadeIn: 0, loop: false, weight: 1 });
    var seen = [];
    mixer.update(0.5, function(targetID, property, value) {
      seen.push({ targetID: targetID, property: property, value: value.slice() });
    });
    seen;
  `);
  assert.equal(applied.length, 1);
  assert.equal(applied[0].targetID, 3);
  assert.equal(applied[0].property, "weights");
  assert.deepEqual(applied[0].value, [0.5, 0.5, 0.5, 0.5]);
});

test("wide morph channels deliver independent arrays without iterating typed scratch", () => {
  const { context } = createMixerContext();
  const result = run(context, `(() => {
    const mixer = createSceneAnimationMixer();
    // Count iterator starts instead of enforcing a machine-specific time budget.
    let iterations = 0;
    const channels = Array.from({ length: 60 }, (_, targetID) => {
      const channel = { targetID, property: "weights", componentCount: 8,
        times: [0, 1], values: new Float32Array(16).fill(1, 8) };
      const scratch = sceneAnimChannelScratch(channel, 8);
      scratch[Symbol.iterator] = function () { iterations++; return this.values(); };
      return channel;
    });
    mixer.addClip("morph", { duration: 1, channels });
    mixer.play("morph", { fadeIn: 0 });
    const samples = [];
    const collect = (_, property, value) => samples.push(value);
    mixer.update(0.25, collect);
    mixer.update(0.5, collect);
    return { iterations, unique: new Set(samples).size, plain: samples.every(Array.isArray),
      first: samples[0], last: samples.at(-1) };
  })()`);
  assert.equal(result.unique, 120);
  assert.equal(result.plain, true);
  assert.deepEqual(result.first, Array(8).fill(0.25));
  assert.deepEqual(result.last, Array(8).fill(0.75));
  assert.equal(result.iterations, 0);
});

test("a rotation channel still slerps four values", () => {
  const { context } = createMixerContext();
  const value = run(context, `
    var channel = {
      property: "rotation",
      componentCount: 4,
      times: new Float32Array([0, 1]),
      values: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1]),
      interpolation: "LINEAR"
    };
    Array.from(sceneAnimInterpolateChannel(channel, 0.5));
  `);
  assert.deepEqual(value, [0, 0, 0, 1]);
});

test("quaternion interpolation preserves shortest paths and permits either input as output", () => {
  const { context } = createMixerContext();
  const cases = [
    { a: [0, 0, 0, 1], b: [0, 0, 1, 0], t: 0.5, expected: [0, 0, Math.SQRT1_2, Math.SQRT1_2] },
    { a: [0, 0, 0, 1], b: [0, 0, 0, -1], t: 0.5, expected: [0, 0, 0, 1] },
    { a: [0, 0, 0, 1], b: [0, 0, Math.sin(0.01), Math.cos(0.01)], t: 0.5, expected: [0, 0, Math.sin(0.005), Math.cos(0.005)] },
    { a: [0, 0, 0, 1], b: [1, 0, 0, 0], t: 0, expected: [0, 0, 0, 1] },
    { a: [0, 0, 0, 1], b: [1, 0, 0, 0], t: 1, expected: [1, 0, 0, 0] },
  ];
  for (const { a, b, t, expected } of cases) {
    for (const output of ["new Array(4)", "a", "b"]) {
      const actual = run(context, `(() => {
        const a = ${JSON.stringify(a)}, b = ${JSON.stringify(b)}, out = ${output};
        return { same: sceneAnimSlerpQuatInto(out, a, b, ${t}) === out, value: out };
      })()`);
      assert.equal(actual.same, true);
      actual.value.forEach((value: number, index: number) => assert.ok(Math.abs(value - expected[index]) < 1e-12));
    }
  }
});

test("weighted clip blending reuses its owned result and preserves incoming samples", () => {
  const { context } = createMixerContext();
  for (const property of ["rotation", "weights"]) {
    const result = run(context, `(() => {
      const owned = ${property === "rotation" ? "[0, 0, 0, 1]" : "[0, 1, 2, 3, 4]"};
      const incoming = ${property === "rotation" ? "[0, 0, 1, 0]" : "[2, 3, 4, 5, 6]"};
      const before = incoming.slice();
      const existing = { value: owned, totalWeight: 1 };
      sceneAnimBlendValue(existing, incoming, 1, ${JSON.stringify(property)});
      return { same: existing.value === owned, value: owned, totalWeight: existing.totalWeight, incoming, before };
    })()`);
    assert.equal(result.same, true);
    assert.equal(result.totalWeight, 2);
    assert.deepEqual(result.incoming, result.before);
    const expected = property === "rotation" ? [0, 0, Math.SQRT1_2, Math.SQRT1_2] : [1, 2, 3, 4, 5];
    result.value.forEach((value: number, index: number) => assert.ok(Math.abs(value - expected[index]) < 1e-12));
  }
});

// ---------------------------------------------------------------------------
// WASM transport (wasmClipJSON / wasmDecodePose)
// ---------------------------------------------------------------------------

test("wasmClipJSON forwards the declared width as weightCount for weights channels", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    var clip = {
      name: "blink5",
      duration: 2.5,
      channels: [
        {
          targetID: 6,
          property: "weights",
          componentCount: 5,
          interpolation: "CUBICSPLINE",
          times: new Float32Array([0, 1]),
          values: new Float32Array([
            0, 0, 0, 0, 0,   0.5, 0.25, -0.5, 0.75, 1,   0, 0, 0, 0, 0,
            0, 0, 0, 0, 0,  -0.5, 0.75, 0.25, 1, 0.5,   0, 0, 0, 0, 0
          ])
        },
        {
          targetNode: 6,
          property: "translation",
          interpolation: "LINEAR",
          times: new Float32Array([0, 1]),
          values: new Float32Array([0, 0, 0, 1, 2, 3])
        }
      ]
    };
    var json = JSON.parse(__gosx_scene3d_animation_api.wasmClipJSON(clip));
    return {
      duration: json.duration,
      channelCount: json.channels.length,
      weights: {
        node: json.channels[0].node,
        property: json.channels[0].property,
        interpolation: json.channels[0].interpolation,
        weightCount: json.channels[0].weightCount === undefined ? "absent" : json.channels[0].weightCount,
        times: json.channels[0].times,
        values: json.channels[0].values
      },
      trs: {
        node: json.channels[1].node,
        property: json.channels[1].property,
        weightCount: json.channels[1].weightCount === undefined ? "absent" : json.channels[1].weightCount,
        values: json.channels[1].values
      }
    };
  })()`);
  assert.equal(out.duration, 2.5);
  assert.equal(out.channelCount, 2);
  assert.equal(out.weights.node, 6);
  assert.equal(out.weights.property, "weights");
  assert.equal(out.weights.interpolation, "CUBICSPLINE");
  assert.equal(out.weights.weightCount, 5);
  assert.deepEqual(out.weights.times, [0, 1]);
  assert.deepEqual(out.weights.values, [
    0, 0, 0, 0, 0,   0.5, 0.25, -0.5, 0.75, 1,   0, 0, 0, 0, 0,
    0, 0, 0, 0, 0,  -0.5, 0.75, 0.25, 1, 0.5,   0, 0, 0, 0, 0
  ]);
  assert.equal(out.trs.node, 6);
  assert.equal(out.trs.property, "translation");
  assert.equal(out.trs.weightCount, "absent");
  assert.deepEqual(out.trs.values, [0, 0, 0, 1, 2, 3]);
});

test("wasmClipJSON omits weightCount when the width is missing or invalid and never mutates the clip", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    var times = new Float32Array([0, 1]);
    var values = new Float32Array([0, 0, 0, 0, 0, 1, 1, 1, 1, 1]);
    var clip = {
      name: "bad",
      duration: 1,
      channels: [
        { targetID: 2, property: "weights", times: times, values: values },
        { targetID: 2, property: "weights", componentCount: 0, times: times, values: values },
        { targetID: 2, property: "weights", componentCount: -3, times: times, values: values },
        { targetID: 2, property: "weights", componentCount: 4.5, times: times, values: values },
        { targetID: 2, property: "weights", componentCount: "5", times: times, values: values }
      ]
    };
    var json = JSON.parse(__gosx_scene3d_animation_api.wasmClipJSON(clip));
    var flags = [];
    var nodes = [];
    var props = [];
    for (var i = 0; i < json.channels.length; i++) {
      flags.push(json.channels[i].weightCount === undefined ? "absent" : json.channels[i].weightCount);
      nodes.push(json.channels[i].node);
      props.push(json.channels[i].property);
    }
    return {
      flags: flags,
      nodes: nodes,
      props: props,
      callerUntouched:
        clip.channels[0].weightCount === undefined &&
        clip.channels[3].componentCount === 4.5 &&
        clip.channels[0].times === times &&
        clip.channels[0].values === values &&
        times.length === 2
    };
  })()`);
  assert.deepEqual(out.flags, ["absent", "absent", "absent", "absent", "absent"]);
  assert.deepEqual(out.nodes, [2, 2, 2, 2, 2]);
  assert.deepEqual(out.props, ["weights", "weights", "weights", "weights", "weights"]);
  assert.equal(out.callerUntouched, true);
});

test("wasmDecodePose decodes shuffled scalar weight records alongside TRS writes", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    var f = new Float64Array([
      // node 3: five weights in shuffled order, values outside [0, 1]
      3, 1004, 0, 1.5,
      3, 1000, 0, -0.25,
      3, 1003, 0, 0.5,
      3, 1001, 0, 2,
      3, 1002, 0, 0,
      // node 7: quaternion (arity slot 4) then translation (legacy arity slot 3)
      7, 1, 4, 0, 0, 0, 1,
      7, 0, 3, 10, 20, 30,
      // node 9: scale only
      9, 2, 3, 1, 2, 3,
      // node 10: translation written with the ArityVec3 ordinal (2) — the
      // decoder must size TRS records from propID, not the arity slot.
      10, 0, 2, 40, 50, 60
    ]);
    var map = new Map();
    var writes = __gosx_scene3d_animation_api.wasmDecodePose(f, f.length, map);
    var n3 = map.get(3) || {};
    var n7 = map.get(7) || {};
    var n9 = map.get(9) || {};
    var n10 = map.get(10) || {};
    return {
      writes: writes,
      weights3: n3.weights || null,
      translation3: n3.translation === undefined ? "absent" : n3.translation,
      rotation3: n3.rotation === undefined ? "absent" : n3.rotation,
      scale3: n3.scale === undefined ? "absent" : n3.scale,
      rotation7: n7.rotation || null,
      translation7: n7.translation || null,
      weights7: n7.weights === undefined ? "absent" : n7.weights,
      scale9: n9.scale || null,
      weights9: n9.weights === undefined ? "absent" : n9.weights,
      translation10: n10.translation || null,
      weights10: n10.weights === undefined ? "absent" : n10.weights
    };
  })()`);
  assert.equal(out.writes, 9);
  assert.deepEqual(out.weights3, [-0.25, 2, 0, 0.5, 1.5]);
  assert.equal(out.translation3, "absent");
  assert.equal(out.rotation3, "absent");
  assert.equal(out.scale3, "absent");
  assert.deepEqual(out.rotation7, [0, 0, 0, 1]);
  assert.deepEqual(out.translation7, [10, 20, 30]);
  assert.equal(out.weights7, "absent");
  assert.deepEqual(out.scale9, [1, 2, 3]);
  assert.equal(out.weights9, "absent");
  assert.deepEqual(out.translation10, [40, 50, 60]);
  assert.equal(out.weights10, "absent");
});

test("wasmDecodePose is stable on repeat and merges later decodes into the same entries", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    var api = __gosx_scene3d_animation_api;
    var fA = new Float64Array([
      3, 1000, 0, 0.5,
      3, 1002, 0, 2,
      3, 1001, 0, -1,
      3, 0, 3, 1, 2, 3
    ]);
    var map = new Map();
    var firstWrites = api.wasmDecodePose(fA, fA.length, map);
    var afterFirst = {
      weights: (map.get(3) || {}).weights || null,
      translation: (map.get(3) || {}).translation || null
    };
    var secondWrites = api.wasmDecodePose(fA, fA.length, map);
    var afterSecond = {
      weights: (map.get(3) || {}).weights || null,
      translation: (map.get(3) || {}).translation || null
    };
    var fB = new Float64Array([
      3, 1001, 0, 7,
      3, 1, 4, 0.5, 0.5, 0.5, 0.5
    ]);
    var thirdWrites = api.wasmDecodePose(fB, fB.length, map);
    var n3 = map.get(3) || {};
    return {
      firstWrites: firstWrites,
      secondWrites: secondWrites,
      thirdWrites: thirdWrites,
      afterFirst: afterFirst,
      afterSecond: afterSecond,
      mergedWeights: n3.weights || null,
      mergedTranslation: n3.translation || null,
      mergedRotation: n3.rotation || null
    };
  })()`);
  assert.equal(out.firstWrites, 4);
  assert.equal(out.secondWrites, 4);
  assert.equal(out.thirdWrites, 2);
  assert.deepEqual(out.afterFirst.weights, [0.5, -1, 2]);
  assert.deepEqual(out.afterFirst.translation, [1, 2, 3]);
  assert.deepEqual(out.afterSecond.weights, [0.5, -1, 2]);
  assert.deepEqual(out.afterSecond.translation, [1, 2, 3]);
  assert.deepEqual(out.mergedWeights, [0.5, 7, 2]);
  assert.deepEqual(out.mergedTranslation, [1, 2, 3]);
  assert.deepEqual(out.mergedRotation, [0.5, 0.5, 0.5, 0.5]);
});

test("wasmDecodePose leaves the packed buffer untouched and returns fresh arrays", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    var f = new Float64Array([5, 0, 3, 1, 2, 3, 5, 1000, 0, -0.75]);
    var before = Array.from(f);
    var map = new Map();
    var writes = __gosx_scene3d_animation_api.wasmDecodePose(f, f.length, map);
    var n5 = map.get(5) || {};
    return {
      writes: writes,
      before: before,
      after: Array.from(f),
      translation: n5.translation || null,
      weights: n5.weights || null,
      weightsIsFreshArray: Array.isArray(n5.weights) && n5.weights !== f
    };
  })()`);
  assert.equal(out.writes, 2);
  assert.deepEqual(out.before, [5, 0, 3, 1, 2, 3, 5, 1000, 0, -0.75]);
  assert.deepEqual(out.after, out.before);
  assert.deepEqual(out.translation, [1, 2, 3]);
  assert.deepEqual(out.weights, [-0.75]);
  assert.equal(out.weightsIsFreshArray, true);
});

test("wasmDecodePose strides over unknown records and stops when the width is unknowable", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    var f = new Float64Array([
      5, 0, 3, 1, 2, 3,        // translation — decoded
      11, 42, 1, 99, 98,       // unknown property, ArityVec2 stride → skipped whole
      6, 2, 3, 7, 8, 9,        // scale — alignment survives the skip
      12, 5, 77, 1, 2,         // unknown property, unknown arity 77 → stop
      6, 0, 3, 4, 5, 6         // must never decode
    ]);
    var map = new Map();
    var writes = __gosx_scene3d_animation_api.wasmDecodePose(f, f.length, map);
    var n5 = map.get(5) || {};
    var n6 = map.get(6) || {};
    return {
      writes: writes,
      translation5: n5.translation || null,
      scale6: n6.scale || null,
      translation6: n6.translation === undefined ? "absent" : n6.translation,
      hasNode11: map.has(11),
      hasNode12: map.has(12)
    };
  })()`);
  assert.equal(out.writes, 2);
  assert.deepEqual(out.translation5, [1, 2, 3]);
  assert.deepEqual(out.scale6, [7, 8, 9]);
  assert.equal(out.translation6, "absent");
  assert.equal(out.hasNode11, false);
  assert.equal(out.hasNode12, false);
});

test("wasmDecodePose defends truncation, lying counts and invalid headers", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    var api = __gosx_scene3d_animation_api;
    var results = [];

    // Truncated vec3 record (missing z): nothing decoded, no entry created.
    var mapA = new Map();
    results.push({ writes: api.wasmDecodePose(new Float64Array([5, 0, 3, 1, 2]), 5, mapA), size: mapA.size });

    // Truncated weight record (missing value): nothing decoded.
    var mapB = new Map();
    results.push({ writes: api.wasmDecodePose(new Float64Array([3, 1000, 0]), 3, mapB), size: mapB.size });

    // count beyond the buffer clamps to f.length: both real records decode.
    var fC = new Float64Array([7, 1, 4, 0, 0, 0, 1, 7, 0, 3, 4, 5, 6]);
    var mapC = new Map();
    results.push({
      writes: api.wasmDecodePose(fC, 1000, mapC),
      rotation: (mapC.get(7) || {}).rotation || null,
      translation: (mapC.get(7) || {}).translation || null,
      size: mapC.size
    });

    // count short of the buffer: only whole records inside count decode.
    var mapD = new Map();
    results.push({
      writes: api.wasmDecodePose(fC, 9, mapD),
      rotation: (mapD.get(7) || {}).rotation || null,
      translation: (mapD.get(7) || {}).translation === undefined ? "absent" : "present",
      size: mapD.size
    });

    // NaN / fractional / negative / out-of-int32 headers never mint entries.
    var mapE = new Map();
    results.push({
      writes: api.wasmDecodePose(new Float64Array([
        NaN, 0, 3, 1, 2, 3,
        4.5, 1, 4, 0, 0, 0, 0,
        -9, 2, 3, 1, 1, 1,
        2147483648, 0, 3, 9, 9, 9,
        8, 2.5, 3, 7, 7, 7, 0, 0
      ]), 33, mapE),
      size: mapE.size
    });

    return results;
  })()`);
  assert.deepEqual(out[0], { writes: 0, size: 0 });
  assert.deepEqual(out[1], { writes: 0, size: 0 });
  assert.equal(out[2].writes, 2);
  assert.deepEqual(out[2].rotation, [0, 0, 0, 1]);
  assert.deepEqual(out[2].translation, [4, 5, 6]);
  assert.equal(out[2].size, 1);
  assert.equal(out[3].writes, 1);
  assert.deepEqual(out[3].rotation, [0, 0, 0, 1]);
  assert.equal(out[3].translation, "absent");
  assert.equal(out[3].size, 1);
  assert.deepEqual(out[4], { writes: 0, size: 0 });
});

test("wasmDecodePose handles wide weight vectors with no small cap and per-node arrays", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    var n = 33;
    var parts = [];
    for (var k = 0; k < n; k++) {
      parts.push(12, 1000 + (n - 1 - k), 0, k - 10);  // node 12: reversed order
      parts.push(13, 1000 + k, 0, (k % 3) - 1);       // node 13: forward order
    }
    var f = new Float64Array(parts);
    var map = new Map();
    var writes = __gosx_scene3d_animation_api.wasmDecodePose(f, f.length, map);
    var a = (map.get(12) || {}).weights || [];
    var b = (map.get(13) || {}).weights || [];
    return {
      writes: writes,
      lenA: a.length,
      firstA: a[0],
      lastA: a[n - 1],
      lenB: b.length,
      firstB: b[0],
      lastB: b[n - 1],
      distinctArrays: a !== b
    };
  })()`);
  assert.equal(out.writes, 66);
  assert.equal(out.lenA, 33);
  assert.equal(out.firstA, 22);
  assert.equal(out.lastA, -10);
  assert.equal(out.lenB, 33);
  assert.equal(out.firstB, -1);
  assert.equal(out.lastB, 1);
  assert.equal(out.distinctArrays, true);
});

// ---------------------------------------------------------------------------
// sceneAnimWasmDecodePose: bounded sparse-weight handling.
//
// Weight slot IDs are untrusted int32s. The materializer used to allocate and
// loop across a header's sparse slot index, so the diagnostic packet
// [0, 2147483647, 0, 1] (weight slot 2147482647) spun until the VM execution
// timeout. Dense length now grows only by what a packet paid for — native
// emits every scalar track of a new or extended vector — so a slot beyond
// established length + received record count is dropped as a malformed
// sparse outlier, uncounted, without touching its valid siblings.

test("sparse int32-extreme weight ID cannot drive allocation or decode time", () => {
  const { context } = createMixerContext();
  const out = vm.runInContext(`(() => {
    const map = new Map();
    // [target 0, prop 2147483647 = 1000 + 2147482647, ArityScalar, 1]
    const writes = sceneAnimWasmDecodePose(new Float64Array([0, 2147483647, 0, 1]), 4, map);
    return { writes, size: map.size };
  })()`, context, { timeout: 1000 });
  assert.equal(out.writes, 0);
  assert.equal(out.size, 0);
});

test("sparse extreme weight ID is dropped without losing valid siblings", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    const map = new Map();
    const f = new Float64Array([
      0, 2147483647, 0, 9,  // weight slot 2147482647 — sparse outlier, dropped
      0, 1000, 0, 0.25,     // node 0 weight slot 0 — kept
      0, 1001, 0, 0.75,     // node 0 weight slot 1 — kept
      3, 1, 4, 0, 0, 0, 1   // node 3 rotation quaternion — kept
    ]);
    const writes = sceneAnimWasmDecodePose(f, f.length, map);
    const n0 = map.get(0);
    const n3 = map.get(3);
    return {
      writes,
      size: map.size,
      weights: n0 ? n0.weights : null,
      rotation: n3 ? n3.rotation : null
    };
  })()`);
  assert.equal(out.writes, 3);
  assert.equal(out.size, 2);
  assert.deepEqual(out.weights, [0.25, 0.75]);
  assert.deepEqual(out.rotation, [0, 0, 0, 1]);
});

test("weight update never mutates a default array shared between node entries", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    const shared = [0, 0, 0, 0, 0];
    const nodeA = { translation: [1, 2, 3], rotation: [0, 0, 0, 1], weights: shared };
    const nodeB = { translation: [4, 5, 6], weights: shared };
    const map = new Map();
    map.set(7, nodeA);
    map.set(8, nodeB);
    const writes = sceneAnimWasmDecodePose(new Float64Array([
      7, 0, 3, 9, 9, 9,   // node 7 translation
      7, 1002, 0, 0.5     // node 7 weight slot 2, inside established width 5
    ]), 10, map);
    return {
      writes,
      freshForA: nodeA.weights !== shared,
      stillSharedForB: nodeB.weights === shared,
      sharedContent: shared.slice(),
      aWeights: nodeA.weights.slice(),
      aTranslation: nodeA.translation,
      aRotation: nodeA.rotation,
      bTranslation: nodeB.translation
    };
  })()`);
  assert.equal(out.writes, 2);
  assert.equal(out.freshForA, true);
  assert.equal(out.stillSharedForB, true);
  assert.deepEqual(out.sharedContent, [0, 0, 0, 0, 0]);
  assert.deepEqual(out.aWeights, [0, 0, 0.5, 0, 0]);
  assert.deepEqual(out.aTranslation, [9, 9, 9]);
  assert.deepEqual(out.aRotation, [0, 0, 0, 1]);
  assert.deepEqual(out.bTranslation, [4, 5, 6]);
});

// Regression: wasmClipJSON weightCount width bound. A weights channel whose
// componentCount is the inclusive maximum (2147483647 - 1000 + 1 = 2147482648)
// must serialize its weightCount unchanged; max+1, an out-of-range finite
// integer (1e100), and NaN/+Infinity/-Infinity must all omit the key. Tiny
// times/values buffers keep this a serialization-only check, not a
// mixer-acceptance one. Well-formed translation/rotation/scale siblings must
// round-trip with node/property/times/values intact and no weightCount key,
// and the caller's clip object must be left unmutated.
test("wasmClipJSON serializes weightCount at the inclusive 2147482648 bound, omits it beyond or non-finite, and leaves TRS siblings and the caller untouched", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    var times = new Float32Array([0, 1]);
    var trs3 = new Float32Array([0, 0, 0, 1, 1, 1]);
    var trs4 = new Float32Array([0, 0, 0, 1, 0, 0, 1, 0]);
    var weightValues = new Float32Array([0, 1]);
    var widths = [
      2147483647 - 1000 + 1,  // 2147482648: inclusive maximum, must serialize
      2147483647 - 1000 + 2,  // 2147482649: first value past the bound
      1e100,                  // finite integer, far past the bound
      0 / 0,                  // NaN
      1e400,                  // +Infinity
      -1e400                  // -Infinity
    ];
    var channels = [
      { targetID: 3, property: "translation", times: times, values: trs3 },
      { targetID: 4, property: "rotation", times: times, values: trs4 },
      { targetID: 5, property: "scale", times: times, values: trs3 }
    ];
    for (var w = 0; w < widths.length; w++) {
      channels.push({
        targetID: 2,
        property: "weights",
        componentCount: widths[w],
        times: times,
        values: weightValues
      });
    }
    var clip = { name: "boundary", duration: 1, channels: channels };
    var json = JSON.parse(__gosx_scene3d_animation_api.wasmClipJSON(clip));
    var flags = [];
    var nodes = [];
    var props = [];
    for (var i = 0; i < json.channels.length; i++) {
      flags.push(json.channels[i].weightCount === undefined ? "absent" : json.channels[i].weightCount);
      nodes.push(json.channels[i].node);
      props.push(json.channels[i].property);
    }
    var srcClean = clip.channels.length === 9;
    for (var j = 0; j < clip.channels.length; j++) {
      if (clip.channels[j].weightCount !== undefined) srcClean = false;
    }
    return {
      flags: flags,
      nodes: nodes,
      props: props,
      translationTimes: json.channels[0].times,
      translationValues: json.channels[0].values,
      rotationTimes: json.channels[1].times,
      rotationValues: json.channels[1].values,
      scaleTimes: json.channels[2].times,
      scaleValues: json.channels[2].values,
      callerUntouched:
        srcClean &&
        clip.name === "boundary" &&
        clip.duration === 1 &&
        clip.channels[0].targetID === 3 &&
        clip.channels[0].property === "translation" &&
        clip.channels[1].targetID === 4 &&
        clip.channels[1].property === "rotation" &&
        clip.channels[2].targetID === 5 &&
        clip.channels[2].property === "scale" &&
        clip.channels[3].property === "weights" &&
        clip.channels[3].componentCount === 2147482648 &&
        clip.channels[4].componentCount === 2147482649 &&
        clip.channels[5].componentCount === 1e100 &&
        clip.channels[6].componentCount !== clip.channels[6].componentCount &&
        clip.channels[7].componentCount === 1e400 &&
        clip.channels[8].componentCount === -1e400 &&
        clip.channels[0].times === times &&
        clip.channels[0].values === trs3 &&
        clip.channels[1].times === times &&
        clip.channels[1].values === trs4 &&
        clip.channels[3].times === times &&
        clip.channels[3].values === weightValues &&
        clip.channels[8].times === times &&
        clip.channels[8].values === weightValues &&
        times.length === 2 &&
        trs3.length === 6 &&
        trs4.length === 8 &&
        weightValues.length === 2 &&
        times[0] === 0 &&
        times[1] === 1 &&
        trs3[0] === 0 &&
        trs3[5] === 1 &&
        trs4[3] === 1 &&
        weightValues[0] === 0 &&
        weightValues[1] === 1
    };
  })()`);
  assert.deepEqual(out.flags, ["absent", "absent", "absent", 2147482648, "absent", "absent", "absent", "absent", "absent"]);
  assert.deepEqual(out.nodes, [3, 4, 5, 2, 2, 2, 2, 2, 2]);
  assert.deepEqual(out.props, ["translation", "rotation", "scale", "weights", "weights", "weights", "weights", "weights", "weights"]);
  assert.deepEqual(out.translationTimes, [0, 1]);
  assert.deepEqual(out.translationValues, [0, 0, 0, 1, 1, 1]);
  assert.deepEqual(out.rotationTimes, [0, 1]);
  assert.deepEqual(out.rotationValues, [0, 0, 0, 1, 0, 0, 1, 0]);
  assert.deepEqual(out.scaleTimes, [0, 1]);
  assert.deepEqual(out.scaleValues, [0, 0, 0, 1, 1, 1]);
  assert.equal(out.callerUntouched, true);
});

test("active clip ownership preserves order, mutable playback and removal lifecycles", () => {
  const { context } = createMixerContext();
  const result = run(context, `(() => {
    const mixer = createSceneAnimationMixer();
    for (let id = 1; id <= 3; id++) mixer.addClip(String(id), {
      duration: 10, channels: [{ targetID: id, property: "translation",
        times: [0, 10], values: [0, 0, 0, 10, 0, 0], interpolation: "LINEAR" }],
    });
    const sample = dt => {
      const values = [];
      mixer.update(dt, (id, property, value) => values.push([id, value[0]]));
      return values;
    };
    mixer.play("1", { fadeIn: 0 });
    mixer.play("2", { fadeIn: 0 });
    sample(0.25);
    mixer.play("1", { fadeIn: 0, speed: 2 });
    const updated = sample(0.25);
    mixer.stop("1", { fadeOut: 0 });
    mixer.play("1", { fadeIn: 0 });
    const restarted = sample(0.25);
    mixer.stop("2", { fadeOut: 0.5 });
    mixer.play("3", { fadeIn: 0 });
    const fading = sample(0.25);
    const afterFade = sample(0.25);
    mixer.removeClip("1");
    const removed = mixer.isPlaying("1");
    mixer.stopAll();
    const stopped = sample(1);
    mixer.play("3", { fadeIn: 0, loop: false, speed: 20 });
    const finished = sample(1);
    mixer.dispose();
    return { updated, restarted, fading, afterFade, removed, stopped, finished, hasClips: mixer.hasClips() };
  })()`);
  assert.deepEqual(result.updated, [[1, 0.75], [2, 0.5]], "updating options must retain time and blend order");
  assert.deepEqual(result.restarted, [[2, 0.75], [1, 0.25]], "an immediate stop and replay begins at the end");
  assert.deepEqual(result.fading.map((value: number[]) => value[0]), [2, 1, 3]);
  assert.deepEqual(result.afterFade.map((value: number[]) => value[0]), [1, 3], "deleting a finished entry must not skip its successor");
  assert.equal(result.removed, false);
  assert.deepEqual(result.stopped, []);
  // A non-looping clip that overshoots emits its terminal key on the
  // completing update (matching the Go mixer), then leaves.
  assert.deepEqual(result.finished, [[3, 10]]);
  assert.equal(result.hasClips, false);
});

test("STEP interpolation takes the new value exactly at an interior key (mixer and sampled paths, forward and backward)", () => {
  const { context } = createMixerContext();
  const seq = `
    (() => {
      const mk = () => ({
        property: "translation", componentCount: 3, interpolation: "STEP",
        times: new Float32Array([0, 1, 2]),
        values: new Float32Array([0, 0, 0, 10, 0, 0, 20, 0, 0]),
        _lastIndex: 0,
      });
      const mixed = [], sampled = [];
      const buf = new Float64Array(1), out = new Float64Array(3);
      const c1 = mk(), c2 = mk();
      for (const t of [0.5, 1, 1.5, 2, 1, 0.5, 1]) {
        mixed.push(sceneAnimInterpolateChannel(c1, t)[0]);
        buf[0] = t;
        sceneClipEvalChannel(c2, buf, out);
        sampled.push(out[0]);
      }
      return { mixed, sampled };
    })()
  `;
  const out = run(context, seq);
  // At the key (t=1) STEP holds the value authored at that key; seeking
  // backward and forward again must not resurrect the previous interval.
  assert.deepEqual(out.mixed, [0, 10, 10, 20, 10, 0, 10]);
  assert.deepEqual(out.sampled, [0, 10, 10, 20, 10, 0, 10]);
});

// Shared playback vectors (S3D-04): the Go mixer tests in motion/mixer_test.go
// assert the same sequences, poses and active-clip membership with explicit
// options, so omitted-option defaults play no part here.

test("shared vector: non-looping clip emits its terminal key at the exact endpoint, then leaves", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    const mixer = createSceneAnimationMixer();
    mixer.addClip("a", { duration: 1, channels: [{ targetID: 1, property: "translation",
      times: [0, 1], values: [0, 0, 0, 10, 0, 0], interpolation: "LINEAR" }] });
    const sample = dt => { const v = []; mixer.update(dt, (id, p, val) => v.push([id, val[0]])); return v; };
    mixer.play("a", { fadeIn: 0, loop: false, speed: 1, weight: 1 });
    const atHalf = sample(0.5);
    const atEnd = sample(0.5);
    const playing = mixer.isPlaying("a");
    const after = sample(0.5);
    return { atHalf, atEnd, playing, after };
  })()`) as { atHalf: number[][]; atEnd: number[][]; playing: boolean; after: number[][] };
  assert.deepEqual(out.atHalf, [[1, 5]]);
  assert.deepEqual(out.atEnd, [[1, 10]], "the completing update samples the terminal key");
  assert.equal(out.playing, false);
  assert.deepEqual(out.after, []);
});

test("shared vector: non-looping overshoot clamps to the terminal key", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    const mixer = createSceneAnimationMixer();
    mixer.addClip("a", { duration: 1, channels: [{ targetID: 1, property: "translation",
      times: [0, 1], values: [0, 0, 0, 10, 0, 0], interpolation: "LINEAR" }] });
    const sample = dt => { const v = []; mixer.update(dt, (id, p, val) => v.push([id, val[0]])); return v; };
    mixer.play("a", { fadeIn: 0, loop: false, speed: 1, weight: 1 });
    const overshot = sample(2.5);
    const playing = mixer.isPlaying("a");
    const after = sample(0.5);
    return { overshot, playing, after };
  })()`) as { overshot: number[][]; playing: boolean; after: number[][] };
  assert.deepEqual(out.overshot, [[1, 10]]);
  assert.equal(out.playing, false);
  assert.deepEqual(out.after, []);
});

test("shared vector: looping clip wraps at the exact endpoint", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    const mixer = createSceneAnimationMixer();
    mixer.addClip("a", { duration: 1, channels: [{ targetID: 1, property: "translation",
      times: [0, 1], values: [0, 0, 0, 10, 0, 0], interpolation: "LINEAR" }] });
    const sample = dt => { const v = []; mixer.update(dt, (id, p, val) => v.push([id, val[0]])); return v; };
    mixer.play("a", { fadeIn: 0, loop: true, speed: 1, weight: 1 });
    const atEnd = sample(1);
    const playing = mixer.isPlaying("a");
    const after = sample(0.5);
    return { atEnd, playing, after };
  })()`) as { atEnd: number[][]; playing: boolean; after: number[][] };
  assert.deepEqual(out.atEnd, [[1, 0]], "landing exactly on the duration wraps to t=0");
  assert.equal(out.playing, true);
  assert.deepEqual(out.after, [[1, 5]]);
});

test("shared vector: explicit zero speed pauses, and re-tuning resumes in place", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    const mixer = createSceneAnimationMixer();
    mixer.addClip("a", { duration: 2, channels: [{ targetID: 1, property: "translation",
      times: [0, 2], values: [0, 0, 0, 10, 0, 0], interpolation: "LINEAR" }] });
    const sample = dt => { const v = []; mixer.update(dt, (id, p, val) => v.push([id, val[0]])); return v; };
    mixer.play("a", { fadeIn: 0, loop: false, speed: 0, weight: 1 });
    const paused = sample(1);
    const stillPaused = sample(1);
    const playing = mixer.isPlaying("a");
    mixer.play("a", { fadeIn: 0, loop: false, speed: 1, weight: 1 });
    const resumed = sample(0.5);
    return { paused, stillPaused, playing, resumed };
  })()`) as { paused: number[][]; stillPaused: number[][]; playing: boolean; resumed: number[][] };
  assert.deepEqual(out.paused, [[1, 0]]);
  assert.deepEqual(out.stillPaused, [[1, 0]]);
  assert.equal(out.playing, true);
  assert.deepEqual(out.resumed, [[1, 2.5]]);
});

test("shared vector: explicit zero weight stays active but contributes nothing", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    const mixer = createSceneAnimationMixer();
    mixer.addClip("a", { duration: 2, channels: [{ targetID: 1, property: "translation",
      times: [0, 2], values: [0, 0, 0, 10, 0, 0], interpolation: "LINEAR" }] });
    const sample = dt => { const v = []; mixer.update(dt, (id, p, val) => v.push([id, val[0]])); return v; };
    mixer.play("a", { fadeIn: 0, loop: false, speed: 1, weight: 0 });
    const silent = sample(0.5);
    const playing = mixer.isPlaying("a");
    mixer.play("a", { fadeIn: 0, loop: false, speed: 1, weight: 1 });
    const restored = sample(0);
    return { silent, playing, restored };
  })()`) as { silent: number[][]; playing: boolean; restored: number[][] };
  assert.deepEqual(out.silent, []);
  assert.equal(out.playing, true);
  assert.deepEqual(out.restored, [[1, 2.5]], "time advanced to 0.5 while the clip was silent");
});

test("shared vector: replay after natural completion starts from t=0", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    const mixer = createSceneAnimationMixer();
    mixer.addClip("a", { duration: 1, channels: [{ targetID: 1, property: "translation",
      times: [0, 1], values: [0, 0, 0, 10, 0, 0], interpolation: "LINEAR" }] });
    const sample = dt => { const v = []; mixer.update(dt, (id, p, val) => v.push([id, val[0]])); return v; };
    mixer.play("a", { fadeIn: 0, loop: false, speed: 1, weight: 1 });
    const completed = sample(1);
    const wasPlaying = mixer.isPlaying("a");
    mixer.play("a", { fadeIn: 0, loop: false, speed: 1, weight: 1 });
    const replayed = sample(0.5);
    return { completed, wasPlaying, replayed, playing: mixer.isPlaying("a") };
  })()`) as { completed: number[][]; wasPlaying: boolean; replayed: number[][]; playing: boolean };
  assert.deepEqual(out.completed, [[1, 10]]);
  assert.equal(out.wasPlaying, false);
  assert.deepEqual(out.replayed, [[1, 5]]);
  assert.equal(out.playing, true);
});

test("shared vector: stopping during fade-in fades from the actual weight", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    const mixer = createSceneAnimationMixer();
    const chan = v => [{ targetID: 1, property: "translation", times: [0, 10],
      values: [v, 0, 0, v, 0, 0], interpolation: "LINEAR" }];
    mixer.addClip("a", { duration: 10, channels: chan(10) });
    mixer.addClip("b", { duration: 10, channels: chan(0) });
    const sample = dt => { const v = []; mixer.update(dt, (id, p, val) => v.push(val[0])); return v; };
    mixer.play("a", { fadeIn: 1, loop: false, speed: 1, weight: 1 });
    mixer.play("b", { fadeIn: 0, loop: false, speed: 1, weight: 1 });
    const midFade = sample(0.25);
    mixer.stop("a", { fadeOut: 1 });
    const interrupted = sample(0.1);
    const done = sample(0.9);
    return { midFade, interrupted, done, playing: mixer.isPlaying("a") };
  })()`) as { midFade: number[]; interrupted: number[]; done: number[]; playing: boolean };
  assert.deepEqual(out.midFade, [2]);
  const want = 10 + (0 - 10) * (1 / 1.225);
  assert.equal(out.interrupted.length, 1);
  assert.ok(Math.abs((out.interrupted[0] as number) - want) < 1e-9,
    `interrupted fade blend=${out.interrupted[0]}, want ${want}`);
  assert.deepEqual(out.done, [0], "a leaves when its fade-out completes; b remains");
  assert.equal(out.playing, false);
});

test("shared vector: speed-only retune during fade-in preserves the fade fraction", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    const mixer = createSceneAnimationMixer();
    const chan = v => [{ targetID: 1, property: "translation", times: [0, 10],
      values: [v, 0, 0, v, 0, 0], interpolation: "LINEAR" }];
    mixer.addClip("a", { duration: 10, channels: chan(10) });
    mixer.addClip("b", { duration: 10, channels: chan(0) });
    const sample = dt => { const v = []; mixer.update(dt, (id, p, val) => v.push(val[0])); return v; };
    mixer.play("a", { fadeIn: 1, loop: false, speed: 1, weight: 1 });
    mixer.play("b", { fadeIn: 0, loop: false, speed: 1, weight: 1 });
    const midFade = sample(0.25);
    mixer.play("a", { fadeIn: 0, loop: false, speed: 2, weight: 1 });
    mixer.stop("a", { fadeOut: 1 });
    const interrupted = sample(0.1);
    return { midFade, interrupted };
  })()`) as { midFade: number[]; interrupted: number[] };
  assert.deepEqual(out.midFade, [2]);
  const want = 10 + (0 - 10) * (1 / 1.225);
  assert.equal(out.interrupted.length, 1);
  assert.ok(Math.abs((out.interrupted[0] as number) - want) < 1e-9,
    `retuned interrupted fade blend=${out.interrupted[0]}, want ${want}`);
});

test("shared vector: explicit zero weight during fade-out silences the stopping clip", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    const mixer = createSceneAnimationMixer();
    const chan = v => [{ targetID: 1, property: "translation", times: [0, 10],
      values: [v, 0, 0, v, 0, 0], interpolation: "LINEAR" }];
    mixer.addClip("a", { duration: 10, channels: chan(10) });
    mixer.addClip("b", { duration: 10, channels: chan(0) });
    const sample = dt => { const v = []; mixer.update(dt, (id, p, val) => v.push(val[0])); return v; };
    mixer.play("a", { fadeIn: 0, loop: false, speed: 1, weight: 1 });
    mixer.play("b", { fadeIn: 0, loop: false, speed: 1, weight: 1 });
    sample(0.25);
    mixer.stop("a", { fadeOut: 1 });
    sample(0.25);
    mixer.play("a", { fadeIn: 0, loop: false, speed: 1, weight: 0 });
    const silenced = sample(0.1);
    const playing = mixer.isPlaying("a");
    sample(0.65);
    return { silenced, playing, stillPlaying: mixer.isPlaying("a") };
  })()`) as { silenced: number[]; playing: boolean; stillPlaying: boolean };
  assert.deepEqual(out.silenced, [0], "the silenced stopping clip contributes nothing; b remains");
  assert.equal(out.playing, true, "still active until its fade-out completes");
  assert.equal(out.stillPlaying, false, "removed when its fade-out completes");
});

test("shared vector: restoring a muted interrupted fade preserves the original ramp", () => {
  const { context } = createMixerContext();
  const mixer = context.__gosx_scene3d_animation_api.createMixer();
  for (const [name, x] of [["a", 10], ["b", 0]] as const) {
    mixer.addClip(name, { duration: 10, channels: [{ targetID: 1, property: "translation",
      times: [0, 10], values: [x, 0, 0, x, 0, 0], interpolation: "LINEAR" }] });
    mixer.play(name, { fadeIn: name === "a" ? 1 : 0, loop: false, speed: 1, weight: 1 });
  }
  const check = (dt: number, weight: number) => {
    const poses: number[] = [];
    mixer.update(dt, (_id: number, _prop: string, value: number[]) => poses.push(value[0]));
    const want = 10 * weight / (1 + weight);
    assert.equal(poses.length, 1);
    assert.ok(Math.abs(poses[0] - want) < 1e-9, `blend=${poses[0]}, want ${want}`);
    assert.equal(mixer.isPlaying("a"), true);
  };
  check(0.25, 0.25);
  mixer.stop("a", { fadeOut: 1 });
  check(0.25, 0.25 * 0.75);
  mixer.play("a", { loop: false, weight: 0 });
  check(0, 0);
  mixer.play("a", { loop: false, weight: 1 });
  check(0, 0.25 * 0.75);
  check(0.25, 0.25 * 0.5);
  mixer.update(0.5, () => {});
  assert.equal(mixer.isPlaying("a"), false);
});

test("terminal callback observes retired clips and its replay survives the update", () => {
  const { context } = createMixerContext();
  const out = run(context, `(() => {
    const mixer = createSceneAnimationMixer();
    mixer.addClip("a", { duration: 1, channels: [{ targetID: 1, property: "translation",
      times: [0, 1], values: [0, 0, 0, 10, 0, 0], interpolation: "LINEAR" }] });
    mixer.addClip("z", { duration: 1, channels: [{ targetID: 2, property: "translation",
      times: [0, 1], values: [0, 0, 0, 10, 0, 0], interpolation: "LINEAR" }] });
    mixer.play("a", { fadeIn: 0, loop: false, speed: 1, weight: 1 });
    mixer.play("z", { fadeIn: 0, loop: false, speed: 1, weight: 0 });
    let seen = null;
    const first = [];
    mixer.update(1, (id, p, val) => {
      first.push([id, val[0]]);
      if (!seen) {
        seen = { a: mixer.isPlaying("a"), z: mixer.isPlaying("z") };
        mixer.play("a", { fadeIn: 0, loop: false, speed: 1, weight: 1 });
      }
    });
    const after = [];
    mixer.update(0.5, (id, p, val) => after.push([id, val[0]]));
    return { first, seen, after, playing: mixer.isPlaying("a") };
  })()`) as { first: number[][]; seen: { a: boolean; z: boolean }; after: number[][]; playing: boolean };
  assert.deepEqual(out.first, [[1, 10]]);
  assert.deepEqual(out.seen, { a: false, z: false },
    "contributing and zero-weight completing clips are retired before callbacks");
  assert.deepEqual(out.after, [[1, 5]], "a callback-triggered replay starts fresh and survives");
  assert.equal(out.playing, true);
});

// Load the checkout's mixer exports in the same isolated global as the
// animation and mount code. The Go runtime yields once registration is done.
async function createWasmMixerContext() {
  const { context } = createMixerContext();
  const cwd = path.resolve(__dirname, "../..");
  const env = { ...process.env, GOWORK: "off", GOOS: "js", GOARCH: "wasm" };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gosx-mixer-"));
  try {
    const binary = path.join(dir, "client.wasm");
    execFileSync("go", ["build", "-o", binary, "./client/wasm"], { cwd, env, stdio: "inherit" });
    const goroot = execFileSync("go", ["env", "GOROOT"], {
      cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
    }).trim();
    const shim = path.join(goroot, "lib", "wasm", "wasm_exec.js");
    Object.assign(context, { WebAssembly, crypto, performance, TextEncoder, TextDecoder, setTimeout, clearTimeout });
    vm.runInContext(fs.readFileSync(shim, "utf8"), context, { filename: shim });
    const go = new context.Go();
    const { instance } = await WebAssembly.instantiate(fs.readFileSync(binary), go.importObject);
    const ready = new Promise<void>(resolve => { context.__gosx_runtime_ready = resolve; });
    await Promise.race([ready, go.run(instance)]);
    assert.equal(typeof context.__gosx_motion_mixer_create, "function");
    context.__gosx_motion_wasm = true;
    return context;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

type TestContext = {
  test(name: string, body: (tc: TestContext) => void): Promise<void>;
  after(cleanup: () => void): void;
};

test("model adapter playback through JS and Go WASM", async (t: TestContext) => {
  const context = await createWasmMixerContext();
  vm.runInContext(readSource("10-runtime-scene-utils.ts"), context);
  vm.runInContext(ts.transpileModule(readSource("../runtime/scene3d/mount-webgl.ts"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
  const api = context.__gosx_scene3d_animation_api;
  const createModel = (testCase: TestContext, wasm: boolean) => {
    const mixer = wasm ? null : api.createMixer();
    const handle = wasm ? context.__gosx_motion_mixer_create() : 0;
    if (wasm) testCase.after(() => { context.__gosx_motion_mixer_destroy(handle); });
    const addClip = (name: string, clip: object) => {
      if (wasm) assert.equal(context.__gosx_motion_mixer_add_clip(handle, name, api.wasmClipJSON(clip)), true);
      else mixer.addClip(name, clip);
    };
    for (const [name, start, end] of [["a", 0, 10], ["b", 20, 20]] as const) {
      addClip(name, { duration: 1, channels: [{ targetID: 1, property: "translation",
        times: [0, 1], values: [start, 0, 0, end, 0, 0], interpolation: "LINEAR" }] });
    }
    const skin = { joints: [1], jointMatrices: new Float32Array(16) };
    const record = {
      model: { loop: false, animationFadeInMS: 0, animationFadeOutMS: 250 },
      animation: "", animationSeq: "", animationApi: api, mixer, wasmMixerActive: wasm, wasmMixer: handle,
      nodes: [{ children: [1] }, { translation: [2, 0, 0] }], skins: [skin], animatedTransforms: new Map(),
    };
    const state = { _modelAnimations: [record] };
    const playing = (name: string) => wasm ? context.__gosx_motion_mixer_is_playing(handle, name) : mixer.isPlaying(name);
    const active = () => context.sceneHasActiveModelAnimations(state);
    const advance = (dt: number) => context.sceneAdvanceModelAnimations(state, dt, false);
    const sample = (dt: number) => {
      assert.equal(active(), true, "frame loop must keep ticking");
      advance(dt);
      return [record.animatedTransforms.get(1)?.translation[0], playing("a"), playing("b")];
    };
    const apply = (patch: object) => api.applyModelAnimation(record, patch);
    return { record, addClip, apply, active, advance, sample, playing, jointX: () => skin.jointMatrices[12] };
  };
  for (const wasm of [false, true]) {
    const backend = wasm ? "Go WASM" : "JS";
    for (const loop of [false, true]) {
      await t.test(backend + " derives missing duration for " + (loop ? "looping" : "one-shot") + " playback", (tc) => {
        const { addClip, apply, sample, active, jointX } = createModel(tc, wasm);
        for (const duration of [0, -1, undefined]) {
          addClip("a", { duration, channels: [
            { targetID: 1, property: "translation", times: [0, 1], values: [0, 0, 0, 10, 0, 0] },
            { targetID: 1, property: "scale", times: [0, 0.5], values: [1, 1, 1, 2, 2, 2] },
          ] });
          apply({ animation: "a", animationSeq: String(duration), loop });
          const x = loop ? 2.5 : 10;
          assert.deepEqual(sample(1.25), [x, loop, false]);
          assert.equal(jointX(), x);
          assert.equal(active(), loop);
        }
      });
    }
    await t.test(backend + " outgoing endpoint leaves the selection running until its own last key", (tc) => {
      const { addClip, apply, sample, active, jointX } = createModel(tc, wasm);
      addClip("b", { duration: 0.25, channels: [{ targetID: 1, property: "translation",
        times: [0, 0.25], values: [20, 0, 0, 30, 0, 0], interpolation: "LINEAR" }] });
      apply({ animation: "a" });
      sample(0.875);
      apply({ animation: "b", animationFadeOutMS: 500 });
      // A reaches x=10 at 75% influence while B reaches x=25 at full weight.
      const [x, outgoing, selected] = sample(0.125);
      assert.ok(Math.abs(x - (10 * 0.75 + 25) / 1.75) < 1e-5);
      assert.deepEqual([outgoing, selected], [false, true]);
      assert.deepEqual(sample(0.125), [30, false, false]);
      assert.equal(jointX(), 30);
      assert.equal(active(), false);
    });
    for (const start of [0.25, 0.75, 0.875]) {
      await t.test(backend + " holds the short selection across a 500 ms fade starting at " + start, (tc) => {
        for (const steps of [[0.5], [0.125, 0.125, 0.25]]) {
          const { addClip, apply, sample, active, advance, jointX } = createModel(tc, wasm);
          addClip("b", { duration: 0.125, channels: [{ targetID: 1, property: "translation",
            times: [0, 0.125], values: [20, 0, 0, 30, 0, 0], interpolation: "LINEAR" }] });
          apply({ animation: "a" });
          sample(start);
          apply({ animation: "b", animationFadeOutMS: 500 });
          // A can outlive the fade, end during it, or end on B's last tick.
          assert.deepEqual(sample(steps[0]), [30, false, false]);
          for (const dt of steps.slice(1)) advance(dt);
          assert.equal(jointX(), 30);
          assert.equal(active(), false);
          apply({ animation: "" });
          advance(0);
          assert.equal(jointX(), 2, "clearing the held selection restores the bind pose");
        }
      });
    }
    for (const endFirst of [false, true]) {
      await t.test(backend + " clear restores the joint when " + (endFirst ? "the clip ends first" : "the fade ends first"), (tc) => {
        const { apply, active, sample, jointX } = createModel(tc, wasm);
        apply({ animation: "a" });
        sample(endFirst ? 0.9 : 0.5);
        assert.equal(jointX(), endFirst ? 9 : 5);
        apply({ animation: "" });
        assert.deepEqual(sample(0.1), [endFirst ? 10 : 6, !endFirst, false]);
        assert.equal(jointX(), endFirst ? 10 : 6);
        assert.deepEqual(sample(0.15), [undefined, false, false]);
        assert.equal(jointX(), 2);
        assert.equal(active(), false, "no further frame after restoring defaults");
      });
    }
    await t.test(backend + " controls after completion preserve the terminal pose and sequence until replay", (tc) => {
      const { record, apply, active, advance, sample, playing, jointX } = createModel(tc, wasm);
      apply({ animation: "a", animationSeq: "s1" });
      assert.deepEqual(sample(1), [10, false, false]);
      assert.equal(active(), false);
      apply({ animationSpeed: 0 });
      advance(0.1);
      assert.equal(jointX(), 10);
      assert.equal(playing("a"), false);
      assert.equal(record.animationSeq, "s1");
      assert.equal(active(), false);
      apply({ animation: "a", animationSeq: "s2" });
      assert.deepEqual(sample(0.25), [0, true, false], "replay uses the saved zero speed");
      apply({ animationSpeed: 1 });
      assert.deepEqual(sample(0.25), [2.5, true, false]);
    });
  }
  await t.test("replay and rapid reselection", (tc) => {
    const scenario = (wasm: boolean, next: "replay" | "switch" | "clear" | "speed") => {
      const { record, apply, sample } = createModel(tc, wasm);
      apply(next === "replay" ? { animation: "a", animationSeq: "s1" } : { animation: "a" });
      const frames = [sample(0.5)];
      if (next === "replay") {
        apply({ animation: "a", animationSeq: "s2" });
      } else {
        apply({ animation: next === "switch" ? "b" : "" });
        frames.push(sample(0.1));
        apply(next === "speed" ? { animation: "a", animationSpeed: 2 } : { animation: "a" });
      }
      frames.push(sample(0.25));
      assert.equal(record.animation, "a");
      return frames;
    };
    for (const next of ["replay", "switch", "clear", "speed"] as const) {
      const js = scenario(false, next);
      const wasm = scenario(true, next);
      assert.deepEqual(wasm, js, next + " decoded poses and active clips");
      const expected = [[5, true, false]];
      if (next === "switch") expected.push([14.75, true, true]);
      else if (next !== "replay") expected.push([6, true, false]);
      assert.deepEqual(js, [...expected, [next === "speed" ? 5 : 2.5, true, false]], next);
    }
  });
});
