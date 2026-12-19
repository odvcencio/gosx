const assertSamples = (values) => {
  if (!Array.isArray(values) && !ArrayBuffer.isView(values)) throw new TypeError('samples must be an array');
  const samples = Array.from(values);
  if (samples.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new RangeError('samples must be finite and non-negative');
  }
  return samples;
};

export function summarize(values) {
  const samples = assertSamples(values);
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  const nearestRank = (p) => sorted[Math.ceil(p * sorted.length) - 1];
  return {
    count: samples.length,
    min: sorted[0],
    mean: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    p50: nearestRank(0.5),
    p95: nearestRank(0.95),
    p99: nearestRank(0.99),
    max: sorted[sorted.length - 1],
  };
}

function validateDimensions(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError('image dimensions must be positive integers');
  }
  return width * height;
}

function validateFrame(frame, pixels) {
  if (!(frame instanceof Uint8Array) || frame.length !== pixels * 4) {
    throw new TypeError('frame must be a Uint8Array RGBA image of the specified dimensions');
  }
}

const channels = [0, 1, 2];
const luma = (frame, pixel) =>
  0.2126 * frame[pixel * 4] + 0.7152 * frame[pixel * 4 + 1] + 0.0722 * frame[pixel * 4 + 2];

export function compareFrames(a, b, width, height) {
  const pixels = validateDimensions(width, height);
  validateFrame(a, pixels);
  validateFrame(b, pixels);
  let absolute = 0;
  let squared = 0;
  let changed = 0;
  let maxError = 0;
  let coverageA = 0;
  let coverageB = 0;
  const backgroundA = channels.map((c) => a[c]);
  const backgroundB = channels.map((c) => b[c]);
  for (let p = 0; p < pixels; p++) {
    let pixelChanged = false;
    let foregroundA = false;
    let foregroundB = false;
    for (const c of channels) {
      const av = a[p * 4 + c];
      const bv = b[p * 4 + c];
      const error = Math.abs(av - bv);
      absolute += error;
      squared += error * error;
      maxError = Math.max(maxError, error);
      if (error !== 0) pixelChanged = true;
      if (Math.abs(av - backgroundA[c]) > 4) foregroundA = true;
      if (Math.abs(bv - backgroundB[c]) > 4) foregroundB = true;
    }
    if (pixelChanged) changed++;
    if (foregroundA) coverageA++;
    if (foregroundB) coverageB++;
  }
  const count = pixels * 3;
  const mae = absolute / count;
  const mse = squared / count;
  const ssimC1 = (0.01 * 255) ** 2;
  const ssimC2 = (0.03 * 255) ** 2;
  let ssimSum = 0;
  let blocks = 0;
  for (let y0 = 0; y0 < height; y0 += 8) {
    for (let x0 = 0; x0 < width; x0 += 8) {
      const xs = Math.min(8, width - x0);
      const ys = Math.min(8, height - y0);
      const n = xs * ys;
      let meanA = 0;
      let meanB = 0;
      for (let y = y0; y < y0 + ys; y++) for (let x = x0; x < x0 + xs; x++) {
        const p = y * width + x;
        meanA += luma(a, p);
        meanB += luma(b, p);
      }
      meanA /= n;
      meanB /= n;
      let varianceA = 0;
      let varianceB = 0;
      let covariance = 0;
      for (let y = y0; y < y0 + ys; y++) for (let x = x0; x < x0 + xs; x++) {
        const p = y * width + x;
        const da = luma(a, p) - meanA;
        const db = luma(b, p) - meanB;
        varianceA += da * da;
        varianceB += db * db;
        covariance += da * db;
      }
      varianceA /= n;
      varianceB /= n;
      covariance /= n;
      ssimSum += ((2 * meanA * meanB + ssimC1) * (2 * covariance + ssimC2)) /
        ((meanA ** 2 + meanB ** 2 + ssimC1) * (varianceA + varianceB + ssimC2));
      blocks++;
    }
  }
  return {
    mae,
    rmse: Math.sqrt(mse),
    psnr: mse === 0 ? null : 10 * Math.log10((255 ** 2) / mse),
    changed,
    maxError,
    coverageA,
    coverageB,
    ssim: ssimSum / blocks,
  };
}

export function temporalError(referenceFrames, candidateFrames, width, height) {
  const pixels = validateDimensions(width, height);
  if (!Array.isArray(referenceFrames) || !Array.isArray(candidateFrames) ||
      referenceFrames.length !== candidateFrames.length || referenceFrames.length < 2) {
    throw new RangeError('temporal comparison requires matching sequences of at least two frames');
  }
  referenceFrames.forEach((frame) => validateFrame(frame, pixels));
  candidateFrames.forEach((frame) => validateFrame(frame, pixels));
  let error = 0;
  const components = (referenceFrames.length - 1) * pixels * 3;
  for (let f = 1; f < referenceFrames.length; f++) {
    for (let p = 0; p < pixels; p++) for (const c of channels) {
      const i = p * 4 + c;
      const referenceDelta = referenceFrames[f][i] - referenceFrames[f - 1][i];
      const candidateDelta = candidateFrames[f][i] - candidateFrames[f - 1][i];
      error += Math.abs(referenceDelta - candidateDelta);
    }
  }
  return error / components;
}

export function geometricMean(ratios) {
  const values = assertSamples(ratios);
  if (values.length === 0) return null;
  if (values.some((value) => value === 0)) throw new RangeError('ratios must be positive');
  return Math.exp(values.reduce((sum, value) => sum + Math.log(value), 0) / values.length);
}
