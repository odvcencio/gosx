import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

// S3D-47: Go-authored point lights (castShadow/shadowSize/shadowBias/
// shadowSoftness) plan into a six-face cube atlas on WebGPU, and the
// aggregate maxPixels budget is a hard ceiling: when minimum tile sizes
// still exceed it, the lowest-priority requests are dropped.

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const atlasSource = ["client/js/bootstrap-src/15a2-scene-shadow-atlas-plan.ts", "client/runtime/scene3d/webgpu-shadow-atlas.ts"]
  .map((name) => fs.readFileSync(path.join(repoRoot, name), "utf8"))
  .join("\n");
// Same transpile the shared runtime harness uses (runtime-source.ts):
// erase the runtime TypeScript types, then evaluate the plain script.
const ts = createRequire(path.join(repoRoot, "client/runtime/package.json"))("typescript") as any;
const transpiled = ts.transpileModule(atlasSource, {
  fileName: "webgpu-shadow-atlas.ts",
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText as string;

function sceneNumber(value: any, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Column-major 4x4 multiply: out = a * b.
function sceneMat4MultiplyInto(out: Float32Array, a: Float32Array, b: Float32Array) {
  const left = Array.from(a);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        left[row] * b[col * 4] +
        left[4 + row] * b[col * 4 + 1] +
        left[8 + row] * b[col * 4 + 2] +
        left[12 + row] * b[col * 4 + 3];
    }
  }
  return out;
}

const context = vm.createContext({
  window: {},
  console,
  sceneNumber,
  sceneMat4MultiplyInto,
  sceneWebGPUShadowCascadeCount: () => 1,
  sceneShadowLightSpaceMatrix: () => null,
  sceneWebGPUShadowDepthMatrix: (m: any) => m,
  wgpuFitShadowSlot: () => {},
});
vm.runInContext(
  transpiled + "\n;globalThis.__gosxPointAtlasTest = { wgpuPlanShadowAtlas, wgpuCollectShadowRequests };\n",
  context,
  { filename: "webgpu-shadow-atlas.ts" },
);
const { wgpuPlanShadowAtlas, wgpuCollectShadowRequests } = (context as any).__gosxPointAtlasTest;

function identityView(): Float32Array {
  return new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
}

function pointLight(id: string, x: number, intensity: number, shadowSize = 128): any {
  return {
    id,
    kind: "point",
    castShadow: true,
    x,
    y: 0,
    z: 0,
    range: 20,
    intensity,
    shadowSize,
    shadowBias: 0.004,
    shadowSoftness: 0.5,
  };
}

test("point light plans six cube-face atlas tiles", () => {
  const lights = [pointLight("lamp", 1, 2, 256)];
  lights[0].y = 2;
  lights[0].z = 3;
  const camera = { x: 6, y: 4, z: 8, far: 120 };

  const plan = wgpuPlanShadowAtlas(lights, camera, identityView(), null, 1, 2048, 1048576);

  assert.equal(plan.atlasSize, 2048);
  assert.equal(plan.lights.length, 1, "one point light should be allocated");
  const light = plan.lights[0];
  assert.equal(light.kind, "point");
  assert.equal(light.kindCode, 2, "six-face cube point light kind code");
  assert.equal(light.tileCount, 6, "point light needs six cube faces");
  assert.equal(light.x, 1);
  assert.equal(light.y, 2);
  assert.equal(light.z, 3);
  assert.equal(plan.tiles.length, 6);
  for (const tile of plan.tiles) {
    assert.equal(tile.kind, "point");
    assert.equal(tile.size, 256);
    assert.equal(tile.bias, 0.004);
    assert.equal(tile.softness, 0.5);
    assert.equal(tile.matrix.length, 16);
  }
});

test("maxPixels budget drops lowest-priority requests at minimum tile size", () => {
  const camera = { x: 0, y: 0, z: 0, far: 100 };
  const lights = [
    pointLight("near", 1, 2),
    pointLight("mid", 10, 1),
    pointLight("far", 20, 1),
  ];
  // One minimum-size point light: 6 faces * 128 * 128.
  const oneLightArea = 6 * 128 * 128;

  const requests = wgpuCollectShadowRequests(lights, camera, oneLightArea, 2048);
  const area = requests.reduce((s: number, r: any) => s + r.tileCount * r.tileSize * r.tileSize, 0);
  assert.ok(area <= oneLightArea, `aggregate area ${area} must not exceed budget ${oneLightArea}`);
  assert.equal(requests.length, 1, "only the highest-priority light fits the budget");
  assert.equal(requests[0].light.id, "near");
  assert.equal(requests[0].tileSize, 128);

  const plan = wgpuPlanShadowAtlas(lights, camera, identityView(), null, 1, 2048, oneLightArea);
  assert.equal(plan.lights.length, 1);
  assert.equal(plan.tiles.length, 6);

  // A budget below one minimum-size light drops every request.
  assert.equal(wgpuCollectShadowRequests(lights, camera, 1, 2048).length, 0);

  // Oversized requests shrink first; dropping happens only once every
  // tile is already at the minimum and the area still exceeds budget.
  const big = [pointLight("near", 1, 2, 512), pointLight("far", 20, 1, 512)];
  const shrunk = wgpuCollectShadowRequests(big, camera, oneLightArea, 2048);
  assert.equal(shrunk.length, 1);
  assert.equal(shrunk[0].light.id, "near");
  assert.equal(shrunk[0].tileSize, 128, "tiles shrink to the minimum before anything is dropped");
});

test("flat and nested scene props preserve point atlas sizing and budget", () => {
  const harness = createRequire(import.meta.url)("./runtime-test-harness.ts");
  const { context } = harness.createContext({});
  harness.runScript(harness.bootstrapRuntimeSource, context, "bootstrap-runtime.js");
  harness.runScript(harness.freshFeatureBundleSource("scene3d"), context, "bootstrap-feature-scene3d.js");
  const props = { shadowAtlas: true, shadowAtlasSize: 512, shadowMaxPixels: 1024, shadowAtlasMaxPixels: 262144 };
  const api = context.__gosx_scene3d_api;
  for (const input of [props, { scene: props }]) {
    const state = api.createSceneState(input, { tier: "full" });
    for (const [field, expected] of Object.entries(props)) assert.equal(state[field], expected, field);
  }
  const state = api.createSceneState({ ...props, scene: { shadowAtlas: false, shadowAtlasSize: 0 } }, { tier: "full" });
  assert.equal(state.shadowAtlas, false);
  assert.equal(state.shadowAtlasSize, 0);
  assert.equal(state.shadowAtlasMaxPixels, 262144);
});
