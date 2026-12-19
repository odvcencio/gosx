import type { ParsedSplatCloud } from './splat-ply.ts';

// The vertex, depth-sort and relight passes share one 64-byte record.
export function packSplatRecords(dst: Float32Array, cloud: ParsedSplatCloud, start = 0) {
  const { positions, opacities, scales, quats, colors, count } = cloud;
  for (let i = 0; i < count; i++) {
    const p = i * 3, q = i * 4, o = (i + start) * 16;
    dst[o] = positions[p]!; dst[o+1] = positions[p+1]!; dst[o+2] = positions[p+2]!; dst[o+3] = opacities[i]!;
    dst[o+4] = scales[p]!; dst[o+5] = scales[p+1]!; dst[o+6] = scales[p+2]!; dst[o+7] = 0;
    dst[o+8] = quats[q]!; dst[o+9] = quats[q+1]!; dst[o+10] = quats[q+2]!; dst[o+11] = quats[q+3]!;
    dst[o+12] = colors[p]!; dst[o+13] = colors[p+1]!; dst[o+14] = colors[p+2]!; dst[o+15] = 1;
  }
}

export interface SplatPageRange { start: number; count: number }
export function checkedSplatRange(start: number, count: number, capacity: number): void {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(count) || start < 0 ||
      count < 1 || start + count > capacity) throw new RangeError('Splat page is outside the record buffer');
}
