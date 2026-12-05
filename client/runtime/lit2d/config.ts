function litParseConfig(input: unknown): LitConfig {
  if (!input || typeof input !== "object") throw new Error("lit2d: missing surface config");
  const value = input as Record<string, unknown>;
  function dimension(key: string): number {
    const n = value[key];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > 16384) throw new Error("lit2d: invalid " + key);
    return n;
  }
  const backend = value.backend ?? "auto", scaling = value.scaling ?? "pixel-perfect";
  if (backend !== "auto" && backend !== "webgpu" && backend !== "webgl2") throw new Error("lit2d: invalid backend");
  if (scaling !== "pixel-perfect" && scaling !== "fill" && scaling !== "stretch") throw new Error("lit2d: invalid scaling");
  const color: unknown = value.clearColor ?? [0, 0, 0, 0];
  if (!Array.isArray(color) || color.length !== 4 || !color.every((v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 255)) throw new Error("lit2d: invalid clearColor");
  return { width: dimension("width"), height: dimension("height"), backend, scaling,
    clearColor: [Number(color[0]), Number(color[1]), Number(color[2]), Number(color[3])] };
}

// Matches engine.ScalingTransform, including clipping at scale 1 when smaller.
function litScalingTransform(width: number, height: number, surfaceW: number, surfaceH: number, scaling: LitConfig["scaling"]): readonly [number, number, number, number] {
  if (width <= 0 || height <= 0 || surfaceW <= 0 || surfaceH <= 0) return [1, 1, 0, 0];
  if (scaling === "stretch") return [surfaceW / width, surfaceH / height, 0, 0];
  let scale = Math.min(surfaceW / width, surfaceH / height);
  if (scaling === "pixel-perfect") scale = Math.max(1, Math.floor(scale));
  return [scale, scale, (surfaceW - width * scale) / 2, (surfaceH - height * scale) / 2];
}

// Injected constructors keep backend policy testable without a browser or GPU.
async function litChooseBackend<T>(preference: LitBackendPreference, webgpu: () => Promise<T | null>, webgl2: () => Promise<T | null>): Promise<T> {
  const failures: string[] = [];
  for (const [name, create] of [["webgpu", webgpu], ["webgl2", webgl2]] as const) {
    if (preference !== "auto" && preference !== name) continue;
    try { const driver = await create(); if (driver) return driver; }
    catch (error) { failures.push(String(error)); }
  }
  throw new Error("lit2d: no supported " + preference + " backend" + (failures.length ? ": " + failures.join("; ") : ""));
}
