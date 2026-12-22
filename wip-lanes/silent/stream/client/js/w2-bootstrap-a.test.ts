"use strict";
// Regression tests for the w2-bootstrap-a review wave: scene decompression
// validation/fallbacks, progressive upgrade live-state installs, point LOD
// carry-through, text-layout punctuation/cache keys, HDR orientation, and
// late WebGL texture uploads after disposal.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("../runtime/node_modules/typescript/lib/typescript.js");
const {
  bootstrapSource,
  bootstrapFeatureTextLayoutSource,
  bootstrapFeatureScene3DDecompressSource,
  createContext,
  runScript,
} = require("./runtime-test-harness.ts");

type Chunk = { packed: number[]; norm: number; maxVal: number; count: number; bitWidth: number };
type PointEntry = {
  id: string; count: number; compressedPositions: Chunk[]; compressedSizes?: Chunk[]; previewPositions?: Chunk[];
  positions?: number[]; sizes?: number[];
};
type InstancedEntry = {
  id: string; count: number; transformStride: number; compressedTransforms?: Chunk[]; previewTransforms?: Chunk[]; transforms?: number[];
};
type AnimationChannel = { compressedTimes: Chunk[]; compressedValues: Chunk[]; times?: number[]; values?: number[] };
type SceneProps = {
  compression?: { progressive?: boolean; bitWidth?: number; lod?: boolean; lodThreshold?: number };
  points?: PointEntry[];
  instancedMeshes?: InstancedEntry[];
  animations?: Array<{ name: string; channels: AnimationChannel[] }>;
};

function bootScene() {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  runScript(bootstrapFeatureScene3DDecompressSource, env.context, "bootstrap-feature-scene3d-decompress.js");
  return { env, api: env.context.__gosx_scene3d_api };
}

// Pack values the way the Go encoder does (LSB-first per byte).
function chunk(values: number[], bitWidth = 8, min = 0, max = 255): Chunk[] {
  let packed: number[];
  if (bitWidth === 8) {
    packed = values.slice();
  } else if (bitWidth === 2) {
    packed = [];
    for (let i = 0; i < values.length; i += 4) {
      let byte = 0;
      for (let k = 0; k < 4 && i + k < values.length; k++) byte |= values[i + k] << (k * 2);
      packed.push(byte);
    }
  } else {
    throw new Error("test helper: unsupported bitWidth " + bitWidth);
  }
  // Fields carry an array of chunks; wrap the single chunk.
  return [{ packed, norm: min, maxVal: max, count: values.length, bitWidth }];
}

test("w2-F2: a truncated compressed chunk is rejected instead of decoding fabricated zeros", () => {
  const { env, api } = bootScene();
  assert.equal(typeof api.sceneDecompressProps, "function");
  const entry: PointEntry = {
    id: "pts",
    count: 1,
    compressedPositions: [{ packed: [1], norm: 0, maxVal: 255, count: 3, bitWidth: 8 }],
  };
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  const contextConsole = env.context.console;
  const originalContextWarn = contextConsole && contextConsole.warn;
  if (contextConsole) contextConsole.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  try {
    api.sceneDecompressProps({ points: [entry] });
  } finally {
    console.warn = originalWarn;
    if (contextConsole) contextConsole.warn = originalContextWarn;
  }
  assert.ok(!entry.positions, "no fabricated [1,0,0] positions");
  assert.ok(warnings.some((w) => w.includes("packed payload")), "a decode diagnostic was reported: " + warnings.join("; "));
});

test("w2-F2: the strict validator reports a truncated packed payload", () => {
  const source = fs.readFileSync(path.join(__dirname, "bootstrap-src", "15-scene-ir-schema-strict.ts"), "utf8");
  const sandbox: { console: Console; window?: unknown; __gosx_validate_scene_ir_strict?: (input: unknown) => { diagnostics: Array<{ code: string }> } } = { console };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, sandbox);
  const validate = sandbox.__gosx_validate_scene_ir_strict!;
  assert.equal(typeof validate, "function");
  const result = validate({
    points: [{
      id: "pts",
      count: 1,
      compressedPositions: [{ packed: [1], norm: 0, maxVal: 255, count: 3, bitWidth: 8 }],
    }],
  });
  assert.ok(
    result.diagnostics.some((d) => d.code === "scene.compression.packed_truncated"),
    "expected packed_truncated diagnostic, got: " + result.diagnostics.map((d) => d.code).join(",")
  );
});

test("w2-F6: progressive mode without a preview falls back to the full compressed data at mount", () => {
  const { api } = bootScene();
  const transformValues = Array.from({ length: 16 }, (_, i) => i + 1);
  const props: SceneProps = {
    compression: { progressive: true, bitWidth: 2 },
    points: [{ id: "pts", count: 1, compressedPositions: chunk([10, 20, 30]), compressedSizes: chunk([7, 8]) }],
    instancedMeshes: [{ id: "m", count: 1, transformStride: 16, compressedTransforms: chunk(transformValues) }],
    animations: [{
      name: "anim",
      channels: [{ compressedTimes: chunk([0, 1]), compressedValues: chunk([5, 6, 7]) }],
    }],
  };
  api.sceneDecompressProps(props);
  assert.deepEqual([...props.points![0].positions!], [10, 20, 30], "positions decoded without a preview");
  assert.deepEqual([...props.points![0].sizes!], [7, 8], "sizes decoded without a preview");
  assert.deepEqual([...props.instancedMeshes![0].transforms!], transformValues, "transforms decoded without a preview");
  assert.deepEqual([...props.animations![0].channels[0].times!], [0, 1], "animation times decoded without a preview");
  assert.deepEqual([...props.animations![0].channels[0].values!], [5, 6, 7], "animation values decoded without a preview");
});

test("w2-F7: progressive transform upgrade reinterleaves lanes like the preview path", () => {
  const { api } = bootScene();
  // Two instances, stride 16. Lane packing is [m0[0], m1[0], m0[1], m1[1], ...].
  const lanePack = (m0: number[], m1: number[]): number[] => {
    const out: number[] = [];
    for (let c = 0; c < 16; c++) out.push(m0[c], m1[c]);
    return out;
  };
  const preview0 = Array.from({ length: 16 }, (_, i) => i + 1); preview0[12] = 10;
  const preview1 = Array.from({ length: 16 }, (_, i) => i + 41); preview1[12] = 20;
  const full0 = Array.from({ length: 16 }, (_, i) => i + 101); full0[12] = 100;
  const full1 = Array.from({ length: 16 }, (_, i) => i + 141); full1[12] = 200;
  const props: SceneProps = {
    compression: { progressive: true },
    instancedMeshes: [{
      id: "m",
      count: 2,
      transformStride: 16,
      previewTransforms: chunk(lanePack(preview0, preview1)),
      compressedTransforms: chunk(lanePack(full0, full1)),
    }],
  };
  api.sceneDecompressProps(props);
  const entry = props.instancedMeshes![0];
  assert.deepEqual([...entry.transforms!], [...preview0, ...preview1], "preview is interleaved per instance");
  api.sceneUpgradeProgressive(props);
  assert.deepEqual([...entry.transforms!], [...full0, ...full1], "upgrade keeps each instance's matrix intact");
  assert.equal(entry.transforms![12], 100, "first instance translation after upgrade");
  assert.equal(entry.transforms![16 + 12], 200, "second instance translation after upgrade");
});

test("w2-F5: progressive upgrade installs full data into the live normalized records", () => {
  const { api } = bootScene();
  assert.equal(typeof api.createSceneState, "function");
  const props = {
    compression: { progressive: true },
    points: [{
      id: "pts",
      count: 1,
      previewPositions: chunk([0, 1, 0], 2),
      compressedPositions: chunk([0, 200, 0]),
    }],
  };
  const state = api.createSceneState(props);
  assert.deepEqual([...state.points[0].positions], [0, 85, 0], "preview positions at mount");
  state.points[0]._cachedPos = new Float32Array(state.points[0].positions);
  api.sceneUpgradeProgressive(props, state);
  assert.equal(state.points[0].positions[1], 200, "live record carries the full-resolution coordinate");
  assert.equal(state.points[0]._cachedPos, undefined, "stale typed-array cache was invalidated");
});

test("w2-F8: point LOD arrays survive normalization and sceneApplyLOD switches by distance", () => {
  const { api } = bootScene();
  assert.equal(typeof api.createSceneState, "function");
  assert.equal(typeof api.sceneApplyLOD, "function");
  const props = {
    compression: { lod: true, lodThreshold: 20 },
    points: [{
      id: "pts",
      count: 1,
      previewPositions: chunk([0, 1, 0], 2),
      compressedPositions: chunk([0, 200, 0]),
    }],
  };
  const state = api.createSceneState(props);
  const entry = state.points[0];
  assert.ok(entry._fullPositions, "full positions carried into the normalized record");
  assert.ok(entry._previewPositions, "preview positions carried into the normalized record");
  assert.equal(entry._lodThreshold, 20, "LOD threshold carried into the normalized record");
  api.sceneApplyLOD(entry, 100, 0, 0);
  assert.deepEqual([...entry.positions], [0, 85, 0], "far camera uses preview positions");
  entry._cachedPos = new Float32Array(entry.positions);
  api.sceneApplyLOD(entry, 0, 0, 0);
  assert.deepEqual([...entry.positions], [0, 200, 0], "near camera switches to full positions");
  assert.equal(entry._cachedPos, undefined, "position cache invalidated on switch");
  api.sceneApplyLOD(entry, 100, 0, 0);
  assert.deepEqual([...entry.positions], [0, 85, 0], "far camera switches back to preview positions");
});

test("compression LOD without progressive switches instances and keeps sizes and clip keys full", () => {
  const { api } = bootScene();
  // Two instances whose x the preview rounds; lanes are [m0[i], m1[i], ...].
  const lanes = (x0: number, x1: number): number[] => Array.from({ length: 32 }, (_, i) => (i === 24 ? x0 : i === 25 ? x1 : 0));
  const props = {
    compression: { lod: true, lodThreshold: 20 },
    points: [{ id: "pts", count: 1, previewPositions: chunk([0, 1, 0], 2), compressedPositions: chunk([0, 200, 0]), previewSizes: chunk([1, 2], 2), compressedSizes: chunk([7, 8]) }],
    instancedMeshes: [{ id: "m", count: 2, transformStride: 16, previewTransforms: chunk(lanes(0, 85)), compressedTransforms: chunk(lanes(10, 70)) }],
    animations: [{ name: "a", channels: [{ compressedTimes: chunk([0, 9]), compressedValues: chunk([5, 6]), previewTimes: chunk([0, 1], 2), previewValues: chunk([0, 1], 2) }] }],
  };
  const state = api.createSceneState(props);
  const channel = state.animations[0].channels[0];
  assert.deepEqual([...state.points[0].sizes], [7, 8], "point sizes");
  assert.deepEqual([[...channel.times], [...channel.values]], [[0, 9], [5, 6]], "clip keys");

  const mesh = state.instancedMeshes[0];
  const xs = () => [mesh.transforms[12], mesh.transforms[28]];
  const cases: Array<{ camera: number; parent?: number[]; want: number[] }> = [
    { camera: 40, want: [10, 70] },
    { camera: 100, want: [0, 85] },
    // The centre of the batch, 40, stands at 140 inside this group.
    { camera: 140, parent: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 0, 0, 1], want: [10, 70] },
  ];
  for (const c of cases) {
    mesh._cachedTransforms = new Float32Array(32);
    api.sceneApplyLOD(mesh, c.camera, 0, 0, c.parent);
    assert.deepEqual(xs(), c.want, "camera at " + c.camera);
  }
});

function bootTextLayout() {
  const env = createContext({});
  runScript(bootstrapSource, env.context, "bootstrap.js");
  runScript(bootstrapFeatureTextLayoutSource, env.context, "bootstrap-feature-textlayout.js");
  return env.context.__gosx.textLayout;
}

test("w2-F4: adjacent opening and closing punctuation keeps source order in layout", () => {
  const layout = bootTextLayout().layout;
  for (const text of ["A()B", "A（）B"]) {
    const result = layout(text, "12px serif", 10000, "pre", 1);
    const joined = result.lines.map((line: { text: string }) => line.text).join("");
    assert.equal(joined, text, "layout of " + JSON.stringify(text) + " preserves order");
    assert.equal(result.lines[0].byteStart, 0);
    assert.equal(result.lines[0].runeStart, 0);
    assert.equal(result.lines[0].byteEnd, result.byteLen, "byte range covers the original text");
    assert.equal(result.lines[0].runeEnd, result.runeCount, "rune range covers the original text");
  }
});

test("w2-F16: text layout cache keys cannot collide across a newline field boundary", () => {
  const api = bootTextLayout();
  const firstText = "x\n12px";
  const secondText = "x";
  const fontA = "serif";
  const fontB = "12px\nserif";
  const first = api.layout(firstText, fontA, 10000, "pre", 1);
  assert.equal(first.lineCount, 2, "first request lays out two lines");
  const second = api.layout(secondText, fontB, 10000, "pre", 1);
  assert.equal(second.lineCount, 1, "second layout describes one line, not the cached first result");
  assert.equal(second.lines[0].text, "x");
  const metrics = api.metrics(secondText, fontB, 10000, "pre", 1);
  assert.ok(metrics, "metrics entry point answers the second request");
  const ranges = api.ranges(secondText, fontB, 10000, "pre", 1);
  assert.ok(ranges, "ranges entry point answers the second request");
});

test("w2-F14: a late texture image load after renderer disposal uploads nothing", () => {
  const source = fs.readFileSync(path.join(__dirname, "bootstrap-src", "16e-scene-webgl-legacy.ts"), "utf8");
  const start = source.indexOf("function sceneWebGLTextureRecord(");
  const end = source.indexOf("function createSceneWorldWebGLPasses(", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const notifications: Array<[string, boolean]> = [];
  const images: FakeImage[] = [];
  class FakeImage {
    onload: () => void = () => {};
    onerror: () => void = () => {};
    constructor() { images.push(this); }
  }
  const glCalls = { bindTexture: 0, texImage2D: 0, deleteTexture: 0 };
  const gl = {
    createTexture: () => ({ texture: true }),
    bindTexture: () => { glCalls.bindTexture += 1; },
    texImage2D: () => { glCalls.texImage2D += 1; },
    texParameteri: () => {},
    deleteTexture: () => { glCalls.deleteTexture += 1; },
    deleteBuffer: () => {},
    deleteProgram: () => {},
  };
  const sandbox = {
    console,
    Image: FakeImage,
    Uint8Array,
    notifySceneTextureLoaded: (key: string, ok: boolean) => { notifications.push([key, ok]); },
  };
  vm.createContext(sandbox);
  const slice = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const fns = vm.runInContext(slice + "\n;({ sceneWebGLTextureRecord, disposeSceneWebGLRenderer });", sandbox);
  const resources = {
    textureCache: new Map(),
    texture2D: 1,
    textureMinFilter: 2,
    textureMagFilter: 3,
    textureWrapS: 4,
    textureWrapT: 5,
    linearFilter: 6,
    clampToEdge: 7,
    rgbaFormat: 8,
    unsignedByte: 9,
    fallbackBuffers: null,
    surfaceBuffers: null,
    thickLineBuffers: null,
    passBuffers: { staticOpaque: null, alpha: null, additive: null, dynamicOpaque: null },
  };
  const record = fns.sceneWebGLTextureRecord(gl, resources, "tex.png");
  assert.equal(images.length, 1, "one image load is pending");
  fns.disposeSceneWebGLRenderer(gl, {}, resources);
  assert.equal(record.disposed, true, "disposal marks the pending record");
  assert.equal(glCalls.deleteTexture, 1, "the texture was deleted once");
  glCalls.bindTexture = 0;
  glCalls.texImage2D = 0;
  notifications.length = 0;
  images[0].onload();
  assert.equal(glCalls.bindTexture, 0, "no bind after disposal");
  assert.equal(glCalls.texImage2D, 0, "no upload after disposal");
  assert.deepEqual(notifications, [], "no load notification after disposal");
  images[0].onerror();
  assert.deepEqual(notifications, [], "no error notification after disposal");
});
