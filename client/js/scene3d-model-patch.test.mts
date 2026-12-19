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

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ts = createRequire(import.meta.url)('../runtime/node_modules/typescript');
const mount = fs.readFileSync(path.join(root, 'client/runtime/scene3d/mount-webgl.ts'), 'utf8');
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

function attachFixture() {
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
  context.sceneInstantiateModelObject = (raw: any, model: any, prefix: any, index: any, skins: any) => Object.assign({}, raw, {
    id: prefix + '/' + index, skin: skins[raw.skinIndex], owner: model,
    _modelHidden: context.sceneModelEffectivelyHidden(model, raw) });
  context.sceneModelMaxScale = () => 1;
  context.sceneModelZeroOpacityHidesObject = () => false;
  vm.runInContext(functions('sceneModelEffectivelyHidden', 'sceneModelTransformMatrix') + looks +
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

test('sceneMergeModelGear only reuses unchanged immutable gear pieces', () => {
  const run = attachFixture();
  run("window.__mergeCount = 0; window.__gosx_scene3d_gltf_api = { mergeGear(entry, pieces) { window.__mergeCount += 1; entry.body = {}; entry.tail = pieces; } }");
  run("var maskPiece = { immutable: true, revision: 0 }, glovePiece = { immutable: true, revision: 0 }; var visor = { name: 'visor', hidden: true }; var host = { _gearPieces: { mask: [maskPiece], glove: [glovePiece] }, _morphAnim: {} }; model.attachments = [{ name: 'mask', hidden: false }, { name: 'glove', hidden: false }, visor]");
  run('sceneMergeModelGear(host, model.attachments)');
  assert.equal(run('window.__mergeCount'), 1, 'the first merge runs');

  run('visor.hidden = false; sceneMergeModelGear(host, model.attachments)');
  assert.equal(run('window.__mergeCount'), 1, 'an unrelated separately rendered visor does not invalidate the gear merge');

  run('host._gearPieces.mask = [glovePiece]; host._gearPieces.glove = [maskPiece]; sceneMergeModelGear(host, model.attachments)');
  assert.equal(run('window.__mergeCount'), 2, 'a permutation forces a merge');
  run("var replacement = { immutable: true, revision: 0 }; host._gearPieces.mask = [replacement]; sceneMergeModelGear(host, model.attachments)");
  assert.equal(run('window.__mergeCount'), 3, 'replacement identity forces a merge');
  run('model.attachments[0].hidden = true; sceneMergeModelGear(host, model.attachments)');
  assert.equal(run('window.__mergeCount'), 4, 'hiding a piece forces a merge');

  run('model.attachments[0].hidden = false; sceneMergeModelGear(host, model.attachments)');
  run('replacement.immutable = false; sceneMergeModelGear(host, model.attachments)');
  run('sceneMergeModelGear(host, model.attachments)');
  assert.equal(run('window.__mergeCount'), 7, 'a mutable piece forces each repeated merge');
  run('replacement.immutable = true; replacement.revision = 1; sceneMergeModelGear(host, model.attachments)');
  assert.equal(run('window.__mergeCount'), 8, 'a nonzero revision forces a merge');
  run('sceneMergeModelGear(host, model.attachments)');
  assert.equal(run('window.__mergeCount'), 9, 'a revisioned piece forces a merge even on repeat');
});

test('rigid gear streams are cached per generation by raw object and joint slot', async () => {
  const run = attachFixture();
  run("window.__gosx_scene3d_gltf_api = { mergeGear(entry, pieces) { entry.merged.push(pieces.map(p => p.count)); } }");
  run("cache = new WeakMap()");
  run("state = { deformables: [] }");
  run("staged1 = { objects: [{ id: 'home-00/body', skin: skins[0], vertices: { count: 6 }, _morphAnim: { merged: [] } }] }, ids1 = []");
  run("staged2 = { objects: [{ id: 'home-00/body', skin: skins[0], vertices: { count: 6 }, _morphAnim: { merged: [] } }] }, ids2 = []");
  await run('sceneInstantiateModelAttachments(state, 1, model, asset, skins, "home-00", staged1, ids1, cache)');
  await run('sceneInstantiateModelAttachments(state, 1, model, asset, skins, "home-00", staged2, ids2, cache)');
  assert.equal(run('staged1.objects[0]._gearPieces.mask[0] === staged2.objects[0]._gearPieces.mask[0]'), true, 'the same rigid gear stream is reused for the same raw object and joint slot');
  assert.equal(run('staged1.objects[0]._gearPieces !== staged2.objects[0]._gearPieces'), true, 'each host keeps its own gear-piece container');
  assert.equal(run('staged1.objects.find(function(o) { return o.id.indexOf("home-00/visor/") === 0; }) !== staged2.objects.find(function(o) { return o.id.indexOf("home-00/visor/") === 0; })'), true, 'separate visor objects are not reused from the cache');
  run("staged3 = { objects: [{ id: 'home-00/body', skin: skins[0], vertices: { count: 6 }, _morphAnim: { merged: [] } }] }, ids3 = []");
  run("state = { deformables: [{ enabled: true, targetObjectId: 'home-00/mask/0' }] }");
  await run('sceneInstantiateModelAttachments(state, 1, model, asset, skins, "home-00", staged3, ids3, cache)');
  assert.deepEqual([...run('ids3')], ['home-00/mask/0', 'home-00/visor/1'], 'with a warmed cache the deformable-targeted mask still stays a separate object');
  assert.equal(run('staged3.objects.find(function(o) { return o.id === "home-00/mask/0"; }) !== staged3.objects[0]'), true, 'the warmed-cache mask is not merged into its host');
  run("model.attachments[0].joint = 'chest'");
  run("state = { deformables: [] }");
  run("staged4 = { objects: [{ id: 'home-00/body', skin: skins[0], vertices: { count: 6 }, _morphAnim: { merged: [] } }] }, ids4 = []");
  await run('sceneInstantiateModelAttachments(state, 1, model, asset, skins, "home-00", staged4, ids4, cache)');
  assert.equal(run('staged4.objects[0]._gearPieces.mask[0] !== staged1.objects[0]._gearPieces.mask[0]'), true, 'a different joint slot gets a different rigid gear stream');
  run("staged5 = { objects: [{ id: 'home-00/body', skin: skins[0], vertices: { count: 6 }, _morphAnim: { merged: [] } }] }, ids5 = []");
  run("state = { deformables: [{ enabled: true, targetObjectId: 'home-00/mask/0' }] }");
  await run('sceneInstantiateModelAttachments(state, 1, model, asset, skins, "home-00", staged5, ids5, cache)');
  assert.equal(run('staged5.objects.find(function(o) { return o.id === "home-00/mask/0"; })._attachmentJoint'), 1, 'the chest attachment carries joint slot 1');
});

test('gear targeted by an enabled deformable stays a separate object at its original id', async () => {
  const run = attachFixture();
  run("window.__gosx_scene3d_gltf_api = { mergeGear(entry, pieces) { entry.merged.push(pieces.map(p => p.count)); } }");
  run("staged.objects.push({ id: 'home-00/body', skin: skins[0], vertices: { count: 6 }, _morphAnim: { merged: [] } })");
  run("state = { deformables: [{ enabled: true, targetObjectId: 'home-00/mask/0' }] }");
  await run('sceneInstantiateModelAttachments(state, 1, model, asset, skins, "home-00", staged, ids)');
  assert.deepEqual([...run('ids')], ['home-00/mask/0', 'home-00/visor/1'], 'the deformable-targeted mask stays an object of its own, before the visor');
  assert.deepEqual(JSON.parse(run('JSON.stringify(staged.objects[0]._morphAnim.merged)')), [], 'no merged mask');
  assert.equal(run('staged.objects.find(function(o) { return o.id === "home-00/mask/0"; })._attachmentJoint'), 2, 'the separate mask carries its attachment joint slot');
  assert.equal(run('Object.prototype.hasOwnProperty.call(staged.objects.find(function(o) { return o.id === "home-00/mask/0"; }), "_attachmentMaterial")'), false, 'the separate mask inherits the model material, so it has no attachment material flag');
  const maskHidden = () => run('state.objects.get("home-00/mask/0")._modelHidden');
  run("lineman = { id: 'home-00', model, objectIDs: ['home-00/body'].concat(ids) }");
  run("state = { objects: new Map(staged.objects.map(function(o) { return [o.id, o]; })) }");
  run("scenePatchModelAttachments(state, lineman, [{ name: 'mask', hidden: true }, { name: 'visor', hidden: false }, { name: 'tail', hidden: true }])");
  assert.equal(maskHidden(), true, 'hiding hides the separate mask');
  run("scenePatchModelAttachments(state, lineman, [{ name: 'mask', hidden: false }, { name: 'visor', hidden: false }, { name: 'tail', hidden: true }])");
  assert.equal(maskHidden(), false, 'showing redisplays the separate mask');
  assert.deepEqual(JSON.parse(run('JSON.stringify(staged.objects[0]._morphAnim.merged)')), [], 'mask is still not merged after patching');
  for (const deformables of [[{ enabled: false, targetObjectId: 'home-00/mask/0' }], [{ enabled: true, targetObjectId: 'home-00/mask/01' }]]) {
    const freshRun = attachFixture();
    freshRun("window.__gosx_scene3d_gltf_api = { mergeGear(entry, pieces) { entry.merged.push(pieces.map(p => p.count)); } }");
    freshRun("staged.objects.push({ id: 'home-00/body', skin: skins[0], vertices: { count: 6 }, _morphAnim: { merged: [] } })");
    freshRun('state = { deformables: ' + JSON.stringify(deformables) + ' }');
    await freshRun('sceneInstantiateModelAttachments(state, 1, model, asset, skins, "home-00", staged, ids)');
    assert.deepEqual([...freshRun('ids')], ['home-00/visor/1'], 'a disabled deformable or a near-match id still merges the mask');
    assert.deepEqual(JSON.parse(freshRun('JSON.stringify(staged.objects[0]._morphAnim.merged)')), [[3]], 'the mask joins the body');
  }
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

test('the WebGPU material signature is rebuilt only when a field of the material changed, in place or nested', () => {
  const source = createRequire(import.meta.url)('./scene3d-renderer-source-set.ts').readSceneRendererBackendSrc('webgpu');
  const from = source.indexOf('  function webGPUTextureDescriptorSnapshot(');
  const to = source.indexOf('  function webGPUPrepareMaterialFrame(');
  assert.ok(from > 0 && to > from);
  const context = vm.createContext({ window: { __gosx_scene3d_counters: {} }, JSON, Object, WeakMap, Array });
  const fragment = 'var materialCacheFields = ["color", "roughness", "textureDescriptors"];' + source.slice(from, to);
  const transpiled = ts.transpileModule(fragment, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInContext(transpiled, context);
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
