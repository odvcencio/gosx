const asFrames = (frames, name, byteLength) => {
  if (!Array.isArray(frames) || frames.length < 2) {
    throw new TypeError(`${name} must contain at least two frames`);
  }
  for (const frame of frames) {
    if (!(frame instanceof Uint8Array) || frame.byteLength !== byteLength) {
      throw new TypeError(`${name} frames must be fixed-size 8-bit RGBA Uint8Arrays`);
    }
  }
  return frames;
};

const luminance = (frame, pixel) => {
  const offset = pixel * 4;
  return 0.2126 * frame[offset] + 0.7152 * frame[offset + 1] + 0.0722 * frame[offset + 2];
};

/** Compare paired RGBA sequences. Difference metrics are in 8-bit intensity levels. */
export function temporalQuality(referenceFrames, candidateFrames, width, height) {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError('width and height must be positive integers');
  }
  const bytes = width * height * 4;
  if (!Number.isSafeInteger(bytes)) throw new RangeError('frame dimensions are too large');
  const reference = asFrames(referenceFrames, 'referenceFrames', bytes);
  const candidate = asFrames(candidateFrames, 'candidateFrames', bytes);
  if (reference.length !== candidate.length) throw new TypeError('frame sequences must have matching lengths');

  const pixels = width * height;
  let squared = 0, change = 0, lag = 0, moving = 0, edges = 0, common = 0;
  let visibleRef = false, visibleCandidate = false;
  for (let t = 0; t < reference.length; t++) {
    const ref = reference[t], got = candidate[t];
    for (let p = 0; p < pixels; p++) {
      const index = p * 4, a = luminance(ref, p), b = luminance(got, p);
      visibleRef ||= a > 0;
      visibleCandidate ||= b > 0;
      for (let c = 0; c < 3; c++) {
        const d = got[index + c] - ref[index + c];
        squared += d * d;
      }
      // Compare corresponding edge positions and directions. Moving an edge
      // does not get credit for preserving aggregate gradient energy.
      for (let axis = 0; axis < 2; axis++) {
        if (axis === 0 ? p % width === width - 1 : p + width >= pixels) continue;
        const q = p + (axis === 0 ? 1 : width);
        const x = a - luminance(ref, q), y = b - luminance(got, q);
        edges += Math.abs(x) + Math.abs(y);
        if (x * y > 0) common += 2 * Math.min(Math.abs(x), Math.abs(y));
      }
      if (!t) continue;
      const prev = luminance(reference[t - 1], p);
      change += Math.abs((b - a) - (luminance(candidate[t - 1], p) - prev));
      if (Math.abs(a - prev) >= 32) {
        // Count only the residual trailing the moving reference. Overshoot
        // beyond the new colour is a different reconstruction error.
        lag += Math.min(Math.abs(a - prev), Math.max(0, Math.sign(prev - a) * (b - a)));
        moving++;
      }
    }
  }
  if (!visibleRef || !visibleCandidate) throw new TypeError('frame sequence must not be blank');
  return {
    flicker: change / ((reference.length - 1) * pixels),
    disocclusionLag: moving ? lag / moving : 0,
    edgePreservation: edges ? common / edges : 1,
    psnr: squared === 0 ? Infinity : 10 * Math.log10(255 * 255 * 3 * pixels * reference.length / squared),
  };
}
