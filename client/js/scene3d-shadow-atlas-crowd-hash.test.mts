import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ts = createRequire(import.meta.url)("../runtime/node_modules/typescript");

// wgpuShadowAtlasCastersHash is private to webgpu.ts, so cut it out of the
// source and run it alone.
function loadHash() {
  const src = fs.readFileSync(path.join(__dirname, "../runtime/scene3d/webgpu.ts"), "utf8");
  const start = src.indexOf("function wgpuShadowAtlasCastersHash");
  const end = src.indexOf("function wgpuCompositeFrameTransparency", start);
  assert.ok(start >= 0 && end > start, "hash function located");
  const js = ts.transpileModule(src.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const ctx = vm.createContext({});
  vm.runInContext(js, ctx);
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
