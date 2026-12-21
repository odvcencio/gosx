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
  readonly skyColor: RadianceRGB;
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

function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  const candidate = Number.isFinite(value) ? Number(value) : fallback;
  return Math.max(min, Math.min(max, candidate));
}

function normalizedSkyColor(sky: RadianceRGB): RadianceRGB {
  const channel = (value: number, fallback: number): number => Number.isFinite(value) ? Math.max(0, value) : fallback;
  return [channel(sky[0], 0.08), channel(sky[1], 0.12), channel(sky[2], 0.2)];
}

export function buildRadianceCascadesConfig(input: Partial<RadianceCascadesConfig> = {}): RadianceCascadesConfig {
  const sky = normalizedSkyColor(input.skyColor || [0.08, 0.12, 0.2]);
  return {
    enabled: input.enabled !== false,
    cascadeCount: Math.floor(bounded(input.cascadeCount, 4, 1, MAX_CASCADES)),
    width: Math.floor(bounded(input.width, 640, 1, 16384)),
    height: Math.floor(bounded(input.height, 360, 1, 16384)),
    baseProbeSpacing: bounded(input.baseProbeSpacing, 1, 0.01, 10000),
    baseAngularIntervals: Math.floor(bounded(input.baseAngularIntervals, 4, 1, 128)),
    branchingFactor: Math.floor(bounded(input.branchingFactor, 2, 2, 8)),
    maxRayDistance: bounded(input.maxRayDistance, 128, 0.01, 100000),
    skyColor: sky,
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

function wgslColor(color: RadianceRGB): string {
  return `vec3f(${color.map((channel: number) => Number(channel).toPrecision(7)).join(", ")})`;
}

export function buildRadianceCascadeTraceWGSL(interval: RadianceCascadeInterval, skyColor: RadianceRGB): string {
  return `
@group(0) @binding(0) var sourceRadiance: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var traceOutput: texture_storage_2d<rgba16float, write>;
const SAMPLE_COUNT: u32 = ${interval.sampleCount}u;
const RAY_NEAR: f32 = ${interval.rayNear.toPrecision(7)};
const RAY_FAR: f32 = ${interval.rayFar.toPrecision(7)};
const SKY_COLOR: vec3f = ${wgslColor(skyColor)};
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(traceOutput);
  if (gid.x >= size.x || gid.y >= size.y) { return; }
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(size);
  var radiance = vec3f(0.0);
  var confidence = 0.0;
  for (var ray = 0u; ray < SAMPLE_COUNT; ray = ray + 1u) {
    let angle = (f32(ray) + 0.5) * ${interval.angularStep.toPrecision(7)};
    let direction = vec2f(cos(angle), sin(angle));
    let distance = mix(RAY_NEAR, RAY_FAR, (f32(ray) + 0.5) / f32(SAMPLE_COUNT));
    let offset = direction * distance / max(f32(size.x), f32(size.y));
    let radianceSample = textureSampleLevel(sourceRadiance, linearSampler, clamp(uv + offset, vec2f(0.0), vec2f(1.0)), 0.0);
    let weight = clamp(radianceSample.a, 0.0, 1.0);
    radiance += max(radianceSample.rgb, vec3f(0.0)) * weight;
    confidence += weight;
  }
  let coverage = clamp(confidence / f32(SAMPLE_COUNT), 0.0, 1.0);
  let hitRadiance = radiance / max(confidence, 1e-5);
  let result = mix(SKY_COLOR, hitRadiance, coverage);
  textureStore(traceOutput, vec2i(gid.xy), vec4f(result, coverage));
}`;
}

export function buildRadianceCascadeMergeWGSL(hasFarCascade: boolean, skyColor: RadianceRGB): string {
  return `
@group(0) @binding(0) var nearRadiance: texture_2d<f32>;
@group(0) @binding(1) var farRadiance: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;
@group(0) @binding(3) var mergedOutput: texture_storage_2d<rgba16float, write>;
const HAS_FAR: bool = ${hasFarCascade ? "true" : "false"};
const SKY_COLOR: vec3f = ${wgslColor(skyColor)};
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(mergedOutput);
  if (gid.x >= size.x || gid.y >= size.y) { return; }
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / vec2f(size);
  let nearValue = textureSampleLevel(nearRadiance, linearSampler, uv, 0.0);
  let nearCoverage = clamp(nearValue.a, 0.0, 1.0);
  var farColor = SKY_COLOR;
  var farCoverage = 0.0;
  if (HAS_FAR) {
    let farValue = textureSampleLevel(farRadiance, linearSampler, uv, 0.0);
    farColor = max(farValue.rgb, vec3f(0.0));
    farCoverage = clamp(farValue.a, 0.0, 1.0);
  }
  let farWeight = (1.0 - nearCoverage) * farCoverage;
  let skyWeight = (1.0 - nearCoverage) * (1.0 - farCoverage);
  let color = max(nearValue.rgb, vec3f(0.0)) * nearCoverage + farColor * farWeight + SKY_COLOR * skyWeight;
  let coverage = nearCoverage + farWeight;
  textureStore(mergedOutput, vec2i(gid.xy), vec4f(color, coverage));
}`;
}

export function mergeRadianceCascade(
  nearRadiance: RadianceRGB,
  farRadiance: RadianceRGB | null,
  nearCoverage: number,
  farCoverage: number,
  skyColor: RadianceRGB,
): readonly [number, number, number, number] {
  const nearWeight = Math.max(0, Math.min(1, nearCoverage));
  const farVisibility = Math.max(0, Math.min(1, farCoverage));
  const farWeight = farRadiance ? (1 - nearWeight) * farVisibility : 0;
  const skyWeight = farRadiance ? (1 - nearWeight) * (1 - farVisibility) : 1 - nearWeight;
  const color: [number, number, number] = [0, 0, 0];
  for (let channel = 0; channel < 3; channel++) {
    const far = farRadiance ? farRadiance[channel] : 0;
    color[channel] = nearRadiance[channel] * nearWeight + far * farWeight + skyColor[channel] * skyWeight;
  }
  return [color[0], color[1], color[2], nearWeight + farWeight];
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

  const clearBindGroups = (): void => {
    for (const group of ownedBindGroups) group?.destroy?.();
    ownedBindGroups.clear();
  };

  const destroyTextures = (): void => {
    for (const texture of [...traceTextures, ...resolvedTextures]) texture.destroy();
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
      const module = device.createShaderModule({ label: `${prefix}trace-shader-${interval.cascade}`, code: buildRadianceCascadeTraceWGSL(interval, config.skyColor) });
      return device.createComputePipeline({ label: `${prefix}trace-${interval.cascade}`, layout: "auto", compute: { module, entryPoint: "main" } });
    });
    mergePipelines = intervals.map((interval: RadianceCascadeInterval) => {
      const module = device.createShaderModule({ label: `${prefix}merge-shader-${interval.cascade}`, code: buildRadianceCascadeMergeWGSL(interval.cascade + 1 < config.cascadeCount, config.skyColor) });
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
    return true;
  };

  const resize = (width: number, height: number): void => {
    if (disposed) return;
    config = buildRadianceCascadesConfig({ ...config, width, height });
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
