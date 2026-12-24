import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { createRequire } from "node:module";

const { readSceneRendererBackendSrc } = createRequire(import.meta.url)("./scene3d-renderer-source-set.ts");

// wgpuShadowAtlasCastersHash is private to the WebGPU renderer, so cut it out
// of the governed source and run it alone. A crowd batch record has skin null
// but its agents animate every frame, so it must not enter the cached static
// shadow tiles.
function loadHash(stamp: (material: any) => number = () => 0) {
  const src = readSceneRendererBackendSrc("webgpu");
  const start = src.indexOf("function wgpuShadowAtlasInstancedHash");
  const end = src.indexOf("function wgpuCompositeFrameTransparency", start);
  assert.ok(start >= 0 && end > start, "hash function located");
  const ctx = vm.createContext({ sceneNumber: (v: unknown, d: number) => Number.isFinite(v) ? v : d, wgpuShadowAuthoredStamp: stamp });
  vm.runInContext(src.slice(start, end), ctx);
  return vm.runInContext("wgpuShadowAtlasCastersHash", ctx);
}

test("a shadow-casting crowd batch counts as a dynamic caster, so cached atlas tiles are redrawn", () => {
  const hash = loadHash();
  const crowd = { id: "crowd", castShadow: true, static: false, skin: null, _crowdBatch: true, vertexOffset: 0, vertexCount: 36 };
  const result = hash({ meshObjects: [crowd] });
  assert.equal(result.hasDynamicCasters, true);
  assert.equal(result.staticHash.split(":")[0], "0");
  const rigid = hash({ meshObjects: [{ id: "wall", castShadow: true, static: true, skin: null, vertexOffset: 0, vertexCount: 36 }] });
  assert.equal(rigid.hasDynamicCasters, false, "a plain rigid caster stays static");
});

test("an instanced caster whose material moves its vertices redraws the atlas tiles every frame", () => {
  let frame = 0;
  const hash = loadHash((material) => material?.moves ? ++frame : 0);
  const bundle = (moves: boolean) => ({ materials: [{ moves }], instancedMeshes: [{ castShadow: true, materialIndex: 0, count: 1, _instanceStreamRevision: 1 }] });
  assert.notEqual(hash(bundle(true)).staticHash, hash(bundle(true)).staticHash);
  assert.equal(hash(bundle(false)).staticHash, hash(bundle(false)).staticHash, "a plain batch keeps its tiles");
});

test("a static caster at another place redraws its atlas tiles, also at a mirrored one", () => {
  const hash = loadHash();
  const steps = Array.from({ length: 21 }, (_, i) => i - 10);
  const hashes = new Set<string>();
  for (const x of steps) for (const y of steps) for (const z of steps) {
    hashes.add(hash({ meshObjects: [{ id: "box", castShadow: true, vertexOffset: 0, vertexCount: 36, modelMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1] }] }).staticHash);
  }
  assert.equal(hashes.size, 21 ** 3);
});
