"use strict";
// The shadow frustum must reach automatic batches, which are not in meshObjects.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { stripTypeScriptTypes } = require("node:module");

test("a batched caster outside every unbatched object is inside the shadow fit", () => {
  // A script chunk source: its top-level functions become the context's globals.
  const context = vm.createContext({ window: {} });
  vm.runInContext(stripTypeScriptTypes(fs.readFileSync(path.join(__dirname, "bootstrap-src", "16c-scene-shared-pbr.ts"), "utf8")), context);
  const fit = context.sceneShadowComputeBounds;
  const unbatched = { castShadow: true, directVertices: true, retainedGeometry: true,
    bounds: { minX: -1, minY: -1, minZ: -1, maxX: 1, maxY: 1, maxZ: 1 } };
  const batch = { _gosxObjectBatch: true, castShadow: true,
    bounds: { minX: 20, minY: 0, minZ: -8, maxX: 24, maxY: 6, maxZ: -5 } };
  const box = fit({ meshObjects: [unbatched], instancedMeshes: [batch] });
  assert.deepEqual([box.minX, box.minY, box.minZ, box.maxX, box.maxY, box.maxZ], [-1, -1, -8, 24, 6, 1]);
  // Alone, with no unbatched object, the batch still sets the fit.
  assert.equal(fit({ meshObjects: [], instancedMeshes: [batch] }).minX, 20);
  // A batch that neither casts nor receives does not widen it.
  assert.equal(fit({ meshObjects: [unbatched], instancedMeshes: [{ ...batch, castShadow: false }] }).maxX, 1);
});
