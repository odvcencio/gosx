"use strict";
// Shared extraction for the Scene3D material-override helpers, which now
// live in the lazy model-hydration factory
// (client/runtime/scene3d/model-hydration.ts) instead of mount-webgl.ts.
// Slices from the SCENE_MATERIAL_OVERRIDE_* const lists through
// sceneApplyMaterialOverride, ending before
// sceneCrowdPrimitiveMaterialEligible, and transpiles the TS annotations
// away before the slice is evaluated in a test VM context.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("node:module").createRequire(path.join(__dirname, "../runtime/package.json"))("typescript");

const START_MARKER = "const SCENE_MATERIAL_OVERRIDE_SOURCE_KEYS";
const END_MARKER = "function sceneCrowdPrimitiveMaterialEligible";

function readModelHydrationSource() {
  return fs.readFileSync(path.join(__dirname, "..", "runtime", "scene3d", "model-hydration.ts"), "utf8");
}

function materialOverrideSource() {
  const source = readModelHydrationSource();
  const start = source.indexOf(START_MARKER);
  if (start < 0) throw new Error("start marker located: " + START_MARKER);
  const end = source.indexOf(END_MARKER, start + START_MARKER.length);
  if (end <= start) throw new Error("end marker located after start: " + END_MARKER);
  return ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
}

function loadMaterialOverride<T extends object>(context: T): T {
  vm.runInContext(materialOverrideSource(), context, { filename: "model-hydration-material-override.js" });
  return context;
}

const shared = module.exports = { materialOverrideSource, loadMaterialOverride, readModelHydrationSource };
export type Exports = typeof shared;
