const finite = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
const firstNumber = (...values) => {
  for (const value of values) {
    const number = finite(value);
    if (number !== null) return number;
  }
  return null;
};

function normalizePasses(frameTiming) {
  const passes = Array.isArray(frameTiming?.passes) ? frameTiming.passes : [];
  return passes.map(pass => {
    const duration = firstNumber(pass?.durationMS, pass?.gpuMS);
    // startMS is a timestamp, not a duration; do not treat it as a timing.
    return {name: String(pass?.name || pass?.label || pass?.kind || 'pass'), ms: duration};
  });
}

/** Normalize the mount telemetry + debug-inspector snapshot without inventing measurements. */
export function normalizeTelemetry(input) {
  const snapshot = input && typeof input === 'object' ? input : {};
  const timing = snapshot.frameTiming || snapshot.rendererStats?.frameTiming || {};
  const counts = snapshot.counts || snapshot.rendererStats?.counts || {};
  const resourcesInfo = snapshot.gpuResources || snapshot.rendererStats?.gpuResources || {};
  const htmlTextures = resourcesInfo.htmlTextures || {};
  const passes = normalizePasses(timing);
  const textureBytes = firstNumber(htmlTextures.bytes, resourcesInfo.textureBytes, resourcesInfo.textures?.bytes);
  const resources = [];
  if (htmlTextures.count != null || textureBytes !== null) {
    resources.push({name: 'HTML textures', type: 'texture', bytes: textureBytes});
  }
  return {
    backend: String(snapshot.backend || snapshot.renderer || ''),
    frameMS: firstNumber(timing.frameIntervalMS, timing.durationMS),
    cpuMS: finite(timing.cpuSubmitMS),
    gpuMS: finite(timing.gpuMS),
    drawCalls: finite(counts.drawCalls),
    triangles: firstNumber(counts.triangles, counts.worldTriangleCount, counts.worldTriangles),
    textureBytes,
    bufferBytes: firstNumber(resourcesInfo.bufferBytes, resourcesInfo.buffers?.bytes),
    passes,
    resources,
    textureCount: firstNumber(htmlTextures.count, resourcesInfo.textureCount, resourcesInfo.textures?.count),
    bufferCount: firstNumber(resourcesInfo.bufferCount, resourcesInfo.buffers?.count),
  };
}

/** Fixed-capacity chronological ring of valid frame durations in milliseconds. */
export class FrameSeries {
  constructor(size = 120) {
    this.size = Number.isFinite(size) ? Math.max(1, Math.floor(size)) : 120;
    this.buffer = new Array(this.size);
    this.start = 0;
    this.length = 0;
  }
  push(sampleMS) {
    if (typeof sampleMS !== 'number' || !Number.isFinite(sampleMS) || sampleMS < 0) return false;
    if (this.length < this.size) {
      this.buffer[(this.start + this.length) % this.size] = sampleMS;
      this.length++;
    } else {
      this.buffer[this.start] = sampleMS;
      this.start = (this.start + 1) % this.size;
    }
    return true;
  }
  values() {
    return Array.from({length: this.length}, (_, index) => this.buffer[(this.start + index) % this.size]);
  }
  summary() {
    const sorted = this.values().sort((a, b) => a - b);
    const percentile = p => sorted.length ? sorted[Math.ceil(p * sorted.length) - 1] : null;
    return {
      p50: percentile(0.50), p95: percentile(0.95), p99: percentile(0.99),
      max: sorted.length ? sorted[sorted.length - 1] : null, count: sorted.length,
    };
  }
}
