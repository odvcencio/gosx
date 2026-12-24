// The Selena particle effect, post chain and frame graph, driven through the
// renderer's lazy-feature hooks with the real controllers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import * as wgpu from "../runtime/scene3d/selena-effect-wgpu.mts";
import * as flagship from "../runtime/scene3d/flagship-pipeline.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const { readWebGPULazyDispatchSource } = createRequire(import.meta.url)("./scene3d-lazy-dispatch-source.ts");
const strip = (createRequire(import.meta.url)("node:module") as any).stripTypeScriptTypes;
const source = (name: string): string => strip(
  fs.readFileSync(new URL(`../runtime/scene3d/${name}`, import.meta.url), "utf8"), { mode: "strip" },
).replace(/^import\b[\s\S]*?;\s*$/gm, "");

// load evaluates the two bridges and the dispatch hooks in one page context.
function load(): any {
  const context: any = vm.createContext({ window: {}, ...wgpu, ...flagship, console });
  for (const name of ["selena-effect-bridge.ts", "flagship-pipeline-bridge.ts"]) {
    vm.runInContext(source(name), context, { filename: name });
  }
  vm.runInContext(strip(readWebGPULazyDispatchSource(), { mode: "strip" }), context, { filename: "lazy-dispatch.ts" });
  return context;
}

function harness() {
  const log: string[] = [];
  const textures: any[] = [], buffers: any[] = [], passes: any[] = [], pipelines: any[] = [], copies: any[] = [], writes: any[] = [];
  const resource = (list: any[], descriptor: any) => {
    const item: any = { descriptor, destroyed: 0, destroy() { item.destroyed++; } };
    item.view = { label: descriptor.label };
    item.createView = () => item.view;
    list.push(item);
    log.push("create");
    return item;
  };
  const pipeline = (descriptor: any) => {
    const item = { descriptor, getBindGroupLayout: (index: number) => ({ index }) };
    pipelines.push(item);
    log.push("create");
    return item;
  };
  const device = checkGPUBindings({
    queue: { writeBuffer(_buffer: any, offset: number, data: Float32Array) { writes.push({ offset, data: Float32Array.from(data) }); } },
    createBuffer: (descriptor: any) => resource(buffers, descriptor),
    createTexture: (descriptor: any) => resource(textures, descriptor),
    createShaderModule: (descriptor: any) => { log.push("create"); return { code: descriptor.code }; },
    createComputePipeline: pipeline,
    createRenderPipeline: pipeline,
    createSampler: () => ({}),
    createBindGroup: (descriptor: any) => { log.push("create"); return { entries: descriptor.entries }; },
  });
  const passEncoder = (record: any) => ({
    setPipeline(p: any) { record.pipeline = p; }, setBindGroup() {},
    draw(vertices: number, instances?: number) { record.draws.push([vertices, instances]); log.push("draw"); },
    dispatchWorkgroups(x: number) { record.draws.push([x]); log.push("dispatch"); },
    end() {},
  });
  const begin = (kind: string, descriptor: any) => {
    const record = { kind, label: descriptor?.label, descriptor, draws: [] as any[], pipeline: null as any };
    passes.push(record);
    log.push("pass");
    return passEncoder(record);
  };
  const encoder = { beginRenderPass: (d: any) => begin("render", d), beginComputePass: (d: any) => begin("compute", d) };
  const hdr = { label: "hdr" }, depth = { label: "depth" };
  const owner: any = {
    device,
    uniformState: { _frameUniformF: new Float32Array(64), scratchViewMatrix: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]) },
    postProcessor: { copySceneColor(_e: any, input: any, output: any) { copies.push({ input, output }); log.push("copy"); } },
  };
  return { log, textures, buffers, passes, pipelines, copies, writes, device, encoder, hdr, depth, owner };
}

let clock = 0;
// frame runs one frame through the hooks, in the order the renderer calls them.
function frame(api: any, h: any, environment: any, width = 64, height = 48): any {
  clock += 1 / 60;
  const bundle = { environment };
  const f = {
    bundle, width, height, scaledW: width, scaledH: height, time: clock, deltaSeconds: 1 / 60,
    viewProj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    depthView: h.depth, samples: 1, usePostProcessing: true, targetFormat: "rgba16float",
    postTarget: { colorView: h.hdr, depthView: h.depth },
  };
  api.wgpuLazyPreFrame(h.owner, h.encoder, bundle, f);
  const main = h.encoder.beginRenderPass({ label: "main" });
  api.wgpuLazyMainPass(h.owner, main, f, { colorFormats: ["rgba16float"], depthFormat: "depth24plus", sampleCount: 4 });
  api.wgpuLazyParticlePass(h.owner, main, f, { colorFormats: ["rgba16float"], depthFormat: "depth24plus", sampleCount: 4 });
  return api.wgpuLazyPostFrame(h.owner, h.encoder, f);
}

const effect = { enabled: true, particleCount: 130 };
const chain = { enabled: true, passCount: 3 };
const live = (h: any) => h.textures.filter((t: any) => !t.destroyed);

test("particles step once per frame and draw in the main pass behind a depth test", () => {
  const api = load(), h = harness();
  frame(api, h, { selenaEffect: effect });
  const main = h.passes.find((p: any) => p.label === "main");
  assert.deepEqual(main.draws, [[6, 130]]);
  const descriptor = main.pipeline.descriptor;
  assert.equal(descriptor.depthStencil.depthCompare, "less-equal");
  assert.equal(descriptor.depthStencil.depthWriteEnabled, false);
  assert.equal(descriptor.multisample.count, 4);
  assert.equal(h.passes.filter((p: any) => p.kind === "compute").length, 1);
  assert.deepEqual(h.copies, []);
});

test("the post chain result is written back into the scene image, every pass feeding the next", () => {
  const api = load(), h = harness();
  const out = frame(api, h, { selenaPostChain: chain });
  const passes = h.passes.filter((p: any) => String(p.label).includes("selena-cinematic-post"));
  assert.equal(passes.length, 3);
  assert.equal(out, h.hdr);
  assert.equal(h.copies.length, 1);
  assert.equal(h.copies[0].input, passes[2].descriptor.colorAttachments[0].view);
  assert.equal(h.copies[0].output, h.hdr);
});

test("the frame graph reuses the scene image, so the chain holds fewer textures", () => {
  const plain = load(), a = harness();
  frame(plain, a, { selenaPostChain: { enabled: true, passCount: 4 } });
  const graph = load(), b = harness();
  const out = frame(graph, b, { selenaPostChain: { enabled: true, passCount: 4 }, frameGraph: { enabled: true } });
  // The bloom's small textures are the same with and without the graph.
  const colour = (h: any) => live(h).filter((t: any) => t.descriptor.format === "rgba16float" && !t.descriptor.label.startsWith("selena-bloom-")).length;
  assert.equal(colour(a), 2);
  assert.equal(colour(b), 1);
  assert.equal(out, b.hdr);
  assert.equal(b.copies.length, 0, "an even chain ends in the scene image itself");
  const passes = b.passes.filter((p: any) => String(p.label).includes("selena-cinematic-post"));
  assert.equal(passes.length, 4);
  assert.equal(passes[3].descriptor.colorAttachments[0].view, b.hdr);
  const stats = graph.window.__gosx_scene3d_selena_effect_api.selenaPostChainStats(b.owner);
  assert.equal(stats.textureCount, 1);
  assert.equal(stats.textureCountWithoutGraph, 2);
  assert.equal(b.owner._gosxFrameGraphTelemetry.selenaPostChain.textureCount, 1);
});

test("settings that are off make no GPU calls, even with the chunk loaded", () => {
  const api = load(), h = harness();
  frame(api, h, {});
  const bare = h.log.splice(0);
  frame(api, h, { selenaEffect: { enabled: false }, selenaPostChain: false, frameGraph: { enabled: false } });
  assert.deepEqual(h.log, bare);
  assert.deepEqual(bare, ["pass"], "only the main pass itself");
});

test("nothing is created after the first frames, and resize, switching off and disposal free everything", () => {
  const api = load(), h = harness();
  const on = { selenaEffect: effect, selenaPostChain: chain, frameGraph: { enabled: true } };
  frame(api, h, on);
  frame(api, h, on);
  h.log.length = 0;
  for (let i = 0; i < 5; i++) frame(api, h, on);
  assert.equal(h.log.filter((entry) => entry === "create").length, 0);

  const before = live(h);
  for (let i = 0; i < 8; i++) frame(api, h, on, 96, 72);
  assert.ok(before.every((t: any) => t.destroyed === 1), "textures of the old size are freed");

  frame(api, h, {});
  assert.equal(live(h).length, 0);
  assert.equal(h.buffers.filter((b: any) => !b.destroyed).length, 0);

  frame(api, h, on);
  api.wgpuLazyDispose(h.owner);
  assert.equal(live(h).length, 0);
  assert.equal(h.buffers.filter((b: any) => !b.destroyed).length, 0);
});

test("particle settings reach the controller, and more particles draw more instances", () => {
  const api = load(), h = harness();
  frame(api, h, { selenaEffect: { enabled: true, particleCount: 10, center: { x: 2, y: 1 }, radius: 0.5 } });
  frame(api, h, { selenaEffect: { enabled: true, particleCount: 500, center: { x: 2, y: 1 }, radius: 0.5 } });
  const mains = h.passes.filter((p: any) => p.label === "main");
  assert.deepEqual(mains.map((p: any) => p.draws), [[[6, 10]], [[6, 500]]]);
  const seed = h.writes.find((w: any) => w.data.length === 80)!.data;
  for (let i = 0; i < 10; i++) {
    const at = i * 8;
    assert.ok(Math.hypot(seed[at] - 2, seed[at + 1] - 1, seed[at + 2]) <= 0.5 + 1e-5, "seeded inside the sphere");
  }
});

test("particles move at the same pace on slow and fast displays", () => {
  // Simulated seconds per real second, over one second of frames.
  const pace = (hz: number, speed: number): number => {
    const api = load(), h = harness();
    let simulated = 0;
    h.encoder.beginComputePass = () => {
      const dt = h.writes.filter((w: any) => w.data.length === 40).at(-1)!.data[0];
      return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() { simulated += dt; }, end() {} } as any;
    };
    for (let i = 0; i < hz; i++) {
      const environment = { selenaEffect: { enabled: true, speed } }, bundle = { environment };
      api.wgpuLazyPreFrame(h.owner, h.encoder, bundle, { bundle, time: (i + 1) / hz, deltaSeconds: 1 / hz, width: 8, height: 8 });
    }
    return simulated;
  };
  for (const speed of [1, 4, 10]) for (const hz of [30, 60, 144]) {
    assert.ok(Math.abs(pace(hz, speed) - speed) < speed * 0.01, `speed ${speed} at ${hz} Hz ran at ${pace(hz, speed)}`);
  }
});

test("Naga accepts the chain shader the controller compiles", { skip: !fs.existsSync(path.join(os.homedir(), ".cargo/bin/naga")) }, () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "selena-chain-")), "chain.wgsl");
  for (const code of [wgpu.SELENA_POST_CHAIN_WGSL, wgpu.SELENA_POST_BLOOM_WGSL]) {
    fs.writeFileSync(file, code);
    execFileSync(path.join(os.homedir(), ".cargo/bin/naga"), [file], { stdio: "pipe" });
  }
});

test("live changes to colour, centre, radius and size apply without rebuilding the particles", () => {
  const api = load(), h = harness();
  const base = { enabled: true, particleCount: 130, color: "#ff0000", center: { x: 0, y: 0, z: 0 }, radius: 1.5, particleSize: 0.05 };
  frame(api, h, { selenaEffect: base });
  const buffers = h.buffers.length;
  // Easing sends colours between two values as rgba() text.
  frame(api, h, { selenaEffect: { ...base, color: "rgba(255, 255, 0, 1.000)" } });
  const view = h.writes.filter((w: any) => w.offset === 48).at(-1);
  assert.deepEqual(Array.from(view.data.subarray(24, 27)), [1, 1, 0]);
  for (let i = 1; i <= 10; i++) {
    frame(api, h, { selenaEffect: { ...base, center: { x: i / 8, y: 0, z: 0 }, radius: 1.5 + i / 8, particleSize: 0.05 + i / 100 } });
  }
  assert.equal(h.buffers.length, buffers, "the particle system was rebuilt");
  const uniforms = h.writes.filter((w: any) => w.data.length === 40).at(-1).data;
  assert.equal(uniforms[4], 1.25);
  assert.ok(Math.abs(uniforms[8] - 3 / 2.75) < 1e-6);
  assert.ok(Math.abs(uniforms[11] - 0.15) < 1e-6);
  // A held simulation must still take a new size.
  frame(api, h, { selenaEffect: { ...base, speed: 0, particleSize: 0.5 } });
  assert.equal(h.writes.filter((w: any) => w.data.length === 8).at(-1).data[7], 0.5);
});
