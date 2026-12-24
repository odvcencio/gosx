export type Matrix4 = ArrayLike<number>;
export type Plane4 = ArrayLike<number>;

/** Build a column-major homogeneous reflection matrix for n·x + offset = 0. */
export function computePlanarReflectionMatrix(planeNormal: ArrayLike<number>, planeOffset: number): number[] {
  if (planeNormal.length < 3 || !Number.isFinite(planeOffset)) {
    throw new TypeError("A finite plane offset and three-component normal are required");
  }
  const nx = Number(planeNormal[0]);
  const ny = Number(planeNormal[1]);
  const nz = Number(planeNormal[2]);
  const length = Math.hypot(nx, ny, nz);
  if (!Number.isFinite(length) || length <= 1e-12) throw new RangeError("Plane normal must be non-zero");
  const normal = [nx / length, ny / length, nz / length];
  const distance = planeOffset / length;
  const result = new Array<number>(16).fill(0);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      let value: number;
      if (row < 3 && column < 3) {
        value = (row === column ? 1 : 0) - 2 * normal[row]! * normal[column]!;
      } else if (row < 3 && column === 3) {
        value = -2 * distance * normal[row]!;
      } else {
        value = row === 3 && column === 3 ? 1 : 0;
      }
      result[column * 4 + row] = value;
    }
  }
  return result;
}

function invertColumnMajor4(matrix: Matrix4): number[] {
  if (matrix.length !== 16) throw new TypeError("A 4x4 projection matrix is required");
  const augmented: number[][] = [];
  for (let row = 0; row < 4; row++) {
    const values = new Array<number>(8);
    for (let column = 0; column < 4; column++) {
      const value = Number(matrix[column * 4 + row]);
      if (!Number.isFinite(value)) throw new TypeError("Projection matrix must contain finite values");
      values[column] = value;
      values[column + 4] = row === column ? 1 : 0;
    }
    augmented.push(values);
  }
  for (let column = 0; column < 4; column++) {
    let pivotRow = column;
    for (let row = column + 1; row < 4; row++) {
      if (Math.abs(augmented[row]![column]!) > Math.abs(augmented[pivotRow]![column]!)) pivotRow = row;
    }
    const pivot = augmented[pivotRow]![column]!;
    if (Math.abs(pivot) <= 1e-14) throw new RangeError("Projection matrix must be invertible");
    [augmented[column], augmented[pivotRow]] = [augmented[pivotRow]!, augmented[column]!];
    const active = augmented[column]!;
    for (let j = 0; j < 8; j++) active[j] = active[j]! / pivot;
    for (let row = 0; row < 4; row++) {
      if (row === column) continue;
      const values = augmented[row]!;
      const factor = values[column]!;
      for (let j = 0; j < 8; j++) values[j] = values[j]! - factor * active[j]!;
    }
  }
  const inverse = new Array<number>(16);
  for (let row = 0; row < 4; row++) {
    for (let column = 0; column < 4; column++) inverse[column * 4 + row] = augmented[row]![column + 4]!;
  }
  return inverse;
}

/** Replace the WebGPU zero-to-one near clip plane with a view-space plane. */
export function computeObliqueClipMatrix(projMatrix: Matrix4, clipPlaneViewSpace: Plane4): number[] {
  if (clipPlaneViewSpace.length !== 4) throw new TypeError("A four-component clip plane is required");
  const plane = Array.from(clipPlaneViewSpace, Number);
  if (!plane.every(Number.isFinite)) throw new TypeError("Clip plane must contain finite values");
  const inverse = invertColumnMajor4(projMatrix);
  const corner = [plane[0]! >= 0 ? 1 : -1, plane[1]! >= 0 ? 1 : -1, 1, 1];
  const farCorner = new Array<number>(4).fill(0);
  for (let row = 0; row < 4; row++) {
    for (let column = 0; column < 4; column++) farCorner[row] += inverse[column * 4 + row]! * corner[column]!;
  }
  let denominator = 0;
  for (let index = 0; index < 4; index++) denominator += plane[index]! * farCorner[index]!;
  if (!Number.isFinite(denominator) || Math.abs(denominator) <= 1e-12) {
    throw new RangeError("Clip plane is parallel to the oblique far corner");
  }
  const scale = 1 / denominator;
  const result = Array.from(projMatrix, Number);
  for (let column = 0; column < 4; column++) result[column * 4 + 2] = plane[column]! * scale;
  return result;
}

export const PLANAR_REFLECTOR_BLUR_WGSL = /* wgsl */ `
struct BlurSettings {
  extent: vec2<u32>,
  axis: vec2<i32>,
  blurRadius: f32,
  surfaceRoughness: f32,
};

@group(0) @binding(0) var sourceTex: texture_2d<f32>;
@group(0) @binding(1) var outputTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<uniform> settings: BlurSettings;

fn clampCoord(pos: vec2<i32>, extent: vec2<u32>) -> vec2<i32> {
  return clamp(pos, vec2<i32>(0), vec2<i32>(extent) - vec2<i32>(1));
}

@compute @workgroup_size(8, 8, 1)
fn blurMain(@builtin(global_invocation_id) invocation: vec3<u32>) {
  let extent = textureDimensions(sourceTex);
  if (invocation.x >= extent.x || invocation.y >= extent.y) { return; }
  let center = vec2<i32>(invocation.xy);
  let stride = max(0.5, settings.blurRadius * (1.0 + settings.surfaceRoughness * 2.0));
  let stepVec = vec2<f32>(settings.axis) * stride;
  let weights = array<f32, 5>(0.227027, 0.194595, 0.121622, 0.054054, 0.016216);
  var color = textureLoad(sourceTex, center, 0) * weights[0];
  for (var tap: u32 = 1u; tap < 5u; tap = tap + 1u) {
    let delta = vec2<i32>(round(stepVec * f32(tap)));
    let positive = textureLoad(sourceTex, clampCoord(center + delta, extent), 0);
    let negative = textureLoad(sourceTex, clampCoord(center - delta, extent), 0);
    color = color + (positive + negative) * weights[tap];
  }
  textureStore(outputTex, center, color);
}
`;

export const PLANAR_REFLECTOR_COMPOSITE_WGSL = /* wgsl */ `
struct CompositeSettings {
  surfaceRoughness: f32,
  wetCoverage: f32,
  baseReflectance: f32,
  padding: f32,
};

struct FullscreenVaryings {
  @builtin(position) clipPosition: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) normView: vec3<f32>,
  @location(2) eyeDir: vec3<f32>,
};

@group(0) @binding(0) var sceneTex: texture_2d<f32>;
@group(0) @binding(1) var mirrorTex: texture_2d<f32>;
@group(0) @binding(2) var<uniform> settings: CompositeSettings;

fn clampCoord(pos: vec2<i32>, extent: vec2<u32>) -> vec2<i32> {
  return clamp(pos, vec2<i32>(0), vec2<i32>(extent) - vec2<i32>(1));
}

fn bilinearRead(tex: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> {
  let extent = textureDimensions(tex);
  let safeUv = clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0));
  let position = safeUv * vec2<f32>(extent) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(position));
  let weight = fract(position);
  let c00 = textureLoad(tex, clampCoord(base, extent), 0);
  let c10 = textureLoad(tex, clampCoord(base + vec2<i32>(1, 0), extent), 0);
  let c01 = textureLoad(tex, clampCoord(base + vec2<i32>(0, 1), extent), 0);
  let c11 = textureLoad(tex, clampCoord(base + vec2<i32>(1, 1), extent), 0);
  return mix(mix(c00, c10, weight.x), mix(c01, c11, weight.x), weight.y);
}

@vertex
fn fullscreenVertex(@builtin(vertex_index) vertexIndex: u32) -> FullscreenVaryings {
  let uv = vec2<f32>(f32((vertexIndex << 1u) & 2u), f32(vertexIndex & 2u));
  var result: FullscreenVaryings;
  result.clipPosition = vec4<f32>(uv * 2.0 - vec2<f32>(1.0), 0.0, 1.0);
  result.uv = uv;
  result.normView = vec3<f32>(0.0, 0.0, 1.0);
  result.eyeDir = normalize(vec3<f32>((uv - vec2<f32>(0.5)) * 2.0, 1.0));
  return result;
}

fn schlickFresnel(cosine: f32, baseReflectance: f32) -> f32 {
  let grazing = pow(1.0 - clamp(cosine, 0.0, 1.0), 5.0);
  return baseReflectance + (1.0 - baseReflectance) * grazing;
}

@fragment
fn compositeMain(input: FullscreenVaryings) -> @location(0) vec4<f32> {
  let base = bilinearRead(sceneTex, input.uv);
  let mirror = bilinearRead(mirrorTex, input.uv);
  let cosine = clamp(dot(normalize(input.normView), normalize(input.eyeDir)), 0.0, 1.0);
  let schlick = schlickFresnel(cosine, clamp(settings.baseReflectance, 0.0, 1.0));
  let fresnel = clamp(schlick + pow(1.0 - cosine, 2.0) * 0.08, 0.0, 1.0);
  let microPattern = sin(dot(floor(input.uv * vec2<f32>(textureDimensions(sceneTex)) * 0.25), vec2<f32>(12.9898, 78.233)));
  let microRoughness = clamp(settings.surfaceRoughness + microPattern * 0.012, 0.0, 1.0);
  let distanceFromContact = length((input.uv - vec2<f32>(0.5)) * 2.0);
  let contactSharpness = exp(-distanceFromContact * (2.0 + microRoughness * 4.0));
  let texel = 1.0 / vec2<f32>(textureDimensions(mirrorTex));
  let neighborAverage = (
    bilinearRead(mirrorTex, input.uv + vec2<f32>(texel.x, 0.0)).rgb
    + bilinearRead(mirrorTex, input.uv - vec2<f32>(texel.x, 0.0)).rgb
    + bilinearRead(mirrorTex, input.uv + vec2<f32>(0.0, texel.y)).rgb
    + bilinearRead(mirrorTex, input.uv - vec2<f32>(0.0, texel.y)).rgb
  ) * 0.25;
  let sharpMirror = mirror.rgb + (mirror.rgb - neighborAverage) * contactSharpness * (1.0 - microRoughness) * 0.18;
  let wetWeight = settings.wetCoverage * (1.0 - 0.5 * microRoughness);
  let radialDistance = length((input.uv - vec2<f32>(0.5)) * 2.0);
  let radialEdgeFade = 1.0 - smoothstep(0.72, 1.18, radialDistance);
  let microModulation = 1.0 - microRoughness * 0.012 + microPattern * 0.004;
  let reflectWeight = clamp(max(fresnel, wetWeight) * microModulation * radialEdgeFade, 0.0, 1.0);
  let resultColor = mix(base.rgb, sharpMirror, reflectWeight);
  return vec4<f32>(resultColor, base.a);
}
`;

export const TRANSMISSION_DISPERSION_WGSL = /* wgsl */ `
struct TransmissionSettings {
  wavelengthIndex: vec3<f32>,
  thickness: f32,
  absorption: vec3<f32>,
  dispersionScale: f32,
};

struct TransmissionVaryings {
  @builtin(position) clipPosition: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) normView: vec3<f32>,
  @location(2) eyeDir: vec3<f32>,
};

@group(0) @binding(0) var sourceTex: texture_2d<f32>;
@group(0) @binding(1) var<uniform> settings: TransmissionSettings;

fn clampCoord(pos: vec2<i32>, extent: vec2<u32>) -> vec2<i32> {
  return clamp(pos, vec2<i32>(0), vec2<i32>(extent) - vec2<i32>(1));
}

fn bilinearRead(tex: texture_2d<f32>, uv: vec2<f32>) -> vec4<f32> {
  let extent = textureDimensions(tex);
  let safeUv = clamp(uv, vec2<f32>(0.0), vec2<f32>(1.0));
  let position = safeUv * vec2<f32>(extent) - vec2<f32>(0.5);
  let base = vec2<i32>(floor(position));
  let weight = fract(position);
  let c00 = textureLoad(tex, clampCoord(base, extent), 0);
  let c10 = textureLoad(tex, clampCoord(base + vec2<i32>(1, 0), extent), 0);
  let c01 = textureLoad(tex, clampCoord(base + vec2<i32>(0, 1), extent), 0);
  let c11 = textureLoad(tex, clampCoord(base + vec2<i32>(1, 1), extent), 0);
  return mix(mix(c00, c10, weight.x), mix(c01, c11, weight.x), weight.y);
}

@fragment
fn transmissionMain(input: TransmissionVaryings) -> @location(0) vec4<f32> {
  let norm = normalize(input.normView);
  let eye = normalize(input.eyeDir);
  let lambdaR = 0.650;
  let lambdaG = 0.510;
  let lambdaB = 0.475;
  let inverseLambdaSquared = vec3<f32>(1.0 / (lambdaR * lambdaR), 1.0 / (lambdaG * lambdaG), 1.0 / (lambdaB * lambdaB));
  let referenceIndex = dot(settings.wavelengthIndex, vec3<f32>(1.0 / 3.0));
  let cauchyB = max(settings.dispersionScale, 0.0) * 0.025;
  let cauchyA = referenceIndex - cauchyB * inverseLambdaSquared.y;
  let cauchyIndex = max(vec3<f32>(cauchyA) + cauchyB * inverseLambdaSquared, vec3<f32>(1.0));
  let directionR = refract(-eye, norm, 1.0 / cauchyIndex.r);
  let directionG = refract(-eye, norm, 1.0 / cauchyIndex.g);
  let directionB = refract(-eye, norm, 1.0 / cauchyIndex.b);
  let scale = settings.thickness * settings.dispersionScale;
  let offsetR = (directionR.xy - directionG.xy) * scale;
  let offsetB = (directionB.xy - directionG.xy) * scale;
  let redTexel = bilinearRead(sourceTex, input.uv + offsetR);
  let greenTexel = bilinearRead(sourceTex, input.uv);
  let blueTexel = bilinearRead(sourceTex, input.uv + offsetB);
  let transmitted = vec3<f32>(redTexel.r, greenTexel.g, blueTexel.b);
  let opticalThickness = max(settings.thickness, 0.0) / max(abs(dot(norm, eye)), 0.08);
  let attenuation = exp(-max(settings.absorption, vec3<f32>(0.0)) * opticalThickness);
  return vec4<f32>(transmitted * attenuation, greenTexel.a);
}
`;

export interface PlanarReflectorOptions {
  blurPasses?: number;
  roughness?: number;
  format?: string;
}

export interface PlanarReflectorEncodeOptions {
  reflectionView?: any;
  sceneView?: any;
  destinationView?: any;
  pass?: any;
  roughness?: number;
  wetness?: number;
  baseReflectance?: number;
}

interface ReflectorResources {
  width: number;
  height: number;
  reflectionTexture: any;
  reflectionView: any;
  blurTextures: [any, any];
  blurViews: [any, any];
}

export interface PlanarReflectorPrepared {
  reflectionTexture: any;
  reflectionView: any;
  blurredTexture: any;
  blurredView: any;
}

export class PlanarReflectorController {
  private readonly device: any;
  private readonly blurPasses: number;
  private readonly defaultRoughness: number;
  private readonly colorFormat: string;
  private readonly blurPipeline: any;
  private readonly blurLayout: any;
  private resources: ReflectorResources | null = null;
  private readonly ownedTextures: any[] = [];
  private readonly ownedBuffers: any[] = [];
  private uniformBuffers: any[] = [];
  private compositePipeline: any = null;
  private reflectorCompositeLayout: any = null;
  private compositeSettingsBuffer: any = null;
  private lastBlurView: any = null;
  private prepared: PlanarReflectorPrepared | null = null;
  // One bind group per (input, output, settings) triple, so a steady frame creates none.
  private blurGroups: WeakMap<object, Map<any, any>> = new WeakMap();
  private disposed = false;

  constructor(device: any, opts: PlanarReflectorOptions = {}) {
    if (!device || typeof device.createShaderModule !== "function" || typeof device.createComputePipeline !== "function") {
      throw new TypeError("A WebGPU device is required");
    }
    this.device = device;
    this.blurPasses = Number.isFinite(opts.blurPasses)
      ? Math.max(1, Math.min(4, Math.floor(opts.blurPasses!)))
      : 1;
    this.defaultRoughness = clampFinite(opts.roughness ?? 0.35, 0, 1, 0.35);
    this.colorFormat = opts.format ?? "rgba16float";
    const module = device.createShaderModule({ label: "planar-reflector-blur", code: PLANAR_REFLECTOR_BLUR_WGSL });
    this.blurPipeline = device.createComputePipeline({
      label: "planar-reflector-blur-pipeline",
      layout: "auto",
      compute: { module, entryPoint: "blurMain" },
    });
    this.blurLayout = this.blurPipeline.getBindGroupLayout(0);
  }

  prepare(width: number, height: number, blur = true): PlanarReflectorPrepared {
    this.assertLive();
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
      throw new RangeError("Reflector dimensions must be positive integers");
    }
    if (!blur) {
      // A sharp mirror draws from the mirrored pass's own image.
      this.releasePreparedResources();
      return { width, height } as unknown as PlanarReflectorPrepared;
    }
    if (this.prepared && this.resources?.width === width && this.resources.height === height) return this.prepared;
    this.releasePreparedResources();
    const baseUsage = 4 | 16;
    const blurUsage = 4 | 8 | 16;
    const makeTexture = (label: string, usage: number): any => {
      const texture = this.device.createTexture({
        label,
        size: { width, height, depthOrArrayLayers: 1 },
        dimension: "2d",
        format: "rgba16float",
        usage,
      });
      this.ownedTextures.push(texture);
      return texture;
    };
    const reflectionTexture = makeTexture("planar-reflector-source", baseUsage);
    const blurTextureA = makeTexture("planar-reflector-blur-a", blurUsage);
    const blurTextureB = makeTexture("planar-reflector-blur-b", blurUsage);
    const reflectionView = reflectionTexture.createView();
    const blurViews: [any, any] = [blurTextureA.createView(), blurTextureB.createView()];
    const uniformUsage = 64 | 8;
    this.uniformBuffers = [];
    for (let index = 0; index < this.blurPasses * 2; index++) {
      const buffer = this.device.createBuffer({ label: "planar-reflector-blur-settings", size: 32, usage: uniformUsage });
      this.uniformBuffers.push(buffer);
      this.ownedBuffers.push(buffer);
    }
    this.resources = {
      width,
      height,
      reflectionTexture,
      reflectionView,
      blurTextures: [blurTextureA, blurTextureB],
      blurViews,
    };
    this.lastBlurView = null;
    this.prepared = {
      reflectionTexture,
      reflectionView,
      blurredTexture: blurTextureB,
      blurredView: blurViews[1],
    };
    return this.prepared;
  }

  encodeBlurAndComposite(encoder: any, opts: PlanarReflectorEncodeOptions = {}): any {
    this.assertLive();
    const resources = this.resources;
    if (!resources) throw new Error("prepare(width, height) must be called before encoding");
    if (!encoder || typeof encoder.beginComputePass !== "function") throw new TypeError("A command encoder is required");
    const sourceView = viewOf(opts.reflectionView) ?? resources.reflectionView;
    let currentView = sourceView;
    let bufferIndex = 0;
    const roughness = clampFinite(opts.roughness ?? this.defaultRoughness, 0, 1, this.defaultRoughness);
    for (let passIndex = 0; passIndex < this.blurPasses * 2; passIndex++) {
      const outputSlot = currentView === resources.blurViews[0] ? 1 : 0;
      const outputView = resources.blurViews[outputSlot]!;
      const axis = passIndex % 2 === 0 ? [1, 0] : [0, 1];
      this.writeBlurSettings(this.uniformBuffers[bufferIndex]!, resources.width, resources.height, axis[0]!, axis[1]!, roughness);
      const group = this.blurGroup(currentView, outputView, this.uniformBuffers[bufferIndex]!);
      const pass = encoder.beginComputePass({ label: "planar-reflector-blur" });
      pass.setPipeline(this.blurPipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(resources.width / 8), Math.ceil(resources.height / 8), 1);
      pass.end();
      currentView = outputView;
      bufferIndex++;
    }
    this.lastBlurView = currentView;
    this.encodeComposite(encoder, opts, currentView);
    return currentView;
  }

  private blurGroup(input: any, output: any, buffer: any): any {
    let byBuffer = this.blurGroups.get(input);
    if (!byBuffer) this.blurGroups.set(input, byBuffer = new Map());
    let group = byBuffer.get(buffer);
    if (!group) {
      group = this.device.createBindGroup({
        label: "planar-reflector-blur-bind-group",
        layout: this.blurLayout,
        entries: [
          { binding: 0, resource: input },
          { binding: 1, resource: output },
          { binding: 2, resource: { buffer } },
        ],
      });
      byBuffer.set(buffer, group);
    }
    return group;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.releasePreparedResources();
    for (const buffer of this.ownedBuffers.splice(0)) {
      if (buffer && typeof buffer.destroy === "function") buffer.destroy();
    }
    this.compositeSettingsBuffer = null;
  }

  private encodeComposite(encoder: any, opts: PlanarReflectorEncodeOptions, mirrorView: any): void {
    if (!opts.sceneView) return;
    const renderPass = opts.pass ?? (opts.destinationView && typeof encoder.beginRenderPass === "function"
      ? encoder.beginRenderPass({
          label: "planar-reflector-composite",
          colorAttachments: [{ view: opts.destinationView, loadOp: "load", storeOp: "store" }],
        })
      : null);
    if (!renderPass || !opts.sceneView) return;
    this.ensureCompositePipeline();
    const sceneView = viewOf(opts.sceneView);
    const group = this.device.createBindGroup({
      label: "planar-reflector-composite-bind-group",
      layout: this.reflectorCompositeLayout,
      entries: [
        { binding: 0, resource: sceneView },
        { binding: 1, resource: mirrorView },
        { binding: 2, resource: { buffer: this.compositeSettingsBuffer } },
      ],
    });
    this.writeCompositeSettings(
      clampFinite(opts.roughness ?? this.defaultRoughness, 0, 1, this.defaultRoughness),
      clampFinite(opts.wetness ?? 0.5, 0, 1, 0.5),
      clampFinite(opts.baseReflectance ?? 0.04, 0, 1, 0.04),
    );
    renderPass.setPipeline(this.compositePipeline);
    renderPass.setBindGroup(0, group);
    renderPass.draw(3, 1, 0, 0);
    if (opts.pass == null && typeof renderPass.end === "function") renderPass.end();
  }

  private ensureCompositePipeline(): void {
    if (this.compositePipeline) return;
    if (typeof this.device.createRenderPipeline !== "function") throw new TypeError("Device does not support render pipelines");
    const module = this.device.createShaderModule({ label: "planar-reflector-composite", code: PLANAR_REFLECTOR_COMPOSITE_WGSL });
    this.compositePipeline = this.device.createRenderPipeline({
      label: "planar-reflector-composite-pipeline",
      layout: "auto",
      vertex: { module, entryPoint: "fullscreenVertex" },
      fragment: { module, entryPoint: "compositeMain", targets: [{ format: this.colorFormat }] },
      primitive: { topology: "triangle-list" },
    });
    this.reflectorCompositeLayout = this.compositePipeline.getBindGroupLayout(0);
    this.compositeSettingsBuffer = this.device.createBuffer({ label: "planar-reflector-composite-settings", size: 16, usage: 64 | 8 });
    this.ownedBuffers.push(this.compositeSettingsBuffer);
  }

  private writeBlurSettings(buffer: any, width: number, height: number, axisX: number, axisY: number, roughness: number): void {
    if (!this.device.queue || typeof this.device.queue.writeBuffer !== "function") return;
    const data = new ArrayBuffer(32);
    const view = new DataView(data);
    view.setUint32(0, width, true);
    view.setUint32(4, height, true);
    view.setInt32(8, axisX, true);
    view.setInt32(12, axisY, true);
    view.setFloat32(16, Math.max(0.5, roughness * 3), true);
    view.setFloat32(20, roughness, true);
    this.device.queue.writeBuffer(buffer, 0, data);
  }

  private writeCompositeSettings(roughness: number, wetness: number, reflectance: number): void {
    if (!this.compositeSettingsBuffer || !this.device.queue || typeof this.device.queue.writeBuffer !== "function") return;
    const data = new Float32Array([roughness, wetness, reflectance, 0]);
    this.device.queue.writeBuffer(this.compositeSettingsBuffer, 0, data);
  }

  private releasePreparedResources(): void {
    if (this.resources) {
      for (const texture of [this.resources.reflectionTexture, ...this.resources.blurTextures]) {
        const index = this.ownedTextures.indexOf(texture);
        if (index >= 0) this.ownedTextures.splice(index, 1);
        if (texture && typeof texture.destroy === "function") texture.destroy();
      }
      this.resources = null;
    }
    this.prepared = null;
    this.blurGroups = new WeakMap();
    for (const buffer of this.uniformBuffers.splice(0)) {
      const index = this.ownedBuffers.indexOf(buffer);
      if (index >= 0) this.ownedBuffers.splice(index, 1);
      if (buffer && typeof buffer.destroy === "function") buffer.destroy();
    }
    this.lastBlurView = null;
  }

  private assertLive(): void {
    if (this.disposed) throw new Error("Planar reflector controller has been disposed");
  }
}

export function createPlanarReflectorController(device: any, opts: PlanarReflectorOptions = {}): PlanarReflectorController {
  return new PlanarReflectorController(device, opts);
}

function viewOf(value: any): any {
  if (value == null) return null;
  return typeof value.createView === "function" ? value.createView() : value;
}

function clampFinite(value: number, minimum: number, maximum: number, fallback: number): number {
  return Number.isFinite(value) ? Math.max(minimum, Math.min(maximum, value)) : fallback;
}

// ---- Mirror surface and mirrored scene pass ----

type PlanarMirror = { id: string; positions: Float32Array; normal: number[]; offset: number; doubleSided: boolean };

const planarReflectorStates = new Map<object, any>();

const PLANAR_MIRROR_WGSL = `
struct Frame { view: mat4x4f, proj: mat4x4f };
struct Mirror { inverseSize: vec2f, reflectivity: f32, pad: f32 };
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<uniform> mirror: Mirror;
@group(0) @binding(2) var reflection: texture_2d<f32>;
@group(0) @binding(3) var reflectionSampler: sampler;
@vertex fn vertexMain(@location(0) position: vec3f) -> @builtin(position) vec4f {
  return frame.proj * frame.view * vec4f(position, 1.0);
}
@fragment fn fragmentMain(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  // The mirrored pass flips Y to keep triangle winding, so flip it back here.
  let uv = vec2f(pos.x * mirror.inverseSize.x, 1.0 - pos.y * mirror.inverseSize.y);
  // Premultiplied: where the mirrored view drew nothing, the surface shows.
  return textureSampleLevel(reflection, reflectionSampler, uv, 0.0) * mirror.reflectivity;
}
`;

function planarMirrorTransform(m: ArrayLike<number> | null, x: number, y: number, z: number): number[] {
  if (!m) return [x, y, z];
  return [
    m[0]! * x + m[4]! * y + m[8]! * z + m[12]!,
    m[1]! * x + m[5]! * y + m[9]! * z + m[13]!,
    m[2]! * x + m[6]! * y + m[10]! * z + m[14]!,
  ];
}

// planarMirrorSources lists the drawn surfaces with their object-local (or, for
// baked meshes, world) positions. Ordinary meshes may be folded into batches.
function planarMirrorSources(bundle: any): any[] {
  const out: any[] = [];
  for (const obj of Array.isArray(bundle?.meshObjects) ? bundle.meshObjects : []) {
    if (!obj) continue;
    out.push({ id: String(obj.id), kind: obj.kind, doubleSided: obj.doubleSided === true, positions: () => {
      if (obj.directVertices && obj.vertices?.positions) {
        return planarMirrorTriangles(planarMirrorWorld(obj.vertices.positions, 0, obj.vertices.count || obj.vertexCount, obj.modelMatrix || null), obj.vertices.indices);
      }
      return planarMirrorWorld(bundle.worldMeshPositions, obj.vertexOffset, obj.vertexCount, null);
    } });
  }
  for (const batch of Array.isArray(bundle?.instancedMeshes) ? bundle.instancedMeshes : []) {
    const ids = batch?.sourceObjectIds;
    if (!ids || !batch.vertices?.positions || !batch.transforms) continue;
    for (let slot = 0; slot < ids.length; slot++) {
      if (batch.sourceObjects && !batch.sourceObjects[slot]) continue;
      out.push({ id: String(ids[slot]), kind: batch.kind, doubleSided: batch.doubleSided === true,
        positions: () => planarMirrorTriangles(planarMirrorWorld(batch.vertices.positions, 0, batch.vertices.count, batch.transforms.subarray(slot * 16, slot * 16 + 16)), batch.vertices.indices) });
    }
  }
  return out;
}

function planarMirrorWorld(source: any, offset: number, count: number, matrix: ArrayLike<number> | null): Float32Array | null {
  const first = Math.floor(offset || 0), total = Math.floor(count || 0);
  if (!source || total < 3 || source.length < (first + total) * 3) return null;
  const out = new Float32Array(total * 3);
  for (let i = 0; i < total; i++) {
    const at = (first + i) * 3;
    out.set(planarMirrorTransform(matrix, source[at], source[at + 1], source[at + 2]), i * 3);
  }
  return out;
}

// planarMirrorTriangles expands an indexed mesh into the triangle list the
// mirror surface is drawn with.
function planarMirrorTriangles(vertices: Float32Array | null, indices: ArrayLike<number> | null | undefined): Float32Array | null {
  if (!vertices || !indices?.length) return vertices;
  const out = new Float32Array(indices.length * 3);
  for (let i = 0; i < indices.length; i++) {
    const at = indices[i]! * 3;
    if (!(at + 2 < vertices.length)) return null;
    out.set(vertices.subarray(at, at + 3), i * 3);
  }
  return out;
}

// planarMirrorInView is false when every vertex lies beyond the same side of
// the view, so that no part of the surface can show.
function planarMirrorInView(view: ArrayLike<number>, projection: ArrayLike<number>, positions: Float32Array): boolean {
  const m = planarMirrorMultiply(projection, view);
  let outside = 31;
  for (let i = 0; outside && i < positions.length; i += 3) {
    const x = positions[i]!, y = positions[i + 1]!, z = positions[i + 2]!;
    const cx = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!, cy = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
    const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
    outside &= (cx < -w ? 1 : 0) | (cx > w ? 2 : 0) | (cy < -w ? 4 : 0) | (cy > w ? 8 : 0) | (w <= 0 ? 16 : 0);
  }
  return !outside;
}

// planarMirrorPlane returns n·x + offset = 0 for a flat triangle list, with n on
// the front face, or null when the surface is not flat.
function planarMirrorPlane(positions: Float32Array): { normal: number[]; offset: number } | null {
  let nx = 0, ny = 0, nz = 0;
  for (let i = 0; i + 8 < positions.length; i += 9) {
    const ax = positions[i + 3]! - positions[i]!, ay = positions[i + 4]! - positions[i + 1]!, az = positions[i + 5]! - positions[i + 2]!;
    const bx = positions[i + 6]! - positions[i]!, by = positions[i + 7]! - positions[i + 1]!, bz = positions[i + 8]! - positions[i + 2]!;
    nx += ay * bz - az * by;
    ny += az * bx - ax * bz;
    nz += ax * by - ay * bx;
  }
  const length = Math.hypot(nx, ny, nz);
  if (!(length > 1e-9)) return null;
  nx /= length; ny /= length; nz /= length;
  const offset = -(nx * positions[0]! + ny * positions[1]! + nz * positions[2]!);
  let extent = 0;
  for (let i = 3; i < positions.length; i += 3) {
    extent = Math.max(extent, Math.hypot(positions[i]! - positions[0]!, positions[i + 1]! - positions[1]!, positions[i + 2]! - positions[2]!));
  }
  for (let i = 0; i < positions.length; i += 3) {
    if (Math.abs(nx * positions[i]! + ny * positions[i + 1]! + nz * positions[i + 2]! + offset) > Math.max(1e-4, extent * 1e-3)) return null;
  }
  return { normal: [nx, ny, nz], offset };
}

// The mirror is the mesh the author named, or the first plane in the scene.
function planarReflectorFindMirror(bundle: any, wanted: string): PlanarMirror | string {
  const sources = planarMirrorSources(bundle);
  const source = wanted ? sources.find((s) => s.id === wanted) : sources.find((s) => s.kind === "plane");
  if (!source) return "no-mirror";
  const positions = source.positions();
  const plane = positions && planarMirrorPlane(positions);
  if (!positions || !plane) return "mirror-not-flat";
  return { id: source.id, positions, normal: plane.normal, offset: plane.offset, doubleSided: source.doubleSided };
}

function planarMirrorViewPlane(view: ArrayLike<number>, plane: number[]): number[] {
  // For x_view = R x + t, a world plane (n, d) becomes (R n, d - (R n)·t).
  const nx = plane[0]!, ny = plane[1]!, nz = plane[2]!;
  const rx = view[0]! * nx + view[4]! * ny + view[8]! * nz;
  const ry = view[1]! * nx + view[5]! * ny + view[9]! * nz;
  const rz = view[2]! * nx + view[6]! * ny + view[10]! * nz;
  return [rx, ry, rz, plane[3]! - (rx * view[12]! + ry * view[13]! + rz * view[14]!)];
}

function planarMirrorMultiply(a: ArrayLike<number>, b: ArrayLike<number>): number[] {
  const out = new Array<number>(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) out[c * 4 + r] = a[r]! * b[c * 4]! + a[4 + r]! * b[c * 4 + 1]! + a[8 + r]! * b[c * 4 + 2]! + a[12 + r]! * b[c * 4 + 3]!;
  }
  return out;
}

function planarReflectorReport(owner: any, status: string): void {
  const mount = owner?.canvas?.parentNode;
  if (typeof mount?.setAttribute === "function") mount.setAttribute("data-gosx-scene3d-planar-reflector", status);
}

function planarReflectorUnitSetting(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : fallback;
}

function planarReflectorTargets(state: any, device: any, spec: any): void {
  const key = [spec.width, spec.height, spec.format, spec.samples, spec.specular].join(":");
  if (state.targetKey === key) return;
  planarReflectorReleaseTargets(state);
  const make = (label: string, format: string, samples: number): any => {
    const texture = device.createTexture({
      label: "planar-reflector-" + label, size: [spec.width, spec.height, 1], format, sampleCount: samples,
      // RENDER_ATTACHMENT, plus TEXTURE_BINDING for the images that are sampled.
      usage: samples > 1 ? 16 : 4 | 16,
    });
    state.textures.push(texture);
    return texture.createView();
  };
  state.color = make("color", spec.format, 1);
  state.msaa = spec.samples > 1 ? make("color-msaa", spec.format, spec.samples) : null;
  state.specular = spec.specular ? make("specular", "rgba16float", spec.samples) : null;
  state.depth = make("depth", "depth24plus", spec.samples);
  state.targetKey = key;
  state.groups.clear();
}

function planarReflectorReleaseTargets(state: any): void {
  for (const texture of state.textures.splice(0)) texture.destroy();
  state.targetKey = "";
  state.groups.clear();
}

function planarReflectorState(owner: any, device: any): any {
  let state = planarReflectorStates.get(owner);
  if (state && state.device !== device) {
    planarReflectorReleaseMirror(owner);
    state = undefined;
  }
  if (!state) {
    state = {
      device, textures: [] as any[], targetKey: "", groups: new Map(), pipelines: new Map(), module: null, sampler: null,
      frameBuffer: null, frameData: null, params: null, paramsData: new Float32Array(4), quadBuffer: null, quadBytes: 0,
      positions: null as Float32Array | null, mirrorView: null, ready: false,
    };
    planarReflectorStates.set(owner, state);
  }
  return state;
}

function planarReflectorUploadMirror(state: any, device: any, positions: Float32Array): void {
  const previous = state.positions;
  if (previous && previous.length === positions.length && previous.every((v: number, i: number) => v === positions[i])) return;
  if (!state.quadBuffer || state.quadBytes < positions.byteLength) {
    state.quadBuffer?.destroy();
    state.quadBuffer = device.createBuffer({ label: "planar-reflector-mirror", size: positions.byteLength, usage: 32 | 8 });
    state.quadBytes = positions.byteLength;
  }
  device.queue.writeBuffer(state.quadBuffer, 0, positions);
  state.positions = positions;
}

// planarReflectorRenderMirror runs before the main pass: it draws the mirrored
// scene into the reflector's own targets with the renderer's pipelines.
export function planarReflectorRenderMirror(ctx: any, controller: any, width: number, height: number): void {
  const scene = ctx.mirrorScene, owner = ctx.owner, device = ctx.device;
  const setting = ctx.environment?.planarReflector;
  const options = setting && typeof setting === "object" ? setting : {};
  const state = planarReflectorState(owner, device);
  state.ready = false;
  const mirror = planarReflectorFindMirror(ctx.bundle, typeof options.mirrorNode === "string" ? options.mirrorNode : "");
  if (typeof mirror === "string") {
    planarReflectorReport(owner, mirror);
    return;
  }
  const source: Float32Array = scene.frameData, view = source.subarray(0, 16);
  const camera = [source[32]!, source[33]!, source[34]!];
  if (!planarMirrorInView(view, source.subarray(16, 32), mirror.positions)) {
    planarReflectorReport(owner, "out-of-view");
    return;
  }
  let [nx, ny, nz] = mirror.normal as [number, number, number], d = mirror.offset;
  if (nx * camera[0]! + ny * camera[1]! + nz * camera[2]! + d < 0) {
    if (!mirror.doubleSided) {
      planarReflectorReport(owner, "behind-mirror");
      return;
    }
    nx = -nx; ny = -ny; nz = -nz; d = -d;
  }
  const reflection = computePlanarReflectionMatrix([nx, ny, nz], d);
  // Clip everything whose mirror image would sit in front of the mirror.
  const clip = planarMirrorViewPlane(view, [-nx, -ny, -nz, -d - 1e-3]);
  let projection: number[];
  try {
    projection = computeObliqueClipMatrix(source.subarray(16, 32), clip);
  } catch (_error) {
    planarReflectorReport(owner, "mirror-edge-on");
    return;
  }
  for (const i of [1, 5, 9, 13]) projection[i] = -projection[i]!;

  if (!state.frameBuffer) {
    state.frameBuffer = device.createBuffer({ label: "planar-reflector-frame", size: 256, usage: 64 | 8 });
    state.frameData = new Float32Array(64);
  }
  const data: Float32Array = state.frameData;
  data.set(source.subarray(0, Math.min(source.length, data.length)));
  data.set(planarMirrorMultiply(view, reflection), 0);
  data.set(projection, 16);
  data.set(planarMirrorTransform(reflection, camera[0]!, camera[1]!, camera[2]!), 32);
  new Uint32Array(data.buffer)[39] = 0; // The clustered light grid belongs to the main camera.
  device.queue.writeBuffer(state.frameBuffer, 0, data);

  planarReflectorTargets(state, device, { width, height, format: scene.format, samples: scene.samples, specular: scene.specular });
  const clear = { r: 0, g: 0, b: 0, a: 0 };
  const color: any = { view: state.msaa || state.color, loadOp: "clear", storeOp: state.msaa ? "discard" : "store", clearValue: clear };
  if (state.msaa) color.resolveTarget = state.color;
  const colorAttachments: any[] = [color];
  if (state.specular) colorAttachments.push({ view: state.specular, loadOp: "clear", storeOp: "discard", clearValue: clear });
  const pass = ctx.encoder.beginRenderPass({
    label: "planar-reflector-mirror", colorAttachments,
    depthStencilAttachment: { view: state.depth, depthLoadOp: "clear", depthClearValue: 1, depthStoreOp: "discard" },
  });
  try {
    scene.draw(pass, state.frameBuffer, mirror.id);
  } catch (_error) {
    // A pipeline still compiling: no reflection this frame.
    planarReflectorReport(owner, "pending");
    return;
  } finally {
    pass.end();
  }

  const roughness = planarReflectorUnitSetting(options.roughness, 0);
  state.mirrorView = state.color;
  if (roughness > 0 && controller?.encodeBlurAndComposite) {
    state.mirrorView = controller.encodeBlurAndComposite(ctx.encoder, { reflectionView: state.color, roughness });
  }
  planarReflectorUploadMirror(state, device, mirror.positions);
  state.paramsData[0] = 1 / width;
  state.paramsData[1] = 1 / height;
  state.paramsData[2] = planarReflectorUnitSetting(options.reflectivity || undefined, 0.8);
  state.params ||= device.createBuffer({ label: "planar-reflector-params", size: 16, usage: 64 | 8 });
  device.queue.writeBuffer(state.params, 0, state.paramsData);
  state.ready = true;
  planarReflectorReport(owner, "active");
}

function planarReflectorPipeline(state: any, device: any, target: any): any {
  const key = [target.colorFormats.join(","), target.depthFormat, target.sampleCount].join("|");
  let pipeline = state.pipelines.get(key);
  if (!pipeline) {
    state.module ||= device.createShaderModule({ label: "planar-reflector-mirror", code: PLANAR_MIRROR_WGSL });
    const blend = { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" };
    pipeline = device.createRenderPipeline({
      label: "planar-reflector-mirror-pipeline", layout: "auto",
      vertex: { module: state.module, entryPoint: "vertexMain",
        buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }] }] },
      fragment: { module: state.module, entryPoint: "fragmentMain", targets: target.colorFormats.map((format: string, i: number) =>
        i === 0 ? { format, blend: { color: blend, alpha: blend } } : { format, writeMask: 0 }) },
      primitive: { topology: "triangle-list", cullMode: "none" },
      // The surface is already in the depth buffer; the bias lets it win the tie.
      depthStencil: { format: target.depthFormat, depthWriteEnabled: false, depthCompare: "less-equal", depthBias: -4, depthBiasSlopeScale: -1 },
      multisample: { count: target.sampleCount },
    });
    state.pipelines.set(key, pipeline);
  }
  return pipeline;
}

export function planarReflectorDrawMirror(ctx: any): void {
  const state = ctx?.owner && planarReflectorStates.get(ctx.owner);
  const frameUniforms = ctx?.frameUniforms, target = ctx?.target, pass = ctx?.pass;
  if (!state?.ready || !frameUniforms || !target || !pass) return;
  const device = ctx.device;
  const pipeline = planarReflectorPipeline(state, device, target);
  let group = state.groups.get(pipeline);
  if (!group || group.view !== state.mirrorView || group.frame !== frameUniforms) {
    state.sampler ||= device.createSampler({ magFilter: "linear", minFilter: "linear" });
    group = { view: state.mirrorView, frame: frameUniforms, bindGroup: device.createBindGroup({
      label: "planar-reflector-mirror-bindings", layout: pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: frameUniforms } },
        { binding: 1, resource: { buffer: state.params } },
        { binding: 2, resource: state.mirrorView },
        { binding: 3, resource: state.sampler },
      ],
    }) };
    state.groups.set(pipeline, group);
  }
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group.bindGroup);
  pass.setVertexBuffer(0, state.quadBuffer);
  pass.draw(state.positions.length / 3);
}

export function planarReflectorReleaseMirror(owner: any): void {
  const state = planarReflectorStates.get(owner);
  if (!state) return;
  planarReflectorStates.delete(owner);
  planarReflectorReleaseTargets(state);
  for (const buffer of [state.frameBuffer, state.params, state.quadBuffer]) buffer?.destroy();
  owner?.canvas?.parentNode?.removeAttribute?.("data-gosx-scene3d-planar-reflector");
}
