import {normalizeTelemetry, FrameSeries} from './telemetry.mts';

const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const fmt = (value, digits = 2) => number(value) === null ? '—' : Number(value).toFixed(digits);
const bytes = value => number(value) === null ? '—' : `${(value / 1048576).toFixed(2)} MiB (${value.toLocaleString()} B)`;

/** Normalize bridge envelopes and direct scene telemetry without inventing measurements. */
export function normalizeFrame(raw) {
  const envelope = raw && typeof raw === 'object' ? raw : {};
  const snapshot = envelope.snapshot && typeof envelope.snapshot === 'object' ? envelope.snapshot : envelope;
  const stats = envelope.stats || {};
  const nested = snapshot.rendererStats || {};
  const source = {
    ...snapshot,
    backend: snapshot.backend || snapshot.renderer || nested.backend,
    frameTiming: snapshot.frameTiming || envelope.telemetry?.frameTiming || nested.frameTiming,
    counts: snapshot.counts || stats.counts || nested.counts,
    gpuResources: snapshot.gpuResources || stats.gpuResources || nested.gpuResources,
  };
  const normalized = normalizeTelemetry(source);
  const timing = source.frameTiming || {};
  const identity = timing.frameSeq ?? timing.timestamp ?? timing.frameTimestamp ?? snapshot.frameSeq ?? snapshot.timestamp ?? null;
  const passes = normalized.passes;
  const liveGraph = snapshot.frameGraph || snapshot.frameGraphSnapshot || envelope.frameGraph || envelope.frameGraphSnapshot || {};
  const frameGraph = liveGraph.frameGraph || liveGraph;
  const gpuSnapshot = liveGraph.gpuPassTimingSnapshot || liveGraph;
  const gpuPasses = timing.gpuPassTimings || timing.gpuPasses || timing.passTimings || snapshot.gpuPassTimings || snapshot.gpuPasses || snapshot.passTimings || gpuSnapshot.gpuPassTimings || gpuSnapshot.gpuPasses || gpuSnapshot.passTimings || gpuSnapshot.passes;
  const passTimings = Array.isArray(gpuPasses) ? gpuPasses.map((pass, index) => ({
    name: String(pass?.name ?? pass?.label ?? pass?.pass ?? `GPU pass ${index + 1}`),
    ms: finite(pass?.gpuMS ?? pass?.gpuDurationMS ?? pass?.durationMS ?? pass?.duration ?? pass?.ms),
  })) : passes;
  const graphData = frameGraph.graph || frameGraph.renderGraph || frameGraph;
  const graph = Array.isArray(snapshot.renderGraph) ? snapshot.renderGraph :
    Array.isArray(source.frameTiming?.renderGraph) ? source.frameTiming.renderGraph :
    Array.isArray(graphData) ? graphData : Array.isArray(graphData.edges) ? graphData.edges : [];
  const spans = normalizeSpans(source.frameTiming || {}, snapshot);
  return {...normalized, identity, passes: passTimings, graph, spans};
}

const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
function normalizeSpans(timing, snapshot = {}) {
  const nested = (items, lane, prefix, parentStart = 0) => Array.isArray(items) ? items.flatMap((span, index) => {
    if (!span || typeof span !== 'object') return [];
    const start = finite(span.startMS ?? span.start ?? span.offsetMS) ?? parentStart;
    const duration = finite(span.durationMS ?? span.duration ?? span[`${lane}MS`] ?? span.ms);
    if (duration === null || duration < 0) return [];
    const id = String(span.id ?? `${prefix}-${index}`);
    const children = nested(span.children, lane, id, start);
    return [{id, name: String(span.name ?? span.label ?? span.kind ?? `${lane.toUpperCase()} span`), startMS: Math.max(0, start), durationMS: duration, children}];
  }) : [];
  const gpu = timing.gpuSpans ?? snapshot.gpuSpans ?? (Array.isArray(timing.gpu) ? timing.gpu : null);
  const cpu = timing.cpuSpans ?? snapshot.cpuSpans ?? (Array.isArray(timing.cpu) ? timing.cpu : null);
  const generic = Array.isArray(timing.spans) ? timing.spans : Array.isArray(snapshot.spans) ? snapshot.spans : [];
  const spans = {gpu: nested(gpu, 'gpu', 'gpu'), cpu: nested(cpu, 'cpu', 'cpu')};
  for (const [index, span] of generic.entries()) {
    const lane = /gpu/i.test(String(span?.queue ?? span?.category ?? span?.type ?? '')) ? 'gpu' : 'cpu';
    spans[lane].push(...nested([span], lane, `span-${index}`));
  }
  return spans;
}

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = String(text);
  return node;
};

export function mountProfiler(root) {
  const panel = el('section', 'pf-dock');
  panel.setAttribute('aria-label', 'Frame profiler');
  panel.innerHTML = '';
  const heading = el('header', 'pf-head');
  heading.append(el('strong', '', 'FRAME PROFILER'), el('span', 'pf-backend', '—'));
  const content = el('div', 'pf-content');
  panel.append(heading, content);
  root.append(panel);
  let series = new FrameSeries(120), historyIdentities = [], lastIdentity = null, hasIdentity = false, disposed = false, order = false, selectedSpan = null;

  const render = frame => {
    content.replaceChildren();
    heading.querySelector('.pf-backend').textContent = frame.backend || 'Backend —';
    const history = el('section', 'pf-section');
    history.append(el('h2', '', 'Frame history'));
    const summary = series.summary();
    const stats = el('div', 'pf-quantiles');
    for (const key of ['p50', 'p95', 'p99']) stats.append(el('div', '', `${key} ${fmt(summary[key])} ms`));
    history.append(stats);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 360 92'); svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', `Frame history, p50 ${fmt(summary.p50)} ms, p95 ${fmt(summary.p95)} ms, p99 ${fmt(summary.p99)} ms`);
    svg.classList.add('pf-plot');
    const values = series.values(), max = Math.max(1, ...values);
    values.forEach((v, i) => { const p = document.createElementNS(svg.namespaceURI, 'circle'); p.setAttribute('cx', String(4 + i * 352 / Math.max(1, values.length - 1))); p.setAttribute('cy', String(86 - v / max * 78)); p.setAttribute('r', '1.7'); p.classList.add('pf-point'); svg.append(p); });
    history.append(svg);
    const trace = el('div', 'pf-trace');
    const identities = historyIdentities.slice(-3);
    if (identities.length) {
      trace.append(el('span', '', 'Frames'));
      for (const identity of identities) trace.append(el('span', '', String(identity)));
    }
    history.append(trace); content.append(history);

    const costs = el('section', 'pf-section');
    const title = el('div', 'pf-section-title'); title.append(el('h2', '', 'Pass costs'));
    const sort = el('button', 'pf-sort', order ? 'Submission order' : 'Sort by ms'); sort.type = 'button';
    sort.addEventListener('click', () => { order = !order; render(frame); }); title.append(sort); costs.append(title);
    const passes = frame.passes.map((p, i) => ({...p, index:i}));
    if (!order) passes.sort((a,b) => (b.ms ?? -Infinity) - (a.ms ?? -Infinity));
    if (!passes.length) costs.append(el('p', 'pf-missing', 'No pass timings reported'));
    for (const pass of passes) { const row = el('div', 'pf-row'); row.append(el('span', '', `${pass.index + 1}. ${pass.name}`), el('span', '', pass.ms === null ? '— ms' : `${fmt(pass.ms)} ms`)); costs.append(row); }
    content.append(costs);

    const flame = el('section', 'pf-section pf-flamegraph');
    flame.append(el('h2', '', 'GPU / CPU spans'));
    const spanEnds = [...frame.spans.gpu, ...frame.spans.cpu].map(span => span.startMS + span.durationMS);
    const spanScale = Math.max(1, frame.frameMS ?? 0, frame.gpuMS ?? 0, frame.cpuMS ?? 0, ...spanEnds);
    const drawSpans = (parent, spans, lane) => {
      for (const span of spans) {
        const line = el('div', 'pf-flame-line');
        const bar = el('button', 'pf-flame-span' + (selectedSpan === lane + ':' + span.id ? ' selected' : ''));
        bar.type = 'button';
        bar.style.left = Math.min(100, span.startMS / spanScale * 100) + '%';
        bar.style.width = Math.max(.5, Math.min(100, span.durationMS / spanScale * 100)) + '%';
        bar.textContent = `${span.name} · ${fmt(span.durationMS)} ms`;
        bar.title = `${span.name}: ${fmt(span.durationMS)} ms`;
        bar.setAttribute('aria-label', `${lane.toUpperCase()} ${span.name}, ${fmt(span.durationMS)} milliseconds`);
        bar.setAttribute('aria-pressed', String(selectedSpan === lane + ':' + span.id));
        bar.onclick = () => { selectedSpan = lane + ':' + span.id; render(frame); };
        line.append(bar); parent.append(line);
        if (span.children.length) {
          const children = el('div', 'pf-flame-children');
          drawSpans(children, span.children, lane); parent.append(children);
        }
      }
    };
    for (const lane of ['gpu', 'cpu']) {
      const section = el('div', 'pf-flame-lane');
      section.append(el('strong', 'pf-flame-label', lane.toUpperCase()));
      const track = el('div', 'pf-flame-track');
      if (!frame.spans[lane].length) section.append(el('p', 'pf-missing', `No ${lane.toUpperCase()} spans reported`));
      else drawSpans(track, frame.spans[lane], lane);
      section.append(track); flame.append(section);
    }
    content.append(flame);

    const resources = el('section','pf-section'); resources.append(el('h2','','Resources'));
    resources.append(row('Textures', bytes(frame.textureBytes)), row('Buffers', bytes(frame.bufferBytes)));
    content.append(resources);
    const counters = el('section','pf-section'); counters.append(el('h2','','Counters'));
    counters.append(row('Frame', `${fmt(frame.frameMS)} ms`), row('CPU submit', `${fmt(frame.cpuMS)} ms`), row('GPU', `${fmt(frame.gpuMS)} ms`), row('Draw calls', fmt(frame.drawCalls,0)), row('Triangles', fmt(frame.triangles,0)));
    content.append(counters);
    const graph = el('section','pf-section'); graph.append(el('h2','','Render graph'));
    if (!frame.graph.length) graph.append(el('p','pf-missing','No graph edges reported'));
    for (const edge of frame.graph) graph.append(el('div','pf-row', `${edge.from ?? edge.source ?? '—'} → ${edge.to ?? edge.target ?? '—'}`));
    content.append(graph);
  };
  function row(label, value) { const line = el('div','pf-row'); line.append(el('span','',label),el('span','',value)); return line; }
  function update(raw) {
    if (disposed) return;
    const frame = normalizeFrame(raw);
    const duplicate = frame.identity != null && hasIdentity && frame.identity === lastIdentity;
    if (!duplicate && frame.frameMS !== null) {
      series.push(frame.frameMS);
      historyIdentities.push(frame.identity == null ? 'time unavailable' : frame.identity);
      if (historyIdentities.length > 120) historyIdentities.shift();
    }
    if (frame.identity != null) { lastIdentity = frame.identity; hasIdentity = true; }
    render(frame);
  }
  function dispose() { if (disposed) return; disposed = true; panel.remove(); series = new FrameSeries(); historyIdentities = []; }
  update({});
  return {update, dispose};
}
