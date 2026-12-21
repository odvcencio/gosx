import assert from 'node:assert/strict';
import test from 'node:test';
import {AGX_LOOK_OPTIONS, applyPreset, buildLiveUniformPatch, buildParamPanelModel, formatGoSceneSnippet, formatPresetCode, LOOK_PRESETS, MATERIAL_FINISH_PRESETS, summarizeModifiedParams, updateParamValue, type SelenaParamPanelModel, type StudioLookPresetId, type MaterialFinishPresetId} from './selena_params.mts';

const schema = {
  material: 'Lava',
  controls: [
    {name:'roughness', type:'float', min:0, max:1, step:.1, default:.4, group:'Surface'},
    {name:'tint', type:'color', color:true, default:'#cc6633'},
  ],
  presets: [{name:'Gloss', values:{roughness:.1, tint:'#123456'}}],
};

test('parameter panel model exposes ranges, groups, values and color swatches', () => {
  const model = buildParamPanelModel(schema);
  assert.equal(model.material, 'Lava');
  assert.equal(model.controls[0].kind, 'range');
  assert.equal(model.controls[0].value, .4);
  assert.equal(model.controls[0].group, 'Surface');
  assert.equal(model.controls[1].kind, 'color');
  assert.equal(model.controls[1].swatch, '#CC6633');
  assert.equal(model.presets[0].name, 'Gloss');
});

test('slider and color updates are immutable and clamped/snapped', () => {
  const model = buildParamPanelModel(schema);
  const moved = updateParamValue(model, 'roughness', 1.7);
  assert.equal(moved.values.roughness, 1);
  assert.equal(model.values.roughness, .4);
  assert.equal(updateParamValue(model, 'roughness', .26).values.roughness, .3);
  const color = updateParamValue(model, 'tint', '#abc');
  assert.equal(color.values.tint, '#AABBCC');
  assert.equal(color.controls[1].swatch, '#AABBCC');
});

test('preset changes produce a compact immediate uniform patch', () => {
  const model = buildParamPanelModel(schema);
  const next = applyPreset(model, 'Gloss');
  assert.equal(next.values.roughness, .1);
  assert.deepEqual(buildLiveUniformPatch(next, 'roughness', .8), {roughness:.8});
  assert.deepEqual(buildLiveUniformPatch(next), {roughness:.1, tint:'#123456'});
  assert.deepEqual(buildLiveUniformPatch(next, {roughness:.63}), {roughness:.6});
});

test('presentation and finish presets expose the curated, typed preset identifiers', () => {
  const lookIDs: readonly StudioLookPresetId[] = LOOK_PRESETS.map(({id}) => id);
  const finishIDs: readonly MaterialFinishPresetId[] = MATERIAL_FINISH_PRESETS.map(({id}) => id);
  assert.deepEqual(lookIDs, ['studio', 'showroom', 'flagship-showroom', 'sunset', 'dramatic-rim', 'golden-hour', 'cyber-neon']);
  assert.deepEqual(finishIDs, ['chrome', 'car-paint', 'crystal', 'brushed-metal', 'jade', 'velvet', 'obsidian', 'matte-clay']);
  assert.ok(LOOK_PRESETS.every(preset => preset.label && preset.description && preset.values));
  assert.ok(MATERIAL_FINISH_PRESETS.every(preset => preset.label && preset.description && preset.values));
});

test('flagship showroom exposes AgX look choices and calibrated EDR/glare defaults', () => {
  assert.deepEqual(AGX_LOOK_OPTIONS, ['default', 'punchy', 'golden', 'noir']);
  const preset = LOOK_PRESETS.find(item => item.id === 'flagship-showroom');
  assert.ok(preset);
  assert.equal(preset.name, 'Flagship Showroom');
  assert.equal(preset.values.agxLook, 'default');
  assert.equal(preset.values.edrHeadroom, 1.5);
  assert.equal(preset.values.glareStrength, .16);

  const model = buildParamPanelModel({
    material: 'Flagship Showroom',
    controls: [
      {name:'agxLook', type:'select', default:'default'},
      {name:'edrHeadroom', type:'float', min:0, max:4, step:.1, default:1.5},
      {name:'glareStrength', type:'float', min:0, max:2, step:.01, default:.16},
    ],
    presets: [preset],
  });
  const applied = applyPreset(model, 'Flagship Showroom');
  assert.equal(applied.values.agxLook, 'default');
  assert.equal(applied.values.edrHeadroom, 1.5);
  assert.equal(applied.values.glareStrength, .16);
});
test('modified parameter summary compares to the active finish and reports changed groups', () => {
  const model = buildParamPanelModel(schema);
  const finish = MATERIAL_FINISH_PRESETS.find(preset => preset.id === 'chrome');
  const defaultSummary = summarizeModifiedParams(model, finish);
  assert.equal(defaultSummary.count, 2);
  assert.deepEqual(defaultSummary.groups, ['Other', 'Surface']);
  assert.deepEqual(defaultSummary.names, ['roughness', 'tint']);

  const tuned = updateParamValue(model, 'roughness', .8);
  const tunedSummary = summarizeModifiedParams(tuned, finish);
  assert.equal(tunedSummary.changedCount, 2);
  assert.deepEqual(tunedSummary.changedGroups, ['Other', 'Surface']);
  assert.equal(summarizeModifiedParams(applyPreset(model, finish), finish).count, 0);
});

test('Go scene snippet includes selected look, finish and sorted live uniform overrides', () => {
  const model: SelenaParamPanelModel = buildParamPanelModel(schema, {roughness:.27, tint:'#336699'});
  const snippet = formatGoSceneSnippet(model, 'golden-hour', 'chrome');
  assert.match(snippet, /scene\.NewBuilder\(\)/);
  assert.match(snippet, /Lava/);
  assert.match(snippet, /golden-hour/);
  assert.match(snippet, /chrome/);
  assert.ok(snippet.indexOf('"roughness"') < snippet.indexOf('"tint"'));
  assert.match(snippet, /0\.27/);
  assert.match(snippet, /#336699/);
});
