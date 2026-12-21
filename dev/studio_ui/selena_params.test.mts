import assert from 'node:assert/strict';
import test from 'node:test';
import {applyPreset, buildLiveUniformPatch, buildParamPanelModel, formatPresetCode, updateParamValue} from './selena_params.mts';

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

test('preset export emits deterministic Selena and Go snippets', () => {
  const values = {tint:'#336699', roughness:.25};
  const selena = formatPresetCode('Lava', values);
  assert.ok(selena.indexOf('param roughness') < selena.indexOf('param tint'));
  assert.match(selena, /rgb\(/);
  const go = formatPresetCode('Lava', values, 'go');
  assert.ok(go.indexOf('"roughness"') < go.indexOf('"tint"'));
  assert.match(go, /"#336699"/);
});
