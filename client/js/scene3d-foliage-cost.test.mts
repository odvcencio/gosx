import { createRequire } from "node:module";
// Deterministic foliage costs, driven through the renderer's Lazy hooks: passes,
// draws, GPU buffer bytes and bytes uploaded per frame, and nothing when off.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { checkGPUBindings } from "./webgpu-binding-check.mts";
const require = createRequire(import.meta.url);
const { readWebGPULazyDispatchSource } = require("./scene3d-lazy-dispatch-source.ts");

const problems: string[] = [];
const globals = globalThis as any;
globals.window = { __gosx: { reportIssue: (issue: any) => issues.push(issue) } };
const issues: any[] = [];
await import("../runtime/scene3d/foliage-bridge.ts");

const dispatch = stripTypeScriptTypes(readWebGPULazyDispatchSource());
const hooks = new Function(dispatch + "\nreturn { wgpuLazyPreFrame, wgpuLazyMainPass, wgpuLazyDispose };")();

function harness(limits?: Record<string, number>) {
  const count = { buffers: [] as any[], uploaded: 0, computePasses: 0, dispatches: [] as number[], draws: 0, pipelines: 0, targets: [] as any[] };
  const pipeline = () => { count.pipelines++; return { getBindGroupLayout: () => ({}) }; };
  const device = checkGPUBindings({
    limits,
    queue: { writeBuffer(_buffer: unknown, _offset: number, data: ArrayBufferView) { count.uploaded += data.byteLength; } },
    createBuffer(descriptor: any) { const buffer = { ...descriptor, destroyed: false, destroy() { this.destroyed = true; } }; count.buffers.push(buffer); return buffer; },
    createShaderModule: (descriptor: any) => descriptor,
    createComputePipeline: pipeline,
    createRenderPipeline(descriptor: any) { count.targets.push(descriptor); return pipeline(); },
    createBindGroup: (descriptor: any) => descriptor,
  }, (problem) => problems.push(problem));
  const encoder = {
    clearBuffer() {},
    beginComputePass() { count.computePasses++; return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups(x: number) { count.dispatches.push(x); }, end() {} }; },
  };
  const pass = { setPipeline() {}, setBindGroup() {}, drawIndirect() { count.draws++; } };
  const owner: any = { device, gpuRes: { frameUniformBuffer: {}, lightStorageBuffer: {}, fogUniformBuffer: {}, envUniformBuffer: {}, shadowUniformBuffer: {} } };
  const target = { colorFormats: ["rgba16float"], depthFormat: "depth24plus", sampleCount: 4 };
  let time = 0;
  const frame = (environment: any, extra: any = {}) => {
    time += 1 / 60;
    const bundle = { environment, meshObjects: extra.meshObjects || [] };
    const f = { bundle, time, dt: 1 / 60, viewProj: null };
    hooks.wgpuLazyPreFrame(owner, encoder, bundle, f);
    hooks.wgpuLazyMainPass(owner, pass, f, target);
  };
  return { count, owner, frame, target };
}

const bytes = (buffers: any[]) => buffers.reduce((sum, buffer) => sum + buffer.size, 0);

for (const bladeCount of [1_000, 100_000, 1_000_000]) {
  test(`foliage costs at ${bladeCount} blades`, () => {
    const h = harness();
    const environment = { foliage: { enabled: true, bladeCount } };
    h.frame(environment);
    const first = h.count.uploaded;
    h.count.uploaded = 0;
    h.frame(environment);
    h.frame(environment);
    assert.equal(h.count.computePasses, 3, "one compute pass per frame");
    assert.deepEqual(h.count.dispatches, Array(3).fill(Math.ceil(bladeCount / 64)));
    assert.equal(h.count.draws, 3, "one indirect draw per frame");
    assert.equal(h.count.pipelines, 2, "pipelines are built once");
    assert.equal(h.count.buffers.length, 5);
    assert.equal(bytes(h.count.buffers), bladeCount * 32 + 16 + 272 + 4096 + 16);
    assert.equal(first, 4096 + 16 + 272);
    assert.equal(h.count.uploaded, 2 * 272, "272 bytes per steady frame");
    assert.deepEqual(problems, []);
    hooks.wgpuLazyDispose(h.owner);
  });
}

test("foliage does no work when it is off", () => {
  const h = harness();
  for (const environment of [{}, { foliage: { enabled: false } }]) h.frame(environment);
  assert.deepEqual([h.count.buffers.length, h.count.uploaded, h.count.computePasses, h.count.draws, h.count.pipelines], [0, 0, 0, 0, 0]);
});

test("turning foliage off frees its buffers", () => {
  for (const off of [{ foliage: { enabled: false } }, {}]) {
    const h = harness();
    h.frame({ foliage: { enabled: true, bladeCount: 64 } });
    h.frame(off);
    assert.deepEqual(h.count.buffers.map((buffer) => buffer.destroyed), Array(5).fill(true));
    assert.equal(h.count.computePasses, 1);
  }
});
