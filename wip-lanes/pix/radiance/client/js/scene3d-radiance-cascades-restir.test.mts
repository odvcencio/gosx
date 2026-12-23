import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  buildRadianceCascadeIntervals,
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
  assert.deepEqual(intervals.map((interval) => interval.rayNear), [0, ...intervals.slice(0, -1).map((interval) => interval.rayFar)], "ray intervals must touch");

  // Every ray splits into a whole number of farther rays, also past the cap.
  const wide = buildRadianceCascadeIntervals({ cascadeCount: 8, baseAngularIntervals: 3, branchingFactor: 5 }).map((interval) => interval.sampleCount);
  for (let i = 1; i < wide.length; i++) assert.ok([1, 5].includes(wide[i]! / wide[i - 1]!), String(wide));

  const clamped = buildRadianceCascadesConfig({ cascadeCount: 0, width: -10, branchingFactor: 99 });
  assert.deepEqual([clamped.cascadeCount, clamped.width, clamped.branchingFactor], [1, 1, 8]);
});

test("cascade WGSL averages its rays and merges far light only where near rays stayed open", () => {
  const config = buildRadianceCascadesConfig({ cascadeCount: 2 });
  const [first, far] = buildRadianceCascadeIntervals(config);
  assert.ok(first && far);
  const trace = buildRadianceCascadeTraceWGSL(first, far, config);
  assert.match(trace, /textureSampleLevel/);
  assert.match(trace, /sum \/ f32\(SAMPLE_COUNT\)/);
  assert.match(trace, /const CHILDREN: u32 = 2u;/);
  assert.match(trace, /var beyond = farther\(farRadiance, origin, ray\);/);
  assert.match(trace, /found \+= beyond \* \(1\.0 - found\.a\);/);
  // What the farther rays' first samples saw is taken out of a thing both cross.
  assert.match(trace, /farther\(farStart, origin, ray\)/);
  assert.match(buildRadianceCascadeTraceWGSL(far, null, config), /textureStore\(startOutput,/);
  assert.doesNotMatch(trace, /startOutput/);
  assert.doesNotMatch(trace, /SKY/);
  assert.doesNotMatch(buildRadianceCascadeTraceWGSL(far, null, config), /farRadiance/);

  assert.deepEqual(mergeRadianceCascade([8, 2, 1], [0, 3, 0], 1, 1), [8, 2, 1, 1]);
  assert.deepEqual(mergeRadianceCascade([0, 0, 0], null, 0, 0), [0, 0, 0, 0]);
  assert.deepEqual(mergeRadianceCascade([4, 0, 0], [0, 2, 0], 0.5, 0.5), [4, 1, 0, 0.75]);
});

test("one or two cascades on a wide image place their probes twice as far apart", () => {
  const spacing = (width: number, cascadeCount: number) =>
    buildRadianceCascadeIntervals({ cascadeCount, width, height: width * 9 / 16, baseProbeSpacing: width / 64 })[0]!.probeSpacing;
  assert.deepEqual([1, 2, 4].map((count) => spacing(1920, count)), [4, 4, 2]);
  // Only where the reach still spans seven of the wider gaps.
  assert.deepEqual([spacing(320, 1), spacing(320, 2), spacing(1280, 1)], [1, 1, 2]);
});

test("a cascade past the longest ray still compiles", () => {
  // Its interval is empty, and WGSL rejects a division by a constant zero.
  const config = buildRadianceCascadesConfig({ cascadeCount: 8, width: 320, height: 240, baseProbeSpacing: 5 });
  const last = buildRadianceCascadeIntervals(config).at(-1)!;
  assert.equal(last.rayFar - last.rayNear, 0);
  assert.doesNotMatch(buildRadianceCascadeTraceWGSL(last, null, config), /RAY_STEPS: u32 = 0u/);
});

test("ray ranges follow the image size", () => {
  const ranges = (width: number) => buildRadianceCascadeIntervals({ cascadeCount: 6, width, height: width * 9 / 16, baseProbeSpacing: width / 64 })
    .map((interval) => interval.rayFar);
  assert.deepEqual(ranges(1920), [30, 60, 120, 240, 480, 960]);
});

test("cascade controller records one pass per cascade, farthest first, and disposes resources", () => {
  const device = new FakeDevice();
  const controller = createRadianceCascadesController(device, {
    labelPrefix: "test-rc-",
    config: { cascadeCount: 3, width: 17, height: 9 },
  });
  const encoder = new FakeEncoder();
  assert.equal(controller.render(encoder, { sourceView: { source: true } }), true);
  assert.deepEqual(encoder.labels, [
    "test-rc-trace-pass-2", "test-rc-trace-pass-1", "test-rc-trace-pass-0",
  ]);
  // The first cascade covers the 17 x 9 probes; the others a grid per ray.
  assert.deepEqual(encoder.passes.map((pass) => pass.dispatched?.slice(0, 2)), [[8, 5], [9, 5], [3, 2]]);
  assert.equal(encoder.passes.every((pass) => pass.ended), true);
  assert.equal(device.bindGroupCount.value, 3);
  assert.equal(controller.cascadeViews().length, 3);
  assert.equal(controller.outputView(), controller.cascadeViews()[0]);
  assert.equal(device.shaders.length, 3);
  // A light atlas per cascade, and a first-sample one for all but the first.
  assert.equal(device.textures.length, 5);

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

