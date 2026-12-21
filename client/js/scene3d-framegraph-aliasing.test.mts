import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";
import { WebGPUFrameGraph } from "../runtime/scene3d/webgpu-frame-graph.mts";

interface ClassicPlan {
  readonly orderedPasses: readonly { readonly pass: { readonly name: string } }[];
  readonly prunedPasses: readonly string[];
  readonly peakBytesWithoutAliasing: number;
  readonly peakBytesWithAliasing: number;
  readonly savedBytes: number;
}

interface PassContext {
  readonly passEncoder: {
    setPipeline(pipeline: object): void;
    draw(vertexCount: number): void;
  };
}

interface BundleHandler {
  readonly pipeline: object;
  readonly layout: object;
  readonly revision: string | number;
  readonly encode: (context: PassContext) => void;
}

interface ExecutionReport {
  readonly executedPasses: readonly string[];
  readonly passCount: number;
}

interface Executor {
  execute(encoder: unknown, frameContext?: { bundleHandlers?: Record<string, BundleHandler> }): ExecutionReport;
  dispose(): void;
}

interface RenderGraphAPI {
  compile(input: unknown): ClassicPlan;
  createExecutor(device: unknown, plan: ClassicPlan): Executor;
}

function loadRenderGraphAPI(): RenderGraphAPI {
  const source = readFileSync(new URL("../runtime/scene3d/rendergraph-wgpu.ts", import.meta.url), "utf8");
  const javascript = ts.transpile(source, { target: ts.ScriptTarget.ES2022 });
  const scope: { window: { __gosx_scene3d_rendergraph_wgpu_api?: RenderGraphAPI } } = { window: {} };
  vm.runInNewContext(javascript, scope);
  const api = scope.window.__gosx_scene3d_rendergraph_wgpu_api;
  assert.ok(api, "the render graph runtime installs its API");
  return api!;
}

const renderGraph = loadRenderGraphAPI();

test("frame graph prunes dead work and reports exact backing-memory savings", () => {
  const graph = new WebGPUFrameGraph()
    .registerResource({ name: "first", kind: "buffer", byteSize: 10 })
    .registerResource({ name: "last", kind: "buffer", byteSize: 20 })
    .registerResource({ name: "dead", kind: "buffer", byteSize: 100 })
    .registerPass({ name: "write-first", writes: ["first"] })
    .registerPass({ name: "consume-first", reads: ["first"], sideEffect: true })
    .registerPass({ name: "write-last", writes: ["last"], dependsOn: ["consume-first"] })
    .registerPass({ name: "write-dead", writes: ["dead"] });
  const plan = graph.compile({ outputs: ["last"] });

  assert.deepEqual(plan.order, ["write-first", "consume-first", "write-last"]);
  assert.deepEqual(plan.culledPasses, ["write-dead"]);
  assert.equal(plan.telemetry.peakBytesWithoutAliasing, 30);
  assert.equal(plan.telemetry.peakBytesWithAliasing, 20);
  assert.equal(plan.telemetry.savedBytes, 10);
  assert.equal(plan.telemetry.allocationCount, 1);
});

test("classic render graph backward liveness and transient texture aliasing are reported", () => {
  const plan = renderGraph.compile({
    targets: [
      { name: "first", format: "rgba8unorm", width: 4, height: 4 },
      { name: "last", format: "rgba8unorm", width: 4, height: 4 },
      { name: "dead", format: "rgba8unorm", width: 4, height: 4 },
    ],
    passes: [
      { name: "write-first", edges: [{ target: "first", access: "write" }] },
      { name: "consume-first", edges: [{ target: "first", access: "read" }] },
      { name: "write-last", dependsOn: ["consume-first"], edges: [{ target: "last", access: "write" }] },
      { name: "write-dead", edges: [{ target: "dead", access: "write" }] },
    ],
    outputs: ["last"],
  });

  assert.deepEqual(Array.from(plan.orderedPasses, ({ pass }) => pass.name), ["write-first", "consume-first", "write-last"]);
  assert.deepEqual(Array.from(plan.prunedPasses), ["write-dead"]);
  assert.equal(plan.peakBytesWithoutAliasing, 128);
  assert.equal(plan.peakBytesWithAliasing, 64);
  assert.equal(plan.savedBytes, 64);
});

test("render bundles are reused by pipeline, layout, and revision with a steady-state report", () => {
  let bundleCreations = 0;
  let bundleEncodes = 0;
  let bundleExecutions = 0;
  let textureCreations = 0;
  const texture = {
    createView() { return {}; },
    destroy() {},
  };
  const device = {
    createTexture() { textureCreations++; return texture; },
    createRenderBundleEncoder() {
      bundleCreations++;
      return {
        setPipeline(_pipeline: object) {},
        draw(_vertexCount: number) {},
        finish() { return { id: bundleCreations }; },
      };
    },
  };
  const encoder = {
    beginRenderPass() {
      return {
        executeBundles(_bundles: readonly unknown[]) { bundleExecutions++; },
        end() {},
      };
    },
  };
  const pipeline = {};
  const layout = {};
  const makeHandler = (revision: number, bundlePipeline: object = pipeline, bundleLayout: object = layout): BundleHandler => ({
    pipeline: bundlePipeline,
    layout: bundleLayout,
    revision,
    encode(context) {
      bundleEncodes++;
      context.passEncoder.setPipeline(pipeline);
      context.passEncoder.draw(3);
    },
  });
  const plan = renderGraph.compile({
    targets: [{ name: "color", format: "rgba8unorm", width: 4, height: 4 }],
    passes: [{ name: "draw", edges: [{ target: "color", access: "write" }] }],
    outputs: ["color"],
  });
  const executor = renderGraph.createExecutor(device, plan);
  const first = executor.execute(encoder, { bundleHandlers: { draw: makeHandler(1) } });
  const second = executor.execute(encoder, { bundleHandlers: { draw: makeHandler(1) } });
  assert.equal(first, second, "steady-state execute reuses its report and pass arrays");
  assert.deepEqual(Array.from(second.executedPasses), ["draw"]);
  assert.equal(bundleCreations, 1);
  assert.equal(bundleEncodes, 1);
  assert.equal(bundleExecutions, 2);
  assert.equal(textureCreations, 1, "steady-state execution does not allocate new textures");

  executor.execute(encoder, { bundleHandlers: { draw: makeHandler(2) } });
  assert.equal(bundleCreations, 2, "a revision change invalidates the cached bundle");
  executor.execute(encoder, { bundleHandlers: { draw: makeHandler(2, {}) } });
  assert.equal(bundleCreations, 3, "a pipeline identity change invalidates the cached bundle");
  executor.execute(encoder, { bundleHandlers: { draw: makeHandler(2, pipeline, {}) } });
  assert.equal(bundleCreations, 4, "a layout identity change invalidates the cached bundle");
  assert.equal(bundleEncodes, 4);
  executor.dispose();
});

export {};
