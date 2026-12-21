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
