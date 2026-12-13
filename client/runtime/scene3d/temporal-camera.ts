// Keep two snapshots per controller. Only a completed resolve promotes the
// pending snapshot to the camera that actually produced the history texture.
function sceneTemporalCameraState() {
  return { view: new Float32Array(16), projection: new Float32Array(16), at: NaN };
}

type TemporalCameraState = ReturnType<typeof sceneTemporalCameraState>;

function sceneTemporalCameraSnapshot(next: TemporalCameraState, view: ArrayLike<number>, projection: ArrayLike<number>, offset: number, now: number) {
  next.at = now;
  for (let i = 0; i < 16; ++i) {
    next.view[i] = view[i]!;
    next.projection[i] = projection[offset + i]!;
  }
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
  // Jitter shifts the image without changing FOV or depth.
  for (const i of [0, 5, 10, 11, 14]) {
    if (Math.abs(prev.projection[i]! - next.projection[i]!) > 1e-5) return "projection-change";
  }
  return next.at - prev.at > 250 ? "gap" : "";
}
