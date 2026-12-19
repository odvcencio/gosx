#!/usr/bin/env node
// CPU-only microbenchmark of the public splat streaming API; not a renderer benchmark.
import { performance } from 'node:perf_hooks';
import { validateSplatManifest, selectSplatPages, decodeSplatPage, STREAM_SPLAT_BYTES } from '../../../client/runtime/scene3d/splat-stream.ts';

const PAGE_RECORDS = 8192;
const BUDGET = 128 * 1024 * 1024;
const RUNS = 1500;
const DECODE_RUNS = 90;

function makeManifest(count) {
  const pageCount = Math.ceil(count / PAGE_RECORDS);
  const pages = Array.from({ length: pageCount }, (_, id) => {
    const depth = Math.floor(Math.log2(id + 1));
    const slot = id - (2 ** depth - 1);
    const divisions = 2 ** depth;
    const lo = slot / divisions, hi = (slot + 1) / divisions;
    const extent = 100 / divisions;
    const min = [-50 + 100 * lo, -50, -50];
    const max = [-50 + 100 * hi, 50, 50];
    const children = [2 * id + 1, 2 * id + 2].filter(child => child < pageCount);
    return { id, offset: id * PAGE_RECORDS * 48, count: Math.min(PAGE_RECORDS, count - id * PAGE_RECORDS), min, max, shScale: 1 / 127, children };
  });
  // Give descendants spatially nested boxes recursively; each split is on x.
  for (let id = 0; id < pageCount; id++) {
    const p = pages[id];
    for (let j = 0; j < p.children.length; j++) {
      const c = pages[p.children[j]], mid = (p.min[0] + p.max[0]) / 2;
      c.min = [j === 0 ? p.min[0] : mid, p.min[1], p.min[2]];
      c.max = [j === 0 ? mid : p.max[0], p.max[1], p.max[2]];
    }
  }
  return validateSplatManifest({ version: 1, count, pages });
}

function makePageBuffer() {
  const buffer = new ArrayBuffer(PAGE_RECORDS * 48), view = new DataView(buffer);
  for (let i = 0; i < PAGE_RECORDS; i++) {
    const o = i * 48;
    view.setFloat32(o, (i % 97) / 97, true); view.setFloat32(o + 4, (i % 53) / 53, true); view.setFloat32(o + 8, (i % 31) / 31, true);
    view.setFloat32(o + 12, 0.01, true); view.setFloat32(o + 16, 0.02, true); view.setFloat32(o + 20, 0.03, true);
    view.setInt8(o + 27, 127); view.setUint8(o + 28, i & 255); view.setUint8(o + 29, (i * 3) & 255); view.setUint8(o + 30, (i * 7) & 255); view.setUint8(o + 31, 200);
    view.setUint32(o + 32, i % 64, true);
    for (let k = 0; k < 9; k++) view.setInt8(o + 36 + k, (i + k) % 31 - 15);
  }
  return buffer;
}
function percentile(sorted, p) { return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]; }
function checksum(ids) { let h = 2166136261; for (const id of ids) h = Math.imul(h ^ id, 16777619) >>> 0; return h.toString(16).padStart(8, '0'); }
function run(count) {
  const manifest = makeManifest(count), durations = [], selected = new Set();
  let totalSelected = 0, peakResident = 0, digest = 2166136261;
  for (let i = 0; i < RUNS; i++) {
    const camera = [Math.sin(i * 0.013) * 20, Math.cos(i * 0.017) * 7, 120 + Math.sin(i * 0.009) * 10];
    const start = performance.now();
    const ids = selectSplatPages(manifest, camera, BUDGET, 900, 0.01, p => p.max[0] >= -49 && p.min[0] <= 49);
    durations.push(performance.now() - start);
    if (ids[0] !== 0 || new Set(ids).size !== ids.length) throw new Error('root or duplicate-selection invariant failed');
    const set = new Set(ids), positions = new Map(ids.map((id, index) => [id, index]));
    for (const id of ids) for (const child of manifest.pages[id].children) {
      if (set.has(child) && (child <= id || positions.get(id) >= positions.get(child))) throw new Error('parent-before-child invariant failed');
    }
    const bytes = ids.reduce((n, id) => n + manifest.pages[id].count * STREAM_SPLAT_BYTES, 0);
    if (bytes > BUDGET) throw new Error('selection exceeds 128 MiB');
    peakResident = Math.max(peakResident, bytes); totalSelected += ids.length;
    for (const id of ids) { digest = Math.imul(digest ^ id, 16777619) >>> 0; selected.add(id); }
  }
  const decodePage = makePageBuffer(); let decodedChecksum = 0;
  const decodeStart = performance.now();
  for (let i = 0; i < DECODE_RUNS; i++) {
    const decoded = decodeSplatPage({ ...manifest.pages[0], count: PAGE_RECORDS }, decodePage);
    decodedChecksum = (decodedChecksum + decoded.segments[i] + Math.round(decoded.positions[i * 3] * 1e6)) >>> 0;
  }
  const decodeMs = performance.now() - decodeStart;
  durations.sort((a, b) => a - b);
  const manifestBytes = Buffer.byteLength(JSON.stringify(manifest));
  console.log(JSON.stringify({ workload: `${count / 1e6}M`, records: count, pages: manifest.pages.length, selectionRuns: RUNS,
    selectionMedianMs: percentile(durations, .5), selectionP95Ms: percentile(durations, .95), selectionTotalMs: durations.reduce((a, b) => a + b, 0),
    decodeRuns: DECODE_RUNS, decodeTotalMs: decodeMs, peakResidentBytes: peakResident, budgetBytes: BUDGET,
    totalManifestBytes: manifestBytes, loaderStats: { pagesInManifest: manifest.pages.length, uniqueSelectedPages: selected.size, selectedPageTotal: totalSelected },
    stableChecksum: digest.toString(16).padStart(8, '0'), decodedChecksum, exampleSelectionChecksum: checksum(selectSplatPages(manifest, [0, 0, 120], BUDGET, 900, .01)) }));
}
run(1_000_000);
run(10_000_000);
