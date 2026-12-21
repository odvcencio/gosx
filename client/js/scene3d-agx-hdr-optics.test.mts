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
  assert.match(neutral, /return vec4f\(edr, 1\.0\)/);
  assert.equal(opticsTonemapParams({ mapper: "pbr-neutral", edrHeadroom: 4 }).length, 8);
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
