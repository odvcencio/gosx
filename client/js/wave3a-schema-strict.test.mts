import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

type StrictValidator = (ir: object, options: { strict: boolean }) => { valid: boolean; diagnostics: { code: string }[] };

function loadStrictValidator(): StrictValidator {
  const source = fs.readFileSync(path.join(import.meta.dirname, "bootstrap-src", "15-scene-ir-schema-strict.ts"), "utf8");
  const sandbox: Record<string, unknown> = { globalThis: null, window: null, Object, Array, Number, String, Uint8Array, isFinite };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  vm.runInContext(source, context, { filename: "15-scene-ir-schema-strict.ts" });
  return context.__gosx_validate_scene_ir_strict;
}

test("strict JS validator validates computeGraphs, gpuDriven with instancedGLBMeshes, environment probes, and taa.upscale", () => {
  const validate = loadStrictValidator();

  const valid = validate({
    instancedGLBMeshes: [{ id: "batch", src: "tree.glb", instances: [{ id: "inst-1" }] }],
    gpuDriven: { occlusion: true, shadowCulling: false },
    environment: {
      clusteredLighting: true,
      probes: [{ id: "probe-a", blendDistance: 0.5 }],
    },
    postEffects: [{ kind: "taa", upscale: true }],
    computeGraphs: [{
      id: "sim",
      module: { version: 1, kernels: { k: {} }, graphs: { g: {} } },
    }],
  }, { strict: true });

  assert.equal(valid.valid, true, JSON.stringify(valid.diagnostics));
  assert.equal(valid.diagnostics.some((d) => d.code === "scene.gpu_driven.no_instanced_meshes"), false);

  const invalid = validate({
    gpuDriven: { occlusion: "yes", extraFlag: true },
    environment: {
      clusteredLighting: "yes",
      probes: [{ id: "", blendDistance: -1 }],
    },
    postEffects: [{ kind: "taa", upscale: "yes" }],
    computeGraphs: [
      { id: "cg-1" },
      { id: "cg-2", enabled: false },
    ],
  }, { strict: true });

  const codes = new Set(invalid.diagnostics.map((d) => d.code));
  for (const want of [
    "scene.gpu_driven.invalid_flag",
    "scene.gpu_driven.unknown_field",
    "scene.gpu_driven.no_instanced_meshes",
    "scene.environment.invalid_clustered_lighting",
    "scene.environment.probe_invalid",
    "scene.postfx.invalid_upscale",
    "scene.compute_graph.module_missing",
  ]) {
    assert.ok(codes.has(want), `expected diagnostic ${want}, got ${[...codes].join(", ")}`);
  }
});
