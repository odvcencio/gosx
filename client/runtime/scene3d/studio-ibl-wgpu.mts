export type StudioIBLPresetName =
  | "studio"
  | "sunset"
  | "dawn"
  | "midnight"
  | "cyber-neon"
  | "gallery"
  | "product-softbox";

export interface StudioIBLPreset {
  readonly sky: readonly [number, number, number];
  readonly horizon: readonly [number, number, number];
  readonly ground: readonly [number, number, number];
  readonly key: readonly [number, number, number];
  readonly fill: readonly [number, number, number];
  readonly intensity: number;
}

function freezeStudioPreset(preset: StudioIBLPreset): StudioIBLPreset {
  return Object.freeze({
    sky: Object.freeze(preset.sky) as readonly [number, number, number],
    horizon: Object.freeze(preset.horizon) as readonly [number, number, number],
    ground: Object.freeze(preset.ground) as readonly [number, number, number],
    key: Object.freeze(preset.key) as readonly [number, number, number],
    fill: Object.freeze(preset.fill) as readonly [number, number, number],
    intensity: preset.intensity,
  });
}

export const STUDIO_IBL_PRESETS: Readonly<Record<StudioIBLPresetName, StudioIBLPreset>> = Object.freeze({
  studio: freezeStudioPreset({ sky: [0.46, 0.53, 0.64], horizon: [0.72, 0.69, 0.62], ground: [0.16, 0.17, 0.19], key: [1.0, 0.91, 0.76], fill: [0.62, 0.78, 1.0], intensity: 1.0 }),
  sunset: freezeStudioPreset({ sky: [0.16, 0.12, 0.3], horizon: [1.0, 0.27, 0.08], ground: [0.09, 0.055, 0.08], key: [1.0, 0.38, 0.12], fill: [0.72, 0.12, 0.22], intensity: 1.25 }),
  dawn: freezeStudioPreset({ sky: [0.3, 0.43, 0.69], horizon: [1.0, 0.58, 0.39], ground: [0.12, 0.13, 0.18], key: [1.0, 0.67, 0.43], fill: [0.54, 0.69, 1.0], intensity: 0.95 }),
  midnight: freezeStudioPreset({ sky: [0.018, 0.028, 0.095], horizon: [0.08, 0.11, 0.22], ground: [0.012, 0.015, 0.028], key: [0.28, 0.42, 0.9], fill: [0.13, 0.24, 0.62], intensity: 0.72 }),
  "cyber-neon": freezeStudioPreset({ sky: [0.025, 0.012, 0.12], horizon: [0.32, 0.025, 0.26], ground: [0.018, 0.012, 0.045], key: [0.04, 1.0, 0.72], fill: [1.0, 0.035, 0.52], intensity: 1.45 }),
  gallery: freezeStudioPreset({ sky: [0.68, 0.71, 0.74], horizon: [0.83, 0.82, 0.78], ground: [0.29, 0.28, 0.26], key: [1.0, 0.97, 0.89], fill: [0.84, 0.89, 1.0], intensity: 0.82 }),
  "product-softbox": freezeStudioPreset({ sky: [0.61, 0.67, 0.74], horizon: [0.86, 0.84, 0.79], ground: [0.2, 0.21, 0.23], key: [1.0, 0.96, 0.86], fill: [0.78, 0.88, 1.0], intensity: 1.1 }),
});

export const STUDIO_IBL_GENERATE_WGSL = /* wgsl */ `
struct StudioIBLParams {
  dimensions: vec4u,
  control: vec4f,
};
@group(0) @binding(0) var<uniform> params: StudioIBLParams;
@group(0) @binding(1) var outputCube: texture_storage_2d_array<rgba16float, write>;

fn studioCubeDir(face: u32, uv: vec2f) -> vec3f {
  let p = uv * 2.0 - vec2f(1.0);
  switch face {
    case 0u: { return normalize(vec3f(1.0, -p.y, -p.x)); }
    case 1u: { return normalize(vec3f(-1.0, -p.y, p.x)); }
    case 2u: { return normalize(vec3f(p.x, 1.0, p.y)); }
    case 3u: { return normalize(vec3f(p.x, -1.0, -p.y)); }
    case 4u: { return normalize(vec3f(p.x, -p.y, 1.0)); }
    default: { return normalize(vec3f(-p.x, -p.y, -1.0)); }
  }
}

fn studioLight(dir: vec3f, center: vec3f, power: f32) -> f32 {
  return pow(max(dot(dir, normalize(center)), 0.0), power);
}

fn studioRadiance(dir: vec3f) -> vec3f {
  var sky = vec3f(0.46, 0.53, 0.64);
  var horizon = vec3f(0.72, 0.69, 0.62);
  var ground = vec3f(0.16, 0.17, 0.19);
  var keyColor = vec3f(1.0, 0.91, 0.76);
  var fillColor = vec3f(0.62, 0.78, 1.0);
  switch params.dimensions.y {
    case 1u: { sky = vec3f(0.16, 0.12, 0.3); horizon = vec3f(1.0, 0.27, 0.08); ground = vec3f(0.09, 0.055, 0.08); keyColor = vec3f(1.0, 0.38, 0.12); fillColor = vec3f(0.72, 0.12, 0.22); }
    case 2u: { sky = vec3f(0.3, 0.43, 0.69); horizon = vec3f(1.0, 0.58, 0.39); ground = vec3f(0.12, 0.13, 0.18); keyColor = vec3f(1.0, 0.67, 0.43); fillColor = vec3f(0.54, 0.69, 1.0); }
    case 3u: { sky = vec3f(0.018, 0.028, 0.095); horizon = vec3f(0.08, 0.11, 0.22); ground = vec3f(0.012, 0.015, 0.028); keyColor = vec3f(0.28, 0.42, 0.9); fillColor = vec3f(0.13, 0.24, 0.62); }
    case 4u: { sky = vec3f(0.025, 0.012, 0.12); horizon = vec3f(0.32, 0.025, 0.26); ground = vec3f(0.018, 0.012, 0.045); keyColor = vec3f(0.04, 1.0, 0.72); fillColor = vec3f(1.0, 0.035, 0.52); }
    case 5u: { sky = vec3f(0.68, 0.71, 0.74); horizon = vec3f(0.83, 0.82, 0.78); ground = vec3f(0.29, 0.28, 0.26); keyColor = vec3f(1.0, 0.97, 0.89); fillColor = vec3f(0.84, 0.89, 1.0); }
    case 6u: { sky = vec3f(0.61, 0.67, 0.74); horizon = vec3f(0.86, 0.84, 0.79); ground = vec3f(0.2, 0.21, 0.23); keyColor = vec3f(1.0, 0.96, 0.86); fillColor = vec3f(0.78, 0.88, 1.0); }
    default: {}
  }
  let skyWeight = smoothstep(-0.12, 0.34, dir.y);
  let horizonGlow = exp(-abs(dir.y) * 15.0);
  var color = mix(ground, mix(horizon, sky, smoothstep(0.02, 0.34, dir.y)), skyWeight);
  color = color + horizon * horizonGlow * 0.18;
  let keyPanel = studioLight(dir, vec3f(-0.48, 0.74, 0.46), 42.0);
  let fillPanel = studioLight(dir, vec3f(0.66, 0.31, -0.55), 30.0);
  let ceilingPanel = studioLight(dir, vec3f(0.06, 0.98, 0.15), 54.0);
  color = color + keyColor * (0.16 + keyPanel * 5.0 + ceilingPanel * 2.0);
  color = color + fillColor * (0.1 + fillPanel * 3.2);
  if (params.dimensions.y == 4u) {
    color = color + vec3f(0.03, 1.0, 0.68) * studioLight(dir, vec3f(-0.9, 0.0, 0.22), 34.0) * 8.0;
    color = color + vec3f(1.0, 0.025, 0.48) * studioLight(dir, vec3f(0.9, -0.05, -0.3), 38.0) * 9.0;
  }
  return max(color * params.control.x, vec3f(0.0));
}

@compute @workgroup_size(8, 8, 1)
fn generateStudioCube(@builtin(global_invocation_id) gid: vec3u) {
  let size = params.dimensions.x;
  if (gid.x >= size || gid.y >= size || gid.z >= 6u) { return; }
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / f32(size);
  let dir = studioCubeDir(gid.z, uv);
  textureStore(outputCube, vec2i(gid.xy), i32(gid.z), vec4f(studioRadiance(dir), 1.0));
}
`;

export const STUDIO_IBL_PREFILTER_WGSL = /* wgsl */ `
struct StudioIBLParams {
  dimensions: vec4u,
  control: vec4f,
};
@group(0) @binding(0) var<uniform> params: StudioIBLParams;
@group(0) @binding(1) var sourceCube: texture_2d_array<f32>;
@group(0) @binding(2) var outputCube: texture_storage_2d_array<rgba16float, write>;
@group(0) @binding(3) var irradianceCube: texture_storage_2d_array<rgba16float, write>;

fn studioReverseBits(value: u32) -> u32 {
  var bits = value;
  bits = (bits << 16u) | (bits >> 16u);
  bits = ((bits & 0x55555555u) << 1u) | ((bits & 0xAAAAAAAAu) >> 1u);
  bits = ((bits & 0x33333333u) << 2u) | ((bits & 0xCCCCCCCCu) >> 2u);
  bits = ((bits & 0x0F0F0F0Fu) << 4u) | ((bits & 0xF0F0F0F0u) >> 4u);
  bits = ((bits & 0x00FF00FFu) << 8u) | ((bits & 0xFF00FF00u) >> 8u);
  return bits;
}

fn cubeDir(face: u32, uv: vec2f) -> vec3f {
  let p = uv * 2.0 - vec2f(1.0);
  switch face {
    case 0u: { return normalize(vec3f(1.0, -p.y, -p.x)); }
    case 1u: { return normalize(vec3f(-1.0, -p.y, p.x)); }
    case 2u: { return normalize(vec3f(p.x, 1.0, p.y)); }
    case 3u: { return normalize(vec3f(p.x, -1.0, -p.y)); }
    case 4u: { return normalize(vec3f(p.x, -p.y, 1.0)); }
    default: { return normalize(vec3f(-p.x, -p.y, -1.0)); }
  }
}

fn cubeCoord(dir: vec3f) -> vec3f {
  let axis = abs(dir);
  var face = 0.0;
  var uv = vec2f(0.0);
  if (axis.x >= axis.y && axis.x >= axis.z) {
    if (dir.x >= 0.0) { face = 0.0; uv = vec2f(-dir.z, -dir.y) / axis.x; }
    else { face = 1.0; uv = vec2f(dir.z, -dir.y) / axis.x; }
  } else if (axis.y >= axis.z) {
    if (dir.y >= 0.0) { face = 2.0; uv = vec2f(dir.x, dir.z) / axis.y; }
    else { face = 3.0; uv = vec2f(dir.x, -dir.z) / axis.y; }
  } else {
    if (dir.z >= 0.0) { face = 4.0; uv = vec2f(dir.x, -dir.y) / axis.z; }
    else { face = 5.0; uv = vec2f(-dir.x, -dir.y) / axis.z; }
  }
  return vec3f(uv * 0.5 + vec2f(0.5), face);
}

fn readCube(dir: vec3f) -> vec3f {
  let coord = cubeCoord(normalize(dir));
  let edge = f32(params.dimensions.z);
  let xy = clamp(vec2i(coord.xy * edge), vec2i(0), vec2i(i32(params.dimensions.z) - 1));
  return textureLoad(sourceCube, xy, i32(coord.z), 0).rgb;
}

fn ggxDirection(normal: vec3f, rough: f32, index: u32, count: u32) -> vec3f {
  let xiX = f32(index) / f32(count);
  let xiY = f32(studioReverseBits(index)) * 2.3283064365386963e-10;
  let alpha = max(rough * rough, 0.001);
  let phi = 6.28318530718 * xiX;
  let cosTheta = sqrt((1.0 - xiY) / (1.0 + (alpha * alpha - 1.0) * xiY));
  let sinTheta = sqrt(max(1.0 - cosTheta * cosTheta, 0.0));
  let localHalf = vec3f(cos(phi) * sinTheta, sin(phi) * sinTheta, cosTheta);
  let helper = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(normal.y) > 0.999);
  let tangent = normalize(cross(helper, normal));
  let bitangent = cross(normal, tangent);
  let halfDir = normalize(tangent * localHalf.x + bitangent * localHalf.y + normal * localHalf.z);
  return normalize(2.0 * dot(normal, halfDir) * halfDir - normal);
}

fn prefilteredColor(normal: vec3f, rough: f32, count: u32) -> vec3f {
  var sum = vec3f(0.0);
  var weight = 0.0;
  var index = 0u;
  loop {
    if (index >= count) { break; }
    let lightDir = ggxDirection(normal, rough, index, count);
    let lightWeight = max(dot(normal, lightDir), 0.0);
    sum = sum + readCube(lightDir) * lightWeight;
    weight = weight + lightWeight;
    index = index + 1u;
  }
  return sum / max(weight, 0.001);
}

fn diffuseColor(normal: vec3f, count: u32) -> vec3f {
  var sum = vec3f(0.0);
  var weight = 0.0;
  var index = 0u;
  loop {
    if (index >= count) { break; }
    let u = (f32(index) + 0.5) / f32(count);
    let v = f32(studioReverseBits(index)) * 2.3283064365386963e-10;
    let phi = 6.28318530718 * v;
    let radius = sqrt(u);
    let localDir = vec3f(radius * cos(phi), radius * sin(phi), sqrt(1.0 - u));
    let helper = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(normal.y) > 0.999);
    let tangent = normalize(cross(helper, normal));
    let bitangent = cross(normal, tangent);
    let lightDir = normalize(tangent * localDir.x + bitangent * localDir.y + normal * localDir.z);
    let lightWeight = max(dot(normal, lightDir), 0.0);
    sum = sum + readCube(lightDir) * lightWeight;
    weight = weight + lightWeight;
    index = index + 1u;
  }
  return sum / max(weight, 0.001);
}

@compute @workgroup_size(8, 8, 1)
fn prefilterStudioCube(@builtin(global_invocation_id) gid: vec3u) {
  let size = params.dimensions.x;
  if (gid.x >= size || gid.y >= size || gid.z >= 6u) { return; }
  let uv = (vec2f(gid.xy) + vec2f(0.5)) / f32(size);
  let normal = cubeDir(gid.z, uv);
  let count = max(params.dimensions.w, 1u);
  let color = prefilteredColor(normal, params.control.x, count) * params.control.y;
  textureStore(outputCube, vec2i(gid.xy), i32(gid.z), vec4f(color, 1.0));
  if (params.dimensions.y == 0u && gid.x < u32(params.control.z) && gid.y < u32(params.control.z)) {
    let diffuseUV = (vec2f(gid.xy) + vec2f(0.5)) / params.control.z;
    let diffuseNormal = cubeDir(gid.z, diffuseUV);
    let diffuse = diffuseColor(diffuseNormal, count) * params.control.y;
    textureStore(irradianceCube, vec2i(gid.xy), i32(gid.z), vec4f(diffuse, 1.0));
  }
}
`;

export interface StudioIBLOptions {
  readonly size?: number;
  readonly mipLevels?: number;
  readonly irradianceSize?: number;
  readonly sampleCount?: number;
  readonly intensity?: number;
}

export interface StudioIBLTextureView {}

export interface StudioIBLComputePass {
  setPipeline(pipeline: unknown): void;
  setBindGroup(index: number, bindGroup: unknown): void;
  dispatchWorkgroups(x: number, y?: number, z?: number): void;
  end(): void;
}

export interface StudioIBLEncoder {
  beginComputePass(descriptor?: { label?: string }): StudioIBLComputePass;
}

interface StudioIBLBuffer {
  destroy(): void;
}

interface StudioIBLTexture {
  createView(descriptor?: Record<string, unknown>): StudioIBLTextureView;
  destroy(): void;
}

interface StudioIBLComputePipeline {
  getBindGroupLayout(index: number): unknown;
}

interface StudioIBLDevice {
  readonly queue: {
    writeBuffer(buffer: unknown, offset: number, data: ArrayBufferView): void;
  };
  createTexture(descriptor: {
    label: string;
    size: { width: number; height: number; depthOrArrayLayers: number };
    mipLevelCount?: number;
    format: string;
    usage: number;
  }): StudioIBLTexture;
  createBuffer(descriptor: { label: string; size: number; usage: number }): StudioIBLBuffer;
  createShaderModule(descriptor: { label: string; code: string }): unknown;
  createComputePipeline(descriptor: {
    label: string;
    layout: "auto";
    compute: { module: unknown; entryPoint: string };
  }): StudioIBLComputePipeline;
  createBindGroup(descriptor: {
    label?: string;
    layout: unknown;
    entries: readonly { binding: number; resource: unknown }[];
  }): unknown;
}

export interface StudioIBLController {
  generate(encoder: StudioIBLEncoder, preset?: StudioIBLPresetName): void;
  cubemapView(): StudioIBLTextureView;
  prefilteredView(): StudioIBLTextureView;
  irradianceView(): StudioIBLTextureView;
  preset(): StudioIBLPresetName;
  dispose(): void;
}

const PRESET_NAMES: readonly StudioIBLPresetName[] = [
  "studio", "sunset", "dawn", "midnight", "cyber-neon", "gallery", "product-softbox",
];
const TEXTURE_BINDING = 0x04;
const STORAGE_BINDING = 0x08;
const BUFFER_COPY_DST = 0x08;
const BUFFER_UNIFORM = 0x40;

function clampInteger(value: number | undefined, fallback: number, minimum: number, maximum: number): number {
  const candidate = value ?? fallback;
  if (!Number.isFinite(candidate)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.floor(candidate)));
}

function presetIndex(name: StudioIBLPresetName): number {
  return PRESET_NAMES.indexOf(name);
}

function makeParams(size: number, secondDimension: number, baseSize: number, samples: number, roughness: number, intensity: number, irradianceSize = 0): Uint8Array {
  const bytes = new ArrayBuffer(32);
  const words = new Uint32Array(bytes);
  const values = new Float32Array(bytes);
  words[0] = size;
  words[1] = secondDimension;
  words[2] = baseSize;
  words[3] = samples;
  values[4] = roughness;
  values[5] = intensity;
  values[6] = irradianceSize;
  values[7] = 0;
  return new Uint8Array(bytes);
}

export function createStudioIBLController(device: StudioIBLDevice, opts: StudioIBLOptions = {}): StudioIBLController {
  const size = clampInteger(opts.size, 128, 4, 2048);
  const maxMipLevels = Math.floor(Math.log2(size)) + 1;
  const mipLevels = clampInteger(opts.mipLevels, maxMipLevels, 1, maxMipLevels);
  const irradianceSize = clampInteger(opts.irradianceSize, Math.min(size, 32), 4, size);
  const sampleCount = clampInteger(opts.sampleCount, 32, 1, 256);
  const intensity = Number.isFinite(opts.intensity) ? Math.max(0, opts.intensity as number) : 1;
  const cubeTexture = device.createTexture({
    label: "studio-ibl-radiance",
    size: { width: size, height: size, depthOrArrayLayers: 6 },
    format: "rgba16float",
    usage: TEXTURE_BINDING | STORAGE_BINDING,
  });
  const prefilteredTexture = device.createTexture({
    label: "studio-ibl-prefiltered",
    size: { width: size, height: size, depthOrArrayLayers: 6 },
    mipLevelCount: mipLevels,
    format: "rgba16float",
    usage: TEXTURE_BINDING | STORAGE_BINDING,
  });
  const irradianceTexture = device.createTexture({
    label: "studio-ibl-irradiance",
    size: { width: irradianceSize, height: irradianceSize, depthOrArrayLayers: 6 },
    format: "rgba16float",
    usage: TEXTURE_BINDING | STORAGE_BINDING,
  });
  const cubeView = cubeTexture.createView({ dimension: "cube", baseArrayLayer: 0, arrayLayerCount: 6, mipLevelCount: 1 });
  const prefilteredView = prefilteredTexture.createView({ dimension: "cube", baseArrayLayer: 0, arrayLayerCount: 6, mipLevelCount: mipLevels });
  const irradianceView = irradianceTexture.createView({ dimension: "cube", baseArrayLayer: 0, arrayLayerCount: 6, mipLevelCount: 1 });

  const generateModule = device.createShaderModule({ label: "studio-ibl-generate-wgsl", code: STUDIO_IBL_GENERATE_WGSL });
  const prefilterModule = device.createShaderModule({ label: "studio-ibl-prefilter-wgsl", code: STUDIO_IBL_PREFILTER_WGSL });
  const generatePipeline = device.createComputePipeline({
    label: "studio-ibl-generate",
    layout: "auto",
    compute: { module: generateModule, entryPoint: "generateStudioCube" },
  });
  const prefilterPipeline = device.createComputePipeline({
    label: "studio-ibl-prefilter",
    layout: "auto",
    compute: { module: prefilterModule, entryPoint: "prefilterStudioCube" },
  });
  const generateLayout = generatePipeline.getBindGroupLayout(0);
  const prefilterLayout = prefilterPipeline.getBindGroupLayout(0);
  const uniformBuffers: StudioIBLBuffer[] = [];
  let activePreset: StudioIBLPresetName = "studio";
  let disposed = false;

  function makeUniform(label: string, data: Uint8Array): StudioIBLBuffer {
    const buffer = device.createBuffer({ label, size: 32, usage: BUFFER_UNIFORM | BUFFER_COPY_DST });
    uniformBuffers.push(buffer);
    device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  }

  function assertLive(): void {
    if (disposed) throw new Error("Studio IBL controller has been disposed");
  }

  function generate(encoder: StudioIBLEncoder, selected?: StudioIBLPresetName): void {
    assertLive();
    if (selected !== undefined && Object.hasOwn(STUDIO_IBL_PRESETS, selected)) activePreset = selected;
    const choice = STUDIO_IBL_PRESETS[activePreset];
    const selectedIndex = presetIndex(activePreset);
    const intensityScale = intensity * choice.intensity;
    const generateBuffer = makeUniform("studio-ibl-generate-params", makeParams(size, selectedIndex, size, sampleCount, 0, intensityScale));
    const generateGroup = device.createBindGroup({
      label: "studio-ibl-generate-bindings",
      layout: generateLayout,
      entries: [
        { binding: 0, resource: { buffer: generateBuffer } },
        { binding: 1, resource: cubeTexture.createView({ dimension: "2d-array", baseArrayLayer: 0, arrayLayerCount: 6, baseMipLevel: 0, mipLevelCount: 1 }) },
      ],
    });
    const generatePass = encoder.beginComputePass({ label: "studio-ibl-generate-pass" });
    generatePass.setPipeline(generatePipeline);
    generatePass.setBindGroup(0, generateGroup);
    generatePass.dispatchWorkgroups(Math.ceil(size / 8), Math.ceil(size / 8), 6);
    generatePass.end();

    for (let mip = 0; mip < mipLevels; mip++) {
      const mipSize = Math.max(1, size >> mip);
      const roughness = mipLevels > 1 ? mip / (mipLevels - 1) : 0;
      const mipBuffer = makeUniform(`studio-ibl-prefilter-params-${mip}`, makeParams(mipSize, mip, size, sampleCount, roughness, intensityScale, irradianceSize));
      const mipGroup = device.createBindGroup({
        label: `studio-ibl-prefilter-bindings-${mip}`,
        layout: prefilterLayout,
        entries: [
          { binding: 0, resource: { buffer: mipBuffer } },
          { binding: 1, resource: cubeTexture.createView({ dimension: "2d-array", baseArrayLayer: 0, arrayLayerCount: 6, baseMipLevel: 0, mipLevelCount: 1 }) },
          { binding: 2, resource: prefilteredTexture.createView({ dimension: "2d-array", baseArrayLayer: 0, arrayLayerCount: 6, baseMipLevel: mip, mipLevelCount: 1 }) },
          { binding: 3, resource: irradianceTexture.createView({ dimension: "2d-array", baseArrayLayer: 0, arrayLayerCount: 6, baseMipLevel: 0, mipLevelCount: 1 }) },
        ],
      });
      const pass = encoder.beginComputePass({ label: `studio-ibl-prefilter-mip-${mip}` });
      pass.setPipeline(prefilterPipeline);
      pass.setBindGroup(0, mipGroup);
      pass.dispatchWorkgroups(Math.ceil(mipSize / 8), Math.ceil(mipSize / 8), 6);
      pass.end();
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    for (const buffer of uniformBuffers) buffer.destroy();
    cubeTexture.destroy();
    prefilteredTexture.destroy();
    irradianceTexture.destroy();
  }

  return {
    generate,
    cubemapView: () => cubeView,
    prefilteredView: () => prefilteredView,
    irradianceView: () => irradianceView,
    preset: () => activePreset,
    dispose,
  };
}
