// Keep two snapshots per controller. Only a completed resolve promotes the
// pending snapshot to the camera that actually produced the history texture.
function sceneTemporalCameraState() {
  return { view: new Float32Array(16), projection: new Float32Array(16), at: NaN, still: false, buffer: null as Float32Array | null, rendered: new Float32Array(16) };
}

type TemporalCameraState = ReturnType<typeof sceneTemporalCameraState>;

function sceneTemporalCameraSnapshot(next: TemporalCameraState, view: ArrayLike<number>, projection: ArrayLike<number>, offset: number, now: number) {
  next.at = now; next.still = false;
  for (let i = 0; i < 16; ++i) {
    next.view[i] = view[i]!;
    next.projection[i] = projection[offset + i]!;
  }
}

// Some callers reuse the projection buffer in place. Undo only our exact
// previous write. A camera that rewrote the same array owns its new lens.
function sceneTemporalFrameSnapshot(next: TemporalCameraState, prev: TemporalCameraState, view: Float32Array,
    projection: Float32Array, offset: number, now: number, velocityJitter?: number[]) {
  if (!velocityJitter && prev.buffer === projection && Number.isFinite(prev.at) &&
      prev.rendered.every((v, i) => v === projection[offset + i])) {
    projection.set(prev.projection, offset);
  }
  next.buffer = null;
  sceneTemporalCameraSnapshot(next, view, projection, offset, now);
  // Compute upscaling already shifted the velocity pass. Keep the rendered
  // projection intact and remove that UV offset from the snapshot only.
  if (velocityJitter) {
    const p = next.projection;
    for (let i = 0; i < 16; i += 4) {
      p[i] = p[i]! - 2 * velocityJitter[0]! * p[i + 3]!;
      p[i + 1] = p[i + 1]! + 2 * velocityJitter[1]! * p[i + 3]!;
    }
  }
}

function sceneTemporalRememberJitter(next: TemporalCameraState, projection: Float32Array, offset: number) {
  next.buffer = projection;
  for (let i = 0; i < 16; i++) next.rendered[i] = projection[offset + i]!;
}

// The view is rigid. Its inverse translation is -R^T t and its third
// row is the negated forward vector. Compare both without inverting a VP.
function sceneTemporalCameraResetReason(prev: TemporalCameraState, next: TemporalCameraState): string {
  if (isNaN(prev.at)) return "";
  const a = prev.view, b = next.view;
  let distance2 = 0, dot = 0;
  function eye(m: Float32Array, i: number) { return m[i]! * m[12]! + m[i + 1]! * m[13]! + m[i + 2]! * m[14]!; }
  for (let i = 0; i < 12; i += 4) {
    distance2 += (eye(a, i) - eye(b, i)) ** 2;
    dot += a[i + 2]! * b[i + 2]!;
  }
  if (distance2 > 4 || dot < 0.5) return "camera-cut";
  // Both snapshots are unjittered. Off-axis lenses can change the projection
  // center (elements 8 and 9) while leaving field of view and depth intact.
  for (let i = 0; i < 16; ++i) {
    if (Math.abs(prev.projection[i]! - next.projection[i]!) > 1e-5) return "projection-change";
  }
  // A still scene waits as long as it likes between two frames.
  return !prev.still && next.at - prev.at > 250 ? "gap" : "";
}

// An automatic batch stands for ordinary meshes, and its slots move as objects
// enter and leave the view. This reorders the previous matrices to this frame's
// slots by object id; a new object keeps its current matrix.
function taaAlignHistory(history: Float32Array, heldIds: string[] | undefined, current: Float32Array, ids: string[]): Float32Array {
  const held = new Map<string, number>(heldIds?.map((id, at) => [id, at]));
  const aligned = current.slice();
  ids.forEach((id, i) => {
    const from = held.get(id);
    if (from !== undefined) aligned.set(history.subarray(from * 16, from * 16 + 16), i * 16);
  });
  return aligned;
}
