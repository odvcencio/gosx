import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createBoardWebGPUHarness } = require("./runtime-test-harness.ts");

// Written from scene.EnvironmentIR by scene/environment_browser_fields_test.go.
const fields: Record<string, string> = JSON.parse(
  readFileSync(new URL("./testdata/environment-ir-fields.json", import.meta.url), "utf8"),
);

const samples: Record<string, unknown> = { string: "#123456", number: 0.5, bool: true, array: [{ id: "a" }], object: { enabled: true } };
// Fields the normalizer stores under another name, or validates by shape.
const renamed: Record<string, string> = { transition: "_transition", inState: "_inState", outState: "_outState", live: "_live" };
const shaped: Record<string, unknown> = {
  ibl: { source: "studio.hdr" },
  sky: { mode: "physical" }, transition: { in: { duration: 250 } }, live: ["sky"],
};

test("every Go environment field survives browser normalization", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const raw: Record<string, unknown> = {};
  for (const [name, kind] of Object.entries(fields)) raw[name] = name in shaped ? shaped[name] : samples[kind];
  // No EnvironmentIR field carries these, but authored environments do and
  // the renderer and its chunk loader read them.
  for (const name of ["optics", "swRaster", "radianceCascades"]) raw[name] = { enabled: true };
  const first = api.normalizeSceneEnvironment(raw, null);
  // Updates and lighting resolution normalize an already normalized record.
  const again = api.normalizeSceneEnvironment({}, first);
  for (const env of [first, again]) {
    const dropped = Object.keys(raw).filter((name) => {
      const value = env[renamed[name] ?? name];
      return value === undefined || value === null || value === "" || value === false;
    });
    assert.deepEqual(dropped, []);
  }
});

test("enabling only an optional feature keeps the default light and changes the environment hash", async () => {
  const h = await createBoardWebGPUHarness({ fresh: true });
  const api = h.env.context.__gosx_scene3d_api;
  const plain = api.normalizeSceneEnvironment({}, null);
  for (const name of ["swRaster", "radianceCascades", "foliage", "waterWakes", "optics", "studioIBL", "planarReflector", "selenaEffect", "selenaPostChain", "frameGraph"]) {
    const env = api.normalizeSceneEnvironment({ [name]: { enabled: true } }, null);
    // Effects are not lights; scene3d-selena-review.test.mts checks the default light stays.
    assert.equal(env.specified, false, name);
    assert.notEqual(env._envHash, plain._envHash, name);
  }
});
