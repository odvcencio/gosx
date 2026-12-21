import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import ts from "../runtime/node_modules/typescript/lib/typescript.js";
import {
  attachRenderGraphTelemetry,
  compileRenderGraphInput,
  WebGPUFrameGraph,
} from "../runtime/scene3d/webgpu-frame-graph.mts";

const repoRoot: string = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function loadRenderGraphApi(): any {
  const rel: string = "client/runtime/scene3d/rendergraph-wgpu.ts";
  const source: string = fs.readFileSync(path.join(repoRoot, rel), "utf8");
  const output: ts.TranspileOutput = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    reportDiagnostics: true,
    fileName: rel,
  });
  assert.equal((output.diagnostics ?? []).length, 0, "classic RenderGraph transpiles cleanly");
  const context: any = vm.createContext({ window: {} });
  vm.runInContext(output.outputText, context, { filename: rel });
  return context.window.__gosx_scene3d_rendergraph_wgpu_api;
}

function makeGraphInput(): any {
  return {
    targets: [
      { name: "first", format: "rgba8unorm", width: 8, height: 8 },
      { name: "second", format: "rgba8unorm", width: 8, height: 8 },
      { name: "unused", format: "rgba8unorm", width: 8, height: 8 },
    ],
    passes: [
      { name: "first-pass", edges: [{ target: "first", access: "write" }] },
      { name: "second-pass", dependsOn: ["first-pass"], edges: [{ target: "second", access: "write" }] },
      { name: "dead-pass", edges: [{ target: "unused", access: "write" }] },
    ],
    outputs: ["first", "second"],
  };
}

test("classic RenderGraph keeps its API and reports pass, lifetime, aliasing, and telemetry data", (): void => {
  const api: any = loadRenderGraphApi();
  assert.deepEqual(Object.keys(api).sort(), ["compile", "createExecutor", "validateAcyclicOrder"]);
  const plan: any = api.compile(makeGraphInput(), 8, 8);
  assert.deepEqual(Array.from(plan.orderedPasses, (item: any): string => item.pass.name), ["first-pass", "second-pass"]);
  assert.deepEqual(JSON.parse(JSON.stringify(plan.prunedPasses)), ["dead-pass"]);
  assert.equal(plan.lifetimes.length, 2);
  assert.equal(plan.aliasedSlots.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(plan.telemetry)), {
    passCount: 2,
    culledPassCount: 1,
    resourceCount: 2,
    logicalBytes: 512,
    allocatedBytes: 256,
    aliasedBytesSaved: 256,
    peakBytesWithoutAliasing: 512,
    peakBytesWithAliasing: 256,
    savedBytes: 256,
    allocationCount: 1,
  });

  const executor: any = api.createExecutor({ createTexture(): never { throw new Error("no textures expected"); } }, api.compile({
    targets: [],
    passes: [{ name: "side-effect", kind: "compute", sideEffect: true }],
  }));
  const report: any = executor.execute({
    beginComputePass(): any { return { end(): void {} }; },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(report.executedPasses)), ["side-effect"]);
  assert.equal(report.telemetry.passCount, 1);
  executor.dispose();
});

test("frame graph bridge shares classic culling and aliasing semantics and attaches its telemetry", (): void => {
  const api: any = loadRenderGraphApi();
  const input: any = makeGraphInput();
  const classic: any = api.compile(input, 8, 8);
  const bridged: any = compileRenderGraphInput(input, api.compile);
  assert.deepEqual(Array.from(bridged.orderedPasses, (item: any): string => item.pass.name),
    Array.from(classic.orderedPasses, (item: any): string => item.pass.name));
  assert.deepEqual(JSON.parse(JSON.stringify(bridged.prunedPasses)), JSON.parse(JSON.stringify(classic.prunedPasses)));
  assert.deepEqual(Array.from(bridged.lifetimes, (item: any): [string, number, number, number] =>
    [item.name, item.firstPass, item.lastPass, item.aliasedSlot]),
  Array.from(classic.lifetimes, (item: any): [string, number, number, number] =>
    [item.name, item.firstPass, item.lastPass, item.aliasedSlot]));
  assert.deepEqual(JSON.parse(JSON.stringify(bridged.aliasedSlots)), JSON.parse(JSON.stringify(classic.aliasedSlots)));

  const graph: any = new WebGPUFrameGraph();
  graph
    .registerResource({ name: "first", kind: "texture", byteSize: 256 })
    .registerResource({ name: "second", kind: "texture", byteSize: 256 })
    .registerResource({ name: "unused", kind: "texture", byteSize: 256 });
  graph
    .registerPass({ name: "first-pass", writes: ["first"] })
    .registerPass({ name: "second-pass", writes: ["second"], dependsOn: ["first-pass"] })
    .registerPass({ name: "dead-pass", writes: ["unused"] });
  const framePlan: any = graph.compile({ outputs: ["first", "second"] });
  const attached: any = attachRenderGraphTelemetry(framePlan, bridged);
  assert.deepEqual(JSON.parse(JSON.stringify(attached.telemetry)), JSON.parse(JSON.stringify(bridged.telemetry)));
  assert.deepEqual(JSON.parse(JSON.stringify(attached.renderGraphTelemetry)), JSON.parse(JSON.stringify(bridged.telemetry)));
  assert.deepEqual(attached.culledPasses, ["dead-pass"]);
});

test("bridge resolves the browser runtime compiler or accepts an injected compiler", (): void => {
  const api: any = loadRenderGraphApi();
  const previousWindow: any = (globalThis as any).window;
  try {
    (globalThis as any).window = { __gosx_scene3d_rendergraph_wgpu_api: api };
    assert.deepEqual(JSON.parse(JSON.stringify(compileRenderGraphInput(makeGraphInput()).prunedPasses)), ["dead-pass"]);
  } finally {
    if (previousWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = previousWindow;
  }
  assert.throws((): any => compileRenderGraphInput({}), /compiler is unavailable/);
  assert.equal(compileRenderGraphInput({ value: 1 }, (input: any): any => input).value, 1);
});

test("telemetry adapter preserves frame-graph telemetry when no RenderGraph data is supplied", (): void => {
  const graph: any = new WebGPUFrameGraph();
  graph.registerResource({ name: "buffer", kind: "buffer", byteSize: 12 });
  graph.registerPass({ name: "write", writes: ["buffer"] });
  const plan: any = graph.compile({ outputs: ["buffer"] });
  const attached: any = attachRenderGraphTelemetry(plan, {});
  assert.deepEqual(attached.renderGraphTelemetry, plan.telemetry);
});
