// Keep two snapshots per controller. Only a completed resolve promotes the
// pending snapshot to the camera that actually produced the history texture.
function sceneTemporalCameraState() {
  return { view: new Float32Array(16), projection: new Float32Array(16), at: NaN, buffer: null as Float32Array | null, rendered: new Float32Array(16) };
}

type TemporalCameraState = ReturnType<typeof sceneTemporalCameraState>;

function sceneTemporalCameraSnapshot(next: TemporalCameraState, view: ArrayLike<number>, projection: ArrayLike<number>, offset: number, now: number) {
  next.at = now;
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
  return next.at - prev.at > 250 ? "gap" : "";
}
