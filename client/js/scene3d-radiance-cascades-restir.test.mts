import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  buildRadianceCascadeIntervals,
  buildRadianceCascadeMergeWGSL,
  buildRadianceCascadeTraceWGSL,
  buildRadianceCascadesConfig,
  createRadianceCascadesController,
  mergeRadianceCascade,
  type RadianceCascadeDevice,
  type RadianceCascadePass,
  type RadianceCascadeTexture,
} from "../runtime/scene3d/radiance-cascades-wgpu.mts";

class FakeTexture implements RadianceCascadeTexture {
  destroyed = false;
  readonly view = { id: Math.random() };

  createView(): unknown {
    return this.view;
  }

  destroy(): void {
    this.destroyed = true;
  }
}

class FakeDevice implements RadianceCascadeDevice {
  readonly textures: FakeTexture[] = [];
  readonly shaders: string[] = [];
  readonly pipelineLabels: string[] = [];
  readonly bindGroupCount = { value: 0 };

  createTexture(_descriptor: { label: string; size: [number, number, number]; format: string; usage: number }): RadianceCascadeTexture {
    const texture = new FakeTexture();
    this.textures.push(texture);
    return texture;
  }

  createSampler(_descriptor: { magFilter: string; minFilter: string; addressModeU: string; addressModeV: string }): unknown {
    return { sampler: true };
  }

  createShaderModule(descriptor: { label: string; code: string }): unknown {
    this.shaders.push(descriptor.code);
    return { label: descriptor.label, code: descriptor.code };
  }

  createComputePipeline(descriptor: { label: string; layout: string; compute: { module: unknown; entryPoint: string } }): { getBindGroupLayout(index: number): unknown } {
    this.pipelineLabels.push(descriptor.label);
    return { getBindGroupLayout: (index: number): unknown => ({ pipeline: descriptor.label, index }) };
  }

  createBindGroup(descriptor: { layout: unknown; entries: readonly { binding: number; resource: unknown }[] }): unknown {
    this.bindGroupCount.value++;
    return { layout: descriptor.layout, entries: descriptor.entries };
  }
}

class FakePass implements RadianceCascadePass {
  pipeline: unknown = null;
  dispatched: [number, number, number | undefined] | null = null;
  bindGroup: unknown = null;
  ended = false;

  setPipeline(pipeline: unknown): void {
    this.pipeline = pipeline;
  }

  setBindGroup(_index: number, bindGroup: unknown): void {
    this.bindGroup = bindGroup;
  }

  dispatchWorkgroups(x: number, y: number, z?: number): void {
    this.dispatched = [x, y, z];
  }

  end(): void {
    this.ended = true;
  }
}

class FakeEncoder {
  readonly labels: string[] = [];
  readonly passes: FakePass[] = [];

  beginComputePass(descriptor: { label: string }): FakePass {
    this.labels.push(descriptor.label);
    const pass = new FakePass();
    this.passes.push(pass);
    return pass;
  }
}

test("radiance cascade configuration creates bounded angular intervals per level", () => {
  const config = buildRadianceCascadesConfig({ cascadeCount: 3, baseAngularIntervals: 4, branchingFactor: 2 });
  const intervals = buildRadianceCascadeIntervals(config);
  assert.deepEqual(intervals.map((interval) => interval.sampleCount), [4, 8, 16]);
  assert.deepEqual(intervals.map((interval) => interval.probeSpacing), [1, 2, 4]);
  assert.equal(intervals[0]?.angularEnd, Math.PI * 2);
  assert.equal(intervals[2]?.rayNear, 2);

  const clamped = buildRadianceCascadesConfig({ cascadeCount: 0, width: -10, branchingFactor: 99 });
  assert.deepEqual([clamped.cascadeCount, clamped.width, clamped.branchingFactor], [1, 1, 8]);
});

test("cascade WGSL samples angular radiance and merges bilinearly with sky fallback", () => {
  const interval = buildRadianceCascadeIntervals({ cascadeCount: 2 })[1];
  assert.ok(interval);
  const trace = buildRadianceCascadeTraceWGSL(interval, [0.1, 0.2, 0.3]);
  const merge = buildRadianceCascadeMergeWGSL(true, [0.1, 0.2, 0.3]);
  assert.match(trace, /textureSampleLevel/);
  assert.match(trace, /SAMPLE_COUNT/);
  assert.match(merge, /textureSampleLevel/);
  assert.match(merge, /farWeight = \(1\.0 - nearCoverage\) \* farCoverage/);
  assert.match(merge, /SKY_COLOR \* skyWeight/);

  const litNear = mergeRadianceCascade([8, 2, 1], [0, 0, 0], 1, 1, [0.1, 0.2, 0.3]);
  assert.deepEqual(litNear, [8, 2, 1, 1]);
  const skyOnly = mergeRadianceCascade([0, 0, 0], null, 0, 0, [0.1, 0.2, 0.3]);
  assert.deepEqual(skyOnly, [0.1, 0.2, 0.3, 0]);
  const partial = mergeRadianceCascade([4, 0, 0], [0, 2, 0], 0.5, 0.5, [0, 0, 1]);
  assert.deepEqual(partial, [2, 0.5, 0.25, 0.75]);
});

test("cascade controller records trace then far-to-near merge passes and disposes resources", () => {
  const device = new FakeDevice();
  const controller = createRadianceCascadesController(device, {
    labelPrefix: "test-rc-",
    config: { cascadeCount: 3, width: 17, height: 9 },
  });
  const encoder = new FakeEncoder();
  assert.equal(controller.render(encoder, { sourceView: { source: true } }), true);
  assert.deepEqual(encoder.labels, [
    "test-rc-trace-pass-0", "test-rc-trace-pass-1", "test-rc-trace-pass-2",
    "test-rc-merge-pass-2", "test-rc-merge-pass-1", "test-rc-merge-pass-0",
  ]);
  assert.equal(encoder.passes.every((pass) => pass.ended && pass.dispatched?.[0] === 3 && pass.dispatched[1] === 2), true);
  assert.equal(device.bindGroupCount.value, 6);
  assert.equal(controller.cascadeViews().length, 3);
  assert.equal(controller.outputView(), controller.cascadeViews()[0]);
  assert.equal(device.shaders.length, 6);

  controller.resize(32, 16);
  assert.deepEqual([controller.getConfig().width, controller.getConfig().height], [32, 16]);
  controller.dispose();
  assert.equal(device.textures.every((texture) => texture.destroyed), true);
  assert.equal(controller.isDisposed(), true);
  assert.equal(controller.render(encoder, { sourceView: { source: true } }), false);
});

test("GI and path-tracer hand ReSTIR reservoirs, secondary samples, and cascade views to transport", () => {
  const gi = fs.readFileSync(new URL("../runtime/scene3d/gi-wgpu.ts", import.meta.url), "utf8");
  const pathTracer = fs.readFileSync(new URL("../runtime/scene3d/pathtracer-wgpu.ts", import.meta.url), "utf8");
  const nrc = fs.readFileSync(new URL("../runtime/scene3d/neural-radiance-cache-wgpu.ts", import.meta.url), "utf8");
  for (const source of [gi, pathTracer]) {
    assert.match(source, /reservoirs: frame\?\.radianceReservoirs, visBuffer: frame\?\.visBuffer/);
    assert.match(source, /secondaryVertices: frame\?\.radianceSecondaryVertices \|\| frame\?\.radianceSamples/);
  }
  assert.match(gi, /transport\.consumeCascades\(encoder, cascadeView\)/);
  assert.match(pathTracer, /cascadeView: frame\?\.radianceCascadeView/);
  assert.match(gi, /radianceCascadeView: state\.controller\.rcResolvedView\(\)/);
  assert.match(pathTracer, /radianceCascadeView: ctx\.radianceCascadeView/);
  assert.match(nrc, /input\.secondaryVertices \|\| input\.samples \|\| input\.sample/);
  assert.match(nrc, /cache\.encodeReservoirExchange/);
  assert.match(nrc, /batch\.diReservoirsBuf/);
  assert.match(nrc, /batch\.giReservoirsBuf/);
  assert.match(nrc, /options\.exchange/);
  assert.match(nrc, /cache\.encodeCascadeInput/);
  assert.match(nrc, /options\.consumeCascades/);
});

