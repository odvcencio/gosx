// What the visibility buffer takes from the records the scene core really
// builds, and where it puts them. A mesh or material it cannot draw correctly
// stays in the forward pass.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { loadVisBuffer } from "./scene3d-visbuffer-harness.mts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ts = createRequire(import.meta.url)(path.join(HERE, "../runtime/node_modules/typescript"));
const transpile = (source: string) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

function sceneCore() {
  const sandbox: any = {
    __gosx_scene3d_api: {}, console: { warn() {}, error() {}, log() {} },
    Math, JSON, Number, Object, Array, Map, Set, WeakMap, WeakSet, WeakRef,
    Float32Array, Float64Array, Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array,
    ArrayBuffer, DataView, TextDecoder, Error, String, Boolean, isFinite, performance,
  };
  sandbox.window = sandbox; sandbox.globalThis = sandbox;
  // The input chunk's picking rule; the bundle builder only asks it about batches.
  sandbox.sceneObjectAllowsPointerPick = () => true;
  const context: any = vm.createContext(sandbox);
  const read = (name: string) => fs.readFileSync(path.join(HERE, "bootstrap-src", name), "utf8");
  for (const name of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts", "11-scene-math.ts", "12-scene-geometry.ts",
    "13-scene-material.ts", "14-scene-lighting.ts", "15-scene-draw-plan.ts"]) vm.runInContext(transpile(read(name)), context, { filename: name });
  const core = read("10-runtime-scene-core.ts");
  vm.runInContext(transpile(core.slice(0, core.indexOf("// Scene3D shared API"))), context, { filename: "core.ts" });
  vm.runInContext(`
    this.objectsOf = function(raw) { const prim = new Map(); return raw.map((o, i) => normalizeSceneObject(o, i, null, prim)); };
    this.bundleOf = function(objects, options) {
      return createSceneRenderBundle(320, 240, "#000", {x:0,y:0,z:8,fov:55,near:0.1,far:100}, objects, [], [], [], [], {}, 0, [], [], [], options.water || [], [], 0, false,
        {retainedGeometry:true}, null, null, null);
    };`, context);
  return context;
}

const BOX = { kind: "box", x: 1, y: 2, z: 3, width: 1, height: 1, depth: 1, materialKind: "standard", wireframe: false, color: "#b0b0b0" };
const MIRROR = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

// Extracts a box built with these settings. drawn lists what the visibility
// buffer takes: the world-space centre of each instance's vertices.
function extract(settings: any[], options: any = {}, prepare?: (objects: any[]) => void) {
  const core = sceneCore(), { gpuScene, context } = loadVisBuffer();
  const objects = core.objectsOf(settings.map((more, i) => ({ ...BOX, id: "box" + i, ...more })));
  prepare?.(objects);
  const bundle = core.bundleOf(objects, options);
  const result = gpuScene.extractSceneForVisBuffer({ owner: {}, bundle, materials: bundle.materials });
  const forward = context.__gosx_scene3d_visbuffer_wgpu_api.forwardOpaque({ fallbackDraws: result.fallbackDraws }, bundle.meshObjects).length;
  const input = result.uploadInput;
  // Copied out of the sandbox, whose arrays are not this realm's.
  const drawn = Array.from(input?.instances ?? []).map((instance: any) => {
    const pool = new DataView(input.vertexPool.buffer, input.vertexPool.byteOffset);
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let m = instance.firstMeshlet; m < instance.firstMeshlet + instance.meshletCount; m++) {
      const meshlet = input.meshlets[m];
      for (let k = 0; k < meshlet.triangleCount * 3; k++) {
        const at = input.indexPool[meshlet.indexOffset + k] * 32;
        const p = [0, 4, 8].map((o) => pool.getFloat32(at + o, true)), M = instance.model;
        for (let a = 0; a < 3; a++) {
          const w = M[a] * p[0]! + M[4 + a] * p[1]! + M[8 + a] * p[2]! + M[12 + a];
          lo[a] = Math.min(lo[a]!, w); hi[a] = Math.max(hi[a]!, w);
        }
      }
    }
    return lo.map((v, a) => +((v + hi[a]!) / 2).toFixed(3));
  });
  return { drawn, forward, bundle, result, input };
}

test("meshes the scene core bakes to world space keep their place", () => {
  const outlined = { selected: true, outlineColor: "#ffff00", outlineWidth: 2 };
  for (const [name, settings] of Object.entries({ plain: {}, outlined, "scale x -1": { scaleX: -1 } })) {
    const { drawn, forward } = extract([settings]);
    assert.deepEqual([drawn, forward], [[[1, 2, 3]], 0], name);
  }
  const water = extract([{}, { x: -1 }], { water: [{ id: "pond", resolution: 32, width: 4, depth: 4 }] });
  assert.deepEqual(water.drawn, [[1, 2, 3], [-1, 2, 3]], "a water system");
});

test("normals that lie in a zero component are kept", () => {
  const { input } = extract([{ selected: true, outlineColor: "#ffff00" }]);
  const pool = new DataView(input.vertexPool.buffer, input.vertexPool.byteOffset);
  for (let at = 0; at < input.vertexPool.length; at += 32) {
    const word = pool.getUint32(at + 12, true);
    const oct = [word & 0xffff, word >>> 16].map((v) => (v > 32767 ? v - 65536 : v) / 32767);
    const z = 1 - Math.abs(oct[0]!) - Math.abs(oct[1]!);
    // A box normal has one non-zero component, so its octahedral form is on an axis or a corner.
    for (const v of oct) assert.ok([0, 1].some((e) => Math.abs(Math.abs(v) - e) < 1e-3), "tilted normal " + [...oct, z].join(" "));
  }
});

test("meshes the visibility buffer cannot draw correctly stay forward", () => {
  const cases: Record<string, any> = {
    "double sided": { doubleSided: true }, "mirrored group": { parentMatrix: MIRROR }, texture: { texture: "/a.png" },
    "normal map": { normalMap: "/n.png" }, orm: { ormMap: "/o.png" }, height: { heightMap: "/h.png" }, "neural BRDF": { neuralBRDF: "/m.mll" },
    "clearcoat normal map": { clearcoat: 1, clearcoatNormalMap: "/c.png" }, "clearcoat roughness map": { clearcoat: 1, clearcoatRoughnessMap: "/c.png" },
    "specular intensity": { specularIntensity: 0 }, "specular color": { specularColor: [1, 0, 0] },
    "diffuse transmission": { diffuseTransmission: 0.8 }, subsurface: { subsurface: 0.8 }, sheen: { sheen: 1 }, "custom kind": { materialKind: "custom" },
  };
  for (const [name, settings] of Object.entries(cases)) {
    const { drawn, forward } = extract([settings]);
    assert.deepEqual([drawn.length, forward], [0, 1], name);
  }
  const cut = extract([{}], {}, (objects) => { objects[0].cutaway = new Float32Array(12).fill(1); });
  assert.deepEqual([cut.drawn.length, cut.forward], [0, 1], "cutaway");
  const dynamic = extract([{}], {}, (objects) => { objects[0].vertices.dynamic = true; });
  assert.deepEqual([dynamic.drawn.length, dynamic.forward], [0, 1], "dynamic geometry");
  const painted = extract([{}], {}, (objects) => { objects[0].vertices.colors = new Float32Array(objects[0].vertices.count * 4); });
  assert.deepEqual([painted.drawn.length, painted.forward], [0, 1], "vertex colors");
  const mixed = extract([{}, { x: -1, doubleSided: true }]);
  assert.deepEqual([mixed.drawn, mixed.forward], [[[1, 2, 3]], 1], "one of two");
  for (const [name, settings] of Object.entries({ clearcoat: { clearcoat: 1 }, emissive: { emissive: 0.5 }, flat: { materialKind: "flat" } })) {
    assert.equal(extract([settings]).forward, 0, name);
  }
});
