import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const volumetrics = await readFile(new URL("../runtime/scene3d/volumetrics-wgpu.ts", import.meta.url), "utf8");
const atmosphere = await readFile(new URL("../runtime/scene3d/webgpu-atmosphere.ts", import.meta.url), "utf8");

test("froxel lighting combines sky scattering, cloud attenuation, VSM shadows, and GI", () => {
  assert.match(volumetrics, /frame\?\.skyMultiScatteringLUT/);
  assert.match(volumetrics, /shadowSlotData\?: Float32Array/);
  assert.match(volumetrics, /froxelCloudTransmittance\(wp\)/);
  assert.match(volumetrics, /extra\.giAmbient\.rgb/);
  assert.match(volumetrics, /volPackLightingExtensions\(extra, frame\)/);
});

test("aerial perspective publishes the integrated froxel LUT descriptor", () => {
  assert.match(volumetrics, /interface VolumetricAerialPerspectiveLUTDescriptor/);
  assert.match(volumetrics, /encoding: "in-scatter-rgb-transmittance-a"/);
  assert.match(volumetrics, /aerialPerspectiveLUT: \(\) =>/);
  assert.match(volumetrics, /__gosx_scene3d_aerial_perspective_lut = descriptor/);
  assert.match(volumetrics, /getSharedAerialPerspectiveLUT: \(\) => sharedAerialPerspectiveLUT/);
});

test("cloud shadow metadata provides typed volumetric inputs and attenuation", () => {
  assert.match(atmosphere, /interface SceneCloudVolumetricShadowInput/);
  assert.match(atmosphere, /function sceneCloudVolumetricShadowInput\(metadata: SceneCloudShadowMetadata \| null \| undefined\)/);
  assert.match(atmosphere, /function sceneCloudVolumetricTransmittance\(position: readonly \[number, number, number\]/);
  assert.match(atmosphere, /__gosx_scene3d_webgpu_atmosphere_api = sceneAtmosphereIntegrationAPI/);
});

