import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";

const { readSceneRendererBackendSrc } = createRequire(import.meta.url)("./scene3d-renderer-source-set.ts");
const volumetrics = await readFile(new URL("../runtime/scene3d/volumetrics-wgpu.ts", import.meta.url), "utf8");
const atmosphere = await readFile(new URL("../runtime/scene3d/webgpu-atmosphere.ts", import.meta.url), "utf8");

test("froxel lighting combines sky scattering, cloud attenuation, VSM shadows, and GI", () => {
  assert.match(volumetrics, /frame\?\.skyMultiScatteringLUT/);
  assert.match(volumetrics, /shadowSlotData\?: Float32Array/);
  assert.match(volumetrics, /froxelCloudTransmittance\(wp\)/);
  assert.match(volumetrics, /extra\.giAmbient\.rgb/);
  assert.match(volumetrics, /volPackLightingExtensions\(extra, frame/);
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

test("volumetric fog baseHeight supports deep vertical worlds up to +-1e6 m", async () => {
  const fogGL = await readFile(new URL("../runtime/scene3d/volumetric-fog-gl.ts", import.meta.url), "utf8");
  assert.match(fogGL, /num\(config\.baseHeight,\s*0,\s*-1e6,\s*1e6\)/);
  assert.match(volumetrics, /vc\(cfg\.baseHeight,\s*-1e6,\s*1e6,\s*0\)/);
});

test("ocean signed-sqrt bathymetry supports vertical heightOffset on both backends", async () => {
  const pbr = await readFile(new URL("./bootstrap-src/16c-scene-shared-pbr.ts", import.meta.url), "utf8");
  const webglBackend = readSceneRendererBackendSrc("webgl");
  const webgpuBackend = readSceneRendererBackendSrc("webgpu");
  assert.match(pbr, /out\[24\]\s*=\s*sceneNumber\(b\.heightOffset,\s*0\)/);
  assert.match(webglBackend, /sign\(s\)\s*\*\s*s\s*\*\s*s\s*\*\s*u_ocean\[6\]\.y\s*\+\s*u_ocean\[6\]\.x/);
  assert.match(webgpuBackend, /sign\(s\)\s*\*\s*s\s*\*\s*s\s*\*\s*ocean\.p\[6\]\.y\s*\+\s*ocean\.p\[6\]\.x/);
});

