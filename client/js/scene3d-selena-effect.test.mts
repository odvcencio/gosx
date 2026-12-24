import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createBeautyShaderManifest } from "../../scripts/scene3d-beauty-showcase-proof.mts";
import {
  SELENA_CURL_PARTICLES_COMPUTE_WGSL,
  SELENA_CURL_PARTICLES_RENDER_WGSL,
  SELENA_POST_BLOOM_WGSL,
  SELENA_POST_CINEMATIC_WGSL,
  createSelenaEffectController,
  createSelenaPostChainController,
} from "../runtime/scene3d/selena-effect-wgpu.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

type MockBuffer = { label: string; size: number; destroyed: number; destroy(): void };
type MockTexture = { label: string; view: { textureLabel: string }; destroyed: number; createView(): { textureLabel: string }; destroy(): void };
type MockWrite = { buffer: MockBuffer; offset: number; data: Float32Array };
type MockRenderPass = {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  draw(vertexCount: number, instanceCount?: number): void;
  end(): void;
};
type MockComputePass = {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  end(): void;
};

function makeDevice() {
  const state = {
    buffers: [] as MockBuffer[],
    textures: [] as MockTexture[],
    writes: [] as MockWrite[],
    bindGroups: [] as { label?: string; entries: readonly { binding: number; resource: unknown }[] }[],
    computePipelines: [] as unknown[],
    renderPipelines: [] as unknown[],
    shaderModules: [] as { code: string }[],
    dispatches: [] as [number, number | undefined, number | undefined][],
    computePasses: 0,
    renderPasses: [] as { descriptor: { label?: string; colorAttachments: readonly unknown[] }; draws: [number, number | undefined][] }[],
    nextId: 0,
  };
  const device = checkGPUBindings({
    queue: {
      writeBuffer(buffer: MockBuffer, offset: number, data: Float32Array): void {
        state.writes.push({ buffer, offset, data: new Float32Array(data) });
      },
    },
    createBuffer(descriptor: { label: string; size: number }): MockBuffer {
      const buffer: MockBuffer = { label: descriptor.label, size: descriptor.size, destroyed: 0, destroy(): void { buffer.destroyed++; } };
      state.buffers.push(buffer);
      return buffer;
    },
    createTexture(descriptor: { label: string }): MockTexture {
      const texture: MockTexture = { label: descriptor.label, view: { textureLabel: descriptor.label }, destroyed: 0, createView(): { textureLabel: string } { return texture.view; }, destroy(): void { texture.destroyed++; } };
      state.textures.push(texture);
      return texture;
    },
    createShaderModule(descriptor: { code: string }): { code: string } {
      const module = { code: descriptor.code };
      state.shaderModules.push(module);
      return module;
    },
    createComputePipeline(): { getBindGroupLayout(index: number): { index: number } } {
      const pipeline = { getBindGroupLayout: (index: number) => ({ index }) };
      state.computePipelines.push(pipeline);
      return pipeline;
    },
    createRenderPipeline(): { getBindGroupLayout(index: number): { index: number } } {
      const pipeline = { getBindGroupLayout: (index: number) => ({ index }) };
      state.renderPipelines.push(pipeline);
      return pipeline;
    },
    createSampler(): object { return {}; },
    createBindGroup(descriptor: { label?: string; entries: readonly { binding: number; resource: unknown }[] }): { entries: readonly { binding: number; resource: unknown }[] } {
      const group = { label: descriptor.label, entries: descriptor.entries };
      state.bindGroups.push(group);
      return group;
    },
  });
  const encoder = {
    beginComputePass(): MockComputePass {
      state.computePasses++;
      return {
        setPipeline(): void {},
        setBindGroup(): void {},
        dispatchWorkgroups(x: number, y?: number, z?: number): void { state.dispatches.push([x, y, z]); },
        end(): void {},
      };
    },
    beginRenderPass(descriptor: { colorAttachments: readonly unknown[] }): MockRenderPass {
      const record = { descriptor, draws: [] as [number, number | undefined][] };
      state.renderPasses.push(record);
      return {
        setPipeline(): void {},
        setBindGroup(): void {},
        draw(vertexCount: number, instanceCount?: number): void { record.draws.push([vertexCount, instanceCount]); },
        end(): void {},
      };
    },
  };
  return { device: device as object, state, encoder };
}

test("Selena particle controller swaps buffers, patches uniforms, and records compute/render work", () => {
  const mock = makeDevice();
  const effect = createSelenaEffectController(mock.device, { particleCount: 130 });
  assert.equal(effect.currentBufferIndex, 0);
  const uniformBuffer = effect.uniformBuffer as MockBuffer;
  const writeStart = mock.state.writes.length;
  effect.setParam("attractorStrength", 1.75);
  const patch = mock.state.writes.slice(writeStart).at(-1);
  assert.ok(patch);
  assert.equal(patch!.buffer, uniformBuffer);
  assert.equal(patch!.offset, 12);
  assert.deepEqual([...patch!.data], [1.75]);
  effect.setParam("attractor", [2, 3, 4]);
  assert.deepEqual([...mock.state.writes.at(-1)!.data], [2, 3, 4, 0]);

  effect.step(mock.encoder, 0.016);
  assert.equal(effect.currentBufferIndex, 1);
  effect.step(mock.encoder, 0.02);
  assert.equal(effect.currentBufferIndex, 0);
  assert.deepEqual(mock.state.dispatches, [[3, 1, 1], [3, 1, 1]]);
  assert.equal(mock.state.computePasses, 2);

  const drawPass = {
    setPipeline(): void {},
    setBindGroup(): void {},
    drawCalls: [] as [number, number | undefined][],
    draw(vertexCount: number, instanceCount?: number): void { this.drawCalls.push([vertexCount, instanceCount]); },
    end(): void {},
  };
  effect.draw(drawPass);
  assert.deepEqual(drawPass.drawCalls, [[6, 130]]);
  assert.match(mock.state.shaderModules[0]!.code, /curlField/);
  assert.match(mock.state.shaderModules[1]!.code, /particleFragment/);

  effect.dispose();
  effect.dispose();
  assert.deepEqual(mock.state.buffers.map((buffer) => buffer.destroyed), [1, 1, 1]);
});

test("Selena post chain writes every pass into alternating targets and returns the last target", () => {
  const mock = makeDevice();
  const sourceView = { source: "scene-color" };
  const depthView = { source: "scene-depth" };
  const post = createSelenaPostChainController(mock.device, {
    width: 640,
    height: 360,
    passes: [
      { params: { bloomStrength: 0.7 } },
      { params: { exposure: 1.1 } },
      { params: { grainStrength: 0.02 } },
    ],
  });
  const uniformBuffer = mock.state.buffers.find((buffer) => buffer.label.endsWith("pass-1-uniforms"));
  assert.ok(uniformBuffer);
  const writeStart = mock.state.writes.length;
  post.setPassParam(1, "exposure", 1.4);
  const patch = mock.state.writes.slice(writeStart).at(-1);
  assert.ok(patch);
  assert.equal(patch!.buffer, uniformBuffer);
  assert.equal(patch!.offset, 28);
  assert.ok(Math.abs(patch!.data[0]! - 1.4) < 1e-6);

  const result = post.draw(mock.encoder, sourceView as never, depthView as never);
  // Only the first pass keeps the default bloom strength above 0 here.
  const chainPasses = mock.state.renderPasses.filter((pass) => pass.descriptor.label !== "selena-bloom");
  assert.equal(chainPasses.length, 3);
  const attachments = chainPasses.map((pass) => pass.descriptor.colorAttachments[0] as { view: unknown });
  assert.equal(attachments[0]!.view, mock.state.textures[0]!.view);
  assert.equal(attachments[1]!.view, mock.state.textures[1]!.view);
  assert.equal(attachments[2]!.view, mock.state.textures[0]!.view);
  assert.equal(post.outputIndex, 0);
  assert.equal(result, mock.state.textures[0]!.view);
  assert.equal(post.outputView, result);
  assert.deepEqual(chainPasses.map((pass) => pass.draws), [[[3, 1]], [[3, 1]], [[3, 1]]]);
  const postGroups = mock.state.bindGroups.filter((group) => group.label !== "selena-bloom-bind-group");
  assert.equal(postGroups[0]!.entries[0]!.resource, sourceView);
  assert.equal(postGroups[0]!.entries[1]!.resource, depthView);
  assert.equal(postGroups[1]!.entries[0]!.resource, mock.state.textures[0]!.view);
  assert.equal(postGroups[2]!.entries[0]!.resource, mock.state.textures[1]!.view);

  post.dispose();
  post.dispose();
  // Two ping targets, the fallback depth, and the glow and streak levels.
  assert.equal(mock.state.textures.filter((texture) => !texture.label.startsWith("selena-bloom-")).length, 3);
  assert.ok(mock.state.textures.every((texture) => texture.destroyed === 1));
  assert.deepEqual(mock.state.buffers.map((buffer) => buffer.destroyed), [1, 1, 1]);
});

const nagaBin = (() => {
  for (const candidate of [process.env.NAGA_BIN, path.join(os.homedir(), ".cargo", "bin", "naga"), "naga"]) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
      return candidate;
    } catch {
      // Continue probing optional developer-tool locations.
    }
  }
  return undefined;
})();

test("Naga accepts every standalone beauty shader and vertex module", { skip: !nagaBin }, () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "selena-wgsl-"));
  try {
    const shaders = createBeautyShaderManifest().flatMap((shader) => {
      const modules = [{ label: shader.label, code: shader.code }];
      if (shader.vertexCode && shader.vertexCode !== shader.code) {
        modules.push({ label: `${shader.label}-vertex`, code: shader.vertexCode });
      }
      return modules;
    });
    shaders.forEach((shader, index) => {
      const filename = path.join(directory, `shader-${index}.wgsl`);
      fs.writeFileSync(filename, shader.code, "utf8");
      execFileSync(nagaBin!, [filename], { stdio: ["ignore", "pipe", "pipe"] });
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// What one 640x360 pass with bloom encodes. The glow writes each texture going
// down and all but the smallest again going up. The streak has one first level,
// and two coarser ones twice over (thin and soft), of which one of each is added up.
test("Selena bloom is shared by the passes of a chain and costs nothing at strength 0", () => {
  const off = makeDevice();
  const dark = createSelenaPostChainController(off.device, { width: 640, height: 360, passes: [{ params: { bloomStrength: 0 } }] });
  dark.draw(off.encoder, { source: "scene-color" } as never);
  assert.equal(off.state.renderPasses.length, 1);
  assert.ok(!off.state.textures.some((texture) => texture.label.startsWith("selena-bloom-")));
  assert.equal(dark.stats.textureBytes, 640 * 360 * 8);

  const on = makeDevice();
  const post = createSelenaPostChainController(on.device, { width: 640, height: 360, passCount: 2 });
  post.draw(on.encoder, { source: "scene-color" } as never);
  const names = on.state.textures.map((texture) => texture.label).filter((label) => label.startsWith("selena-bloom-"));
  assert.deepEqual(names, [0, 1, 2, 3, 4].map((level) => `selena-bloom-glow-${level}`).concat([0, 1, 2].map((level) => `selena-bloom-streak-${level}`), [0, 1].map((level) => `selena-bloom-streak-soft-${level}`)));
  const bloom = on.state.renderPasses.filter((pass) => pass.descriptor.label === "selena-bloom");
  assert.equal(bloom.length, 2 * (2 * 5 - 1 + 7));
  // Sizes in texels: the glow; the streak's thin levels; its soft levels.
  const texels = [[320, 180], [160, 90], [80, 45], [40, 23], [20, 12], [80, 180], [20, 90], [5, 45], [20, 46], [5, 12]]
    .reduce((sum, [width, height]) => sum + width! * height!, 0);
  assert.equal(post.stats.textureBytes, (2 * 640 * 360 + texels) * 8);
});

test("Selena default passes share the default bloom strength, listed passes keep theirs", () => {
  const strengths = (desc: Parameters<typeof createSelenaPostChainController>[1]): number[] => {
    const mock = makeDevice();
    createSelenaPostChainController(mock.device, desc);
    return mock.state.writes.filter((write) => (write.buffer as MockBuffer).label.endsWith("-uniforms"))
      .map((write) => Math.round(write.data[3]! * 1e4) / 1e4);
  };
  assert.deepEqual(strengths({ width: 64, height: 64, passCount: 1 }), [0.55]);
  assert.deepEqual(strengths({ width: 64, height: 64, passCount: 4 }), [0.1375, 0.1375, 0.1375, 0.1375]);
  assert.deepEqual(strengths({ width: 64, height: 64, passes: [{}, { params: { bloomStrength: 0.8 } }] }), [0.55, 0.8]);
});

test("effect shaders use the intended kernels without reserved identifier words", () => {
  for (const source of [SELENA_CURL_PARTICLES_COMPUTE_WGSL, SELENA_CURL_PARTICLES_RENDER_WGSL, SELENA_POST_BLOOM_WGSL, SELENA_POST_CINEMATIC_WGSL]) {
    assert.doesNotMatch(source, /\b(?:target|meta|ref|filter|sample)\b/);
  }
  assert.match(SELENA_POST_CINEMATIC_WGSL, /bloomStrength/);
  assert.match(SELENA_POST_CINEMATIC_WGSL, /glowTopLeft/);
  assert.match(SELENA_POST_CINEMATIC_WGSL, /warmHalation/);
  assert.match(SELENA_POST_CINEMATIC_WGSL, /anamorphicStreak/);
  assert.match(SELENA_POST_CINEMATIC_WGSL, /interleavedGradientNoise/);
  assert.match(SELENA_POST_CINEMATIC_WGSL, /grainStrength/);
  assert.match(SELENA_POST_CINEMATIC_WGSL, /agxCurve/);
});
