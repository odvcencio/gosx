import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module"; const { sceneFactoryProbe } = createRequire(import.meta.url)("./scene3d-test-source.ts");
const { readSceneMountWebGLSource } = createRequire(import.meta.url)('./scene3d-test-source.ts');

const read = (name: string) =>
  readFileSync(new URL(`../runtime/scene3d/${name}`, import.meta.url), "utf8");
const mount = readSceneMountWebGLSource();
const hydration = read("model-hydration.ts");
const names = (text: string) =>
  text.split(",").map((part) => part.trim()).filter((part) => /^(host\.)?[A-Za-z_$][\w$]*$/.test(part));
// node:vm results live in another realm; deepStrictEqual rejects their
// prototypes on some platforms. Rebuild plain data in this realm first.
const plain = (value: any): any =>
  Array.isArray(value) ? Array.from(value, plain)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, plain(entry)]))
      : value;

test("mount, lazy positional, and by-name fallback lists match exactly", () => {
  const lazy = names(hydration.slice(
    hydration.indexOf("function createSceneModelHydration"),
    hydration.indexOf("] = values.length"),
  ).split("const [")[1]);

  const fallbackStart = hydration.indexOf(": [host.sceneBool") + ": [".length;
  const fallback = names(hydration.slice(fallbackStart, hydration.indexOf("];", fallbackStart)))
    .map((name) => name.replace(/^host\./, ""));

  const call = mount.slice(
    mount.indexOf("window.__gosx_scene3d_model_hydration_api.create("),
  );
  const positional = names(call.slice(call.indexOf("},") + 2, call.indexOf("\n    );")));

  assert.deepEqual(positional, lazy);
  assert.deepEqual(fallback, lazy);
  assert.deepEqual(fallback, positional);
  assert.equal(lazy[0], "sceneBool");
  assert.equal(fallback[0], "sceneBool");
  assert.equal(positional[0], "sceneBool");
  assert.ok(lazy.includes("sceneMergeModelGear"), "hydration receives sceneMergeModelGear for live gear merging");
  assert.ok(!lazy.includes("sceneInstantiateModelAttachments"), "attachments instantiate inside hydration, not via the host slot");
  assert.ok(!lazy.includes("sceneModelLocalTransformVector"), "the fit helper is local to hydration");
  assert.match(hydration, /async function sceneInstantiateModelAttachments\(/);
  assert.match(hydration, /function sceneModelLocalTransformVector\(/);
  assert.doesNotMatch(mount, /function sceneModelLocalTransformVector\(/);
  assert.doesNotMatch(mount, /sceneInstantiateModelAttachments,/);
  assert.match(mount, /\.create\(\s*\{ get hashLightContent\(\) \{ return typeof hashLightContent !== "undefined" \? hashLightContent : undefined; \} \},/);
  assert.doesNotMatch(hydration, /values\.splice\(/);
  assert.doesNotMatch(hydration, /,\s*hashLightContent\s*,/);
  assert.equal((hydration.match(/host\.hashLightContent\(next\)/g) ?? []).length, 2);
  assert.doesNotMatch(hydration, /Object\.values\(host\)/);
});

test("hashLightContent getter stays live until the real light instantiation hashes", () => {
  let late: ((light: any) => string) | undefined;
  const context: Record<string, unknown> = {
    console, Float32Array, Map, Set, WeakMap,
    normalizeSceneLight: (raw: any) => ({ ...raw }),
    sceneModelTransform: (position: any) => position,
    sceneNumber: (value: any, fallback: any) => value == null ? fallback : Number(value),
    sceneRotatePoint: (point: any) => point,
  };
  Object.defineProperty(context, "hashLightContent", { get() { return late; } });
  vm.createContext(context);
  vm.runInContext(sceneFactoryProbe(
    "../runtime/scene3d/model-hydration.ts",
    "createSceneModelHydration",
    "globalThis.__probeLight = sceneInstantiateModelLight;",
  ), context);
  const instantiateLight = (context as any).__probeLight as (raw: any, model: any, prefix: string, index: number) => any;
  const model = { rotationX: 0, rotationY: 0, rotationZ: 0, scaleX: 1, scaleY: 1, scaleZ: 1 };
  const directional = { id: "sun", kind: "directional", directionX: 1, directionY: 0, directionZ: 0 };
  const point = { id: "lamp", kind: "point", x: 1, y: 2, z: 3, range: 4 };
  assert.equal(instantiateLight(directional, model, "p", 0)._lightHash, undefined);
  assert.equal(instantiateLight(point, model, "p", 0)._lightHash, undefined);
  late = (light: any) => `hash:${light.id}`;
  assert.equal(instantiateLight(directional, model, "p", 0)._lightHash, "hash:p/sun");
  assert.equal(instantiateLight(point, model, "p", 0)._lightHash, "hash:p/lamp");
});

test("relocated fit and attachment helpers run from the hydration factory with host dependencies", () => {
  const context: Record<string, unknown> = {
    console, Float32Array, Map, Set, WeakMap,
    sceneNumber: (value: any, fallback: any) => value == null ? fallback : Number(value),
    sceneRotatePoint: (point: any, x: any, y: any, z: any) => ({ x: point.x + x, y: point.y + y, z: point.z + z }),
    sceneMergeModelGear: () => {},
  };
  vm.createContext(context);
  vm.runInContext(sceneFactoryProbe(
    "../runtime/scene3d/model-hydration.ts",
    "createSceneModelHydration",
    "globalThis.__probeLocal = sceneModelLocalTransformVector; globalThis.__probeJoint = sceneAttachmentJoint; globalThis.__probeBound = sceneAttachmentBound; globalThis.__probeAttach = sceneInstantiateModelAttachments;",
  ), context);
  const local = (context as any).__probeLocal as (point: any, model: any) => any;
  assert.deepEqual(plain(local({ x: 1, y: 2, z: 3 }, { scaleX: 2, scaleY: 3, scaleZ: 4, rotationX: 10, rotationY: 20, rotationZ: 30 })), { x: 12, y: 26, z: 42 });
  const joint = (context as any).__probeJoint as (asset: any, skins: any, name: any) => any;
  const asset = { nodes: [{ name: "pelvis" }, { name: "head" }] };
  assert.deepEqual(plain(joint(asset, [{ joints: [0, 1] }], "head")), { skin: 0, slot: 1 });
  assert.equal(plain(joint(asset, [{ joints: [0, 1] }], "tail")), null);
  const boundFn = (context as any).__probeBound as (raw: any, bind: any) => any;
  const raw = { id: "gear-prim-0", vertices: { count: 2 } };
  const bound = boundFn(raw, { skin: 0, slot: 1 });
  assert.equal(bound.skinIndex, 0);
  assert.deepEqual(Array.from((bound as any).vertices.joints, plain), [1, 0, 0, 0, 1, 0, 0, 0]);
  assert.deepEqual(Array.from(bound.vertices.weights, plain), [1, 0, 0, 0, 1, 0, 0, 0]);
  assert.equal((raw as any).vertices.joints, undefined, "the shared gear primitive is not mutated");
  assert.equal(typeof (context as any).__probeAttach, "function", "attachments instantiate inside the lazy hydration factory");
});
