const finiteNonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const OPTIONAL = ['cpuMs', 'gpuMs', 'memoryBytes', 'residentBytes', 'shaderStalls'];
const MAX_SAMPLES_PER_WINDOW = 512;
const MAX_ROWS = 512;

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(p * sorted.length) - 1];
}

export function createSoakWindows({ targetSeconds, windowSeconds = 30 } = {}) {
  if (!finiteNonnegative(targetSeconds) || targetSeconds <= 0) throw new RangeError('targetSeconds must be positive and finite');
  if (!finiteNonnegative(windowSeconds) || windowSeconds <= 0) throw new RangeError('windowSeconds must be positive and finite');
  const windowMs = windowSeconds * 1000;
  let lastTime = null;
  let durationMs = 0;
  let current = null;
  const rows = [];
  let deviceLosses = 0;
  let firstP95 = null;
  let lastP95 = null;
  let p95Windows = 0;
  let finished = null;

  function newWindow(index) {
    return { index, count: 0, lastElapsedMs: null, frameMs: [], cpuMs: [], gpuMs: [], frameSeen: 0, cpuSeen: 0, gpuSeen: 0, memoryMax: null, memoryEnd: null, residentMax: null, residentEnd: null, deviceLosses: 0, shaderStalls: 0 };
  }
  function addBounded(array, value, seenKey) {
    const seen = ++current[seenKey];
    if (array.length < MAX_SAMPLES_PER_WINDOW) array.push(value);
    else {
      // Deterministic pseudo-random reservoir gives every observation equal inclusion probability.
      let x = Math.imul(seen ^ 0x9e3779b9, 0x85ebca6b);
      x ^= x >>> 13; x = Math.imul(x, 0xc2b2ae35); x ^= x >>> 16;
      const slot = Math.floor((x >>> 0) / 4294967296 * seen);
      if (slot < MAX_SAMPLES_PER_WINDOW) array[slot] = value;
    }
  }
  function closeWindow(row) {
    if (!row || !row.count) return;
    const output = {
      startSeconds: row.index * windowSeconds,
      endSeconds: row.lastElapsedMs / 1000,
      sampleCount: row.count,
      frameMs: { p50: percentile(row.frameMs, .50), p95: percentile(row.frameMs, .95), p99: percentile(row.frameMs, .99) },
      deviceLosses: row.deviceLosses,
    };
    if (row.cpuMs.length) output.cpuMs = { p50: percentile(row.cpuMs, .50), p95: percentile(row.cpuMs, .95), p99: percentile(row.cpuMs, .99) };
    if (row.gpuMs.length) output.gpuMs = { p50: percentile(row.gpuMs, .50), p95: percentile(row.gpuMs, .95), p99: percentile(row.gpuMs, .99) };
    if (row.memoryMax !== null) { output.memoryMaxBytes = row.memoryMax; output.memoryEndBytes = row.memoryEnd; }
    if (row.residentMax !== null) { output.residentMaxBytes = row.residentMax; output.residentEndBytes = row.residentEnd; }
    if (row.shaderStalls) output.shaderStalls = row.shaderStalls;
    const p95 = output.frameMs.p95;
    if (p95Windows === 0) firstP95 = p95;
    lastP95 = p95; p95Windows++;
    if (rows.length < MAX_ROWS) rows.push(output);
    else {
      // Coalesce into the final row rather than allowing multi-hour growth.
      const tail = rows.at(-1);
      tail.endSeconds = output.endSeconds;
      tail.sampleCount += output.sampleCount;
      tail.deviceLosses += output.deviceLosses;
      tail.frameMs = output.frameMs;
      if (output.cpuMs) tail.cpuMs = output.cpuMs;
      if (output.gpuMs) tail.gpuMs = output.gpuMs;
      for (const [maxKey, endKey] of [['memoryMaxBytes', 'memoryEndBytes'], ['residentMaxBytes', 'residentEndBytes']]) {
        if (output[maxKey] !== undefined) { tail[maxKey] = Math.max(tail[maxKey] ?? 0, output[maxKey]); tail[endKey] = output[endKey]; }
      }
    }
  }
  function observe(sample) {
    if (finished) throw new Error('monitor is finished');
    if (!sample || typeof sample !== 'object') throw new TypeError('sample must be an object');
    if (!finiteNonnegative(sample.elapsedMs)) throw new RangeError('elapsedMs must be finite and non-negative');
    if (lastTime !== null && sample.elapsedMs <= lastTime) throw new RangeError('elapsedMs must increase');
    for (const key of ['frameMs', ...OPTIONAL]) if (sample[key] !== undefined && !finiteNonnegative(sample[key])) throw new RangeError(`${key} must be finite and non-negative`);
    if (sample.deviceLost !== undefined && typeof sample.deviceLost !== 'boolean') throw new TypeError('deviceLost must be boolean');
    lastTime = sample.elapsedMs;
    durationMs = sample.elapsedMs;
    const index = Math.floor(sample.elapsedMs / windowMs);
    if (current && current.index !== index) { closeWindow(current); current = null; }
    if (!current) current = newWindow(index);
    current.count++;
    current.lastElapsedMs = sample.elapsedMs;
    if (sample.frameMs !== undefined) addBounded(current.frameMs, sample.frameMs, 'frameSeen');
    if (sample.cpuMs !== undefined) addBounded(current.cpuMs, sample.cpuMs, 'cpuSeen');
    if (sample.gpuMs !== undefined) addBounded(current.gpuMs, sample.gpuMs, 'gpuSeen');
    for (const [key, maxKey, endKey] of [['memoryBytes','memoryMax','memoryEnd'], ['residentBytes','residentMax','residentEnd']]) if (sample[key] !== undefined) {
      current[maxKey] = Math.max(current[maxKey] ?? sample[key], sample[key]); current[endKey] = sample[key];
    }
    if (sample.deviceLost) { current.deviceLosses++; deviceLosses++; }
    if (sample.shaderStalls !== undefined) current.shaderStalls += sample.shaderStalls;
  }
  function finish() {
    if (finished) return finished;
    if (current) { closeWindow(current); current = null; }
    const completed = rows.map(row => Object.freeze({ ...row, frameMs: Object.freeze({ ...row.frameMs }), ...(row.cpuMs ? { cpuMs: Object.freeze({ ...row.cpuMs }) } : {}), ...(row.gpuMs ? { gpuMs: Object.freeze({ ...row.gpuMs }) } : {}) }));
    finished = Object.freeze({ targetDurationMs: targetSeconds * 1000, durationMs, rows: Object.freeze(completed), thermalDrift: p95Windows >= 2 && firstP95 > 0 ? lastP95 / firstP95 : null, deviceLosses });
    return finished;
  }
  return Object.freeze({ observe, finish });
}
