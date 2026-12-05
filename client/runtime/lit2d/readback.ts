// Canonical little-endian storage bytes for debug capture. WebGPU copies native
// color storage; WebGL2 reads RGBA and repacks the target's actual components.
function litSmallFloat(value: number, mantissaBits: number, signed: boolean): number {
  const sign = signed && (value < 0 || Object.is(value, -0)) ? 1 << (5 + mantissaBits) : 0;
  const v = signed ? Math.abs(value) : Math.max(0, value), unit = 2 ** mantissaBits;
  if (Number.isNaN(v)) return sign | 31 * unit | 1;
  if (!Number.isFinite(v)) return sign | 31 * unit;
  if (v === 0) return sign;
  function even(n: number): number { const lo = Math.floor(n), part = n - lo; return lo + Number(part > 0.5 || (part === 0.5 && (lo & 1) === 1)); }
  const exponent = Math.floor(Math.log2(v));
  if (exponent < -14) return sign | even(v * 2 ** (14 + mantissaBits));
  const encoded = (exponent + 14) * unit + even(v * 2 ** (mantissaBits - exponent));
  return sign | Math.min(31 * unit, encoded);
}

function litPackReadback(format: LitFormat, rgba: Uint8Array | Float32Array): Uint8Array {
  if (format === "depth24plus") throw new Error("lit2d: depth24plus has no portable byte representation");
  const pixels = rgba.length / 4, bytes = new Uint8Array(pixels * LIT_FORMAT_BYTES[format]), out = new DataView(bytes.buffer);
  const channels = format.startsWith("rgba") ? 4 : format.startsWith("rg") ? 2 : 1;
  for (let pixel = 0; pixel < pixels; pixel++) {
    if (format === "rg11b10ufloat") {
      const r = litSmallFloat(rgba[pixel * 4]!, 6, false), g = litSmallFloat(rgba[pixel * 4 + 1]!, 6, false), b = litSmallFloat(rgba[pixel * 4 + 2]!, 5, false);
      out.setUint32(pixel * 4, r | (g << 11) | (b << 22), true);
    } else for (let c = 0; c < channels; c++) {
      const value = rgba[pixel * 4 + c]!, index = pixel * channels + c;
      if (format.endsWith("16float")) out.setUint16(index * 2, litSmallFloat(value, 10, true), true);
      else if (format.endsWith("32float")) out.setFloat32(index * 4, value, true);
      else bytes[index] = value;
    }
  }
  return bytes;
}
