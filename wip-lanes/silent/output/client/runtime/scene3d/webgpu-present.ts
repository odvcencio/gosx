// What the canvas takes beyond standard-range sRGB: Display P3 and extended range.

// A screen without high dynamic range clips above 1, so it keeps the standard canvas and its picture.
function sceneWebGPUDisplayToneMappingMode(value: unknown): string {
  const mode = sceneWebGPUCanvasToneMappingMode(value);
  return mode === "extended" && !window.matchMedia?.("(dynamic-range: high)").matches ? "standard" : mode;
}

// wgpuPostfxPresent adds what the canvas needs to a tone-mapping pass: highlight headroom, sRGB encoding and gamut.
function wgpuPostfxPresent(values: number[], effect: any, presentation: any): number[] {
  if (presentation) {
    const full = wgpuPostfxComposePresentUniforms(effect, presentation);
    for (const i of [7, 8, 11]) values[i] = full[i]!;
  }
  return values;
}
