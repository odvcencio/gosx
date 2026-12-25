"use strict";

// Alpha-masked mesh materials. These tests execute the actual production
// fragments inside a VM; they do not reimplement the production algorithms.
// They cover normalization, glTF extraction, opaque/depth routing, overrides,
// and the zero-opacity visibility gates; renderer shader behavior is covered
// by the focused material-render tests.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { stripTypeScriptTypes } = require("node:module");
const ts = require("../runtime/node_modules/typescript");
const { loadMaterialOverride } = require("./scene3d-material-override-fixture.ts");
const { readSceneMountWebGLSource } = require("./scene3d-test-source.ts");

type Context = import("node:vm").Context;
/** The fields of an authored object, model or material that decide masking and hiding. */
interface Cutoff { alphaCutoff?: string | number | null }
interface AuthoredObject extends Cutoff {
  material?: string | Cutoff;
  opacity?: number;
  visible?: boolean;
  _modelHidden?: boolean;
  scaleX?: number;
  scaleY?: number;
  scaleZ?: number;
}
interface GLTFMaterial extends Cutoff { alphaMode?: string; pbrMetallicRoughness: { baseColorFactor: number[] } }

const srcDir = path.join(__dirname, "bootstrap-src");
const SHARED_API_EXPORT_MARKER = "// Scene3D shared API";

function readBootstrapSource(name: string) {
  return fs.readFileSync(path.join(srcDir, name), "utf8");
}

function readRuntimeSource(name: string) {
  if (name.endsWith("mount-webgl.ts")) return readSceneMountWebGLSource();
  return fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", name), "utf8");
}

// Match the production TypeScript syntax before evaluating the real loader.
const { readSceneGLTFSource } = require("./scene3d-test-source.ts");
const gltfSource = ts.transpileModule(readSceneGLTFSource(), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

// The core's trailing export block reads engine-frame helpers that only
// exist in the assembled monolith; everything under test sits above that
// marker, so trim exactly there as the existing material tests do.
function trimBeforeSharedApiExport(source: string) {
  const at = source.indexOf(SHARED_API_EXPORT_MARKER);
  assert.ok(at >= 0, "core '// Scene3D shared API' export marker located");
  return source.slice(0, at);
}

// Extract the source region between two explicit markers so mount-webgl
// fragments can be evaluated without the engine-frame monolith tail.
function sliceBetween(source: string, startMarker: string, endMarker: string) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, "start marker located: " + startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, "end marker located after start: " + endMarker);
  return source.slice(start, end);
}

function runFragment(context: Context, source: string, filename: string) {
  vm.runInContext(stripTypeScriptTypes(source, { mode: "strip" }), context, { filename });
}

const SCENE_FRAGMENT_FILES = [
  "10-runtime-primitives.ts",
  "10-runtime-scene-utils.ts",
  "11-scene-math.ts",
  "12-scene-geometry.ts",
  "13-scene-material.ts",
];

// Scene-side context: the material fragment plus its production
// dependencies, loaded whole in chunk order exactly as the runtime
// assembles them.
function createSceneCoreContext() {
  const context = vm.createContext({ console, window: {} });
  for (const name of SCENE_FRAGMENT_FILES) {
    runFragment(context, readBootstrapSource(name), name);
  }
  runFragment(context,
    trimBeforeSharedApiExport(readBootstrapSource("10-runtime-scene-core.ts")),
    "10-runtime-scene-core.ts");
  runFragment(context, readBootstrapSource("15b-scene-planner.ts"), "15b-scene-planner.ts");
  // Mount-side model hide-gate fragment: the actual production mount-webgl
  // model-hidden functions, sliced between stable function markers so no
  // engine-frame monolith tail is evaluated. They call only helpers already
  // present in the scene-core context loaded above.
  runFragment(context,
    sliceBetween(readRuntimeSource("mount-webgl.ts"),
      "function sceneModelMaxScale",
      "function sceneModelTransformMatrix"),
    "mount-webgl.ts#scene-model-hidden");
  return context;
}

// Loader-side context: math + glTF only, matching the existing loader
// tests. glTF alpha-cutoff extraction must not depend on the material
// fragment, so the loader context deliberately omits it.
function createLoaderContext() {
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
      declare parts: BlobPart[];
      declare type: string | undefined;
      constructor(parts: BlobPart[], options?: BlobPropertyBag) {
        this.parts = parts;
        this.type = options && options.type;
      }
    },
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.URL = { createObjectURL: () => "blob:fake" };

  const context = vm.createContext(sandbox);
  runFragment(context, readBootstrapSource("11-scene-math.ts"), "11-scene-math.ts");
  runFragment(context, gltfSource, "gltf.ts");
  return { context, warnings };
}

function callIn(context: Context, expression: string) {
  return vm.runInContext(expression, context, { filename: "scene3d-alpha-mask-expression.js" });
}

test("sceneObjectMaterialProfile retains earlier profiles and unlit drives key and planner hash", () => {
  const scene = createSceneCoreContext();
  const scenarioJson = callIn(scene, "(function () {" +
    "const raw = { unlit: true };" +
    "const profileTrue = sceneObjectMaterialProfile(raw);" +
    "raw.unlit = false;" +
    "const profileFalse = sceneObjectMaterialProfile(raw);" +
    "const profileDefault = sceneObjectMaterialProfile({});" +
    "const profileStringFalse = sceneObjectMaterialProfile({ unlit: 'false' });" +
    "const keys = {" +
    "  omitted: sceneMaterialProfileKey(profileDefault)," +
    "  falseKey: sceneMaterialProfileKey(profileFalse)," +
    "  stringFalse: sceneMaterialProfileKey(profileStringFalse)," +
    "  trueKey: sceneMaterialProfileKey(profileTrue)" +
    "};" +
    "const hashes = {" +
    "  omitted: scenePlannerHashMaterial(0, { key: 'stable' })," +
    "  falseHash: scenePlannerHashMaterial(0, { key: 'stable', unlit: false })," +
    "  stringFalse: scenePlannerHashMaterial(0, { key: 'stable', unlit: 'false' })," +
    "  trueHash: scenePlannerHashMaterial(0, { key: 'stable', unlit: true })" +
    "};" +
    "return JSON.stringify({" +
    "  defaultUnlit: profileDefault.unlit," +
    "  stringFalseUnlit: profileStringFalse.unlit," +
    "  retainedTrueUnlit: profileTrue.unlit," +
    "  toggledFalseUnlit: profileFalse.unlit," +
    "  keys: keys," +
    "  hashes: hashes" +
    "});" +
  "})()");
  const scenario = JSON.parse(scenarioJson);

  assert.equal(scenario.defaultUnlit, false);
  assert.equal(scenario.stringFalseUnlit, false);
  assert.equal(scenario.retainedTrueUnlit, true);
  assert.equal(scenario.toggledFalseUnlit, false);

  assert.equal(scenario.keys.omitted, scenario.keys.falseKey);
  assert.equal(scenario.keys.stringFalse, scenario.keys.falseKey);
  assert.notEqual(scenario.keys.trueKey, scenario.keys.falseKey);

  assert.equal(scenario.hashes.omitted, scenario.hashes.falseHash);
  assert.equal(scenario.hashes.stringFalse, scenario.hashes.falseHash);
  assert.notEqual(scenario.hashes.trueHash, scenario.hashes.falseHash);
});

test("sceneApplyMaterialOverride normalizes unlit fallbacks without mutating raws, models, or override sources", () => {
  const scene = createSceneCoreContext();
  loadMaterialOverride(scene);

  const scenarioJson = callIn(scene, "(function () {" +
    "const raw = { material: { unlit: true, ior: 2.42, alphaCutoff: 0.5 } };" +
    "const inputs = [{ unlit: false }, { material: { unlit: false } }, { unlit: 'false' }, {}, { unlit: undefined }, { unlit: 'bogus' }];" +
    "const cases = [];" +
    "for (let index = 0; index < inputs.length; index += 1) {" +
    "  const modelInput = inputs[index];" +
    "  const rawBefore = JSON.stringify(raw);" +
    "  const modelBefore = JSON.stringify(modelInput);" +
    "  const normalizedModel = normalizeSceneModel(modelInput, 0);" +
    "  const normalizedBefore = JSON.stringify(normalizedModel);" +
    "  const applied = sceneApplyMaterialOverride(raw, normalizedModel);" +
    "  cases.push({" +
    "    modelBefore: modelBefore," +
    "    modelAfter: JSON.stringify(modelInput)," +
    "    rawBefore: rawBefore," +
    "    rawAfter: JSON.stringify(raw)," +
    "    normalizedBefore: normalizedBefore," +
    "    normalizedAfter: JSON.stringify(normalizedModel)," +
    "    materialUnlit: applied.material ? applied.material.unlit : undefined," +
    "    ior: applied.material ? applied.material.ior : undefined," +
    "    alphaCutoff: applied.material ? applied.material.alphaCutoff : undefined" +
    "  });" +
    "}" +
    "const rawDirect = { material: { unlit: true } };" +
    "const directOverride = { unlit: 'false' };" +
    "const directApplied = sceneApplyMaterialOverride(rawDirect, directOverride);" +
    "const direct = {" +
    "  materialUnlit: directApplied.material ? directApplied.material.unlit : undefined," +
    "  overrideUnlitAfter: directOverride.unlit," +
    "  overrideOwnUnlit: Object.prototype.hasOwnProperty.call(directOverride, 'unlit')" +
    "};" +
    "const batchFalse = normalizeSceneInstancedGLBMeshEntry({ src: 'x.glb', instances: [{}], unlit: false }, 0, { unlit: true });" +
    "const batchUndefined = normalizeSceneInstancedGLBMeshEntry({ src: 'x.glb', instances: [{}], unlit: undefined }, 0, { unlit: true });" +
    "const batchOmitted = normalizeSceneInstancedGLBMeshEntry({ src: 'x.glb', instances: [{}] }, 0);" +
    "const falseModels = sceneInstancedGLBMeshToModels(batchFalse, 0);" +
    "const undefinedModels = sceneInstancedGLBMeshToModels(batchUndefined, 0);" +
    "const omittedModels = sceneInstancedGLBMeshToModels(batchOmitted, 0);" +
    "const batch = {" +
    "  falseCase: {" +
    "    unlit: batchFalse.unlit," +
    "    modelUnlit: falseModels[0].materialOverride ? falseModels[0].materialOverride.unlit : null" +
    "  }," +
    "  undefinedCase: {" +
    "    unlit: batchUndefined.unlit," +
    "    modelUnlit: undefinedModels[0].materialOverride ? undefinedModels[0].materialOverride.unlit : null" +
    "  }," +
    "  omittedCase: {" +
    "    hasOwnUnlit: Object.prototype.hasOwnProperty.call(batchOmitted, 'unlit')," +
    "    overrideIsNull: omittedModels[0].materialOverride === null," +
    "    modelOverrideHasUnlit: omittedModels[0].materialOverride" +
    "      ? Object.prototype.hasOwnProperty.call(omittedModels[0].materialOverride, 'unlit')" +
    "      : false" +
    "  }" +
    "};" +
    "return JSON.stringify({ cases: cases, direct: direct, batch: batch });" +
    "})()");
  const scenario = JSON.parse(scenarioJson);

  const expectedUnlit = [false, false, false, true, true, true];
  assert.strictEqual(scenario.cases.length, expectedUnlit.length);
  for (let index = 0; index < expectedUnlit.length; index += 1) {
    assert.strictEqual(scenario.cases[index].materialUnlit, expectedUnlit[index],
      "case " + index + " unlit");
    assert.strictEqual(scenario.cases[index].ior, 2.42, "case " + index + " ior preserved");
    assert.strictEqual(scenario.cases[index].alphaCutoff, 0.5, "case " + index + " cutoff preserved");
    assert.strictEqual(scenario.cases[index].rawAfter, scenario.cases[index].rawBefore,
      "case " + index + " raw snapshot unchanged");
    assert.strictEqual(scenario.cases[index].modelAfter, scenario.cases[index].modelBefore,
      "case " + index + " model input snapshot unchanged");
    assert.strictEqual(scenario.cases[index].normalizedAfter, scenario.cases[index].normalizedBefore,
      "case " + index + " normalized model snapshot unchanged");
  }

  assert.strictEqual(scenario.direct.materialUnlit, false);
  assert.strictEqual(scenario.direct.overrideUnlitAfter, "false");
  assert.strictEqual(scenario.direct.overrideOwnUnlit, true);

  assert.strictEqual(scenario.batch.falseCase.unlit, false);
  assert.strictEqual(scenario.batch.falseCase.modelUnlit, false);
  assert.strictEqual(scenario.batch.undefinedCase.unlit, true);
  assert.strictEqual(scenario.batch.undefinedCase.modelUnlit, true);
  assert.strictEqual(scenario.batch.omittedCase.hasOwnUnlit, false);
  assert.ok(scenario.batch.omittedCase.overrideIsNull || !scenario.batch.omittedCase.modelOverrideHasUnlit,
    "omitted no-fallback converted model override carries no unlit field");
});

test("normalizeSceneObject keeps raw intact while glTF unlit/MASK/IOR feed the material profile", () => {
  const { context } = createLoaderContext();
  const recordJson = callIn(context,
    "JSON.stringify(gltfExtractMaterial({ asset: { version: '2.0' }, materials: [{ " +
    "alphaMode: 'MASK', alphaCutoff: 0.5, " +
    "extensions: { KHR_materials_unlit: {}, KHR_materials_ior: { ior: 2.42 } } }] }, 0, null))");
  const scene = createSceneCoreContext();
  const res = callIn(scene,
    "(function (recordJson) {" +
    "  var rec = JSON.parse(recordJson);" +
    "  var raw = { kind: 'box', materialKind: 'standard', material: rec };" +
    "  var before = JSON.stringify(raw);" +
    "  var normalized = normalizeSceneObject(raw, 0);" +
    "  var after = JSON.stringify(raw);" +
    "  var profile = sceneObjectMaterialProfile(normalized);" +
    "  var bareProfile = sceneObjectMaterialProfile(normalizeSceneObject({ kind: 'box', materialKind: 'standard' }, 0));" +
    "  return JSON.stringify({ before: before, after: after, profile: profile, bareProfile: bareProfile });" +
    "})(" + JSON.stringify(recordJson) + ")");
  const out = JSON.parse(res);
  assert.equal(out.before, out.after, "normalizeSceneObject must not mutate the raw object");
  assert.equal(out.profile.unlit, true);
  assert.equal(out.profile.kind, "standard");
  assert.equal(out.profile.alphaCutoff, 0.5);
  assert.equal(out.profile.ior, 2.42);
  assert.equal(out.bareProfile.unlit, false, "absent unlit extension normalizes to false");
  assert.equal(out.bareProfile.ior, 1.5, "absent IOR extension falls back to the default");
});

test("unlit inheritance contract across normalizers and named material application", () => {
  const context = createSceneCoreContext();
  const res = callIn(context,
    "(function () {" +
    "  var cases = [" +
    "    { raw: { unlit: true }, fallback: null, expected: true }," +
    "    { raw: { unlit: false }, fallback: null, expected: false }," +
    "    { raw: { unlit: 'false' }, fallback: null, expected: false }," +
    "    { raw: { unlit: undefined }, fallback: { unlit: true }, expected: true }," +
    "    { raw: {}, fallback: { unlit: true }, expected: true }," +
    "    { raw: { unlit: 'bogus' }, fallback: { unlit: true }, expected: true }," +
    "    { raw: {}, fallback: null, expected: false }," +
    "    { raw: { material: { unlit: true } }, fallback: null, expected: true }," +
    "    { raw: { material: { unlit: false } }, fallback: null, expected: false }," +
    "    { raw: { material: { unlit: 'false' } }, fallback: null, expected: false }" +
    "  ];" +
    "  var normalizers = [normalizeSceneObject, normalizeSceneInstancedMeshEntry];" +
    "  for (var n = 0; n < normalizers.length; n++) {" +
    "    for (var i = 0; i < cases.length; i++) {" +
    "      var out = normalizers[n](cases[i].raw, 0, cases[i].fallback);" +
    "      if (out.unlit !== cases[i].expected) {" +
    "        return JSON.stringify({ ok: false, normalizer: n, case: i });" +
    "      }" +
    "    }" +
    "  }" +
    "  var omitted = normalizeSceneMaterialRecord({}, 0, null);" +
    "  var ownUndefined = normalizeSceneMaterialRecord({ unlit: undefined }, 0, null);" +
    "  var inheritedOwn = normalizeSceneMaterialRecord({ unlit: undefined }, 0, { unlit: true });" +
    "  var inheritedOmitted = normalizeSceneMaterialRecord({}, 0, { unlit: true });" +
    "  var explicitFalse = normalizeSceneMaterialRecord({ unlit: false }, 0, { unlit: true });" +
    "  var preserved = sceneApplyNamedMaterialToObject({ unlit: true }, { kind: 'standard' });" +
    "  var cleared = sceneApplyNamedMaterialToObject({ unlit: true }, { kind: 'standard', unlit: false });" +
    "  return JSON.stringify({" +
    "    ok: true," +
    "    omittedAbsent: !Object.prototype.hasOwnProperty.call(omitted, 'unlit')," +
    "    ownUndefinedAbsent: !Object.prototype.hasOwnProperty.call(ownUndefined, 'unlit')," +
    "    inheritedOwn: inheritedOwn.unlit," +
    "    inheritedOmitted: inheritedOmitted.unlit," +
    "    explicitFalse: explicitFalse.unlit," +
    "    preserved: preserved.unlit," +
    "    cleared: cleared.unlit" +
    "  });" +
    "})()");
  const out = JSON.parse(res);
  assert.ok(out.ok, "unlit mismatch at normalizer " + out.normalizer + " case " + out.case);
  assert.equal(out.omittedAbsent, true, "omission without fallback leaves unlit absent");
  assert.equal(out.ownUndefinedAbsent, true, "own undefined without fallback leaves unlit absent");
  assert.equal(out.inheritedOwn, true, "own undefined inherits fallback true");
  assert.equal(out.inheritedOmitted, true, "omission inherits fallback true");
  assert.equal(out.explicitFalse, false, "explicit false overrides fallback true");
  assert.equal(out.preserved, true, "named application without unlit preserves the object flag");
  assert.equal(out.cleared, false, "named application with explicit false clears the object flag");
});

test("keyed material hashing keeps alphaCutoff states distinct", () => {
  const context = createSceneCoreContext();
  const res = callIn(context,
    "(function () {" +
    "  const h = (alphaCutoff) => scenePlannerHashMaterial(0, { key: 'k', kind: 'standard', alphaCutoff: alphaCutoff });" +
    "  return {" +
    "    omitted: h(undefined)," +
    "    disabled: h(null)," +
    "    zero: h(0)," +
    "    fine: h(0.3)," +
    "    finer: h(0.3000001)," +
    "    css: h('0.3')," +
    "    cssVar: h(' var(--cut) ')," +
    "    over: h(1.5)" +
    "  };" +
    "})()");

  // Omitted and explicit null both normalize to the disabled state.
  assert.equal(res.omitted, res.disabled);
  // Disabled stays distinct from an explicit 0.
  assert.notEqual(res.zero, res.disabled);
  assert.notEqual(res.zero, res.omitted);
  // Exact serialization keeps close cutoffs distinct even with material.key.
  assert.notEqual(res.fine, res.finer);
  assert.notEqual(res.fine, res.zero);
  assert.notEqual(res.fine, res.disabled);
  // A CSS-authored cutoff string is not the disabled state.
  assert.notEqual(res.css, res.disabled);
  // Actual CSS var strings and values above 1 remain distinct hashed states.
  assert.notEqual(res.cssVar, res.disabled);
  assert.notEqual(res.cssVar, res.fine);
  assert.notEqual(res.over, res.fine);
  assert.notEqual(res.over, res.disabled);
});

test("alphaCutoff CSS resolution and signature invalidation across collections", () => {
  const context = createSceneCoreContext();
  const res = callIn(context,
    "(function () {" +
    "  const bundle = {" +
    "    materials: [{ id: 'm', alphaCutoff: 'var(--ac, 0.25)' }, { id: 'n', alphaCutoff: 'var(--missing-ac)' }]," +
    "    objects: [{ id: 'o', alphaCutoff: 'var(--oc, 0)' }]," +
    "    meshObjects: [{ id: 'p', alphaCutoff: 'var(--pc, 0.5)' }]," +
    "    instancedMeshes: [{ id: 'b', alphaCutoff: 'var(--bc, 0.75)' }]" +
    "  };" +
    "  const before = JSON.stringify(bundle);" +
  "  const state = { source: bundle, out: bundle, dynamic: false, patches: [], resolvedVars: {}, varTransitions: [], prevResolved: null, prevTransitions: [] };" +
    "  const css = { mount: null, sentinels: null, styles: null, hasComputedStyle: false, revision: 0, transitionFrame: 0 };" +
    "  sceneCSSResolveExplicitVars(state, css);" +
  "  const empty = { environment: null, lights: [], points: [], labels: [], sprites: [] };" +
  "  const sigFor = (collection, id) => {" +
  "    const base = Object.assign({}, empty);" +
  "    base[collection] = [{ id: id, alphaCutoff: 0.3 }];" +
  "    const at = (v) => { base[collection][0].alphaCutoff = v; return sceneCSSInputSignature(base); };" +
  "    return { fine: at(0.3), finer: at(0.3000001), zero: at(0), disabled: at(null), omitted: at(undefined) };" +
  "  };" +
    "  return {" +
    "    before: before, after: JSON.stringify(bundle)," +
    "    m: state.out.materials[0], n: state.out.materials[1], o: state.out.objects[0]," +
    "    p: state.out.meshObjects[0], b: state.out.instancedMeshes[0], dynamic: state.dynamic," +
  "    mats: sigFor('materials', 'm'), objs: sigFor('objects', 'o')," +
  "    meshes: sigFor('meshObjects', 'p'), inst: sigFor('instancedMeshes', 'b')" +
    "  };" +
    "})()");

  // Var fallbacks resolve on all four collections, including an explicit 0.
  assert.strictEqual(res.m.alphaCutoff, 0.25);
  assert.strictEqual(res.o.alphaCutoff, 0);
  assert.strictEqual(res.p.alphaCutoff, 0.5);
  assert.strictEqual(res.b.alphaCutoff, 0.75);
  // An unmatched var with no fallback keeps the authored string untouched.
  assert.strictEqual(res.n.alphaCutoff, "var(--missing-ac)");
  assert.strictEqual(res.dynamic, true);
  // Resolution rewrote the out copy, never the source bundle.
  assert.equal(res.before, res.after);

  // Signatures invalidate with only one collection changed per comparison,
  // distinguishing close values, undefined, null and 0 in each collection.
  for (const group of [res.mats, res.objs, res.meshes, res.inst]) {
    assert.notEqual(group.fine, group.finer);
    assert.notEqual(group.disabled, group.omitted);
    assert.notEqual(group.zero, group.disabled);
    assert.notEqual(group.zero, group.omitted);
  }
});

// plain strips VM realm prototypes so node:assert can compare values.
function plain(value: object) {
  return JSON.parse(JSON.stringify(value));
}

// --- scene-side numeric contract --------------------------------------------

test("sceneNormalizeMaterialAlphaCutoff normalizes cutoffs without coercing to 0", () => {
  const context = createSceneCoreContext();
  const normalize = (value: string, fallback: string) =>
    callIn(context, "sceneNormalizeMaterialAlphaCutoff(" + value + ", " + fallback + ")");

  // undefined inherits a validated fallback.
  assert.strictEqual(normalize("undefined", "0.25"), 0.25);
  assert.strictEqual(normalize("undefined", "'0.75'"), 0.75);
  assert.strictEqual(normalize("undefined", "null"), null);
  assert.strictEqual(normalize("undefined", "-1"), null);
  assert.strictEqual(normalize("undefined", "true"), null);
  assert.strictEqual(normalize("undefined", "undefined"), null);

  // Explicit null disables and never inherits.
  assert.strictEqual(normalize("null", "0.5"), null);

  // Finite numbers >= 0 are preserved, including 0 and values above 1
  // (no upper clamp).
  assert.strictEqual(normalize("0", "0.5"), 0);
  assert.strictEqual(normalize("1", "0.5"), 1);
  assert.strictEqual(normalize("1.5", "0.5"), 1.5);
  assert.strictEqual(normalize("100", "0.5"), 100);

  // Nonempty numeric strings are allowed; empty and invalid strings are not.
  assert.strictEqual(normalize("'0.33'", "0.5"), 0.33);
  assert.strictEqual(normalize("' 0.75 '", "0.5"), 0.75);
  assert.strictEqual(normalize("''", "0.25"), 0.25);
  assert.strictEqual(normalize("'abc'", "0.25"), 0.25);

  // Booleans, non-finite and negative values fall back safely.
  assert.strictEqual(normalize("true", "0.25"), 0.25);
  assert.strictEqual(normalize("false", "0.25"), 0.25);
  assert.strictEqual(normalize("NaN", "0.25"), 0.25);
  assert.strictEqual(normalize("Infinity", "0.25"), 0.25);
  assert.strictEqual(normalize("-Infinity", "0.25"), 0.25);
  assert.strictEqual(normalize("-0.1", "0.25"), 0.25);

  // CSS variable strings are trimmed and preserved via the shared machinery.
  assert.strictEqual(normalize("' var(--cutoff) '", "0.5"), "var(--cutoff)");
  assert.strictEqual(normalize("undefined", "' var(--fallback) '"), "var(--fallback)");
  assert.strictEqual(normalize("'bogus'", "' var(--fallback) '"), "var(--fallback)");
});

// --- profile and cache-key contract -----------------------------------------

test("sceneObjectMaterialProfile and sceneMaterialProfileKey carry distinct alpha cutoffs", () => {
  const context = createSceneCoreContext();
  const profile = (expr: string) => callIn(context, "sceneObjectMaterialProfile(" + expr + ")");
  const key = (expr: string) => callIn(context, "sceneMaterialProfileKey(sceneObjectMaterialProfile(" + expr + "))");

  assert.strictEqual(profile("{}").alphaCutoff, null);
  assert.strictEqual(profile("{alphaCutoff: null}").alphaCutoff, null);
  assert.strictEqual(profile("{alphaCutoff: 0}").alphaCutoff, 0);
  assert.strictEqual(profile("{alphaCutoff: 0.5}").alphaCutoff, 0.5);
  assert.strictEqual(profile("{alphaCutoff: 2}").alphaCutoff, 2);
  assert.strictEqual(profile("{alphaCutoff: '0.75'}").alphaCutoff, 0.75);
  assert.strictEqual(profile("{alphaCutoff: ' var(--cut) '}").alphaCutoff, "var(--cut)");
  assert.strictEqual(profile("{alphaCutoff: 'nope'}").alphaCutoff, null);

  // Disabled (null) never collides with an explicit 0 threshold.
  assert.notEqual(key("{}"), key("{alphaCutoff: 0}"));
  assert.equal(key("{alphaCutoff: null}"), key("{}"));

  // Full precision: no toFixed quantization on the cutoff slot.
  assert.notEqual(key("{alphaCutoff: 0.3}"), key("{alphaCutoff: 0.30000000000000004}"));

  // Numeric strings and numbers normalize onto the same cached material.
  assert.equal(key("{alphaCutoff: 0.5}"), key("{alphaCutoff: '0.5'}"));

  // CSS variables keep their trimmed form in the key.
  assert.ok(key("{alphaCutoff: ' var(--cut) '}").includes("var(--cut)"));
});

// --- glTF extraction ----------------------------------------------------------

function materialDoc(material: GLTFMaterial) {
  return { asset: { version: "2.0" }, materials: [material] };
}

test("gltfExtractMaterial carries alphaCutoff on MASK only", () => {
  const { context } = createLoaderContext();
  const extract = (material: GLTFMaterial) =>
    plain(callIn(context, "gltfExtractMaterial(" + JSON.stringify(materialDoc(material)) + ", 0, null)"));
  const hasCutoff = (record: object) => Object.prototype.hasOwnProperty.call(record, "alphaCutoff");

  const def = extract({ alphaMode: "MASK", pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0.4] } });
  assert.equal(def.alphaMode, "MASK");
  assert.equal(def.opacity, 0.4);
  assert.equal(def.alphaCutoff, 0.5);

  assert.equal(extract({ alphaMode: "MASK", alphaCutoff: 0, pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } }).alphaCutoff, 0);
  assert.equal(extract({ alphaMode: "MASK", alphaCutoff: 1, pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } }).alphaCutoff, 1);
  assert.equal(extract({ alphaMode: "MASK", alphaCutoff: 2.5, pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } }).alphaCutoff, 2.5);

  // No numeric-string coercion in glTF; malformed authored values default.
  assert.equal(extract({ alphaMode: "MASK", alphaCutoff: "0.4", pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } }).alphaCutoff, 0.5);
  assert.equal(extract({ alphaMode: "MASK", alphaCutoff: -1, pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } }).alphaCutoff, 0.5);
  assert.equal(extract({ alphaMode: "MASK", alphaCutoff: null, pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1] } }).alphaCutoff, 0.5);

  // Non-finite authored values (evaluated inside the VM so they survive
  // without JSON) also default.
  assert.equal(callIn(context,
    'gltfExtractMaterial({asset:{version:"2.0"},materials:[{alphaMode:"MASK",alphaCutoff:NaN,pbrMetallicRoughness:{baseColorFactor:[1,1,1,1]}}]}, 0, null).alphaCutoff'), 0.5);
  assert.equal(callIn(context,
    'gltfExtractMaterial({asset:{version:"2.0"},materials:[{alphaMode:"MASK",alphaCutoff:Infinity,pbrMetallicRoughness:{baseColorFactor:[1,1,1,1]}}]}, 0, null).alphaCutoff'), 0.5);

  // OPAQUE/BLEND/omitted never receive a cutoff, even when authored, and
  // factor opacity behavior is unchanged (OPAQUE pins to 1).
  const modes = ["OPAQUE", "BLEND", null];
  for (const mode of modes) {
    const material = mode === null
      ? { alphaCutoff: 0.3, pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0.25] } }
      : { alphaMode: mode, alphaCutoff: 0.3, pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0.25] } };
    const record = extract(material);
    assert.equal(hasCutoff(record), false, String(mode));
    if (mode === "OPAQUE") {
      assert.equal(record.opacity, 1);
    }
  }
});

test("gltfIsAlphaMaterial excludes MASK and preserves BLEND/unknown behavior", () => {
  const { context } = createLoaderContext();
  assert.equal(callIn(context, 'gltfIsAlphaMaterial({ alphaMode: "MASK", opacity: 0.4 })'), false);
  assert.equal(callIn(context, 'gltfIsAlphaMaterial({ alphaMode: "MASK", opacity: 1 })'), false);
  assert.equal(callIn(context, 'gltfIsAlphaMaterial({ alphaMode: "BLEND", opacity: 1 })'), true);
  assert.equal(callIn(context, 'gltfIsAlphaMaterial({ alphaMode: "OPAQUE", opacity: 0.5 })'), true);
  assert.equal(callIn(context, 'gltfIsAlphaMaterial({ alphaMode: "OPAQUE", opacity: 1 })'), false);
  assert.equal(callIn(context, 'gltfIsAlphaMaterial({ alphaMode: "CUSTOM", opacity: 0.5 })'), true);
  assert.equal(callIn(context, 'gltfIsAlphaMaterial({ alphaMode: "CUSTOM", opacity: 1 })'), false);
});

// One shared in-memory scene: points mode 0, LINE_STRIP mode 3, triangles
// mode 4 over a single 3-vertex noncollinear accessor.
function alphaSceneDoc(material: GLTFMaterial) {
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

test("MASK materials map to the opaque pass and never mutate the source doc", () => {
  const { context } = createLoaderContext();
  const doc = JSON.stringify(alphaSceneDoc({
    alphaMode: "MASK",
    alphaCutoff: 0.25,
    pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 0.4] },
  }));
  const res = plain(callIn(context,
    "(function () {" +
    "  var docObj = " + doc + ";" +
    "  var before = JSON.stringify(docObj);" +
    "  var scene = gltfExtractScene(docObj, new Float32Array([0,0,0, 1,0,0, 0,1,0]).buffer);" +
    "  return { before: before, after: JSON.stringify(docObj), scene: scene };" +
    "})()"));

  assert.equal(res.before, res.after, "gltfExtractScene mutated the source doc");

  const mesh = res.scene.objects.find((o: { kind: string }) => o.kind === "gltf-mesh");
  const lines = res.scene.objects.find((o: { kind: string }) => o.kind === "lines");
  assert.ok(mesh && lines);

  assert.equal(mesh.material.alphaCutoff, 0.25);
  assert.equal(mesh.material.opacity, 0.4);
  // MASK stays out of the blended alpha pass on every primitive class.
  assert.equal(mesh.renderPass, "opaque");
  assert.equal(lines.blendMode, "");
  assert.equal(lines.opacity, 0.4);
  assert.equal(res.scene.points[0].blendMode, "");
  assert.equal(res.scene.points[0].depthWrite, true);
});

test("BLEND meshes retain an explicit alpha route and disable depth writes at full opacity", () => {
  const { context } = createLoaderContext();
  for (const opacity of [1, 0.5]) {
    const doc = JSON.stringify(alphaSceneDoc({alphaMode: "BLEND", pbrMetallicRoughness: {baseColorFactor: [1,0,0,opacity]}}));
    const scene = plain(callIn(context, "gltfExtractScene("+doc+", new Float32Array([0,0,0, 1,0,0, 0,1,0]).buffer)"));
    const mesh = scene.objects.find((o: { kind: string }) => o.kind === "gltf-mesh");
    assert.equal(mesh.renderPass, "alpha");assert.equal(mesh.blendMode, "alpha");assert.equal(mesh.depthWrite, false);assert.equal(mesh.material.opacity, opacity);
  }
});

test("mount model override plumbing applies alphaCutoff to raw and nested material", () => {
  const context = createSceneCoreContext();
  loadMaterialOverride(context);

  // Direct raw model: authored cutoffs are preserved, 0 and >1 included.
  const applied = callIn(context,
    'sceneApplyMaterialOverride({ material: { alphaCutoff: 0.4 } }, { alphaCutoff: 0.5 })');
  assert.strictEqual(applied.alphaCutoff, 0.5);
  assert.strictEqual(applied.material.alphaCutoff, 0.5);
  const zero = callIn(context,
    'sceneApplyMaterialOverride({ material: { alphaCutoff: 0.4 } }, { alphaCutoff: 0 })');
  assert.strictEqual(zero.alphaCutoff, 0);
  assert.strictEqual(zero.material.alphaCutoff, 0);
  const high = callIn(context,
    'sceneApplyMaterialOverride({ material: { alphaCutoff: 0.4 } }, { alphaCutoff: 1.5 })');
  assert.strictEqual(high.alphaCutoff, 1.5);
  assert.strictEqual(high.material.alphaCutoff, 1.5);
  // An explicit null clears the imported masking on both targets.
  const cleared = callIn(context,
    'sceneApplyMaterialOverride({ material: { alphaCutoff: 0.4 } }, { alphaCutoff: null })');
  assert.strictEqual(cleared.alphaCutoff, null);
  assert.strictEqual(cleared.material.alphaCutoff, null);
  // Absence in the model override leaves the imported asset masking alone.
  const untouched = callIn(context,
    'sceneApplyMaterialOverride({ material: { alphaCutoff: 0.4 } }, {})');
  assert.strictEqual(untouched.alphaCutoff, undefined);
  assert.strictEqual(untouched.material.alphaCutoff, 0.4);
  // Regression: an own { alphaCutoff: undefined } in the model override must
  // not erase the imported asset cutoff (fails before the source-side guard).
  const ownUndefined = callIn(context,
    'sceneApplyMaterialOverride({ material: { alphaCutoff: 0.4 } }, { alphaCutoff: undefined })');
  assert.strictEqual(ownUndefined.alphaCutoff, undefined);
  assert.strictEqual(ownUndefined.material.alphaCutoff, 0.4);
  // A normalized model carries the authored cutoff into its override bag.
  const normalized = callIn(context,
    'sceneApplyMaterialOverride({ material: { alphaCutoff: 0.4 } }, normalizeSceneModel({ alphaCutoff: "0.2" }, 0))');
  assert.strictEqual(normalized.material.alphaCutoff, 0.2);
});

test("a model's own opacity or blend mode chooses the pass that the file's alpha mode took", () => {
  const context = createSceneCoreContext();
  loadMaterialOverride(context);
  const file = (pass: string) => ({ id: "quad", kind: "gltf-mesh", renderPass: pass, blendMode: pass, depthWrite: pass === "opaque", material: { kind: "standard", opacity: 1 } });
  const routed = (raw: object, override: object) => callIn(context, "(() => {" +
    "const object = normalizeSceneObject(sceneApplyMaterialOverride(" + JSON.stringify(raw) + ", { materialOverride: " + JSON.stringify(override) + " }), 0);" +
    "return [object.renderPass, object.blendMode, object.depthWrite].join();" +
    "})()");
  const mesh = (material: object) => routed({ id: "quad", kind: "gltf-mesh" }, material);
  for (const material of [{ opacity: 0.5 }, { opacity: 0.5, blendMode: "alpha" }, { blendMode: "additive" }, { opacity: 0.5, blendMode: "additive" },
    { opacity: 0.5, renderPass: "alpha" }, { opacity: 0.5, renderPass: "opaque" }, { renderPass: "additive" },
    { opacity: 0.5, renderPass: "" }, { opacity: "var(--fade)" }] as { opacity?: number | string; blendMode?: string; renderPass?: string }[])
    for (const pass of ["opaque", "alpha"]) {
      if (pass === "alpha" && !material.blendMode && !material.renderPass) continue;
      assert.equal(routed(file(pass), material), mesh(material), pass + " file with " + JSON.stringify(material));
    }
  // A cut-out file stays cut out, unless the model turns its cutoff off.
  const cutOut = { ...file("opaque"), alphaCutoff: 0.5 };
  for (const material of [{ opacity: 0.6 }, { blendMode: "alpha", opacity: 0.6 }])
    assert.equal(routed(cutOut, material).split(",")[2], "true", JSON.stringify(material));
  assert.equal(routed(cutOut, { opacity: 0.6, alphaCutoff: null }), mesh({ opacity: 0.6 }));
  // Nothing else gives up the file's choice.
  const opaque = "opaque,opaque,true", alpha = "alpha,alpha,false";
  assert.equal(routed(file("opaque"), { color: "#ff0000" }), opaque);
  assert.equal(routed(file("opaque"), { opacity: 1 }), opaque);
  assert.equal(routed(file("alpha"), { opacity: 1 }), alpha);
  assert.equal(routed(file("alpha"), { opacity: 0.5 }), alpha);
  // Instances without a blend mode of their own keep the file's choice too.
  const instances = (material: object) => JSON.stringify({ id: "row", src: "/leaves.glb", instances: [{ id: "one" }], ...material });
  for (const [material, want] of [[{}, alpha], [{ materialKind: "standard", color: "#ff0000" }, alpha], [{ blendMode: "additive" }, "additive,additive,"]] as [object, string][])
    assert.equal(callIn(context, "(() => {" +
      "const [model] = sceneInstancedGLBMeshToModels(normalizeSceneInstancedGLBMeshEntry(" + instances(material) + ", 0), 0);" +
      "const object = normalizeSceneObject(sceneApplyMaterialOverride(" + JSON.stringify(file("alpha")) + ", model), 0);" +
      "return [object.renderPass, object.blendMode, object.depthWrite].join();" +
      "})()"), want, JSON.stringify(material));
});

test("glass, ghost and glow on a model bring the look that they give a mesh", () => {
  const context = createSceneCoreContext();
  loadMaterialOverride(context);
  const file = (pass: string, material: object) => ({ id: "quad", kind: "gltf-mesh", renderPass: pass, blendMode: pass, depthWrite: pass === "opaque",
    material: { kind: "standard", opacity: 1, emissive: 1, emissiveColor: [0, 0, 0], emissiveMap: "", ...material } });
  const look = (raw: object, model: string) => JSON.parse(callIn(context, "(() => {" +
    "const object = normalizeSceneObject(sceneApplyMaterialOverride(" + JSON.stringify(raw) + ", " + model + "), 0);" +
    "return JSON.stringify(['renderPass', 'blendMode', 'depthWrite', 'opacity', 'emissive', 'emissiveColor', 'emissiveMap', 'alphaCutoff', 'transmission', 'textureDescriptors'].map(key => object[key] ?? null));" +
    "})()"));
  const single = (material: object) => JSON.stringify({ materialOverride: material });
  const instanced = (material: object) => "sceneInstancedGLBMeshToModels(normalizeSceneInstancedGLBMeshEntry(" +
    JSON.stringify({ id: "row", src: "/quad.glb", instances: [{ id: "one" }], ...material }) + ", 0), 0)[0]";
  const files = {
    opaque: file("opaque", {}), "see-through": file("alpha", { opacity: 0.5 }), "cut out": file("opaque", { alphaCutoff: 0.5 }),
    "dark lamp": file("opaque", { emissiveMap: "/lamp.png", textureDescriptors: { emissive: { src: "/lamp.png" } } }),
    bottle: file("opaque", { transmission: 1 }),
  };
  for (const materialKind of ["glass", "ghost", "glow"])
    for (const own of [{}, { opacity: 0.7 }, { opacity: 1 }, { emissive: 2 }, { emissiveColor: [1, 0, 0] }, { blendMode: "alpha" }, { alphaCutoff: 0.1 }]) {
      const material = { materialKind, ...own }, mesh = look({ id: "quad", kind: "gltf-mesh" }, single(material));
      for (const [name, raw] of Object.entries(files)) for (const model of [single, instanced])
        assert.deepEqual(look(raw, model(material)), mesh, name + " file, " + model.name + ", " + JSON.stringify(material));
    }
  // Light that the file gives off itself stays, and so do the solid kinds.
  const lamp = file("opaque", { emissive: 3, emissiveColor: [1, 0, 0], emissiveMap: "/lamp.png" });
  assert.deepEqual(look(lamp, single({ materialKind: "glow" })).slice(0, 7), ["additive", "additive", null, 0.92, 3, [1, 0, 0], "/lamp.png"]);
  assert.equal(look({ id: "box", kind: "box", emissive: 2 }, single({ materialKind: "glass" }))[4], 2, "without a color of its own");
  assert.equal(look({ id: "box", kind: "box", emissive: 2, emissiveColor: "#ff0000" }, single({ materialKind: "glass" }))[4], 2, "with a color that is no array");
  for (const materialKind of ["standard", "flat", "matte"])
    assert.deepEqual(look(lamp, single({ materialKind })).slice(0, 7), ["opaque", "opaque", true, 1, 3, [1, 0, 0], "/lamp.png"], materialKind);
});

test("instanced GLB -> override chain preserves alphaCutoff masking end to end", () => {
  const context = createSceneCoreContext();
  loadMaterialOverride(context);

  // The chain runs the real instanced-GLB batch normalization (one default
  // instance merged into the raw entry), the real batch-to-models conversion,
  // and the real override application against a raw glTF record whose
  // material.alphaCutoff is the asset-authored 0.4.
  const chain = (entryLiteral: string, fallbackLiteral: string) => callIn(context,
    "(() => {" +
    "const batch = normalizeSceneInstancedGLBMeshEntry(Object.assign(" + entryLiteral + ", { instances: [{}] }), 0, " + fallbackLiteral + ");" +
    "const models = sceneInstancedGLBMeshToModels(batch, 0);" +
    "if (!models || models.length !== 1 || !models[0]) throw new Error('expected exactly one model from instanced batch');" +
    "return sceneApplyMaterialOverride({ material: { alphaCutoff: 0.4 } }, models[0]);" +
    "})()");

  // An omitted batch cutoff leaves the glTF asset's authored 0.4 untouched.
  assert.strictEqual(chain('{ src: "model.glb" }', "null").material.alphaCutoff, 0.4);
  // An authored batch cutoff overrides the asset, zero and >1 included.
  assert.strictEqual(chain('{ src: "model.glb", alphaCutoff: 0 }', "null").material.alphaCutoff, 0);
  assert.strictEqual(chain('{ src: "model.glb", alphaCutoff: 1.5 }', "null").material.alphaCutoff, 1.5);
  // An inherited fallback cutoff flows through the chain.
  assert.strictEqual(chain('{ src: "model.glb" }', '{ alphaCutoff: 0.25 }').material.alphaCutoff, 0.25);
  // An own undefined batch cutoff falls back instead of erasing asset masking.
  assert.strictEqual(chain('{ src: "model.glb", alphaCutoff: undefined }', "null").material.alphaCutoff, 0.4);
  assert.strictEqual(chain('{ src: "model.glb", alphaCutoff: undefined }', '{ alphaCutoff: 0.25 }').material.alphaCutoff, 0.25);
  // An explicit null disables masking downstream.
  assert.strictEqual(chain('{ src: "model.glb", alphaCutoff: null }', '{ alphaCutoff: 0.25 }').material.alphaCutoff, null);

  // Own-field absence after undefined: batch and model override omit the key
  // entirely so imported asset masking can never be erased by plumbing.
  const absence = callIn(context,
    "(() => {" +
    "const batch = normalizeSceneInstancedGLBMeshEntry({ src: 'model.glb', alphaCutoff: undefined, instances: [{}] }, 0, null);" +
    "const model = normalizeSceneModel({ src: 'model.glb', alphaCutoff: undefined }, 0);" +
    "return {" +
    " batchHas: Object.prototype.hasOwnProperty.call(batch, 'alphaCutoff')," +
    " overrideHas: Boolean(model.materialOverride && Object.prototype.hasOwnProperty.call(model.materialOverride, 'alphaCutoff'))" +
    "};" +
    "})()");
  assert.strictEqual(absence.batchHas, false);
  assert.strictEqual(absence.overrideHas, false);

  // The nested material is a separate copy target: the override reaches both
  // the direct field and the nested material while the raw asset record
  // passed in stays untouched by the copy itself.
  // The nested material is a separate copy target: the production override
  // reaches both the direct field and the nested material while the raw
  // asset record passed in stays untouched by the copy itself.
  const nested = callIn(context,
    "(() => {" +
    "const raw = { alphaCutoff: 0.5, material: { alphaCutoff: 0.4 } };" +
    "const next = sceneApplyMaterialOverride(raw, { alphaCutoff: 0.25 });" +
    "return {" +
    " rawMaterialCutoff: raw.material.alphaCutoff," +
    " nextDirectCutoff: next.alphaCutoff," +
    " nextMaterialCutoff: next.material.alphaCutoff," +
    " sharesMaterial: next.material === raw.material," +
    " sharesRecord: next === raw" +
    "};" +
    "})()");
  assert.strictEqual(nested.nextDirectCutoff, 0.25);
  assert.strictEqual(nested.nextMaterialCutoff, 0.25);
  assert.strictEqual(nested.rawMaterialCutoff, 0.4, "raw asset material stays untouched by the copy");
  assert.strictEqual(nested.sharesMaterial, false, "nested material is a clone, not the raw record's");
});

// --- alphaCutoff normalization + named-material application -----------------

test("scene object/instanced normalizers flatten nested alphaCutoff with fallback carry-through", () => {
  const context = createSceneCoreContext();
  for (const name of ["normalizeSceneObject", "normalizeSceneInstancedMeshEntry"]) {
    const run = (item: AuthoredObject, fallback: Cutoff) => callIn(context, "(function () {" +
      " return " + name + "(" + JSON.stringify(item) + ", 0, " + JSON.stringify(fallback) + ");" +
      "})()");
    const fallback = { alphaCutoff: 0.4 };
    const nested = run({ material: { alphaCutoff: 0.25 } }, fallback);
    assert.equal(nested.alphaCutoff, 0.25, name + ": nested material value wins over fallback");
    assert.equal(run({ material: { alphaCutoff: 0.25 }, alphaCutoff: 0.9 }, fallback).alphaCutoff, 0.25,
      name + ": nested material value wins over the direct field");
    const cssString = run({ material: "var(--paint)", alphaCutoff: 0.7 }, fallback);
    assert.equal(cssString.alphaCutoff, 0.7, name + ": cutoff propagates alongside a CSS material string");
    const cssVar = run({ alphaCutoff: " var(--cut) " }, fallback);
    assert.ok(String(cssVar.alphaCutoff).includes("var(--cut)"),
      name + ": CSS var cutoff string preserved through normalization");
    assert.equal(run({ alphaCutoff: 0 }, fallback).alphaCutoff, 0, name + ": direct 0 preserved");
    assert.equal(run({ alphaCutoff: 1.5 }, fallback).alphaCutoff, 1.5, name + ": values above 1 preserved");
    assert.equal(run({ alphaCutoff: "nope" }, fallback).alphaCutoff, 0.4, name + ": invalid value uses fallback");
    assert.equal(run({}, fallback).alphaCutoff, 0.4, name + ": omitted value inherits fallback");
    // JSON round-tripping drops own-undefined fields, so call the VM with a
    // direct literal (index 0, fallback as third arg) to exercise undefined.
    const undefinedRun = callIn(context, "(function () { return " + name +
      "({ alphaCutoff: undefined }, 0, " + JSON.stringify(fallback) + "); })()");
    assert.equal(undefinedRun.alphaCutoff, 0.4, name + ": undefined inherits fallback");
    assert.equal(run({ alphaCutoff: null }, fallback).alphaCutoff, null, name + ": explicit null clears masking");
    assert.equal(run({ alphaCutoff: " 0.3 " }, fallback).alphaCutoff, 0.3, name + ": trimmed numeric string normalizes");
    assert.equal(run({ alphaCutoff: 0 }, {}).alphaCutoff, 0, name + ": direct 0 survives even with no fallback");
  }
});

test("material record normalization feeds named-material application", () => {
  const context = createSceneCoreContext();
  const record = (raw: Cutoff, fallback?: Cutoff) => callIn(context, "(function () {" +
    " return normalizeSceneMaterialRecord(" + JSON.stringify(raw) + ", 0, " + JSON.stringify(fallback) + ");" +
    "})()");
  const apply = (raw: Cutoff, fallback: Cutoff | undefined, object: AuthoredObject) => callIn(context, "(function () {" +
    " return sceneApplyNamedMaterialToObject(" + JSON.stringify(object) + ", normalizeSceneMaterialRecord(" +
    JSON.stringify(raw) + ", 0, " + JSON.stringify(fallback) + "));" +
    "})()");
  const obj = { alphaCutoff: 0.4 };

  const omitted = record({}, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(omitted, "alphaCutoff"), false,
    "omitted cutoff with omitted fallback leaves no own alphaCutoff field");
  assert.equal(apply({}, undefined, obj).alphaCutoff, 0.4, "omitted record retains object 0.4");
  // JSON.stringify drops own undefined values, so the ownundefined cases are
  // exercised through direct VM expression literals instead.
  const ownUndefinedRecord = callIn(context,
    "normalizeSceneMaterialRecord({ alphaCutoff: undefined }, 0, undefined)");
  assert.equal(Object.prototype.hasOwnProperty.call(ownUndefinedRecord, "alphaCutoff"), false,
    "ownundefined record leaves no own alphaCutoff field");
  const ownUndefinedApply = callIn(context,
    "(function () { return sceneApplyNamedMaterialToObject({ alphaCutoff: 0.4 }," +
    " normalizeSceneMaterialRecord({ alphaCutoff: undefined }, 0, undefined)); })()");
  assert.equal(ownUndefinedApply.alphaCutoff, 0.4, "ownundefined record retains object 0.4");

  const cleared = record({ alphaCutoff: null }, { alphaCutoff: 0.4 });
  assert.equal(cleared.alphaCutoff, null, "explicit null keeps own field and clears masking");
  assert.equal(Object.prototype.hasOwnProperty.call(cleared, "alphaCutoff"), true);
  assert.equal(apply({ alphaCutoff: null }, { alphaCutoff: 0.4 }, obj).alphaCutoff, null,
    "explicit null clears through application");

  assert.equal(record({ alphaCutoff: 0 }, { alphaCutoff: 0.4 }).alphaCutoff, 0, "0 preserved over fallback");
  assert.equal(apply({ alphaCutoff: 0 }, { alphaCutoff: 0.4 }, obj).alphaCutoff, 0, "applied 0 preserved");
  assert.equal(record({ alphaCutoff: 1.5 }, { alphaCutoff: 0.4 }).alphaCutoff, 1.5, "values above 1 preserved");

  assert.equal(record({}, { alphaCutoff: 0.2 }).alphaCutoff, 0.2, "fallback cutoff inherited");
  assert.equal(record({ alphaCutoff: "nope" }, { alphaCutoff: 0.2 }).alphaCutoff, 0.2,
    "invalid raw value uses fallback");
  assert.equal(record({ alphaCutoff: " 0.3 " }, { alphaCutoff: 0.2 }).alphaCutoff, 0.3,
    "trimmed numeric string normalizes");

  const omittedKey = record({}, undefined).key;
  const zeroKey = record({ alphaCutoff: 0 }, undefined).key;
  assert.notEqual(omittedKey, zeroKey, "profile key distinguishes omitted cutoff from 0");
});

test("opacity-based invisibility cull spares enabled numeric alpha cutoffs", () => {
  const context = createSceneCoreContext();
  const invisible = (object: AuthoredObject, material: AuthoredObject) => callIn(context,
    "(function () { return sceneMeshObjectEffectivelyInvisible(" +
    JSON.stringify(object) + ", " + JSON.stringify(material) + "); })()");

  // cutoff 0 with opacity 0 must survive the opacity-based cull (equality
  // matters: 0 is a valid enabled cutoff).
  assert.equal(invisible({}, { opacity: 0, alphaCutoff: 0 }), false,
    "cutoff 0 + opacity 0 is not CPU-culled as invisible");
  // Small positive cutoff with tiny opacity also survives.
  assert.equal(invisible({}, { opacity: 0.00001, alphaCutoff: 0.01 }), false,
    "small positive cutoff + tiny opacity is not CPU-culled");

  // Non-numeric or non-enabled cutoff states retain the legacy cull.
  assert.equal(invisible({}, { opacity: 0 }), true, "absent cutoff + opacity 0 stays invisible");
  assert.equal(invisible({}, { opacity: 0, alphaCutoff: null }), true,
    "null cutoff + opacity 0 stays invisible");
  assert.equal(invisible({}, { opacity: 0, alphaCutoff: "nope" }), true,
    "invalid cutoff + opacity 0 stays invisible");
  assert.equal(invisible({}, { opacity: 0, alphaCutoff: " var(--cut) " }), true,
    "unresolved CSS var cutoff + opacity 0 stays invisible");

  // Other culling paths are untouched for masked materials.
  assert.equal(invisible({ visible: false }, { opacity: 1, alphaCutoff: 0.5 }), true,
    "visible:false still culls masked materials");
  assert.equal(invisible({ _modelHidden: true }, { opacity: 1, alphaCutoff: 0.5 }), true,
    "_modelHidden still culls masked materials");
  assert.equal(invisible({ scaleX: 0, scaleY: 0, scaleZ: 0 }, { opacity: 1, alphaCutoff: 0.5 }), true,
    "zero scale still culls masked materials");

  // Opaque unmasked materials behave exactly as before.
  assert.equal(invisible({}, { opacity: 1 }), false, "opacity 1 without cutoff stays visible");
});

// The mount-side model zero-opacity hide gate must mirror the core CPU-cull:
// a normalized object material carrying an enabled numeric alpha cutoff
// (0 included) keeps the object out of the _modelHidden draw gate even at
// model opacity 0 / fill factor 0, while absent or null cutoffs keep the
// legacy hide. Authored visible:false and zero-scale paths stay untouched.
test("scene model zero-opacity hide gate spares enabled numeric alpha cutoffs", () => {
  const context = createSceneCoreContext();
  const hidden = (model: AuthoredObject, object: AuthoredObject) => callIn(context,
    "(function () { return sceneModelEffectivelyHidden(" +
    JSON.stringify(model) + ", normalizeSceneObject(" +
    JSON.stringify(object) + ", 0, " + JSON.stringify(model) + ")); })()");
  const appliedHidden = (object: AuthoredObject, model: AuthoredObject) => callIn(context,
    "(function () { var o = normalizeSceneObject(" +
    JSON.stringify(object) + ", 0, " + JSON.stringify(model) + ");" +
    " sceneApplyModelObjectHiddenState(o, " + JSON.stringify(model) + ");" +
    " return o._modelHidden === true; })()");

  const zeroFactorModel = { opacity: 0 };
  // cutoff 0 with fill factor 0: the masked model stays out of the hide gate.
  assert.equal(hidden(zeroFactorModel, { material: { alphaCutoff: 0 } }), false,
    "cutoff 0 + factor 0 masked model is not effectively hidden");
  assert.equal(appliedHidden({ material: { alphaCutoff: 0 } }, zeroFactorModel), false,
    "cutoff 0 masked model draw gate stays open (_modelHidden false)");

  // Absent / null cutoff states retain the legacy zero-opacity hide.
  assert.equal(hidden(zeroFactorModel, {}), true,
    "absent cutoff + factor 0 stays effectively hidden");
  assert.equal(hidden(zeroFactorModel, { material: { alphaCutoff: null } }), true,
    "null cutoff + factor 0 stays effectively hidden");
  assert.equal(appliedHidden({}, zeroFactorModel), true,
    "absent cutoff draw gate closes (_modelHidden true)");

  // Other hide paths are untouched for masked models.
  assert.equal(
    hidden({ opacity: 0, visible: false }, { material: { alphaCutoff: 0 } }),
    true, "visible:false still hides masked models");
  assert.equal(
    hidden({ opacity: 0, scaleX: 0, scaleY: 0, scaleZ: 0 }, { material: { alphaCutoff: 0 } }),
    true, "zero scale still hides masked models");
});

test("sceneObjectMaterialProfile trusts a model object's material revision and re-reads when it advances", () => {
  const scene = createSceneCoreContext();
  const result = JSON.parse(callIn(scene, "(function () {" +
    "const object = { _matRev: 0, materialKind: 'matte', customUniforms: { skin: [1, 0.5, 0.25] } };" +
    "const first = sceneObjectMaterialProfile(object);" +
    "const again = sceneObjectMaterialProfile(object);" +
    // An unannounced edit is not walked for: the revision says nothing changed.
    "object.customUniforms = { skin: [0, 0, 0] };" +
    "const unannounced = sceneObjectMaterialProfile(object);" +
    "object._matRev = 1;" +
    "const announced = sceneObjectMaterialProfile(object);" +
    "const plain = { materialKind: 'matte', customUniforms: { skin: [1, 0.5, 0.25] } };" +
    "const plainFirst = sceneObjectMaterialProfile(plain);" +
    "plain.customUniforms = { skin: [0, 0, 0] };" +
    "const plainAfter = sceneObjectMaterialProfile(plain);" +
    "return JSON.stringify({ sameWhileRevisionHolds: first === again && first === unannounced," +
    "  rereadsOnNewRevision: announced !== first, plainRereadsOnEdit: plainAfter !== plainFirst });" +
  "})()"));
  assert.equal(result.sameWhileRevisionHolds, true, "an equal revision returns the cached profile without walking inputs");
  assert.equal(result.rereadsOnNewRevision, true, "an advanced revision reads the inputs again");
  assert.equal(result.plainRereadsOnEdit, true, "an object with no revision is still compared field by field");
});
