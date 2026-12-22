/**
 * Standalone Selena curl-particle and cinematic post-processing effects for WebGPU.
 * The controllers deliberately own only the GPU resources they allocate.
 */
import { WebGPUFrameGraph } from "./webgpu-frame-graph.mts";

export const SELENA_CURL_PARTICLES_COMPUTE_WGSL = /* wgsl */ `
struct Particle {
  position: vec4f,
  velocity: vec4f,
};
struct EffectUniforms {
  deltaTime: f32,
  time: f32,
  particleCount: f32,
  attractorStrength: f32,
  attractor: vec4f,
  spring: f32,
  damping: f32,
  noiseScale: f32,
  particleSize: f32,
  viewProjection: mat4x4f,
  cameraRight: vec4f,
  cameraUp: vec4f,
  color: vec4f,
};
@group(0) @binding(0) var<storage, read> particlesIn: array<Particle>;
@group(0) @binding(1) var<storage, read_write> particlesOut: array<Particle>;
@group(0) @binding(2) var<uniform> effect: EffectUniforms;

fn hashCell(cell: vec3f) -> f32 {
  return fract(sin(dot(cell, vec3f(127.1, 311.7, 74.7))) * 43758.5453);
}
fn valueNoise(point: vec3f) -> f32 {
  let base = floor(point);
  let local = fract(point);
  let blend = local * local * (vec3f(3.0) - 2.0 * local);
  let c000 = hashCell(base + vec3f(0.0, 0.0, 0.0));
  let c100 = hashCell(base + vec3f(1.0, 0.0, 0.0));
  let c010 = hashCell(base + vec3f(0.0, 1.0, 0.0));
  let c110 = hashCell(base + vec3f(1.0, 1.0, 0.0));
  let c001 = hashCell(base + vec3f(0.0, 0.0, 1.0));
  let c101 = hashCell(base + vec3f(1.0, 0.0, 1.0));
  let c011 = hashCell(base + vec3f(0.0, 1.0, 1.0));
  let c111 = hashCell(base + vec3f(1.0, 1.0, 1.0));
  let lowZ = mix(mix(c000, c100, blend.x), mix(c010, c110, blend.x), blend.y);
  let highZ = mix(mix(c001, c101, blend.x), mix(c011, c111, blend.x), blend.y);
  return mix(lowZ, highZ, blend.z) * 2.0 - 1.0;
}
fn potential(point: vec3f) -> vec3f {
  return vec3f(
    valueNoise(point + vec3f(19.1, 3.7, 11.2)),
    valueNoise(point + vec3f(7.3, 29.4, 2.8)),
    valueNoise(point + vec3f(13.8, 5.1, 31.7))
  );
}
fn curlField(point: vec3f) -> vec3f {
  let stepSize = 0.035;
  let xStep = vec3f(stepSize, 0.0, 0.0);
  let yStep = vec3f(0.0, stepSize, 0.0);
  let zStep = vec3f(0.0, 0.0, stepSize);
  let left = potential(point - xStep);
  let right = potential(point + xStep);
  let down = potential(point - yStep);
  let up = potential(point + yStep);
  let back = potential(point - zStep);
  let front = potential(point + zStep);
  let scale = 0.5 / stepSize;
  return vec3f(
    (up.z - down.z - front.y + back.y) * scale,
    (front.x - back.x - right.z + left.z) * scale,
    (right.y - left.y - up.x + down.x) * scale
  );
}
@compute @workgroup_size(64, 1, 1)
fn updateParticles(@builtin(global_invocation_id) invocation: vec3u) {
  let index = invocation.x;
  if (f32(index) >= effect.particleCount) { return; }
  var particle = particlesIn[index];
  let dt = clamp(effect.deltaTime, 0.0, 0.05);
  let point = particle.position.xyz * effect.noiseScale + vec3f(effect.time * 0.12);
  let curl = curlField(point);
  let springForce = (effect.attractor.xyz - particle.position.xyz) * effect.spring * effect.attractorStrength;
  var velocity = particle.velocity.xyz + (curl + springForce) * dt;
  velocity = velocity * exp(-max(effect.damping, 0.0) * dt);
  let position = particle.position.xyz + velocity * dt;
  particle.position = vec4f(position, 1.0);
  particle.velocity = vec4f(velocity, particle.velocity.w);
  particlesOut[index] = particle;
}
`;

export const SELENA_CURL_PARTICLES_RENDER_WGSL = /* wgsl */ `
struct Particle {
  position: vec4f,
  velocity: vec4f,
};
struct EffectUniforms {
  deltaTime: f32,
  time: f32,
  particleCount: f32,
  attractorStrength: f32,
  attractor: vec4f,
  spring: f32,
  damping: f32,
  noiseScale: f32,
  particleSize: f32,
  viewProjection: mat4x4f,
  cameraRight: vec4f,
  cameraUp: vec4f,
  color: vec4f,
};
@group(0) @binding(0) var<storage, read> particles: array<Particle>;
@group(0) @binding(1) var<uniform> effect: EffectUniforms;
struct VertexOutput {
  @builtin(position) clipPosition: vec4f,
  @location(0) localPoint: vec2f,
  @location(1) tint: vec4f,
};
@vertex
fn particleVertex(@builtin(vertex_index) vertexIndex: u32, @builtin(instance_index) instanceIndex: u32) -> VertexOutput {
  let corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0)
  );
  let corner = corners[vertexIndex];
  let particle = particles[instanceIndex];
  let size = effect.particleSize * (1.0 + 0.15 * clamp(particle.velocity.w, -1.0, 1.0));
  let worldPosition = particle.position.xyz
    + effect.cameraRight.xyz * corner.x * size
    + effect.cameraUp.xyz * corner.y * size;
  var output: VertexOutput;
  output.clipPosition = effect.viewProjection * vec4f(worldPosition, 1.0);
  output.localPoint = corner;
  output.tint = effect.color;
  return output;
}
@fragment
fn particleFragment(input: VertexOutput) -> @location(0) vec4f {
  let radiusSquared = dot(input.localPoint, input.localPoint);
  let alpha = (1.0 - smoothstep(0.25, 1.0, radiusSquared)) * input.tint.a;
  let glow = 1.0 + 1.7 * exp(-5.0 * radiusSquared);
  return vec4f(input.tint.rgb * glow * alpha, alpha);
}
`;

export const SELENA_POST_CINEMATIC_WGSL = /* wgsl */ `
struct PostUniforms {
  resolution: vec2f,
  time: f32,
  bloomStrength: f32,
  chromaticAberration: f32,
  vignetteStrength: f32,
  grainStrength: f32,
  exposure: f32,
  depthFade: f32,
  linearOutput: f32,
};
@group(0) @binding(0) var sceneColor: texture_2d<f32>;
@group(0) @binding(1) var sceneDepth: texture_2d<f32>;
@group(0) @binding(2) var<uniform> post: PostUniforms;
struct FullscreenOutput {
  @builtin(position) clipPosition: vec4f,
};
@vertex
fn fullscreenVertex(@builtin(vertex_index) vertexIndex: u32) -> FullscreenOutput {
  let points = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var output: FullscreenOutput;
  output.clipPosition = vec4f(points[vertexIndex], 0.0, 1.0);
  return output;
}
fn agxInset(color: vec3f) -> vec3f {
  return vec3f(
    dot(color, vec3f(0.85662715, 0.09512124, 0.04825161)),
    dot(color, vec3f(0.13731897, 0.76124199, 0.10143904)),
    dot(color, vec3f(0.11189821, 0.07679942, 0.81130237))
  );
}
fn agxOutset(color: vec3f) -> vec3f {
  return vec3f(
    dot(color, vec3f(1.12710058, -0.11060664, -0.01649394)),
    dot(color, vec3f(-0.14132976, 1.15782370, -0.01649394)),
    dot(color, vec3f(-0.14132976, -0.11060664, 1.25193641))
  );
}
fn agxCurve(color: vec3f) -> vec3f {
  let inset = agxInset(max(color, vec3f(0.0)));
  let mapped = clamp((log2(max(inset, vec3f(1e-10))) + 12.47393) / 16.5, vec3f(0.0), vec3f(1.0));
  let square = mapped * mapped;
  let fourth = square * square;
  let fitted = 15.5 * fourth * square - 40.14 * fourth * mapped + 31.96 * fourth
    - 6.868 * square * mapped + 0.4298 * square + 0.1191 * mapped - 0.00232;
  let luma = dot(fitted, vec3f(0.2126, 0.7152, 0.0722));
  let look = mix(vec3f(luma), pow(max(fitted, vec3f(0.0)), vec3f(1.0 / 2.4)), 1.04);
  return clamp(agxOutset(look), vec3f(0.0), vec3f(1.0));
}
fn interleavedGradientNoise(pixel: vec2f, time: f32) -> f32 {
  let frameIndex = floor(time * 24.0);
  let animatedPixel = pixel + vec2f(frameIndex * 0.754877666, frameIndex * 0.569840296);
  return fract(52.9829189 * fract(dot(animatedPixel, vec2f(0.06711056, 0.00583715))));
}
fn brightAt(position: vec2i, colorSize: vec2i) -> vec3f {
  let safePosition = clamp(position, vec2i(0), colorSize - vec2i(1));
  return max(textureLoad(sceneColor, safePosition, 0).rgb - vec3f(1.0), vec3f(0.0));
}
@fragment
fn cinematicFragment(@builtin(position) fragmentPosition: vec4f) -> @location(0) vec4f {
  let colorSize = vec2i(textureDimensions(sceneColor));
  let pixel = clamp(vec2i(fragmentPosition.xy), vec2i(0), colorSize - vec2i(1));
  let depthSize = vec2i(textureDimensions(sceneDepth));
  let depthPixel = clamp(pixel, vec2i(0), depthSize - vec2i(1));
  let depthValue = textureLoad(sceneDepth, depthPixel, 0).r;
  let center = textureLoad(sceneColor, pixel, 0).rgb;
  let pixelTop = clamp(pixel + vec2i(0, -1), vec2i(0), colorSize - vec2i(1));
  let pixelBottom = clamp(pixel + vec2i(0, 1), vec2i(0), colorSize - vec2i(1));
  let pixelLeft = clamp(pixel + vec2i(-1, 0), vec2i(0), colorSize - vec2i(1));
  let pixelRight = clamp(pixel + vec2i(1, 0), vec2i(0), colorSize - vec2i(1));
  let glowTop = brightAt(pixelTop, colorSize);
  let glowBottom = brightAt(pixelBottom, colorSize);
  let glowLeft = brightAt(pixelLeft, colorSize);
  let glowRight = brightAt(pixelRight, colorSize);
  let glowTopLeft = brightAt(pixel + vec2i(-1, -1), colorSize);
  let glowTopRight = brightAt(pixel + vec2i(1, -1), colorSize);
  let glowBottomLeft = brightAt(pixel + vec2i(-1, 1), colorSize);
  let glowBottomRight = brightAt(pixel + vec2i(1, 1), colorSize);
  let centerGlow = max(center - vec3f(1.0), vec3f(0.0));
  let bloom = (centerGlow * 4.0 + (glowTop + glowBottom + glowLeft + glowRight) * 2.0
    + glowTopLeft + glowTopRight + glowBottomLeft + glowBottomRight) / 16.0;
  let warmHalation = bloom * vec3f(0.34, 0.075, 0.022);
  let streakDistance = max(i32(round(post.resolution.x * 0.025)), 4);
  let streakGlow = brightAt(pixel + vec2i(-streakDistance, 0), colorSize)
    + brightAt(pixel + vec2i(streakDistance, 0), colorSize)
    + brightAt(pixel + vec2i(-streakDistance * 2, 0), colorSize) * 0.5
    + brightAt(pixel + vec2i(streakDistance * 2, 0), colorSize) * 0.5;
  let streakEnergy = dot(streakGlow, vec3f(0.2126, 0.7152, 0.0722));
  let anamorphicStreak = vec3f(0.17, 0.19, 0.22) * streakEnergy * smoothstep(0.04, 0.5, streakEnergy) * 0.12 * post.bloomStrength;
  let lit = center + bloom * post.bloomStrength + warmHalation * post.bloomStrength + anamorphicStreak;
  let centered = fragmentPosition.xy / max(post.resolution, vec2f(1.0)) - vec2f(0.5);
  let radial = centered / max(length(centered), 0.0001);
  let depthScale = 1.0 + max(depthValue, 0.0) * post.depthFade;
  let shift = vec2i(round(radial * post.chromaticAberration * depthScale));
  let redPixel = clamp(pixel + shift, vec2i(0), colorSize - vec2i(1));
  let bluePixel = clamp(pixel - shift, vec2i(0), colorSize - vec2i(1));
  let fringe = vec3f(textureLoad(sceneColor, redPixel, 0).r - center.r, 0.0, textureLoad(sceneColor, bluePixel, 0).b - center.b);
  let separated = lit + fringe;
  let distanceFromCenter = length(centered);
  let vignette = 1.0 - post.vignetteStrength * smoothstep(0.25, 0.72, distanceFromCenter);
  let noise = (interleavedGradientNoise(fragmentPosition.xy, post.time) - 0.5) * post.grainStrength;
  let graded = max(separated * post.exposure * vignette + vec3f(noise), vec3f(0.0));
  // A pass inside the renderer stays linear HDR, so that the image is tone mapped once.
  if (post.linearOutput > 0.5) { return vec4f(graded, textureLoad(sceneColor, pixel, 0).a); }
  return vec4f(agxCurve(graded), 1.0);
}
`;

// The renderer's scene depth is a depth texture, which a float binding cannot read.
export const SELENA_POST_CHAIN_WGSL = SELENA_POST_CINEMATIC_WGSL
  .replace("var sceneDepth: texture_2d<f32>;", "var sceneDepth: texture_depth_2d;")
  .replace("textureLoad(sceneDepth, depthPixel, 0).r;", "textureLoad(sceneDepth, depthPixel, 0);");

export type SelenaUniformValue = number | readonly number[] | Float32Array;
export type SelenaUniformParams = Readonly<Record<string, SelenaUniformValue>>;

export interface EffectRuntimeDescriptor {
  particleCount?: number;
  format?: string;
  label?: string;
  params?: SelenaUniformParams;
  initialParams?: SelenaUniformParams;
  /** Centre and radius of the sphere the particles start in and are held near. */
  center?: readonly [number, number, number];
  radius?: number;
}

/** The formats of the render pass that particles are drawn into. */
export interface SelenaPassTarget {
  colorFormats: readonly string[];
  depthFormat?: string;
  sampleCount?: number;
}

export interface SelenaPostPassDescriptor {
  label?: string;
  params?: SelenaUniformParams;
}

export interface PostChainDescriptor {
  width: number;
  height: number;
  passes?: readonly SelenaPostPassDescriptor[];
  passCount?: number;
  format?: string;
  label?: string;
  sceneColor?: SelenaTextureInput;
  sceneDepth?: SelenaTextureInput;
  /** Plan the targets with a frame graph, which reuses the scene image as one of them. */
  aliasScene?: boolean;
}

export interface SelenaPostChainStats {
  readonly passCount: number;
  readonly textureCount: number;
  readonly textureCountWithoutGraph: number;
  readonly textureBytes: number;
}

export type SelenaTextureInput = SelenaTextureView | SelenaTexture;

export interface SelenaEffectController {
  readonly particleCount: number;
  readonly currentBufferIndex: number;
  readonly uniformBuffer: SelenaBuffer;
  readonly computePipeline: SelenaPipeline;
  readonly renderPipeline: SelenaPipeline;
  setParam(name: string, value: SelenaUniformValue): void;
  setShape(center: readonly number[], radius: number, particleSize: number): void;
  setView(viewProjection: Float32Array, right: readonly number[], up: readonly number[], color: readonly number[]): void;
  step(encoder: SelenaCommandEncoder, dt: number): void;
  draw(renderPass: SelenaRenderPass): void;
  drawInPass(renderPass: SelenaRenderPass, target: SelenaPassTarget): void;
  dispose(): void;
}

export interface SelenaPostChainController {
  readonly passCount: number;
  readonly stats: SelenaPostChainStats;
  readonly outputIndex: number;
  readonly outputView: SelenaTextureView | undefined;
  setPassParam(passIndex: number, name: string, value: SelenaUniformValue): void;
  draw(encoder: SelenaCommandEncoder, sceneColor?: SelenaTextureInput, sceneDepth?: SelenaTextureInput): SelenaTextureView;
  render(encoder: SelenaCommandEncoder, sceneColor?: SelenaTextureInput, sceneDepth?: SelenaTextureInput): SelenaTextureView;
  dispose(): void;
}

export interface SelenaBuffer {
  destroy?: () => void;
}
export interface SelenaTextureView {
  readonly __selenaTextureView?: true;
}
export interface SelenaTexture {
  createView(): SelenaTextureView;
  destroy?: () => void;
}
export interface SelenaPipeline {
  getBindGroupLayout(index: number): unknown;
}
export interface SelenaRenderPass {
  setPipeline(pipeline: SelenaPipeline): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  draw(vertexCount: number, instanceCount?: number, firstVertex?: number, firstInstance?: number): void;
  end(): void;
}
export interface SelenaComputePass {
  setPipeline(pipeline: SelenaPipeline): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  end(): void;
}
export interface SelenaCommandEncoder {
  beginComputePass(descriptor?: { label?: string }): SelenaComputePass;
  beginRenderPass(descriptor: { label?: string; colorAttachments: readonly unknown[] }): SelenaRenderPass;
}

interface SelenaDevice {
  queue: { writeBuffer(buffer: SelenaBuffer, offset: number, data: Float32Array): void };
  createShaderModule(descriptor: { label?: string; code: string }): unknown;
  createComputePipeline(descriptor: Record<string, unknown>): SelenaPipeline;
  createRenderPipeline(descriptor: Record<string, unknown>): SelenaPipeline;
  createBuffer(descriptor: { label: string; size: number; usage: number }): SelenaBuffer;
  createBindGroup(descriptor: { label?: string; layout: unknown; entries: readonly { binding: number; resource: unknown }[] }): unknown;
  createTexture(descriptor: Record<string, unknown>): SelenaTexture;
}

const BUFFER_STORAGE = 0x0080;
const BUFFER_UNIFORM = 0x0040;
const BUFFER_COPY_DST = 0x0008;
const TEXTURE_BINDING = 0x0004;
const RENDER_ATTACHMENT = 0x0010;
const EFFECT_UNIFORM_FLOATS = 40;
const POST_UNIFORM_FLOATS = 10;
const POST_UNIFORM_BUFFER_BYTES = 48;
const EFFECT_COMPUTE_WORKGROUP_SIZE = 64;

interface UniformSlot {
  readonly offset: number;
  readonly count: number;
}

const EFFECT_UNIFORM_SLOTS: Readonly<Record<string, UniformSlot>> = {
  deltaTime: { offset: 0, count: 1 },
  time: { offset: 1, count: 1 },
  attractorStrength: { offset: 3, count: 1 },
  attractor: { offset: 4, count: 4 },
  spring: { offset: 8, count: 1 },
  damping: { offset: 9, count: 1 },
  noiseScale: { offset: 10, count: 1 },
  particleSize: { offset: 11, count: 1 },
  viewProjection: { offset: 12, count: 16 },
  cameraRight: { offset: 28, count: 4 },
  cameraUp: { offset: 32, count: 4 },
  color: { offset: 36, count: 4 },
};

const POST_UNIFORM_SLOTS: Readonly<Record<string, UniformSlot>> = {
  resolution: { offset: 0, count: 2 },
  time: { offset: 2, count: 1 },
  bloomStrength: { offset: 3, count: 1 },
  chromaticAberration: { offset: 4, count: 1 },
  vignetteStrength: { offset: 5, count: 1 },
  grainStrength: { offset: 6, count: 1 },
  exposure: { offset: 7, count: 1 },
  depthFade: { offset: 8, count: 1 },
  linearOutput: { offset: 9, count: 1 },
};

function asDevice(device: object): SelenaDevice {
  return device as unknown as SelenaDevice;
}

function textureView(input: SelenaTextureInput): SelenaTextureView {
  if (typeof input === "object" && input !== null && "createView" in input) {
    return (input as SelenaTexture).createView();
  }
  return input as SelenaTextureView;
}

function setUniformValue(data: Float32Array, slots: Readonly<Record<string, UniformSlot>>, name: string, value: SelenaUniformValue, label: string): void {
  const slot = slots[name];
  if (!slot) throw new RangeError(`Unknown ${label} uniform: ${name}`);
  if (typeof value === "number") {
    if (slot.count !== 1 || !Number.isFinite(value)) throw new TypeError(`${name} requires ${slot.count} finite number(s)`);
    data[slot.offset] = value;
    return;
  }
  const values = value;
  if (values.length !== slot.count && !(slot.count === 4 && values.length === 3)) {
    throw new TypeError(`${name} requires ${slot.count} value(s)`);
  }
  for (let index = 0; index < values.length; index++) {
    const element = values[index] ?? Number.NaN;
    if (!Number.isFinite(element)) throw new TypeError(`${name} values must be finite`);
    data[slot.offset + index] = element;
  }
  if (values.length === 3 && slot.count === 4) data[slot.offset + 3] = 0;
}

function writeUniform(device: SelenaDevice, buffer: SelenaBuffer, data: Float32Array, slot: UniformSlot): void {
  device.queue.writeBuffer(buffer, slot.offset * Float32Array.BYTES_PER_ELEMENT, data.subarray(slot.offset, slot.offset + slot.count));
}

function effectUniformDefaults(particleCount: number): Float32Array {
  const data = new Float32Array(EFFECT_UNIFORM_FLOATS);
  data[2] = particleCount;
  data[3] = 0.9;
  data.set([0, 0, 0, 0], 4);
  data[8] = 0.8;
  data[9] = 0.65;
  data[10] = 0.9;
  data[11] = 0.035;
  data.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], 12);
  data.set([1, 0, 0, 0], 28);
  data.set([0, 1, 0, 0], 32);
  data.set([0.32, 0.82, 1, 0.82], 36);
  return data;
}

function validatePositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${name} must be a positive safe integer`);
  return value;
}

// Deterministic start positions, spread evenly through the sphere. Without them
// every particle would start at one point and follow one path.
function seedParticles(count: number, center: readonly [number, number, number], radius: number): Float32Array {
  const data = new Float32Array(count * 8);
  let state = 0x9e3779b9;
  const random = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let index = 0; index < count; index++) {
    const z = random() * 2 - 1;
    const angle = random() * Math.PI * 2;
    const reach = radius * Math.cbrt(random());
    const ring = Math.sqrt(1 - z * z) * reach;
    data.set([center[0] + ring * Math.cos(angle), center[1] + ring * Math.sin(angle), center[2] + z * reach, 1, 0, 0, 0, random() * 2 - 1], index * 8);
  }
  return data;
}

export function createSelenaEffectController(device: object, desc: EffectRuntimeDescriptor = {}): SelenaEffectController {
  const gpu = asDevice(device);
  const particleCount = validatePositiveInteger(desc.particleCount ?? 1024, "particleCount");
  const label = desc.label ?? "selena-curl-particles";
  const uniforms = effectUniformDefaults(particleCount);
  const center = desc.center ?? [0, 0, 0];
  const radius = Math.max(0.05, desc.radius ?? 1.5);
  // The pull toward the centre scales with the radius, so the cloud keeps about that size.
  uniforms.set([center[0], center[1], center[2], 0], 4);
  uniforms[8] = 3 / radius;
  uniforms[10] = 1.2 / radius;
  const initialParams = { ...desc.params, ...desc.initialParams };
  for (const [name, value] of Object.entries(initialParams)) setUniformValue(uniforms, EFFECT_UNIFORM_SLOTS, name, value, "effect");
  const usage = BUFFER_STORAGE | BUFFER_COPY_DST;
  const particleBuffers = [0, 1].map((index) => gpu.createBuffer({
    label: `${label}-particles-${index}`,
    size: particleCount * 32,
    usage,
  }));
  const uniformBuffer = gpu.createBuffer({
    label: `${label}-uniforms`,
    size: uniforms.byteLength,
    usage: BUFFER_UNIFORM | BUFFER_COPY_DST,
  });
  gpu.queue.writeBuffer(uniformBuffer, 0, uniforms);
  gpu.queue.writeBuffer(particleBuffers[0]!, 0, seedParticles(particleCount, center, radius));
  const computeModule = gpu.createShaderModule({ label: `${label}-compute-shader`, code: SELENA_CURL_PARTICLES_COMPUTE_WGSL });
  const renderModule = gpu.createShaderModule({ label: `${label}-render-shader`, code: SELENA_CURL_PARTICLES_RENDER_WGSL });
  const computePipeline = gpu.createComputePipeline({
    label: `${label}-compute-pipeline`,
    layout: "auto",
    compute: { module: computeModule, entryPoint: "updateParticles" },
  });
  const computeGroups = [0, 1].map((sourceIndex) => gpu.createBindGroup({
    label: `${label}-compute-bind-group-${sourceIndex}`,
    layout: computePipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: { buffer: particleBuffers[sourceIndex] } },
      { binding: 1, resource: { buffer: particleBuffers[1 - sourceIndex] } },
      { binding: 2, resource: { buffer: uniformBuffer } },
    ],
  }));
  type DrawState = { pipeline: SelenaPipeline; groups: unknown[] };
  const drawStates = new Map<string, DrawState>();
  const additive = { srcFactor: "one", dstFactor: "one", operation: "add" };
  const drawState = (target?: SelenaPassTarget): DrawState => {
    const formats = target?.colorFormats ?? [desc.format ?? "rgba16float"];
    const key = `${formats.join(",")}|${target?.depthFormat ?? ""}|${target?.sampleCount ?? 1}`;
    let state = drawStates.get(key);
    if (state) return state;
    const pipeline = gpu.createRenderPipeline({
      label: `${label}-render-pipeline`,
      layout: "auto",
      vertex: { module: renderModule, entryPoint: "particleVertex" },
      fragment: {
        module: renderModule,
        entryPoint: "particleFragment",
        // Attachments after the first are left as they are.
        targets: formats.map((format, index) => index === 0
          ? { format, blend: { color: additive, alpha: additive } }
          : { format, writeMask: 0 }),
      },
      primitive: { topology: "triangle-list" },
      ...(target?.depthFormat ? { depthStencil: { format: target.depthFormat, depthWriteEnabled: false, depthCompare: "less-equal" } } : {}),
      multisample: { count: target?.sampleCount ?? 1 },
    });
    const groups = particleBuffers.map((buffer, index) => gpu.createBindGroup({
      label: `${label}-render-bind-group-${index}`,
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer } },
        { binding: 1, resource: { buffer: uniformBuffer } },
      ],
    }));
    state = { pipeline, groups };
    drawStates.set(key, state);
    return state;
  };
  let currentBufferIndex = 0;
  let elapsed = uniforms[1] ?? 0;
  let disposed = false;
  const assertAlive = (): void => { if (disposed) throw new Error("Selena effect controller is disposed"); };
  const controller: SelenaEffectController = {
    particleCount,
    get currentBufferIndex(): number { return currentBufferIndex; },
    uniformBuffer,
    computePipeline,
    get renderPipeline(): SelenaPipeline { return drawState().pipeline; },
    // Moves the cloud without restarting it: the particles drift to the new sphere.
    setShape(center: readonly number[], radius: number, particleSize: number): void {
      assertAlive();
      const next = new Float32Array([center[0]!, center[1]!, center[2]!, 0, 3 / radius, uniforms[9]!, 1.2 / radius, particleSize]);
      if (next.every((value, index) => value === uniforms[4 + index])) return;
      uniforms.set(next, 4);
      gpu.queue.writeBuffer(uniformBuffer, 16, uniforms.subarray(4, 12));
    },
    setView(viewProjection: Float32Array, right: readonly number[], up: readonly number[], color: readonly number[]): void {
      assertAlive();
      uniforms.set(viewProjection, 12);
      uniforms.set([right[0]!, right[1]!, right[2]!, 0, up[0]!, up[1]!, up[2]!, 0], 28);
      uniforms.set(color, 36);
      gpu.queue.writeBuffer(uniformBuffer, 48, uniforms.subarray(12, 40));
    },
    setParam(name: string, value: SelenaUniformValue): void {
      assertAlive();
      if (name === "particleCount") throw new RangeError("particleCount is fixed when the controller is created");
      setUniformValue(uniforms, EFFECT_UNIFORM_SLOTS, name, value, "effect");
      const slot = EFFECT_UNIFORM_SLOTS[name];
      if (!slot) throw new RangeError(`Unknown effect uniform: ${name}`);
      writeUniform(gpu, uniformBuffer, uniforms, slot);
      if (name === "time") elapsed = uniforms[1];
    },
    step(encoder: SelenaCommandEncoder, dt: number): void {
      assertAlive();
      if (!Number.isFinite(dt) || dt < 0) throw new RangeError("dt must be a finite non-negative number");
      // The kernel integrates at most 0.05 s, so a longer step is split into equal parts.
      const parts = Math.max(1, Math.ceil(dt / 0.05 - 1e-6));
      uniforms[0] = dt / parts;
      elapsed += dt;
      uniforms[1] = elapsed;
      gpu.queue.writeBuffer(uniformBuffer, 0, uniforms);
      const pass = encoder.beginComputePass({ label: `${label}-compute-pass` });
      pass.setPipeline(computePipeline);
      for (let part = 0; part < parts; part++) {
        pass.setBindGroup(0, computeGroups[currentBufferIndex]);
        pass.dispatchWorkgroups(Math.ceil(particleCount / EFFECT_COMPUTE_WORKGROUP_SIZE), 1, 1);
        currentBufferIndex = 1 - currentBufferIndex;
      }
      pass.end();
    },
    draw(renderPass: SelenaRenderPass): void {
      assertAlive();
      const state = drawState();
      renderPass.setPipeline(state.pipeline);
      renderPass.setBindGroup(0, state.groups[currentBufferIndex]);
      renderPass.draw(6, particleCount);
    },
    drawInPass(renderPass: SelenaRenderPass, target: SelenaPassTarget): void {
      assertAlive();
      const state = drawState(target);
      renderPass.setPipeline(state.pipeline);
      renderPass.setBindGroup(0, state.groups[currentBufferIndex]);
      renderPass.draw(6, particleCount);
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const buffer of particleBuffers) buffer.destroy?.();
      uniformBuffer.destroy?.();
    },
  };
  return controller;
}

interface PostPassRuntime {
  readonly label: string;
  readonly uniforms: Float32Array;
  readonly uniformBuffer: SelenaBuffer;
}

function postUniformDefaults(width: number, height: number): Float32Array {
  const data = new Float32Array(POST_UNIFORM_FLOATS);
  data.set([width, height], 0);
  data[2] = 0;
  data[3] = 0.55;
  data[4] = 0.8;
  data[5] = 0.32;
  data[6] = 0.01;
  data[7] = 1.0;
  data[8] = 0.0;
  return data;
}

const SCENE_TARGET = -1;

// planSelenaPostTargets lets the frame graph place each pass's output. The
// scene image is free again once the first pass has read it.
function planSelenaPostTargets(passCount: number, byteSize: number): number[] {
  if (passCount === 0) return [];
  const graph = new WebGPUFrameGraph();
  const names = Array.from({ length: passCount }, (_, index) => `pass-${index}`);
  for (const name of ["scene", ...names]) graph.registerResource({ name, kind: "texture", byteSize });
  graph.registerPass({ name: "scene", writes: ["scene"] });
  names.forEach((name, index) => graph.registerPass({ name, reads: [index ? names[index - 1]! : "scene"], writes: [name] }));
  const { allocations } = graph.compile({ outputs: [names[passCount - 1]!] });
  const sceneSlot = allocations.get("scene")!.slot;
  const textureSlots: number[] = [];
  return names.map((name) => {
    const slot = allocations.get(name)!.slot;
    if (slot === sceneSlot) return SCENE_TARGET;
    if (!textureSlots.includes(slot)) textureSlots.push(slot);
    return textureSlots.indexOf(slot);
  });
}

export function createSelenaPostChainController(device: object, desc: PostChainDescriptor): SelenaPostChainController {
  const gpu = asDevice(device);
  const width = validatePositiveInteger(desc.width, "width");
  const height = validatePositiveInteger(desc.height, "height");
  const passCount = desc.passCount ?? 1;
  if (!desc.passes && (!Number.isSafeInteger(passCount) || passCount < 0)) throw new RangeError("passCount must be a non-negative safe integer");
  const passes: readonly SelenaPostPassDescriptor[] = desc.passes ?? Array.from(
    { length: passCount },
    (): SelenaPostPassDescriptor => ({}),
  );
  const label = desc.label ?? "selena-cinematic-post";
  const format = desc.format ?? "rgba16float";
  // targets[i] is the texture that pass i writes; SCENE means the scene image.
  const targets = desc.aliasScene ? planSelenaPostTargets(passes.length, width * height * 8) : passes.map((_, index) => index % 2);
  const textureCount = Math.max(0, ...targets.map((target) => target + 1));
  const textures = Array.from({ length: textureCount }, (_, index) => gpu.createTexture({
    label: `${label}-ping-${index}`,
    size: { width, height, depthOrArrayLayers: 1 },
    format,
    usage: TEXTURE_BINDING | RENDER_ATTACHMENT,
  }));
  const views = textures.map((texture) => texture.createView());
  const depthTexture = gpu.createTexture({
    label: `${label}-fallback-depth`,
    size: { width: 1, height: 1, depthOrArrayLayers: 1 },
    format: "depth32float",
    usage: TEXTURE_BINDING,
  });
  const depthView = desc.sceneDepth ? textureView(desc.sceneDepth) : depthTexture.createView();
  const module = gpu.createShaderModule({ label: `${label}-shader`, code: SELENA_POST_CHAIN_WGSL });
  const pipeline = gpu.createRenderPipeline({
    label: `${label}-pipeline`,
    layout: "auto",
    vertex: { module, entryPoint: "fullscreenVertex" },
    fragment: { module, entryPoint: "cinematicFragment", targets: [{ format }] },
    primitive: { topology: "triangle-list" },
  });
  const passRuntimes: PostPassRuntime[] = passes.map((pass, index) => {
    const uniforms = postUniformDefaults(width, height);
    uniforms[9] = 1;
    for (const [name, value] of Object.entries(pass.params ?? {})) setUniformValue(uniforms, POST_UNIFORM_SLOTS, name, value, "post");
    const uniformBuffer = gpu.createBuffer({
      label: `${label}-pass-${index}-uniforms`,
      size: POST_UNIFORM_BUFFER_BYTES,
      usage: BUFFER_UNIFORM | BUFFER_COPY_DST,
    });
    gpu.queue.writeBuffer(uniformBuffer, 0, uniforms);
    return { label: pass.label ?? `${label}-pass-${index}`, uniforms, uniformBuffer };
  });
  // Bind groups are kept for as long as the views they read stay the same.
  const groups = passRuntimes.map(() => ({ source: null as unknown, depth: null as unknown, group: null as unknown }));
  let outputIndex = -1;
  let outputView: SelenaTextureView | undefined;
  let disposed = false;
  const assertAlive = (): void => { if (disposed) throw new Error("Selena post chain controller is disposed"); };
  const draw = (encoder: SelenaCommandEncoder, colorInput?: SelenaTextureInput, depthInput?: SelenaTextureInput): SelenaTextureView => {
    assertAlive();
    const chosenColor = colorInput ?? desc.sceneColor;
    if (!chosenColor) throw new TypeError("sceneColor is required to draw the Selena post chain");
    let sourceView = textureView(chosenColor);
    const chosenDepth = depthInput ? textureView(depthInput) : depthView;
    outputIndex = -1;
    outputView = sourceView;
    const sceneView = sourceView;
    for (let index = 0; index < passRuntimes.length; index++) {
      const passRuntime = passRuntimes[index]!;
      const destinationIndex = targets[index]!;
      const destination = destinationIndex === SCENE_TARGET ? sceneView : views[destinationIndex]!;
      const cached = groups[index]!;
      if (!cached.group || cached.source !== sourceView || cached.depth !== chosenDepth) {
        cached.group = gpu.createBindGroup({
          label: `${passRuntime.label}-bind-group`,
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: sourceView },
            { binding: 1, resource: chosenDepth },
            { binding: 2, resource: { buffer: passRuntime.uniformBuffer } },
          ],
        });
        cached.source = sourceView;
        cached.depth = chosenDepth;
      }
      const bindGroup = cached.group;
      const renderPass = encoder.beginRenderPass({
        label: passRuntime.label,
        colorAttachments: [{
          view: destination,
          loadOp: "clear",
          storeOp: "store",
          clearValue: { r: 0, g: 0, b: 0, a: 1 },
        }],
      });
      renderPass.setPipeline(pipeline);
      renderPass.setBindGroup(0, bindGroup);
      renderPass.draw(3, 1);
      renderPass.end();
      sourceView = destination;
      outputIndex = destinationIndex;
      outputView = sourceView;
    }
    return outputView;
  };
  return {
    passCount: passRuntimes.length,
    stats: {
      passCount: passRuntimes.length,
      textureCount,
      textureCountWithoutGraph: Math.min(2, passRuntimes.length),
      textureBytes: textureCount * width * height * 8,
    },
    get outputIndex(): number { return outputIndex; },
    get outputView(): SelenaTextureView | undefined { return outputView; },
    setPassParam(passIndex: number, name: string, value: SelenaUniformValue): void {
      assertAlive();
      if (!Number.isInteger(passIndex) || passIndex < 0 || passIndex >= passRuntimes.length) throw new RangeError("passIndex is out of range");
      const passRuntime = passRuntimes[passIndex]!;
      setUniformValue(passRuntime.uniforms, POST_UNIFORM_SLOTS, name, value, "post");
      const slot = POST_UNIFORM_SLOTS[name];
      if (!slot) throw new RangeError(`Unknown post uniform: ${name}`);
      writeUniform(gpu, passRuntime.uniformBuffer, passRuntime.uniforms, slot);
    },
    draw,
    render: draw,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const texture of textures) texture.destroy?.();
      depthTexture.destroy?.();
      for (const passRuntime of passRuntimes) passRuntime.uniformBuffer.destroy?.();
    },
  };
}
