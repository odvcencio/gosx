import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import {
  generateWebGLClusteredLightingGLSL,
  prepareWebGLLighting,
  type WebGLClusterLight,
} from "../runtime/scene3d/webgl-clustered-lights.mts";

const require = createRequire(import.meta.url);
const ts = require("../runtime/node_modules/typescript");
const materialSource = readFileSync(new URL("../runtime/scene3d/webgl-material.ts", import.meta.url), "utf8");
const materialJS = ts.transpileModule(materialSource, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const materialContext: any = {};
vm.runInNewContext(materialJS, materialContext);
const evalMaterial = (expression: string) => vm.runInNewContext(expression, materialContext);

function light(index: number, extra: Partial<WebGLClusterLight> = {}): WebGLClusterLight {
  return {
    position: [index, 1, 2], color: [1, 0.5, 0.25], range: 10, intensity: index + 1,
    ...extra,
  };
}

test("WebGL material clustered-light GLSL stays byte-synchronized with the packed-light shader helper", () => {
  const canonical = generateWebGLClusteredLightingGLSL();
  assert.equal(evalMaterial("gosxWebGLClusteredLightingGLSL()"), canonical);
  assert.match(canonical, /u_sceneLightData/);
  assert.match(canonical, /sceneClusterLightIndex/);

  const shader = "#version 300 es\nprecision highp float;\nout vec4 color;\nvoid main(){ color=vec4(1.0); }";
  const injected = evalMaterial("gosxWebGLClusteredLightingGLSL(" + JSON.stringify(shader) + ")") as string;
  assert.ok(injected.startsWith("#version 300 es\n"));
  assert.ok(injected.indexOf("uniform highp sampler2D u_sceneLightData;") > injected.indexOf("#version 300 es"));
  assert.ok(injected.includes("void main(){ color=vec4(1.0); }"));
});

test("lighting selector preserves the legacy eight-light path and gates larger scenes by WebGL capabilities", () => {
  const lights = Array.from({ length: 10 }, (_, index) => light(index));
  materialContext.__lights = lights;
  const shadowLights = lights.map((entry, index) => index === 2 ? light(index, { castsShadow: true, shadowPriority: 1 }) :
    index === 7 ? light(index, { castsShadow: true, shadowPriority: 9 }) : entry);
  materialContext.__lights = shadowLights;
  const legacy = evalMaterial("gosxSelectWebGLLightingMode(globalThis.__lights, { webgl2: false, rgba32f: false })") as any;
  assert.equal(legacy.mode, "legacy");
  assert.equal(legacy.lights.length, 8);
  assert.deepEqual(Array.from(legacy.lights, (entry: WebGLClusterLight) => entry.position[0]), [7, 2, 0, 1, 3, 4, 5, 6]);

  materialContext.__lights = lights.slice(0, 8);
  const eight = evalMaterial("gosxSelectWebGLLightingMode(globalThis.__lights, { webgl2: true, rgba32f: true })") as any;
  assert.equal(eight.mode, "legacy");
  assert.deepEqual(Array.from(eight.lights), lights.slice(0, 8));

  materialContext.__lights = shadowLights;
  const clustered = evalMaterial("gosxSelectWebGLLightingMode(globalThis.__lights, { webgl2: true, rgba32f: true })") as any;
  assert.equal(clustered.mode, "clustered");
  assert.equal(clustered.lightTextureFormat, "RGBA32F");
  assert.equal(clustered.lights.length, lights.length);
  assert.deepEqual(Array.from(clustered.lights, (entry: WebGLClusterLight) => entry.position[0]), [7, 2, 0, 1, 3, 4, 5, 6, 8, 9]);
  assert.deepEqual(Array.from(clustered.clusterShadowSlots), [0, 1, -1, -1, -1, -1, -1, -1, -1, -1]);
  assert.equal(evalMaterial("gosxSelectWebGLLightingMode(globalThis.__lights, { webgl2: true, rgba32f: true }, true)").mode, "legacy");

  const packed = prepareWebGLLighting(lights, { grid: [1, 1, 1], bounds: { min: [-1, -1, -1], max: [20, 20, 20] } });
  assert.equal(packed.mode, "clustered");
  if (packed.mode === "clustered") {
    assert.equal(packed.packed.lightTextureWidth, 4);
    assert.equal(packed.packed.lightTextureHeight, lights.length);
  }
});

test("cluster capability selector agrees with a forced legacy fallback", () => {
  const lights = Array.from({ length: 12 }, (_, index) => light(index));
  materialContext.__lights = lights;
  const selection = evalMaterial("gosxSelectWebGLLightingMode(globalThis.__lights, { webgl2: false })") as any;
  assert.equal(selection.mode, "legacy");
  assert.equal(selection.lights.length, 8);
  const prepared = prepareWebGLLighting(lights, { forceLegacy: true });
  assert.equal(prepared.mode, "legacy");
  if (prepared.mode === "legacy") assert.equal(prepared.lights.length, 8);
});
