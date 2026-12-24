// What the canvas takes beyond standard-range sRGB: Display P3 and extended range.

// A screen without high dynamic range clips above 1, so it keeps the standard canvas and its picture.
function sceneWebGPUDisplayToneMappingMode(value: unknown): string {
  const mode = sceneWebGPUCanvasToneMappingMode(value);
  return mode === "extended" && !window.matchMedia?.("(dynamic-range: high)").matches ? "standard" : mode;
}

// Only the tone-mapping pass converts to Display P3. A frame without one holds sRGB values, so its canvas
// stays sRGB: the same picture, with no curve added for the sake of the color space.
function sceneWebGPUFrameColorSpace(wanted: PredefinedColorSpace, post: boolean, effects: any[]): PredefinedColorSpace {
  return post && effects.some((e: any) => e.kind === SCENE_POST_TONE_MAPPING && e.enabled !== false) ? wanted : "srgb";
}

// wgpuPostfxPresent adds what the canvas needs to a tone-mapping pass: highlight headroom, sRGB encoding and gamut.
function wgpuPostfxPresent(values: number[], effect: any, presentation: any): number[] {
  if (presentation) {
    const full = wgpuPostfxComposePresentUniforms(effect, presentation);
    for (const i of [7, 8, 11]) values[i] = full[i]!;
  }
  return values;
}
