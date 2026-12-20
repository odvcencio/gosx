import test from "node:test";
import assert from "node:assert/strict";
import {
  clusterWebGLLights,
  createLegacyWebGLLightFallback,
  generateWebGLClusteredLightingGLSL,
  packWebGLClusteredLights,
  prepareWebGLLighting,
  unpackWebGLClusterIndices,
  unpackWebGLLights,
  type WebGLClusterLight,
} from "../runtime/scene3d/webgl-clustered-lights.mts";

function makeLight(index: number, extra: Partial<WebGLClusterLight> = {}): WebGLClusterLight {
  return {
    position: [5 + index * 0.01, 5, 5],
    color: [index / 10, 0.5, 1],
    range: 5,
    intensity: index + 1,
    type: index % 2 ? "spot" : "point",
    direction: [0, -1, 0],
    innerCone: 0.2,
    outerCone: 0.6,
    ...extra,
  };
}

const options = { grid: [2, 2, 2] as const, bounds: { min: [0, 0, 0] as const, max: [10, 10, 10] as const } };

test("clustered path assigns more than the legacy eight lights", () => {
  const input = Array.from({ length: 12 }, (_, index) => makeLight(index));
  const clustered = clusterWebGLLights(input, options);
  assert.equal(clustered.lights.length, 12);
  assert.equal(clustered.sourceIndices.length, 12);
  assert.ok(clustered.clusters.every((indices) => indices.length === 12));
  assert.equal(prepareWebGLLighting(input, options).mode, "clustered");
  assert.equal(createLegacyWebGLLightFallback(input).length, 8);
});

test("shadow slots prioritize high-priority shadow casters", () => {
  const input = Array.from({ length: 10 }, (_, index) => makeLight(index));
  input[2] = makeLight(2, { castsShadow: true, shadowPriority: 1 });
  input[5] = makeLight(5, { castsShadow: true, shadowPriority: 9 });
  input[8] = makeLight(8, { castsShadow: true, shadowPriority: 5 });
  const clustered = clusterWebGLLights(input, { ...options, maxLights: 9, maxShadowLights: 2 });
  assert.deepEqual(clustered.sourceIndices.slice(0, 3), [5, 8, 2]);
  assert.deepEqual(clustered.shadowSlots.slice(0, 3), [0, 1, -1]);
  const packed = packWebGLClusteredLights(clustered);
  assert.equal(packed.shadowCount, 2);
  assert.equal(packed.lightData[14], 0);
  assert.equal(packed.lightData[30], 1);
  assert.equal(packed.lightData[46], -1);
});

test("overflow truncates per-cell lists without emitting invalid packed indices", () => {
  const clustered = clusterWebGLLights(Array.from({ length: 5 }, (_, index) => makeLight(index)), {
    ...options, maxLightsPerCluster: 2,
  });
  assert.ok(clustered.overflowCount > 0);
  assert.equal(clustered.overflowClusters.length, 8);
  const packed = packWebGLClusteredLights(clustered);
  for (let cell = 0; cell < packed.clusterCount; cell++) {
    const indices = unpackWebGLClusterIndices(packed, cell);
    assert.ok(indices.length <= 2);
    assert.ok(indices.every((index) => index >= 0 && index < packed.lightCount));
  }
  assert.deepEqual(unpackWebGLClusterIndices(packed, -1), []);
  const globallyCapped = clusterWebGLLights(Array.from({ length: 5 }, (_, index) => makeLight(index)), {
    ...options, maxClusterReferences: 3,
  });
  assert.equal(globallyCapped.clusters.flat().length, 3);
  assert.ok(globallyCapped.droppedLightCount > 0);
});

test("RGBA32F light and cluster packing round-trips records and cell references", () => {
  const input = [
    makeLight(0, { castsShadow: true, shadowPriority: 4 }),
    makeLight(1, { type: "directional", range: 0, castsShadow: true, shadowPriority: 1 }),
    makeLight(2),
  ];
  const clustered = clusterWebGLLights(input, { ...options, maxShadowLights: 2 });
  const packed = packWebGLClusteredLights(clustered);
  const decoded = unpackWebGLLights(packed);
  assert.equal(packed.lightTextureWidth, 4);
  assert.equal(packed.lightTextureHeight, 3);
  for (let axis = 0; axis < 3; axis++) {
    assert.ok(Math.abs(decoded[1].position[axis] - clustered.lights[1].position[axis]) < 1e-6);
  }
  assert.deepEqual(decoded.map((light) => light.type), clustered.lights.map((light) => light.type));
  assert.deepEqual(decoded.map((light) => light.castsShadow), [true, true, false]);
  assert.deepEqual(unpackWebGLClusterIndices(packed, 0), clustered.clusters[0]);
  assert.deepEqual(unpackWebGLClusterIndices(packed, 7), clustered.clusters[7]);
});

test("GLSL ES 3 helpers and automatic legacy capability fallback are provided", () => {
  const glsl = generateWebGLClusteredLightingGLSL();
  assert.match(glsl, /#version 300 es/);
  assert.match(glsl, /texelFetch/);
  assert.match(glsl, /sceneClusterLightIndex/);
  const input = Array.from({ length: 11 }, (_, index) => makeLight(index));
  const fallback = prepareWebGLLighting(input, { ...options, capabilities: { webgl2: false } });
  assert.equal(fallback.mode, "legacy");
  if (fallback.mode === "legacy") assert.equal(fallback.lights.length, 8);
});
