import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "../..");
const require = createRequire(path.join(ROOT, "client/runtime/package.json"));

interface TypeScriptCompiler {
  ScriptTarget: { ES2022: number };
  ModuleKind: { None: number };
  transpileModule(source: string, options: {
    compilerOptions: { target: number; module: number; skipLibCheck: boolean };
  }): { outputText: string };
}

interface VSMVirtualLight {
  lightId: number;
  viewProj: number[];
}

interface VSMPage {
  physIndex: number;
  dirty: boolean;
  staticDirty: boolean;
  dynamicDirty: boolean;
  staticCached: boolean;
}

interface VSMAllocator {
  requestPage(lightId: number, mip: number, vx: number, vy: number, frameNumber: number): {
    slot: VSMPage;
    hit: boolean;
  };
  markClean(physIndices: number[], isStatic?: boolean): void;
  invalidateAABB(
    aabb: { min: [number, number, number]; max: [number, number, number] },
    lights: VSMVirtualLight[],
    caster?: "static" | "dynamic",
  ): number;
  stats(): Record<string, unknown>;
}

interface VSMAPI {
  createVSMPageAllocator(poolSize: number, virtualPagesPerAxis: number): VSMAllocator;
  resolveVSMShadowLODThreshold(input: {
    light: VSMVirtualLight;
    pageSize?: number;
    virtualPagesPerAxis?: number;
    pixelError?: number;
  }): number;
  WGSL_VSM_MARK_PAGES_CS: string;
  WGSL_VSM_MARK_PAGES_WORKGROUP_CS: string;
  getSubgroupMarkShader(): string;
}

function loadVSMAPI(): VSMAPI {
  const ts = require("typescript") as TypeScriptCompiler;
  const source = fs.readFileSync(path.join(ROOT, "client/runtime/scene3d/vsm-wgpu.ts"), "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, skipLibCheck: true },
  }).outputText;
  const window: Record<string, unknown> = {};
  const context = vm.createContext({ window, Math, Number, Array, Object, Map, Set, WeakMap, Uint32Array, Int32Array });
  vm.runInContext(js, context, { filename: "vsm-wgpu.ts" });
  return window.__gosx_scene3d_vsm_wgpu_api as VSMAPI;
}

function metric(stats: Record<string, unknown>, key: string): number {
  const value = stats[key];
  assert.equal(typeof value, "number", `${key} telemetry is numeric`);
  return value as number;
}

test("static page cache hits persist and dynamic AABBs invalidate only touched pages", () => {
  const api = loadVSMAPI();
  const allocator = api.createVSMPageAllocator(512, 8);
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const lights: VSMVirtualLight[] = [{ lightId: 0, viewProj: identity }];
  const first = allocator.requestPage(0, 0, 4, 4, 1);
  allocator.markClean([first.slot.physIndex], true);

  const reused = allocator.requestPage(0, 0, 4, 4, 2);
  assert.equal(reused.hit, true, "clean static page is reused without raster work");
  const invalidated = allocator.invalidateAABB({ min: [0.01, -0.02, 0.2], max: [0.02, -0.01, 0.3] }, lights);
  assert.equal(invalidated, 1);
  assert.equal(first.slot.staticDirty, false, "dynamic movement preserves the static caster cache");
  assert.equal(first.slot.dynamicDirty, true);
  assert.equal(first.slot.dirty, true);
  assert.equal(allocator.requestPage(0, 0, 4, 4, 3).hit, false);

  const stats = allocator.stats();
  assert.equal(metric(stats, "totalHits"), 1);
  assert.equal(metric(stats, "dynamicInvalidations"), 1);
  assert.equal(metric(stats, "staticInvalidations"), 0);
  assert.equal(metric(stats, "cacheMisses"), 2);
});

test("persistent page cache reports LRU evictions and hit/miss telemetry", () => {
  const api = loadVSMAPI();
  const allocator = api.createVSMPageAllocator(512, 8);
  for (let index = 0; index < 17; index++) {
    allocator.requestPage(0, 0, index % 8, Math.floor(index / 8), index);
  }
  const stats = allocator.stats();
  assert.equal(metric(stats, "totalEvictions"), 1);
  assert.equal(metric(stats, "cacheEvictions"), 1);
  assert.equal(metric(stats, "cacheMisses"), 17);
  assert.equal(metric(stats, "totalAllocations"), 17);
});

test("VSM mark shader selects subgroup-deduplicated and workgroup fallback variants", () => {
  const api = loadVSMAPI();
  const subgroupWGSL = api.getSubgroupMarkShader();
  assert.match(subgroupWGSL, /enable subgroups/);
  assert.match(subgroupWGSL, /subgroupBroadcast/);
  assert.match(subgroupWGSL, /subgroupOr/);
  assert.match(subgroupWGSL, /atomicOr/);
  assert.doesNotMatch(api.WGSL_VSM_MARK_PAGES_WORKGROUP_CS, /enable subgroups/);
  assert.match(api.WGSL_VSM_MARK_PAGES_WORKGROUP_CS, /@compute @workgroup_size\(8, 8, 1\)/);
});

test("shadow cluster DAG LOD threshold is derived from light projection scale", () => {
  const api = loadVSMAPI();
  const threshold = api.resolveVSMShadowLODThreshold({
    light: { lightId: 0, viewProj: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
    virtualPagesPerAxis: 8,
    pageSize: 128,
    pixelError: 1,
  });
  assert.equal(threshold, 2 / (8 * 128));
});
