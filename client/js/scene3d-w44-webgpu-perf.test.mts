import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

interface RendererSourceSetModule {
  readSceneRendererBackendSrc(backend: "webgpu"): string;
}

const requireFromHere = createRequire(import.meta.url);
const { readSceneRendererBackendSrc } = requireFromHere("./scene3d-renderer-source-set.ts") as RendererSourceSetModule;
let source = "";
let sourceUnavailable: false | string = false;
try {
  source = readSceneRendererBackendSrc("webgpu");
} catch (error: unknown) {
  if (error instanceof Error && error.message.includes("Cannot find module '../runtime/node_modules/typescript'")) {
    sourceUnavailable = "renderer source-set tests need the runtime TypeScript dev dependency";
  } else {
    throw error;
  }
}

function declaration(name: string): string {
  const start = source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing function ${name}`);
  const end = source.indexOf("\n  }", start);
  assert.ok(end > start, `missing end of function ${name}`);
  return source.slice(start, end + 4);
}

function evaluate(sourceText: string, globals: Record<string, unknown> = {}): ReturnType<typeof vm.createContext> {
  const context = vm.createContext(globals);
  vm.runInContext(sourceText.replace(/: any/g, ""), context);
  return context;
}

test("cloud fragment draws the clouds once, along one temporally jittered ray", { skip: sourceUnavailable }, () => {
  const start = source.indexOf("const SCENE_CLOUD_SHADER_WGSL = [");
  const end = source.indexOf("const SCENE_CLOUD_TEMPORAL_WGSL = [", start);
  assert.ok(start >= 0 && end > start, "cloud shader source must be present in the registered WebGPU sources");
  const shader = source.slice(start, end);
  assert.equal((shader.match(/gosx\w*Cloud\w*\(/g) ?? []).length, 1);
  assert.match(shader, /historyWeight=clamp\(cloud\.p\[6\]\.w,0\.0,1\.0\); let jitterScale=select\(0\.0,1\.0,historyWeight>0\.0\)/);
  assert.match(shader, /let ndc=in\.ndc\+cloud\.p\[6\]\.yz\*fwidth\(in\.ndc\)\*jitterScale/);
  assert.doesNotMatch(shader, /jitterVolume|jitterRay/);
});

test("authored points uniform placeholder reuses drawState scratch storage", { skip: sourceUnavailable }, () => {
  const cached: unknown[] = [];
  const context = evaluate(declaration("ensurePointsAuthoredUserUniformBuffer"), {
    Float32Array,
    GPUBufferUsage: { UNIFORM: 1, COPY_DST: 2 },
    sceneSelenaUniformData: () => null,
    wgpuCachedTrackedBuffer: (...args: unknown[]) => {
      cached.push(args[4]);
      return args[4];
    },
  }) as unknown as {
    ensurePointsAuthoredUserUniformBuffer: (...args: unknown[]) => unknown;
  };
  const drawState: Record<string, unknown> = { selenaState: { frame: 1 }, meshState: {} };
  const first = context.ensurePointsAuthoredUserUniformBuffer(drawState, {}, {}, "first", null, null);
  const second = context.ensurePointsAuthoredUserUniformBuffer(drawState, {}, {}, "second", null, null);
  assert.ok(first instanceof Float32Array);
  assert.equal(first, second);
  assert.equal(drawState.pointsAuthoredUniformScratch, first);
  assert.equal(cached[0], cached[1]);
});

test("ocean and shared environment contexts are only built for active features", { skip: sourceUnavailable }, () => {
  const renderStart = source.indexOf("function render(");
  const renderEnd = source.indexOf("function createSceneWebGPURenderer", renderStart);
  assert.ok(renderStart >= 0 && renderEnd > renderStart);
  const render = source.slice(renderStart, renderEnd);
  assert.match(render, /oceanOpts = wgpuBuildOceanOpts\(/);
  assert.match(render, /wgpuDrawActiveEnv\(/);
  assert.match(render, /wgpuOceanStep\(/);
  const oceanHelper = declaration("wgpuBuildOceanOpts");
  assert.match(oceanHelper, /if \(!b\.environment\?\.ocean\) \{[^}]*return null; \}/);
  const envHelper = declaration("wgpuDrawActiveEnv");
  assert.match(envHelper, /t = Boolean\(b\.environment\?\.terrain && window\.__gosx_scene3d_terrain_api\)/);
  assert.match(envHelper, /if \(!t && !c\) return;/);
  assert.match(envHelper, /if \(t\) wgpuDrawTerrain/);
  assert.match(envHelper, /if \(c\) c\.webgpu/);
});

test("static bundle eligibility permits independently drawn labels and lines", { skip: sourceUnavailable }, () => {
  const context = evaluate(declaration("sceneWebGPUBundleIneligibleReason")) as unknown as {
    sceneWebGPUBundleIneligibleReason(flags: Record<string, boolean>): string;
  };
  const eligible = {
    disabled: false,
    gpuDrivenSplit: false,
    hasWater: false,
    hasPoints: false,
    hasSurfaces: false,
    hasDynamicMeshes: false,
    hasBundleableDraws: true,
  };
  for (const flag of ["hasLabels", "hasWorldLines", "hasScreenLines"]) {
    assert.equal(context.sceneWebGPUBundleIneligibleReason({ ...eligible, [flag]: true }), "", `${flag} should not block static bundle replay`);
  }
  assert.equal(context.sceneWebGPUBundleIneligibleReason({ ...eligible, hasLabels: true, hasWorldLines: true, hasScreenLines: true }), "");

  const renderStart = source.indexOf("function render(");
  const renderEnd = source.indexOf("function createSceneWebGPURenderer", renderStart);
  const render = source.slice(renderStart, renderEnd);
  const bundleExecution = render.indexOf("mainPass.executeBundles([s.webGPUBundleCache.bundle()]);");
  const worldLinesAfterBundle = render.indexOf('drawSurfacesAndLines("opaque")', bundleExecution);
  const labelsAfterBundle = render.indexOf("drawBoardLabels(drawState", worldLinesAfterBundle);
  const screenLinesAfterBundle = render.indexOf("drawScreenLines(drawState", labelsAfterBundle);
  assert.ok(bundleExecution >= 0 && bundleExecution < worldLinesAfterBundle);
  assert.ok(worldLinesAfterBundle < labelsAfterBundle && labelsAfterBundle < screenLinesAfterBundle);
  assert.match(render, /drawSurfacesAndLines\("opaque"\)/);
  assert.match(render, /drawSurfacesAndLines\("alpha"\)/);
  assert.match(render, /drawSurfacesAndLines\("additive"\)/);
});
