// Palette bridge reference for the lit2d grade pass. Keep in sync with
// render/palette/bridge.go. This is the scalar form of the integer snap rule the
// GPU shader will implement; tests compare it, and later the GPU, with Go.

export interface SnapOverride { readonly rgb: number; readonly color: number }

/** Atlas width and height in texels, and tiles per row: ceil(sqrt(size)) tiles of size x size. */
export function atlasSide(size: number): { side: number; tilesPerRow: number } {
  let tilesPerRow = 1;
  while (tilesPerRow * tilesPerRow < size) tilesPerRow++;
  return { side: tilesPerRow * size, tilesPerRow };
}

/** Texel position of LUT cell (r, g, b): x = r + (b mod t) * size, y = g + floor(b / t) * size. */
export function atlasXY(size: number, r: number, g: number, b: number): [number, number] {
  const { tilesPerRow } = atlasSide(size);
  return [r + (b % tilesPerRow) * size, g + Math.floor(b / tilesPerRow) * size];
}

/** The cell index of an 8-bit channel value: min(size - 1, floor(v * size / 255)). */
export function cellOf(size: number, v: number): number {
  return Math.min(size - 1, Math.floor((v * size) / 255));
}

/** SnapThresholds in render/palette/snap.go: T[k] = floor(255 - 510 w (0.5 - (k + 0.5) / 16)), clamped to -1..255. */
export function snapThresholds(width: number): number[] {
  const out: number[] = [];
  for (let k = 0; k < 16; k++) {
    let v = 255;
    if (width > 0) v = Math.max(-1, Math.min(255, Math.floor(255 - 510 * width * (0.5 - (k + 0.5) / 16))));
    out.push(v);
  }
  return out;
}

export class PaletteSnap {
  readonly size: number;
  readonly atlas: Uint8Array;
  readonly paletteRow: Uint8Array;
  readonly thresholds: ArrayLike<number>;
  readonly bayer: ArrayLike<number>;
  readonly overrides: readonly SnapOverride[];
  readonly side: number;
  readonly tilesPerRow: number;
  constructor(size: number, atlas: Uint8Array, paletteRow: Uint8Array, thresholds: ArrayLike<number>,
    bayer: ArrayLike<number>, overrides: readonly SnapOverride[] = []) {
    this.size = size; this.atlas = atlas; this.paletteRow = paletteRow;
    this.thresholds = thresholds; this.bayer = bayer; this.overrides = overrides;
    const s = atlasSide(size);
    this.side = s.side;
    this.tilesPerRow = s.tilesPerRow;
    if (atlas.length !== s.side * s.side * 4) throw new RangeError("palette atlas has the wrong length");
    if (paletteRow.length !== 256 * 4) throw new RangeError("palette row must be 256 RGBA texels");
    if (thresholds.length !== 16 || bayer.length !== 16) throw new RangeError("snap tables must have 16 entries");
  }

  /** Snap one 8-bit colour at Bayer position k = (y & 3) * 4 + (x & 3). Whole numbers only. */
  pixel(r: number, g: number, b: number, k: number): [number, number, number] {
    const rgb = ((r << 16) | (g << 8) | b) >>> 0;
    for (const o of this.overrides) {
      if (o.rgb === rgb) return [(o.color >>> 16) & 255, (o.color >>> 8) & 255, o.color & 255];
    }
    const [x, y] = atlasXY(this.size, cellOf(this.size, r), cellOf(this.size, g), cellOf(this.size, b));
    const t = (y * this.side + x) * 4;
    const threshold = this.thresholds[this.bayer[k & 15] ?? 0] ?? 0;
    const index = (this.atlas[t + 2] ?? 0) > threshold ? this.atlas[t + 1] ?? 0 : this.atlas[t] ?? 0;
    const p = index * 4;
    return [this.paletteRow[p] ?? 0, this.paletteRow[p + 1] ?? 0, this.paletteRow[p + 2] ?? 0];
  }
}
