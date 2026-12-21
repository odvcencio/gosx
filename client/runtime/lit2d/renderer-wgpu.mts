// Minimal WebGPU renderer MVP for the render/lit2d wire v1 contract.
// Reuses wire decoding from ./wire-decode.mts (and ./wire.mts) and declares
// local structural WebGPU interfaces compatible with ./types.ts.

import {
  LIT2D_FX_STRIDE,
  LIT2D_SPRITE_STRIDE,
  Lit2DFrame,
  validateLit2DFrame,
  type FXKind,
  type Lit2DDecodeLimits,
  type Lit2DPacketInput,
  type Quality,
  type Rect,
} from "./wire-decode.mts";

// Structural WebGPU interfaces compatible with ./types.ts so this module
// typechecks standalone without ambient script declarations.
export type LitBackend = "webgpu" | "webgl2";
export interface LitFacts {
  backend: LitBackend;
  floatTargets: boolean;
  maxTextureSize: number;
  maxTextures: number;
  rg11b10Renderable: boolean;
}
export interface LitTexture {
  createView(): object;
  destroy(): void;
}
export interface LitGPUBuffer {
  mapAsync(mode: number): Promise<void>;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}
export interface LitGPUPipeline {
  getBindGroupLayout(index: number): object;
}
export interface LitGPUPass {
  setPipeline(pipeline: LitGPUPipeline): void;
  setBindGroup(index: number, group: object): void;
  draw(count: number): void;
  end(): void;
}
export interface LitGPUEncoder {
  beginRenderPass(descriptor: object): LitGPUPass;
  copyTextureToBuffer(source: object, destination: object, size: object): void;
  finish(): object;
}
export interface LitGPUDevice {
  features: ReadonlySet<string>;
  limits: { maxTextureDimension2D: number; maxSampledTexturesPerShaderStage: number };
  lost: Promise<{ message: string }>;
  queue: {
    writeTexture(destination: object, data: Uint8Array, layout: object, size: object): void;
    writeBuffer(buffer: LitGPUBuffer, offset: number, data: ArrayBuffer): void;
    submit(commands: object[]): void;
  };
  createTexture(descriptor: object): LitTexture;
  createBuffer(descriptor: object): LitGPUBuffer;
  createSampler(descriptor: object): object;
  createShaderModule(descriptor: object): object;
  createRenderPipelineAsync(descriptor: object): Promise<LitGPUPipeline>;
  createBindGroupLayout(descriptor: object): object;
  createPipelineLayout(descriptor: object): object;
  createBindGroup(descriptor: object): object;
  createCommandEncoder(): LitGPUEncoder;
  destroy(): void;
}
export interface LitGPUCanvas {
  configure(descriptor: object): void;
  unconfigure(): void;
  getCurrentTexture(): LitTexture;
}
export interface LitGPUAdapter {
  requestDevice(): Promise<LitGPUDevice>;
}
export interface LitGPU {
  requestAdapter(): Promise<LitGPUAdapter | null>;
  getPreferredCanvasFormat(): string;
}

// WebGPU usage bit flags (avoids requiring @webgpu/types with types: []).
const GPU_USAGE_COPY_SRC = 1;
const GPU_USAGE_COPY_DST = 8;
const GPU_USAGE_TEXTURE_BINDING = 4;
const GPU_USAGE_UNIFORM = 64;
const GPU_USAGE_STORAGE = 128;
const GPU_USAGE_RENDER_ATTACHMENT = 16;
const GPU_STAGE_VERTEX = 1;
const GPU_STAGE_FRAGMENT = 2;

const FRAME_UNIFORM_BYTES = 64;
const BATCH_UNIFORM_BYTES = 32;
const MIN_STORAGE_BYTES = 256;
const VERTICES_PER_QUAD = 6;

export const DEFAULT_MAX_SPRITES_PER_BATCH = 64;
export const DEFAULT_MAX_EFFECTS_PER_BATCH = 64;
export const DEFAULT_MAX_BATCHES = 128;

export const LIT2D_MVP_WGSL = `
struct FrameUniforms {
  viewport: vec2<f32>,
  camera: vec2<f32>,
  shake: vec2<f32>,
  zoomAndTime: vec2<f32>,
  counts0: vec4<u32>,
  counts1: vec4<u32>,
};

struct BatchUniforms {
  meta: vec4<u32>,
  params: vec4<f32>,
};

struct SpriteRec {
  pos: vec2<i32>,
  srcPacked0: u32,
  srcPacked1: u32,
  atlas: u32,
  flags0: u32,
  flags1: u32,
  tint: u32,
};

struct LightRec {
  posRadInt: vec4<f32>,
  rgbAspect: vec4<f32>,
  kindGiFlags: vec4<f32>,
};

struct FxRec {
  flags: u32,
  x: f32,
  y: f32,
  a: f32,
  b: f32,
  size: f32,
  color: u32,
  reserved: u32,
};

struct CasterRec {
  bounds: vec4<i32>,
};

@group(0) @binding(0) var<uniform> frame: FrameUniforms;
@group(0) @binding(1) var<uniform> batch: BatchUniforms;
@group(0) @binding(2) var<storage, read> sprites: array<SpriteRec>;
@group(0) @binding(3) var<storage, read> lights: array<LightRec>;
@group(0) @binding(4) var<storage, read> effects: array<FxRec>;
@group(0) @binding(5) var spriteAtlas: texture_2d<f32>;
@group(0) @binding(6) var spriteSampler: sampler;
@group(0) @binding(7) var<storage, read> casters: array<CasterRec>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) uv: vec2<f32>,
  @location(2) world: vec2<f32>,
  @location(3) @interpolate(flat) kind: u32,
  @location(4) @interpolate(flat) occluder: u32,
  @location(5) @interpolate(flat) emission: f32,
};

fn unpackRGBA8(v: u32) -> vec4<f32> {
  return vec4<f32>(
    f32(v & 255u) / 255.0,
    f32((v >> 8u) & 255u) / 255.0,
    f32((v >> 16u) & 255u) / 255.0,
    f32((v >> 24u) & 255.0) / 255.0,
  );
}

fn quadCorner(idx: u32) -> vec2<f32> {
  switch (idx % 6u) {
    case 0u: { return vec2<f32>(0.0, 0.0); }
    case 1u: { return vec2<f32>(1.0, 0.0); }
    case 2u: { return vec2<f32>(0.0, 1.0); }
    case 3u: { return vec2<f32>(0.0, 1.0); }
    case 4u: { return vec2<f32>(1.0, 0.0); }
    default: { return vec2<f32>(1.0, 1.0); }
  }
}

@vertex
fn vs_main(@builtin(vertex_index) vid: u32) -> VsOut {
  let corner = quadCorner(vid);
  let kind = batch.meta.x;
  let item = batch.meta.z + (vid / 6u);
  let vp = max(frame.viewport, vec2<f32>(1.0, 1.0));
  var out: VsOut;
  if (kind == 0u) {
    let ndc = corner * 2.0 - vec2<f32>(1.0, 1.0);
    out.pos = vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);
    out.color = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    out.uv = vec2<f32>(0.0, 0.0);
    out.world = vec2<f32>(0.0, 0.0);
    out.kind = kind;
    out.occluder = 0u;
    out.emission = 0.0;
    return out;
  }
  if (kind == 1u) {
    let sp = sprites[item];
    let sw = f32(sp.srcPacked1 & 65535u);
    let sh = f32((sp.srcPacked1 >> 16u) & 65535u);
    let px = (vec2<f32>(sp.pos) + corner * vec2<f32>(sw, sh) - frame.camera + frame.shake) * frame.zoomAndTime.x;
    let ndc = (px / vp) * 2.0 - vec2<f32>(1.0, 1.0);
    out.pos = vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);
    let sx = f32(sp.srcPacked0 & 65535u);
    let sy = f32((sp.srcPacked0 >> 16u) & 65535u);
    var sourceCorner = corner;
    let flip = (sp.flags0 >> 8u) & 3u;
    if ((flip & 1u) != 0u) { sourceCorner.x = 1.0 - sourceCorner.x; }
    if ((flip & 2u) != 0u) { sourceCorner.y = 1.0 - sourceCorner.y; }
    let atlasSize = vec2<f32>(textureDimensions(spriteAtlas));
    out.uv = (vec2<f32>(sx, sy) + sourceCorner * vec2<f32>(sw, sh)) / max(atlasSize, vec2<f32>(1.0, 1.0));
    out.world = vec2<f32>(sp.pos) + corner * vec2<f32>(sw, sh);
    out.kind = kind;
    out.occluder = (sp.flags1 >> 8u) & 255u;
    out.emission = f32((sp.flags0 >> 24u) & 255u) / 255.0;
    out.color = unpackRGBA8(sp.tint);
    return out;
  }
  let fx = effects[item];
  let sz = select(max(fx.a, 1.0), fx.size, fx.size > 0.0);
  let px = (vec2<f32>(fx.x, fx.y) + (corner - vec2<f32>(0.5, 0.5)) * sz - frame.camera + frame.shake) * frame.zoomAndTime.x;
  let ndc = (px / vp) * 2.0 - vec2<f32>(1.0, 1.0);
  out.pos = vec4<f32>(ndc.x, -ndc.y, 0.0, 1.0);
  out.color = unpackRGBA8(fx.color);
  out.uv = vec2<f32>(0.0, 0.0);
  out.world = vec2<f32>(fx.x, fx.y);
  out.kind = kind;
  out.occluder = 0u;
  out.emission = 0.0;
  return out;
}

fn segmentHitsRect(start: vec2<f32>, delta: vec2<f32>, rect: vec4<i32>) -> bool {
  let lo = vec2<f32>(rect.xy);
  let hi = lo + vec2<f32>(rect.zw);
  var nearT = 0.0;
  var farT = 1.0;
  for (var axis = 0u; axis < 2u; axis++) {
    let origin = start[axis];
    let direction = delta[axis];
    if (abs(direction) < 0.00001) {
      if (origin < lo[axis] || origin > hi[axis]) { return false; }
    } else {
      let a = (lo[axis] - origin) / direction;
      let b = (hi[axis] - origin) / direction;
      nearT = max(nearT, min(a, b));
      farT = min(farT, max(a, b));
    }
  }
  return nearT <= farT && farT >= 0.0 && nearT <= 1.0;
}

@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  if (in.kind != 1u) { return in.color; }
  let texel = textureSample(spriteAtlas, spriteSampler, in.uv);
  var illumination = vec3<f32>(0.18, 0.18, 0.18);
  if (frame.counts0.y > 0u) {
    for (var i = 0u; i < frame.counts0.y; i++) {
      let light = lights[i];
      let offset = light.posRadInt.xy - in.world;
      let distance = length(offset * vec2<f32>(1.0 / max(light.rgbAspect.w, 0.125), 1.0));
      let ray = offset;
      let attenuation = pow(max(0.0, 1.0 - distance / light.posRadInt.z), 2.0);
      var shadowed = false;
      if (attenuation > 0.0) {
        for (var c = 0u; c < frame.counts0.w; c++) {
          if (in.occluder != 0u && c + 1u == in.occluder) { continue; }
          if (segmentHitsRect(in.world, ray, casters[c].bounds)) { shadowed = true; break; }
        }
      }
      let soft = (u32(light.kindGiFlags.z) & 1u) != 0u;
      let shadow = select(1.0, select(0.0, 0.62, soft), shadowed);
      illumination += light.rgbAspect.xyz * light.posRadInt.w * attenuation * shadow;
    }
  }
  illumination += vec3<f32>(in.emission);
  return vec4<f32>(texel.rgb * in.color.rgb * illumination, texel.a * in.color.a);
}
`;

export const LIT2D_UI_COMPOSITE_WGSL = `
@group(0) @binding(0) var uiTexture: texture_2d<f32>;
@group(0) @binding(1) var uiSampler: sampler;

struct UiVertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

@vertex
fn ui_vs_main(@builtin(vertex_index) vertexIndex: u32) -> UiVertexOut {
  let corners = array<vec2<f32>, 3>(vec2<f32>(0.0, 0.0), vec2<f32>(2.0, 0.0), vec2<f32>(0.0, 2.0));
  let corner = corners[vertexIndex];
  var out: UiVertexOut;
  out.position = vec4<f32>(corner.x * 2.0 - 1.0, 1.0 - corner.y * 2.0, 0.0, 1.0);
  out.uv = corner;
  return out;
}

@fragment
fn ui_fs_main(in: UiVertexOut) -> @location(0) vec4<f32> {
  return textureSample(uiTexture, uiSampler, in.uv);
}
`;

export interface DrawBatchOptions {
  readonly maxSpritesPerBatch?: number;
  readonly maxEffectsPerBatch?: number;
  readonly maxBatches?: number;
}

export interface LayerDrawBatch {
  readonly kind: "layer";
  readonly layerIndex: number;
  readonly layerId: number;
  readonly scrollClass: number;
  readonly originX: number;
  readonly originY: number;
  readonly dirty: Rect;
  readonly vertexCount: number;
}

export interface SpriteDrawBatch {
  readonly kind: "sprite";
  readonly atlas: number;
  readonly material: number;
  readonly firstSprite: number;
  readonly count: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly vertexCount: number;
}

export interface FXDrawBatch {
  readonly kind: "fx";
  readonly fxKind: FXKind;
  readonly additive: boolean;
  readonly firstEffect: number;
  readonly count: number;
  readonly byteOffset: number;
  readonly byteLength: number;
  readonly vertexCount: number;
}

export type DrawBatch = LayerDrawBatch | SpriteDrawBatch | FXDrawBatch;

export interface DrawBatchPlan {
  readonly frameIndex: number;
  readonly quality: Quality;
  readonly batches: readonly DrawBatch[];
  readonly layerCount: number;
  readonly spriteBatchCount: number;
  readonly fxBatchCount: number;
  readonly spriteCount: number;
  readonly lightCount: number;
  readonly casterCount: number;
  readonly envDeltaCount: number;
  readonly fxCount: number;
  readonly totalVertices: number;
  readonly hasUI: boolean;
  readonly uiRect: Rect;
  readonly maxSpritesPerBatch: number;
  readonly maxEffectsPerBatch: number;
  readonly maxBatches: number;
}

export type Lit2DRendererStatus = "uninitialized" | "ready" | "fallback" | "disposed";

export type Lit2DFallbackReason =
  | "webgpu-unavailable"
  | "adapter-unavailable"
  | "device-failed"
  | "canvas-context-unavailable"
  | "configure-failed";

export interface Lit2DCanvasLike {
  width: number;
  height: number;
  getContext(contextId: "webgpu"): LitGPUCanvas | null;
}

export interface Lit2DRendererState {
  readonly status: Lit2DRendererStatus;
  readonly backend: LitBackend | "none";
  readonly fallbackReason: Lit2DFallbackReason | null;
  readonly message: string | null;
  readonly facts: LitFacts | null;
  readonly width: number;
  readonly height: number;
  readonly ownedDevice: boolean;
  readonly framesSubmitted: number;
  readonly lastFrameIndex: number | null;
  readonly lastBatchCount: number;
  readonly lastVertexCount: number;
  readonly disposed: boolean;
}

export interface Lit2DRenderResult {
  readonly rendered: boolean;
  readonly fallback: boolean;
  readonly fallbackReason: Lit2DFallbackReason | null;
  readonly frame: Lit2DFrame;
  readonly plan: DrawBatchPlan;
  readonly drawCalls: number;
  readonly vertexCount: number;
}

export interface Lit2DWebGPURendererOptions {
  readonly width: number;
  readonly height: number;
  readonly canvas?: Lit2DCanvasLike;
  readonly gpu?: LitGPU | null;
  readonly device?: LitGPUDevice;
  readonly format?: string;
  readonly clearColor?: readonly [number, number, number, number];
  readonly batchLimits?: DrawBatchOptions;
}

function resolvePositiveInt(value: number | undefined, fallback: number, name: string): number {
  const n = value ?? fallback;
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new RangeError("lit2d: invalid " + name);
  }
  return n;
}

function validateDimensions(width: number, height: number): void {
  if (!Number.isSafeInteger(width) || width < 1 || width > 16384) {
    throw new RangeError("lit2d: invalid renderer width");
  }
  if (!Number.isSafeInteger(height) || height < 1 || height > 16384) {
    throw new RangeError("lit2d: invalid renderer height");
  }
}

function validateClearColor(color: readonly [number, number, number, number] | undefined): readonly [number, number, number, number] {
  const c = color ?? [0, 0, 0, 1];
  for (let i = 0; i < 4; i++) {
    const v = c[i];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new RangeError("lit2d: invalid clearColor component");
    }
  }
  return [c[0], c[1], c[2], c[3]];
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

/**
 * Plan bounded draw batches for a validated Lit2D wire frame while preserving
 * submission order for layers, contiguous (atlas, material) sprite runs, and
 * contiguous (fxKind, additive) effect runs.
 */
export function planDrawBatches(frame: Lit2DFrame, options?: DrawBatchOptions): DrawBatchPlan {
  const maxSpritesPerBatch = resolvePositiveInt(options?.maxSpritesPerBatch, DEFAULT_MAX_SPRITES_PER_BATCH, "maxSpritesPerBatch");
  const maxEffectsPerBatch = resolvePositiveInt(options?.maxEffectsPerBatch, DEFAULT_MAX_EFFECTS_PER_BATCH, "maxEffectsPerBatch");
  const maxBatches = resolvePositiveInt(options?.maxBatches, DEFAULT_MAX_BATCHES, "maxBatches");

  const h = frame.header;
  const batches: DrawBatch[] = [];
  let totalVertices = 0;

  const pushBatch = (batch: DrawBatch): void => {
    if (batches.length >= maxBatches) {
      throw new RangeError("lit2d: draw batch count exceeds limit");
    }
    batches.push(batch);
    totalVertices += batch.vertexCount;
  };

  for (let i = 0; i < h.layerCount; i++) {
    const layer = frame.layer(i);
    pushBatch({
      kind: "layer",
      layerIndex: i,
      layerId: layer.id,
      scrollClass: layer.class,
      originX: layer.origin[0],
      originY: layer.origin[1],
      dirty: layer.dirty,
      vertexCount: VERTICES_PER_QUAD,
    });
  }

  let spriteBatchCount = 0;
  if (h.spriteCount > 0) {
    let firstSprite = 0;
    let current = frame.sprite(0);
    let count = 1;
    let minZ = current.z;
    let maxZ = current.z;
    for (let i = 1; i < h.spriteCount; i++) {
      const next = frame.sprite(i);
      const canMerge =
        next.atlas === current.atlas &&
        next.material === current.material &&
        count < maxSpritesPerBatch;
      if (canMerge) {
        count++;
        if (next.z < minZ) minZ = next.z;
        if (next.z > maxZ) maxZ = next.z;
        continue;
      }
      pushBatch({
        kind: "sprite",
        atlas: current.atlas,
        material: current.material,
        firstSprite,
        count,
        byteOffset: firstSprite * LIT2D_SPRITE_STRIDE,
        byteLength: count * LIT2D_SPRITE_STRIDE,
        minZ,
        maxZ,
        vertexCount: count * VERTICES_PER_QUAD,
      });
      spriteBatchCount++;
      firstSprite = i;
      current = next;
      count = 1;
      minZ = next.z;
      maxZ = next.z;
    }
    pushBatch({
      kind: "sprite",
      atlas: current.atlas,
      material: current.material,
      firstSprite,
      count,
      byteOffset: firstSprite * LIT2D_SPRITE_STRIDE,
      byteLength: count * LIT2D_SPRITE_STRIDE,
      minZ,
      maxZ,
      vertexCount: count * VERTICES_PER_QUAD,
    });
    spriteBatchCount++;
  }

  let fxBatchCount = 0;
  if (h.fxCount > 0) {
    let firstEffect = 0;
    let current = frame.fx(0);
    let count = 1;
    for (let i = 1; i < h.fxCount; i++) {
      const next = frame.fx(i);
      const canMerge =
        next.kind === current.kind &&
        next.additive === current.additive &&
        count < maxEffectsPerBatch;
      if (canMerge) {
        count++;
        continue;
      }
      pushBatch({
        kind: "fx",
        fxKind: current.kind,
        additive: current.additive,
        firstEffect,
        count,
        byteOffset: firstEffect * LIT2D_FX_STRIDE,
        byteLength: count * LIT2D_FX_STRIDE,
        vertexCount: count * VERTICES_PER_QUAD,
      });
      fxBatchCount++;
      firstEffect = i;
      current = next;
      count = 1;
    }
    pushBatch({
      kind: "fx",
      fxKind: current.kind,
      additive: current.additive,
      firstEffect,
      count,
      byteOffset: firstEffect * LIT2D_FX_STRIDE,
      byteLength: count * LIT2D_FX_STRIDE,
      vertexCount: count * VERTICES_PER_QUAD,
    });
    fxBatchCount++;
  }

  return {
    frameIndex: h.index,
    quality: h.quality,
    batches,
    layerCount: h.layerCount,
    spriteBatchCount,
    fxBatchCount,
    spriteCount: h.spriteCount,
    lightCount: h.lightCount,
    casterCount: h.casterCount,
    envDeltaCount: h.deltaCount,
    fxCount: h.fxCount,
    totalVertices,
    hasUI: h.uiRect.width > 0 && h.uiRect.height > 0,
    uiRect: h.uiRect,
    maxSpritesPerBatch,
    maxEffectsPerBatch,
    maxBatches,
  };
}

function encodeFrameUniforms(frame: Lit2DFrame, width: number, height: number): ArrayBuffer {
  const buf = new ArrayBuffer(FRAME_UNIFORM_BYTES);
  const view = new DataView(buf);
  const h = frame.header;
  view.setFloat32(0, width, true);
  view.setFloat32(4, height, true);
  view.setFloat32(8, h.camera.x, true);
  view.setFloat32(12, h.camera.y, true);
  view.setFloat32(16, h.shake[0], true);
  view.setFloat32(20, h.shake[1], true);
  view.setFloat32(24, h.camera.zoom, true);
  view.setFloat32(28, h.time, true);
  view.setUint32(32, h.spriteCount, true);
  view.setUint32(36, h.lightCount, true);
  view.setUint32(40, h.layerCount, true);
  view.setUint32(44, h.casterCount, true);
  view.setUint32(48, h.deltaCount, true);
  view.setUint32(52, h.fxCount, true);
  view.setUint32(56, h.quality, true);
  view.setUint32(60, h.skyClass, true);
  return buf;
}

function encodeBatchUniforms(batch: DrawBatch): ArrayBuffer {
  const buf = new ArrayBuffer(BATCH_UNIFORM_BYTES);
  const view = new DataView(buf);
  if (batch.kind === "layer") {
    view.setUint32(0, 0, true);
    view.setUint32(4, batch.layerId, true);
    view.setUint32(8, batch.layerIndex, true);
    view.setUint32(12, 1, true);
    view.setFloat32(16, batch.originX, true);
    view.setFloat32(20, batch.originY, true);
    view.setFloat32(24, batch.scrollClass, true);
    view.setFloat32(28, 0, true);
  } else if (batch.kind === "sprite") {
    view.setUint32(0, 1, true);
    view.setUint32(4, batch.atlas, true);
    view.setUint32(8, batch.firstSprite, true);
    view.setUint32(12, batch.count, true);
    view.setFloat32(16, batch.material, true);
    view.setFloat32(20, batch.minZ, true);
    view.setFloat32(24, batch.maxZ, true);
    view.setFloat32(28, 0, true);
  } else {
    view.setUint32(0, 2, true);
    view.setUint32(4, batch.fxKind, true);
    view.setUint32(8, batch.firstEffect, true);
    view.setUint32(12, batch.count, true);
    view.setFloat32(16, batch.additive ? 1 : 0, true);
    view.setFloat32(20, 0, true);
    view.setFloat32(24, 0, true);
    view.setFloat32(28, 0, true);
  }
  return buf;
}

interface StorageBufferSlot {
  buffer: LitGPUBuffer;
  capacity: number;
}

interface AtlasBinding {
  texture: LitTexture;
  width: number;
  height: number;
  version: number;
}

function defaultGPU(): LitGPU | null {
  const nav = (globalThis as { navigator?: { gpu?: LitGPU } }).navigator;
  return nav?.gpu ?? null;
}

export class Lit2DWebGPURenderer {
  private readonly width: number;
  private readonly height: number;
  private readonly canvas: Lit2DCanvasLike | null;
  private readonly injectedGPU: LitGPU | null | undefined;
  private readonly injectedDevice: LitGPUDevice | undefined;
  private readonly preferredFormat: string | undefined;
  private readonly clearColor: readonly [number, number, number, number];
  private readonly batchLimits: DrawBatchOptions;
  private readonly decodeLimits: Lit2DDecodeLimits;

  private status: Lit2DRendererStatus = "uninitialized";
  private fallbackReason: Lit2DFallbackReason | null = null;
  private message: string | null = null;
  private facts: LitFacts | null = null;
  private device: LitGPUDevice | null = null;
  private ownedDevice = false;
  private context: LitGPUCanvas | null = null;
  private bindGroupLayout: object | null = null;
  private pipeline: LitGPUPipeline | null = null;
  private uiBindGroupLayout: object | null = null;
  private uiPipeline: LitGPUPipeline | null = null;
  private uiBindGroup: object | null = null;
  private uiSampler: object | null = null;
  private frameUniformBuffer: LitGPUBuffer | null = null;
  private spriteStorage: StorageBufferSlot | null = null;
  private lightStorage: StorageBufferSlot | null = null;
  private fxStorage: StorageBufferSlot | null = null;
  private casterStorage: StorageBufferSlot | null = null;
  private fallbackAtlas: LitTexture | null = null;
  private atlasSampler: object | null = null;
  private readonly atlases = new Map<number, AtlasBinding>();
  private nextAtlasVersion = 1;
  private readonly batchUniformBuffers: LitGPUBuffer[] = [];
  private readonly batchBindGroups: object[] = [];
  private readonly batchBindGroupKeys: string[] = [];
  private uiTexture: LitTexture | null = null;
  private framesSubmitted = 0;
  private lastFrameIndex: number | null = null;
  private lastBatchCount = 0;
  private lastVertexCount = 0;
  private disposed = false;

  constructor(options: Lit2DWebGPURendererOptions) {
    validateDimensions(options.width, options.height);
    this.width = options.width;
    this.height = options.height;
    this.canvas = options.canvas ?? null;
    this.injectedGPU = options.gpu;
    this.injectedDevice = options.device;
    this.preferredFormat = options.format;
    this.clearColor = validateClearColor(options.clearColor);
    const maxSpritesPerBatch = resolvePositiveInt(
      options.batchLimits?.maxSpritesPerBatch,
      DEFAULT_MAX_SPRITES_PER_BATCH,
      "maxSpritesPerBatch",
    );
    const maxEffectsPerBatch = resolvePositiveInt(
      options.batchLimits?.maxEffectsPerBatch,
      DEFAULT_MAX_EFFECTS_PER_BATCH,
      "maxEffectsPerBatch",
    );
    const maxBatches = resolvePositiveInt(
      options.batchLimits?.maxBatches,
      DEFAULT_MAX_BATCHES,
      "maxBatches",
    );
    this.batchLimits = { maxSpritesPerBatch, maxEffectsPerBatch, maxBatches };
    this.decodeLimits = { maxSurfaceWidth: options.width, maxSurfaceHeight: options.height };
  }

  getState(): Lit2DRendererState {
    return {
      status: this.status,
      backend: this.status === "ready" ? "webgpu" : "none",
      fallbackReason: this.fallbackReason,
      message: this.message,
      facts: this.facts,
      width: this.width,
      height: this.height,
      ownedDevice: this.ownedDevice,
      framesSubmitted: this.framesSubmitted,
      lastFrameIndex: this.lastFrameIndex,
      lastBatchCount: this.lastBatchCount,
      lastVertexCount: this.lastVertexCount,
      disposed: this.disposed,
    };
  }

  private enterFallback(reason: Lit2DFallbackReason, message: string): Lit2DRendererState {
    this.releaseGPUResources();
    this.status = "fallback";
    this.fallbackReason = reason;
    this.message = message;
    this.facts = null;
    return this.getState();
  }

  async init(): Promise<Lit2DRendererState> {
    if (this.disposed) throw new Error("lit2d: renderer disposed");
    if (this.status === "ready" || this.status === "fallback") return this.getState();

    const gpu = this.injectedGPU === undefined ? defaultGPU() : this.injectedGPU;
    let device: LitGPUDevice | null = this.injectedDevice ?? null;
    let owned = false;

    if (!device) {
      if (!gpu) {
        return this.enterFallback("webgpu-unavailable", "navigator.gpu is unavailable");
      }
      let adapter: LitGPUAdapter | null = null;
      try {
        adapter = await gpu.requestAdapter();
      } catch (error) {
        return this.enterFallback("adapter-unavailable", String(error));
      }
      if (this.disposed) return this.getState();
      if (!adapter) {
        return this.enterFallback("adapter-unavailable", "requestAdapter returned null");
      }
      try {
        device = await adapter.requestDevice();
        owned = true;
      } catch (error) {
        return this.enterFallback("device-failed", String(error));
      }
      if (this.disposed) {
        device.destroy();
        return this.getState();
      }
    }

    if (!this.canvas) {
      if (owned) device.destroy();
      return this.enterFallback("canvas-context-unavailable", "no canvas provided");
    }

    const context = this.canvas.getContext("webgpu");
    if (!context) {
      if (owned) device.destroy();
      return this.enterFallback("canvas-context-unavailable", "canvas.getContext('webgpu') returned null");
    }

    const format = this.preferredFormat ?? gpu?.getPreferredCanvasFormat() ?? "bgra8unorm";
    this.device = device;
    this.ownedDevice = owned;
    this.context = context;

    try {
      context.configure({
        device,
        format,
        alphaMode: "premultiplied",
        usage: GPU_USAGE_RENDER_ATTACHMENT | GPU_USAGE_COPY_SRC | GPU_USAGE_COPY_DST,
      });
    } catch (error) {
      return this.enterFallback("configure-failed", String(error));
    }

    try {
      this.facts = {
        backend: "webgpu",
        floatTargets: true,
        maxTextureSize: device.limits.maxTextureDimension2D,
        maxTextures: device.limits.maxSampledTexturesPerShaderStage,
        rg11b10Renderable: device.features.has("rg11b10ufloat-renderable"),
      };
      if (this.width > this.facts.maxTextureSize || this.height > this.facts.maxTextureSize) {
        return this.enterFallback("configure-failed", "surface exceeds maxTextureDimension2D");
      }

      const bgl = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPU_STAGE_VERTEX | GPU_STAGE_FRAGMENT, buffer: { type: "uniform" } },
          { binding: 1, visibility: GPU_STAGE_VERTEX | GPU_STAGE_FRAGMENT, buffer: { type: "uniform" } },
          { binding: 2, visibility: GPU_STAGE_VERTEX | GPU_STAGE_FRAGMENT, buffer: { type: "read-only-storage" } },
          { binding: 3, visibility: GPU_STAGE_FRAGMENT, buffer: { type: "read-only-storage" } },
          { binding: 4, visibility: GPU_STAGE_VERTEX | GPU_STAGE_FRAGMENT, buffer: { type: "read-only-storage" } },
          { binding: 5, visibility: GPU_STAGE_VERTEX | GPU_STAGE_FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
          { binding: 6, visibility: GPU_STAGE_FRAGMENT, sampler: { type: "filtering" } },
          { binding: 7, visibility: GPU_STAGE_FRAGMENT, buffer: { type: "read-only-storage" } },
        ],
      });
      const shaderModule = device.createShaderModule({ code: LIT2D_MVP_WGSL });
      const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
      const pipeline = await device.createRenderPipelineAsync({
        layout: pipelineLayout,
        vertex: { module: shaderModule, entryPoint: "vs_main" },
        fragment: {
          module: shaderModule,
          entryPoint: "fs_main",
          targets: [
            {
              format,
              blend: {
                color: { operation: "add", srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
                alpha: { operation: "add", srcFactor: "one", dstFactor: "one-minus-src-alpha" },
              },
            },
          ],
        },
        primitive: { topology: "triangle-list", cullMode: "none" },
      });
      const uiBgl = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: GPU_STAGE_FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 1, visibility: GPU_STAGE_FRAGMENT, sampler: { type: "filtering" } },
      ] });
      const uiSampler = device.createSampler({ addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", minFilter: "nearest", magFilter: "nearest" });
      const uiShader = device.createShaderModule({ code: LIT2D_UI_COMPOSITE_WGSL });
      const uiPipeline = await device.createRenderPipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [uiBgl] }),
        vertex: { module: uiShader, entryPoint: "ui_vs_main" },
        fragment: { module: uiShader, entryPoint: "ui_fs_main", targets: [{ format, blend: {
          color: { operation: "add", srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
          alpha: { operation: "add", srcFactor: "one", dstFactor: "one-minus-src-alpha" },
        } }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
      });
      if (this.disposed) {
        this.releaseGPUResources();
        return this.getState();
      }
      this.bindGroupLayout = bgl;
      this.pipeline = pipeline;
      this.uiBindGroupLayout = uiBgl;
      this.uiPipeline = uiPipeline;
      this.uiSampler = uiSampler;
      this.frameUniformBuffer = device.createBuffer({
        label: "lit2d/frame-uniforms",
        size: FRAME_UNIFORM_BYTES,
        usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
      });
      this.spriteStorage = this.createStorageSlot(device, "lit2d/sprites", MIN_STORAGE_BYTES);
      this.lightStorage = this.createStorageSlot(device, "lit2d/lights", MIN_STORAGE_BYTES);
      this.fxStorage = this.createStorageSlot(device, "lit2d/fx", MIN_STORAGE_BYTES);
      this.casterStorage = this.createStorageSlot(device, "lit2d/casters", MIN_STORAGE_BYTES);
      this.fallbackAtlas = device.createTexture({
        label: "lit2d/white-atlas-fallback",
        size: [1, 1, 1], format: "rgba8unorm", usage: GPU_USAGE_TEXTURE_BINDING | GPU_USAGE_COPY_DST,
      });
      device.queue.writeTexture({ texture: this.fallbackAtlas }, new Uint8Array([255, 255, 255, 255]),
        { bytesPerRow: 4, rowsPerImage: 1 }, { width: 1, height: 1 });
      this.atlasSampler = device.createSampler({ addressModeU: "clamp-to-edge", addressModeV: "clamp-to-edge", minFilter: "nearest", magFilter: "nearest" });
      this.status = "ready";
      this.fallbackReason = null;
      this.message = null;

      device.lost.then(
        (info) => {
          if (!this.disposed && this.device === device) {
            this.enterFallback("device-failed", info.message || "WebGPU device lost");
          }
        },
        () => undefined,
      );
      return this.getState();
    } catch (error) {
      return this.enterFallback("device-failed", String(error));
    }
  }

  setAtlasTexture(index: number, texture: LitTexture | null, width = 1, height = 1): void {
    if (!Number.isSafeInteger(index) || index < 0) throw new RangeError("lit2d: invalid atlas index");
    if (texture === null) { this.atlases.delete(index); return; }
    if (!Number.isSafeInteger(width) || width < 1 || !Number.isSafeInteger(height) || height < 1) throw new RangeError("lit2d: invalid atlas dimensions");
    this.atlases.set(index, { texture, width, height, version: this.nextAtlasVersion++ });
    this.batchBindGroupKeys.length = 0;
  }

  private createStorageSlot(device: LitGPUDevice, label: string, minBytes: number): StorageBufferSlot {
    const capacity = Math.max(MIN_STORAGE_BYTES, Math.ceil(minBytes / 16) * 16);
    const buffer = device.createBuffer({
      label,
      size: capacity,
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
    });
    return { buffer, capacity };
  }

  private ensureStorage(
    device: LitGPUDevice,
    slot: StorageBufferSlot,
    label: string,
    neededBytes: number,
  ): { slot: StorageBufferSlot; resized: boolean } {
    if (neededBytes <= slot.capacity) return { slot, resized: false };
    let capacity = slot.capacity;
    while (capacity < neededBytes) capacity *= 2;
    slot.buffer.destroy();
    return { slot: this.createStorageSlot(device, label, capacity), resized: true };
  }

  private ensureBatchBuffer(device: LitGPUDevice, index: number): LitGPUBuffer {
    const existing = this.batchUniformBuffers[index];
    if (existing) return existing;
    const buffer = device.createBuffer({
      label: "lit2d/batch-" + index,
      size: BATCH_UNIFORM_BYTES,
      usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
    });
    this.batchUniformBuffers[index] = buffer;
    return buffer;
  }

  private ensureUITexture(device: LitGPUDevice): LitTexture {
    if (this.uiTexture) return this.uiTexture;
    const texture = device.createTexture({
      label: "lit2d/ui",
      size: [this.width, this.height, 1],
      format: "rgba8unorm",
      usage: GPU_USAGE_TEXTURE_BINDING | GPU_USAGE_COPY_DST,
    });
    this.uiTexture = texture;
    return texture;
  }

  renderFrame(input: Lit2DPacketInput): Lit2DRenderResult {
    if (this.disposed) throw new Error("lit2d: renderer disposed");
    if (this.status === "uninitialized") throw new Error("lit2d: renderer not initialized");

    const frame = validateLit2DFrame(input, this.decodeLimits);
    const plan = planDrawBatches(frame, this.batchLimits);

    if (this.status === "fallback") {
      this.lastFrameIndex = frame.header.index;
      this.lastBatchCount = plan.batches.length;
      this.lastVertexCount = plan.totalVertices;
      return {
        rendered: false,
        fallback: true,
        fallbackReason: this.fallbackReason,
        frame,
        plan,
        drawCalls: 0,
        vertexCount: 0,
      };
    }

    const device = this.device;
    const context = this.context;
    const pipeline = this.pipeline;
    const frameUniformBuffer = this.frameUniformBuffer;
    const bgl = this.bindGroupLayout;
    if (!device || !context || !pipeline || !frameUniformBuffer || !bgl || !this.spriteStorage || !this.lightStorage || !this.fxStorage || !this.casterStorage) {
      throw new Error("lit2d: renderer resources missing");
    }

    // Grow storage buffers if needed and invalidate cached bind groups on resize.
    let resized = false;
    const spriteResult = this.ensureStorage(device, this.spriteStorage, "lit2d/sprites", frame.sprites.byteLength);
    this.spriteStorage = spriteResult.slot;
    resized = resized || spriteResult.resized;

    const lightResult = this.ensureStorage(device, this.lightStorage, "lit2d/lights", frame.lights.byteLength);
    this.lightStorage = lightResult.slot;
    resized = resized || lightResult.resized;

    const fxResult = this.ensureStorage(device, this.fxStorage, "lit2d/fx", frame.effects.byteLength);
    this.fxStorage = fxResult.slot;
    resized = resized || fxResult.resized;

    const casterResult = this.ensureStorage(device, this.casterStorage, "lit2d/casters", frame.casters.byteLength);
    this.casterStorage = casterResult.slot;
    resized = resized || casterResult.resized;

    if (resized) { this.batchBindGroups.length = 0; this.batchBindGroupKeys.length = 0; }

    // Upload frame uniforms and raw borrowed wire sections.
    device.queue.writeBuffer(frameUniformBuffer, 0, encodeFrameUniforms(frame, this.width, this.height));
    if (frame.sprites.byteLength > 0) {
      device.queue.writeBuffer(this.spriteStorage.buffer, 0, toArrayBuffer(frame.sprites));
    }
    if (frame.lights.byteLength > 0) {
      device.queue.writeBuffer(this.lightStorage.buffer, 0, toArrayBuffer(frame.lights));
    }
    if (frame.effects.byteLength > 0) {
      device.queue.writeBuffer(this.fxStorage.buffer, 0, toArrayBuffer(frame.effects));
    }
    if (frame.casters.byteLength > 0) {
      device.queue.writeBuffer(this.casterStorage.buffer, 0, toArrayBuffer(frame.casters));
    }
    if (plan.hasUI) {
      const uiTexture = this.ensureUITexture(device);
      const r = plan.uiRect;
      device.queue.writeTexture(
        { texture: uiTexture, origin: { x: r.x, y: r.y } },
        frame.ui,
        { bytesPerRow: r.width * 4, rowsPerImage: r.height },
        { width: r.width, height: r.height },
      );
    }

    const encoder = device.createCommandEncoder();
    const targetTexture = context.getCurrentTexture();
    const [cr, cg, cb, ca] = this.clearColor;
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: targetTexture.createView(),
          clearValue: { r: cr, g: cg, b: cb, a: ca },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    pass.setPipeline(pipeline);

    let drawCalls = 0;
    let vertexCount = 0;
    for (let i = 0; i < plan.batches.length; i++) {
      const batch = plan.batches[i]!;
      const batchBuffer = this.ensureBatchBuffer(device, i);
      device.queue.writeBuffer(batchBuffer, 0, encodeBatchUniforms(batch));
      const atlas = batch.kind === "sprite" ? this.atlases.get(batch.atlas) : undefined;
      const atlasTexture = atlas?.texture ?? this.fallbackAtlas;
      if (!atlasTexture || !this.atlasSampler) throw new Error("lit2d: atlas fallback unavailable");
      const groupKey = batch.kind === "sprite" ? `sprite:${batch.atlas}:${atlas?.version ?? 0}` : batch.kind;
      let group = this.batchBindGroups[i];
      if (!group || this.batchBindGroupKeys[i] !== groupKey) {
        group = device.createBindGroup({
          layout: bgl,
          entries: [
            { binding: 0, resource: { buffer: frameUniformBuffer } },
            { binding: 1, resource: { buffer: batchBuffer } },
            { binding: 2, resource: { buffer: this.spriteStorage.buffer } },
            { binding: 3, resource: { buffer: this.lightStorage.buffer } },
            { binding: 4, resource: { buffer: this.fxStorage.buffer } },
            { binding: 5, resource: atlasTexture.createView() },
            { binding: 6, resource: this.atlasSampler },
            { binding: 7, resource: { buffer: this.casterStorage.buffer } },
          ],
        });
        this.batchBindGroups[i] = group;
        this.batchBindGroupKeys[i] = groupKey;
      }
      pass.setBindGroup(0, group);
      pass.draw(batch.vertexCount);
      drawCalls++;
      vertexCount += batch.vertexCount;
    }

    pass.end();
    if (this.uiTexture) {
      const uiBindGroupLayout = this.uiBindGroupLayout;
      const uiPipeline = this.uiPipeline;
      const uiSampler = this.uiSampler;
      if (!uiBindGroupLayout || !uiPipeline || !uiSampler) throw new Error("lit2d: UI compositor unavailable");
      this.uiBindGroup ??= device.createBindGroup({ layout: uiBindGroupLayout, entries: [
        { binding: 0, resource: this.uiTexture.createView() },
        { binding: 1, resource: uiSampler },
      ] });
      const uiPass = encoder.beginRenderPass({ colorAttachments: [{ view: targetTexture.createView(), loadOp: "load", storeOp: "store" }] });
      uiPass.setPipeline(uiPipeline);
      uiPass.setBindGroup(0, this.uiBindGroup);
      uiPass.draw(3);
      uiPass.end();
    }
    device.queue.submit([encoder.finish()]);

    this.framesSubmitted++;
    this.lastFrameIndex = frame.header.index;
    this.lastBatchCount = plan.batches.length;
    this.lastVertexCount = vertexCount;

    return {
      rendered: true,
      fallback: false,
      fallbackReason: null,
      frame,
      plan,
      drawCalls,
      vertexCount,
    };
  }

  private releaseGPUResources(): void {
    this.frameUniformBuffer?.destroy();
    this.frameUniformBuffer = null;
    this.spriteStorage?.buffer.destroy();
    this.spriteStorage = null;
    this.lightStorage?.buffer.destroy();
    this.lightStorage = null;
    this.fxStorage?.buffer.destroy();
    this.fxStorage = null;
    this.casterStorage?.buffer.destroy();
    this.casterStorage = null;
    this.fallbackAtlas?.destroy();
    this.fallbackAtlas = null;
    this.atlasSampler = null;
    for (const buffer of this.batchUniformBuffers) buffer.destroy();
    this.batchUniformBuffers.length = 0;
    this.batchBindGroups.length = 0;
    this.batchBindGroupKeys.length = 0;
    this.uiTexture?.destroy();
    this.uiTexture = null;
    this.uiBindGroupLayout = null;
    this.uiPipeline = null;
    this.uiBindGroup = null;
    this.uiSampler = null;
    this.bindGroupLayout = null;
    this.pipeline = null;
    if (this.context) {
      this.context.unconfigure();
      this.context = null;
    }
    if (this.device && this.ownedDevice) {
      this.device.destroy();
    }
    this.device = null;
    this.ownedDevice = false;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.releaseGPUResources();
    this.status = "disposed";
    this.facts = null;
  }
}
