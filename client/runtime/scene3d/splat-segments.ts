import type { ParsedSplatCloud } from './splat-ply.ts';

export interface SplatSegmentEdit {
  visible?: boolean;
  opacity?: number;
  tint?: [number, number, number];
}
export type SplatSegmentsSnapshot = Array<{ segmentId: number; edit: SplatSegmentEdit }>;

const validateId = (id: number): void => {
  if (!Number.isSafeInteger(id) || id < 0 || id > 0xffffffff) throw new RangeError('segmentId must be a uint32');
};
const validateUnit = (value: number, name: string): void => {
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new RangeError(`${name} must be finite and in [0, 1]`);
};
function normalize(edit: SplatSegmentEdit): SplatSegmentEdit {
  if (!edit || typeof edit !== 'object') throw new TypeError('segment edit must be an object');
  const result: SplatSegmentEdit = {};
  if (edit.visible !== undefined) {
    if (typeof edit.visible !== 'boolean') throw new TypeError('visible must be boolean');
    result.visible = edit.visible;
  }
  if (edit.opacity !== undefined) { validateUnit(edit.opacity, 'opacity'); result.opacity = edit.opacity; }
  if (edit.tint !== undefined) {
    if (!Array.isArray(edit.tint) || edit.tint.length !== 3) throw new TypeError('tint must contain three channels');
    edit.tint.forEach((channel) => validateUnit(channel, 'tint channel'));
    result.tint = [edit.tint[0]!, edit.tint[1]!, edit.tint[2]!];
  }
  return result;
}

/** Editable, reusable segment overrides for parsed Gaussian splat clouds. */
export class SplatSegments {
  private edits = new Map<number, SplatSegmentEdit>();

  set(segmentId: number, edit: SplatSegmentEdit): void {
    validateId(segmentId);
    this.edits.set(segmentId, normalize(edit));
  }
  clear(segmentId: number): void { validateId(segmentId); this.edits.delete(segmentId); }
  clearAll(): void { this.edits.clear(); }
  snapshot(): SplatSegmentsSnapshot {
    return [...this.edits.entries()].sort(([a], [b]) => a - b).map(([segmentId, edit]) => ({
      segmentId, edit: { ...edit, ...(edit.tint ? { tint: [...edit.tint] as [number, number, number] } : {}) },
    }));
  }
  restore(snapshot: SplatSegmentsSnapshot): void {
    if (!Array.isArray(snapshot)) throw new TypeError('snapshot must be an array');
    const next = new Map<number, SplatSegmentEdit>();
    for (const entry of snapshot) {
      validateId(entry.segmentId);
      if (next.has(entry.segmentId)) throw new TypeError('snapshot contains duplicate segment IDs');
      next.set(entry.segmentId, normalize(entry.edit));
    }
    this.edits = next;
  }

  apply(source: ParsedSplatCloud, segments: Uint32Array): ParsedSplatCloud {
    if (segments.length !== source.count) throw new RangeError('segment ID count must match cloud count');
    if (!this.edits.size) return source;
    let editColors = false, editOpacity = false, editSH = false;
    for (const id of segments) {
      const edit = this.edits.get(id);
      if (!edit) continue;
      if (edit.tint) { editColors = true; if (source.shRest) editSH = true; }
      if (edit.opacity !== undefined || edit.visible === false) editOpacity = true;
    }
    if (!editColors && !editOpacity && !editSH) return source;
    if (editSH && source.shRest!.length % (3 * source.count)) throw new RangeError("invalid SH layout");
    const colors = editColors ? source.colors.slice() : source.colors;
    const opacities = editOpacity ? source.opacities.slice() : source.opacities;
    const shRest = editSH ? source.shRest!.slice() : source.shRest;
    const perChannel = shRest ? shRest.length / source.count / 3 : 0;
    for (let i = 0; i < source.count; i++) {
      const edit = this.edits.get(segments[i]!);
      if (!edit) continue;
      if (edit.tint) {
        for (let channel = 0; channel < 3; channel++) colors[i * 3 + channel] = source.colors[i * 3 + channel]! * edit.tint[channel]!;
        if (shRest) for (let channel = 0; channel < 3; channel++) {
          const start = i * perChannel * 3 + channel * perChannel;
          for (let coefficient = 0; coefficient < perChannel; coefficient++) shRest[start + coefficient] = source.shRest![start + coefficient]! * edit.tint[channel]!;
        }
      }
      if (edit.opacity !== undefined || edit.visible === false) {
        opacities[i] = edit.visible === false ? 0 : (edit.opacity ?? source.opacities[i]!);
      }
    }
    return { ...source, colors, opacities, shRest };
  }
}
