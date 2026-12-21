export function buildParamPanelModel(schema, values = {}) {
  const source = schema?.paramUI ?? schema ?? {};
  const controls = Array.isArray(source.controls) ? source.controls : [];
  const modelValues = {};
  const modelControls = controls.map(control => {
    const key = control.name;
    const value = Object.prototype.hasOwnProperty.call(values, key) ? values[key] : control.default;
    const color = Boolean(control.color || String(control.type || '').toLowerCase() === 'color');
    modelValues[key] = value;
    return {
      ...control,
      label: control.label || key,
      kind: color ? 'color' : Number.isFinite(control.min) && Number.isFinite(control.max) ? 'range' : 'value',
      value,
      swatch: color ? normalizeHex(value) : undefined,
    };
  });
  return {
    material: source.material || schema?.material || '',
    controls: modelControls,
    presets: Array.isArray(source.presets) ? source.presets.map(preset => ({...preset, values: {...(preset.values || {})}})) : [],
    values: modelValues,
  };
}

function normalizeHex(value) {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (/^#[0-9a-f]{3}$/i.test(text)) return `#${text.slice(1).split('').map(ch => ch + ch).join('').toUpperCase()}`;
  if (/^#[0-9a-f]{6}$/i.test(text)) return text.toUpperCase();
  return value;
}

function normalizedValue(control, value) {
  if (control.color || String(control.type || '').toLowerCase() === 'color') return normalizeHex(value);
  if (control.kind === 'range' || Number.isFinite(control.min) || Number.isFinite(control.max)) {
    let number = Number(value);
    if (!Number.isFinite(number)) return control.value;
    if (Number.isFinite(control.min)) number = Math.max(control.min, number);
    if (Number.isFinite(control.max)) number = Math.min(control.max, number);
    if (Number.isFinite(control.step) && control.step > 0) {
      const base = Number.isFinite(control.min) ? control.min : 0;
      number = base + Math.round((number - base) / control.step) * control.step;
      number = Number(number.toFixed(10));
      if (Number.isFinite(control.min)) number = Math.max(control.min, number);
      if (Number.isFinite(control.max)) number = Math.min(control.max, number);
    }
    return number;
  }
  return value;
}

export function updateParamValue(model, name, value) {
  const controls = model?.controls || [];
  const control = controls.find(item => item.name === name);
  if (!control) return model;
  const nextValue = normalizedValue(control, value);
  const values = {...(model.values || {}), [name]: nextValue};
  return {
    ...model,
    values,
    controls: controls.map(item => item.name === name
      ? {...item, value: nextValue, swatch: item.kind === 'color' ? normalizeHex(nextValue) : undefined}
      : item),
  };
}

export function applyPreset(model, preset) {
  const selected = typeof preset === 'string'
    ? (model?.presets || []).find(item => item.name === preset)
    : preset;
  if (!selected || !selected.values) return model;
  let next = model;
  for (const [name, value] of Object.entries(selected.values)) next = updateParamValue(next, name, value);
  return next;
}

// Build a small patch suitable for immediate uniform updates after a source
// hot-swap. Pass (model, name, value), (model, changes), or only model for all
// current controls. The result is a flat uniforms object with no copies of the
// full shader/material payload.
export function buildLiveUniformPatch(model, nameOrChanges, value) {
  let changes;
  if (typeof nameOrChanges === 'string') changes = {[nameOrChanges]: value};
  else if (nameOrChanges && typeof nameOrChanges === 'object') changes = nameOrChanges;
  else changes = model?.values || {};
  const controls = new Map((model?.controls || []).map(control => [control.name, control]));
  const patch = {};
  for (const [name, nextValue] of Object.entries(changes)) {
    const control = controls.get(name);
    if (control) patch[name] = normalizedValue(control, nextValue);
  }
  return patch;
}

export function formatPresetCode(material, values, language = 'selena') {
  const keys = Object.keys(values || {}).sort();
  if (String(language).toLowerCase() === 'go' || String(language).toLowerCase() === 'golang') {
    const lines = [`// Preset values for ${material}`, 'preset := map[string]any{'];
    for (const key of keys) lines.push(`\t${JSON.stringify(key)}: ${goLiteral(values[key])},`);
    lines.push('}');
    return `${lines.join('\n')}\n`;
  }
  const identifier = value => {
    const safe = String(value || '').replace(/[^A-Za-z0-9_]/g, '_');
    return /^[A-Za-z_]/.test(safe) ? safe : `Material_${safe}`;
  };
  const lines = [`// Preset values for ${material}`, `material ${identifier(material)}Preset {`];
  for (const key of keys) {
    const value = values[key];
    let type = 'string', expression = JSON.stringify(value);
    if (typeof value === 'number') { type = 'float'; expression = String(value); }
    else if (typeof value === 'boolean') { type = 'bool'; expression = String(value); }
    else if (typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)) {
      type = 'color';
      const rgb = [1, 3, 5].map(i => (parseInt(value.slice(i, i + 2), 16) / 255).toFixed(4).replace(/0+$/, '').replace(/\.$/, '.0'));
      expression = `rgb(${rgb.join(', ')})`;
    }
    lines.push(`    param ${identifier(key)} : ${type} = ${expression}`);
  }
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

function goLiteral(value) {
  if (value === null) return 'nil';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[]any{${value.map(goLiteral).join(', ')}}`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value).sort().map(key => `${JSON.stringify(key)}: ${goLiteral(value[key])}`);
    return `map[string]any{${entries.join(', ')}}`;
  }
  return 'nil';
}

export type PresetValue = string | number | boolean | null | readonly PresetValue[] | {readonly [key: string]: PresetValue};

export interface StudioLookPresetDefinition {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly background: string;
  readonly values: Readonly<Record<string, PresetValue>>;
}

export const LOOK_PRESETS = [
  {id:'studio', name:'Studio', label:'Studio', description:'Balanced soft-box key, fill and rim lighting.', background:'#151922', values:{exposure:1, environmentIntensity:.42, ambientIntensity:.35, keyLightIntensity:1.2, fillLightIntensity:.62, rimLightIntensity:.38, backgroundColor:'#151922'}},
  {id:'showroom', name:'Showroom', label:'Showroom', description:'Bright, even reflections with a clean neutral backdrop.', background:'#CDD4DE', values:{exposure:1.08, environmentIntensity:.82, ambientIntensity:.58, keyLightIntensity:1.4, fillLightIntensity:.86, rimLightIntensity:.9, backgroundColor:'#CDD4DE'}},
  {id:'flagship-showroom', name:'Flagship Showroom', label:'Flagship Showroom', description:'Wave 44 product stage with mirror floor, calibrated AgX, and softbox reflections.', background:'#E6E4DF', values:{exposure:1.02, environmentIntensity:.9, ambientIntensity:.14, keyLightIntensity:3, fillLightIntensity:16, rimLightIntensity:1.15, backgroundColor:'#E6E4DF', agxLook:'default', edrHeadroom:1.5, glareStrength:.16}},
  {id:'sunset', name:'Sunset', label:'Sunset', description:'Warm low-angle key light and a soft rose fill.', background:'#3A2332', values:{exposure:1.04, environmentIntensity:.48, ambientIntensity:.24, keyLightIntensity:1.1, fillLightIntensity:.34, rimLightIntensity:.92, lightColor:'#FF9A67', backgroundColor:'#3A2332'}},
  {id:'dramatic-rim', name:'Dramatic Rim', label:'Dramatic Rim', description:'Low-key contrast with a bright sculpting edge light.', background:'#080B12', values:{exposure:1.12, environmentIntensity:.24, ambientIntensity:.14, keyLightIntensity:.52, fillLightIntensity:.12, rimLightIntensity:1.85, backgroundColor:'#080B12'}},
  {id:'golden-hour', name:'Golden Hour', label:'Golden Hour', description:'Warm golden key light with gentle shadow detail.', background:'#59452F', values:{exposure:1.06, environmentIntensity:.58, ambientIntensity:.3, keyLightIntensity:1.28, fillLightIntensity:.38, rimLightIntensity:.7, lightColor:'#FFC66D', backgroundColor:'#59452F'}},
  {id:'cyber-neon', name:'Cyber Neon', label:'Cyber Neon', description:'Cool cyan and magenta edge lights against a deep blue stage.', background:'#080B20', values:{exposure:1.18, environmentIntensity:.34, ambientIntensity:.2, keyLightIntensity:.64, fillLightIntensity:.5, rimLightIntensity:1.55, lightColor:'#65E9FF', rimLightColor:'#FF4CF0', backgroundColor:'#080B20'}},
] as const satisfies readonly StudioLookPresetDefinition[];

export type StudioLookPreset = typeof LOOK_PRESETS[number];
export type StudioLookPresetId = StudioLookPreset['id'];
export type LookPreset = StudioLookPreset;
export const STUDIO_LOOK_PRESETS = LOOK_PRESETS;

export const AGX_LOOK_OPTIONS = ['default', 'punchy', 'golden', 'noir'] as const;
export const AGX_LOOKS = AGX_LOOK_OPTIONS;
export type AgXLook = typeof AGX_LOOK_OPTIONS[number];

export interface MaterialFinishPresetDefinition {
  readonly id: string;
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly values: Readonly<Record<string, PresetValue>>;
}

export const MATERIAL_FINISH_PRESETS = [
  {id:'chrome', name:'Chrome', label:'Chrome', description:'Polished, highly reflective metal.', values:{metalness:1, roughness:.08, clearcoat:.45, baseColor:'#C5CDD8', color:'#C5CDD8', tint:'#C5CDD8'}},
  {id:'car-paint', name:'Car Paint', label:'Car Paint', description:'Saturated metallic paint beneath a glossy clear coat.', values:{metalness:.82, roughness:.2, clearcoat:.92, clearcoatRoughness:.12, baseColor:'#C43C46', color:'#C43C46', tint:'#C43C46'}},
  {id:'crystal', name:'Crystal', label:'Crystal', description:'Clear, cool glass with strong transmission.', values:{metalness:0, roughness:.045, opacity:.48, diffuseTransmission:.92, transmission:.92, ior:1.46, baseColor:'#DDF7FF', color:'#DDF7FF', tint:'#DDF7FF'}},
  {id:'brushed-metal', name:'Brushed Metal', label:'Brushed Metal', description:'Anisotropic metal with a softly broken highlight.', values:{metalness:.96, roughness:.38, anisotropy:.72, baseColor:'#8D9AA8', color:'#8D9AA8', tint:'#8D9AA8'}},
  {id:'jade', name:'Jade', label:'Jade', description:'Translucent green stone with a soft satin surface.', values:{metalness:.08, roughness:.24, diffuseTransmission:.38, transmission:.22, baseColor:'#48A777', color:'#48A777', tint:'#48A777'}},
  {id:'velvet', name:'Velvet', label:'Velvet', description:'Deep, soft cloth with a broad sheen.', values:{metalness:.02, roughness:.78, sheen:.86, baseColor:'#60354F', color:'#60354F', tint:'#60354F'}},
  {id:'obsidian', name:'Obsidian', label:'Obsidian', description:'Dark volcanic glass with a tight polished reflection.', values:{metalness:.72, roughness:.14, clearcoat:.58, baseColor:'#111722', color:'#111722', tint:'#111722'}},
  {id:'matte-clay', name:'Matte Clay', label:'Matte Clay', description:'Neutral, non-metallic clay for reading form and silhouette.', values:{metalness:0, roughness:.82, clearcoat:0, baseColor:'#B98268', color:'#B98268', tint:'#B98268'}},
] as const satisfies readonly MaterialFinishPresetDefinition[];

export type MaterialFinishPreset = typeof MATERIAL_FINISH_PRESETS[number];
export type MaterialFinishPresetId = MaterialFinishPreset['id'];
export type FinishPreset = MaterialFinishPreset;
export const FINISH_PRESETS = MATERIAL_FINISH_PRESETS;

export interface ModifiedParamSummary {
  readonly count: number;
  readonly changedCount: number;
  readonly groups: readonly string[];
  readonly changedGroups: readonly string[];
  readonly names: readonly string[];
}

export interface SelenaParamPresetModel {readonly id?: string; readonly name?: string; readonly values?: Readonly<Record<string, unknown>>}
export interface SelenaParamControlModel {readonly name: string; readonly value?: unknown; readonly default?: unknown; readonly group?: string; readonly category?: string; readonly type?: string; readonly color?: boolean}
export interface SelenaParamPanelModel {readonly material?: string; readonly controls?: readonly SelenaParamControlModel[]; readonly values?: Readonly<Record<string, unknown>>; readonly presets?: readonly SelenaParamPresetModel[]}
type SummaryPreset = SelenaParamPresetModel;
type SummaryControl = SelenaParamControlModel;
type SummaryModel = SelenaParamPanelModel;
type SummaryPresetInput = SummaryPreset | string | readonly SummaryPresetInput[] | null | undefined;

function equalParamValue(a: unknown, b: unknown, color: boolean): boolean {
  if (color && typeof a === 'string' && typeof b === 'string') return normalizeHex(a) === normalizeHex(b);
  if (Object.is(a, b)) return true;
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
  }
  return false;
}

function resolveSummaryPresets(input: SummaryPresetInput, model: SummaryModel): SummaryPreset[] {
  if (!input) return [];
  if (Array.isArray(input)) return input.flatMap(item => resolveSummaryPresets(item, model));
  if (typeof input === 'string') {
    const all = [...LOOK_PRESETS, ...MATERIAL_FINISH_PRESETS, ...(model.presets || [])];
    const found = all.find(preset => preset.id === input || preset.name === input);
    return found ? [found] : [];
  }
  return [input as SummaryPreset];
}

/** Summarize controls that differ from their defaults or the selected preset values. */
export function summarizeModifiedParams(model: SummaryModel | null | undefined, activePresets: SummaryPresetInput = []): ModifiedParamSummary {
  const source = model || {};
  const presetValues: Record<string, unknown> = {};
  for (const preset of resolveSummaryPresets(activePresets, source)) Object.assign(presetValues, preset.values || {});
  const changed: SummaryControl[] = [];
  for (const control of source.controls || []) {
    const current = source.values && Object.prototype.hasOwnProperty.call(source.values, control.name)
      ? source.values[control.name]
      : control.value;
    const reference = Object.prototype.hasOwnProperty.call(presetValues, control.name)
      ? normalizedValue(control, presetValues[control.name])
      : control.default;
    if (!equalParamValue(current, reference, Boolean(control.color || control.type?.toLowerCase() === 'color'))) changed.push(control);
  }
  const groups = [...new Set(changed.map(control => control.group || control.category || 'Other'))].sort((a, b) => a.localeCompare(b));
  const names = changed.map(control => control.name);
  return {count:changed.length, changedCount:changed.length, groups, changedGroups:groups, names};
}
export const buildModifiedParamSummary = summarizeModifiedParams;

export function formatGoSceneSnippet(
  model: SummaryModel | null | undefined,
  lookPreset: StudioLookPreset | StudioLookPresetId | string | null = 'studio',
  finishPreset: MaterialFinishPreset | MaterialFinishPresetId | string | null = 'matte-clay',
): string {
  const look = typeof lookPreset === 'string'
    ? LOOK_PRESETS.find(preset => preset.id === lookPreset) || LOOK_PRESETS[0]
    : lookPreset || LOOK_PRESETS[0];
  const finish = typeof finishPreset === 'string'
    ? MATERIAL_FINISH_PRESETS.find(preset => preset.id === finishPreset) || MATERIAL_FINISH_PRESETS[7]
    : finishPreset || MATERIAL_FINISH_PRESETS[7];
  const values: Record<string, unknown> = {...look.values, ...finish.values};
  const controls = new Map((model?.controls || []).map(control => [control.name, control]));
  for (const [name, value] of Object.entries(model?.values || {})) {
    const control = controls.get(name);
    const presetValueExists = Object.prototype.hasOwnProperty.call(values, name);
    const unchanged = control
      ? equalParamValue(value, control.default, Boolean(control.color || control.type?.toLowerCase() === 'color'))
      : false;
    if (!presetValueExists || !unchanged) values[name] = value;
  }
  const lines = [
    '// Scene presentation settings from Studio. Add the scene package import in your Go file.',
    'builder := scene.NewBuilder()',
    '_ = builder // Add scene objects to this builder.',
    'presentation := map[string]any{',
    `\t"material": ${goLiteral(model?.material || '')},`,
    `\t"lookPreset": ${goLiteral(look.id)},`,
    `\t"materialFinish": ${goLiteral(finish.id)},`,
    `\t"background": ${goLiteral(look.background)},`,
    '\t"uniforms": map[string]any{',
  ];
  for (const key of Object.keys(values).sort()) lines.push(`\t\t${JSON.stringify(key)}: ${goLiteral(values[key])},`);
  lines.push('\t},', '}', '_ = presentation');
  return `${lines.join('\n')}\n`;
}
