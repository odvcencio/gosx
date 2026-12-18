import { arity, defaultGraph, connect } from './shader.mjs';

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

export function mountGraph(root, initialGraph, onChange = () => {}) {
  let graph = clone(initialGraph || defaultGraph()), disposed = false, wiring = null;
  validate(graph);
  const positions = new Map(graph.nodes.map((n, i) => [n.id, { x: 24 + (i % 3) * 230, y: 24 + Math.floor(i / 3) * 180 }]));
  root.classList.add('sg-root'); root.replaceChildren();
  const toolbar = document.createElement('div'); toolbar.className = 'sg-toolbar';
  const picker = document.createElement('select'); picker.className = 'sg-select'; picker.setAttribute('aria-label', 'Add node');
  for (const op of ops) { const o = document.createElement('option'); o.value = op; o.textContent = op; picker.append(o); }
  const add = document.createElement('button'); add.textContent = 'Add node'; add.type = 'button';
  const output = document.createElement('select'); output.className = 'sg-select'; output.setAttribute('aria-label', 'Graph output');
  const status = document.createElement('span'); status.className = 'sg-status';
  toolbar.append(picker, add, document.createTextNode('Output '), output, status);
  const canvas = document.createElement('div'); canvas.className = 'sg-canvas'; canvas.tabIndex = 0;
  const wires = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); wires.classList.add('sg-wires'); wires.setAttribute('aria-hidden', 'true'); canvas.append(wires);
  root.append(toolbar, canvas);
  function change(next) { validate(next); graph = clone(next); status.textContent = ''; draw(); onChange(clone(graph)); }
  function draw() {
    canvas.querySelectorAll('.sg-node').forEach((e) => e.remove()); wires.replaceChildren();
    output.replaceChildren();
    for (const n of graph.nodes) { const o = document.createElement('option'); o.value = n.id; o.textContent = n.id; output.append(o); }
    output.value = graph.output;
    for (const n of graph.nodes) {
      const p = positions.get(n.id) || { x: 20, y: 20 }; positions.set(n.id, p);
      const el = document.createElement('section'); el.className = 'sg-node'; el.style.left = `${p.x}px`; el.style.top = `${p.y}px`;
      const head = document.createElement('header'); head.className = 'sg-head'; head.textContent = `${n.id} · ${n.op}`; el.append(head);
      if (!arity[n.op]) { const inp = document.createElement('div'); inp.className = 'sg-input'; inp.textContent = 'source'; el.append(inp); }
      n.inputs.forEach((dep, i) => { const row = document.createElement('label'); row.className = 'sg-input'; row.textContent = `in ${i + 1} `; const sel = document.createElement('select'); sel.className = 'sg-select'; sel.setAttribute('aria-label', `${n.id} input ${i + 1}`); sel.dataset.input = String(i); for (const candidate of graph.nodes) { const o = document.createElement('option'); o.value = candidate.id; o.textContent = candidate.id; sel.append(o); } sel.value = dep; sel.addEventListener('change', () => { try { change(wireGraphNode(graph, n.id, i, sel.value)); } catch (e) { status.textContent = e.message; sel.value = dep; } }); row.append(sel); el.append(row); });
      if (n.op === 'constant') { const row = document.createElement('div'); row.className = 'sg-input'; n.value.forEach((v, i) => { const input = document.createElement('input'); input.type = 'number'; input.step = '0.01'; input.value = String(v); input.setAttribute('aria-label', `${n.id} RGB ${'RGB'[i]}`); input.addEventListener('change', () => { const next = clone(graph); next.nodes.find((x) => x.id === n.id).value[i] = Number(input.value); try { change(next); } catch (e) { status.textContent = e.message; } }); row.append(input); }); el.append(row); }
      const del = document.createElement('button'); del.type = 'button'; del.textContent = 'Delete'; del.addEventListener('click', () => { try { change(removeGraphNode(graph, n.id)); positions.delete(n.id); } catch (e) { status.textContent = e.message; } }); el.append(del);
      head.addEventListener('pointerdown', (event) => { if (event.button !== 0) return; const sx = event.clientX, sy = event.clientY, ox = p.x, oy = p.y; head.setPointerCapture(event.pointerId); const move = (e) => { p.x = Math.max(0, ox + e.clientX - sx); p.y = Math.max(0, oy + e.clientY - sy); el.style.left = `${p.x}px`; el.style.top = `${p.y}px`; }; head.addEventListener('pointermove', move); head.addEventListener('pointerup', () => head.removeEventListener('pointermove', move), { once: true }); });
      canvas.append(el);
    }
    requestAnimationFrame(() => { wires.setAttribute('width', String(canvas.scrollWidth)); wires.setAttribute('height', String(canvas.scrollHeight)); for (const n of graph.nodes) n.inputs.forEach((id, i) => { const a = canvas.querySelector(`[aria-label="${CSS.escape(n.id)} input ${i + 1}"]`)?.closest('.sg-node'); const b = [...canvas.querySelectorAll('.sg-node')].find((x) => x.querySelector('.sg-head')?.textContent.startsWith(`${id} ·`)); if (!a || !b) return; const ar = a.getBoundingClientRect(), br = b.getBoundingClientRect(), cr = canvas.getBoundingClientRect(); const path = document.createElementNS(wires.namespaceURI, 'path'); const x1 = br.right - cr.left + canvas.scrollLeft, y1 = br.top - cr.top + 32 - canvas.scrollTop, x2 = ar.left - cr.left + canvas.scrollLeft, y2 = ar.top - cr.top + 42 + i * 27 - canvas.scrollTop; path.setAttribute('d', `M${x1},${y1} C${x1 + 70},${y1} ${x2 - 70},${y2} ${x2},${y2}`); path.setAttribute('class', 'sg-wire'); wires.append(path); }); });
  }
  add.addEventListener('click', () => { try { const next = addGraphNode(graph, picker.value); positions.set(next.nodes.at(-1).id, { x: 24 + Math.random() * 350, y: 30 + Math.random() * 220 }); change(next); } catch (e) { status.textContent = e.message; } });
  output.addEventListener('change', () => change({ ...graph, output: output.value }));
  canvas.addEventListener('keydown', (e) => { if ((e.key === 'Delete' || e.key === 'Backspace') && document.activeElement?.classList.contains('sg-node')) e.preventDefault(); });
  draw();
  return { getGraph: () => clone(graph), replace(next) { validate(next); graph = clone(next); draw(); }, dispose() { if (disposed) return; disposed = true; root.replaceChildren(); root.classList.remove('sg-root'); } };
}
