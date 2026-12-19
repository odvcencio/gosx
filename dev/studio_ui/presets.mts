const MAX_BYTES = 1024 * 1024;
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);
const GRAPH_OPS = new Map(Object.entries({constant: 0, uv: 0, time: 0, add: 2, sub: 2, mul: 2, min: 2, max: 2, mix: 3, sin: 1, abs: 1, normalize: 1, clamp01: 1, dot: 2}));

function fail(message) { throw new TypeError(`Invalid scene patch: ${message}`); }
function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
function exactKeys(value, keys, label) {
  if (!plainObject(value)) fail(`${label} must be an object`);
  const actual = Object.keys(value);
  if (actual.length !== keys.length || actual.some((key) => !keys.includes(key))) fail(`${label} has unknown or missing keys`);
}
function safeString(value, label) {
  if (typeof value !== 'string' || !value.length || /[\u0000-\u001f\u007f]/.test(value) || FORBIDDEN.has(value)) fail(`${label} is invalid`);
  return value;
}
function scalar(value, label) {
  if (typeof value === 'string') return safeString(value, label);
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
  if (Array.isArray(value) && value.length === 3 && value.every((part) => typeof part === 'number' && Number.isFinite(part))) return value.slice();
  fail(`${label} must be a finite scalar, string, boolean, or vec3`);
}
function validate(input) {
  exactKeys(input, ['version', 'sceneId', 'edits', 'graph', 'tracks'], 'patch');
  if (input.version !== 1) fail('unsupported version');
  safeString(input.sceneId, 'sceneId');
  if (!Array.isArray(input.edits) || !Array.isArray(input.tracks)) fail('edits and tracks must be arrays');
  const seen = new Map();
  const edits = input.edits.map((edit) => {
    exactKeys(edit, ['nodeId', 'field', 'expected', 'value'], 'edit');
    const nodeId = safeString(edit.nodeId, 'nodeId');
    const field = safeString(edit.field, 'field');
    if (/^(?:https?:|file:|\/|\\)/i.test(field) || field.split(/[./\\]/).some((part) => FORBIDDEN.has(part))) fail('unsafe field');
    const expected = scalar(edit.expected, 'expected');
    const value = scalar(edit.value, 'value');
    const key = `${nodeId}\0${field}`;
    const previous = seen.get(key);
    if (previous && (JSON.stringify(previous.expected) !== JSON.stringify(expected) || JSON.stringify(previous.value) !== JSON.stringify(value))) fail('conflicting duplicate edits');
    seen.set(key, {expected, value});
    return {nodeId, field, expected, value};
  });
  const tracks = input.tracks.map((track) => {
    exactKeys(track, ['nodeId', 'field', 'mode', 'keys'], 'track');
    const nodeId = safeString(track.nodeId, 'nodeId');
    const field = safeString(track.field, 'field');
    if (/^(?:https?:|file:|\/|\\)/i.test(field) || field.split(/[./\\]/).some((part) => FORBIDDEN.has(part))) fail('unsafe field');
    if (!['step', 'linear', 'smooth'].includes(track.mode) || !Array.isArray(track.keys)) fail('invalid track mode or keys');
    let previous = -1;
    const keys = track.keys.map((key) => {
      exactKeys(key, ['time', 'value'], 'key');
      if (typeof key.time !== 'number' || !Number.isFinite(key.time) || key.time < 0 || key.time <= previous || typeof key.value !== 'number' || !Number.isFinite(key.value)) fail('invalid or unsorted key');
      previous = key.time;
      return {time: key.time, value: key.value};
    });
    return {nodeId, field, mode: track.mode, keys};
  });
  let graph = null;
  if (input.graph !== null) {
    exactKeys(input.graph, ['nodes', 'output'], 'graph');
    if (!Array.isArray(input.graph.nodes) || input.graph.nodes.length > 256) fail('invalid graph nodes');
    const ids = new Set();
    const nodes = input.graph.nodes.map((node) => {
      exactKeys(node, ['id', 'op', 'inputs', 'value'], 'graph node');
      const id = safeString(node.id, 'graph node id');
      if (ids.has(id)) fail('duplicate graph node id');
      ids.add(id);
      if (!GRAPH_OPS.has(node.op) || !Array.isArray(node.inputs) || node.inputs.length !== GRAPH_OPS.get(node.op) || !node.inputs.every((x) => typeof x === 'string')) fail('invalid graph op or arity');
      if (!Array.isArray(node.value) || node.value.length !== 3 || !node.value.every((x) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= 1e6)) fail('invalid graph value');
      return {id, op: node.op, inputs: node.inputs.slice(), value: node.value.slice()};
    });
    safeString(input.graph.output, 'graph output');
    const byId = new Map(nodes.map((node) => [node.id, node]));
    if (!byId.has(input.graph.output) || nodes.some((node) => node.inputs.some((id) => !byId.has(id)))) fail('unknown graph reference');
    const state = new Map();
    const visit = (id) => {
      if (state.get(id) === 1) fail('graph cycle');
      if (state.get(id) === 2) return;
      state.set(id, 1);
      byId.get(id).inputs.forEach(visit);
      state.set(id, 2);
    };
    nodes.forEach((node) => visit(node.id));
    graph = {nodes, output: input.graph.output};
  }
  return {version: 1, sceneId: input.sceneId, edits, graph, tracks};
}

export function serializeScenePatch({sceneId, edits, graph, tracks}) {
  const patch = validate({version: 1, sceneId, edits, graph, tracks});
  const text = JSON.stringify(patch);
  if (new TextEncoder().encode(text).length > MAX_BYTES) fail('patch exceeds 1 MiB');
  return text;
}

export function parseScenePatch(text) {
  if (typeof text !== 'string' || new TextEncoder().encode(text).length > MAX_BYTES) fail('input must be text no larger than 1 MiB');
  let parsed;
  try { parsed = JSON.parse(text); } catch { fail('malformed JSON'); }
  return validate(parsed);
}
