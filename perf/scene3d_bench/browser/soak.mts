const COUNTERS = ['elapsedMs', 'frames', 'liveBytes', 'peakBytes', 'deviceLosses', 'validationErrors'];
const finiteNonnegative = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

export function createSoakMonitor({ maxSamples = 256 } = {}) {
  if (!Number.isInteger(maxSamples) || maxSamples < 2) throw new RangeError('maxSamples must be an integer of at least 2');
  let samples = [];
  let totalSamples = 0;
  let durationMs = 0;
  let last = null;
  let early = null;
  let late = null;
  let initialLive = null;
  let latestLive = null;
  let peakBytes = 0;
  let deviceLosses = 0;
  let validationErrors = 0;

  function push(sample) {
    if (!sample || typeof sample !== 'object' || Array.isArray(sample)) throw new TypeError('sample must be an object');
    for (const key of COUNTERS) if (!finiteNonnegative(sample[key])) throw new RangeError(`${key} must be finite and non-negative`);
    if (sample.heapBytes !== undefined && !finiteNonnegative(sample.heapBytes)) throw new RangeError('heapBytes must be finite and non-negative');
    if (last && (sample.elapsedMs <= last.elapsedMs || sample.frames < last.frames)) throw new RangeError('time must increase and frames must not decrease');
    const copy = { ...sample };
    if (last) {
      const fps = (copy.frames - last.frames) * 1000 / (copy.elapsedMs - last.elapsedMs);
      if (totalSamples === 1) early = { frames: copy.frames - last.frames, ms: copy.elapsedMs - last.elapsedMs };
      late = { frames: copy.frames - last.frames, ms: copy.elapsedMs - last.elapsedMs };
    }
    samples.push(copy);
    totalSamples++;
    durationMs = copy.elapsedMs;
    if (initialLive === null) initialLive = copy.liveBytes;
    latestLive = copy.liveBytes;
    peakBytes = Math.max(peakBytes, copy.peakBytes);
    deviceLosses = copy.deviceLosses;
    validationErrors = copy.validationErrors;
    last = copy;
    while (samples.length > maxSamples) {
      const reduced = [samples[0]];
      for (let i = 2; i < samples.length - 1; i += 2) reduced.push(samples[i]);
      reduced.push(samples[samples.length - 1]);
      samples = reduced;
    }
    return undefined;
  }

  function report() {
    const earlyFps = early ? early.frames * 1000 / early.ms : null;
    const lateFps = late ? late.frames * 1000 / late.ms : null;
    return Object.freeze({
      durationMs,
      frames: last?.frames ?? 0,
      liveGrowthBytes: initialLive === null ? 0 : latestLive - initialLive,
      peakBytes,
      earlyFps,
      lateFps,
      sustainedRatio: earlyFps !== null && earlyFps > 0 && lateFps !== null ? lateFps / earlyFps : null,
      deviceLosses,
      validationErrors,
      samples: Object.freeze(samples.map((sample) => Object.freeze({ ...sample }))),
    });
  }
  return Object.freeze({ push, report });
}
