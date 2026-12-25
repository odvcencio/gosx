// taau-wgpu.ts — Compute FSR2-class Temporal Anti-Aliasing & Upsampling (TAAU)
// with reactive masks, luma-instability locking, closest-depth 3x3 velocity dilation,
// 10x10 workgroup shared-memory YCoCg variance clipping, Catmull-Rom history, and compute RCAS.
// Exposed via window.__gosx_scene3d_taau_wgpu_api.

interface TAAUReactiveWeights {
  transparent?: number;
  emissive?: number;
  foliage?: number;
  disocclusion?: number;
  water?: number;
  particles?: number;
  splats?: number;
}

type TAAUBaseReactiveWeights = Required<Pick<TAAUReactiveWeights, "transparent" | "emissive" | "foliage" | "disocclusion">>;
type TAAUHistoryFilter = "catmull-rom" | "lanczos2";

interface TemporalVarianceGuidanceDescriptor {
  varianceView: any;
  reactiveView: any;
  width: number;
  height: number;
  renderScale: number;
  historyValid: boolean;
  frameIndex: number;
}

interface TAAUReactiveMaskSample {
  transparent?: number;
  emissive?: number;
  foliage?: number;
  disocclusion?: number;
  water?: number;
  particles?: number;
  splats?: number;
  lumaInstability?: number;
  coverage?: number;
}

interface TAAUDepthRejectionParams {
  renderScale: number;
  upscaleRatio: number;
  baseThreshold: number;
  effectiveThreshold: number;
  scaleFactor: number;
  minThreshold: number;
  maxThreshold: number;
  disocclusionBoost: number;
  staticHistoryBoost: number;
}

interface TAAUConfig {
  sharpness?: number;
  clampGamma?: number;
  historyWeight?: number;
  reactiveWeight?: number;
  reactiveWeights?: TAAUReactiveWeights;
  transparentReactiveWeight?: number;
  emissiveReactiveWeight?: number;
  foliageReactiveWeight?: number;
  disocclusionReactiveWeight?: number;
  depthThreshold?: number;
  depthRejectScaleFactor?: number;
  depthRejectMinThreshold?: number;
  depthRejectMaxThreshold?: number;
  depthRejectDisocclusionBoost?: number;
  staticHistoryBoost?: number;
  rcasClampLimit?: number;
  renderScale?: number;
  historyFilter?: TAAUHistoryFilter;
}

interface TAAUFrameInput {
  width?: number;
  height?: number;
  renderWidth?: number;
  renderHeight?: number;
  outputWidth?: number;
  outputHeight?: number;
  renderScale?: number;
  colorView: any;
  depthView: any;
  velocityView?: any;
  motionValidityView?: any;
  reactiveView?: any;
  packedReactiveMask?: boolean;
  transparentMaskView?: any;
  emissiveMaskView?: any;
  foliageMaskView?: any;
  disocclusionMaskView?: any;
  waterMaskView?: any;
  particlesMaskView?: any;
  splatsMaskView?: any;
  reactiveWeights?: TAAUReactiveWeights;
  viewProjection?: ArrayLike<number>;
  projection?: ArrayLike<number>;
  projectionOffset?: number;
  applyJitter?: boolean;
  view?: ArrayLike<number>;
  bundle?: any;
  samples?: number;
  depthResolved?: boolean;
  nowMs?: number;
  resetHistory?: boolean;
  cameraCut?: boolean;
  topologyGeneration?: number | string;
  config?: TAAUConfig;
  inlineTiming?: boolean;
  timestampWrites?: Record<string, unknown>;
}

interface TAAUController {
  prepare: (renderW: number, renderH: number, outputW: number, outputH: number) => boolean;
  beginFrame: (frame: TAAUFrameInput) => {
    renderWidth: number;
    renderHeight: number;
    outputWidth: number;
    outputHeight: number;
    renderScale: number;
    jitter: [number, number];
    projection: ArrayLike<number>;
    mipBias: number;
    jitterPhases: number;
    historyValid: boolean;
    resetReason: string;
    upscaled: boolean;
  } | null;
  resolve: (encoder: any, frame: TAAUFrameInput) => boolean;
  resetHistory: (reason?: string) => void;
  outputView: () => any; outputTexture: () => any;
  reactiveView: () => any;
  dilatedVelocityView: () => any;
  temporalGuidance: () => TemporalVarianceGuidanceDescriptor | null;
  stats: () => Record<string, unknown>;
  dispose: () => void;
  isDisposed: () => boolean;
}

(function () {
  function halton(index: number, base: number): number {
    let f = 1, r = 0, i = index;
    while (i > 0) { f /= base; r += f * (i % base); i = Math.floor(i / base); }
    return r;
  }

  function computeJitterPhases(renderW: number, renderH: number, outputW: number, outputH: number): number {
    const rw = Math.max(1, renderW);
    const rh = Math.max(1, renderH);
    const ow = Math.max(rw, outputW);
    const oh = Math.max(rh, outputH);
    const ratio = (ow * oh) / (rw * rh);
    return Math.max(8, Math.min(32, Math.ceil(8 * ratio)));
  }

  function computeMipBias(renderWidth: number, outputWidth: number): number {
    const rw = Math.max(1, renderWidth);
    const ow = Math.max(rw, outputWidth);
    return -Math.log2(ow / rw);
  }

  function haltonJitter(frameIndex: number, phases: number, renderWidth: number, renderHeight: number): [number, number] {
    const idx = (frameIndex % Math.max(1, phases)) + 1;
    const jx = halton(idx, 2) - 0.5;
    const jy = halton(idx, 3) - 0.5;
    // NDC offset: x in [-1/w, 1/w], y flipped for WebGPU top-down UVs.
    return [(jx * 2.0) / Math.max(1, renderWidth), (-jy * 2.0) / Math.max(1, renderHeight)];
  }

  function computeScaledDimensions(
    outputWidth: number,
    outputHeight: number,
    renderScale?: number
  ): {
    renderWidth: number;
    renderHeight: number;
    outputWidth: number;
    outputHeight: number;
    renderScale: number;
    upscaled: boolean;
  } {
    const ow = Math.max(1, outputWidth | 0);
    const oh = Math.max(1, outputHeight | 0);
    const rawScale = typeof renderScale === "number" && Number.isFinite(renderScale) && renderScale > 0 ? renderScale : 1.0;
    const scale = Math.max(0.5, Math.min(1.0, rawScale));
    const rw = Math.max(1, Math.min(ow, Math.round(ow * scale)));
    const rh = Math.max(1, Math.min(oh, Math.round(oh * scale)));
    return {
      renderWidth: rw,
      renderHeight: rh,
      outputWidth: ow,
      outputHeight: oh,
      renderScale: scale,
      upscaled: ow > rw || oh > rh,
    };
  }

  function applyProjectionJitter(
    projection: Float32Array | number[] | null | undefined,
    offset: number,
    frameIndex: number,
    phases: number,
    renderWidth: number,
    renderHeight: number
  ): { jitter: [number, number]; uvOffset: [number, number] } {
    const jitter = haltonJitter(frameIndex, phases, renderWidth, renderHeight);
    if (projection && projection.length >= offset + 16) {
      for (let col = 0; col < 4; col++) {
        const w = projection[offset + col * 4 + 3] || 0;
        (projection as number[])[offset + col * 4 + 0] = (projection[offset + col * 4 + 0] || 0) + jitter[0] * w;
        (projection as number[])[offset + col * 4 + 1] = (projection[offset + col * 4 + 1] || 0) + jitter[1] * w;
      }
    }
    return { jitter, uvOffset: [jitter[0] * 0.5, -jitter[1] * 0.5] };
  }

  function computeTemporalUpscaleSettings(
    outputWidth: number,
    outputHeight: number,
    renderScale?: number,
    historyFilter?: TAAUHistoryFilter
  ): ReturnType<typeof computeScaledDimensions> & { historyFilter: TAAUHistoryFilter } {
    const dimensions = computeScaledDimensions(outputWidth, outputHeight, renderScale);
    return {
      ...dimensions,
      historyFilter: historyFilter === "lanczos2" ? "lanczos2" : "catmull-rom",
    };
  }

  function computeHaltonJitterMatrix(
    frameIndex: number,
    phases: number,
    renderWidth: number,
    renderHeight: number
  ): Float32Array {
    const jitter = haltonJitter(frameIndex, phases, renderWidth, renderHeight);
    const matrix = new Float32Array(16);
    matrix[0] = 1; matrix[5] = 1; matrix[10] = 1; matrix[15] = 1;
    matrix[12] = jitter[0]; matrix[13] = jitter[1];
    return matrix;
  }

  function createTemporalVarianceGuidanceDescriptor(
    varianceView: any,
    reactiveView: any,
    width: number,
    height: number,
    renderScale: number,
    historyValid: boolean,
    frameIndex: number
  ): TemporalVarianceGuidanceDescriptor {
    return {
      varianceView,
      reactiveView,
      width: Math.max(1, width | 0),
      height: Math.max(1, height | 0),
      renderScale: Math.max(0.5, Math.min(1, Number.isFinite(renderScale) ? renderScale : 1)),
      historyValid,
      frameIndex: Math.max(0, frameIndex | 0),
    };
  }

  const DEFAULT_REACTIVE_WEIGHTS: TAAUBaseReactiveWeights = {
    transparent: 1.0,
    emissive: 0.75,
    foliage: 0.85,
    disocclusion: 1.0,
  };

  function clamp01(value: unknown, fallback = 0): number {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    return Math.max(0, Math.min(1, value));
  }

  function clampReactiveScale(value: unknown, fallback: number): number {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    return Math.max(0, Math.min(2, value));
  }

  function finitePositive(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
  }

  function resolveReactiveWeights(cfg?: TAAUConfig, override?: TAAUReactiveWeights): TAAUBaseReactiveWeights {
    return {
      transparent: clampReactiveScale(
        override?.transparent ?? cfg?.reactiveWeights?.transparent ?? cfg?.transparentReactiveWeight,
        DEFAULT_REACTIVE_WEIGHTS.transparent
      ),
      emissive: clampReactiveScale(
        override?.emissive ?? cfg?.reactiveWeights?.emissive ?? cfg?.emissiveReactiveWeight,
        DEFAULT_REACTIVE_WEIGHTS.emissive
      ),
      foliage: clampReactiveScale(
        override?.foliage ?? cfg?.reactiveWeights?.foliage ?? cfg?.foliageReactiveWeight,
        DEFAULT_REACTIVE_WEIGHTS.foliage
      ),
      disocclusion: clampReactiveScale(
        override?.disocclusion ?? cfg?.reactiveWeights?.disocclusion ?? cfg?.disocclusionReactiveWeight,
        DEFAULT_REACTIVE_WEIGHTS.disocclusion
      ),
    };
  }

  function computeReactiveMaskValue(
    sample: TAAUReactiveMaskSample,
    weights?: TAAUReactiveWeights,
    globalWeight = 1.0
    ): { reactive: number; authored: number; instability: number; channels: { water: number; particles: number; splats: number; foliage: number; disocclusion: number }; historyClamp: number } {
    const w = resolveReactiveWeights(undefined, weights);
    const transp = clamp01(sample.transparent) * w.transparent;
    const emis = clamp01(sample.emissive) * w.emissive;
    const fol = clamp01(sample.foliage) * w.foliage;
    const disocc = clamp01(sample.disocclusion) * w.disocclusion;
    const channels = {
      water: clamp01(sample.water) * clampReactiveScale(weights?.water, w.transparent),
      particles: clamp01(sample.particles) * clampReactiveScale(weights?.particles, w.emissive),
      splats: clamp01(sample.splats) * clampReactiveScale(weights?.splats, w.foliage),
      foliage: fol,
      disocclusion: disocc,
    };
    const authored = Math.max(0, Math.min(1, Math.max(transp, emis, fol, disocc,
      channels.water, channels.particles, channels.splats)));
    const instability = clamp01(sample.lumaInstability);
    const coverage = clamp01(sample.coverage);
    const g = clampReactiveScale(globalWeight, 1.0);
    const reactive = Math.max(0, Math.min(1, Math.max(authored, coverage, instability * 0.65) * g));
    const historyClamp = Math.max(channels.water, channels.particles, channels.splats, channels.foliage, channels.disocclusion);
    return { reactive, authored, instability, channels, historyClamp };
  }

  function computeScaleAwareDepthRejection(
    renderWidth: number,
    renderHeight: number,
    outputWidth: number,
    outputHeight: number,
    cfg?: TAAUConfig
  ): TAAUDepthRejectionParams {
    const rw = Math.max(1, renderWidth);
    const rh = Math.max(1, renderHeight);
    const ow = Math.max(rw, outputWidth);
    const oh = Math.max(rh, outputHeight);
    const renderScale = Math.max(0.5, Math.min(1.0, Math.sqrt((rw * rh) / (ow * oh))));
    const upscaleRatio = 1.0 / renderScale;
    const baseThreshold = finitePositive(cfg?.depthThreshold, 0.01);
    const minThreshold = finitePositive(cfg?.depthRejectMinThreshold, 0.0005);
    const maxThreshold = Math.max(minThreshold, finitePositive(cfg?.depthRejectMaxThreshold, 0.08));
    const scaleFactor = typeof cfg?.depthRejectScaleFactor === "number" && Number.isFinite(cfg.depthRejectScaleFactor)
      ? Math.max(0, Math.min(4, cfg.depthRejectScaleFactor))
      : 1.0;
    const scaleAtten = 1.0 / (1.0 + (upscaleRatio - 1.0) * 0.75 * scaleFactor);
    const effectiveThreshold = Math.max(minThreshold, Math.min(maxThreshold, baseThreshold * scaleAtten));
    const disocclusionBoost = clamp01(cfg?.depthRejectDisocclusionBoost, 0.5);
    const staticHistoryBoost = typeof cfg?.staticHistoryBoost === "number" && Number.isFinite(cfg.staticHistoryBoost)
      ? Math.max(0.5, Math.min(1.05, cfg.staticHistoryBoost))
      : 1.0;
    return {
      renderScale,
      upscaleRatio,
      baseThreshold,
      effectiveThreshold,
      scaleFactor,
      minThreshold,
      maxThreshold,
      disocclusionBoost,
      staticHistoryBoost,
    };
  }

  function evaluateDepthRejection(
    currentDepth: number,
    historyDepth: number,
    params: Pick<TAAUDepthRejectionParams, "effectiveThreshold" | "disocclusionBoost"> & { minThreshold?: number },
    disocclusion = 0
  ): { rejected: boolean; delta: number; threshold: number } {
    const floor = finitePositive(params.minThreshold, 0.0005);
    const base = Math.max(params.effectiveThreshold, floor);
    const dFactor = clamp01(disocclusion);
    const boost = clamp01(params.disocclusionBoost, 0.5);
    const threshold = Math.max(floor, base * (1.0 - boost * 0.75 * dFactor));
    const delta = Math.abs(historyDepth - currentDepth);
    return { rejected: delta > threshold, delta, threshold };
  }

  const WGSL_TAAU_PARAMS = "struct TAAUParams { invViewProj: mat4x4f, prevViewProj: mat4x4f, renderSize: vec4f, outputSize: vec4f, jitter: vec4f, settings: vec4f, flags: vec4u, rcasParams: vec4f, reactiveWeights: vec4f, depthRejectParams: vec4f, };";
  const WGSL_TAAU_REACTIVE_MASK_CS = `${WGSL_TAAU_PARAMS}
@group(0) @binding(0) var<uniform> params: TAAUParams; @group(0) @binding(1) var colorTex: texture_2d<f32>; @group(0) @binding(2) var velT: texture_2d<f32>; @group(0) @binding(3) var authTex: texture_2d<f32>; @group(0) @binding(4) var pLum: texture_2d<f32>; @group(0) @binding(5) var outR: texture_storage_2d<rgba8unorm, write>; @group(0) @binding(6) var smp: sampler;
@group(0) @binding(7) var transparentTex: texture_2d<f32>; @group(0) @binding(8) var emissiveTex: texture_2d<f32>; @group(0) @binding(9) var foliageTex: texture_2d<f32>; @group(0) @binding(10) var disocclusionTex: texture_2d<f32>; @group(0) @binding(11) var waterTex: texture_2d<f32>; @group(0) @binding(12) var particlesTex: texture_2d<f32>; @group(0) @binding(13) var splatsTex: texture_2d<f32>;
fn tLuma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }
@compute @workgroup_size(8, 8, 1) fn buildReactiveMask(@builtin(global_invocation_id) gid: vec3u) {
let dm = textureDimensions(colorTex); if (gid.x >= dm.x || gid.y >= dm.y) { return; } let px = vec2i(gid.xy);
let center = textureLoad(colorTex, px, 0); let col = center.rgb; let vd = vec2i(textureDimensions(velT)); let vel = textureLoad(velT, clamp(px, vec2i(0), vd - vec2i(1)), 0);
let lL = log2(max(tLuma(col), 1e-4)); let pUV = (vec2f(gid.xy) + vec2f(0.5)) * params.renderSize.zw - params.jitter.xy * vec2f(0.5, -0.5) + vel.xy;
var inst = 0.0; var confidence = 0.0;
if (params.flags.x != 0u && all(pUV >= vec2f(0.0)) && all(pUV <= vec2f(1.0))) {
  let prior = textureSampleLevel(pLum, smp, pUV, 0.0);
  inst = clamp(abs(lL - prior.r) * 0.5, 0.0, 1.0);
  confidence = prior.g;
}
var transp = select(0.0, clamp((vel.a - 1.5) * 2.0, 0.0, 1.0), vel.a > 1.5);
var emis = 0.0;
var fol = 0.0;
var disocc = 0.0;
var water = 0.0;
var particles = 0.0;
var splats = 0.0;
if ((params.flags.z & 1u) != 0u) {
  let rd = vec2i(textureDimensions(authTex));
  let packed = textureLoad(authTex, clamp(px, vec2i(0), rd - vec2i(1)), 0);
  transp = max(transp, packed.r);
  if ((params.flags.z & 2u) != 0u) {
    emis = max(emis, packed.g);
    fol = max(fol, packed.b);
    disocc = max(disocc, packed.a);
  }
}
if ((params.flags.z & 4u) != 0u) { let td = vec2i(textureDimensions(transparentTex)); transp = max(transp, textureLoad(transparentTex, clamp(px, vec2i(0), td - vec2i(1)), 0).r); }
if ((params.flags.z & 8u) != 0u) { let ed = vec2i(textureDimensions(emissiveTex)); emis = max(emis, textureLoad(emissiveTex, clamp(px, vec2i(0), ed - vec2i(1)), 0).r); }
if ((params.flags.z & 16u) != 0u) { let fd = vec2i(textureDimensions(foliageTex)); fol = max(fol, textureLoad(foliageTex, clamp(px, vec2i(0), fd - vec2i(1)), 0).r); }
if ((params.flags.z & 32u) != 0u) { let dd = vec2i(textureDimensions(disocclusionTex)); disocc = max(disocc, textureLoad(disocclusionTex, clamp(px, vec2i(0), dd - vec2i(1)), 0).r); }
if ((params.flags.z & 64u) != 0u) { let wd = vec2i(textureDimensions(waterTex)); water = max(water, textureLoad(waterTex, clamp(px, vec2i(0), wd - vec2i(1)), 0).r); }
if ((params.flags.z & 128u) != 0u) { let pd = vec2i(textureDimensions(particlesTex)); particles = max(particles, textureLoad(particlesTex, clamp(px, vec2i(0), pd - vec2i(1)), 0).r); }
if ((params.flags.z & 256u) != 0u) { let sd = vec2i(textureDimensions(splatsTex)); splats = max(splats, textureLoad(splatsTex, clamp(px, vec2i(0), sd - vec2i(1)), 0).r); }
let auth = clamp(max(max(max(transp * params.reactiveWeights.x, emis * params.reactiveWeights.y), max(fol * params.reactiveWeights.z, disocc * params.reactiveWeights.w)), max(max(water * params.reactiveWeights.x, particles * params.reactiveWeights.y), splats * params.reactiveWeights.z)), 0.0, 1.0);
// Partial coverage and rapidly changing luminance must favor the current surface.
let coverage = 1.0 - clamp(center.a, 0.0, 1.0);
let reactive = clamp(max(max(auth, coverage), inst * 0.65) * params.settings.z, 0.0, 1.0);
textureStore(outR, px, vec4f(reactive, auth, inst, confidence)); }`;
  const WGSL_TAAU_REACTIVE_MASK_BASE_CS = WGSL_TAAU_REACTIVE_MASK_CS
    .replace(/@group\(0\) ?@binding\(11\)[^\n]*/, "")
    .replace(/var water ?= ?0\.0;\nvar particles ?= ?0\.0;\nvar splats ?= ?0\.0;\n/, "")
    .replace(/if ?\(\(params\.flags\.z ?& ?64u\)[^\n]*\nif ?\(\(params\.flags\.z ?& ?128u\)[^\n]*\nif ?\(\(params\.flags\.z ?& ?256u\)[^\n]*\n/, "")
    .replace("let auth = clamp(max(max(max(transp * params.reactiveWeights.x, emis * params.reactiveWeights.y), max(fol * params.reactiveWeights.z, disocc * params.reactiveWeights.w)), max(max(water * params.reactiveWeights.x, particles * params.reactiveWeights.y), splats * params.reactiveWeights.z)), 0.0, 1.0);", "let auth = clamp(max(max(transp * params.reactiveWeights.x, emis * params.reactiveWeights.y), max(fol * params.reactiveWeights.z, disocc * params.reactiveWeights.w)), 0.0, 1.0);");
  const WGSL_TAAU_DILATE_VELOCITY_CS = `${WGSL_TAAU_PARAMS}\n@group(0) @binding(0) var<uniform> params: TAAUParams; @group(0) @binding(1) var depthTex: texture_depth_2d; @group(0) @binding(2) var velT: texture_2d<f32>; @group(0) @binding(3) var validityTex: texture_2d<f32>; @group(0) @binding(4) var outV: texture_storage_2d<rgba16float, write>;\n
@compute @workgroup_size(8, 8, 1) fn dilateVelocity(@builtin(global_invocation_id) gid: vec3u) {
let dm = textureDimensions(depthTex); if (gid.x >= dm.x || gid.y >= dm.y) { return; } let px = vec2i(gid.xy); var bd = 1.0; var bo = vec2i(0);
for (var dy = -1; dy <= 1; dy++) { for (var dx = -1; dx <= 1; dx++) { let d = textureLoad(depthTex, clamp(px + vec2i(dx, dy), vec2i(0), vec2i(dm) - vec2i(1)), 0); if (d < bd) { bd = d; bo = vec2i(dx, dy); } } }
let np = clamp(px + bo, vec2i(0), vec2i(dm) - vec2i(1)); let vd = vec2i(textureDimensions(velT)); let mv0 = textureLoad(velT, clamp(np, vec2i(0), vd - vec2i(1)), 0); var mv = mv0.xy;
let sceneDepth = textureLoad(depthTex, px, 0);
let moverVisible = bd <= sceneDepth + 0.001;
if (!moverVisible) { mv = vec2f(0.0); }
let validDims = vec2i(textureDimensions(validityTex)); let explicitMotionValid = (params.flags.w & 2147483648u) == 0u || textureLoad(validityTex, clamp(np, vec2i(0), validDims - vec2i(1)), 0).r > 0.5;
if (!moverVisible || abs(mv0.z) <= 1e-5 || !explicitMotionValid) {
  let d = min(bd, 0.999999);
  let uv = (vec2f(np) + vec2f(0.5)) * params.renderSize.zw;
  let ndc = vec2f(uv.x, 1.0 - uv.y) * 2.0 - 1.0 - params.jitter.xy;
  let wp = params.invViewProj * vec4f(ndc, d, 1.0);
  let pc = params.prevViewProj * wp;
  if (pc.w > 1e-5) { mv = (pc.xy / pc.w - ndc) * vec2f(0.5, -0.5); }
}
textureStore(outV, px, vec4f(mv, bd, mv0.a)); }`;
  const WGSL_TAAU_ACCUMULATE_CS = `${WGSL_TAAU_PARAMS}
@group(0) @binding(0) var<uniform> params: TAAUParams; @group(0) @binding(1) var colorTex: texture_2d<f32>; @group(0) @binding(2) var hTex: texture_2d<f32>; @group(0) @binding(3) var dVelTex: texture_2d<f32>; @group(0) @binding(4) var rTex: texture_2d<f32>; @group(0) @binding(5) var smp: sampler; @group(0) @binding(6) var outH: texture_storage_2d<rgba16float, write>; @group(0) @binding(7) var outL: texture_storage_2d<rgba16float, write>; @group(0) @binding(8) var prevDepthTex: texture_2d<f32>; @group(0) @binding(9) var outDepth: texture_storage_2d<rgba16float, write>;
var<workgroup> tileYCoCg: array<vec4f, 100>;
fn toYCoCg(c: vec3f) -> vec3f { return vec3f(dot(c, vec3f(0.25, 0.5, 0.25)), c.r * 0.5 - c.b * 0.5, -c.r * 0.25 + c.g * 0.5 - c.b * 0.25); }
fn fromYCoCg(c: vec3f) -> vec3f { return vec3f(c.x + c.y - c.z, c.x + c.z, c.x - c.y - c.z); }
fn sHistCR(uv: vec2f, sz: vec2f) -> vec4f { let px = uv * sz - 0.5; let bs = floor(px); let f = px - bs; let f2 = f * f; let w0 = 0.5 * f * (-1.0 + f * (2.0 - f)); let w1 = 1.0 + f2 * (-2.5 + 1.5 * f); let w2 = f * (0.5 + f * (2.0 - 1.5 * f)); let w3 = 0.5 * f2 * (f - 1.0); let md = w1 + w2; let lo = (bs - 0.5) / sz; let hi = (bs + 2.5) / sz; let ct = (bs + 0.5 + w2 / max(md, vec2f(1e-5))) / sz; let cw = md.x * md.y; let sd = vec4f(w0.x * md.y, w3.x * md.y, md.x * w0.y, md.x * w3.y); let sm = textureSampleLevel(hTex, smp, ct, 0.0) * cw + textureSampleLevel(hTex, smp, vec2f(lo.x, ct.y), 0.0) * sd.x + textureSampleLevel(hTex, smp, vec2f(hi.x, ct.y), 0.0) * sd.y + textureSampleLevel(hTex, smp, vec2f(ct.x, lo.y), 0.0) * sd.z + textureSampleLevel(hTex, smp, vec2f(ct.x, hi.y), 0.0) * sd.w; return sm / max(cw + dot(sd, vec4f(1.0)), 1e-5); }
fn lanczosWeight(x: f32) -> f32 { let ax = abs(x); if (ax < 1e-4) { return 1.0; } if (ax >= 2.0) { return 0.0; } let px = 3.14159265 * x; return (sin(px) / px) * (sin(px * 0.5) / (px * 0.5)); }
fn sHistLanczos2(uv: vec2f, sz: vec2f) -> vec4f { let px = uv * sz - 0.5; let base = vec2i(floor(px)); let dims = vec2i(sz) - vec2i(1); var sum = vec4f(0.0); var total = 0.0; for (var dy = -1; dy <= 2; dy++) { for (var dx = -1; dx <= 2; dx++) { let d = vec2f(f32(dx), f32(dy)) - (px - vec2f(base)); let weight = lanczosWeight(d.x) * lanczosWeight(d.y); sum += textureLoad(hTex, clamp(base + vec2i(dx, dy), vec2i(0), dims), 0) * weight; total += weight; } } return sum / max(total, 1e-5); }
fn clipAABB(mn: vec3f, mx: vec3f, pr: vec3f) -> vec3f { let ct = 0.5 * (mx + mn); let vc = pr - ct; let au = abs(vc / (0.5 * (mx - mn) + vec3f(1e-5))); let ma = max(au.x, max(au.y, au.z)); if (ma > 1.0) { return ct + vc / ma; } return pr; }
@compute @workgroup_size(8, 8, 1) fn accumulateTAAU(@builtin(global_invocation_id) gid: vec3u, @builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) lidx: u32, @builtin(workgroup_id) wgid: vec3u) {
let rD = vec2i(textureDimensions(colorTex)); let oD = vec2i(i32(params.outputSize.x), i32(params.outputSize.y)); let wgO = vec2i((vec2f(vec2i(wgid.xy) * 8) * params.outputSize.zw) * params.renderSize.xy) - vec2i(1);
for (var k = lidx; k < 100u; k = k + 64u) { let rp = clamp(wgO + vec2i(i32(k % 10u), i32(k / 10u)), vec2i(0), rD - vec2i(1)); tileYCoCg[k] = vec4f(toYCoCg(max(textureLoad(colorTex, rp, 0).rgb, vec3f(0.0))), 1.0); }
workgroupBarrier(); if (i32(gid.x) >= oD.x || i32(gid.y) >= oD.y) { return; }
let oPx = vec2i(gid.xy); let uv = (vec2f(oPx) + vec2f(0.5)) * params.outputSize.zw; let rUV = clamp(uv + params.jitter.xy * vec2f(0.5, -0.5), vec2f(0.0), vec2f(1.0));
let cSample = textureSampleLevel(colorTex, smp, rUV, 0.0); let cS = max(cSample.rgb, vec3f(0.0)); let cY = toYCoCg(cS);
let rC = clamp(vec2i(rUV * params.renderSize.xy), vec2i(0), rD - vec2i(1)); let lC = clamp(rC - wgO, vec2i(0), vec2i(9)); var m1 = vec3f(0.0); var m2 = vec3f(0.0);
for (var dy = -1; dy <= 1; dy++) { for (var dx = -1; dx <= 1; dx++) { let ti = clamp(lC + vec2i(dx, dy), vec2i(0), vec2i(9)); let s = tileYCoCg[u32(ti.y * 10 + ti.x)].rgb; m1 = m1 + s; m2 = m2 + s * s; } }
let mu = m1 / 9.0; let sg = sqrt(max(m2 / 9.0 - mu * mu, vec3f(0.0))); let gm = params.settings.y; let mn = min(cY, mu - gm * sg); let mx = max(cY, mu + gm * sg);
let dl = textureLoad(dVelTex, rC, 0); let rD2 = textureLoad(rTex, rC, 0); let pUV = uv + dl.xy;
var res = cS; var resA = cSample.a; var cf = 0.0; let historyDepth = dl.z;
var depthMatched = false; var historyPixel = vec2i(0);
if ((params.flags.x != 0u) && all(pUV >= vec2f(0.0)) && all(pUV <= vec2f(1.0))) {
  let historyDims = vec2i(textureDimensions(prevDepthTex));
  let candidate = clamp(vec2i(pUV * vec2f(historyDims)), vec2i(0), historyDims - vec2i(1));
  let threshold = max(max(params.depthRejectParams.x, 0.0005) * (1.0 - clamp(params.depthRejectParams.z, 0.0, 1.0) * 0.75 * rD2.g), 0.0005);
  let candidateDepth = textureLoad(prevDepthTex, candidate, 0).r;
  if (abs(candidateDepth - historyDepth) <= threshold) { depthMatched = true; historyPixel = candidate; }
  else {
    var closestDelta = threshold;
    for (var oy = -1; oy <= 1; oy++) { for (var ox = -1; ox <= 1; ox++) {
      let neighbor = clamp(candidate + vec2i(ox, oy), vec2i(0), historyDims - vec2i(1));
      let neighborDepth = textureLoad(prevDepthTex, neighbor, 0).r;
      let delta = abs(neighborDepth - historyDepth);
      if (delta < closestDelta) { closestDelta = delta; historyPixel = neighbor; depthMatched = true; }
    } }
  }
  if (depthMatched) {
    var hSample: vec4f;
    if (any(historyPixel != candidate)) { hSample = textureLoad(hTex, historyPixel, 0); }
    else if (params.rcasParams.w > 0.5) { hSample = sHistLanczos2(pUV, params.outputSize.xy); }
    else { hSample = sHistCR(pUV, params.outputSize.xy); }
    let hc = clamp(fromYCoCg(clipAABB(mn, mx, toYCoCg(max(hSample.rgb, vec3f(0.0))))), vec3f(0.0), vec3f(65000.0));
    let alphaDelta = clamp(abs(hSample.a - cSample.a) * 4.0, 0.0, 1.0);
    let rct = max(rD2.r, alphaDelta);
    let staticBoost = select(1.0, clamp(params.depthRejectParams.w, 0.5, 1.05), all(historyPixel == candidate) && rct <= 0.05);
    let trust = mix(0.55, 1.0, rD2.a) * select(0.5, 1.0, all(historyPixel == candidate));
    let bw = clamp(params.settings.x * trust * staticBoost * (1.0 - rct) * (1.0 - rD2.b * 0.45), 0.0, 0.96);
    let kC = (1.0 - bw) / (1.0 + max(cS.r, max(cS.g, cS.b))); let kH = bw / (1.0 + max(hc.r, max(hc.g, hc.b)));
    res = (cS * kC + hc * kH) / max(kC + kH, 1e-4); resA = mix(cSample.a, hSample.a, bw); cf = min(1.0 - rct, rD2.a + 0.2);
  }
}
textureStore(outH, oPx, vec4f(res, resA)); textureStore(outL, oPx, vec4f(log2(max(dot(res, vec3f(0.2126, 0.7152, 0.0722)), 1e-4)), cf, rD2.b, 1.0)); textureStore(outDepth, oPx, vec4f(historyDepth, 0.0, 0.0, 1.0)); }`;
  const WGSL_TAAU_RCAS_CS = `${WGSL_TAAU_PARAMS}
@group(0) @binding(0) var<uniform> params: TAAUParams; @group(0) @binding(1) var inTex: texture_2d<f32>; @group(0) @binding(2) var outTex: texture_storage_2d<rgba16float, write>;
fn rLuma(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }
fn rCompress(c: vec3f) -> vec3f { let p = max(c, vec3f(0.0)); return p / (1.0 + rLuma(p)); }
fn rExpand(c: vec3f) -> vec3f { let l = min(rLuma(c), 0.9999); return c / max(1.0 - l, 1e-4); }
fn rTap(p: vec2i, mx: vec2i) -> vec3f { return rCompress(textureLoad(inTex, clamp(p, vec2i(0), mx), 0).rgb); }
@compute @workgroup_size(8, 8, 1) fn sharpenRCAS(@builtin(global_invocation_id) gid: vec3u) {
let dm = vec2i(textureDimensions(inTex)); if (i32(gid.x) >= dm.x || i32(gid.y) >= dm.y) { return; } let px = vec2i(gid.xy); let mx = dm - vec2i(1);
let cSample = textureLoad(inTex, px, 0); let c = rCompress(cSample.rgb); let n = rTap(px + vec2i(0, -1), mx); let s = rTap(px + vec2i(0, 1), mx); let w = rTap(px + vec2i(-1, 0), mx); let e = rTap(px + vec2i(1, 0), mx);
let lC = rLuma(c); let lMin = min(lC, min(min(rLuma(n), rLuma(s)), min(rLuma(w), rLuma(e)))); let lMax = max(lC, max(max(rLuma(n), rLuma(s)), max(rLuma(w), rLuma(e))));
let contrast = max(lMax - lMin, 0.0);
let gain = clamp(params.rcasParams.x, 0.0, 1.0) * smoothstep(0.0, 0.04, contrast) * clamp(cSample.a, 0.0, 1.0);
let wt = -sqrt(clamp(lMin / max(lMax, 1e-4), 0.0, 1.0)) * gain * 0.22;
let sh = (c + (n + s + w + e) * wt) / max(1.0 + 4.0 * wt, 1e-4); let lm = clamp(params.rcasParams.y, 0.01, 1.0);
textureStore(outTex, px, vec4f(rExpand(max(c + clamp(sh - c, vec3f(-lm), vec3f(lm)), vec3f(0.0))), cSample.a)); }`;

  const invScratchA = new Float32Array(16), invScratchOut = new Float32Array(16);
  function invertMat4(m: ArrayLike<number>): Float32Array {
    const a = invScratchA, out = invScratchOut;
    for (let i = 0; i < 16; i++) { a[i] = m[i] || 0; out[i] = i % 5 === 0 ? 1 : 0; }
    for (let i = 0; i < 4; i++) {
      let p = i; for (let r = i + 1; r < 4; r++) if (Math.abs(a[r * 4 + i]!) > Math.abs(a[p * 4 + i]!)) p = r;
      const d = a[p * 4 + i]!; if (!d || !isFinite(d)) { out.fill(0); for (let k = 0; k < 4; k++) out[k * 5] = 1; return out; }
      for (let c = 0; c < 4; c++) { let t = a[i * 4 + c]!; a[i * 4 + c] = a[p * 4 + c]! / d; if (p !== i) a[p * 4 + c] = t; t = out[i * 4 + c]!; out[i * 4 + c] = out[p * 4 + c]! / d; if (p !== i) out[p * 4 + c] = t; }
      for (let r = 0; r < 4; r++) if (r !== i) { const f = a[r * 4 + i]!; for (let c = 0; c < 4; c++) { a[r * 4 + c]! -= f * a[i * 4 + c]!; out[r * 4 + c]! -= f * out[i * 4 + c]!; } }
    }
    return out;
  }

  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

  // The standalone lazy chunk can run without the renderer's math helpers.
  function projectView(out: Float32Array, p: Float32Array, v: Float32Array) {
    for (let i = 0; i < 16; i++) {
      let value = 0;
      for (let j = 0; j < 4; j++) value += p[(i % 4) + 4 * j]! * v[(i & ~3) + j]!;
      out[i] = value;
    }
  }

  function createTAAUController(resources: any, opts?: { labelPrefix?: string }): TAAUController {
    const resolveDevice = (): any =>
      typeof resources === "function" ? resources().device : (resources && resources.device) || resources;
    const labelPrefix = (opts && opts.labelPrefix) || "gosx-taau-";

    let disposed = false, deviceOwner: any = null;
    let renderW = 0;
    let renderH = 0;
    let outputW = 0;
    let outputH = 0;
    let historyValid = false;
    let historyIdx = 0;
    let frameIndex = 0;
    let active = false, phases = 8;
    let pendingConfig: TAAUConfig | undefined;
    let lastReactiveWeights = resolveReactiveWeights();
    let lastDepthRejection = computeScaleAwareDepthRejection(1, 1, 1, 1);
    let lastReactiveMaskFlags = 0;
    let resets = 0;
    let topologyGeneration: any;
    let topologyGenerationSeen = false;
    let cameraState = sceneTemporalCameraState(), pending = sceneTemporalCameraState();
    const pendingVP = new Float32Array(16);
    let lastResetReason = "";
    const prevVP = new Float32Array(16);
    let currJitter: [number, number] = [0, 0];
    let prevJitter: [number, number] = [0, 0];

    function resetHistory(reason = "explicit"): void {
      if (disposed) return;
      if (historyValid) resets++;
      historyValid = false;
      historyIdx = 0;
      lastResetReason = reason;
    }

    let linearSampler: any = null;
    let paramBuf: any = null;
    let reactiveTex: any = null;
    let reactiveViewObj: any = null;
    let fallbackReactiveTex: any = null;
    let fallbackReactiveViewObj: any = null;
    let fallbackVelTex: any = null;
    let fallbackVelViewObj: any = null;
    let dilatedVelTex: any = null;
    let dilatedVelViewObj: any = null;
    let historyTexs: any[] = [];
    let historyViews: any[] = [];
    let lumaTexs: any[] = [];
    let lumaViews: any[] = [];
    let depthHistoryTexs: any[] = [];
    let depthHistoryViews: any[] = [];
    let rcasTex: any = null;
    let rcasViewObj: any = null;
    let finalOutputView: any = null, finalOutputTexture: any = null;

    let reactiveLayout: any = null;
    let reactivePipeline: any = null;
    let reactiveAdvancedLayout: any = null;
    let reactiveAdvancedPipeline: any = null;
    let dilateLayout: any = null;
    let dilatePipeline: any = null;
    let accumLayout: any = null;
    let accumPipeline: any = null;
    let rcasLayout: any = null;
    let rcasPipeline: any = null;
    let msaaDepthResolveLayout: any = null;
    let msaaDepthResolvePipeline: any = null;
    let msaaDepthTex: any = null;
    let msaaDepthViewObj: any = null;
    let msaaDepthW = 0;
    let msaaDepthH = 0;

    function resolveDepthIfMSAA(device: any, encoder: any, rw: number, rh: number, frame: TAAUFrameInput): any {
      if (!frame.samples || frame.samples <= 1 || frame.depthResolved || typeof device.createRenderPipeline !== "function") return frame.depthView;
      if (!msaaDepthResolveLayout) {
        const F = (typeof GPUShaderStage !== "undefined" ? GPUShaderStage : { FRAGMENT: 2 }).FRAGMENT;
        msaaDepthResolveLayout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: F, texture: { sampleType: "depth", multisampled: true } }] });
        const mod = device.createShaderModule({ code: "@vertex fn vs(@builtin(vertex_index) i:u32)->@builtin(position) vec4f{let p=array<vec2f,3>(vec2f(-1,-1),vec2f(3,-1),vec2f(-1,3));return vec4f(p[i],0,1);}@group(0) @binding(0) var d:texture_depth_multisampled_2d;@fragment fn fs(@builtin(position) p:vec4f)->@builtin(frag_depth) f32{return textureLoad(d,min(vec2i(p.xy),vec2i(textureDimensions(d))-1),0);}" });
        msaaDepthResolvePipeline = device.createRenderPipeline({
          layout: device.createPipelineLayout({ bindGroupLayouts: [msaaDepthResolveLayout] }),
          vertex: { module: mod, entryPoint: "vs" }, fragment: { module: mod, entryPoint: "fs", targets: [] },
          primitive: { topology: "triangle-list" }, depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "always" },
        });
      }
      if (!msaaDepthTex || msaaDepthW !== rw || msaaDepthH !== rh) {
        msaaDepthTex?.destroy?.();
        const tu = typeof GPUTextureUsage !== "undefined" ? GPUTextureUsage : { RENDER_ATTACHMENT: 16, TEXTURE_BINDING: 4 };
        msaaDepthTex = device.createTexture({ size: [rw, rh, 1], format: "depth32float", usage: tu.RENDER_ATTACHMENT | tu.TEXTURE_BINDING });
        msaaDepthViewObj = msaaDepthTex.createView(); msaaDepthW = rw; msaaDepthH = rh;
      }
      const pass = encoder.beginRenderPass({ label: labelPrefix + "msaa-depth-resolve", colorAttachments: [], depthStencilAttachment: { view: msaaDepthViewObj, depthLoadOp: "clear", depthClearValue: 1, depthStoreOp: "store" } });
      pass.setPipeline(msaaDepthResolvePipeline);
      pass.setBindGroup(0, getCachedBG("msaaDepth", msaaDepthResolveLayout, [frame.depthView]));
      pass.draw(3); pass.end();
      return msaaDepthViewObj;
    }

    let bgCache: Record<string, { layout: any; res: any[]; bg: any }> = {};
    function getCachedBG(slot: string, layout: any, res: any[]): any {
      const c = bgCache[slot];
      if (c && c.layout === layout && c.res.length === res.length) {
        let ok = true;
        for (let i = 0; i < res.length; i++) { if (c.res[i] !== res[i]) { ok = false; break; } }
        if (ok) return c.bg;
      }
      const bg = resolveDevice().createBindGroup({ layout, entries: res.map((resource, binding) => ({ binding, resource })) });
      bgCache[slot] = { layout, res: res.slice(), bg };
      return bg;
    }
    function ensureAdvancedReactivePipeline(device: any): void {
      if (reactiveAdvancedLayout) return;
      const uniform = { buffer: { type: "uniform" } }, sampled = { texture: { sampleType: "float" } };
      const entries = [uniform, sampled, sampled, sampled, sampled,
        { storageTexture: { access: "write-only", format: "rgba8unorm" } }, { sampler: {} },
        sampled, sampled, sampled, sampled, sampled, sampled, sampled];
      reactiveAdvancedLayout = device.createBindGroupLayout({
        label: labelPrefix + "reactive-advanced-bgl",
        entries: entries.map((entry, binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, ...entry })),
      });
      const module = device.createShaderModule({ label: labelPrefix + "reactive-advanced-wgsl", code: WGSL_TAAU_REACTIVE_MASK_CS });
      reactiveAdvancedPipeline = device.createComputePipeline({
        label: labelPrefix + "reactive-advanced-pipe",
        layout: device.createPipelineLayout({ bindGroupLayouts: [reactiveAdvancedLayout] }),
        compute: { module, entryPoint: "buildReactiveMask" },
      });
    }

    const paramBufData = new ArrayBuffer(256), paramBufF32 = new Float32Array(paramBufData), paramBufU32 = new Uint32Array(paramBufData);
    let paramBufRes: any = null;

    function destroyTargets(keepHistory = false): void {
      bgCache = {};
      const kill = (t: any): void => {
        if (t && typeof t.destroy === "function") {
          try {
            t.destroy();
          } catch (_e) {}
        }
      };
      kill(reactiveTex);
      kill(dilatedVelTex);
      kill(msaaDepthTex);
      reactiveTex = reactiveViewObj = dilatedVelTex = dilatedVelViewObj = null;
      msaaDepthTex = msaaDepthViewObj = null;
      msaaDepthW = msaaDepthH = 0;
      if (keepHistory) return;
      kill(fallbackReactiveTex);
      kill(fallbackVelTex);
      kill(rcasTex);
      for (const t of historyTexs) kill(t);
      for (const t of lumaTexs) kill(t);
      for (const t of depthHistoryTexs) kill(t);
      fallbackReactiveTex = fallbackReactiveViewObj = fallbackVelTex = fallbackVelViewObj = null;
      rcasTex = rcasViewObj = finalOutputView = finalOutputTexture = null;
      historyTexs = [];
      historyViews = [];
      lumaTexs = [];
      lumaViews = [];
      depthHistoryTexs = [];
      depthHistoryViews = [];
      renderW = renderH = outputW = outputH = 0;
    }

    function prepare(rw: number, rh: number, ow: number, oh: number): boolean {
      if (disposed) return false;
      const device = resolveDevice();
      if (!device || typeof device.createComputePipeline !== "function") {
        active = false;
        pending.at = NaN;
        return false;
      }

      if (deviceOwner !== device) {
        if (deviceOwner) {
          destroyTargets();
          paramBuf?.destroy?.();
          paramBuf = paramBufRes = linearSampler = null;
          reactiveLayout = reactivePipeline = reactiveAdvancedLayout = reactiveAdvancedPipeline = null;
          accumLayout = accumPipeline = rcasLayout = rcasPipeline = null;
          msaaDepthResolveLayout = msaaDepthResolvePipeline = null;
        }
        deviceOwner = device;
      }
      const nrw = Math.max(1, rw | 0);
      const nrh = Math.max(1, rh | 0);
      const now = Math.max(nrw, ow | 0);
      const noh = Math.max(nrh, oh | 0);

      if (!linearSampler) {
        linearSampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
      }
      if (!paramBuf) {
        paramBuf = device.createBuffer({
          label: labelPrefix + "params",
          size: 256,
          usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
        });
      }

      const mkComp = (tag: string, entries: any[], code: string, entryPoint: string) => {
        const layout = device.createBindGroupLayout({ label: labelPrefix + tag + "-bgl", entries: entries.map((e, binding) => ({ binding, visibility: GPUShaderStage.COMPUTE, ...e })) });
        const pipe = device.createComputePipeline({ label: labelPrefix + tag + "-pipe", layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), compute: { module: device.createShaderModule({ label: labelPrefix + tag + "-wgsl", code }), entryPoint } });
        return [layout, pipe];
      };
      const uniform = { buffer: { type: "uniform" } }, sampled = { texture: { sampleType: "float" } };
      const storage = { storageTexture: { access: "write-only", format: "rgba16float" } };
      if (!reactiveLayout) [reactiveLayout, reactivePipeline] = mkComp("reactive", [uniform, sampled, sampled, sampled, sampled, { storageTexture: { access: "write-only", format: "rgba8unorm" } }, { sampler: {} }, sampled, sampled, sampled, sampled], WGSL_TAAU_REACTIVE_MASK_BASE_CS, "buildReactiveMask");
      if (!dilateLayout) [dilateLayout, dilatePipeline] = mkComp("dilate", [uniform, { texture: { sampleType: "depth" } }, sampled, sampled, storage], WGSL_TAAU_DILATE_VELOCITY_CS, "dilateVelocity");
      if (!accumLayout) [accumLayout, accumPipeline] = mkComp("accum", [uniform, sampled, sampled, sampled, sampled, { sampler: {} }, storage, storage, sampled, storage], WGSL_TAAU_ACCUMULATE_CS, "accumulateTAAU");
      if (!rcasLayout) [rcasLayout, rcasPipeline] = mkComp("rcas", [uniform, sampled, storage], WGSL_TAAU_RCAS_CS, "sharpenRCAS");

      if (renderW !== nrw || renderH !== nrh || outputW !== now || outputH !== noh) {
        // History, luma, depth and RCAS all live at presentation resolution.
        // A dynamic scale step replaces only the input masks and velocities.
        // Allow one input pixel of rounding per axis for odd viewport sizes.
        const keep = outputW === now && outputH === noh &&
          Math.abs(nrw * renderH - nrh * renderW) <= Math.max(renderW + renderH, nrw + nrh);
        if (!keep) {
          if (historyValid) resets++;
          historyValid = false;
          historyIdx = 0;
          lastResetReason = "resize";
        }
        pending.at = NaN;
        destroyTargets(keep);
        renderW = nrw; renderH = nrh; outputW = now; outputH = noh;
        const U = GPUTextureUsage, rwUsage = U.STORAGE_BINDING | U.TEXTURE_BINDING;
        const mkTex = (tag: string, w: number, h: number, format: string, usage = rwUsage) => {
          const t = device.createTexture({ label: labelPrefix + tag, size: { width: w, height: h, depthOrArrayLayers: 1 }, format, usage });
          return [t, t.createView()];
        };
        [reactiveTex, reactiveViewObj] = mkTex("reactive", nrw, nrh, "rgba8unorm");
        [dilatedVelTex, dilatedVelViewObj] = mkTex("dilated-vel", nrw, nrh, "rgba16float");
        if (keep) return true;
        [fallbackReactiveTex, fallbackReactiveViewObj] = mkTex("reactive-empty", 1, 1, "rgba8unorm", U.TEXTURE_BINDING);
        [fallbackVelTex, fallbackVelViewObj] = mkTex("vel-empty", 1, 1, "rgba16float", U.TEXTURE_BINDING);
        for (let i = 0; i < 2; i++) {
          const [ht, hv] = mkTex("history-" + i, now, noh, "rgba16float"); historyTexs.push(ht); historyViews.push(hv);
          const [lt, lv] = mkTex("luma-" + i, now, noh, "rgba16float"); lumaTexs.push(lt); lumaViews.push(lv);
          const [dt, dv] = mkTex("depth-prev-" + i, now, noh, "rgba16float"); depthHistoryTexs.push(dt); depthHistoryViews.push(dv);
        }
        [rcasTex, rcasViewObj] = mkTex("rcas-out", now, noh, "rgba16float");
      }
      return true;
    }

    function beginFrame(frame: TAAUFrameInput) {
      active = false;
      pending.at = NaN;
      const dims = computeTemporalUpscaleSettings(frame.outputWidth || frame.width || frame.renderWidth || 1,
        frame.outputHeight || frame.height || frame.renderHeight || 1,
        frame.renderScale ?? frame.config?.renderScale ?? frame.bundle?.environment?.taau?.renderScale,
        frame.config?.historyFilter);
      // A reduced viewport already includes the pixel cap and render scale.
      const width = frame.renderWidth || Math.min(frame.width || dims.outputWidth, dims.outputWidth);
      const height = frame.renderHeight || Math.min(frame.height || dims.outputHeight, dims.outputHeight);
      const fullSize = width === dims.outputWidth && height === dims.outputHeight;
      if (!prepare(fullSize ? dims.renderWidth : width, fullSize ? dims.renderHeight : height,
        dims.outputWidth, dims.outputHeight)) return null;
      const rw = renderW, rh = renderH, ow = outputW, oh = outputH;
      pendingConfig = frame.config;
      active = true;

      if (frame.resetHistory) resetHistory("explicit");
      if (frame.cameraCut) resetHistory("camera-cut");
      const generation = frame.topologyGeneration ?? frame.bundle?.topologyGeneration;
      if (generation !== undefined) {
        if (topologyGenerationSeen && !Object.is(topologyGeneration, generation)) resetHistory("topology-generation");
        topologyGeneration = generation;
        topologyGenerationSeen = true;
      }

      const cam = frame.bundle?.camera;
      const view = frame.view && frame.view.length >= 16 ? frame.view : cam?.view?.length >= 16 ? cam.view : identity;
      const start = frame.projectionOffset ?? 0;
      const source = frame.projection ?? cam?.projection;
      const segment = Number.isInteger(start) && start >= 0 && source?.length >= start + 16;
      const offset = segment ? start : 0;
      // A retained camera can share the packed buffer. Copy it without
      // changing the segment that the renderer and camera comparison use.
      const matrix = segment ? source : cam?.projection?.length >= 16 ? cam.projection : identity;
      const retained = cam?.projection;
      const shared = matrix === retained || (ArrayBuffer.isView(matrix) && ArrayBuffer.isView(retained) &&
        matrix.buffer === retained.buffer && matrix.byteOffset < retained.byteOffset + retained.byteLength &&
        retained.byteOffset < matrix.byteOffset + matrix.byteLength);
      const projection = shared || matrix === identity ? new Float32Array(matrix) : matrix;
      sceneTemporalCameraSnapshot(pending, view, projection, offset, frame.nowMs ?? globalThis.performance?.now() ?? Date.now());
      const reason = sceneTemporalCameraResetReason(cameraState, pending);
      if (reason) resetHistory(reason);
      // The renderer reuses its VP scratch for the jittered draw. Snapshot
      // the unjittered value before that write, not at resolve time.
      const vp = frame.viewProjection || (!offset && matrix === cam?.projection && !frame.view && cam?.viewProjection);
      if (vp?.length === 16) pendingVP.set(vp);
      else projectView(pendingVP, pending.projection, pending.view);
      phases = computeJitterPhases(rw, rh, ow, oh);
      currJitter = frame.applyJitter ?? !!frame.bundle
        ? applyProjectionJitter(projection as Float32Array, offset, frameIndex, phases, rw, rh).jitter : [0, 0];
      return {
        ...dims, renderWidth: rw, renderHeight: rh, outputWidth: ow, outputHeight: oh, jitter: currJitter, projection,
        mipBias: computeMipBias(rw, ow),
        jitterPhases: phases,
        historyValid,
        resetReason: lastResetReason,
        upscaled: ow > rw || oh > rh,
      };
    }

    function beginCompute(encoder: any, name: string, frame: TAAUFrameInput): any {
      const desc: Record<string, unknown> = { label: labelPrefix + name };
      const tsWrites = frame.timestampWrites && frame.timestampWrites[name];
      if (tsWrites && !frame.inlineTiming) desc.timestampWrites = tsWrites;
      return encoder.beginComputePass(desc);
    }

    function resolve(encoder: any, frame: TAAUFrameInput): boolean {
      if (disposed || !encoder || !frame?.colorView || !frame.depthView || isNaN(pending.at)) {
        active = false;
        pending.at = NaN;
        return false;
      }
      const rw = renderW, rh = renderH, ow = outputW, oh = outputH;

      const device = resolveDevice();
      const cfg = frame.config || pendingConfig || {};
      const rWeights = resolveReactiveWeights(cfg, frame.reactiveWeights);
      const depthReject = computeScaleAwareDepthRejection(rw, rh, ow, oh, cfg);
      const maskFlags =
        (frame.reactiveView ? 1 : 0) |
        (frame.reactiveView && frame.packedReactiveMask ? 2 : 0) |
        (frame.transparentMaskView ? 4 : 0) |
        (frame.emissiveMaskView ? 8 : 0) |
        (frame.foliageMaskView ? 16 : 0) |
        (frame.disocclusionMaskView ? 32 : 0) |
        (frame.waterMaskView ? 64 : 0) |
        (frame.particlesMaskView ? 128 : 0) |
        (frame.splatsMaskView ? 256 : 0);
      lastReactiveWeights = rWeights;
      lastDepthRejection = depthReject;
      lastReactiveMaskFlags = maskFlags;
      const f32 = paramBufF32;
      const u32 = paramBufU32;
      f32.set(invertMat4(pendingVP), 0);
      f32.set(prevVP, 16);
      f32[32] = rw; f32[33] = rh; f32[34] = 1 / rw; f32[35] = 1 / rh;
      f32[36] = ow; f32[37] = oh; f32[38] = 1 / ow; f32[39] = 1 / oh;
      f32[40] = currJitter[0]; f32[41] = currJitter[1]; f32[42] = prevJitter[0]; f32[43] = prevJitter[1];
      f32[44] = cfg.historyWeight ?? 0.92; f32[45] = cfg.clampGamma ?? 1; f32[46] = cfg.reactiveWeight ?? 1; f32[47] = cfg.depthThreshold ?? 0.01;
      u32[48] = historyValid ? 1 : 0; u32[49] = ow > rw || oh > rh ? 1 : 0; u32[50] = maskFlags >>> 0;
      u32[51] = ((frameIndex & 0x7fffffff) | (frame.motionValidityView ? 0x80000000 : 0)) >>> 0;
      f32[52] = cfg.sharpness ?? 0.6; f32[53] = cfg.rcasClampLimit ?? 0.25; f32[54] = computeMipBias(rw, ow); f32[55] = cfg.historyFilter === "lanczos2" ? 1 : 0;
      f32[56] = rWeights.transparent; f32[57] = rWeights.emissive; f32[58] = rWeights.foliage; f32[59] = rWeights.disocclusion;
      f32[60] = depthReject.effectiveThreshold; f32[61] = depthReject.scaleFactor; f32[62] = depthReject.disocclusionBoost; f32[63] = depthReject.staticHistoryBoost;
      device.queue.writeBuffer(paramBuf, 0, paramBufData);

      const dstIdx = historyIdx % 2;
      const prevIdx = (historyIdx + 1) % 2;
      const velView = frame.velocityView || fallbackVelViewObj;
      const resolvedDepth = resolveDepthIfMSAA(device, encoder, rw, rh, frame);

      const runPass = (name: string, slot: string, pipe: any, layout: any, res: any[], w: number, h: number) => {
        const p = beginCompute(encoder, name, frame);
        p.setPipeline(pipe);
        p.setBindGroup(0, getCachedBG(slot, layout, res));
        p.dispatchWorkgroups(Math.ceil(w / 8), Math.ceil(h / 8), 1);
        p.end();
      };
      const pb = paramBufRes || (paramBufRes = { buffer: paramBuf });
      runPass("dilate", "dilate", dilatePipeline, dilateLayout,
        [pb, resolvedDepth, velView, frame.motionValidityView || fallbackReactiveViewObj, dilatedVelViewObj], rw, rh);
      const advancedMasks = !!(frame.waterMaskView || frame.particlesMaskView || frame.splatsMaskView);
      let reactivePassLayout = reactiveLayout;
      let reactivePassPipeline = reactivePipeline;
      const reactiveResources = [
        pb, frame.colorView, dilatedVelViewObj, frame.reactiveView || fallbackReactiveViewObj, lumaViews[prevIdx], reactiveViewObj, linearSampler,
        frame.transparentMaskView || fallbackReactiveViewObj,
        frame.emissiveMaskView || fallbackReactiveViewObj,
        frame.foliageMaskView || fallbackReactiveViewObj,
        frame.disocclusionMaskView || fallbackReactiveViewObj,
      ];
      if (advancedMasks) {
        ensureAdvancedReactivePipeline(device);
        reactivePassLayout = reactiveAdvancedLayout;
        reactivePassPipeline = reactiveAdvancedPipeline;
        reactiveResources.push(frame.waterMaskView || fallbackReactiveViewObj,
          frame.particlesMaskView || fallbackReactiveViewObj, frame.splatsMaskView || fallbackReactiveViewObj);
      }
      runPass("reactive", "reactive:" + prevIdx + (advancedMasks ? ":advanced" : ""), reactivePassPipeline,
        reactivePassLayout, reactiveResources, rw, rh);
      runPass("accumulate", "accum:" + dstIdx, accumPipeline, accumLayout, [pb, frame.colorView, historyViews[prevIdx], dilatedVelViewObj, reactiveViewObj, linearSampler, historyViews[dstIdx], lumaViews[dstIdx], depthHistoryViews[prevIdx], depthHistoryViews[dstIdx]], ow, oh);
      if ((cfg as any).enableRCAS !== false && (cfg.sharpness ?? 0.6) > 0) {
        runPass("rcas", "rcas:" + dstIdx, rcasPipeline, rcasLayout, [pb, historyViews[dstIdx], rcasViewObj], ow, oh);
        finalOutputView = rcasViewObj; finalOutputTexture = rcasTex;
      } else {
        finalOutputView = historyViews[dstIdx]; finalOutputTexture = historyTexs[dstIdx];
      }

      prevVP.set(pendingVP);
      prevJitter = currJitter;
      const previous = cameraState;
      cameraState = pending;
      pending = previous;
      pending.at = NaN;
      historyValid = true;
      historyIdx++;
      frameIndex++;
      return true;
    }

    return {
      prepare,
      beginFrame,
      resolve,
      resetHistory,
      outputView: () => active ? finalOutputView : null, outputTexture: () => active ? finalOutputTexture : null,
      reactiveView: () => active ? reactiveViewObj : null,
      dilatedVelocityView: () => active ? dilatedVelViewObj : null,
      temporalGuidance: () => active && historyValid
        ? createTemporalVarianceGuidanceDescriptor(lumaViews[(historyIdx + 1) % 2], reactiveViewObj, outputW, outputH,
          renderW / Math.max(1, outputW), true, frameIndex - 1)
        : null,
      stats: () => ({
        taaActive: +active, taauActive: +active, taaHistoryValid: +historyValid,
        taaResets: resets, taaResetReason: lastResetReason, taaUpscaled: +(outputW > renderW || outputH > renderH), taaJitterPhases: phases,
        renderWidth: renderW,
        renderHeight: renderH,
        outputWidth: outputW,
        outputHeight: outputH,
        upscaled: outputW > renderW || outputH > renderH,
        mipBias: computeMipBias(renderW || 1, outputW || 1),
        historyValid,
        frameIndex,
        resets,
        resetReason: lastResetReason,
        reactiveWeights: { ...lastReactiveWeights },
        reactiveMaskFlags: lastReactiveMaskFlags,
        depthRejection: { ...lastDepthRejection },
      }),
      dispose: () => {
        if (disposed) return;
        disposed = true;
        active = false;
        destroyTargets();
        if (paramBuf && typeof paramBuf.destroy === "function") paramBuf.destroy();
        paramBuf = linearSampler = null;
      },
      isDisposed: () => disposed,
    };
  }

  // drawReactiveMeshes marks alpha-blended and additive meshes reactive, for TAAUConfig.ReactiveMask. The velocity pass
  // of taa-wgpu.ts (state st, resources r) calls it with its own mask pipeline.
  function drawReactiveMeshes(st: any, r: any, pass: any, frame: any, mask: any, ready: (pipeline: any) => any,
    grow: (r: any, owner: any, key: string, label: string, bytes: number, uniform?: boolean) => any): number {
    const list = ["alpha", "additive"].flatMap((blend) => frame.drawList?.[blend] || [])
      .filter((o: any) => o && !o.viewCulled && o.retainedGeometry && o.modelMatrix?.length >= 16);
    if (!list.length) return 0;
    const data = new Float32Array(36 + list.length * 16);
    data.set(st.jitteredViewProjection);
    list.forEach((obj: any, i: number) => data.set(obj.modelMatrix.slice(0, 16), 36 + i * 16));
    const view = grow(r, st, "blendedUniform", "gosx-taa-blended", 144, true);
    const models = grow(r, st, "blendedModels", "gosx-taa-blended-models", list.length * 64);
    r.device.queue.writeBuffer(view, 0, data, 0, 36);
    r.device.queue.writeBuffer(models, 0, data, 36);
    pass.setPipeline(ready(mask.pipeline));
    pass.setBindGroup(0, r.device.createBindGroup({ layout: mask.layout, entries: [{ binding: 0, resource: { buffer: view, size: 144 } }] }), [0]);
    pass.setBindGroup(1, r.device.createBindGroup({ layout: mask.depthLayout, entries: [{ binding: 0, resource: frame.depthView }] }));
    let drawn = 0;
    list.forEach((obj: any, i: number) => {
      if (!r.bindPositions(pass, 0, obj)) return;
      pass.setVertexBuffer(1, models, i * 64, 64);
      const indices = r.bindIndices(pass, obj);
      if (indices > 0) pass.drawIndexed(indices); else pass.draw(obj.vertexCount);
      drawn += 1;
    });
    return drawn;
  }

  const deviceTAAUState = new WeakMap<object, TAAUController>();

  function disposeTAAUResources(ownerOrDevice?: any): void {
    if (!ownerOrDevice || typeof ownerOrDevice !== "object") return;
    const ctrl = deviceTAAUState.get(ownerOrDevice);
    if (ctrl) {
      ctrl.dispose();
      deviceTAAUState.delete(ownerOrDevice);
    }
  }

  function renderTAAUFrame(ctx: any): Record<string, any> {
    if (!ctx || typeof ctx !== "object") return { rendered: false, reason: "missing-ctx" };
    const device = ctx.device || (ctx.resources && ctx.resources.device) || null;
    if (!device) return { rendered: false, reason: "missing-device" };
    const owner = ctx.owner || device;
    const taauCfg = ctx.config || ctx.taau || (ctx.bundle && ctx.bundle.environment && ctx.bundle.environment.taau) || {};
    if (taauCfg.enabled === false) return { rendered: false, reason: "disabled" };

    let ctrl = deviceTAAUState.get(owner);
    if (!ctrl || ctrl.isDisposed()) {
      ctrl = createTAAUController({ device });
      deviceTAAUState.set(owner, ctrl);
    }

    const frameIn: TAAUFrameInput = {
      ...ctx, outputWidth: ctx.outputWidth ?? ctx.width ?? 1280, outputHeight: ctx.outputHeight ?? ctx.height ?? 720, config: taauCfg,
      applyJitter: ctx.applyJitter ?? Boolean(ctx.bundle),
    };
    const begin = ctrl.beginFrame(frameIn);
    if (!begin) return { rendered: false, reason: "prepare-failed", outputView: null, reactiveView: null, dilatedVelocityView: null, controller: ctrl, stats: ctrl.stats() };
    const resolved = ctrl.resolve(ctx.encoder, frameIn);

    return Object.assign(begin, {
      rendered: resolved,
      outputView: ctrl.outputView(), reactiveView: ctrl.reactiveView(), dilatedVelocityView: ctrl.dilatedVelocityView(),
      controller: ctrl, stats: ctrl.stats(),
    });
  }

  (window as any).__gosx_scene3d_taau_wgpu_api = {
    WGSL_TAAU_REACTIVE_MASK_CS,
    WGSL_TAAU_DILATE_VELOCITY_CS,
    WGSL_TAAU_ACCUMULATE_CS,
    WGSL_TAAU_RCAS_CS,
    computeJitterPhases,
    computeMipBias,
    computeScaledDimensions,
    computeTemporalUpscaleSettings,
    computeHaltonJitterMatrix,
    createTemporalVarianceGuidanceDescriptor,
    DEFAULT_REACTIVE_WEIGHTS,
    resolveReactiveWeights,
    computeReactiveMaskValue,
    computeScaleAwareDepthRejection,
    evaluateDepthRejection,
    haltonJitter,
    applyProjectionJitter,
    createTAAUController,
    drawReactiveMeshes,
    renderTAAUFrame,
    disposeTAAUResources,
  };
})();
