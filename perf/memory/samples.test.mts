import assert from "node:assert/strict";
import test from "node:test";
import { checkSamples, summarize } from "./samples.mts";

const zeroSample = () => ({ js: 0, wasm: 0, gpu: 0, gpuPeak: 0, wasmPeak: 0 });
const zeroSummary = () => ({
  jsSettledBytes: 0,
  jsPeakBytes: 0,
  wasmPeakBytes: 0,
  gpuInitialBytes: 0,
  gpuPeakBytes: 0,
  combinedPeakBytes: 0,
});
const summaries = (updates = {}) => Array.from({ length: 5 }, () => ({ ...zeroSummary(), ...updates }));

 test("summarize uses simultaneous combined peaks and tracked peaks", () => {
  const result = summarize([
    { js: 10, wasm: 0, gpu: 0, gpuPeak: 0, wasmPeak: 0 },
    { js: 20, wasm: 80, gpu: 10, gpuPeak: 20, wasmPeak: 100 },
    { js: 150, wasm: 5, gpu: 2, gpuPeak: 2, wasmPeak: 5 },
    { js: 7, wasm: 0, gpu: 0, gpuPeak: 0, wasmPeak: 0 },
  ]);

  assert.deepEqual(result, {
    jsSettledBytes: 7,
    jsPeakBytes: 150,
    wasmPeakBytes: 100,
    gpuInitialBytes: 10,
    gpuPeakBytes: 20,
    combinedPeakBytes: 157,
  });
  assert.deepEqual(Object.keys(result), Object.keys(zeroSummary()));
});

test("summarize handles all-zero readings", () => {
  assert.deepEqual(summarize([zeroSample()]), zeroSummary());
});

test("summarize rejects empty and malformed readings", () => {
  assert.throws(() => summarize([]), /non-empty/);
  assert.throws(() => summarize([null]), /object/);
  assert.throws(() => summarize([{ ...zeroSample(), gpu: undefined }]), /gpu.*safe integer/);
  assert.throws(() => summarize([{ ...zeroSample(), wasmPeak: -1 }]), /nonnegative safe integer/);
  assert.throws(() => summarize([{ ...zeroSample(), wasm: 1 }]), /wasmPeak must be at least wasm/);
  assert.throws(() => summarize([{ ...zeroSample(), gpu: 1 }]), /gpuPeak must be at least gpu/);
  assert.throws(() => summarize([{ ...zeroSample(), js: Number.MAX_SAFE_INTEGER, gpu: 1, gpuPeak: 1 }]), /safe integer byte range/);
});

test("checkSamples returns violations for worst values and enforces zero caps", () => {
  const trials = summaries({ jsPeakBytes: 8, gpuPeakBytes: 3 });
  const caps = { ...zeroSummary(), jsPeakBytes: 7 };

  assert.deepEqual(checkSamples("canvas", trials, caps), [
    "canvas: jsPeakBytes worst trial was 8 bytes, exceeding the 7 byte cap",
    "canvas: gpuPeakBytes worst trial was 3 bytes, exceeding the 0 byte cap",
  ]);
  assert.deepEqual(checkSamples("canvas", summaries(), { ...zeroSummary() }), []);
});

test("checkSamples rejects malformed trial counts, summaries, names, and caps", () => {
  assert.throws(() => checkSamples("canvas", summaries().slice(0, 4), zeroSummary()), /between 5 and 20/);
  assert.throws(() => checkSamples("canvas", [...summaries(), ...summaries(), ...summaries(), ...summaries(), ...summaries()], zeroSummary()), /between 5 and 20/);
  assert.throws(() => checkSamples(" ", summaries(), zeroSummary()), /non-empty string/);
  assert.throws(() => checkSamples("canvas", [null, ...summaries().slice(1)], zeroSummary()), /object/);
  assert.throws(() => checkSamples("canvas", [{ ...zeroSummary(), jsSettledBytes: NaN }, ...summaries().slice(1)], zeroSummary()), /safe integer/);
  const incompleteCaps = { ...zeroSummary() };
  delete incompleteCaps.gpuPeakBytes;
  assert.throws(() => checkSamples("canvas", summaries(), incompleteCaps), /missing gpuPeakBytes/);
  assert.throws(() => checkSamples("canvas", summaries(), { ...zeroSummary(), extra: 1 }), /exactly 6 fields/);
});
