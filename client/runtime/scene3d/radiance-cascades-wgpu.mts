export type RadianceRGB = readonly [number, number, number];

export interface RadianceCascadesConfig {
  readonly enabled: boolean;
  readonly cascadeCount: number;
  readonly width: number;
  readonly height: number;
  readonly baseProbeSpacing: number;
  readonly baseAngularIntervals: number;
  readonly branchingFactor: number;
  readonly maxRayDistance: number;
}

export interface RadianceCascadeInterval {
  readonly cascade: number;
  readonly sampleCount: number;
  readonly angularStart: number;
  readonly angularEnd: number;
  readonly angularStep: number;
  readonly rayNear: number;
  readonly rayFar: number;
  readonly probeSpacing: number;
}

export interface RadianceCascadeFrame {
  readonly sourceView: unknown;
}

export interface RadianceCascadeTexture {
  createView(): unknown;
  destroy(): void;
}

export interface RadianceCascadePass {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroups(x: number, y: number, z?: number): void;
  end(): void;
}

export interface RadianceCascadeEncoder {
  beginComputePass(descriptor: { label: string }): RadianceCascadePass;
}

export interface RadianceCascadeDevice {
  createTexture(descriptor: {
    label: string;
    size: [number, number, number];
    format: string;
    usage: number;
  }): RadianceCascadeTexture;
  createSampler(descriptor: { magFilter: string; minFilter: string; addressModeU: string; addressModeV: string }): unknown;
  createShaderModule(descriptor: { label: string; code: string }): unknown;
  createComputePipeline(descriptor: {
    label: string;
    layout: string;
    compute: { module: unknown; entryPoint: string };
  }): { getBindGroupLayout(index: number): unknown };
  createBindGroup(descriptor: {
    layout: unknown;
    entries: readonly { binding: number; resource: unknown }[];
  }): unknown;
}

export interface RadianceCascadeController {
  prepare(): boolean;
  render(encoder: RadianceCascadeEncoder, frame: RadianceCascadeFrame): boolean;
  resize(width: number, height: number): void;
  outputView(): unknown;
  // Adds the last rendered radiance to the scene color; null before a render.
  composite(encoder: RadianceCascadeEncoder, sourceView: unknown): unknown;
  cascadeViews(): readonly unknown[];
  getConfig(): RadianceCascadesConfig;
  dispose(): void;
  isDisposed(): boolean;
}

export interface RadianceCascadeCreateOptions {
  readonly config?: Partial<RadianceCascadesConfig>;
  readonly labelPrefix?: string;
}

const TAU = Math.PI * 2;
const MAX_CASCADES = 8;
// Samples along each ray within its cascade's interval.
const RADIANCE_RAY_STEPS = 4;

function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  const candidate = Number.isFinite(value) ? Number(value) : fallback;
  return Math.max(min, Math.min(max, candidate));
}

export function buildRadianceCascadesConfig(input: Partial<RadianceCascadesConfig> = {}): RadianceCascadesConfig {
  const width = Math.floor(bounded(input.width, 640, 1, 16384));
  const height = Math.floor(bounded(input.height, 360, 1, 16384));
  return {
    enabled: input.enabled !== false,
    cascadeCount: Math.floor(bounded(input.cascadeCount, 4, 1, MAX_CASCADES)),
    width,
    height,
    baseProbeSpacing: bounded(input.baseProbeSpacing, 1, 0.01, 10000),
    baseAngularIntervals: Math.floor(bounded(input.baseAngularIntervals, 4, 1, 128)),
    branchingFactor: Math.floor(bounded(input.branchingFactor, 2, 2, 8)),
    // Rays may cross the whole picture, so the far cascades keep their own ranges at any size.
    maxRayDistance: bounded(input.maxRayDistance, Math.max(width, height), 0.01, 100000),
  };
}

export function buildRadianceCascadeIntervals(configInput: Partial<RadianceCascadesConfig> = {}): RadianceCascadeInterval[] {
  const config = buildRadianceCascadesConfig(configInput);
  return Array.from({ length: config.cascadeCount }, (_unused: undefined, cascade: number) => {
    const scale = Math.pow(config.branchingFactor, cascade);
    const sampleCount = Math.min(4096, config.baseAngularIntervals * scale);
    const rawNear = cascade === 0 ? 0 : config.baseProbeSpacing * Math.pow(config.branchingFactor, cascade - 1);
    const rayNear = Math.min(config.maxRayDistance, rawNear);
    return {
      cascade,
      sampleCount,
      angularStart: 0,
      angularEnd: TAU,
      angularStep: TAU / sampleCount,
      rayNear,
      rayFar: Math.max(rayNear, Math.min(config.maxRayDistance, config.baseProbeSpacing * scale)),
      probeSpacing: config.baseProbeSpacing * scale,
    };
  });
}

// Each cascade stores the light its own stretch of the rays finds, already
// averaged over the rays, with the share of rays it blocks in alpha. There is no
// sky term: the picture these rays read already holds the ambient light.
export function buildRadianceCascadeTraceWGSL(interval: RadianceCascadeInterval): string {
  return `
@group(0) @binding(0) var sourceRadiance: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var traceOutput: texture_storage_2d<rgba16float, write>;
const SAMPLE_COUNT: u32 = ${interval.sampleCount}u;
const RAY_STEPS: u32 = ${RADIANCE_RAY_STEPS}u;
const RAY_NEAR: f32 = ${interval.rayNear.toPrecision(7)};
const RAY_FAR: f32 = ${interval.rayFar.toPrecision(7)};
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(traceOutput);
  if (gid.x >= size.x || gid.y >= size.y) { return; }
  let dims = vec2f(size);
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / dims;
  var radiance = vec3f(0.0);
  var coverage = 0.0;
  for (var ray = 0u; ray < SAMPLE_COUNT; ray = ray + 1u) {
    let angle = (f32(ray) + 0.5) * ${interval.angularStep.toPrecision(7)};
    let direction = vec2f(cos(angle), sin(angle));
    var open = 1.0;
    for (var index = 0u; index < RAY_STEPS; index = index + 1u) {
      let reach = mix(RAY_NEAR, RAY_FAR, (f32(index) + 0.5) / f32(RAY_STEPS));
      let at = uv + direction * reach / dims;
      if (any(at < vec2f(0.0)) || any(at > vec2f(1.0))) { break; }
      let radianceSample = textureSampleLevel(sourceRadiance, linearSampler, at, 0.0);
      // Only bright surfaces give light: the picture these rays read already
      // holds the ambient and direct light on everything else, which also lets
      // the rays through to the farther cascades.
      let weight = clamp(radianceSample.a, 0.0, 1.0) * clamp((max(radianceSample.r, max(radianceSample.g, radianceSample.b)) - 0.5) * 2.0, 0.0, 1.0);
      radiance += max(radianceSample.rgb, vec3f(0.0)) * weight * open;
      open *= 1.0 - weight;
    }
    coverage += 1.0 - open;
  }
  textureStore(traceOutput, vec2i(gid.xy), vec4f(radiance, coverage) / f32(SAMPLE_COUNT));
}`;
}

export function buildRadianceCascadeMergeWGSL(hasFarCascade: boolean): string {
  return `
@group(0) @binding(0) var nearRadiance: texture_2d<f32>;
@group(0) @binding(1) var farRadiance: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var mergedOutput: texture_storage_2d<rgba16float, write>;
const HAS_FAR: bool = ${hasFarCascade ? "true" : "false"};
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(mergedOutput);
  if (gid.x >= size.x || gid.y >= size.y) { return; }
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(size);
  var merged = textureSampleLevel(nearRadiance, linearSampler, uv, 0.0);
  if (HAS_FAR) {
    // Far light arrives only along the rays the near cascade left open.
    merged += textureSampleLevel(farRadiance, linearSampler, uv, 0.0) * (1.0 - clamp(merged.a, 0.0, 1.0));
  }
  textureStore(mergedOutput, vec2i(gid.xy), merged);
}`;
}

export function buildRadianceCascadeCompositeWGSL(): string {
  return `
@group(0) @binding(0) var sceneColor: texture_2d<f32>;
@group(0) @binding(1) var indirectRadiance: texture_2d<f32>;
@group(0) @binding(2) var litOutput: texture_storage_2d<rgba16float, write>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(litOutput);
  if (gid.x >= size.x || gid.y >= size.y) { return; }
  let scene = textureLoad(sceneColor, vec2i(gid.xy), 0);
  let indirect = textureLoad(indirectRadiance, vec2i(gid.xy), 0).rgb;
  // The scene color stands in for the surface's reflectance.
  textureStore(litOutput, vec2i(gid.xy), vec4f(scene.rgb + min(scene.rgb, vec3f(1.0)) * indirect, scene.a));
}`;
}

// The CPU form of the merge pass. Radiance is already weighted by coverage.
export function mergeRadianceCascade(
  nearRadiance: RadianceRGB,
  farRadiance: RadianceRGB | null,
  nearCoverage: number,
  farCoverage: number,
): readonly [number, number, number, number] {
  const near = Math.max(0, Math.min(1, nearCoverage));
  const open = farRadiance ? 1 - near : 0;
  const far = farRadiance || [0, 0, 0];
  return [nearRadiance[0] + far[0] * open, nearRadiance[1] + far[1] * open, nearRadiance[2] + far[2] * open,
    near + open * Math.max(0, Math.min(1, farCoverage))];
}

export function createRadianceCascadesController(
  device: RadianceCascadeDevice,
  options: RadianceCascadeCreateOptions = {},
): RadianceCascadeController {
  const prefix = options.labelPrefix || "radiance-cascades-";
  let config = buildRadianceCascadesConfig(options.config);
  let disposed = false;
  let traceTextures: RadianceCascadeTexture[] = [];
  let resolvedTextures: RadianceCascadeTexture[] = [];
  let traceViews: unknown[] = [];
  let resolvedViews: unknown[] = [];
  let tracePipelines: Array<{ getBindGroupLayout(index: number): unknown }> = [];
  let mergePipelines: Array<{ getBindGroupLayout(index: number): unknown }> = [];
  let sampler: any = device.createSampler({ magFilter: "linear", minFilter: "linear", addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge" });
  const ownedBindGroups = new Set<any>();
  let compositePipeline: { getBindGroupLayout(index: number): unknown } | null = null;
  let litTexture: RadianceCascadeTexture | null = null;
  let litView: unknown = null;
  let rendered = false;

  const clearBindGroups = (): void => {
    for (const group of ownedBindGroups) group?.destroy?.();
    ownedBindGroups.clear();
  };

  const destroyTextures = (): void => {
    for (const texture of [...traceTextures, ...resolvedTextures]) texture.destroy();
    litTexture?.destroy();
    litTexture = litView = null;
    rendered = false;
    traceTextures = [];
    resolvedTextures = [];
    traceViews = [];
    resolvedViews = [];
  };

  const allocateTextures = (): void => {
    clearBindGroups();
    destroyTextures();
    const usage = 4 | 8;
    for (let cascade = 0; cascade < config.cascadeCount; cascade++) {
      const trace = device.createTexture({ label: `${prefix}trace-${cascade}`, size: [config.width, config.height, 1], format: "rgba16float", usage });
      const resolved = device.createTexture({ label: `${prefix}resolved-${cascade}`, size: [config.width, config.height, 1], format: "rgba16float", usage });
      traceTextures.push(trace);
      resolvedTextures.push(resolved);
      traceViews.push(trace.createView());
      resolvedViews.push(resolved.createView());
    }
  };

  const createPipelines = (): void => {
    const intervals = buildRadianceCascadeIntervals(config);
    tracePipelines = intervals.map((interval: RadianceCascadeInterval) => {
      const module = device.createShaderModule({ label: `${prefix}trace-shader-${interval.cascade}`, code: buildRadianceCascadeTraceWGSL(interval) });
      return device.createComputePipeline({ label: `${prefix}trace-${interval.cascade}`, layout: "auto", compute: { module, entryPoint: "main" } });
    });
    mergePipelines = intervals.map((interval: RadianceCascadeInterval) => {
      const module = device.createShaderModule({ label: `${prefix}merge-shader-${interval.cascade}`, code: buildRadianceCascadeMergeWGSL(interval.cascade + 1 < config.cascadeCount) });
      return device.createComputePipeline({ label: `${prefix}merge-${interval.cascade}`, layout: "auto", compute: { module, entryPoint: "main" } });
    });
  };

  const prepare = (): boolean => {
    if (disposed) return false;
    if (traceTextures.length !== config.cascadeCount) allocateTextures();
    if (tracePipelines.length !== config.cascadeCount || mergePipelines.length !== config.cascadeCount) createPipelines();
    return true;
  };

  const render = (encoder: RadianceCascadeEncoder, frame: RadianceCascadeFrame): boolean => {
    if (!prepare() || !config.enabled || !encoder || !frame?.sourceView) return false;
    const groupsX = Math.ceil(config.width / 8);
    const groupsY = Math.ceil(config.height / 8);
    clearBindGroups();
    for (let cascade = 0; cascade < config.cascadeCount; cascade++) {
      const pipeline = tracePipelines[cascade];
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: frame.sourceView },
          { binding: 1, resource: sampler },
          { binding: 2, resource: traceViews[cascade] },
        ],
      });
      ownedBindGroups.add(group);
      const pass = encoder.beginComputePass({ label: `${prefix}trace-pass-${cascade}` });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(groupsX, groupsY, 1);
      pass.end();
    }
    for (let cascade = config.cascadeCount - 1; cascade >= 0; cascade--) {
      const pipeline = mergePipelines[cascade];
      const farView = cascade + 1 < config.cascadeCount ? resolvedViews[cascade + 1] : traceViews[cascade];
      const group = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: traceViews[cascade] },
          { binding: 1, resource: farView },
          { binding: 2, resource: sampler },
          { binding: 3, resource: resolvedViews[cascade] },
        ],
      });
      ownedBindGroups.add(group);
      const pass = encoder.beginComputePass({ label: `${prefix}merge-pass-${cascade}` });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(groupsX, groupsY, 1);
      pass.end();
    }
    rendered = true;
    return true;
  };

  const composite = (encoder: RadianceCascadeEncoder, sourceView: unknown): unknown => {
    if (disposed || !rendered || !encoder || !sourceView) return null;
    if (!compositePipeline) {
      const module = device.createShaderModule({ label: `${prefix}composite-shader`, code: buildRadianceCascadeCompositeWGSL() });
      compositePipeline = device.createComputePipeline({ label: `${prefix}composite`, layout: "auto", compute: { module, entryPoint: "main" } });
    }
    if (!litTexture) {
      litTexture = device.createTexture({ label: `${prefix}lit`, size: [config.width, config.height, 1], format: "rgba16float", usage: 4 | 8 });
      litView = litTexture.createView();
    }
    const group = device.createBindGroup({
      layout: compositePipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: sourceView },
        { binding: 1, resource: resolvedViews[0] },
        { binding: 2, resource: litView },
      ],
    });
    ownedBindGroups.add(group);
    const pass = encoder.beginComputePass({ label: `${prefix}composite-pass` });
    pass.setPipeline(compositePipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(config.width / 8), Math.ceil(config.height / 8), 1);
    pass.end();
    return litView;
  };

  // The ray ranges are compiled into the pipelines, so they are rebuilt too.
  const resize = (width: number, height: number): void => {
    if (disposed) return;
    config = buildRadianceCascadesConfig({ ...options.config, width, height });
    tracePipelines = [];
    mergePipelines = [];
    allocateTextures();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearBindGroups();
    destroyTextures();
    sampler?.destroy?.();
    sampler = null;
    tracePipelines = [];
    mergePipelines = [];
  };

  return {
    prepare,
    render,
    composite,
    resize,
    outputView: () => resolvedViews[0] || null,
    cascadeViews: () => [...resolvedViews],
    getConfig: () => config,
    dispose,
    isDisposed: () => disposed,
  };
}

export const RADIANCE_CASCADES_WGSL = {
  trace: buildRadianceCascadeTraceWGSL,
  merge: buildRadianceCascadeMergeWGSL,
} as const;
