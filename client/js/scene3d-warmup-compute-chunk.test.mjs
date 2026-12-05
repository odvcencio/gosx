// Props.shaderWarmup lists variants that boot builds before the live scene draws them.
// A compute particle variant is built from the compute chunk, so the mount must fetch
// that chunk even when the scene itself has no compute particle or instanced mesh yet.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ts = createRequire(import.meta.url)('../runtime/node_modules/typescript');
const source = fs.readFileSync(path.join(root, 'client/runtime/scene3d/mount-webgl.ts'), 'utf8');
const begin = source.indexOf('  function sceneNeedsComputeFeature(');
const end = source.indexOf('  // Cached promise for the decompress sub-feature chunk.');
assert.ok(begin > 0 && end > begin);

function fixture() {
  const calls = {loads: 0};
  const context = vm.createContext({console, Array, Promise});
  context.sceneTerrainFeature = () => null;
  context.ensureComputeFeatureLoaded = () => { calls.loads++; return Promise.resolve(true); };
  vm.runInContext(ts.transpileModule(source.slice(begin, end), {compilerOptions: {target: ts.ScriptTarget.ES2022}}).outputText + '\nthis.settle = settleSceneComputeFeature;', context);
  return {settle: context.settle, calls};
}

test('a warmup that lists a compute particle loads the compute chunk', async () => {
  const f = fixture();
  assert.equal(await f.settle({}, {shaderWarmup: {particles: [{soft: true}, {compute: true}]}}), true);
  assert.equal(f.calls.loads, 1);
});

test('a warmup without a compute particle does not load the compute chunk', async () => {
  const f = fixture();
  assert.equal(await f.settle({}, {shaderWarmup: {particles: [{soft: true, compute: false}], materials: []}}), false);
  assert.equal(await f.settle({}, {}), false);
  assert.equal(f.calls.loads, 0);
});
