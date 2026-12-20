import { arity, defaultGraph, connect } from './shader.mts';

const ops = Object.keys(arity);
const clone = (graph) => ({ nodes: graph.nodes.map((n) => ({ id: n.id, op: n.op, inputs: [...n.inputs], value: [...n.value] })), output: graph.output });
function validate(graph) {
  if (!graph || !Array.isArray(graph.nodes) || typeof graph.output !== 'string') throw new TypeError('invalid graph');
  const ids = new Set();
  for (const n of graph.nodes) {
    if (!n || typeof n.id !== 'string' || !n.id || ids.has(n.id) || !(n.op in arity) || !Array.isArray(n.inputs) || n.inputs.length !== arity[n.op] || !Array.isArray(n.value) || n.value.length !== 3 || n.value.some((x) => !Number.isFinite(x))) throw new TypeError('invalid node');
    ids.add(n.id);
  }
  if (!ids.has(graph.output)) throw new TypeError('invalid output');
  for (const n of graph.nodes) for (const id of n.inputs) if (!ids.has(id)) throw new TypeError('missing dependency');
}
function uniqueId(graph, op) { const used = new Set(graph.nodes.map((n) => n.id)); let i = 1, id; do id = `${op}${i++}`; while (used.has(id)); return id; }
export function addGraphNode(graph, op) {
  validate(graph); if (!ops.includes(op)) throw new RangeError('unknown operation');
  const next = clone(graph), id = uniqueId(next, op);
  next.nodes.push({ id, op, inputs: Array(arity[op]).fill(next.output), value: [0, 0, 0] });
  return next;
}
export function removeGraphNode(graph, id) {
  validate(graph); if (!graph.nodes.some((n) => n.id === id)) throw new RangeError('missing node');
  const nodes = graph.nodes.filter((n) => n.id !== id);
  if (nodes.some((n) => n.inputs.includes(id)) || graph.output === id) throw new RangeError('node is still connected');
  return { nodes: nodes.map((n) => ({ ...n, inputs: [...n.inputs], value: [...n.value] })), output: graph.output };
}
export function wireGraphNode(graph, to, index, from) { validate(graph); return connect(graph, to, index, from); }

function typedGraph(graph) {
  validate(graph);
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const types = new Map(), visiting = new Set();
  function infer(id) {
    if (types.has(id)) return types.get(id);
    if (visiting.has(id)) throw new RangeError('material graph contains a cycle');
    const node = byId.get(id);
    if (!node) throw new RangeError(`missing dependency: ${id}`);
    visiting.add(id);
    const inputs = node.inputs.map(infer);
    const sameOrScalar = (a, b) => a === b || a === 'scalar' || b === 'scalar';
    let type;
    if (node.op === 'constant' || node.op === 'uv') type = 'vec3';
    else if (node.op === 'time') type = 'scalar';
    else if (['add', 'sub', 'mul', 'min', 'max'].includes(node.op)) {
      if (!sameOrScalar(inputs[0], inputs[1])) throw new TypeError(`incompatible input types for ${node.op}`);
      type = inputs[0] === 'scalar' ? inputs[1] : inputs[0];
    } else if (['sin', 'abs', 'normalize', 'clamp01'].includes(node.op)) {
      if (node.op === 'normalize' && inputs[0] === 'scalar') throw new TypeError('normalize requires a vector input');
      type = inputs[0];
    } else if (node.op === 'dot') {
      if (inputs[0] === 'scalar' || inputs[0] !== inputs[1]) throw new TypeError('dot requires matching vector inputs');
      type = 'scalar';
    } else if (node.op === 'mix') {
      if (!sameOrScalar(inputs[0], inputs[1]) || (inputs[2] !== 'scalar' && inputs[2] !== inputs[0] && inputs[2] !== inputs[1])) throw new TypeError('incompatible input types for mix');
      type = inputs[0] === 'scalar' ? inputs[1] : inputs[0];
    } else throw new TypeError(`unknown material operation: ${node.op}`);
    visiting.delete(id);
    types.set(id, type);
    return type;
  }
  for (const node of graph.nodes) infer(node.id);
  return types;
}

export function serializeMaterialGraph(graph) {
  const types = typedGraph(graph);
  return {
    format: 'selena-material', version: 1, output: graph.output,
    nodes: graph.nodes.map(node => ({
      id: node.id, op: node.op, inputs: [...node.inputs], value: [...node.value], type: types.get(node.id),
    })),
  };
}

export function deserializeMaterialGraph(serialized) {
  if (!serialized || serialized.format !== 'selena-material' || serialized.version !== 1 || !Array.isArray(serialized.nodes)) throw new TypeError('invalid Selena material graph');
  const graph = {
    output: serialized.output,
    nodes: serialized.nodes.map(node => ({ id: node?.id, op: node?.op, inputs: Array.isArray(node?.inputs) ? [...node.inputs] : node?.inputs, value: Array.isArray(node?.value) ? [...node.value] : node?.value })),
  };
  const inferred = typedGraph(graph);
  for (const node of serialized.nodes) if (node.type !== inferred.get(node.id)) throw new TypeError(`material node type mismatch: ${node.id}`);
  return graph;
}

export function layoutGraph(graph, width = 930, height = 510, sizes = {}) {
  const byId = new Map(graph.nodes.map(n => [n.id, n])), depth = new Map();
  function layer(id, visiting = new Set()) {
    if (depth.has(id)) return depth.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const n = byId.get(id), value = n?.inputs.length ? Math.max(...n.inputs.map(dep => layer(dep, visiting) + 1)) : 0;
    visiting.delete(id); depth.set(id, value); return value;
  }
  graph.nodes.forEach(n => layer(n.id));
  // Place short branches near their first consumer. Long wires would cross
  // intervening nodes if every constant occupied the first column.
  for (const n of graph.nodes) if (!n.inputs.length) {
    const users = graph.nodes.filter(other => other.inputs.includes(n.id));
    if (users.length) depth.set(n.id, Math.max(0, Math.min(...users.map(user => depth.get(user.id))) - 1));
  }
  const groups = new Map();
  const order = new Map(graph.nodes.find(n => n.id === graph.output)?.inputs.map((id, i) => [id, i]) || []);
  for (const node of graph.nodes) {
    const i = depth.get(node.id);
    if (!groups.has(i)) groups.set(i, []);
    groups.get(i).push(node);
  }
  const maxLayer = Math.max(0, ...groups.keys()), margin = 18, gap = 18;
  const result = Object.create(null);
  const step = maxLayer ? Math.max(225, (width - 2 * margin - 190) / maxLayer) : 0;
  for (const [column, nodes] of groups) {
    nodes.sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
    const heights = nodes.map(n => sizes[n.id]?.height ?? (n.op === 'constant' ? 110 : 44 + 36 * Math.max(n.inputs.length, 1)));
    let y = Math.max(margin, (height - heights.reduce((sum, v) => sum + v, 0) - gap * (nodes.length - 1)) / 2);
    nodes.forEach((n, row) => {
      result[n.id] = { x: Math.round(margin + column * step), y: Math.round(y) };
      y += heights[row] + gap;
    });
  }
  return result;
  return result;
}

export function mountGraph(root, initialGraph, onChange = () => {}) {
  let graph = clone(initialGraph || defaultGraph()), disposed = false, frame = 0, observer;
  validate(graph);
  let positions = layoutGraph(graph);
  root.classList.add('sg-root'); root.replaceChildren();
  const toolbar = document.createElement('div'); toolbar.className = 'sg-toolbar';
  const title = document.createElement('strong'); title.className = 'sg-title'; title.textContent = 'Material graph';
  const picker = document.createElement('select'); picker.className = 'sg-select'; picker.setAttribute('aria-label', 'Add node type');
  for (const op of ops) { const o = document.createElement('option'); o.value = op; o.textContent = op; picker.append(o); }
  const add = document.createElement('button'); add.textContent = 'Add node'; add.type = 'button';
  const output = document.createElement('select'); output.className = 'sg-select'; output.setAttribute('aria-label', 'Graph output');
  const status = document.createElement('span'); status.className = 'sg-status';
  toolbar.append(title, picker, add, document.createTextNode('Output '), output, status);
  const canvas = document.createElement('div'); canvas.className = 'sg-canvas'; canvas.tabIndex = 0;
  const wires = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); wires.classList.add('sg-wires'); wires.setAttribute('aria-hidden', 'true'); canvas.append(wires);
  root.append(toolbar, canvas);
  function redrawWires() {
    frame = 0; if (disposed || document.hidden || !canvas.isConnected) return;
    wires.replaceChildren();
    wires.setAttribute('width', String(Math.max(canvas.clientWidth, canvas.scrollWidth)));
    wires.setAttribute('height', String(Math.max(canvas.clientHeight, canvas.scrollHeight)));
    for (const n of graph.nodes) n.inputs.forEach((id, i) => {
      const target = canvas.querySelector(`[data-node="${CSS.escape(n.id)}"]`), source = canvas.querySelector(`[data-node="${CSS.escape(id)}"]`);
      const input = target?.querySelector(`[data-socket="${i}"]`), out = source?.querySelector('.sg-out');
      if (!input || !out) return;
      const bounds = canvas.getBoundingClientRect();
      const start = out.getBoundingClientRect(), end = input.getBoundingClientRect();
      const x1 = start.left + start.width / 2 - bounds.left + canvas.scrollLeft;
      const y1 = start.top + start.height / 2 - bounds.top + canvas.scrollTop;
      const x2 = end.left + end.width / 2 - bounds.left + canvas.scrollLeft;
      const y2 = end.top + end.height / 2 - bounds.top + canvas.scrollTop;
      const path = document.createElementNS(wires.namespaceURI, 'path'), bend = Math.max(36, (x2 - x1) * .45);
      path.setAttribute('d', `M${x1},${y1} C${x1 + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}`); path.setAttribute('class', 'sg-wire'); wires.append(path);
    });
  }
  function schedule() { if (!frame && !disposed) frame = requestAnimationFrame(redrawWires); }
  function change(next) { validate(next); graph = clone(next); status.textContent = ''; positions = Object.assign(layoutGraph(graph), positions); draw(); onChange(clone(graph)); }
  function draw() {
    canvas.querySelectorAll('.sg-node').forEach(e => e.remove()); wires.replaceChildren();
    output.replaceChildren();
    for (const n of graph.nodes) { const o = document.createElement('option'); o.value = n.id; o.textContent = n.id; output.append(o); }
    output.value = graph.output;
    for (const n of graph.nodes) {
      const p = positions[n.id] || { x: 24, y: 24 };
      const el = document.createElement('section'); el.className = `sg-node${n.id === graph.output ? ' sg-active' : ''}`; el.dataset.node = n.id; el.style.left = `${p.x}px`; el.style.top = `${p.y}px`;
      const head = document.createElement('header'); head.className = 'sg-head';
      const name = document.createElement('span'); name.textContent = `${n.id} · ${n.op}`;
      const del = document.createElement('button'); del.type = 'button'; del.className = 'sg-remove'; del.textContent = '×'; del.setAttribute('aria-label', `Remove ${n.id}`); del.disabled = graph.output === n.id || graph.nodes.some(x => x.inputs.includes(n.id));
      del.addEventListener('click', () => { try { change(removeGraphNode(graph, n.id)); delete positions[n.id]; } catch (e) { status.textContent = e.message; } }); head.append(name, del); el.append(head);
      const dot = document.createElement('i');
      dot.className = 'sg-socket sg-out';
      el.append(dot);
      if (!arity[n.op] && n.op !== 'constant') {
        const row = document.createElement('div');
        row.className = 'sg-input sg-source';
        row.textContent = n.op === 'uv' ? 'Texture coordinates' : 'Elapsed seconds';
        el.append(row);
      }
      n.inputs.forEach((dep, i) => { const row = document.createElement('label'); row.className = 'sg-input'; const dot = document.createElement('i'); dot.className = 'sg-socket'; dot.dataset.socket = String(i); const text = document.createElement('span'); text.textContent = `in ${i + 1}`; const sel = document.createElement('select'); sel.className = 'sg-select'; sel.setAttribute('aria-label', `${n.id} input ${i + 1} source`); sel.dataset.input = String(i); for (const candidate of graph.nodes) { const o = document.createElement('option'); o.value = candidate.id; o.textContent = candidate.id; sel.append(o); } sel.value = dep; sel.addEventListener('change', () => { try { change(wireGraphNode(graph, n.id, i, sel.value)); } catch (e) { status.textContent = e.message; sel.value = dep; } }); row.append(dot, text, sel); el.append(row); });
      if (n.op === 'constant') { const row = document.createElement('div'); row.className = 'sg-input'; n.value.forEach((v, i) => { const input = document.createElement('input'); input.type = 'number'; input.step = '0.01'; input.value = String(v); input.setAttribute('aria-label', `${n.id} RGB ${'RGB'[i]}`); input.addEventListener('change', () => { const next = clone(graph); next.nodes.find(x => x.id === n.id).value[i] = Number(input.value); try { change(next); } catch (e) { status.textContent = e.message; } }); row.append(input); }); el.append(row); }
      head.addEventListener('pointerdown', event => { if (event.button !== 0 || event.target.closest('button')) return; const sx = event.clientX, sy = event.clientY, ox = p.x, oy = p.y; head.setPointerCapture(event.pointerId); const move = e => { p.x = Math.max(0, ox + e.clientX - sx); p.y = Math.max(0, oy + e.clientY - sy); positions[n.id] = p; el.style.left = `${p.x}px`; el.style.top = `${p.y}px`; schedule(); }; const end = () => { head.removeEventListener('pointermove', move); head.removeEventListener('pointerup', end); head.removeEventListener('pointercancel', end); }; head.addEventListener('pointermove', move); head.addEventListener('pointerup', end); head.addEventListener('pointercancel', end); });
      canvas.append(el);
    }
    schedule();
  }
  add.addEventListener('click', () => {
    try {
      const next = addGraphNode(graph, picker.value), id = next.nodes.at(-1).id;
      change(next);
      canvas.querySelector(`[data-node="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } catch (e) { status.textContent = e.message; }
  });
  output.addEventListener('change', () => change({ ...graph, output: output.value }));
  canvas.addEventListener('scroll', schedule); window.addEventListener('resize', schedule); document.addEventListener('visibilitychange', schedule);
  observer = new ResizeObserver(schedule); observer.observe(canvas);
  draw();
  return { getGraph: () => clone(graph), replace(next) { validate(next); graph = clone(next); positions = layoutGraph(graph); draw(); }, dispose() { if (disposed) return; disposed = true; if (frame) cancelAnimationFrame(frame); observer.disconnect(); window.removeEventListener('resize', schedule); document.removeEventListener('visibilitychange', schedule); canvas.removeEventListener('scroll', schedule); root.replaceChildren(); root.classList.remove('sg-root'); } };
}
