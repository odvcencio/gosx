function validateDimensions(width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
      !Number.isSafeInteger(width * height) || width * height > Math.floor(0xffffffff / 4)) {
    throw new RangeError('image dimensions must be positive, safe, and bounded');
  }
  return width * height;
}

function validateSequence(sequence, pixels, name) {
  if (!Array.isArray(sequence) || sequence.length < 1 || sequence.length > 0xffffffff) {
    throw new RangeError(`${name} must contain at least one frame`);
  }
  for (const frame of sequence) {
    if (!(frame instanceof Uint8Array || frame instanceof Uint8ClampedArray) || frame.length !== pixels * 4) {
      throw new TypeError(`${name} frames must be Uint8Array or Uint8ClampedArray RGBA images of the specified dimensions`);
    }
  }
}

export function compareSequence(reference, candidate, width, height, mask = null) {
  if (reference?.length !== candidate?.length) throw new RangeError('sequence frame counts must match');
  const totalPixels = validateDimensions(width, height);
  validateSequence(reference, totalPixels, 'reference');
  validateSequence(candidate, totalPixels, 'candidate');
  if (mask !== null && (!(mask instanceof Uint8Array) || mask.length !== totalPixels)) {
    throw new TypeError('mask must be a Uint8Array with one value per pixel');
  }

  let pixels = 0;
  for (let p = 0; p < totalPixels; p++) if (mask === null || mask[p] !== 0) pixels++;
  if (!pixels) throw new RangeError('mask must select at least one pixel');
  const frames = reference.length;
  const samples = pixels * 3 * frames;
  if (!Number.isSafeInteger(samples) || samples > Math.floor(Number.MAX_SAFE_INTEGER / (510 * 510))) {
    throw new RangeError('sequence contains too many samples');
  }
  let absolute = 0, squared = 0, changed = 0, maxError = 0, worstFrame = 0;
  const frameError = new Float64Array(frames);
  const residualHistogram = new Uint32Array(511);
  let temporalAbsolute = 0, temporalSquared = 0;
  const temporalSamples = pixels * 3 * Math.max(0, frames - 1);

  for (let p = 0; p < totalPixels; p++) {
    if (mask !== null && mask[p] === 0) continue;
    let pixelChanged = false;
    let pixelResidualMax = 0;
    let priorR, priorG, priorB;
    for (let f = 0; f < frames; f++) {
      const i = p * 4;
      const r = candidate[f][i] - reference[f][i];
      const g = candidate[f][i + 1] - reference[f][i + 1];
      const b = candidate[f][i + 2] - reference[f][i + 2];
      const er = Math.abs(r), eg = Math.abs(g), eb = Math.abs(b);
      absolute += er + eg + eb;
      squared += er * er + eg * eg + eb * eb;
      frameError[f] += er * er + eg * eg + eb * eb;
      if (er || eg || eb) pixelChanged = true;
      if (er > maxError) maxError = er;
      if (eg > maxError) maxError = eg;
      if (eb > maxError) maxError = eb;
      if (f > 0) {
        const dr = Math.abs(r - priorR), dg = Math.abs(g - priorG), db = Math.abs(b - priorB);
        temporalAbsolute += dr + dg + db;
        temporalSquared += dr * dr + dg * dg + db * db;
        if (dr > pixelResidualMax) pixelResidualMax = dr;
        if (dg > pixelResidualMax) pixelResidualMax = dg;
        if (db > pixelResidualMax) pixelResidualMax = db;
      }
      priorR = r; priorG = g; priorB = b;
    }
    if (pixelChanged) changed++;
    if (frames > 1) residualHistogram[pixelResidualMax]++;
  }
  for (let f = 1; f < frames; f++) if (frameError[f] > frameError[worstFrame]) worstFrame = f;
  const mse = squared / samples;
  let flickerP95 = null;
  if (frames > 1) {
    const rank = Math.ceil(pixels * 0.95);
    let count = 0;
    for (let i = 0; i < residualHistogram.length; i++) {
      count += residualHistogram[i];
      if (count >= rank) { flickerP95 = i; break; }
    }
  }
  return {
    frames, pixels, mae: absolute / samples, rmse: Math.sqrt(mse),
    psnrDB: mse === 0 ? null : 10 * Math.log10((255 ** 2) / mse),
    maxError, changed, temporalMAE: frames === 1 ? null : temporalAbsolute / temporalSamples,
    temporalRMSE: frames === 1 ? null : Math.sqrt(temporalSquared / temporalSamples),
    flickerP95, worstFrame,
  };
}
