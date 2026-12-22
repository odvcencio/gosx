// Turns what mounted.mts observed into report rows. No browser here, so node
// tests cover the "not available" rules.

export type Row = { metric: string; unit?: string; kind: 'count' | 'timing'; status: 'ok' | 'not available' | 'failed'; reason?: string; samples?: number[] };

export type Scene = { id: string; props: Record<string, unknown>; action?: string; proof?: string; waits?: string };

export type Snapshot = { counts: Record<string, number>; labels: string[]; errors: string[]; secondViewport: boolean };

export type Trial = {
  // problem is why the scene did not run at all.
  problem?: string;
  load: Snapshot & { requests: number; requestBytes: number };
  steady: Record<string, number>;
  end: Snapshot;
  workerRunning: boolean;
  // gpuDriven is what the mount says about its GPU-driven path.
  gpuDriven?: { active: boolean; reason: string };
  firstFrameMs: number;
  marks: Record<string, number>;
  frameCpuMs: number[];
};

export const startupMarks = ['scene3d-mount-start', 'scene3d-probe-start', 'scene3d-probe-done',
  'scene3d-renderer-chunk-requested', 'scene3d-renderer-chunk-ready', 'scene3d-mount-ready',
  'gosx:scene3d:webgpu:first-pipeline-request', 'gosx:scene3d:webgpu:required-pipelines-ready',
  'gosx:scene3d:webgpu:first-frame-submitted'];

const loadCounts = ['requests', 'requestBytes', 'pipelines', 'buffersCreated', 'bufferBytesCreated', 'bufferUploadBytes',
  'texturesCreated', 'draws', 'indirectDraws', 'renderPasses', 'computePasses'];
const steadyCounts = ['draws', 'indirectDraws', 'dispatches', 'renderPasses', 'computePasses', 'submits', 'bufferUploads',
  'bufferUploadBytes', 'textureUploadBytes', 'pipelines', 'buffersCreated', 'bindGroupsCreated'];

export function proven(scene: Scene, trial: Trial): boolean {
  if (!scene.proof) return true;
  if (scene.proof === 'worker') return trial.workerRunning;
  if (scene.proof === 'views') return trial.end.secondViewport;
  // A compiled pipeline is not enough: the path must have taken the meshes.
  if (scene.proof === 'gpu-driven') return !!trial.gpuDriven?.active;
  return trial.end.labels.some((label) => label.includes(scene.proof!));
}

function unavailable(reason: string): Row[] {
  return [{ metric: 'run', kind: 'count', status: 'not available', reason }];
}

const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

// sceneRows combines the trials of one scene. A feature that did not run, or
// that raised errors, is "not available"; the same fault in a plain scene fails.
export function sceneRows(scene: Scene, trials: Trial[]): Row[] {
  const broken = trials.map((t) => t.problem || t.end.errors[0]).find(Boolean);
  const missing = trials.some((t) => !t.problem && !proven(scene, t));
  if (scene.proof && (broken || missing)) {
    const note = scene.proof === 'gpu-driven' ? trials.map((t) => t.gpuDriven?.reason).find(Boolean) : '';
    const what = broken ? broken : `the feature never ran (no ${scene.proof}${note ? '; the runtime says ' + note : ''})`;
    return unavailable(`${what}; waits for ${scene.waits || 'its owner'}`);
  }
  if (broken) return [{ metric: 'run', kind: 'count', status: 'failed', reason: broken }];

  const rows: Row[] = [];
  const count = (metric: string, pick: (t: Trial) => number) =>
    rows.push({ metric, kind: 'count', status: 'ok', samples: trials.map(pick) });
  const timing = (metric: string, samples: number[]) =>
    rows.push({ metric, unit: 'ms', kind: 'timing', status: 'ok', samples });
  // The main thread sees no GPU work of a worker renderer.
  const inWorker = scene.proof === 'worker';
  for (const name of loadCounts) {
    if (inWorker && !name.startsWith('request')) continue;
    count('load.' + name, (t) => (t.load as any)[name] ?? t.load.counts[name] ?? 0);
  }
  if (!inWorker) for (const name of steadyCounts) count('frames.' + name, (t) => t.steady[name] || 0);
  timing('firstFrame', trials.map((t) => t.firstFrameMs));
  const cpu = trials.filter((t) => t.frameCpuMs.length);
  if (cpu.length && !inWorker) timing('frameCpu', cpu.map((t) => median(t.frameCpuMs)));
  if (scene.id === 'cold-start') {
    for (const mark of startupMarks) {
      if (trials.every((t) => t.marks[mark] !== undefined)) timing(mark, trials.map((t) => t.marks[mark]));
      else rows.push({ metric: mark, unit: 'ms', kind: 'timing', status: 'not available', reason: `the runtime records no ${mark} mark; waits for ${mark.startsWith('gosx:') ? 'oak' : 'juniper'}` });
    }
  }
  return rows;
}
