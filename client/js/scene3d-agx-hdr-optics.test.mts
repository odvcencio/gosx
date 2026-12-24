import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  OPTICS_DISPLAY_GAMUT,
  OPTICS_HDR_FORMAT,
  agxToneMap,
  createOpticsTonemapWGSL,
  opticsTonemapParams,
  pbrNeutralToneMap,
  toneMapOptics,
} from "../runtime/scene3d/optics-tonemap-wgpu.mts";

const sceneSource = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), "utf8");

const assertFiniteRgb = (rgb: readonly number[]): void => {
  assert.equal(rgb.length, 3);
  for (const channel of rgb) assert.ok(Number.isFinite(channel));
};

test("AgX and Khronos PBR Neutral produce finite wide-gamut HDR tone maps", () => {
  assertFiniteRgb(agxToneMap([0.18, 1, 32]));
  assertFiniteRgb(pbrNeutralToneMap([0.18, 1, 32]));
  assertFiniteRgb(toneMapOptics([4, 1, 0.5], { gamut: "display-p3" }));
  assert.equal(OPTICS_HDR_FORMAT, "rgba16float");
  assert.equal(OPTICS_DISPLAY_GAMUT, "display-p3");
});

test("WGSL selects either mapper and carries optional chromatic/anamorphic EDR glare", () => {
  const agx = createOpticsTonemapWGSL({ mapper: "agx", glare: true });
  const neutral = createOpticsTonemapWGSL({ mapper: "pbr-neutral", gamut: "srgb" });
  assert.match(agx, /agxInset/);
  assert.match(agx, /chromaticGlare/);
  assert.match(agx, /anamorphicGlare/);
  assert.match(agx, /edrHeadroom/);
  assert.match(neutral, /opticsPbrNeutral/);
  // The source alpha passes through, plus the share of an uncovered flat background.
  assert.match(neutral, /return vec4f\(max\(edr \+ correction, vec3f\(0\.0\)\), clamp\(texel\.a, 0\.0, 1\.0\) \+ optics\.background\.a \* uncovered\)/);
  assert.equal(opticsTonemapParams({ mapper: "pbr-neutral", edrHeadroom: 4 }).length, 8);
});

test("optics glare has a soft-knee eight-tap radial kernel and anamorphic horizontal streak", () => {
  const glare = createOpticsTonemapWGSL({ glare: true });
  assert.equal((glare.match(/opticsGlareTap\(uv, /g) ?? []).length, 8 + 6, "eight taps, or six per step of a stretched streak");
  assert.match(glare, /let knee = max\(threshold \* 0\.5, 1e-4\)/);
  assert.match(glare, /let soft = clamp\(\(luma - threshold \+ knee\) \/ \(2\.0 \* knee\)/);
  // The width stretches the streak along one axis only.
  assert.match(glare, /let width = clamp\(anamorphic, 0\.05, 16\.0\)/);
  assert.match(glare, /let spread = texelSize \* vec2f\(width, 1\.0\) \* 3\.0/);
  // Two texels per step, read between them: no texel of a streak is skipped.
  assert.match(glare, /let x = texelSize\.x \* \(f32\(i\) \* 2\.0 \+ 1\.5\)/);
  assert.match(glare, /spread \* vec2f\(2\.0, 0\.0\)/);
  assert.match(glare, /let spectral = mix\(vec3f\(luma\), safe, clamp\(chromatic, 0\.0, 1\.0\)\)/);
});

test("AgX emits each requested look grade while default options remain compatible", () => {
  const grades = [
    ["default", "opticsAgx"],
    ["punchy", "opticsAgxPunchy"],
    ["golden", "opticsAgxGolden"],
    ["noir", "opticsAgxNoir"],
  ] as const;
  for (const [look, functionName] of grades) {
    const shader = createOpticsTonemapWGSL({ look });
    assert.match(shader, new RegExp(`let mapped = ${functionName}\\(scene\\);`));
  }
  assert.equal(createOpticsTonemapWGSL(), createOpticsTonemapWGSL({ look: "default" }));
  assert.deepEqual(
    toneMapOptics([4, 1, 0.5], { gamut: "srgb" }),
    toneMapOptics([4, 1, 0.5], { gamut: "srgb", look: "default" }),
  );
  assert.equal(opticsTonemapParams().length, 8);
});

test("dual-Kawase bloom uses normalized downsample and upsample kernels beside legacy mip bloom", () => {
  const bloom = sceneSource("../runtime/scene3d/webgpu-bloom.ts");
  assert.match(bloom, /WGSL_BLOOM_KAWASE_DOWNSAMPLE/);
  assert.match(bloom, /WGSL_BLOOM_KAWASE_UPSAMPLE/);
  assert.match(bloom, /max\(a \+ b \+ c \+ d, vec3f\(0\.0\)\) \* 0\.25/);
  assert.match(bloom, /max\(filtered, vec3f\(0\.0\)\) \/ 16\.0/);
  assert.match(bloom, /effect\.mode === "dual-kawase"/);
  assert.match(bloom, /bloomMipPrefilter/);
});

test("DOF has a VisBuffer depth path and optional physical thin-lens CoC", () => {
  const dof = sceneSource("../runtime/scene3d/dof-wgpu.ts");
  assert.match(dof, /WGSL_POST_DOF_VISBUFFER_FRAGMENT/);
  assert.match(dof, /replace\("texture_depth_2d", "texture_2d<f32>"\)/);
  assert.match(dof, /physicalCoC/);
  assert.match(dof, /focalLength \* focalLength \* abs\(subject - focus\)/);
  assert.match(dof, /visBufferLinearDepth/);
});
