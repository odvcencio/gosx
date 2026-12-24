// Props.shaderWarmup lists variants that boot builds before the live scene draws them.
// A compute particle variant is built from the compute chunk, so the mount must fetch
// that chunk even when the scene itself has no compute particle or instanced mesh yet.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const { readSceneMountWebGLSource } = createRequire(import.meta.url)('./scene3d-test-source.ts');

interface Fixture {
  settle: (state: object, props: object) => Promise<boolean>;
  spec: (props: unknown) => unknown;
  calls: { loads: number };
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ts = createRequire(import.meta.url)("../runtime/node_modules/typescript");
const source: string = readSceneMountWebGLSource();
const begin = source.indexOf("  function sceneNeedsComputeFeature(");
const end = source.indexOf("  // Cached promise for the decompress sub-feature chunk.");
assert.ok(begin > 0 && end > begin);
// The warm-up declaration reader shared by chunk selection, compute loading and frame dispatch.
const chunks: string = fs.readFileSync(path.join(root, "client/runtime/scene3d/optional-chunks.ts"), "utf8");
const specStart = chunks.indexOf("function sceneShaderWarmupSpec(");
const specSource = chunks.slice(specStart, chunks.indexOf("\n}\n", specStart) + 3);
assert.ok(specStart > 0);

function fixture(): Fixture {
  const calls = { loads: 0 };
  const context = vm.createContext({ console, Array, Promise, window: {} });
  context.sceneTerrainFeature = () => null;
  context.ensureComputeFeatureLoaded = () => { calls.loads++; return Promise.resolve(true); };
  vm.runInContext(ts.transpileModule(specSource + "\n" + source.slice(begin, end), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText + "\nthis.settle = settleSceneComputeFeature; this.spec = sceneShaderWarmupSpec;", context);
  return { settle: context.settle, spec: context.spec, calls };
}

test("a warmup that lists a compute particle loads the compute chunk", async () => {
  const f = fixture();
  assert.equal(await f.settle({}, { shaderWarmup: { particles: [{ soft: true }, { compute: true }] } }), true);
  assert.equal(f.calls.loads, 1);
});

test("a warmup without a compute particle does not load the compute chunk", async () => {
  const f = fixture();
  assert.equal(await f.settle({}, { shaderWarmup: { particles: [{ soft: true, compute: false }], materials: [] } }), false);
  assert.equal(await f.settle({}, {}), false);
  assert.equal(f.calls.loads, 0);
});

test("a warmup nested under the scene is read like a flat one", async () => {
  const f = fixture();
  const nested = { scene: { shaderWarmup: { particles: [{ compute: true }], postEffects: ["motionBlur"] } } };
  assert.equal(f.spec(nested), nested.scene.shaderWarmup);
  assert.equal(await f.settle({}, nested), true);
  assert.equal(f.calls.loads, 1);
  const flat = { shaderWarmup: { materials: [] }, scene: { shaderWarmup: { particles: [{ compute: true }] } } };
  assert.equal(f.spec(flat), flat.shaderWarmup, "the flat declaration wins when both exist");
  assert.equal(f.spec({}), null);
});
