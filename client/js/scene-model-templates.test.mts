import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

function runtime(): any {
  const context = vm.createContext({ window: {}, console });
  const source = fs.readFileSync(path.join(here, "bootstrap-src", "10-runtime-scene-utils.ts"), "utf8");
  vm.runInContext(source, context, { filename: "10-runtime-scene-utils.ts" });
  return context;
}

// A model after inflation carries the template's fields as its own.
type InflatedModel = {
  id: string;
  template?: string;
  customUniforms?: { tint: number[] };
  shaderLayout?: { slots: number[] };
  attachments?: { name: string; hidden: boolean }[];
};

test("model templates give each model its own copy of the shared fields", () => {
  const api = runtime();
  const scene: { modelTemplates?: Record<string, unknown>; models: InflatedModel[] } = {
    modelTemplates: {
      "mt:a": { customUniforms: { tint: [1, 0, 0, 1] }, shaderLayout: { slots: [1, 2] }, attachments: [{ name: "helmet", hidden: true }] },
    },
    models: [
      { id: "one", template: "mt:a" },
      { id: "two", template: "mt:a" },
      { id: "own", template: "mt:a", customUniforms: { tint: [0, 1, 0, 1] } },
      { id: "plain" },
      { id: "lost", template: "mt:missing" },
    ],
  };
  api.inflateSceneModelTemplates(scene);
  assert.equal("modelTemplates" in scene, false);
  for (const m of scene.models) assert.equal("template" in m, false);
  assert.equal(JSON.stringify(scene.models[0].attachments), JSON.stringify([{ name: "helmet", hidden: true }]));
  assert.equal(JSON.stringify(scene.models[0].shaderLayout), JSON.stringify({ slots: [1, 2] }));
  assert.equal(JSON.stringify(scene.models[2].customUniforms), JSON.stringify({ tint: [0, 1, 0, 1] }));
  assert.equal("attachments" in scene.models[3], false);
  assert.equal("attachments" in scene.models[4], false);
  scene.models[0].attachments![0].hidden = false;
  assert.equal(scene.models[1].attachments![0].hidden, true);
});

test("the manifest loader inflates model templates in every engine entry", () => {
  const api = runtime();
  const manifest = {
    engines: [{ props: { scene: { modelTemplates: { x: { attachments: [{ name: "a" }] } }, models: [{ template: "x" }] } } }],
  };
  api.inflateManifestShaderLibs(manifest, { publish: false });
  assert.equal(JSON.stringify(manifest.engines[0].props.scene.models), JSON.stringify([{ attachments: [{ name: "a" }] }]));
});
