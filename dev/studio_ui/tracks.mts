export function upsertKey(keys, time, value) {
  if (!Number.isFinite(time) || time < 0 || !Number.isFinite(value)) return keys.map(({time, value}) => ({time, value}));
  const next = keys.map(({time, value}) => ({time, value}));
  const index = next.findIndex((key) => key.time >= time);
  if (index >= 0 && next[index].time === time) next[index] = {time, value};
  else if (keys.length >= 10000) return next;
  else if (index >= 0) next.splice(index, 0, {time, value});
  else next.push({time, value});
  return next;
}

export function sample(keys, time, mode = 'linear') {
  if (!keys.length || !Number.isFinite(time)) return null;
  if (time <= keys[0].time) return keys[0].value;
  const last = keys[keys.length - 1];
  if (time >= last.time) return last.value;
  let i = 0, hi = keys.length - 1;
  while (hi - i > 1) {
    const mid = (hi + i) >>> 1;
    if (keys[mid].time <= time) i = mid;
    else hi = mid;
  }
  const a = keys[i], b = keys[i + 1];
  if (mode === 'step') return a.value;
  const span = b.time - a.time;
  const t = (time - a.time) / span;
  if (mode !== 'smooth') return a.value + (b.value - a.value) * t;
  const slope = (b.value - a.value) / span;
  const tangent = (index) => {
    if (index === 0 || index === keys.length - 1) return slope;
    const left = (keys[index].value - keys[index - 1].value) / (keys[index].time - keys[index - 1].time);
    const right = (keys[index + 1].value - keys[index].value) / (keys[index + 1].time - keys[index].time);
    if (left * right <= 0) return 0;
    const h0 = keys[index].time - keys[index - 1].time;
    const h1 = keys[index + 1].time - keys[index].time;
    const w1 = 2 * h1 + h0, w2 = h1 + 2 * h0;
    return (w1 + w2) / (w1 / left + w2 / right);
  };
  let m0 = tangent(i), m1 = tangent(i + 1);
  if (slope === 0) m0 = m1 = 0;
  else {
    const alpha = m0 / slope, beta = m1 / slope;
    const magnitude = alpha * alpha + beta * beta;
    if (magnitude > 9) {
      const scale = 3 / Math.sqrt(magnitude);
      m0 = scale * alpha * slope;
      m1 = scale * beta * slope;
    }
  }
  const t2 = t * t, t3 = t2 * t;
  const result = (2*t3 - 3*t2 + 1)*a.value + (t3 - 2*t2 + t)*span*m0 + (-2*t3 + 3*t2)*b.value + (t3 - t2)*span*m1;
  return Math.max(Math.min(a.value, b.value), Math.min(Math.max(a.value, b.value), result));
}

const valid = (value) => typeof value === 'boolean' || typeof value === 'string' ||
  (typeof value === 'number' && Number.isFinite(value)) ||
  (Array.isArray(value) && value.length === 3 && value.every((part) => typeof part === 'number' && Number.isFinite(part)));
const copy = (value) => Array.isArray(value) ? value.slice() : value;
const equal = (a, b) => Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((v, i) => v === b[i]) : a === b;
const fieldKey = (nodeId, field) => `${nodeId}\u0000${field}`;

const safe = key => typeof key === 'string' && key.length > 0 && !/[\u0000-\u001f]/.test(key) &&
  !['__proto__', 'prototype', 'constructor'].includes(key);

export class StudioHistory {
  constructor(limit = 100) {
    this.limit = Math.max(0, Math.floor(Number.isFinite(limit) ? limit : 100));
    this.pending = new Map();
    this.undoStack = [];
    this.redoStack = [];
  }

  set(nodeId, field, before, value) {
    if (!safe(nodeId) || !safe(field) || !valid(before) || !valid(value)) return null;
    const prior = this.pending.get(fieldKey(nodeId, field));
    const current = prior ? prior.value : before;
    if (equal(current, value)) return null;
    const edit = { nodeId, field, expected: copy(prior ? prior.expected : before),
      before: copy(current), value: copy(value) };
    this.undoStack.push(edit);
    if (this.undoStack.length > this.limit) this.undoStack.shift();
    this.redoStack.length = 0;
    return this.apply(edit, value);
  }

  apply({nodeId, field, expected}, value) {
    const key = fieldKey(nodeId, field);
    if (equal(expected, value)) this.pending.delete(key);
    else this.pending.set(key, { nodeId, field, expected, value: copy(value) });
    return {nodeId, field, value: copy(value)};
  }

  entries() {
    return Array.from(this.pending.values(), ({nodeId, field, expected, value}) =>
      ({nodeId, field, expected: copy(expected), value: copy(value)}));
  }

  undo() {
    const edit = this.undoStack.pop();
    if (!edit) return null;
    this.redoStack.push(edit);
    return this.apply(edit, edit.before);
  }

  redo() {
    const edit = this.redoStack.pop();
    if (!edit) return null;
    this.undoStack.push(edit);
    return this.apply(edit, edit.value);
  }

  clear() {
    this.pending.clear();
    this.undoStack.length = 0;
    this.redoStack.length = 0;
  }
}
