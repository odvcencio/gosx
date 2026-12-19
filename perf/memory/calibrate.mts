import { SUMMARY_FIELDS as METRICS, type Memory } from "./samples.mts";

const ROUNDING_BYTES = 64 * 1024;
const ROUNDING_BIGINT = BigInt(ROUNDING_BYTES);

function ceilDiv(value: bigint, divisor: bigint) {
  return (value + divisor - 1n) / divisor;
}

function capFor(minimum: number, maximum: number) {
  if (maximum === 0) return 0;

  const highWater = BigInt(maximum);
  const measuredRange = BigInt(maximum - minimum);
  // Compare the range against 20% of high water without floating-point loss.
  const marginChunks = measuredRange * 5n >= highWater
    ? ceilDiv(measuredRange, ROUNDING_BIGINT)
    : ceilDiv(highWater, 5n * ROUNDING_BIGINT);
  const cap = highWater + marginChunks * ROUNDING_BIGINT;

  if (cap > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('calibrated cap exceeds the safe integer byte range');
  }
  return Number(cap);
}

/**
 * Calibrate per-context memory caps from 5–20 measured trials.
 * Each metric receives its observed high water plus a rounded variance/safety margin.
 */
export function calibrate(trials: Memory[]) {
  if (!Array.isArray(trials) || trials.length < 5 || trials.length > 20) {
    throw new TypeError('trials must be an array containing 5 to 20 trials');
  }

  const min = Object.fromEntries(METRICS.map((metric) => [metric, Infinity])) as Memory;
  const max = Object.fromEntries(METRICS.map((metric) => [metric, -Infinity])) as Memory;

  trials.forEach((trial, index) => {
    if (trial === null || typeof trial !== 'object' || Array.isArray(trial)) {
      throw new TypeError(`trial ${index} must be an object`);
    }

    for (const metric of METRICS) {
      const value = trial[metric];
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new TypeError(`trial ${index} field ${metric} must be a nonnegative integer byte count`);
      }
      min[metric] = Math.min(min[metric], value);
      max[metric] = Math.max(max[metric], value);
    }
  });

  const caps = Object.fromEntries(METRICS.map((metric) => [
    metric,
    capFor(min[metric], max[metric]),
  ])) as Memory;

  caps.jsPeakBytes = Math.max(caps.jsPeakBytes, caps.jsSettledBytes);
  caps.gpuPeakBytes = Math.max(caps.gpuPeakBytes, caps.gpuInitialBytes);

  caps.combinedPeakBytes = Math.max(caps.combinedPeakBytes, caps.jsPeakBytes, caps.gpuInitialBytes);
  return { caps, min, max };
}
