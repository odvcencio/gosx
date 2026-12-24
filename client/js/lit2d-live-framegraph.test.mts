import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Lit2DFrame } from "../runtime/lit2d/wire-decode.mts";
import { LIT2D_MVP_WGSL, Lit2DWebGPURenderer } from "../runtime/lit2d/renderer-wgpu.mts";
import { LitQualityController } from "../runtime/lit2d/quality-controller.mts";
import { checkGPUBindings } from "./webgpu-binding-check.mts";

const frameBytes = readFileSync(new URL("../../render/lit2d/testdata/frame-v1.bin", import.meta.url));

function mockGPU() {
  const bindGroups: { entries: { binding: number; resource: unknown }[] }[] = [];
  const textures: { label?: string; destroyed: boolean }[] = [];
  const writes: { texture: unknown; bytes: number }[] = [];
  const buffers: { label?: string; destroyed: boolean }[] = [];
  const draws: number[] = [];
  const device = checkGPUBindings({
    features: new Set<string>(), limits: { maxTextureDimension2D: 2048, maxSampledTexturesPerShaderStage: 8 },
    lost: new Promise<{ message: string }>(() => {}),
    queue: {
      writeTexture(destination: { texture: unknown }, data: Uint8Array) { writes.push({ texture: destination.texture, bytes: data.byteLength }); },
      writeBuffer() {}, submit() {},
    },
    createTexture(descriptor: { label?: string }) {
      const rec = { label: descriptor.label, destroyed: false };
      textures.push(rec);
      return { createView() { return { label: descriptor.label }; }, destroy() { rec.destroyed = true; } };
    },
    createBuffer(descriptor: { label?: string; size: number }) {
      const rec = { label: descriptor.label, destroyed: false };
      buffers.push(rec);
      return { ...rec, async mapAsync() {}, getMappedRange() { return new ArrayBuffer(descriptor.size); }, unmap() {}, destroy() { rec.destroyed = true; } };
    },
    createSampler() { return {}; }, createShaderModule() { return {}; },
    async createRenderPipelineAsync() { return { getBindGroupLayout() { return {}; } }; },
    createBindGroupLayout() { return {}; }, createPipelineLayout() { return {}; },
    createBindGroup(descriptor: { entries: { binding: number; resource: unknown }[] }) { const group = { entries: descriptor.entries }; bindGroups.push(group); return group; },
    createCommandEncoder() {
      return { beginRenderPass() { return { setPipeline() {}, setBindGroup() {}, draw(count: number) { draws.push(count); }, end() {} }; }, copyTextureToBuffer() {}, finish() { return {}; } };
    },
    destroy() {},
  });
  let configured = 0;
  const canvas = { width: 64, height: 64, getContext() { return {
    configure() { configured++; }, unconfigure() {}, getCurrentTexture() { return { createView() { return {}; }, destroy() {} }; },
  }; } };
  const gpu = { async requestAdapter() { return { async requestDevice() { return device; } }; }, getPreferredCanvasFormat() { return "rgba8unorm"; } };
  return { gpu, canvas, bindGroups, textures, writes, buffers, draws, get configured() { return configured; } };
}

test("live renderer binds a safe atlas fallback, samples sprites, and uploads lighting casters", async () => {
  assert.match(LIT2D_MVP_WGSL, /textureSample\(spriteAtlas/);
  assert.match(LIT2D_MVP_WGSL, /segmentHitsRect/);
  assert.match(LIT2D_MVP_WGSL, /lights\[i\]/);
  const mock = mockGPU();
  const renderer = new Lit2DWebGPURenderer({ width: 64, height: 64, canvas: mock.canvas as never, gpu: mock.gpu as never });
  assert.equal((await renderer.init()).status, "ready");
  assert.equal(mock.configured, 1);
  const decoded = new Lit2DFrame(new Uint8Array(frameBytes));
  assert.ok(decoded.header.spriteCount > 0 && decoded.header.lightCount > 0);
  const result = renderer.renderFrame(new Uint8Array(frameBytes));
  assert.equal(result.rendered, true);
  assert.ok(mock.draws.length > 0);
  assert.ok(mock.bindGroups.length > 0);
  assert.ok(mock.bindGroups.some((group) => group.entries.length === 8));
  assert.ok(mock.bindGroups.every((group) => group.entries.length === 8 || group.entries.length === 2));
  assert.equal(mock.textures.some((texture) => texture.label === "lit2d/white-atlas-fallback"), true);
  assert.equal(mock.writes.some((write) => write.bytes === 4), true, "the 1x1 white fallback is initialized");
  assert.ok(mock.buffers.some((buffer) => buffer.label === "lit2d/casters"));

  const atlasId = decoded.sprite(0).atlas;
  const boundTexture = { createView() { return { label: "test-atlas-view" }; }, destroy() {} };
  renderer.setAtlasTexture(atlasId, boundTexture, 32, 32);
  const previousGroups = mock.bindGroups.length;
  renderer.renderFrame(new Uint8Array(frameBytes));
  assert.ok(mock.bindGroups.length > previousGroups, "changed atlas binding invalidates the batch group");
  assert.ok(mock.bindGroups.slice(previousGroups).some((group) => group.entries.some((entry) => entry.binding === 5 && (entry.resource as { label?: string }).label === "test-atlas-view")));
  renderer.dispose();
});

test("quality governor drops after hysteresis and requests GI reset on tier changes", () => {
  const governor = new LitQualityController({ displayIntervalMs: 16, initialTier: 1, windowFrames: 3, windowMs: 1, downWindows: 2 });
  let down: { tier: number; resetGIHistory: boolean } | undefined;
  for (let i = 0; i < 70 && !down; i++) {
    const next = governor.frame(40);
    if (next.changed) down = next;
  }
  assert.deepEqual(down, { tier: 2, changed: true, resetGIHistory: true });
  assert.equal(governor.currentTier, 2);

  const upgrade = new LitQualityController({ displayIntervalMs: 16, initialTier: 3, floorTier: 4, ceilingTier: 1, windowFrames: 3, windowMs: 1, upAfterMs: 1 });
  for (let i = 0; i < 60; i++) upgrade.frame(8);
  const probe = upgrade.newScene();
  assert.deepEqual(probe, { tier: 2, changed: true, resetGIHistory: true });
  assert.deepEqual(upgrade.frame(0), { tier: 2, changed: false, resetGIHistory: false });
});
