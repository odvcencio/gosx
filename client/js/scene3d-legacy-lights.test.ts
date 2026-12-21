"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { stripTypeScriptTypes } = require("node:module");

const source = fs.readFileSync(path.join(__dirname, "../runtime/scene3d/webgl.ts"), "utf8");
const start = source.indexOf("function scenePBRUploadLights");
const end = source.indexOf("const scenePBRLegacyLightTypes", start);
assert.ok(start >= 0 && end > start, "legacy-light upload function boundaries exist");
const uploadSource = stripTypeScriptTypes(source.slice(start, end), { mode: "strip" });

function harness() {
  const calls = { lights: [], ambient: 0 };
  const context = vm.createContext({
    scenePBRUploadLegacyLight(...args) { calls.lights.push(args[3]); },
    scenePBRUploadLegacyAmbient() { calls.ambient++; },
    scenePBRUploadLightModel() { return false; },
  });
  vm.runInContext(uploadSource, context);
  return { calls, upload: context.scenePBRUploadLights };
}

test("legacy light uploads skip individual uniforms without lightTypes", () => {
  const { calls, upload } = harness();
  upload({ uniform1i() {} }, {}, [{ kind: "point" }], {}, 1);
  assert.deepEqual(calls.lights, []);
  assert.equal(calls.ambient, 1);
});

test("legacy light uploads submit eight slots when lightTypes exist", () => {
  const { calls, upload } = harness();
  upload({ uniform1i() {} }, { lightTypes: [] }, [{ kind: "point" }], {}, 1);
  assert.deepEqual(calls.lights, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(calls.ambient, 1);
});

test("identical precomputed hashes suppress duplicate light and ambient uploads", () => {
  const { calls, upload } = harness();
  const uniforms = { lightTypes: [] };
  upload({ uniform1i() {} }, uniforms, [], {}, 42);
  upload({ uniform1i() {} }, uniforms, [], {}, 42);
  assert.equal(calls.lights.length, 8);
  assert.equal(calls.ambient, 1);
});
