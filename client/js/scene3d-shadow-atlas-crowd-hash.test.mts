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

test("WebGPU shadow atlas computes view depth only for a matched directional cascade light", () => {
  const src = readSceneRendererBackendSrc("webgpu");
  const start = src.indexOf('"fn gosxSampleShadowAtlas(');
  const end = src.indexOf('",', start);
  assert.ok(start >= 0 && end > start, "atlas sampling function located");
  const sampler = src.slice(start + 1, end);
  const matchedLight = sampler.indexOf("if (al.lightIndex == lightIdx)");
  const cascadeGate = sampler.indexOf("if (al.kind == 0u && al.tileCount > 1u)");
  const viewDepth = sampler.indexOf("vd = length(worldPos - frame.cameraPos)");
  const factorCall = sampler.indexOf("return shadowAtlasFactor(");
  assert.ok(matchedLight >= 0 && matchedLight < cascadeGate, "match the light before checking cascades");
  assert.ok(cascadeGate < viewDepth && viewDepth < factorCall, "compute view depth only inside the matched cascade path");
  assert.match(sampler, /if \(al\.lightIndex == lightIdx\) \{ var vd = 0\.0; if \(al\.kind == 0u && al\.tileCount > 1u\) \{ vd = length\(worldPos - frame\.cameraPos\); \} return shadowAtlasFactor\(shadowMap1, shadowSampler1, al, shadowAtlas\.tiles, worldPos, vd, shadowAtlas\.atlasTexel\); \} \} return 1\.0; \}$/);
  assert.match(sampler, /shadowAtlasFactor\(shadowMap1, shadowSampler1, al, shadowAtlas\.tiles, worldPos, vd, shadowAtlas\.atlasTexel\)/);
  assert.match(sampler, /return 1\.0; \}$/);

  // The assembled renderer includes the atlas module's factor/PCF path and calls it above.
  assert.match(src, /fn shadowAtlasFactor\([^)]*viewDepth: f32/);
  assert.match(src, /return shadowAtlasPCF4\(atlas, samp, bUV, tile, atlasTexel, 1\.0, receiver\);/);
});

test("an instanced caster whose material moves its vertices redraws the atlas tiles every frame", () => {
  let frame = 0;
  const hash = loadHash((material) => material?.moves ? ++frame : 0);
  const bundle = (moves: boolean) => ({ materials: [{ moves }], instancedMeshes: [{ castShadow: true, materialIndex: 0, count: 1, _instanceStreamRevision: 1 }] });
  assert.notEqual(hash(bundle(true)).staticHash, hash(bundle(true)).staticHash);
  assert.equal(hash(bundle(false)).staticHash, hash(bundle(false)).staticHash, "a plain batch keeps its tiles");
});
