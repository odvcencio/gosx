// Regressions from the review of StudioIBL, PlanarReflector and Optics.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";

const runtime = (name: string): string => stripTypeScriptTypes(readFileSync(new URL(`../runtime/scene3d/${name}`, import.meta.url), "utf8"))
  .replace(/^export (?=(async )?(function|const|class))/gm, "")
  .replace(/^export \{[^}]*\};?$/gm, "");

// The renderer chunk's file, run with stand-ins for what the chunk provides.
function lazyScene(globals: Record<string, unknown>): any {
  const context = vm.createContext({ window: {}, console, ...globals });
  vm.runInContext(runtime("webgpu-lazy-feature-scene.ts"), context);
  return context;
}

test("the mirror builds the lean frame group when the pipelines turn lean", () => {
  const groups: (object | null)[][] = [];
  const main = {};
  const uniforms = { _frameUniformF: new Float32Array(40), _frameBindGroupCache: {} as any, _ffg: null, _lfg: null as object | null };
  uniforms._frameBindGroupCache = { view0: {}, view1: {} };
  const pipe = { _lp: false, targetFormat: "rgba16float" };
  const scene = lazyScene({
    createFrameBindGroup: () => main,
    _createFrameBindGroupUncached: (...args: any[]) => ({ lean: Boolean(args[5]) }),
    scenePBRObjectRenderPass: () => "opaque",
    sceneReflectOpaqueList: (list: any[]) => list,
    SCENE_GPU_DRIVEN_INERT_HOST: {},
    drawPBRObjects: () => { groups.push([uniforms._ffg, uniforms._lfg]); },
    drawInstancedMeshes: () => {},
  });
  const renderer = { uniformState: uniforms, pipeState: pipe, gpuRes: { _lfb: {} }, device: {}, drawState: { shadowSlots: [] } };
  const bundle = { meshObjects: [{ id: "ball", vertexCount: 3 }], materials: [] };
  const frameBuffer = {};
  const draw = () => scene.wgpuLazyMirrorScene(renderer, { bundle }).draw({ setBindGroup() {} }, frameBuffer, "floor");
  draw();
  assert.equal(groups.at(-1)![1], null);
  pipe._lp = true; // the last mesh with a specular map went away
  draw();
  assert.ok(groups.at(-1)![1], "lean pipelines need the lean group; null fails validation and ends WebGPU");
});

test("Optics replaces a tone mapping step only when it is enabled or the step asks for its curve", () => {
  const mapped: string[] = [];
  const api = { renderOpticsTonemapFrame(ctx: any) { mapped.push(ctx.config.mapper); return true; }, disposeOpticsTonemap() {} };
  const scene = lazyScene({ wgpuLazyFlag: (v: any) => Boolean(v === true || v?.enabled), wgpuLazyGlobal: () => api });
  const run = (environment: object, effect: object) => {
    const step = scene.wgpuLazyOpticsStep({ device: {} }, environment);
    return step ? step({}, {}, {}, "bgra8unorm", effect) : false;
  };
  assert.equal(run({ toneMapping: "agx" }, { mode: "aces" }), false, "an authored ACES tone map wins over the environment name");
  assert.equal(run({ toneMapping: "agx" }, { mode: "filmic" }), false);
  assert.equal(run({ toneMapping: "agx" }, { agx: true }), true);
  assert.equal(run({ toneMapping: "pbr_neutral" }, { mode: "pbr-neutral" }), true);
  assert.equal(run({ optics: { enabled: true } }, { mode: "aces" }), true, "enabled Optics replaces any curve");
  assert.deepEqual(mapped, ["agx", "pbr-neutral", "agx"]);
});
