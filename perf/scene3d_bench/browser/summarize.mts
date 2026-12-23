#!/usr/bin/env node
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const engines = new Set(['gosx', 'three', 'babylon', 'playcanvas', 'bevy']);
const metrics = [
  ['cpu.p50', t => t.cpu?.p50, () => true], ['cpu.p95', t => t.cpu?.p95, () => true], ['cpu.p99', t => t.cpu?.p99, () => true],
  ['gpu.p50', t => t.gpu?.p50, () => true], ['gpu.p95', t => t.gpu?.p95, () => true], ['gpu.p99', t => t.gpu?.p99, () => true],
  ['frame.p50', t => t.frame?.p50, t => t.mode === 'presented'],
  ['frame.p95', t => t.frame?.p95, t => t.mode === 'presented'],
  ['frame.p99', t => t.frame?.p99, t => t.mode === 'presented'],
];
const median = xs => { const s = [...xs].sort((a,b) => a-b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m-1]+s[m])/2; };
const key = value => JSON.stringify(value);

export function summarize(report) {
  if (!report || !Array.isArray(report.trials)) throw new TypeError('report.trials must be an array');
  const cases = [], excluded = [];
  const buckets = new Map();
  const reject = (trial, reason, extra = {}) => excluded.push({engine:trial?.engine ?? null, backend:trial?.backend ?? null,
    workload:trial?.workload ?? null, mode:trial?.mode ?? null, round:trial?.round ?? null, ...extra, reason});
  const audited = new Set(['cold-start-first-frame','1k-unique-meshes','10k-unique-meshes',
    '100k-instances','1m-instances','10k-animated-objects','10k-animated-agents','fast-camera',
    '500-skinned-rigs','post-bloom-aces','post-ssao-bloom-aces','100k-splats','1m-splats','streamed-world']);
  const nonempty = x => typeof x === 'string' && x.trim() && x !== 'unknown';
  const positive = x => Number.isSafeInteger(x) && x > 0;
  for (const t of report.trials) {
    if (!engines.has(t?.engine)) { reject(t, 'unknown engine'); continue; }
    if (t.status !== 'ok') { reject(t, t.status || 'incomplete trial'); continue; }
    if (t.software || t.deviceInfo?.fallback === true || report.softwareRequested) { reject(t, 'software rendering'); continue; }
    if (!audited.has(t.workload)) { reject(t, 'unverified feature equivalence'); continue; }
    if (!['webgpu','webgl2'].includes(t.backend) || t.backend !== t.selectedBackend) {
      reject(t, 'wrong or unknown backend'); continue;
    }
    if (!t.hardware || t.software !== false || ![t.device,t.browserVersion,t.version,t.inputHash,t.fixtureHash].every(nonempty) ||
        !t.device.startsWith(t.backend + ':') || (report.versions && report.versions[t.engine] !== t.version)) {
      reject(t, 'unknown or inconsistent identity'); continue;
    }
    if (!positive(t.frames) || !positive(t.width) || !positive(t.height) || !Number.isSafeInteger(t.warmup) || t.warmup < 0 ||
        !['presented','uncapped'].includes(t.mode) || !Number.isSafeInteger(t.round) || t.round < 0 ||
        (report.frames && report.frames !== t.frames) || (report.repeats && t.round >= report.repeats)) {
      reject(t, 'incomplete trial specification'); continue;
    }
    // Every capture of these scenes must differ from the others.
    const distinct = ['10k-animated-agents','500-skinned-rigs','100k-splats','1m-splats','streamed-world'].includes(t.workload);
    const moving = distinct || ['10k-animated-objects','fast-camera'].includes(t.workload);
    if (t.quality !== 'unlit-noaa' || !nonempty(t.animationHash)) {
      reject(t, 'unverified quality or animation clock'); continue;
    }
    if (t.matched !== true || t.visualMatch !== true || !Array.isArray(t.frameHashes) ||
        t.frameHashes.length !== (moving ? 3 : 1) || !t.frameHashes.every(nonempty) ||
        (moving && new Set(t.frameHashes).size < (distinct ? 3 : 2))) {
      reject(t, 'missing or incomparable captures'); continue;
    }
    const {backend,workload,width,height,mode,frames,warmup,fixtureHash,device,browserVersion,platform,browser} = t;
    const spec = {backend,workload,width,height,mode,frames,warmup,fixtureHash,device,browserVersion,platform,browser,
      quality:t.quality, animationHash:t.animationHash,
      adapter: t.deviceInfo?.description || t.deviceInfo?.renderer || ''};
    const groupKey = key(spec);
    if (!buckets.has(groupKey)) buckets.set(groupKey, {spec, engines:new Map()});
    const byEngine = buckets.get(groupKey).engines;
    if (!byEngine.has(t.engine)) byEngine.set(t.engine, { rounds:new Map(), identities:new Set() });
    const entry = byEngine.get(t.engine);
    entry.identities.add(key([t.version,t.inputHash,t.runtimeID]));
    if (entry.rounds.has(t.round)) {
      entry.rounds.set(t.round, null);
      reject(t, 'duplicate round');
    } else entry.rounds.set(t.round, t);
  }

  for (const {spec, engines: byEngine} of buckets.values()) {
    const gosx = byEngine.get('gosx');
    if (!gosx || byEngine.size === 1) { reject(spec, 'unmatched round'); continue; }
    for (const [engine, peer] of byEngine) {
      if (engine === 'gosx') continue;
      const id = {...spec,engine};
      if (gosx.identities.size !== 1 || peer.identities.size !== 1) {
        reject(id, 'unstable engine identity'); continue;
      }
      for (const [metric,get,applies] of metrics) {
        if (!applies(spec)) continue;
        const a = [], b = [], pairedRounds = [];
        for (const [round,t] of peer.rounds) {
          const g = gosx.rounds.get(round);
          if (!t || !g) { reject(id, 'unmatched round', {metric,round}); continue; }
          const left = get(g), right = get(t);
          if (![left,right].every(x => Number.isFinite(x) && x > 0)) {
            reject(id, 'missing or zero timing', {metric,round}); continue;
          }
          a.push(left); b.push(right); pairedRounds.push(round);
        }
        if (a.length < 3) { reject(id, 'insufficient paired rounds', {metric}); continue; }
        const gosxMedian = median(a), engineMedian = median(b);
        cases.push({...id,metric,rounds:a.length,pairedRounds,gosxMedian,engineMedian,ratio:engineMedian/gosxMedian});
      }
    }
  }
  return {cases,excluded};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3) { console.error('Usage: node summarize.mts report.json'); process.exitCode = 2; }
  else { try { console.log(JSON.stringify(summarize(JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))), null, 2)); }
    catch (error) { console.error(error.message); process.exitCode = 1; } }
}
