const SAMPLE_FIELDS = ["js", "wasm", "gpu", "gpuPeak", "wasmPeak"] as const;
export const SUMMARY_FIELDS = [
  "jsSettledBytes",
  "jsPeakBytes",
  "wasmPeakBytes",
  "gpuInitialBytes",
  "gpuPeakBytes",
  "combinedPeakBytes",
] as const;
export type Reading = Record<typeof SAMPLE_FIELDS[number], number>;
export type Memory = Record<typeof SUMMARY_FIELDS[number], number>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireBytes(value: number, label: string) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a nonnegative safe integer byte count`);
  }
}

function requireFields(record: unknown, fields: readonly string[], label: string, exact = false) {
  if (!isRecord(record)) {
    throw new TypeError(`${label} must be an object`);
  }
  for (const field of fields) {
    if (!Object.hasOwn(record, field)) {
      throw new TypeError(`${label} is missing ${field}`);
    }
  }
  if (exact) {
    const extra = Object.keys(record).filter((field) => !fields.includes(field));
    if (extra.length > 0 || Object.keys(record).length !== fields.length) {
      throw new TypeError(`${label} must contain exactly ${fields.length} fields`);
    }
  }
}

function checkedSum(a: number, b: number, label: string) {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new RangeError(`${label} exceeds the safe integer byte range`);
  }
  return sum;
}

/** Summarize a chronological series of live memory readings. */
export function summarize(samples: Reading[]): Memory {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new TypeError("samples must be a non-empty array");
  }

  let jsPeakBytes = 0;
  let wasmPeakBytes = 0;
  let gpuPeakBytes = 0;
  let gpuInitialBytes = 0;
  let combinedPeakBytes = 0;

  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index];
    requireFields(sample, SAMPLE_FIELDS, `samples[${index}]`);
    for (const field of SAMPLE_FIELDS) {
      requireBytes(sample[field], `samples[${index}].${field}`);
    }
    if (sample.wasmPeak < sample.wasm) {
      throw new RangeError(`samples[${index}].wasmPeak must be at least wasm`);
    }
    if (sample.gpuPeak < sample.gpu) {
      throw new RangeError(`samples[${index}].gpuPeak must be at least gpu`);
    }

    jsPeakBytes = Math.max(jsPeakBytes, sample.js);
    wasmPeakBytes = Math.max(wasmPeakBytes, sample.wasmPeak);
    gpuPeakBytes = Math.max(gpuPeakBytes, sample.gpuPeak);
    if (gpuInitialBytes === 0 && sample.gpu !== 0) {
      gpuInitialBytes = sample.gpu;
    }

    const jsAndWasm = checkedSum(sample.js, sample.wasm, `samples[${index}] combined live usage`);
    const simultaneous = checkedSum(jsAndWasm, sample.gpu, `samples[${index}] combined live usage`);
    combinedPeakBytes = Math.max(combinedPeakBytes, simultaneous);
  }

  return {
    jsSettledBytes: samples[samples.length - 1].js,
    jsPeakBytes,
    wasmPeakBytes,
    gpuInitialBytes,
    gpuPeakBytes,
    combinedPeakBytes,
  };
}

/** Compare the worst observed trial value for each metric against its cap. */
export function checkSamples(name: string, trials: Memory[], caps: Memory): string[] {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw new TypeError("name must be a non-empty string");
  }
  if (!Array.isArray(trials) || trials.length < 5 || trials.length > 20) {
    throw new TypeError("trials must contain between 5 and 20 summaries");
  }

  requireFields(caps, SUMMARY_FIELDS, "caps", true);
  for (const field of SUMMARY_FIELDS) {
    requireBytes(caps[field], `caps.${field}`);
  }

  for (let index = 0; index < trials.length; index += 1) {
    const trial = trials[index];
    requireFields(trial, SUMMARY_FIELDS, `trials[${index}]`, true);
    for (const field of SUMMARY_FIELDS) {
      requireBytes(trial[field], `trials[${index}].${field}`);
    }
  }

  const violations = [];
  for (const field of SUMMARY_FIELDS) {
    const worst = Math.max(...trials.map((trial) => trial[field]));
    if (worst > caps[field]) {
      violations.push(`${name}: ${field} worst trial was ${worst} bytes, exceeding the ${caps[field]} byte cap`);
    }
  }
  return violations;
}
