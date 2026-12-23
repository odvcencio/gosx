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
// Pixels between samples along a ray. The linear sampler reads two pixels wide,
// so nothing a ray crosses is skipped.
const RADIANCE_RAY_STEP = 2;
// The largest texture every WebGPU device can make.
const MAX_ATLAS_SIZE = 8192;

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
    // Fewer rays leave gaps between them that show as rosettes around a light.
    baseAngularIntervals: Math.floor(bounded(input.baseAngularIntervals, 32, 1, 128)),
    branchingFactor: Math.floor(bounded(input.branchingFactor, 2, 2, 8)),
    // Rays may cross the whole picture, so the far cascades keep their own ranges at any size.
    maxRayDistance: bounded(input.maxRayDistance, Math.max(width, height), 0.01, 100000),
  };
}

// The directions of cascade c are stored side by side, one grid of probes each.
function radianceAtlasTiles(rays: number): [number, number] {
  const across = Math.ceil(Math.sqrt(rays));
  return [across, Math.ceil(rays / across)];
}

function radianceProbeCount(config: RadianceCascadesConfig, spacing: number): [number, number] {
  return [Math.ceil(config.width / spacing), Math.ceil(config.height / spacing)];
}

// Each cascade has branchingFactor times the rays of the one before. It stops
// growing where that would pass 4096, so a ray always splits into whole rays.
function radianceRayCount(config: RadianceCascadesConfig, cascade: number): number {
  let rays = config.baseAngularIntervals;
  for (let level = 0; level < cascade && rays * config.branchingFactor <= 4096; level++) rays *= config.branchingFactor;
  return rays;
}

// Pixels between the probes of the first cascade. With the default rays and four
// cascades, one pixel costs about (40 x baseProbeSpacing + 270) / spacing^2
// texture reads. This keeps that under 740, with the probes as close as that
// allows; where rays end inside partly bright things, reading what the farther
// rays started in adds up to 130 / spacing^2. One or two cascades have far shorter rays to share the work, so on a
// wide image their probes are twice as far apart again, as long as the reach
// still spans seven of those gaps; closer than that the light looks blocky.
function radianceBaseSpacing(config: RadianceCascadesConfig): number {
  let spacing = Math.max(1, Math.ceil(Math.sqrt((40 * config.baseProbeSpacing + 270) / 740)));
  const fits = (): boolean => Array.from({ length: config.cascadeCount - 1 }, (_unused: undefined, index: number) => {
    const probes = radianceProbeCount(config, spacing * Math.pow(config.branchingFactor, index + 1));
    const tiles = radianceAtlasTiles(radianceRayCount(config, index + 1));
    return probes[0] * tiles[0] <= MAX_ATLAS_SIZE && probes[1] * tiles[1] <= MAX_ATLAS_SIZE;
  }).every(Boolean);
  const reach = config.baseProbeSpacing * Math.pow(config.branchingFactor, config.cascadeCount - 1);
  if (config.cascadeCount <= 2 && reach >= 14 * spacing) spacing *= 2;
  while (!fits()) spacing++;
  return spacing;
}

export function buildRadianceCascadeIntervals(configInput: Partial<RadianceCascadesConfig> = {}): RadianceCascadeInterval[] {
  const config = buildRadianceCascadesConfig(configInput);
  const spacing = radianceBaseSpacing(config);
  return Array.from({ length: config.cascadeCount }, (_unused: undefined, cascade: number) => {
    const scale = Math.pow(config.branchingFactor, cascade);
    const sampleCount = radianceRayCount(config, cascade);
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
      probeSpacing: spacing * scale,
    };
  });
}

// One pass per cascade, from the farthest: each ray is traced over its interval
// and continued by the rays of the farther cascade that split from it, read at
// this probe by bilinear interpolation. A thing that crosses from one interval
// into the next is counted once, so the farther cascades also keep what their
// first sample saw. The first cascade averages its rays into
// the light that reaches each probe; the others keep one grid per ray. There is
// no sky term: the picture these rays read already holds the ambient light.
export function buildRadianceCascadeTraceWGSL(
  interval: RadianceCascadeInterval,
  far: RadianceCascadeInterval | null = null,
  config: RadianceCascadesConfig = buildRadianceCascadesConfig(),
): string {
  const float = (value: number): string => value.toPrecision(7);
  const pair = (value: [number, number]): string => `vec2u(${value[0]}u, ${value[1]}u)`;
  const reach = buildRadianceCascadeIntervals(config).at(-1)!.rayFar;
  const first = interval.cascade === 0;
  const farSource = far ? `
@group(0) @binding(3) var farRadiance: texture_2d<f32>;
@group(0) @binding(4) var farStart: texture_2d<f32>;
const CHILDREN: u32 = ${far.sampleCount / interval.sampleCount}u;
const FAR_SPACING: f32 = ${float(far.probeSpacing)};
const FAR_PROBES: vec2u = ${pair(radianceProbeCount(config, far.probeSpacing))};
const FAR_TILES: u32 = ${radianceAtlasTiles(far.sampleCount)[0]}u;
fn farther(atlasTexture: texture_2d<f32>, origin: vec2f, ray: u32) -> vec4f {
  // Clamped to this ray's grid, so its neighbours in the atlas do not bleed in.
  let at = clamp(origin / FAR_SPACING, vec2f(0.5), vec2f(FAR_PROBES) - vec2f(0.5));
  let atlas = vec2f(textureDimensions(atlasTexture));
  var sum = vec4f(0.0);
  for (var child = ray * CHILDREN; child < (ray + 1u) * CHILDREN; child = child + 1u) {
    let tile = vec2u(child % FAR_TILES, child / FAR_TILES);
    sum += textureSampleLevel(atlasTexture, linearSampler, (vec2f(tile * FAR_PROBES) + at) / atlas, 0.0);
  }
  return sum / f32(CHILDREN);
}` : "";
  return `
@group(0) @binding(0) var sourceRadiance: texture_2d<f32>;
@group(0) @binding(1) var linearSampler: sampler;
@group(0) @binding(2) var cascadeOutput: texture_storage_2d<rgba16float, write>;
const SAMPLE_COUNT: u32 = ${interval.sampleCount}u;
const RAY_STEPS: u32 = ${Math.max(1, Math.ceil((interval.rayFar - interval.rayNear) / RADIANCE_RAY_STEP))}u;
const RAY_NEAR: f32 = ${float(interval.rayNear)};
const RAY_FAR: f32 = ${float(interval.rayFar)};
const REACH: f32 = ${float(reach)};
const IMAGE: vec2f = vec2f(${float(config.width)}, ${float(config.height)});
const SPACING: f32 = ${float(interval.probeSpacing)};
const PROBES: vec2u = ${pair(radianceProbeCount(config, interval.probeSpacing))};
const TILES: u32 = ${radianceAtlasTiles(interval.sampleCount)[0]}u;${first ? "" : `
@group(0) @binding(5) var startOutput: texture_storage_2d<rgba16float, write>;`}${farSource}
struct Ray {
  light: vec4f,
  // What the first sample alone added, for the nearer cascade.
  start: vec4f,
}
// Fade out over the far half of the reach: a sharp end would draw a ring.
fn fade(along: f32) -> f32 {
  return 1.0 - smoothstep(0.5 * REACH, REACH, along);
}
// Light one ray finds in its interval, with the share it blocks in alpha.
// Each thing counts once: only a rise in how much it covers the ray adds light
// and dims what is behind. So it makes no difference where an interval ends.
fn trace(origin: vec2f, ray: u32) -> Ray {
  let angle = (f32(ray) + 0.5) * ${float(interval.angularStep)};
  let direction = vec2f(cos(angle), sin(angle));
  var found = vec4f(0.0);
  // How much the thing the ray is inside covers it, and how much of the ray
  // was still open when it got there.
  var cover = 0.0;
  var open = 1.0;
  // A rise in cover not yet added, and the colour and place it was seen at.
  var rise = 0.0;
  var color = vec3f(0.0);
  var entry = 0.0;
  var start = vec4f(0.0);
  // How much the last sample of the interval covers the ray.
  var last = 0.0;
  // One step past the interval, only to finish reading the colour of a thing
  // entered at its end.
  for (var index = 0u; index <= RAY_STEPS; index = index + 1u) {
    if (index == RAY_STEPS && cover == 0.0) { break; }
    let along = mix(RAY_NEAR, RAY_FAR, (f32(index) + 0.5) / f32(RAY_STEPS));
    let at = (origin + direction * along) / IMAGE;
    if (any(at < vec2f(0.0)) || any(at > vec2f(1.0))) { continue; }
    let radianceSample = textureSampleLevel(sourceRadiance, linearSampler, at, 0.0);
    // Only bright surfaces give light: the picture these rays read already
    // holds the ambient and direct light on everything else, which also lets
    // the rays through to the farther cascades.
    let weight = clamp(radianceSample.a, 0.0, 1.0) * clamp((max(radianceSample.r, max(radianceSample.g, radianceSample.b)) - 0.5) * 2.0, 0.0, 1.0);
    if (rise > 0.0) {
      // The brighter of two samples: one at a thing's edge is mixed with what
      // is around it, which would show as spokes and rings around a light.
      if (weight > 0.0) { color = max(color, radianceSample.rgb); }
      found += vec4f(color * fade(entry), 1.0) * (rise * open);
      if (index == 1u) { start = found; }
      rise = 0.0;
      // Nothing shows through a ray that is fully blocked.
      if (found.a >= 0.999) { break; }
    }
    if (index == RAY_STEPS) { break; }
    last = weight;
    if (weight <= 0.0) {
      open *= 1.0 - cover;
      cover = 0.0;
    } else if (weight > cover) {
      rise = weight - cover;
      cover = weight;
      color = radianceSample.rgb;
      entry = along;
    }
  }
  // Left over when the ray left the picture.
  found += vec4f(color * fade(entry), 1.0) * (rise * open);${far ? `
  // Far light arrives only along the rays this interval left open.
  if (found.a < 0.999) {
    var beyond = farther(farRadiance, origin, ray);
    // A farther ray that starts inside the thing this one ends in counts it
    // again, so take out as much of its first sample as is counted here.
    if (last > 0.0) {
      let first = farther(farStart, origin, ray);
      if (first.a > 0.0) {
        let seen = min(last, first.a);
        beyond = max(beyond - first * (seen / first.a), vec4f(0.0)) / (1.0 - seen);
      }
    }
    found += beyond * (1.0 - found.a);
  }` : ""}
  return Ray(found, start);
}
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  ${first ? `if (any(gid.xy >= PROBES)) { return; }
  let origin = (vec2f(gid.xy) + vec2f(0.5)) * SPACING;
  var sum = vec4f(0.0);
  for (var ray = 0u; ray < SAMPLE_COUNT; ray = ray + 1u) { sum += trace(origin, ray).light; }
  textureStore(cascadeOutput, vec2i(gid.xy), sum / f32(SAMPLE_COUNT));` : `let tile = gid.xy / PROBES;
  let ray = tile.y * TILES + tile.x;
  if (tile.x >= TILES || ray >= SAMPLE_COUNT) { return; }
  let origin = (vec2f(gid.xy % PROBES) + vec2f(0.5)) * SPACING;
  let traced = trace(origin, ray);
  textureStore(cascadeOutput, vec2i(gid.xy), traced.light);
  textureStore(startOutput, vec2i(gid.xy), traced.start);`}
}`;
}

export function buildRadianceCascadeCompositeWGSL(probeSpacing = 1): string {
  return `
@group(0) @binding(0) var sceneColor: texture_2d<f32>;
@group(0) @binding(1) var indirectRadiance: texture_2d<f32>;
@group(0) @binding(2) var litOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(3) var linearSampler: sampler;
// Pixels between the probes that hold the indirect light.
const SPACING: f32 = ${probeSpacing.toPrecision(7)};
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let size = textureDimensions(litOutput);
  if (gid.x >= size.x || gid.y >= size.y) { return; }
  let scene = textureLoad(sceneColor, vec2i(gid.xy), 0);
  // Bilinear between the probes around this pixel.
  let at = (vec2f(gid.xy) + vec2f(0.5)) / (SPACING * vec2f(textureDimensions(indirectRadiance)));
  let indirect = textureSampleLevel(indirectRadiance, linearSampler, at, 0.0).rgb;
  // The scene color stands in for the surface's reflectance.
  textureStore(litOutput, vec2i(gid.xy), vec4f(scene.rgb + min(scene.rgb, vec3f(1.0)) * indirect, scene.a));
}`;
}

// The CPU form of the merge of a ray with its farther light. Radiance is already weighted by coverage.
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
  let textures: RadianceCascadeTexture[] = [];
  let views: unknown[] = [];
  // What each ray's first sample saw, for every cascade but the first.
  let startViews: unknown[] = [];
  let pipelines: Array<{ getBindGroupLayout(index: number): unknown }> = [];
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
    for (const texture of textures) texture.destroy();
    litTexture?.destroy();
    litTexture = litView = null;
    rendered = false;
    textures = [];
    views = [];
    startViews = [];
  };

  const allocateTextures = (): void => {
    clearBindGroups();
    destroyTextures();
    for (const interval of buildRadianceCascadeIntervals(config)) {
      const probes = radianceProbeCount(config, interval.probeSpacing);
      const tiles = interval.cascade === 0 ? [1, 1] : radianceAtlasTiles(interval.sampleCount);
      const atlas = (label: string): unknown => {
        const texture = device.createTexture({ label: `${prefix}${label}-${interval.cascade}`, size: [probes[0] * tiles[0], probes[1] * tiles[1], 1], format: "rgba16float", usage: 4 | 8 });
        textures.push(texture);
        return texture.createView();
      };
      views.push(atlas("cascade"));
      if (interval.cascade > 0) startViews[interval.cascade] = atlas("start");
    }
  };

  const createPipelines = (): void => {
    const intervals = buildRadianceCascadeIntervals(config);
    pipelines = intervals.map((interval: RadianceCascadeInterval) => {
      const module = device.createShaderModule({ label: `${prefix}trace-shader-${interval.cascade}`, code: buildRadianceCascadeTraceWGSL(interval, intervals[interval.cascade + 1], config) });
      return device.createComputePipeline({ label: `${prefix}trace-${interval.cascade}`, layout: "auto", compute: { module, entryPoint: "main" } });
    });
  };

  const prepare = (): boolean => {
    if (disposed) return false;
    if (views.length !== config.cascadeCount) allocateTextures();
    if (pipelines.length !== config.cascadeCount) createPipelines();
    return true;
  };

  const render = (encoder: RadianceCascadeEncoder, frame: RadianceCascadeFrame): boolean => {
    if (!prepare() || !config.enabled || !encoder || !frame?.sourceView) return false;
    const intervals = buildRadianceCascadeIntervals(config);
    clearBindGroups();
    for (let cascade = config.cascadeCount - 1; cascade >= 0; cascade--) {
      const pipeline = pipelines[cascade];
      const entries = [
        { binding: 0, resource: frame.sourceView },
        { binding: 1, resource: sampler },
        { binding: 2, resource: views[cascade] },
      ];
      if (cascade + 1 < config.cascadeCount) entries.push({ binding: 3, resource: views[cascade + 1] }, { binding: 4, resource: startViews[cascade + 1] });
      if (cascade > 0) entries.push({ binding: 5, resource: startViews[cascade] });
      const group = device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
      ownedBindGroups.add(group);
      const probes = radianceProbeCount(config, intervals[cascade].probeSpacing);
      const tiles = cascade === 0 ? [1, 1] : radianceAtlasTiles(intervals[cascade].sampleCount);
      const pass = encoder.beginComputePass({ label: `${prefix}trace-pass-${cascade}` });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(probes[0] * tiles[0] / 8), Math.ceil(probes[1] * tiles[1] / 8), 1);
      pass.end();
    }
    rendered = true;
    return true;
  };

  const composite = (encoder: RadianceCascadeEncoder, sourceView: unknown): unknown => {
    if (disposed || !rendered || !encoder || !sourceView) return null;
    if (!compositePipeline) {
      const module = device.createShaderModule({ label: `${prefix}composite-shader`, code: buildRadianceCascadeCompositeWGSL(buildRadianceCascadeIntervals(config)[0].probeSpacing) });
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
        { binding: 1, resource: views[0] },
        { binding: 2, resource: litView },
        { binding: 3, resource: sampler },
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
    pipelines = [];
    compositePipeline = null;
    allocateTextures();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearBindGroups();
    destroyTextures();
    sampler?.destroy?.();
    sampler = null;
    pipelines = [];
  };

  return {
    prepare,
    render,
    composite,
    resize,
    outputView: () => views[0] || null,
    cascadeViews: () => [...views],
    getConfig: () => config,
    dispose,
    isDisposed: () => disposed,
  };
}

export const RADIANCE_CASCADES_WGSL = {
  trace: buildRadianceCascadeTraceWGSL,
} as const;
