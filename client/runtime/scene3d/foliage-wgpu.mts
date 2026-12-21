export type FoliageColor = readonly [number, number, number] | string;

export interface FoliageConfig {
  bladeCount: number;
  fieldSize: number;
  bladeHeight: number;
  bladeWidth: number;
  windStrength: number;
  windSpeed: number;
  trampleRadius: number;
  lodDistance: number;
  baseColor: FoliageColor;
  tipColor: FoliageColor;
  subsurfaceStrength: number;
}

export interface FoliageFrameParams {
  deltaTime?: number;
  time?: number;
  cameraPosition?: ArrayLike<number>;
  viewProjection?: ArrayLike<number>;
  frustumPlanes?: ArrayLike<number> | ReadonlyArray<ArrayLike<number>>;
}

export interface FoliageStats {
  bladeCount: number;
  instanceCapacity: number;
  visibleInstances: null;
  frameCount: number;
  trampleStamps: number;
  trampleWriteIndex: number;
  disposed: boolean;
}

export interface FoliageController {
  stampTrample(x: number, z: number, radius?: number, strength?: number): void;
  recordSim(encoder: object, frameParams?: FoliageFrameParams): void;
  recordDraw(renderPass: object): void;
  stats(): FoliageStats;
  dispose(): void;
}

const DEFAULT_CONFIG: FoliageConfig = {
  bladeCount: 1_000_000,
  fieldSize: 100,
  bladeHeight: 0.8,
  bladeWidth: 0.06,
  windStrength: 0.35,
  windSpeed: 1.2,
  trampleRadius: 1.5,
  lodDistance: 100,
  baseColor: [0.08, 0.24, 0.04],
  tipColor: [0.34, 0.58, 0.12],
  subsurfaceStrength: 0.5,
};

export function defaultFoliageConfig(): FoliageConfig {
  return { ...DEFAULT_CONFIG, baseColor: [0.08, 0.24, 0.04] as const, tipColor: [0.34, 0.58, 0.12] as const };
}

function normalizedColor(value: FoliageColor | undefined, fallback: FoliageColor, name: string): [number, number, number] {
  const color = value ?? fallback;
  if (typeof color === "string") {
    const hex = color.startsWith("#") ? color.slice(1) : color;
    if (!/^(?:[\da-fA-F]{3}|[\da-fA-F]{6})$/.test(hex)) {
      throw new TypeError(`${name} must be an RGB tuple or a 3/6 digit hex color`);
    }
    const expanded = hex.length === 3 ? [...hex].map((part) => part + part).join("") : hex;
    return [0, 2, 4].map((offset) => Number.parseInt(expanded.slice(offset, offset + 2), 16) / 255) as [number, number, number];
  }
  if (!Array.isArray(color) || color.length !== 3) throw new TypeError(`${name} must contain exactly three color channels`);
  const channels = color.map((channel) => {
    if (!Number.isFinite(channel) || channel < 0 || channel > 1) throw new RangeError(`${name} channels must be finite values in [0, 1]`);
    return channel;
  });
  return channels as [number, number, number];
}

function finiteInRange(value: number, name: string, minimum: number, maximum = Number.POSITIVE_INFINITY): number {
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be finite and in [${minimum}, ${maximum}]`);
  }
  return value;
}

export function validateFoliageConfig(config: Partial<FoliageConfig> = {}): FoliageConfig & { baseColor: [number, number, number]; tipColor: [number, number, number] } {
  const defaults = defaultFoliageConfig();
  const bladeCount = config.bladeCount ?? defaults.bladeCount;
  if (!Number.isSafeInteger(bladeCount) || bladeCount <= 0 || bladeCount > 0xffff_ffff) {
    throw new RangeError("bladeCount must be a positive uint32 safe integer");
  }
  return {
    bladeCount,
    fieldSize: finiteInRange(config.fieldSize ?? defaults.fieldSize, "fieldSize", Number.MIN_VALUE),
    bladeHeight: finiteInRange(config.bladeHeight ?? defaults.bladeHeight, "bladeHeight", Number.MIN_VALUE),
    bladeWidth: finiteInRange(config.bladeWidth ?? defaults.bladeWidth, "bladeWidth", Number.MIN_VALUE),
    windStrength: finiteInRange(config.windStrength ?? defaults.windStrength, "windStrength", 0),
    windSpeed: finiteInRange(config.windSpeed ?? defaults.windSpeed, "windSpeed", 0),
    trampleRadius: finiteInRange(config.trampleRadius ?? defaults.trampleRadius, "trampleRadius", Number.MIN_VALUE),
    lodDistance: finiteInRange(config.lodDistance ?? defaults.lodDistance, "lodDistance", Number.MIN_VALUE),
    baseColor: normalizedColor(config.baseColor, defaults.baseColor, "baseColor"),
    tipColor: normalizedColor(config.tipColor, defaults.tipColor, "tipColor"),
    subsurfaceStrength: finiteInRange(config.subsurfaceStrength ?? defaults.subsurfaceStrength, "subsurfaceStrength", 0, 1),
  };
}

export const WGSL_FOLIAGE_SIM_COMPUTE = /* wgsl */ `
struct FoliageUniforms {
  viewProjection: mat4x4<f32>,
  frustumPlanes: array<vec4<f32>, 6>,
  cameraTime: vec4<f32>,
  frame: vec4<f32>,
  field: vec4<f32>,
  wind: vec4<f32>,
  baseColor: vec4<f32>,
  tipColor: vec4<f32>,
  optics: vec4<f32>,
};
struct BladeInstance {
  rootAndHeight: vec4<f32>,
  shapeAndBend: vec4<f32>,
};
struct TrampleStamp {
  footprint: vec4<f32>,
  timing: vec4<f32>,
};
struct DrawArguments {
  vertexCount: u32,
  instanceCount: atomic<u32>,
  firstVertex: u32,
  firstInstance: u32,
};
@group(0) @binding(0) var<storage, read_write> foliageInstances: array<BladeInstance>;
@group(0) @binding(1) var<storage, read_write> drawArguments: DrawArguments;
@group(0) @binding(2) var<uniform> uniforms: FoliageUniforms;
@group(0) @binding(3) var<storage, read> trampleField: array<TrampleStamp>;
const TRAMPLE_CAPACITY: u32 = 128u;

fn hash1(seed: u32) -> f32 {
  var value = seed;
  value = value ^ (value >> 16u);
  value = value * 0x7feb352du;
  value = value ^ (value >> 15u);
  value = value * 0x846ca68bu;
  value = value ^ (value >> 16u);
  return f32(value) * (1.0 / 4294967295.0);
}

fn visibleInFrustum(position: vec3<f32>, radius: f32) -> bool {
  for (var planeIndex = 0u; planeIndex < 6u; planeIndex += 1u) {
    let plane = uniforms.frustumPlanes[planeIndex];
    if (dot(plane.xyz, position) + plane.w < -radius) { return false; }
  }
  return true;
}

@compute @workgroup_size(64)
fn simulateFoliage(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let bladeIndex = invocation.x;
  let bladeCount = u32(uniforms.frame.y);
  if (bladeIndex >= bladeCount) { return; }

  // A jittered grid stays well distributed even for millions of deterministic instances.
  let columns = max(1u, u32(ceil(sqrt(f32(bladeCount)))));
  let column = bladeIndex % columns;
  let row = bladeIndex / columns;
  let seed = bladeIndex * 747796405u + 2891336453u;
  let jitterX = hash1(seed);
  let jitterZ = hash1(seed ^ 0x9e3779b9u);
  let gridWidth = f32(columns);
  let rootXZ = (vec2<f32>(f32(column) + jitterX, f32(row) + jitterZ) / gridWidth - vec2<f32>(0.5)) * uniforms.field.x;
  let root = vec3<f32>(rootXZ.x, 0.0, rootXZ.y);
  let height = uniforms.field.y * mix(0.72, 1.28, hash1(seed ^ 0x68bc21ebu));
  let width = uniforms.field.z * mix(0.72, 1.3, hash1(seed ^ 0x02e5be93u));

  let toCamera = root - uniforms.cameraTime.xyz;
  let distanceToCamera = length(toCamera);
  let lodDistance = uniforms.field.w;
  if (distanceToCamera > lodDistance || !visibleInFrustum(root + vec3<f32>(0.0, height * 0.5, 0.0), height * 0.6)) { return; }
  let distanceDensity = clamp(1.0 - distanceToCamera / lodDistance * 0.78, 0.12, 1.0);
  if (hash1(seed ^ 0x85ebca6bu) > distanceDensity) { return; }

  let time = uniforms.cameraTime.w;
  let phase = dot(rootXZ, vec2<f32>(0.071, 0.113));
  // Three incommensurate octaves make gusts roll through the field rather than sway uniformly.
  let gust0 = sin(time * uniforms.wind.y + phase) * 0.58;
  let gust1 = sin(time * uniforms.wind.y * 1.91 + phase * 2.17 + 1.7) * 0.28;
  let gust2 = sin(time * uniforms.wind.y * 3.73 - phase * 3.11 + 0.4) * 0.14;
  let gustEnvelope = 0.72 + 0.28 * sin(time * uniforms.wind.y * 0.37 + phase * 0.31);
  let windGust = (gust0 + gust1 + gust2) * gustEnvelope * uniforms.wind.x;
  var bend = vec2<f32>(windGust, windGust * 0.37);

  // Trample stamps live in a bounded GPU ring and relax back through exponential spring recovery.
  for (var stampIndex = 0u; stampIndex < u32(uniforms.frame.w); stampIndex += 1u) {
    let stamp = trampleField[stampIndex];
    if (stamp.footprint.w <= 0.0 || stamp.timing.z <= 0.0) { continue; }
    let delta = rootXZ - stamp.footprint.xy;
    let distanceToStamp = length(delta);
    let radius = max(stamp.footprint.z, 0.0001);
    let influence = 1.0 - smoothstep(0.0, radius, distanceToStamp);
    let age = max(0.0, time - stamp.timing.x);
    let springRecovery = exp(-age * max(stamp.timing.y, 0.01));
    let away = select(normalize(delta), vec2<f32>(cos(f32(bladeIndex)), sin(f32(bladeIndex))), distanceToStamp < 0.0001);
    bend += away * influence * stamp.footprint.w * springRecovery * uniforms.wind.z;
  }

  let yaw = hash1(seed ^ 0xc2b2ae35u) * 6.28318530718;
  let compactIndex = atomicAdd(&drawArguments.instanceCount, 1u);
  foliageInstances[compactIndex].rootAndHeight = vec4<f32>(root, height);
  foliageInstances[compactIndex].shapeAndBend = vec4<f32>(width, yaw, bend.x, bend.y);
}
`;

export const WGSL_FOLIAGE_RENDER = /* wgsl */ `
struct FoliageUniforms {
  viewProjection: mat4x4<f32>,
  frustumPlanes: array<vec4<f32>, 6>,
  cameraTime: vec4<f32>,
  frame: vec4<f32>,
  field: vec4<f32>,
  wind: vec4<f32>,
  baseColor: vec4<f32>,
  tipColor: vec4<f32>,
  optics: vec4<f32>,
};
struct BladeInstance {
  rootAndHeight: vec4<f32>,
  shapeAndBend: vec4<f32>,
};
@group(0) @binding(0) var<storage, read> foliageInstances: array<BladeInstance>;
@group(0) @binding(1) var<uniform> uniforms: FoliageUniforms;

struct VertexOutput {
  @builtin(position) clipPosition: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) worldPosition: vec3<f32>,
  @location(2) worldNormal: vec3<f32>,
  @location(3) bendAmount: f32,
};

@vertex
fn foliageVertex(@builtin(vertex_index) vertexIndex: u32, @builtin(instance_index) instanceIndex: u32) -> VertexOutput {
  let corners = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(-0.18, 1.0),
    vec2<f32>(1.0, 0.0), vec2<f32>(0.18, 1.0), vec2<f32>(-0.18, 1.0)
  );
  let corner = corners[vertexIndex];
  let blade = foliageInstances[instanceIndex];
  let root = blade.rootAndHeight.xyz;
  let height = blade.rootAndHeight.w;
  let width = blade.shapeAndBend.x;
  let yaw = blade.shapeAndBend.y;
  let bend = blade.shapeAndBend.zw;
  let t = corner.y;
  let control = root + vec3<f32>(bend.x * height * 0.48, height * 0.53, bend.y * height * 0.48);
  let tip = root + vec3<f32>(bend.x * height, height, bend.y * height);
  let curve = mix(mix(root, control, t), mix(control, tip, t), t);
  let widthDirection = vec3<f32>(cos(yaw), 0.0, sin(yaw));
  let taperedWidth = width * corner.x * (1.0 - 0.82 * t);
  let worldPosition = curve + widthDirection * taperedWidth;
  let windNormalTilt = normalize(vec3<f32>(-bend.x * 0.32 - sin(yaw) * 0.12, 1.0, -bend.y * 0.32 + cos(yaw) * 0.12));
  var output: VertexOutput;
  output.clipPosition = uniforms.viewProjection * vec4<f32>(worldPosition, 1.0);
  output.uv = vec2<f32>(corner.x * 0.5 + 0.5, t);
  output.worldPosition = worldPosition;
  output.worldNormal = windNormalTilt;
  output.bendAmount = length(bend);
  return output;
}

@fragment
fn foliageFragment(input: VertexOutput, @builtin(front_facing) frontFacing: bool) -> @location(0) vec4<f32> {
  let bladeShape = 1.0 - smoothstep(0.76, 1.0, abs(input.uv.x * 2.0 - 1.0));
  if (bladeShape < 0.04) { discard; }
  let heightColor = mix(uniforms.baseColor.rgb, uniforms.tipColor.rgb, smoothstep(0.04, 1.0, input.uv.y));
  let normal = normalize(select(-input.worldNormal, input.worldNormal, frontFacing));
  let lightDirection = normalize(vec3<f32>(-0.42, 0.82, -0.37));
  let viewDirection = normalize(uniforms.cameraTime.xyz - input.worldPosition);
  let diffuse = 0.36 + 0.64 * max(dot(normal, lightDirection), 0.0);
  let rootAO = mix(0.54, 1.0, smoothstep(0.0, 0.28, input.uv.y));
  let sheen = pow(max(dot(reflect(-lightDirection, normal), viewDirection), 0.0), 24.0) * (0.12 + input.uv.y * 0.28);
  let backlitSubsurface = pow(max(dot(-lightDirection, viewDirection), 0.0), 2.0) * uniforms.optics.x * (0.25 + 0.75 * input.uv.y);
  let color = heightColor * diffuse * rootAO + vec3<f32>(sheen) + uniforms.tipColor.rgb * backlitSubsurface;
  let coverage = bladeShape * smoothstep(0.0, 0.045, input.uv.y);
  return vec4<f32>(color, coverage);
}
`;

interface GPUBufferLike { destroy?: () => void; }
interface GPUPipelineLike { getBindGroupLayout(index: number): unknown; }
interface GPUDeviceLike {
  queue: { writeBuffer(buffer: unknown, offset: number, data: ArrayBufferView): void };
  createBuffer(descriptor: { label: string; size: number; usage: number }): GPUBufferLike;
  createShaderModule(descriptor: { label: string; code: string }): unknown;
  createComputePipeline(descriptor: Record<string, unknown>): GPUPipelineLike;
  createRenderPipeline(descriptor: Record<string, unknown>): GPUPipelineLike;
  createBindGroup(descriptor: { label: string; layout: unknown; entries: readonly { binding: number; resource: unknown }[] }): unknown;
}
interface ComputePassLike {
  setPipeline(pipeline: GPUPipelineLike): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  end(): void;
}
interface CommandEncoderLike {
  beginComputePass(descriptor?: { label?: string }): ComputePassLike;
  clearBuffer?(buffer: GPUBufferLike, offset?: number, size?: number): void;
}
interface RenderPassLike {
  setPipeline(pipeline: GPUPipelineLike): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  drawIndirect(buffer: GPUBufferLike, offset: number): void;
}

const BUFFER_STORAGE = 0x0080;
const BUFFER_UNIFORM = 0x0040;
const BUFFER_COPY_DST = 0x0008;
const BUFFER_INDIRECT = 0x0100;
const INSTANCE_BYTES = 32;
const UNIFORM_FLOATS = 68;
const WORKGROUP_SIZE = 64;
const TRAMPLE_CAPACITY = 128;

function asDevice(device: object): GPUDeviceLike { return device as unknown as GPUDeviceLike; }

function readVector(values: ArrayLike<number> | undefined, count: number, fallback: readonly number[], name: string): number[] {
  if (values === undefined) return [...fallback];
  if (values.length !== count) throw new TypeError(`${name} must contain ${count} values`);
  const result = Array.from({ length: count }, (_, index) => values[index] ?? Number.NaN);
  if (result.some((value) => !Number.isFinite(value))) throw new TypeError(`${name} values must be finite`);
  return result;
}

function flattenFrustum(values: FoliageFrameParams["frustumPlanes"]): number[] {
  if (values === undefined) return Array.from({ length: 24 }, () => 0);
  if (values.length === 6 && typeof values[0] !== "number") {
    const flat: number[] = [];
    for (let index = 0; index < 6; index++) flat.push(...readVector(values[index] as ArrayLike<number>, 4, [0, 0, 0, 0], `frustumPlanes[${index}]`));
    return flat;
  }
  return readVector(values as ArrayLike<number>, 24, Array.from({ length: 24 }, () => 0), "frustumPlanes");
}

export function createFoliageController(device: object, config: Partial<FoliageConfig> = {}): FoliageController {
  const gpu = asDevice(device);
  const settings = validateFoliageConfig(config);
  const label = "procedural-foliage";
  const instanceBuffer = gpu.createBuffer({ label: `${label}-instances`, size: settings.bladeCount * INSTANCE_BYTES, usage: BUFFER_STORAGE });
  const indirectBuffer = gpu.createBuffer({ label: `${label}-indirect-draw`, size: 16, usage: BUFFER_STORAGE | BUFFER_INDIRECT | BUFFER_COPY_DST });
  const uniformBuffer = gpu.createBuffer({ label: `${label}-uniforms`, size: UNIFORM_FLOATS * Float32Array.BYTES_PER_ELEMENT, usage: BUFFER_UNIFORM | BUFFER_COPY_DST });
  const trampleBuffer = gpu.createBuffer({ label: `${label}-trample-ring`, size: TRAMPLE_CAPACITY * 32, usage: BUFFER_STORAGE | BUFFER_COPY_DST });
  const uniformData = new Float32Array(UNIFORM_FLOATS);
  uniformData.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 0);
  uniformData.set([0, 0, 0, 0], 40);
  uniformData.set([0, settings.bladeCount, 1, 0], 44);
  uniformData.set([settings.fieldSize, settings.bladeHeight, settings.bladeWidth, settings.lodDistance], 48);
  uniformData.set([settings.windStrength, settings.windSpeed, settings.trampleRadius, 1], 52);
  uniformData.set([...settings.baseColor, 1], 56);
  uniformData.set([...settings.tipColor, 1], 60);
  uniformData.set([settings.subsurfaceStrength, 0, 0, 0], 64);
  const trampleData = new Float32Array(TRAMPLE_CAPACITY * 8);
  gpu.queue.writeBuffer(uniformBuffer, 0, uniformData);
  gpu.queue.writeBuffer(trampleBuffer, 0, trampleData);
  gpu.queue.writeBuffer(indirectBuffer, 0, new Uint32Array([6, 0, 0, 0]));

  const computeModule = gpu.createShaderModule({ label: `${label}-simulation-shader`, code: WGSL_FOLIAGE_SIM_COMPUTE });
  const renderModule = gpu.createShaderModule({ label: `${label}-render-shader`, code: WGSL_FOLIAGE_RENDER });
  const computePipeline = gpu.createComputePipeline({
    label: `${label}-simulation-pipeline`,
    layout: "auto",
    compute: { module: computeModule, entryPoint: "simulateFoliage" },
  });
  const renderPipeline = gpu.createRenderPipeline({
    label: `${label}-render-pipeline`,
    layout: "auto",
    vertex: { module: renderModule, entryPoint: "foliageVertex" },
    fragment: { module: renderModule, entryPoint: "foliageFragment", targets: [{ format: "rgba8unorm", blend: {
      color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha", operation: "add" },
      alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
    } }] },
    primitive: { topology: "triangle-list", cullMode: "none" },
  });
  const computeBindGroup = gpu.createBindGroup({
    label: `${label}-simulation-bind-group`,
    layout: computePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: instanceBuffer } },
      { binding: 1, resource: { buffer: indirectBuffer } },
      { binding: 2, resource: { buffer: uniformBuffer } },
      { binding: 3, resource: { buffer: trampleBuffer } },
    ],
  });
  const renderBindGroup = gpu.createBindGroup({
    label: `${label}-render-bind-group`,
    layout: renderPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: instanceBuffer } },
      { binding: 1, resource: { buffer: uniformBuffer } },
    ],
  });
  const buffers = [instanceBuffer, indirectBuffer, uniformBuffer, trampleBuffer];
  let trampleWriteIndex = 0;
  let trampleStamps = 0;
  let frameCount = 0;
  let simulationTime = 0;
  let disposed = false;

  function assertLive(): void {
    if (disposed) throw new Error("foliage controller has been disposed");
  }

  return {
    stampTrample(x: number, z: number, radius = settings.trampleRadius, strength = 1): void {
      assertLive();
      finiteInRange(x, "x", -Number.MAX_VALUE, Number.MAX_VALUE);
      finiteInRange(z, "z", -Number.MAX_VALUE, Number.MAX_VALUE);
      finiteInRange(radius, "radius", Number.MIN_VALUE);
      finiteInRange(strength, "strength", 0, 1);
      const stampOffset = trampleWriteIndex * 8;
      trampleData.set([x, z, radius, strength, simulationTime, 2.8, 1, 0], stampOffset);
      gpu.queue.writeBuffer(trampleBuffer, stampOffset * Float32Array.BYTES_PER_ELEMENT, trampleData.subarray(stampOffset, stampOffset + 8));
      trampleWriteIndex = (trampleWriteIndex + 1) % TRAMPLE_CAPACITY;
      trampleStamps++;
    },
    recordSim(encoder: object, frameParams: FoliageFrameParams = {}): void {
      assertLive();
      const deltaTime = frameParams.deltaTime ?? 1 / 60;
      finiteInRange(deltaTime, "deltaTime", 0);
      simulationTime = frameParams.time ?? simulationTime + deltaTime;
      finiteInRange(simulationTime, "time", 0);
      const camera = readVector(frameParams.cameraPosition, 3, [0, 2, 0], "cameraPosition");
      const matrix = readVector(frameParams.viewProjection, 16, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], "viewProjection");
      uniformData.set(matrix, 0);
      uniformData.set(flattenFrustum(frameParams.frustumPlanes), 16);
      uniformData.set([...camera, simulationTime], 40);
      uniformData.set([deltaTime, settings.bladeCount, 1, Math.min(trampleStamps, TRAMPLE_CAPACITY)], 44);
      gpu.queue.writeBuffer(uniformBuffer, 0, uniformData);
      const commandEncoder = encoder as CommandEncoderLike;
      if (commandEncoder.clearBuffer) commandEncoder.clearBuffer(indirectBuffer, 4, 4);
      else gpu.queue.writeBuffer(indirectBuffer, 4, new Uint32Array([0]));
      const computePass = commandEncoder.beginComputePass({ label: `${label}-simulation` });
      computePass.setPipeline(computePipeline);
      computePass.setBindGroup(0, computeBindGroup);
      computePass.dispatchWorkgroups(Math.ceil(settings.bladeCount / WORKGROUP_SIZE));
      computePass.end();
      frameCount++;
    },
    recordDraw(renderPass: object): void {
      assertLive();
      const pass = renderPass as RenderPassLike;
      pass.setPipeline(renderPipeline);
      pass.setBindGroup(0, renderBindGroup);
      pass.drawIndirect(indirectBuffer, 0);
    },
    stats(): FoliageStats {
      return {
        bladeCount: settings.bladeCount,
        instanceCapacity: settings.bladeCount,
        visibleInstances: null,
        frameCount,
        trampleStamps,
        trampleWriteIndex,
        disposed,
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const buffer of buffers) buffer.destroy?.();
    },
  };
}
