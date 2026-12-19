const settingFields = [
  'backend', 'workload', 'device', 'browser', 'quality', 'width', 'height',
  'warmup', 'frames', 'animationHash', 'fixtureHash', 'mode',
];
const metrics = [
  ['cpu.p50', (trial) => trial.cpu?.p50],
  ['gpu.p50', (trial) => trial.gpu?.p50],
  ['frame.p99', (trial) => trial.frame?.p99],
  ['firstFrameMs', (trial) => trial.firstFrameMs],
];
const engines = new Set(['gosx', 'three', 'babylon', 'playcanvas', 'bevy']);
const validValue = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const settingKey = (trial) => JSON.stringify(settingFields.map((field) => trial[field]));

export function compareTrials(trials, options = {}) {
  if (!Array.isArray(trials)) throw new TypeError('trials must be an array');
  const minTrials = options.minTrials ?? 3;
  if (!Number.isInteger(minTrials) || minTrials < 1) throw new RangeError('minTrials must be a positive integer');
  const excluded = [];
  const groups = new Map();

  trials.forEach((trial, index) => {
    const reject = (reason) => excluded.push({ trial, index, reason });
    if (!trial || typeof trial !== 'object') return reject('invalid trial');
    if (!engines.has(trial.engine)) return reject('invalid engine');
    if (trial.status !== 'ok') return reject(trial.status === 'unsupported' ? 'unsupported' : 'trial status is not ok');
    if (trial.matched !== true) return reject('unmatched');
    if (trial.software !== false && options.allowSoftware !== true) return reject('software trial');
    if (!['webgpu', 'webgl2'].includes(trial.backend) ||
        settingFields.some((field) => trial[field] === undefined || trial[field] === null || trial[field] === '')) {
      return reject('invalid or missing setting field');
    }
    const key = settingKey(trial);
    if (!groups.has(key)) groups.set(key, { settings: Object.fromEntries(settingFields.map((field) => [field, trial[field]])), trials: [] });
    groups.get(key).trials.push({ trial, index });
  });

  const comparisons = [];
  for (const group of groups.values()) {
    for (const [metric, getValue] of metrics) {
      const byEngine = new Map();
      for (const entry of group.trials) {
        const value = getValue(entry.trial);
        if (!validValue(value)) {
          excluded.push({ trial: entry.trial, index: entry.index, metric, reason: 'missing or invalid metric sample' });
          continue;
        }
        if (!byEngine.has(entry.trial.engine)) byEngine.set(entry.trial.engine, []);
        byEngine.get(entry.trial.engine).push(value);
      }
      const eligible = [...byEngine].filter(([, samples]) => samples.length >= minTrials);
      const gosx = eligible.find(([engine]) => engine === 'gosx');
      const peers = eligible.filter(([engine]) => engine !== 'gosx');
      if (!gosx || peers.length === 0) {
        excluded.push({ settings: group.settings, metric, reason: !gosx ? 'insufficient GoSX trials' : 'no peer has sufficient trials' });
        continue;
      }
      const gosxMedian = median(gosx[1]);
      const rankedPeers = peers.map(([engine, samples]) => ({ engine, median: median(samples) })).sort((a, b) => a.median - b.median);
      const peer = rankedPeers[0];
      comparisons.push({ ...group.settings, metric, gosxMedian, peerEngine: peer.engine, peerMedian: peer.median, ratio: gosxMedian / peer.median });
    }
  }
  return { comparisons, excluded };
}
