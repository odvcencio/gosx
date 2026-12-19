#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

type Trial = Record<string, any>;
type Settings = Record<string, any>;
const dimensions = ['backend', 'workload', 'mode', 'width', 'height', 'frames', 'warmup', 'fixtureHash', 'animationHash'];
const metrics: Array<[string, (trial: Trial) => unknown]> = [
  ['cpu.p50', trial => trial.cpu?.p50], ['cpu.p95', trial => trial.cpu?.p95],
  ['gpu.p50', trial => trial.gpu?.p50], ['gpu.p95', trial => trial.gpu?.p95],
  ['frame.p50', trial => trial.mode === 'presented' ? trial.frame?.p50 : null],
  ['frame.p95', trial => trial.mode === 'presented' ? trial.frame?.p95 : null],
];
const median = (values: number[]) => {
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
};
const p95 = (values: number[]) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * .95) - 1)];
const key = (value: unknown) => JSON.stringify(value);
interface Group {
  settings: Settings;
  quality: Set<string>;
  samples: Map<string, Map<string, Map<string, number>>>;
  excluded: number;
}
function reportsIn(directory: string): Array<{ file: string; report: Trial }> {
  const found: Array<{ file: string; report: Trial }> = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...reportsIn(file));
    else if (entry.isFile() && entry.name.endsWith('.json')) {
      try {
        const report = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (Array.isArray(report?.trials)) found.push({ file, report });
      } catch (_) { /* Ignore unrelated or partial harness JSON files. */ }
    }
  }
  return found;
}
function comparable(trial: Trial, report: Trial) {
  return trial && trial.status === 'ok' && trial.hardware === true && trial.software === false && trial.matched === true &&
    trial.visualMatch === true && report.softwareRequested !== true && typeof trial.quality === 'string' && trial.quality.length > 0 &&
    Array.isArray(trial.frameHashes) && trial.frameHashes.length > 0 &&
    trial.frameHashes.every((hash: unknown) => typeof hash === 'string' && hash.length > 0);
}
function collect(directory: string) {
  const groups = new Map<string, Group>();
  const files = reportsIn(directory);
  for (const { report } of files) for (const trial of report.trials) {
    const settings = Object.fromEntries(dimensions.map(field => [field, trial?.[field] ?? null]));
    const groupKey = key(settings);
    if (!groups.has(groupKey)) groups.set(groupKey, { settings, quality: new Set(), samples: new Map(), excluded: 0 });
    const group = groups.get(groupKey)!;
    if (trial?.quality) group.quality.add(String(trial.quality));
    if (!comparable(trial, report)) { group.excluded++; continue; }
    if (!group.samples.has(trial.engine)) group.samples.set(trial.engine, new Map());
    const engine = group.samples.get(trial.engine)!;
    const round = String(trial.round ?? '0');
    if (!engine.has(round)) engine.set(round, new Map());
    const measurements = engine.get(round)!;
    for (const [metric, get] of metrics) {
      const value = get(trial);
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) measurements.set(metric, value);
    }
  }
  return { groups, files };
}
function samples(group: Group, engine: string, metric: string) {
  const values: number[] = [];
  for (const round of group.samples.get(engine)?.values() || []) {
    const value = round.get(metric);
    if (typeof value === 'number') values.push(value);
  }
  return values;
}
export async function compareDirectories(baselineDirectory: string, wave17Directory: string) {
  const baseline = collect(baselineDirectory), wave17 = collect(wave17Directory);
  const cases: any[] = [], excluded: any[] = [];
  for (const [id, current] of wave17.groups) {
    const previous = baseline.groups.get(id);
    if (!previous) { excluded.push({ ...current.settings, reason: 'missing baseline workload/settings' }); continue; }
    const qualityComparable = previous.quality.size === 1 && current.quality.size === 1 && [...previous.quality][0] === [...current.quality][0];
    for (const [metric] of metrics) for (const engine of new Set([...previous.samples.keys(), ...current.samples.keys()])) {
      const before = samples(previous, engine, metric), after = samples(current, engine, metric);
      if (!before.length || !after.length) continue;
      const baselineMedian = median(before), waveMedian = median(after);
      cases.push({ ...current.settings, engine, metric,
        baseline: { median: baselineMedian, p95: p95(before), samples: before.length },
        wave17: { median: waveMedian, p95: p95(after), samples: after.length },
        geomeanRatio: Math.exp(Math.log(waveMedian / baselineMedian)), qualityComparable,
        quality: qualityComparable ? [...current.quality][0] : null });
    }
  }
  for (const [id, previous] of baseline.groups) if (!wave17.groups.has(id)) excluded.push({ ...previous.settings, reason: 'missing Wave 17 workload/settings' });
  const ratios = cases.filter(row => row.qualityComparable).map(row => row.geomeanRatio);
  const geomeanRatio = ratios.length ? Math.exp(ratios.reduce((sum, ratio) => sum + Math.log(ratio), 0) / ratios.length) : null;
  return { baseline: baseline.files.map(file => file.file), wave17: wave17.files.map(file => file.file), cases, excluded, geomeanRatio };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , baselineDirectory, wave17Directory] = process.argv;
  if (!baselineDirectory || !wave17Directory) {
    console.error('Usage: node wave17-compare.mts baseline-directory wave17-directory');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(await compareDirectories(baselineDirectory, wave17Directory), null, 2)); }
    catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
  }
}
