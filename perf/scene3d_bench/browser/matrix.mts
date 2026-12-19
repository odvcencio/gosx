import fs from 'node:fs';
import { summarize } from './summarize.mts';
import { pathToFileURL } from 'node:url';

const targets = ['NVIDIA-high Windows', 'NVIDIA-mid Windows', 'AMD Windows', 'AMD Linux',
  'Intel integrated', 'Apple Silicon Chrome', 'Apple Silicon Safari', 'iPhone Safari', 'Adreno Chrome', 'Mali Chrome'];
const nonempty = x => typeof x === 'string' && x.trim() && x !== 'unknown';
const geo = values => values.length ? Math.exp(values.reduce((sum, x) => sum + Math.log(x), 0) / values.length) : null;
// Keep browser versions, physical devices and renderer backends separate.
// Never combine an incomplete set of repeats with another invocation.
const adapter = t => t.renderAdapter || t.adapter || t.device || null;
const identityFields = ['target','os','gpu','browser','driver','device'];
const key = values => JSON.stringify(values);

export function compareHardware(reports) {
  if (!Array.isArray(reports)) throw new TypeError('reports must be an array');
  const rows = new Map(), issues = [], seen = new Set();
  for (const [ri, report] of reports.entries()) {
    if (!Array.isArray(report?.trials)) {
      issues.push({ report:ri, status:'unavailable', reason:'missing trials' });
      continue;
    }
    const measurements = new Map();
    for (const [ti, t] of report.trials.entries()) {
      if (!t || typeof t !== 'object') {
        issues.push({report:ri,trial:ti,status:'unavailable',reason:'missing trial'});
        continue;
      }
      const profile = t.hardwareProfile ?? report.hardwareProfile;
      const audited = profile && targets.includes(profile.target) && identityFields.every(field => nonempty(profile[field]));
      const target = audited ? profile.target : 'unassigned';
      const group = key([target, audited && identityFields.map(field=>profile[field]),
        t.backend,t.browser,report.browserVersion,adapter(t)]);
      if (!rows.has(group)) rows.set(group, {
        target, backend:t.backend || null, browser:t.browser || null, browserVersion:report.browserVersion || null,
        renderAdapter:adapter(t), hardwareProfile:audited ? Object.fromEntries(identityFields.map(field=>[field,profile[field]])) : null,
        trials:0, measured:0, unavailable:0, unsupported:0, duplicates:0, software:{ measured:0 },
        coverage:{}, sustained60min:'unavailable', mobile30min:'unavailable', geometricMeans:[]
      });
      const row = rows.get(group);
      row.trials++;
      const issue = reason => issues.push({report:ri,trial:ti,status:'unavailable',reason});
      const duplicate = key([report.createdAt || ri,group,report.driverID,report.checkout,t.engine,t.version,
        t.workload,t.mode,t.round,t.width,t.height,t.warmup,t.frames,t.inputHash,t.fixtureHash,t.animationHash,t.quality]);
      if (seen.has(duplicate)) { row.duplicates++; issue('duplicate trial input'); continue; }
      seen.add(duplicate);
      if (t.status === 'unsupported') { row.unsupported++; continue; }
      if (t.status !== 'ok') { row.unavailable++; issue(t.reason || 'trial failed'); continue; }
      if (t.software === true || report.softwareRequested === true) { row.software.measured++; continue; }
      if (!audited) { row.unavailable++; issue('missing audited hardware identity'); continue; }
      row.measured++;
      const workload = t.workload || 'unknown';
      row.coverage[workload] = (row.coverage[workload] || 0) + 1;
      const seconds = Number(t.elapsedMs != null ? t.elapsedMs/1000 : (t.durationSeconds ?? t.actualDurationSeconds));
      const sustained = Number.isFinite(seconds) && t.soak?.deviceLosses === 0 && t.soak?.validationErrors === 0 &&
        t.matched === true && t.hardware === true && t.selectedBackend === t.backend;
      if (sustained && seconds >= 3600) row.sustained60min = 'measured';
      if (sustained && /iphone|adreno|mali/i.test(target) && seconds >= 1800) row.mobile30min = 'measured';
      if (!measurements.has(row)) measurements.set(row,[]);
      measurements.get(row).push(t);
    }
    for (const [row, batch] of measurements) {
      // Ratios come from raw matching settings and the fastest eligible peer
      // median. Precomputed summaries cannot override input or quality checks.
      const { cases } = summarize({...report, trials:batch});
      const best = new Map(), ratios = new Map();
      for (const c of cases) {
        const group = key([c.metric,c.mode,c.width,c.height,c.warmup,c.frames,c.workload,c.fixtureHash,c.quality,c.animationHash]);
        if (!best.has(group) || c.engineMedian < best.get(group).engineMedian) best.set(group,c);
      }
      for (const c of best.values()) {
        const group = key([c.metric,c.mode,c.width,c.height,c.warmup,c.frames]);
        if (!ratios.has(group)) ratios.set(group,[]);
        ratios.get(group).push(c);
      }
      for (const group of ratios.values()) {
        const { metric,mode,width,height,warmup,frames } = group[0];
        row.geometricMeans.push({ report:ri,metric,mode,width,height,warmup,frames,
          workloads:group.map(c=>c.workload), fastestPeers:group.map(c=>c.engine),
          peerOverGoSX:geo(group.map(c=>c.ratio)) });
      }
    }
  }
  return {targets,rows:[...rows.values()],issues};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const files=process.argv.slice(2);
    if(!files.length) throw new Error('Usage: node matrix.mts report.json ...');
    const reports=files.map(file=>JSON.parse(fs.readFileSync(file,'utf8')));
    console.log(JSON.stringify(compareHardware(reports),null,2));
  } catch(error) { console.error(error.message); process.exitCode=1; }
}
