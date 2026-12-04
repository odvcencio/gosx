// Lit2d wire format v1. Keep in sync with render/lit2d/wire.go and
// docs/lit2d-wire-format.md. GPU sections are borrowed bytes, never object arrays.

export type Quality = 1 | 2 | 3 | 4;
export type ScrollKind = 0 | 1 | 2;
export type LightKind = 0 | 1 | 2 | 3;
export type FXKind = 0 | 1 | 2;
export type EnvField = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13;
export type Pair = readonly [number, number];
export type RGBA = readonly [number, number, number, number];
export interface Rect { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
export interface Header {
  readonly index: number; readonly time: number;
  readonly camera: { readonly x: number; readonly y: number; readonly zoom: number };
  readonly shake: Pair; readonly quality: Quality; readonly classCount: number; readonly skyClass: number;
  readonly envRevision: number; readonly spriteCount: number; readonly lightCount: number;
  readonly layerCount: number; readonly casterCount: number; readonly deltaCount: number; readonly fxCount: number;
  readonly uiRect: Rect;
}
export interface ScrollClass { readonly scroll: Pair; readonly anchor: Pair; readonly remainder: Pair; readonly kind: ScrollKind; readonly z: number }
export interface Sprite {
  readonly x: number; readonly y: number; readonly src: Rect; readonly atlas: number; readonly z: number;
  readonly flip: number; readonly material: number; readonly emission: number; readonly emitsGI: number;
  readonly occluder: number; readonly tint: RGBA;
}
export interface Light {
  readonly x: number; readonly y: number; readonly radius: number; readonly intensity: number;
  readonly color: readonly [number, number, number]; readonly aspect: number; readonly kind: LightKind;
  readonly gi: number; readonly soft: boolean; readonly important: boolean;
}
export interface Layer { readonly id: number; readonly class: number; readonly origin: Pair; readonly dirty: Rect }
export interface EnvDelta { readonly field: EnvField; readonly value: RGBA }
export interface FX { readonly kind: FXKind; readonly additive: boolean; readonly x: number; readonly y: number; readonly a: number; readonly b: number; readonly size: number; readonly color: RGBA }

const HEADER = 128, CLASSES = 192;
const sizes = [32, 48, 32, 16, 24, 32, 1] as const;
function invalid(): never { throw new RangeError("lit2d: invalid frame or wire data"); }
function zeros(d: DataView, start: number, end: number): boolean {
  for (let i = start; i < end; i++) if (d.getUint8(i) !== 0) return false;
  return true;
}
function components(field: number): number {
  if (field === 4 || field === 5 || field === 6 || field === 8) return 3;
  if (field === 7) return 2;
  return field >= 1 && field <= 13 ? 1 : 0;
}
function rect(d: DataView, o: number): Rect {
  const x = d.getInt32(o, true), y = d.getInt32(o + 4, true);
  const width = d.getInt32(o + 8, true), height = d.getInt32(o + 12, true);
  if (width < 0 || height < 0 || x + width > 2147483647 || y + height > 2147483647) invalid();
  return { x, y, width, height };
}
function color(d: DataView, o: number): RGBA { return [d.getUint8(o), d.getUint8(o + 1), d.getUint8(o + 2), d.getUint8(o + 3)]; }
function at(index: number, count: number, size: number): number {
  if (!Number.isInteger(index) || index < 0 || index >= count) throw new RangeError("lit2d: record index out of range");
  return index * size;
}

// Decode once per submission. The byte sections upload unchanged to the GPU.
// Record accessors are for inspection/oracles; they allocate only when called.
export class Lit2DFrame {
  readonly header: Header;
  readonly classes: Uint8Array; readonly sprites: Uint8Array; readonly lights: Uint8Array;
  readonly layers: Uint8Array; readonly casters: Uint8Array; readonly deltas: Uint8Array;
  readonly effects: Uint8Array; readonly ui: Uint8Array;
  private readonly view: DataView;
  private readonly offsets: readonly number[];

  constructor(bytes: Uint8Array) {
    const d = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (bytes.length < HEADER || d.getUint32(0, true) !== 0x4644324c) invalid();
    if (d.getUint16(4, true) !== 1) throw new RangeError("lit2d: unsupported wire version");
    if (d.getUint16(6, true) !== HEADER || d.getUint32(8, true) !== bytes.length || d.getUint8(55) !== 0 || !zeros(d, 104, 128)) invalid();
    const counts: number[] = [], offsets: number[] = [];
    let total = HEADER + CLASSES;
    for (let i = 0; i < sizes.length; i++) {
      const count = d.getUint32(60 + i * 4, true);
      counts.push(count); offsets.push(total); total += count * sizes[i]!;
    }
    if (total !== bytes.length || counts[1]! > 256 || counts[3]! > 64) invalid();
    const quality = d.getUint8(52), classCount = d.getUint8(53), skyClass = d.getUint8(54);
    const time = d.getFloat64(16, true), x = d.getFloat64(24, true), y = d.getFloat64(32, true);
    const zoom = d.getUint32(40, true), shakeX = d.getFloat32(44, true), shakeY = d.getFloat32(48, true);
    if (quality < 1 || quality > 4 || classCount < 1 || classCount > 8 || skyClass >= classCount || zoom < 1 || zoom > 2147483647 || !Number.isFinite(time) || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(shakeX) || !Number.isFinite(shakeY)) invalid();
    const uiRect = rect(d, 88);
    if (uiRect.x < 0 || uiRect.y < 0 || uiRect.width * uiRect.height * 4 !== counts[6] || (counts[6] === 0 && (uiRect.x !== 0 || uiRect.y !== 0 || uiRect.width !== 0 || uiRect.height !== 0))) invalid();
    this.header = { index: d.getUint32(12, true), time, camera: { x, y, zoom }, shake: [shakeX, shakeY], quality: quality as Quality, classCount, skyClass, envRevision: d.getUint32(56, true), spriteCount: counts[0]!, lightCount: counts[1]!, layerCount: counts[2]!, casterCount: counts[3]!, deltaCount: counts[4]!, fxCount: counts[5]!, uiRect };
    this.view = d; this.offsets = offsets;
    this.classes = bytes.subarray(HEADER, HEADER + CLASSES);
    this.sprites = bytes.subarray(offsets[0]!, offsets[1]!);
    this.lights = bytes.subarray(offsets[1]!, offsets[2]!);
    this.layers = bytes.subarray(offsets[2]!, offsets[3]!);
    this.casters = bytes.subarray(offsets[3]!, offsets[4]!);
    this.deltas = bytes.subarray(offsets[4]!, offsets[5]!);
    this.effects = bytes.subarray(offsets[5]!, offsets[6]!);
    this.ui = bytes.subarray(offsets[6]!);
    this.validate();
  }

  private validate(): void {
    const d = this.view, h = this.header;
    for (let i = 0; i < 8; i++) {
      const o = HEADER + i * 24;
      if (i >= h.classCount) { if (!zeros(d, o, o + 24)) invalid(); continue; }
      const kind = d.getUint8(o + 10), z = d.getFloat32(o + 20, true);
      if (d.getUint8(o + 8) > 3 || d.getUint8(o + 9) > 3 || kind > 2 || d.getUint8(o + 11) !== 0 || !Number.isFinite(z) || z < 0 || z > 1) invalid();
      for (const j of [12, 16]) { const r = d.getFloat32(o + j, true); if (!Number.isFinite(r) || r < 0 || r > 1 || !Number.isInteger(r * 4096)) invalid(); }
      if (kind === 2 && (d.getInt32(o, true) !== -1 || d.getInt32(o + 4, true) !== -1 || d.getUint8(o + 8) !== 0 || d.getUint8(o + 9) !== 0 || d.getFloat32(o + 12, true) !== 0 || d.getFloat32(o + 16, true) !== 0)) invalid();
    }
    for (let i = 0; i < h.spriteCount; i++) {
      const o = this.offsets[0]! + i * 32, z = d.getUint8(o + 20);
      if (d.getUint16(o + 12, true) === 0 || d.getUint16(o + 14, true) === 0 || z < 1 || z > 254 || d.getUint8(o + 21) > 15 || d.getUint8(o + 22) > 31 || d.getUint8(o + 24) > 14 || !zeros(d, o + 26, o + 28)) invalid();
    }
    for (let i = 0; i < h.lightCount; i++) {
      const o = this.offsets[1]! + i * 48;
      for (let j = 0; j < 12; j++) if (!Number.isFinite(d.getFloat32(o + j * 4, true))) invalid();
      const kind = d.getFloat32(o + 32, true), flags = d.getFloat32(o + 40, true), aspect = d.getFloat32(o + 28, true), gi = d.getFloat32(o + 36, true);
      if (d.getFloat32(o + 8, true) <= 0 || d.getFloat32(o + 12, true) < 0 || d.getFloat32(o + 16, true) < 0 || d.getFloat32(o + 20, true) < 0 || d.getFloat32(o + 24, true) < 0 || aspect < 0.125 || aspect > 8 || gi < 0 || gi > 4 || !Number.isInteger(kind) || kind < 0 || kind > 3 || Object.is(kind, -0) || !Number.isInteger(flags) || flags < 0 || flags > 3 || Object.is(flags, -0) || !zeros(d, o + 44, o + 48)) invalid();
    }
    for (let i = 0; i < h.layerCount; i++) {
      const o = this.offsets[2]! + i * 32;
      rect(d, o + 16);
      if (d.getUint8(o + 4) >= h.classCount || !zeros(d, o + 5, o + 8)) invalid();
    }
    for (let i = 0; i < h.casterCount; i++) { const r = rect(d, this.offsets[3]! + i * 16); if (r.width === 0 || r.height === 0) invalid(); }
    for (let i = 0; i < h.deltaCount; i++) {
      const o = this.offsets[4]! + i * 24, n = components(d.getUint16(o, true));
      if (n === 0 || d.getUint8(o + 2) !== n || d.getUint8(o + 3) !== 0 || !zeros(d, o + 20, o + 24)) invalid();
      for (let j = 0; j < 4; j++) { const x = d.getFloat32(o + 4 + j * 4, true); if (!Number.isFinite(x) || (j >= n && x !== 0)) invalid(); }
    }
    for (let i = 0; i < h.fxCount; i++) {
      const o = this.offsets[5]! + i * 32, kind = d.getUint8(o);
      if (kind > 2 || d.getUint8(o + 1) > 1 || !zeros(d, o + 2, o + 4) || !zeros(d, o + 28, o + 32)) invalid();
      for (let j = 0; j < 5; j++) if (!Number.isFinite(d.getFloat32(o + 4 + j * 4, true))) invalid();
      const a = d.getFloat32(o + 12, true), b = d.getFloat32(o + 16, true), size = d.getFloat32(o + 20, true);
      if ((kind === 0 && (a <= 0 || b <= 0 || size !== 0)) || (kind === 1 && (a <= 0 || b !== 0 || size !== 0)) || (kind === 2 && size <= 0)) invalid();
    }
  }

  scrollClass(index: number): ScrollClass {
    const o = HEADER + at(index, this.header.classCount, 24), d = this.view;
    return { scroll: [d.getInt32(o, true), d.getInt32(o + 4, true)], anchor: [d.getUint8(o + 8), d.getUint8(o + 9)], remainder: [d.getFloat32(o + 12, true), d.getFloat32(o + 16, true)], kind: d.getUint8(o + 10) as ScrollKind, z: d.getFloat32(o + 20, true) };
  }
  sprite(index: number): Sprite {
    const o = this.offsets[0]! + at(index, this.header.spriteCount, 32), d = this.view;
    return { x: d.getInt32(o, true), y: d.getInt32(o + 4, true), src: { x: d.getUint16(o + 8, true), y: d.getUint16(o + 10, true), width: d.getUint16(o + 12, true), height: d.getUint16(o + 14, true) }, atlas: d.getUint32(o + 16, true), z: d.getUint8(o + 20), flip: d.getUint8(o + 21), material: d.getUint8(o + 22), emission: d.getUint8(o + 23), emitsGI: d.getUint8(o + 24), occluder: d.getUint8(o + 25), tint: color(d, o + 28) };
  }
  light(index: number): Light {
    const o = this.offsets[1]! + at(index, this.header.lightCount, 48), d = this.view, flags = d.getFloat32(o + 40, true);
    return { x: d.getFloat32(o, true), y: d.getFloat32(o + 4, true), radius: d.getFloat32(o + 8, true), intensity: d.getFloat32(o + 12, true), color: [d.getFloat32(o + 16, true), d.getFloat32(o + 20, true), d.getFloat32(o + 24, true)], aspect: d.getFloat32(o + 28, true), kind: d.getFloat32(o + 32, true) as LightKind, gi: d.getFloat32(o + 36, true), soft: (flags & 1) !== 0, important: (flags & 2) !== 0 };
  }
  layer(index: number): Layer {
    const o = this.offsets[2]! + at(index, this.header.layerCount, 32), d = this.view;
    return { id: d.getUint32(o, true), class: d.getUint8(o + 4), origin: [d.getInt32(o + 8, true), d.getInt32(o + 12, true)], dirty: rect(d, o + 16) };
  }
  occluder(index: number): Rect { return rect(this.view, this.offsets[3]! + at(index, this.header.casterCount, 16)); }
  envDelta(index: number): EnvDelta {
    const o = this.offsets[4]! + at(index, this.header.deltaCount, 24), d = this.view;
    return { field: d.getUint16(o, true) as EnvField, value: [d.getFloat32(o + 4, true), d.getFloat32(o + 8, true), d.getFloat32(o + 12, true), d.getFloat32(o + 16, true)] };
  }
  fx(index: number): FX {
    const o = this.offsets[5]! + at(index, this.header.fxCount, 32), d = this.view;
    return { kind: d.getUint8(o) as FXKind, additive: d.getUint8(o + 1) !== 0, x: d.getFloat32(o + 4, true), y: d.getFloat32(o + 8, true), a: d.getFloat32(o + 12, true), b: d.getFloat32(o + 16, true), size: d.getFloat32(o + 20, true), color: color(d, o + 24) };
  }
}
