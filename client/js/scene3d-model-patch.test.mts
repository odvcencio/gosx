// PatchModels (command 16, scene.PatchModelsCommand): mounted models change
// their own morph weights, scale and visibility in place. The scene core's
// command switch, the mount's live patch and model-looks.ts run in one VM; the skin
// pose and the reload are recorded, not run. Attachments (scene.Attachment)
// bind gear meshes to a joint of the host skin.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const { readSceneMountWebGLSource } = createRequire(import.meta.url)('./scene3d-test-source.ts');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ts = createRequire(import.meta.url)('../runtime/node_modules/typescript');
const mount = readSceneMountWebGLSource();
const looks = ts.transpileModule(fs.readFileSync(path.join(root, 'client/runtime/scene3d/model-looks.ts'), 'utf8'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function functions(first: any, next: any) {
  const from = mount.indexOf('  function ' + first + '(');
  const to = mount.indexOf('  function ' + next + '(');
  assert.ok(from >= 0 && to > from, first + ' .. ' + next);
  return hydrationTranspile(mount.slice(from, to));
}
const hydrationRaw = fs.readFileSync(path.join(root, 'client/runtime/scene3d/model-hydration.ts'), 'utf8');
function hydrationTranspile(text: any) {
  return ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}
function hydrationFunctions(first: any, next: any) {
  const from = hydrationRaw.indexOf('  function ' + first + '(');
  const to = hydrationRaw.indexOf('  function ' + next + '(');
  assert.ok(from >= 0 && to > from, first + ' .. ' + next);
  return hydrationTranspile(hydrationRaw.slice(from, to));
}
function hydrationAsyncFunction(first: any, next: any) {
  const from = hydrationRaw.indexOf('  async function ' + first + '(');
  const to = hydrationRaw.indexOf('  async function ' + next + '(');
  assert.ok(from >= 0 && to > from, first + ' .. ' + next);
  return hydrationTranspile(hydrationRaw.slice(from, to));
}

function fixture() {
  const context = vm.createContext({ window: {}, console, Float32Array, Map, Set, WeakMap });
  for (const name of ['10-runtime-primitives.ts', '10-runtime-scene-utils.ts',
    '11-scene-math.ts', '12-scene-geometry.ts', '13-scene-material.ts', '10-runtime-scene-core.ts']) {
    let text = fs.readFileSync(path.join(root, 'client/js/bootstrap-src', name), 'utf8');
    if (name === '10-runtime-scene-core.ts') text = text.slice(0, text.indexOf('// Scene3D shared API'));
    vm.runInContext(text, context, { filename: name });
  }
  context.sceneOwns = (value: any, key: any) => Boolean(value) && Object.prototype.hasOwnProperty.call(value, key);
  context.poses = [];
  context.reloads = 0;
  context.sceneApplyModelSkinPose = (record: any) => { context.poses.push(record.id); };
  context.sceneRehydrateModelsAfterCommand = () => { context.reloads += 1; return Promise.resolve('reloading'); };
  context.sceneApplyModelComputedPose = () => false;
  context.sceneApplyStaticModelObjectTransform = () => {};
  vm.runInContext(
    hydrationFunctions('sceneModelLocalTransformVector', 'sceneModelFitMode') +
    functions('sceneModelTransformMatrix', 'sceneCloneModelAnimations') +
    functions('sceneApplyModelLiveOpacity', 'sceneApplyModelComputedPose') +
    functions('sceneApplyModelLivePatch', 'sceneApplyModelLiveEvent') +
    functions('sceneModelEffectivelyHidden', 'sceneModelTransformMatrix') + looks,
    context,
  );
  context.sceneModelMaxScale = () => 1;
  context.sceneModelZeroOpacityHidesObject = () => false;
  vm.runInContext([
    "function record(id, morphs, animated) {",
    "  return { id, model: { id, morphWeights: morphs ? { mass: 0 } : null, x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0, scaleX: 1, scaleY: 1, scaleZ: 1, visible: true },",
    "    morphTargets: morphs ? [{ skinned: true }] : undefined, objectIDs: [] };",
    "}",
    "const lineman = record('home-00', true), back = record('home-01', true), plain = record('home-02', false);",
    "const state = { objects: new Map(), models: [",
    "  { id: 'home-00', src: '/a.glb', morphWeights: { mass: 0 } }, { id: 'home-01', src: '/a.glb', morphWeights: { mass: 0 } },",
    "  { id: 'home-02', src: '/a.glb', morphWeights: null }],",
    "  _modelSkins: [lineman, back, plain], _modelAnimations: [back] };",
  ].join('\n'), context);
  return (expression: any) => vm.runInContext(expression, context);
}

test('a patch changes one model\'s weights in place and poses it', () => {
  const run = fixture();
  const result = run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', morphWeights: { mass: .8, belly: .3 } }] } }])");
  assert.equal(result, null, 'no reload');
  assert.deepEqual({ ...run('lineman.model.morphWeights') }, { mass: .8, belly: .3 });
  assert.deepEqual({ ...run('state.models[0].morphWeights') }, { mass: .8, belly: .3 }, 'the declared model keeps the patch');
  assert.equal(run('lineman.poseDirty'), true);
  assert.deepEqual([...run('poses')], ['home-00'], 'a model the animation loop does not visit is posed at once');
  assert.deepEqual({ ...run('back.model.morphWeights') }, { mass: 0 }, 'other models keep theirs');
  assert.equal(run('reloads'), 0);
});

test('an animated model folds on its next pass, and an empty map clears the weights', () => {
  const run = fixture();
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-01', morphWeights: {} }] } }])");
  assert.deepEqual({ ...run('back.model.morphWeights') }, {});
  assert.equal(run('back.poseDirty'), true);
  assert.equal(run('poses.length'), 0, 'the animation loop poses it');
});

test('a model declared without weights loads again to keep its targets', () => {
  const run = fixture();
  const result = run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-02', morphWeights: { mass: 1 } }] } }])");
  assert.equal(typeof result.then, 'function', 'the command waits on the reload');
  assert.equal(run('reloads'), 1);
  assert.deepEqual({ ...run('state.models[2].morphWeights') }, { mass: 1 }, 'the reload reads the patched declaration');
});

// generations runs the real hydrateGeneration and the real keys over the fixture's
// models, with a loader that counts what it builds. None of them declares an
// animation: the app drives their clips, so their declarations pass for rigid ones
// and only their stages, which have skins, tell them apart.
function generations() {
  const run = fixture();
  const at = hydrationRaw.indexOf('  async function hydrateGeneration(');
  const end = hydrationRaw.indexOf('  return { loadSceneModelAsset', at);
  assert.ok(at >= 0 && end > at, 'hydrateGeneration');
  run('var built = [];');
  run(hydrationFunctions('sceneAnimatedModelHydrationKey', 'sceneReusableAnimatedModelHydration'));
  const reuse = hydrationRaw.indexOf('  function sceneReusableAnimatedModelHydration(');
  run(hydrationTranspile(hydrationRaw.slice(reuse, at)));
  run(hydrationTranspile(hydrationRaw.slice(at, end)));
  run(functions('sceneStaticModelHydrationKey', 'scenePrepareRigidInstancePatch'));
  run([
    "var sceneModelHydrationIsCurrent = () => true, gosxSceneEmit = () => {}, publishSceneModelHydrationStatus = () => {},",
    "  sceneDestroyModelWasmMixers = () => {}, sceneDestroyStagedModelHydrations = () => {}, modelGenerationSignal = () => {}, sceneModelHydrationOutcome = () => 'done',",
    "  sceneClearHydratedModelRecords = () => { state.objects.clear(); };",
    "function sceneStageModelHydration(_state, model, modelIndex) {",
    "  built.push(model.id);",
    "  const object = { id: model.id + '/body', customUniforms: Object.assign({}, model.materialOverride && model.materialOverride.customUniforms) };",
    "  const record = { id: model.id, model: Object.assign({}, model), morphTargets: model.morphWeights ? [{ skinned: true }] : undefined, objectIDs: [object.id] };",
    "  return Promise.resolve({ ok: true, staged: { model, modelIndex, objects: [object], points: [], labels: [], sprites: [], html: [], lights: [], modelAnimations: [], modelSkins: [record] } });",
    "}",
    "for (const model of state.models) Object.assign(model, { x: 0, y: 0, z: 0, rotationX: 0, rotationY: 0, rotationZ: 0, scaleX: 1, scaleY: 1, scaleZ: 1, materialOverride: { customUniforms: { shirt: 'teal' } } });",
    "async function generation() { built.length = 0; await hydrateGeneration(state, 1, state.models, {}); return built.slice(); }",
  ].join('\n'));
  assert.ok(run('state.models.every(model => sceneRigidInstanceHydrationKey(state, model))'), 'their declarations pass for rigid ones');
  return run;
}

test('a skinned model the app animates is kept by the next generation', async () => {
  const run = generations();
  assert.deepEqual([...await run('generation()')], ['home-00', 'home-01', 'home-02'], 'the first generation builds every model');
  assert.deepEqual([...await run('generation()')], [], 'an unchanged model is not built again');
});

test('a model patched in place is kept by the next generation', async () => {
  const run = generations();
  assert.deepEqual([...await run('generation()')], ['home-00', 'home-01', 'home-02'], 'the first generation builds every model');
  run("var body = state.objects.get('home-00/body')");
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', uniforms: { shirt: 'red' }, visible: false }, { id: 'home-01', morphWeights: { mass: .8 } }] } }])");
  assert.deepEqual([...await run('generation()')], [], 'a new crowd batch builds no player again');
  assert.equal(run("state.objects.get('home-00/body') === body"), true, 'the mounted object stays');
  assert.equal(run('body.customUniforms.shirt'), 'red', 'and shows the patch');
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', uniforms: { shirt: 'gold' } }] } }])");
  assert.deepEqual([...await run('generation()')], [], 'a second patch is kept too');
  assert.deepEqual([...await run('generation()')], [], 'and so is the generation after it');
});

test('a patch that needs a reload builds its own model again, and only that one', async () => {
  const run = generations();
  await run('generation()');
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', uniforms: { shirt: 'red' } }, { id: 'home-02', morphWeights: { mass: 1 } }] } }])");
  assert.equal(run('reloads'), 1);
  assert.deepEqual([...await run('generation()')], ['home-02']);
});

test('a declaration that changes without a patch is built again', async () => {
  const run = generations();
  await run('generation()');
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', uniforms: { shirt: 'red' } }] } }])");
  run("state.models[0] = Object.assign({}, state.models[0], { src: '/b.glb' })");
  assert.deepEqual([...await run('generation()')], ['home-00']);
});

test('scale and visibility patch the record and its root transform', () => {
  const run = fixture();
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', scaleX: 1.05, scaleY: 1.05, scaleZ: 1.05, visible: false }, { id: 'nobody', visible: false }] } }])");
  assert.equal(run('lineman.model.scaleY'), 1.05);
  assert.equal(run('lineman.model.visible'), false);
  assert.equal(run('state.models[0].scaleY'), 1.05);
  assert.equal(run('state.models[0].visible'), false);
  const rt = Array.from(run('lineman.rootTransform'));
  assert.ok(rt.some((v: any) => Math.abs(v - 1.05) < 1e-6), 'the root transform carries the scale: ' + JSON.stringify(rt));
  assert.equal(run('lineman.poseDirty'), true);
  assert.equal(run('poses.length'), 0, 'no weights, no fold');
});

test('a visibility patch hides and shows an animated model\'s objects', () => {
  const run = fixture();
  run("lineman.objectIDs = ['home-00/0', 'home-00/1']; state.objects.set('home-00/0', { id: 'home-00/0', skin: {} }); state.objects.set('home-00/1', { id: 'home-00/1', _attachment: true });");
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', visible: false }] } }])");
  assert.equal(run("state.objects.get('home-00/0')._modelHidden"), true, 'the skinned body leaves the frame');
  assert.equal(run("state.objects.get('home-00/1')._modelHidden"), true, 'its gear goes with it');
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', visible: true }] } }])");
  assert.equal(run("state.objects.get('home-00/0')._modelHidden"), false, 'shown again');
  assert.equal(run("state.objects.get('home-00/1')._modelHidden"), false);
});

// --- attachments (scene.Attachment) -------------------------------------------

function attachFixture(realMesh = false) {
  const context = vm.createContext({ window: {}, console: { warn: (...a: any[]) => context.warnings.push(a.join(' ')) }, Float32Array, Map, Set, WeakMap, Promise });
  context.warnings = [];
  for (const name of ['10-runtime-primitives.ts', '10-runtime-scene-utils.ts', '11-scene-math.ts']) {
    vm.runInContext(fs.readFileSync(path.join(root, 'client/js/bootstrap-src', name), 'utf8'), context, { filename: name });
  }
  context.sceneOwns = (value: any, key: any) => Boolean(value) && Object.prototype.hasOwnProperty.call(value, key);
  context.gear = { objects: [
    { id: 'mask-cage-prim-0', vertices: { count: 3, positions: new Float32Array(9) } },
    { id: 'visor-prim-0', vertices: { count: 2, positions: new Float32Array(6) } },
  ] };
  context.loadSceneModelAsset = async () => context.gear;
  context.boundInputs = [];
  context.sceneModelTransformMatrix = () => new Float32Array(16);
  context.sceneAffineNormalMatrix = () => new Float32Array(9);
  context.sceneAffineDeterminant = () => 1;
  context.sceneTypedFloatArray = (value: any) => value instanceof Float32Array ? new Float32Array(value) : new Float32Array(value || 0);
  context.sceneCloneModelMeshIndices = () => new Uint32Array();
  context.sceneApplyModelObjectHiddenState = () => {};
  context.sceneApplyModelMaterialName = () => {};
  context.sceneApplyModelRenderFlags = () => {};
  context.sceneApplyModelLOD = () => {};
  context.normalizeSceneObject = (object: any) => object;
  vm.runInContext(hydrationFunctions('sceneModelMeshObject', 'sceneInstantiateModelLabel'), context);
  if (realMesh) {
    context.sceneApplyMaterialOverride = (raw: any) => Object.assign({}, raw);
    context.sceneSkinnedBindIdentityBySource = new WeakMap();
    vm.runInContext(hydrationFunctions('sceneInstantiateModelObject', 'sceneModelMeshObject'), context);
    vm.runInContext([
      'var sceneInstantiateModelObjectReal = sceneInstantiateModelObject;',
      'sceneInstantiateModelObject = function(raw, model, prefix, index, skins) {',
      '  boundInputs.push({ joints: raw.vertices.joints, weights: raw.vertices.weights });',
      '  return sceneInstantiateModelObjectReal(raw, model, prefix, index, skins);',
      '};',
    ].join('\n'), context);
  } else {
    context.sceneInstantiateModelObject = (raw: any, model: any, prefix: any, index: any, skins: any) => {
      context.boundInputs.push({ joints: raw.vertices.joints, weights: raw.vertices.weights });
      raw.skin = skins[raw.skinIndex];
      const object = context.sceneModelMeshObject(raw, model, prefix, null, null, null, null);
      return Object.assign(object, { id: prefix + '/' + index, owner: model,
        _modelHidden: context.sceneModelEffectivelyHidden(model, raw) });
    };
  }
  context.sceneModelMaxScale = () => 1;
  context.sceneModelZeroOpacityHidesObject = () => false;
  vm.runInContext(functions('sceneModelEffectivelyHidden', 'sceneApplyModelObjectHiddenState') + looks +
    hydrationAsyncFunction('sceneInstantiateModelAttachments', 'sceneStageModelHydration'), context);
  vm.runInContext([
    "const asset = { nodes: [{ name: 'pelvis' }, { name: 'chest' }, { name: 'head' }] };",
    "const skins = [{ joints: [0, 1, 2] }];",
    "const model = { id: 'home-00', materialOverride: { color: '#ffffff' }, attachments: [",
    "  { name: 'mask', src: '/gear.glb', mesh: 'mask-cage', joint: 'head', hidden: false, material: null },",
    "  { name: 'visor', src: '/gear.glb', mesh: 'visor', joint: 'head', hidden: true, material: { color: '#203040', opacity: 0.4 } },",
    "  { name: 'tail', src: '/gear.glb', mesh: 'visor', joint: 'tail', hidden: false, material: null }] };",
    "const staged = { objects: [] }, ids = [];",
  ].join('\n'), context);
  return (expression: any) => vm.runInContext(expression, context);
}

test('attachments reuse temporary bind streams but keep each actor mesh writable and independent', async () => {
  const run = attachFixture();
  run("model.attachments = ["
    + "{ name: 'mask', src: '/gear.glb', mesh: 'mask-cage', joint: 'head' },"
    + "{ name: 'mask-copy', src: '/gear.glb', mesh: 'mask-cage', joint: 'head' },"
    + "{ name: 'chest-mask', src: '/gear.glb', mesh: 'mask-cage', joint: 'chest' }] ");
  await run('sceneInstantiateModelAttachments({}, 1, model, asset, skins, "home-00", staged, ids)');
  assert.deepEqual([...run('ids')], ['home-00/mask/0', 'home-00/mask-copy/0', 'home-00/chest-mask/0']);
  assert.equal(run('boundInputs[0].joints === boundInputs[1].joints'), true, 'same primitive and bind reuse the temporary joints');
  assert.equal(run('boundInputs[0].weights === boundInputs[1].weights'), true, 'same primitive and bind reuse the temporary weights');
  assert.equal(run('boundInputs[0].joints === boundInputs[2].joints'), false, 'a changed slot gets a newly generated pair');
  assert.deepEqual([...run('staged.objects[0].vertices.joints').slice(0, 4)], [2, 0, 0, 0]);
  assert.deepEqual([...run('staged.objects[2].vertices.joints').slice(0, 4)], [1, 0, 0, 0], 'the chest uses its own slot');
  assert.equal(run('staged.objects[0].vertices.joints === boundInputs[0].joints'), false, 'the actor owns a copied stream');
  assert.equal(run('staged.objects[0].vertices.joints === staged.objects[1].vertices.joints'), false);
  run('staged.objects[0].vertices.joints[0] = 99');
  assert.equal(run('staged.objects[1].vertices.joints[0]'), 2, 'mutating one actor cannot change another');
});

test('attachments reuse temporary bind streams through the real mesh instancer', async () => {
  const run = attachFixture(true);
  run("model.attachments = ["
    + "{ name: 'mask', src: '/gear.glb', mesh: 'mask-cage', joint: 'head' },"
    + "{ name: 'mask-copy', src: '/gear.glb', mesh: 'mask-cage', joint: 'head' }] ");
  await run('sceneInstantiateModelAttachments({}, 1, model, asset, skins, "home-00", staged, ids)');
  assert.equal(run('boundInputs[0].joints === boundInputs[1].joints'), true, 'same primitive and bind reuse temporary joints');
  assert.equal(run('boundInputs[0].weights === boundInputs[1].weights'), true, 'same primitive and bind reuse temporary weights');
  assert.equal(run('staged.objects[0].vertices.joints === staged.objects[1].vertices.joints'), false, 'real mesh instances own writable streams');
  run('staged.objects[0].vertices.joints[0] = 99');
  assert.equal(run('staged.objects[1].vertices.joints[0]'), 2, 'mutating one real mesh cannot change the other');
});

function identityInverseBind(translateX: number): number[] {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, translateX, 0, 0, 1];
}

function setupWeightedAttachment(run: (expression: any) => any): any {
  const gear: any = run('gear');
  gear.nodes = [{ name: 'head' }, { name: 'chest' }];
  gear.objects[0].skin = {
    joints: [0, 1],
    inverseBindMatrices: new Float32Array([
      ...identityInverseBind(2),
      ...identityInverseBind(1),
    ]),
  };
  run('skins[0]').inverseBindMatrices = new Float32Array([
    ...identityInverseBind(0),
    ...identityInverseBind(1),
    ...identityInverseBind(2),
  ]);
  gear.objects[0].vertices.joints = new Float32Array([0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
  gear.objects[0].vertices.weights = new Float32Array([0.75, 0.25, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  return gear;
}

function weightedAttachFixture(): (expression: any) => any {
  const run: (expression: any) => any = attachFixture();
  setupWeightedAttachment(run);
  return run;
}

test('weighted attachments remap gear skin slots onto host skin slots', async () => {
  const run: (expression: any) => any = weightedAttachFixture();
  const gear: any = run('gear');
  const originalJoints: Float32Array = gear.objects[0].vertices.joints;
  const originalWeights: Float32Array = gear.objects[0].vertices.weights;
  await run('sceneInstantiateModelAttachments({}, 1, model, asset, skins, "home-00", staged, ids)');
  assert.deepEqual([...run('ids')], ['home-00/mask/0', 'home-00/visor/1']);
  const mesh: any = run('staged.objects[0]');
  assert.deepEqual([...mesh.vertices.joints], [2, 1, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0]);
  assert.deepEqual([...mesh.vertices.weights], [0.75, 0.25, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  assert.equal(mesh.skin === run('skins[0]'), true, 'the host skin poses it');
  assert.notEqual(mesh.vertices.joints, originalJoints, 'the mapped joints are a copy');
  assert.deepEqual([...originalJoints], [0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0], 'original joints not mutated');
  assert.deepEqual([...originalWeights], [0.75, 0.25, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 'original weights not mutated');
});

test("weighted gear in the model's own material joins the body mesh with its own weights", async () => {
  const run: (expression: any) => any = weightedAttachFixture();
  run("window.__gosx_scene3d_gltf_api = { mergeGear(entry, pieces) { entry.merged = pieces; } }");
  run("staged.objects.push({ id: 'home-00/body', skin: skins[0], vertices: { count: 6 }, _morphAnim: {} })");
  await run('sceneInstantiateModelAttachments({}, 1, model, asset, skins, "home-00", staged, ids)');
  assert.deepEqual([...run('ids')], ['home-00/visor/1'], 'only the visor, which has its own material, stays an object');
  const pieces: any = run('staged.objects[0]._morphAnim.merged');
  assert.equal(pieces.length, 1, 'the weighted mask joins the body');
  assert.deepEqual([...pieces[0].joints], [2, 1, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0], 'on the host joints');
  assert.deepEqual([...pieces[0].weights], [0.75, 0.25, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 'with every vertex weight kept');
});

type WeightedNegativeCase = {
  name: string;
  setup: (run: (expression: any) => any) => void;
  warning: RegExp;
};

const weightedNegativeCases: WeightedNegativeCase[] = [
  {
    name: 'mismatched inverseBind',
    setup: (run: (expression: any) => any): void => {
      const gear: any = run('gear');
      gear.objects[0].skin.inverseBindMatrices[12] = 9;
    },
    warning: /inverse-bind|inverseBind|mismatch|does not match/i,
  },
  {
    name: 'ambiguous duplicate host name',
    setup: (run: (expression: any) => any): void => {
      run('asset.nodes[0].name = "head"');
    },
    warning: /ambiguous|duplicate/i,
  },
  {
    name: 'unknown weighted joint name',
    setup: (run: (expression: any) => any): void => {
      const gear: any = run('gear');
      gear.nodes[1] = { name: 'neck' };
    },
    warning: /unknown|names no joint|no joint/i,
  },
  {
    name: 'nonfinite weight',
    setup: (run: (expression: any) => any): void => {
      const gear: any = run('gear');
      gear.objects[0].vertices.weights[1] = Number.NaN;
    },
    warning: /nonfinite|non-finite|finite|NaN|Infinity/i,
  },
  {
    name: 'bad slot',
    setup: (run: (expression: any) => any): void => {
      const gear: any = run('gear');
      gear.objects[0].vertices.joints[0] = 7;
    },
    warning: /slot|out of range|invalid.*joint|joint.*index/i,
  },
  {
    name: 'zero total weights',
    setup: (run: (expression: any) => any): void => {
      const gear: any = run('gear');
      gear.objects[0].vertices.weights[0] = 0;
      gear.objects[0].vertices.weights[1] = 0;
      gear.objects[0].vertices.weights[2] = 0;
      gear.objects[0].vertices.weights[3] = 0;
    },
    warning: /zero.*weight|total.*weight|no weight/i,
  },
  {
    name: 'declared joint absent from positive weights',
    setup: (run: (expression: any) => any): void => {
      const gear: any = run('gear');
      gear.objects[0].vertices.weights = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
      gear.objects[0].vertices.joints = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
    },
    warning: /declared|absent|no positive|unused|not used|positive weight/i,
  },
];

test('incompatible weighted attachments are skipped and warned while other attachments work', async () => {
  for (const negativeCase of weightedNegativeCases) {
    const run: (expression: any) => any = weightedAttachFixture();
    negativeCase.setup(run);
    await run('sceneInstantiateModelAttachments({}, 1, model, asset, skins, "home-00", staged, ids)');
    assert.deepEqual([...run('ids')], ['home-00/visor/1'], `${negativeCase.name}: mask skipped, visor kept`);
    assert.equal(run('staged.objects.length'), 1, `${negativeCase.name}: only visor staged`);
    assert.equal(run('staged.objects[0]._attachment'), 'visor', `${negativeCase.name}: visor still works`);
    assert.match(run('warnings.join("\\n")'), /mask/, `${negativeCase.name}: warning names mask`);
    assert.match(run('warnings.join("\\n")'), negativeCase.warning, `${negativeCase.name}: warning describes cause`);
  }
});

test('attachments bind their meshes wholly to one joint of the host skin', async () => {
  const run = attachFixture();
  await run('sceneInstantiateModelAttachments({}, 1, model, asset, skins, "home-00", staged, ids)');
  assert.deepEqual([...run('ids')], ['home-00/mask/0', 'home-00/visor/1'], 'each attachment takes only its own mesh');
  const mask = run('staged.objects[0]');
  assert.deepEqual([...mask.vertices.joints], [2, 0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0], 'the head is joint slot 2');
  assert.deepEqual([...mask.vertices.weights], [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
  assert.equal(run('staged.objects[0].skin === skins[0]'), true, 'the host skin poses it');
  assert.equal(run('gear.objects[0].vertices.joints'), undefined, 'the shared gear asset is not changed');
  assert.equal(mask._attachment, 'mask');
  assert.equal(mask._modelHidden, false);
  assert.equal(run('staged.objects[1]._modelHidden'), true, 'a hidden attachment starts hidden');
  assert.equal(run('staged.objects[0].owner.materialOverride.color'), '#ffffff', "no material: the model's own");
  assert.equal(run('staged.objects[1].owner.materialOverride.opacity'), 0.4, 'its own material');
  assert.match(run('warnings.join("\\n")'), /attachment tail names no joint/);
});

test('a patch shows and hides attachments of a mounted model', () => {
  const run = fixture();
  run("state.models[0].attachments = [{ name: 'mask', hidden: false }, { name: 'visor', hidden: true }]");
  run("lineman.model.attachments = state.models[0].attachments");
  run("lineman.objectIDs = ['home-00/mask/0', 'home-00/visor/1']");
  run("state.objects.set('home-00/mask/0', { id: 'home-00/mask/0', _attachment: 'mask', _modelHidden: false })");
  run("state.objects.set('home-00/visor/1', { id: 'home-00/visor/1', _attachment: 'visor', _modelHidden: true })");
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', attachments: { mask: false, visor: true } }] } }])");
  assert.equal(run("state.objects.get('home-00/mask/0')._modelHidden"), true);
  assert.equal(run("state.objects.get('home-00/visor/1')._modelHidden"), false);
  assert.deepEqual(JSON.parse(run("JSON.stringify(state.models[0].attachments.map(a => a.hidden))")), [true, false], 'the declared model keeps the patch');
});

test('a patch sets material values on the model\'s own objects, not on gear with its own material', () => {
  const run = fixture();
  run("state.models[0].materialOverride = { customUniforms: { skin: [1, 1, 1], jersey: [0, 0, 1] } }");
  run("lineman.objectIDs = ['home-00/body/0', 'home-00/visor/1']");
  run("state.objects.set('home-00/body/0', { id: 'home-00/body/0', customUniforms: { skin: [1, 1, 1], jersey: [0, 0, 1] } })");
  run("state.objects.set('home-00/visor/1', { id: 'home-00/visor/1', _attachment: 'visor', _attachmentMaterial: true, customUniforms: { tint: 1 } })");
  run("var before = state.objects.get('home-00/body/0').customUniforms");
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', uniforms: { skin: [0.4, 0.25, 0.18] } }] } }])");
  assert.deepEqual(JSON.parse(run("JSON.stringify(state.objects.get('home-00/body/0').customUniforms)")), { skin: [0.4, 0.25, 0.18], jersey: [0, 0, 1] });
  assert.equal(run("state.objects.get('home-00/body/0').customUniforms !== before"), true, 'a new values object, so the material profile sees the change');
  assert.deepEqual(JSON.parse(run("JSON.stringify(state.objects.get('home-00/visor/1').customUniforms)")), { tint: 1 });
  assert.equal(run("state.objects.get('home-00/body/0')._matRev"), 1, 'the patch advances the body\'s material revision, which the material profile cache trusts');
  assert.equal(run("state.objects.get('home-00/visor/1')._matRev"), undefined, 'gear with its own material keeps none');
  assert.deepEqual(JSON.parse(run("JSON.stringify(state.models[0].materialOverride.customUniforms)")), { skin: [0.4, 0.25, 0.18], jersey: [0, 0, 1] }, 'the declared model keeps the patch');
});

test('a patch gives a model its own joint scales by joint name and poses it', () => {
  const run = fixture();
  run("lineman.nodes = [{ name: 'hips' }, { name: 'head' }, { name: 'eye' }]");
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', jointScales: { head: 1.08, eye: 1, nose: 2, hips: -1 } }] } }])");
  assert.deepEqual(Array.from(run('lineman.jointScales')), [1, 1.08, 1], 'a factor per node; unnamed nodes, 1 and bad factors stay 1');
  assert.deepEqual({ ...run('state.models[0].jointScales') }, { head: 1.08, eye: 1, nose: 2, hips: -1 }, 'the declared model keeps the patch');
  assert.equal(run('lineman.poseDirty'), true);
  assert.deepEqual([...run('poses')], ['home-00']);
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', jointScales: {} }] } }])");
  assert.equal(run('lineman.jointScales'), null, 'an empty map clears them');
  assert.deepEqual(Array.from(run("sceneModelJointScales([{ name: 'head' }], { head: 1.1 })")), [1.1]);
  assert.equal(run("sceneModelJointScales([{ name: 'head' }], null)"), null);
});

test('a patch with joint scales and a new scale poses once, at the new placement', () => {
  const run = fixture();
  run("lineman.nodes = [{ name: 'hips' }, { name: 'head' }]");
  run("sceneApplyModelSkinPose = record => poses.push(record.model.scaleY)");
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', jointScales: { head: 1.05 }, morphWeights: { mass: 1 }, scaleX: 1.05, scaleY: 1.05, scaleZ: 1.05 }] } }])");
  assert.deepEqual([...run('poses')], [1.05], 'one pose, after the scale');
});


test('active deformable attachment targets stay standalone while ordinary and disabled targets merge', async () => {
  const run = attachFixture();
  run([
    "window.__gosx_scene3d_gltf_api = { mergeGear(entry, pieces) { entry.merged.push(pieces.map(p => p.count)); } };",
    "model.attachments = [",
    "  { name: 'mask', src: '/gear.glb', mesh: 'mask-cage', joint: 'head', hidden: false, material: null },",
    "  { name: 'disabled', src: '/gear.glb', mesh: 'visor', joint: 'head', hidden: false, material: null },",
    "  { name: 'ordinary', src: '/gear.glb', mesh: 'mask-cage', joint: 'head', hidden: false, material: null },",
    "  { name: 'visor', src: '/gear.glb', mesh: 'visor', joint: 'head', hidden: true, material: { color: '#203040' } }];",
    "staged.objects.push({ id: 'home-00/body', skin: skins[0], vertices: { count: 6 }, _morphAnim: { merged: [] } });",
  ].join('\n'));
  await run("sceneInstantiateModelAttachments({ deformables: ["
    + "{ id: 'cloth', targetObjectId: 'home-00/mask/0' },"
    + "{ id: 'disabled-cloth', targetObjectId: 'home-00/disabled/1', enabled: false }] },"
    + ' 1, model, asset, skins, "home-00", staged, ids)');
  assert.deepEqual([...run('ids')], ['home-00/mask/0', 'home-00/visor/1'], 'the active target stays standalone with the own-material visor');
  assert.equal(run('staged.objects[1]._attachment'), 'mask');
  assert.equal(run('staged.objects[1]._modelHidden'), false, 'the active visible target keeps its visibility');
  assert.equal(run('staged.objects[2]._modelHidden'), true, 'the hidden own-material attachment stays hidden');
  assert.deepEqual(JSON.parse(run('JSON.stringify(staged.objects[0]._morphAnim.merged)')), [[2, 3]], 'disabled and ordinary attachments still merge, but not the active target');
});

test('gear in the model\'s own material joins the body mesh; gear with its own material stays an object', async () => {
  const run = attachFixture();
  run("window.__gosx_scene3d_gltf_api = { mergeGear(entry, pieces) { entry.merged.push(pieces.map(p => p.count)); } }");
  run("staged.objects.push({ id: 'home-00/body', skin: skins[0], vertices: { count: 6 }, _morphAnim: { merged: [] } })");
  await run('sceneInstantiateModelAttachments({}, 1, model, asset, skins, "home-00", staged, ids)');
  assert.deepEqual([...run('ids')], ['home-00/visor/1'], 'only the visor, which has its own material, is an object of its own');
  assert.deepEqual(JSON.parse(run('JSON.stringify(staged.objects[0]._morphAnim.merged)')), [[3]], 'the shown mask joins the body; the hidden visor is not merged');
  run("lineman = { id: 'home-00', model, objectIDs: ['home-00/body'] }");
  run("state = { objects: new Map([['home-00/body', staged.objects[0]]]) }");
  run("scenePatchModelAttachments(state, lineman, [{ name: 'mask', hidden: true }, { name: 'visor', hidden: false }, { name: 'tail', hidden: true }])");
  assert.deepEqual(JSON.parse(run('JSON.stringify(staged.objects[0]._morphAnim.merged)')), [[3], []], 'hiding the mask takes it out of the body again');
});

test('model patches pass retained morph weights to static gear merges only when supplied', () => {
  const run = fixture();
  run([
    "window.__gosx_scene3d_gltf_api = { calls: [], mergeGear(entry, pieces, weights) {",
    "  this.calls.push({ arity: arguments.length, weights, pieces: pieces.map(piece => piece.id) });",
    "  entry.body = entry.body || {}; entry.tail = pieces;",
    "} };",
    "var host = { _gearStaticMorph: true, _morphAnim: { skinned: true, tail: [] }, _gearPieces: { mask: [{ id: 'mask-1' }] } };",
    "lineman.objectIDs = ['body']; state.objects.set('body', host);",
    "state.models[0].attachments = [{ name: 'mask', hidden: true }];",
  ].join('\n'));
  run("applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', morphWeights: { mass: .7 }, attachments: { mask: true } }] } }])");
  assert.equal(run('window.__gosx_scene3d_gltf_api.calls[0].arity'), 3);
  assert.deepEqual({ ...run('window.__gosx_scene3d_gltf_api.calls[0].weights') }, { mass: .7 });
  assert.deepEqual([...run('window.__gosx_scene3d_gltf_api.calls[0].pieces')], ['mask-1']);

  run("delete host._gearStaticMorph; applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', morphWeights: { mass: .8 }, attachments: { mask: true } }] } }])");
  assert.equal(run('window.__gosx_scene3d_gltf_api.calls[1].arity'), 2, 'an animated/unknown host without the static flag gets no morph weights');
  run("host._gearStaticMorph = true; applySceneCommands(state, [{ kind: 16, data: { models: [{ id: 'home-00', attachments: { mask: true } }] } }])");
  assert.equal(run('window.__gosx_scene3d_gltf_api.calls[2].arity'), 2, 'an attachment-only patch cannot reuse stale model weights');
});

test('unchanged immutable gear selections skip merges but changes to pieces, order, arrays, or revisions merge', async () => {
  const run = attachFixture();
  run([
    "gear.objects[0].vertices.immutable = true; gear.objects[0].vertices.revision = 0; model.attachments.forEach(function(attach) { attach.hidden = true; });",
    "window.__gosx_scene3d_gltf_api = { mergeGear(entry, pieces) {",
    "  if (!entry.body) entry.body = Object.assign({}, entry.vertices);",
    "  entry.tail = pieces; entry.merges = (entry.merges || 0) + 1;",
    "} };",
    "var host = { _morphAnim: { vertices: { count: 6 } }, skin: skins[0], vertices: { count: 6 }, _gearPieces: null };",
    "staged.objects.push(host);",
  ].join('\n'));
  await run('sceneInstantiateModelAttachments({}, 1, model, asset, skins, "home-00", staged, ids)');
  run("var lineman = { model, objectIDs: ['body'] }; var state = { objects: new Map([['body', staged.objects[0]]]) };");
  assert.equal(run('staged.objects[0]._morphAnim.merges'), 1, 'hydration makes the initial merge');
  assert.equal(run('staged.objects[0]._morphAnim.tail.length'), 0, 'the initial merge is retained even with no visible pieces');
  run('scenePatchModelAttachments(state, lineman, model.attachments)');
  assert.equal(run('staged.objects[0]._morphAnim.merges'), 1, 'same empty immutable selection skips');

  run("var mask = { name: 'mask', hidden: false }; scenePatchModelAttachments(state, lineman, [mask])");
  assert.equal(run('staged.objects[0]._morphAnim.merges'), 2, 'showing changes the selected set');
  run("mask.hidden = true; scenePatchModelAttachments(state, lineman, [mask])");
  assert.equal(run('staged.objects[0]._morphAnim.merges'), 3, 'hiding takes the piece out');
  run("mask.hidden = false; scenePatchModelAttachments(state, lineman, [mask])");
  assert.equal(run('staged.objects[0]._morphAnim.merges'), 4, 'showing restores it');

  run("var extraPiece = { count: 1, immutable: true, revision: 0 }; staged.objects[0]._gearPieces.extra = [extraPiece]; var extra = { name: 'extra', hidden: false }; scenePatchModelAttachments(state, lineman, [mask, extra])");
  assert.equal(run('staged.objects[0]._morphAnim.merges'), 5, 'adding geometry merges');
  run('scenePatchModelAttachments(state, lineman, [extra, mask])');
  assert.equal(run('staged.objects[0]._morphAnim.merges'), 6, 'changed piece order merges');
  run("var replacement = { count: 1, immutable: true, revision: 0 }; staged.objects[0]._gearPieces.extra = [replacement]; scenePatchModelAttachments(state, lineman, [extra, mask])");
  assert.equal(run('staged.objects[0]._morphAnim.merges'), 7, 'replacement piece arrays merge');
  run('replacement.revision++; scenePatchModelAttachments(state, lineman, [extra, mask])');
  assert.equal(run('staged.objects[0]._morphAnim.merges'), 8, 'a geometry revision merges');
});


test('the WebGPU material signature is rebuilt only when a field of the material changed, in place or nested', () => {
  const source = createRequire(import.meta.url)('./scene3d-renderer-source-set.ts').readSceneRendererBackendSrc('webgpu');
  const from = source.indexOf('  var webGPUSignatureReads');
  const to = source.indexOf('  function webGPUPrepareMaterialFrame(');
  assert.ok(from > 0 && to > from);
  const context = vm.createContext({ window: { __gosx_scene3d_counters: {} }, JSON, Object, WeakMap, Array });
  vm.runInContext('var materialCacheFields = ["color", "roughness", "textureDescriptors"];' + source.slice(from, to).replace(/: any\)/g, ')').replace(/\): string \{/g, ') {').replace(/value: any/g, 'value'), context);
  const sign = (m: any) => vm.runInContext('webGPUMaterialSignature', context)(m);
  const builds = () => context.window.__gosx_scene3d_counters.materialSignatures;
  const material = { color: '#fff', roughness: 0.5, textureDescriptors: { albedo: { wrap: 'repeat' } } };
  const first = sign(material);
  assert.equal(sign(material), first);
  assert.equal(sign(material), first);
  assert.equal(builds(), 1, 'an unchanged material is not rebuilt');
  material.color = '#000';
  const second = sign(material);
  assert.notEqual(second, first, 'an edit in place shows');
  material.textureDescriptors.albedo.wrap = 'clamp';
  assert.notEqual(sign(material), second, 'an edit of a nested descriptor shows');
  assert.equal(builds(), 3);
});

test('an attachment named constructor hydrates and toggles like any other name', async () => {
  const run = attachFixture();
  run([
    "window.__gosx_scene3d_gltf_api = { mergeGear: function(meta, pieces) { window.__mergedCounts = pieces.map(p => p.count); } };",
    "model.attachments = [{ name: 'constructor', src: '/gear.glb', mesh: 'mask-cage', joint: 'head', hidden: false, material: null }];",
    "var host = { _morphAnim: {}, skin: skins[0], vertices: { count: 99, positions: new Float32Array(9) } };",
    "staged.objects.push(host);",
  ].join('\n'));
  await run('sceneInstantiateModelAttachments({}, 1, model, asset, skins, "home-00", staged, ids)');
  assert.deepEqual([...run('window.__mergedCounts')], [3], 'the constructor-named gear merged into the host');
  run("model.attachments[0].hidden = true; sceneMergeModelGear(host, model.attachments);");
  assert.deepEqual([...run('window.__mergedCounts')], [], 'hidden gear leaves the merged body');
  run("model.attachments[0].hidden = false; sceneMergeModelGear(host, model.attachments);");
  assert.deepEqual([...run('window.__mergedCounts')], [3], 'shown gear restores its vertex count');
});
