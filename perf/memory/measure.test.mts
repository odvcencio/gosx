import assert from "node:assert/strict";
import test from "node:test";
import { measure } from "./measure.mts";

const profile = { width: 390, height: 844, dprMilli: 3000, cpuMultiplierMilli: 4000 };

// A page whose heap is what it keeps plus garbage that V8 has not collected.
// This V8 never collects on its own, so only the probe can remove the garbage.
function fakePage() {
  const heap = { live: 100, garbage: 0 };
  const gpu = { liveBytes: 0, peakBytes: 0, deviceLosses: [], validationErrors: [], handledErrors: [] };
  globalThis.window = { meters: {
    gl: { snapshot: () => ({ liveBytes: 0, peakBytes: 0 }) },
    webgpu: { snapshot: () => gpu },
    wasm: { snapshot: () => ({ liveBytes: 0, peakBytes: 0 }) },
  } } as any;
  const cdp = { async send(method: string) {
    if (method === "Runtime.getHeapUsage") return { usedSize: heap.live + heap.garbage };
    if (method === "HeapProfiler.collectGarbage") heap.garbage = 0;
    return {};
  } };
  const page = {
    on() {}, async addInitScript() {}, async waitForTimeout() {}, url: () => "http://localhost/",
    evaluate: async (fn: () => unknown) => fn(),
  };
  const context = { newPage: async () => page, newCDPSession: async () => cdp, close: async () => {} };
  return { heap, browser: { newContext: async () => context } };
}

// Each step keeps `kept` more bytes and leaves `garbage` bytes to collect.
async function run(steps: { kept?: number; garbage: number }[]) {
  const { heap, browser } = fakePage();
  return measure(browser, profile, "static", async (_page, sample) => {
    for (const step of steps) {
      heap.live += step.kept ?? 0;
      heap.garbage += step.garbage;
      await sample();
    }
  });
}

test("garbage of earlier interactions does not add up in the JS peak", async () => {
  const result = await run([{ garbage: 50 }, { garbage: 60 }, { garbage: 50 }]);
  // The peak still holds what one interaction left behind, the largest of 60.
  assert.equal(result.jsPeakBytes, 160);
});

test("the settled reading holds only live memory", async () => {
  const result = await run([{ garbage: 50 }]);
  assert.equal(result.jsSettledBytes, 100);
  assert.equal(result.combinedPeakBytes, 150);
});

test("memory that each mount keeps still adds up", async () => {
  const result = await run(Array.from({ length: 6 }, () => ({ kept: 10, garbage: 50 })));
  assert.equal(result.jsSettledBytes, 160);
  assert.equal(result.jsPeakBytes, 210);
});
