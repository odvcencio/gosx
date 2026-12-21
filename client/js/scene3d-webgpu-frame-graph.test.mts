import test from "node:test";
import assert from "node:assert/strict";
import { WebGPUFrameGraph } from "../runtime/scene3d/webgpu-frame-graph.mts";

test("frame graph culls dead passes and schedules resource dependencies topologically", () => {
  const graph = new WebGPUFrameGraph();
  graph.registerResource({ name: "input", kind: "texture", byteSize: 64, external: true });
  graph.registerResource({ name: "intermediate", kind: "texture", byteSize: 64 });
  graph.registerResource({ name: "final", kind: "texture", byteSize: 64 });
  graph.registerResource({ name: "unused", kind: "buffer", byteSize: 8 });
  graph.registerPass({ name: "finish", reads: ["intermediate"], writes: ["final"] });
  graph.registerPass({ name: "dead-work", writes: ["unused"] });
  graph.registerPass({ name: "prepare", reads: ["input"], writes: ["intermediate"] });

  const plan = graph.compile({ outputs: ["final"] });
  assert.deepEqual(plan.order, ["prepare", "finish"]);
  assert.deepEqual(plan.culledPasses, ["dead-work"]);
  assert.equal(plan.telemetry.passCount, 2);
  assert.equal(plan.telemetry.culledPassCount, 1);
});

test("transient resources with disjoint lifetimes reuse allocation slots", () => {
  const graph = new WebGPUFrameGraph();
  graph.registerResource({ name: "first", kind: "texture", byteSize: 100, allocationClass: "rgba8" });
  graph.registerResource({ name: "second", kind: "texture", byteSize: 60, allocationClass: "rgba8" });
  graph.registerPass({ name: "first-pass", writes: ["first"] });
  graph.registerPass({ name: "second-pass", writes: ["second"], dependsOn: ["first-pass"] });

  const plan = graph.compile({ outputs: ["first", "second"] });
  assert.equal(plan.allocations.get("first")?.slot, plan.allocations.get("second")?.slot);
  assert.equal(plan.telemetry.logicalBytes, 160);
  assert.equal(plan.telemetry.allocatedBytes, 100);
  assert.equal(plan.telemetry.aliasedBytesSaved, 60);
});

test("dependency cycles are rejected", () => {
  const graph = new WebGPUFrameGraph();
  graph.registerResource({ name: "a", kind: "buffer", byteSize: 4 });
  graph.registerResource({ name: "b", kind: "buffer", byteSize: 4 });
  graph.registerPass({ name: "pass-a", reads: ["b"], writes: ["a"] });
  graph.registerPass({ name: "pass-b", reads: ["a"], writes: ["b"] });

  assert.throws(() => graph.compile({ outputs: ["a"] }), /dependency cycle/);
});

test("frame telemetry reports retained pass and memory totals", () => {
  const graph = new WebGPUFrameGraph();
  graph.registerResource({ name: "large", kind: "buffer", byteSize: 32 });
  graph.registerResource({ name: "small", kind: "buffer", byteSize: 16 });
  graph.registerResource({ name: "unused", kind: "texture", byteSize: 128 });
  graph.registerPass({ name: "large-pass", writes: ["large"] });
  graph.registerPass({ name: "small-pass", writes: ["small"], dependsOn: ["large-pass"] });
  graph.registerPass({ name: "unused-pass", writes: ["unused"] });

  const { telemetry } = graph.compile({ outputs: ["large", "small"] });
  assert.deepEqual(telemetry, {
    passCount: 2,
    culledPassCount: 1,
    resourceCount: 2,
    logicalBytes: 48,
    allocatedBytes: 32,
    aliasedBytesSaved: 16,
    peakBytesWithoutAliasing: 48,
    peakBytesWithAliasing: 32,
    savedBytes: 16,
    allocationCount: 1,
  });
});
