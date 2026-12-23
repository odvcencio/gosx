#!/usr/bin/env node
// Runs the engine comparison and writes a dated report.
// Usage: node compare-engines.mts [--out=DIR] [any option of run.mts]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

type Stats = { p50: number; p95: number; p99: number };
type Trial = {
  engine: string; backend: string; workload: string; mode: string; round: number; status: string; reason?: string;
  version?: string; software?: boolean; hardware?: boolean; matched?: boolean; visualMatch?: boolean;
  visualLimits?: { name: string }; images?: { mae: number; ssim: number }[];
  cpu?: Stats; gpu?: Stats | null; frame?: Stats; fps?: number; device?: string; platform?: string; browser?: string;
  deviceInfo?: { vendor?: string; architecture?: string; description?: string; renderer?: string };
};
export type Report = {
  createdAt: string; checkout?: string; width: number; height: number; warmup: number; frames: number; repeats: number;
  softwareRequested?: boolean; browserVersion?: string; versions: Record<string, string>; trials: Trial[];
};

const names: Record<string, string> = { gosx: 'GoSX', three: 'Three.js', babylon: 'Babylon.js', playcanvas: 'PlayCanvas', bevy: 'Bevy' };
export const defaultCases = ['500-skinned-rigs', 'post-bloom-aces', 'post-ssao-bloom-aces', '1m-splats', 'streamed-world'];

function median(values: (number | undefined)[]): number | null {
  const known = values.filter((x): x is number => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  // A median over fewer trials than the row claims would hide the gap.
  if (!known.length || known.length !== values.length) return null;
  const half = known.length >> 1;
  return known.length % 2 ? known[half] : (known[half - 1] + known[half]) / 2;
}
const show = (value: number | null, digits = 2) => value === null ? 'n/a' : value.toFixed(digits);
const cell = (value: string) => value.replaceAll('|', '\\|').replace(/\s+/g, ' ').trim();
const table = (head: string[], rows: string[][]) =>
  [head, head.map(() => '---'), ...rows].map(row => '| ' + row.map(cell).join(' | ') + ' |').join('\n');

export function reportName(report: Report): string {
  const date = /^\d{4}-\d{2}-\d{2}/.exec(report.createdAt)?.[0];
  if (!date) throw new TypeError('report.createdAt must be an ISO date');
  return `engine-comparison-${date}.md`;
}

export function renderComparison(report: Report): string {
  const software = report.softwareRequested === true || report.trials.some(t => t.software === true);
  const groups = new Map<string, Map<string, Trial[]>>();
  for (const t of report.trials) {
    const key = JSON.stringify([t.workload, t.backend, t.mode]);
    if (!groups.has(key)) groups.set(key, new Map());
    const engines = groups.get(key)!;
    if (!engines.has(t.engine)) engines.set(t.engine, []);
    engines.get(t.engine)!.push(t);
  }
  const out = [`# Engine comparison, ${reportName(report).slice(18, 28)}`, ''];
  if (software) {
    out.push('This run used software rendering. It shows which scenes run and whether the pictures match. ' +
      'It says nothing about speed, so it has no timings.', '');
  }
  const devices = new Set(report.trials.filter(t => t.status === 'ok').map(t => {
    const { vendor, architecture, description, renderer } = t.deviceInfo ?? {};
    const gpu = [...new Set([vendor, architecture, description, renderer].filter(Boolean))].join(' ') || t.device || 'unknown';
    return `${gpu} on ${t.platform ?? 'unknown'} (${t.backend})`;
  }));
  out.push(
    `- Started: ${report.createdAt}`,
    `- GPU: ${[...devices].join('; ') || 'none, because no trial finished'}`,
    `- Browser: ${report.browserVersion ?? 'unknown'}`,
    `- Settings: ${report.width} by ${report.height}, ${report.repeats} trials per engine, ${report.warmup} warmup frames, ${report.frames} measured frames`,
    `- Versions: ${Object.entries(report.versions).map(([engine, version]) => `${names[engine] ?? engine} ${version.slice(0, 12)}`).join(', ')}`, '');
  if (!software) {
    out.push('Each number is the median of the trials. CPU and GPU are the median milliseconds of one frame. ' +
      'Frames per second is the rate of the whole run. Compare rows of one table only.', '');
  }
  const missing: string[][] = [];
  for (const [key, engines] of groups) {
    const [workload, backend, mode] = JSON.parse(key) as string[];
    const rows: string[][] = [];
    for (const [engine, trials] of engines) {
      const name = names[engine] ?? engine, ok = trials.filter(t => t.status === 'ok');
      const failed = trials.find(t => t.status !== 'ok');
      if (failed) {
        const reason = (failed.reason ?? 'no reason recorded').replace(/^unsupported: /, '').split('\n')[0];
        missing.push([workload, backend, mode, name, failed.status === 'unsupported' ? 'unsupported' : `failed ${trials.length - ok.length} of ${trials.length}`, reason]);
        continue;
      }
      if (ok.length < report.repeats) {
        missing.push([workload, backend, mode, name, 'incomplete', `${ok.length} of ${report.repeats} trials`]);
        continue;
      }
      if (ok.some(t => t.visualMatch !== true)) {
        const worst = Math.max(...ok.flatMap(t => t.images?.map(image => image.mae) ?? []));
        missing.push([workload, backend, mode, name, 'not comparable', Number.isFinite(worst)
          ? `the picture differs from GoSX (mean error ${worst.toFixed(1)} of 255)` : 'no GoSX picture to compare with']);
        continue;
      }
      if (!software && ok.some(t => t.matched !== true)) {
        missing.push([workload, backend, mode, name, 'not comparable', 'the GPU could not be identified as hardware']);
        continue;
      }
      const picture = ok[0].visualLimits?.name === 'similar' ? 'similar' : 'same';
      rows.push(software ? [name, String(ok.length), picture] : [name, String(ok.length),
        show(median(ok.map(t => t.cpu?.p50))), show(median(ok.map(t => t.gpu?.p50))),
        show(median(ok.map(t => t.frame?.p99))), show(median(ok.map(t => t.fps)), 1), picture]);
    }
    if (!rows.length) continue;
    out.push(`## ${workload}, ${backend}, ${mode}`, '', table(software ? ['Engine', 'Trials', 'Picture']
      : ['Engine', 'Trials', 'CPU ms', 'GPU ms', 'Slowest 1% frame ms', 'Frames per second', 'Picture'], rows), '');
  }
  if (missing.length) out.push('## Not measured', '', table(['Scene', 'Backend', 'Mode', 'Engine', 'Result', 'Reason'], missing), '');
  return out.join('\n');
}

function main(args: string[]): number {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const given = (name: string) => args.some(arg => arg.startsWith(`--${name}=`));
  const out = path.resolve(args.find(arg => arg.startsWith('--out='))?.slice(6) ||
    'engine-comparison-' + new Date().toISOString().slice(0, 19).replaceAll(':', ''));
  // Old trials must never end up under a new date.
  if (fs.existsSync(path.join(out, 'report.json'))) throw new Error(`${out} already holds a report; choose another --out`);
  const options = [...args.filter(arg => !arg.startsWith('--out=')), `--out=${out}`];
  if (!given('cases')) options.push('--cases=' + defaultCases.join(','));
  if (!given('trials')) options.push('--trials=5');
  const run = spawnSync(process.execPath, [path.join(here, 'run.mts'), ...options], { stdio: 'inherit' });
  const file = path.join(out, 'report.json');
  if (!fs.existsSync(file)) return run.status || 1;
  const report = JSON.parse(fs.readFileSync(file, 'utf8')) as Report;
  const target = path.join(out, reportName(report));
  fs.writeFileSync(target, renderComparison(report));
  console.log(`\nReport: ${target}`);
  return run.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (error) { console.error((error as Error).message); process.exitCode = 1; }
}
