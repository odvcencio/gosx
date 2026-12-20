// Strict TypeScript decoder wrapper for the render/lit2d wire v1 contract.
// Reuses Lit2DFrame validation and record parsing from ./wire.mts without
// duplicating wire layout rules.

import {
  Lit2DFrame,
  type EnvDelta,
  type EnvField,
  type FX,
  type FXKind,
  type Header,
  type Layer,
  type Light,
  type LightKind,
  type Pair,
  type Quality,
  type RGBA,
  type Rect,
  type ScrollClass,
  type ScrollKind,
  type Sprite,
} from "./wire.mts";

export { Lit2DFrame };
export type {
  EnvDelta,
  EnvField,
  FX,
  FXKind,
  Header,
  Layer,
  Light,
  LightKind,
  Pair,
  Quality,
  RGBA,
  Rect,
  ScrollClass,
  ScrollKind,
  Sprite,
};

export const LIT2D_WIRE_MAGIC = 0x4644324c;
export const LIT2D_WIRE_VERSION = 1;
export const LIT2D_HEADER_BYTES = 128;
export const LIT2D_CLASSES_BYTES = 192;
export const LIT2D_SPRITE_STRIDE = 32;
export const LIT2D_LIGHT_STRIDE = 48;
export const LIT2D_LAYER_STRIDE = 32;
export const LIT2D_CASTER_STRIDE = 16;
export const LIT2D_DELTA_STRIDE = 24;
export const LIT2D_FX_STRIDE = 32;
export const LIT2D_MAX_LIGHTS = 256;
export const LIT2D_MAX_CASTERS = 64;

export type Lit2DPacketInput = Uint8Array | ArrayBuffer | ArrayBufferView;

export interface Lit2DDecodeLimits {
  readonly maxSurfaceWidth?: number;
  readonly maxSurfaceHeight?: number;
  readonly maxSprites?: number;
  readonly maxLayers?: number;
  readonly maxFX?: number;
}

export interface DecodedLit2DFrame {
  readonly frame: Lit2DFrame;
  readonly header: Header;
  readonly byteLength: number;
  readonly scrollClasses: readonly ScrollClass[];
  readonly sprites: readonly Sprite[];
  readonly lights: readonly Light[];
  readonly layers: readonly Layer[];
  readonly casters: readonly Rect[];
  readonly envDeltas: readonly EnvDelta[];
  readonly effects: readonly FX[];
  readonly ui: Uint8Array;
}

function asBytes(input: Lit2DPacketInput): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new RangeError("lit2d: expected Uint8Array, ArrayBuffer, or ArrayBufferView");
}

function checkPositiveLimit(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError("lit2d: invalid decode limit " + name);
  }
  return value;
}

function enforceLimits(frame: Lit2DFrame, limits: Lit2DDecodeLimits | undefined): void {
  if (!limits) return;
  const h = frame.header;
  const maxSprites = checkPositiveLimit(limits.maxSprites, "maxSprites");
  const maxLayers = checkPositiveLimit(limits.maxLayers, "maxLayers");
  const maxFX = checkPositiveLimit(limits.maxFX, "maxFX");
  const maxW = checkPositiveLimit(limits.maxSurfaceWidth, "maxSurfaceWidth");
  const maxH = checkPositiveLimit(limits.maxSurfaceHeight, "maxSurfaceHeight");
  if (maxSprites !== undefined && h.spriteCount > maxSprites) {
    throw new RangeError("lit2d: sprite count exceeds limit");
  }
  if (maxLayers !== undefined && h.layerCount > maxLayers) {
    throw new RangeError("lit2d: layer count exceeds limit");
  }
  if (maxFX !== undefined && h.fxCount > maxFX) {
    throw new RangeError("lit2d: fx count exceeds limit");
  }
  if (h.uiRect.width > 0 && h.uiRect.height > 0) {
    if (maxW !== undefined && h.uiRect.x + h.uiRect.width > maxW) {
      throw new RangeError("lit2d: UI rectangle exceeds surface width");
    }
    if (maxH !== undefined && h.uiRect.y + h.uiRect.height > maxH) {
      throw new RangeError("lit2d: UI rectangle exceeds surface height");
    }
  }
}

/**
 * Validate a Lit2D wire v1 packet and return the zero-copy Lit2DFrame view
 * backed by the caller's bytes (no per-record JS allocations).
 */
export function validateLit2DFrame(input: Lit2DPacketInput, limits?: Lit2DDecodeLimits): Lit2DFrame {
  const bytes = asBytes(input);
  const frame = new Lit2DFrame(bytes);
  enforceLimits(frame, limits);
  return frame;
}

/**
 * Decode and validate a Lit2D wire v1 packet into typed record arrays while
 * preserving the underlying zero-copy Lit2DFrame for GPU uploads.
 */
export function decodeLit2DFrame(input: Lit2DPacketInput, limits?: Lit2DDecodeLimits): DecodedLit2DFrame {
  const bytes = asBytes(input);
  const frame = new Lit2DFrame(bytes);
  enforceLimits(frame, limits);
  const h = frame.header;
  const scrollClasses: ScrollClass[] = [];
  for (let i = 0; i < h.classCount; i++) scrollClasses.push(frame.scrollClass(i));
  const sprites: Sprite[] = [];
  for (let i = 0; i < h.spriteCount; i++) sprites.push(frame.sprite(i));
  const lights: Light[] = [];
  for (let i = 0; i < h.lightCount; i++) lights.push(frame.light(i));
  const layers: Layer[] = [];
  for (let i = 0; i < h.layerCount; i++) layers.push(frame.layer(i));
  const casters: Rect[] = [];
  for (let i = 0; i < h.casterCount; i++) casters.push(frame.occluder(i));
  const envDeltas: EnvDelta[] = [];
  for (let i = 0; i < h.deltaCount; i++) envDeltas.push(frame.envDelta(i));
  const effects: FX[] = [];
  for (let i = 0; i < h.fxCount; i++) effects.push(frame.fx(i));
  return {
    frame,
    header: h,
    byteLength: bytes.byteLength,
    scrollClasses,
    sprites,
    lights,
    layers,
    casters,
    envDeltas,
    effects,
    ui: frame.ui,
  };
}
