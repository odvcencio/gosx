export interface WaterWakeEmitter {
  /** Emitter position in the water plane's world-space x/z coordinates. */
  x: number;
  z: number;
  /** Unit heading in the water plane; the wake trails opposite this direction. */
  directionX: number;
  directionZ: number;
  speed: number;
  strength: number;
  /** Half-width of the wake at its origin, in world units. */
  width: number;
  foam: number;
}

export interface WaterCausticsConfig {
  depth: number;
  iorRed: number;
  iorGreen: number;
  iorBlue: number;
  absorption: readonly [number, number, number];
  intensity: number;
  maxIntensity: number;
}

export interface WaterWakeConfig {
  resolution: number;
  worldSize: number;
  waveSpeed: number;
  damping: number;
  foamDecay: number;
  boundaryDamping: number;
  maxEmitters: number;
  caustics: WaterCausticsConfig;
}

export interface WaterWakeController {
  step(encoder: object, dt: number, emitters?: readonly WaterWakeEmitter[]): void;
  causticsView(): unknown;
  dispose(): void;
}

const DEFAULT_CAUSTICS: WaterCausticsConfig = {
  depth: 8,
  iorRed: 1.331,
  iorGreen: 1.333,
  iorBlue: 1.337,
  absorption: [0.16, 0.075, 0.035],
  intensity: 1,
  maxIntensity: 20,
};

const DEFAULT_WAKE_CONFIG: WaterWakeConfig = {
  resolution: 256,
  worldSize: 64,
  waveSpeed: 5,
  damping: 0.65,
  foamDecay: 1.2,
  boundaryDamping: 0.08,
  maxEmitters: 64,
  caustics: DEFAULT_CAUSTICS,
};

const BUFFER_STORAGE = 0x0080;
const BUFFER_UNIFORM = 0x0040;
const BUFFER_COPY_DST = 0x0008;
const TEXTURE_BINDING = 0x0004;
const TEXTURE_COPY_DST = 0x0002;
const TEXTURE_STORAGE_BINDING = 0x0008;

const SIMULATION_UNIFORM_FLOATS = 12;
const CAUSTICS_UNIFORM_FLOATS = 16;
const EMITTER_FLOATS = 8;
const EMITTER_BYTES = EMITTER_FLOATS * Float32Array.BYTES_PER_ELEMENT;

export function defaultWaterWakeConfig(): WaterWakeConfig {
  return {
    ...DEFAULT_WAKE_CONFIG,
    caustics: { ...DEFAULT_CAUSTICS, absorption: [...DEFAULT_CAUSTICS.absorption] as [number, number, number] },
  };
}

function finiteRange(value: number, name: string, minimum: number, maximum = Number.POSITIVE_INFINITY): number {
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be finite and in [${minimum}, ${maximum}]`);
  }
  return value;
}

function validateWakeConfig(config: Partial<WaterWakeConfig> & { caustics?: Partial<WaterCausticsConfig> } = {}): WaterWakeConfig {
  const defaults = defaultWaterWakeConfig();
  const resolution = config.resolution ?? defaults.resolution;
  const maxEmitters = config.maxEmitters ?? defaults.maxEmitters;
  if (!Number.isSafeInteger(resolution) || resolution < 8 || resolution > 8192) {
    throw new RangeError("resolution must be a safe integer in [8, 8192]");
  }
  if (!Number.isSafeInteger(maxEmitters) || maxEmitters < 1 || maxEmitters > 65535) {
    throw new RangeError("maxEmitters must be a positive uint16 safe integer");
  }
  const causticsInput: Partial<WaterCausticsConfig> = config.caustics ?? {};
  const absorption = causticsInput.absorption ?? defaults.caustics.absorption;
  if (!Array.isArray(absorption) || absorption.length !== 3) {
    throw new TypeError("caustics.absorption must contain three wavelength coefficients");
  }
  const caustics: WaterCausticsConfig = {
    depth: finiteRange(causticsInput.depth ?? defaults.caustics.depth, "caustics.depth", Number.MIN_VALUE),
    iorRed: finiteRange(causticsInput.iorRed ?? defaults.caustics.iorRed, "caustics.iorRed", 1, 2),
    iorGreen: finiteRange(causticsInput.iorGreen ?? defaults.caustics.iorGreen, "caustics.iorGreen", 1, 2),
    iorBlue: finiteRange(causticsInput.iorBlue ?? defaults.caustics.iorBlue, "caustics.iorBlue", 1, 2),
    absorption: absorption.map((value, channel) => finiteRange(value, `caustics.absorption[${channel}]`, 0)) as [number, number, number],
    intensity: finiteRange(causticsInput.intensity ?? defaults.caustics.intensity, "caustics.intensity", 0),
    maxIntensity: finiteRange(causticsInput.maxIntensity ?? defaults.caustics.maxIntensity, "caustics.maxIntensity", Number.MIN_VALUE),
  };
  if (caustics.intensity > caustics.maxIntensity) throw new RangeError("caustics.intensity cannot exceed maxIntensity");
  return {
    resolution,
    worldSize: finiteRange(config.worldSize ?? defaults.worldSize, "worldSize", Number.MIN_VALUE),
    waveSpeed: finiteRange(config.waveSpeed ?? defaults.waveSpeed, "waveSpeed", 0),
    damping: finiteRange(config.damping ?? defaults.damping, "damping", 0),
    foamDecay: finiteRange(config.foamDecay ?? defaults.foamDecay, "foamDecay", 0),
    boundaryDamping: finiteRange(config.boundaryDamping ?? defaults.boundaryDamping, "boundaryDamping", 0, 1),
    maxEmitters,
    caustics,
  };
}

/** Pack each emitter as position, heading, speed, strength, wake half-width, and foam. */
export function packWakeEmitters(emitters: readonly WaterWakeEmitter[], maxEmitters: number): Float32Array {
  if (!Number.isSafeInteger(maxEmitters) || maxEmitters < 1 || maxEmitters > 65535) {
    throw new RangeError("maxEmitters must be a positive uint16 safe integer");
  }
  if (!Array.isArray(emitters)) throw new TypeError("emitters must be an array");
  const packed = new Float32Array(maxEmitters * EMITTER_FLOATS);
  const count = Math.min(emitters.length, maxEmitters);
  for (let index = 0; index < count; index++) {
    const emitter = emitters[index];
    if (!emitter || typeof emitter !== "object") throw new TypeError(`emitter ${index} must be an object`);
    const x = finiteRange(emitter.x, `emitters[${index}].x`, -Number.MAX_VALUE, Number.MAX_VALUE);
    const z = finiteRange(emitter.z, `emitters[${index}].z`, -Number.MAX_VALUE, Number.MAX_VALUE);
    const directionX = finiteRange(emitter.directionX, `emitters[${index}].directionX`, -Number.MAX_VALUE, Number.MAX_VALUE);
    const directionZ = finiteRange(emitter.directionZ, `emitters[${index}].directionZ`, -Number.MAX_VALUE, Number.MAX_VALUE);
    const directionLength = Math.hypot(directionX, directionZ);
    if (directionLength === 0) throw new RangeError(`emitter ${index} direction must not be zero`);
    const speed = finiteRange(emitter.speed, `emitters[${index}].speed`, 0);
    const strength = finiteRange(emitter.strength, `emitters[${index}].strength`, -Number.MAX_VALUE, Number.MAX_VALUE);
    const width = finiteRange(emitter.width, `emitters[${index}].width`, Number.MIN_VALUE);
    const foam = finiteRange(emitter.foam, `emitters[${index}].foam`, 0);
    packed.set([x, z, directionX / directionLength, directionZ / directionLength, speed, strength, width, foam], index * EMITTER_FLOATS);
  }
  return packed;
}

export const WGSL_WATER_WAKE_SIM_COMPUTE = /* wgsl */ `
struct WakeEmitter {
  position: vec2<f32>,
  direction: vec2<f32>,
  motion: vec4<f32>,
};

struct WakeUniforms {
  gridAndCount: vec4<f32>,
  step: vec4<f32>,
  dynamics: vec4<f32>,
};

@group(0) @binding(0) var sourceState: texture_2d<f32>;
@group(0) @binding(1) var destinationState: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<storage, read> wakeEmitters: array<WakeEmitter>;
@group(0) @binding(3) var<uniform> uniforms: WakeUniforms;

fn clampCell(cell: vec2<i32>, dimensions: vec2<i32>) -> vec2<i32> {
  return clamp(cell, vec2<i32>(0), dimensions - vec2<i32>(1));
}

fn kelvinWake(world: vec2<f32>, emitter: WakeEmitter, time: f32, cellSize: f32) -> vec2<f32> {
  let relative = world - emitter.position;
  let along = dot(relative, emitter.direction);
  let across = emitter.direction.x * relative.y - emitter.direction.y * relative.x;
  let behind = max(-along, 0.0);
  let width = max(emitter.motion.z + behind * 0.42, cellSize);
  let trailing = smoothstep(0.0, cellSize * 2.0, behind);
  let envelope = exp(-behind * 0.085) * exp(-(across * across) / (2.0 * width * width)) * trailing;
  let phase = behind * 2.2 - abs(across) * 0.8 - time * emitter.motion.x * 1.4;
  let crest = sin(phase);
  let impulse = crest * envelope * emitter.motion.y;
  let foamStamp = abs(crest) * envelope * emitter.motion.w * abs(emitter.motion.y);
  return vec2<f32>(impulse, foamStamp);
}

@compute @workgroup_size(8, 8, 1)
fn simulateWaterWakes(@builtin(global_invocation_id) id: vec3<u32>) {
  let resolution = vec2<u32>(u32(uniforms.gridAndCount.x), u32(uniforms.gridAndCount.y));
  if (id.x >= resolution.x || id.y >= resolution.y) { return; }
  let dimensions = vec2<i32>(resolution);
  let cell = vec2<i32>(id.xy);
  let left = textureLoad(sourceState, clampCell(cell + vec2<i32>(-1, 0), dimensions), 0).x;
  let right = textureLoad(sourceState, clampCell(cell + vec2<i32>(1, 0), dimensions), 0).x;
  let up = textureLoad(sourceState, clampCell(cell + vec2<i32>(0, -1), dimensions), 0).x;
  let down = textureLoad(sourceState, clampCell(cell + vec2<i32>(0, 1), dimensions), 0).x;
  let state = textureLoad(sourceState, cell, 0);
  let dt = uniforms.step.x;
  let cellSize = uniforms.step.y;
  let waveSpeed = uniforms.step.z;
  let laplacian = (left + right + up + down - 4.0 * state.x) / (cellSize * cellSize);
  var velocity = (state.y + waveSpeed * waveSpeed * laplacian * dt) * exp(-uniforms.step.w * dt);
  var height = state.x + velocity * dt;
  let worldSize = uniforms.dynamics.z;
  let world = (vec2<f32>(id.xy) + vec2<f32>(0.5)) * cellSize - vec2<f32>(worldSize * 0.5);
  let emitterCount = u32(uniforms.gridAndCount.z);
  var foamSource = 0.0;
  for (var index = 0u; index < emitterCount; index = index + 1u) {
    let stamp = kelvinWake(world, wakeEmitters[index], uniforms.dynamics.w, cellSize);
    velocity = velocity + stamp.x * dt * 5.0;
    foamSource = foamSource + stamp.y;
  }
  height = state.x + velocity * dt;

  let gradient = vec2<f32>(right - left, down - up) / (2.0 * cellSize);
  let flow = -gradient * waveSpeed;
  let backtrace = vec2<f32>(id.xy) - flow * (dt / cellSize);
  let foamCell = clampCell(vec2<i32>(round(backtrace)), dimensions);
  let advectedFoam = textureLoad(sourceState, foamCell, 0).z;
  let foamDecay = uniforms.dynamics.x;
  var foam = advectedFoam * exp(-foamDecay * dt) + foamSource;

  let edge = min(min(f32(id.x), f32(id.y)), min(f32(resolution.x - 1u - id.x), f32(resolution.y - 1u - id.y)));
  let spongeWidth = max(f32(min(resolution.x, resolution.y)) * 0.08, 1.0);
  let sponge = mix(uniforms.dynamics.y, 1.0, smoothstep(0.0, spongeWidth, edge));
  velocity = velocity * sponge;
  height = mix(height, 0.0, (1.0 - sponge) * 0.15);
  foam = clamp(foam * sponge, 0.0, 1.0);
  textureStore(destinationState, cell, vec4<f32>(height, velocity, foam, 0.0));
}
`;

export const WGSL_WATER_CAUSTICS_REFRACT = /* wgsl */ `
struct CausticsUniforms {
  gridAndDepth: vec4<f32>,
  optics: vec4<f32>,
  ior: vec4<f32>,
  absorption: vec4<f32>,
};

@group(0) @binding(0) var surfaceState: texture_2d<f32>;
@group(0) @binding(1) var causticsOutput: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<uniform> uniforms: CausticsUniforms;

fn clampSurfaceCell(cell: vec2<i32>, dimensions: vec2<i32>) -> vec2<i32> {
  return clamp(cell, vec2<i32>(0), dimensions - vec2<i32>(1));
}

fn surfaceHeight(cell: vec2<i32>, dimensions: vec2<i32>) -> f32 {
  return textureLoad(surfaceState, clampSurfaceCell(cell, dimensions), 0).x;
}

fn refractedProjection(cell: vec2<i32>, dimensions: vec2<i32>, wavelengthIOR: f32) -> vec2<f32> {
  let cellSize = uniforms.optics.y;
  let hLeft = surfaceHeight(cell + vec2<i32>(-1, 0), dimensions);
  let hRight = surfaceHeight(cell + vec2<i32>(1, 0), dimensions);
  let hUp = surfaceHeight(cell + vec2<i32>(0, -1), dimensions);
  let hDown = surfaceHeight(cell + vec2<i32>(0, 1), dimensions);
  let slope = vec2<f32>(hRight - hLeft, hDown - hUp) / (2.0 * cellSize);
  let normal = normalize(vec3<f32>(-slope.x, 1.0, -slope.y));
  let incident = vec3<f32>(0.0, -1.0, 0.0);
  let refracted = refract(incident, normal, 1.0 / wavelengthIOR);
  let depth = uniforms.optics.x;
  let travel = depth / max(-refracted.y, 0.05);
  let surfacePosition = (vec2<f32>(cell) + vec2<f32>(0.5)) * cellSize;
  return surfacePosition + refracted.xz * travel;
}

fn convergenceIntensity(cell: vec2<i32>, dimensions: vec2<i32>, wavelengthIOR: f32) -> f32 {
  let xStep = vec2<i32>(1, 0);
  let zStep = vec2<i32>(0, 1);
  let cellSize = uniforms.optics.y;
  let projectedLeft = refractedProjection(cell - xStep, dimensions, wavelengthIOR);
  let projectedRight = refractedProjection(cell + xStep, dimensions, wavelengthIOR);
  let projectedUp = refractedProjection(cell - zStep, dimensions, wavelengthIOR);
  let projectedDown = refractedProjection(cell + zStep, dimensions, wavelengthIOR);
  let derivativeX = (projectedRight - projectedLeft) / (2.0 * cellSize);
  let derivativeZ = (projectedDown - projectedUp) / (2.0 * cellSize);
  let jacobian = derivativeX.x * derivativeZ.y - derivativeZ.x * derivativeX.y;
  let focus = 1.0 / max(abs(jacobian), 0.025);
  return clamp((focus - 0.45) * uniforms.optics.z, 0.0, uniforms.optics.w);
}

@compute @workgroup_size(8, 8, 1)
fn computeWaterCaustics(@builtin(global_invocation_id) id: vec3<u32>) {
  let resolution = vec2<u32>(u32(uniforms.gridAndDepth.x), u32(uniforms.gridAndDepth.y));
  if (id.x >= resolution.x || id.y >= resolution.y) { return; }
  let dimensions = vec2<i32>(resolution);
  let cell = vec2<i32>(id.xy);
  let redFocus = convergenceIntensity(cell, dimensions, uniforms.ior.x);
  let greenFocus = convergenceIntensity(cell, dimensions, uniforms.ior.y);
  let blueFocus = convergenceIntensity(cell, dimensions, uniforms.ior.z);
  let depth = uniforms.optics.x;
  let beerLambert = exp(-uniforms.absorption.xyz * depth);
  let chromaticCaustics = vec3<f32>(redFocus, greenFocus, blueFocus) * beerLambert;
  textureStore(causticsOutput, cell, vec4<f32>(chromaticCaustics, 1.0));
}
`;

type GPUBufferLike = { destroy(): void };
type GPUTextureLike = { createView(): unknown; destroy(): void };
type GPUComputePipelineLike = { getBindGroupLayout(index: number): unknown };
type GPUQueueLike = {
  writeBuffer(buffer: unknown, offset: number, data: ArrayBufferView): void;
  writeTexture(destination: { texture: unknown }, data: ArrayBufferView, layout: { offset: number; bytesPerRow: number; rowsPerImage: number }, size: { width: number; height: number; depthOrArrayLayers: number }): void;
};
type GPUDeviceLike = {
  queue: GPUQueueLike;
  createBuffer(descriptor: { label: string; size: number; usage: number }): GPUBufferLike;
  createTexture(descriptor: { label: string; size: { width: number; height: number; depthOrArrayLayers: number }; format: string; usage: number }): GPUTextureLike;
  createShaderModule(descriptor: { label: string; code: string }): unknown;
  createComputePipeline(descriptor: Record<string, unknown>): GPUComputePipelineLike;
  createBindGroup(descriptor: { label: string; layout: unknown; entries: readonly { binding: number; resource: unknown }[] }): unknown;
};
type GPUComputePassLike = {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroups(x: number, y: number, z?: number): void;
  end(): void;
};
type GPUCommandEncoderLike = { beginComputePass(): GPUComputePassLike };

function initializeTexture(gpu: GPUDeviceLike, texture: GPUTextureLike, resolution: number): void {
  const zeroPixels = new Uint16Array(resolution * resolution * 4);
  gpu.queue.writeTexture(
    { texture },
    zeroPixels,
    { offset: 0, bytesPerRow: resolution * 8, rowsPerImage: resolution },
    { width: resolution, height: resolution, depthOrArrayLayers: 1 },
  );
}

export function createWaterWakeController(
  device: object,
  config: Partial<WaterWakeConfig> & { caustics?: Partial<WaterCausticsConfig> } = {},
): WaterWakeController {
  const gpu = device as GPUDeviceLike;
  const settings = validateWakeConfig(config);
  const resolution = settings.resolution;
  const label = "water-wakes";
  const stateTextures = [0, 1].map((index) => gpu.createTexture({
    label: `${label}-state-${index}`,
    size: { width: resolution, height: resolution, depthOrArrayLayers: 1 },
    format: "rgba16float",
    usage: TEXTURE_BINDING | TEXTURE_COPY_DST | TEXTURE_STORAGE_BINDING,
  }));
  const causticsTexture = gpu.createTexture({
    label: `${label}-caustics`,
    size: { width: resolution, height: resolution, depthOrArrayLayers: 1 },
    format: "rgba16float",
    usage: TEXTURE_BINDING | TEXTURE_COPY_DST | TEXTURE_STORAGE_BINDING,
  });
  for (const texture of [...stateTextures, causticsTexture]) initializeTexture(gpu, texture, resolution);
  const stateViews = stateTextures.map((texture) => texture.createView());
  const causticsView = causticsTexture.createView();
  const emitterBuffer = gpu.createBuffer({ label: `${label}-emitters`, size: settings.maxEmitters * EMITTER_BYTES, usage: BUFFER_STORAGE | BUFFER_COPY_DST });
  const simulationUniformBuffer = gpu.createBuffer({ label: `${label}-simulation-uniforms`, size: SIMULATION_UNIFORM_FLOATS * 4, usage: BUFFER_UNIFORM | BUFFER_COPY_DST });
  const causticsUniformBuffer = gpu.createBuffer({ label: `${label}-caustics-uniforms`, size: CAUSTICS_UNIFORM_FLOATS * 4, usage: BUFFER_UNIFORM | BUFFER_COPY_DST });
  const initialEmitters = new Float32Array(settings.maxEmitters * EMITTER_FLOATS);
  gpu.queue.writeBuffer(emitterBuffer, 0, initialEmitters);

  const simulationUniforms = new Float32Array(SIMULATION_UNIFORM_FLOATS);
  const causticsUniforms = new Float32Array(CAUSTICS_UNIFORM_FLOATS);
  causticsUniforms.set([resolution, resolution, settings.maxEmitters, 0], 0);
  causticsUniforms.set([settings.caustics.depth, settings.worldSize / resolution, settings.caustics.intensity, settings.caustics.maxIntensity], 4);
  causticsUniforms.set([settings.caustics.iorRed, settings.caustics.iorGreen, settings.caustics.iorBlue, 0], 8);
  causticsUniforms.set([...settings.caustics.absorption, 0], 12);
  gpu.queue.writeBuffer(causticsUniformBuffer, 0, causticsUniforms);

  const simulationModule = gpu.createShaderModule({ label: `${label}-simulation-shader`, code: WGSL_WATER_WAKE_SIM_COMPUTE });
  const causticsModule = gpu.createShaderModule({ label: `${label}-caustics-shader`, code: WGSL_WATER_CAUSTICS_REFRACT });
  const simulationPipeline = gpu.createComputePipeline({
    label: `${label}-simulation-pipeline`,
    layout: "auto",
    compute: { module: simulationModule, entryPoint: "simulateWaterWakes" },
  });
  const causticsPipeline = gpu.createComputePipeline({
    label: `${label}-caustics-pipeline`,
    layout: "auto",
    compute: { module: causticsModule, entryPoint: "computeWaterCaustics" },
  });
  const simulationBindGroups = stateViews.map((sourceView, index) => gpu.createBindGroup({
    label: `${label}-simulation-bind-group-${index}`,
    layout: simulationPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: sourceView },
      { binding: 1, resource: stateViews[1 - index] },
      { binding: 2, resource: { buffer: emitterBuffer } },
      { binding: 3, resource: { buffer: simulationUniformBuffer } },
    ],
  }));
  const causticsBindGroups = stateViews.map((surfaceView, index) => gpu.createBindGroup({
    label: `${label}-caustics-bind-group-${index}`,
    layout: causticsPipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: surfaceView },
      { binding: 1, resource: causticsView },
      { binding: 2, resource: { buffer: causticsUniformBuffer } },
    ],
  }));

  const allTextures = [...stateTextures, causticsTexture];
  const allBuffers = [emitterBuffer, simulationUniformBuffer, causticsUniformBuffer];
  let currentState = 0;
  let simulationTime = 0;
  let disposed = false;
  const assertLive = (): void => {
    if (disposed) throw new Error("water wake controller has been disposed");
  };

  return {
    step(encoder: object, dt: number, emitters: readonly WaterWakeEmitter[] = []): void {
      assertLive();
      finiteRange(dt, "dt", 0);
      const packedEmitters = packWakeEmitters(emitters, settings.maxEmitters);
      simulationTime += dt;
      const emitterCount = Math.min(emitters.length, settings.maxEmitters);
      gpu.queue.writeBuffer(emitterBuffer, 0, packedEmitters);
      simulationUniforms.set([resolution, resolution, emitterCount, 0], 0);
      simulationUniforms.set([dt, settings.worldSize / resolution, settings.waveSpeed, settings.damping], 4);
      simulationUniforms.set([settings.foamDecay, settings.boundaryDamping, settings.worldSize, simulationTime], 8);
      gpu.queue.writeBuffer(simulationUniformBuffer, 0, simulationUniforms);

      const commandEncoder = encoder as GPUCommandEncoderLike;
      const simulationPass = commandEncoder.beginComputePass();
      simulationPass.setPipeline(simulationPipeline);
      simulationPass.setBindGroup(0, simulationBindGroups[currentState]);
      const workgroups = Math.ceil(resolution / 8);
      simulationPass.dispatchWorkgroups(workgroups, workgroups, 1);
      simulationPass.end();

      currentState = 1 - currentState;
      const causticsPass = commandEncoder.beginComputePass();
      causticsPass.setPipeline(causticsPipeline);
      causticsPass.setBindGroup(0, causticsBindGroups[currentState]);
      causticsPass.dispatchWorkgroups(workgroups, workgroups, 1);
      causticsPass.end();
    },
    causticsView(): unknown {
      assertLive();
      return causticsView;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const buffer of allBuffers) buffer.destroy();
      for (const texture of allTextures) texture.destroy();
    },
  };
}
