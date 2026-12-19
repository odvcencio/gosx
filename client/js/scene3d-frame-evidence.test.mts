import test from "node:test";
import assert from "node:assert/strict";
import { checkFrameWindow, frameBudget, framePercentiles, softwareAdapter } from "../../scripts/scene3d-frame-evidence.mts";

function measured(n: number) {
  const intervals: number[] = Array.from({length: n}, (_, i) => i % 20 === 0 ? 20 : 16);
  const stats = { backend: "webgpu", width: 640, height: 360, pixelRatio: 1, pendingResources: 0, failedResources: 0 };
  const timing = { frames: n, completed: n, stats, ...framePercentiles(intervals),
    p95Budget: frameBudget("scene_p95"), p99Budget: frameBudget("scene_p99") };
  return { intervals, timing };
}

test("the hardware verifier recomputes nearest-rank percentiles from raw frame intervals", () => {
  const { intervals, timing } = measured(360);
  assert.deepEqual(framePercentiles(intervals), { p50: 16, p95: 16, p99: 20, max: 20 });
  checkFrameWindow(timing, intervals, "webgpu");
  assert.equal(intervals[0], 20, "source samples retain chronological order");
  for (const fixup of [{ p99: 16 }, { max: 30 }, { completed: 359 }, { p95Budget: 1000 }]) {
    assert.throws(() => checkFrameWindow({ ...timing, ...fixup }, intervals, "webgpu"));
  }
  assert.throws(() => checkFrameWindow(timing, intervals.slice(1), "webgpu"));
  assert.throws(() => checkFrameWindow(timing, intervals, "webgl"));
  for (const edit of [{ pixelRatio: 0.5 }, { width: 320 }, { pendingResources: 1 }, { failedResources: 1 }, { fallbackReason: "lost" }]) {
    assert.throws(() => checkFrameWindow({ ...timing, stats: { ...timing.stats, ...edit } }, intervals, "webgpu"));
  }
});

test("frame proof rejects invalid samples and enforces both budgets independently", () => {
  const { intervals, timing } = measured(360);
  for (const value of [0, -1, NaN, Infinity]) assert.throws(() => framePercentiles([value, 1]));
  assert.throws(() => framePercentiles([]));
  for (const [count, expected] of [[4, /p99/], [19, /p95/]] as const) {
    const data = intervals.slice();
    data.fill(1000, 0, count);
    assert.throws(() => checkFrameWindow({ ...timing, ...framePercentiles(data) }, data, "webgpu"), expected);
  }
});

test("fallback renderer labels cannot qualify for a hardware run", () => {
  for (const name of ["ANGLE (SwiftShader Device)", "llvmpipe", "lavapipe", "Microsoft Basic Render Driver", "D3D11 WARP"]) {
    assert.match(name, softwareAdapter);
  }
  assert.doesNotMatch("NVIDIA GeForce RTX", softwareAdapter);
});
