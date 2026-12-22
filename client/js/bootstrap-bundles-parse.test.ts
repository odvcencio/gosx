// Every bootstrap bundle must parse as a classic script: one syntax error here
// otherwise fails every test that loads the bundle.
const test = require("node:test");
const vm = require("node:vm");
const harness = require("./runtime-test-harness.ts");
const { readBuilt } = require("./built-runtime.ts");
const manifest = require("./bootstrap-src/chunks.json");

const names: string[] = manifest.chunks
  .map((chunk: { name: string }) => chunk.name)
  .filter((name: string) => name.startsWith("bootstrap"));

test("built bootstrap bundles parse as classic scripts", () => {
  for (const name of names) new vm.Script(readBuilt(name), { filename: name });
});

// Renderer tests build these from the checked-out sources instead.
test("bootstrap bundles built from source parse as classic scripts", () => {
  for (const name of ["scene3d", "scene3d-webgl", "scene3d-webgpu"]) {
    new vm.Script(harness.freshFeatureBundleSource(name), { filename: "bootstrap-feature-" + name + ".js" });
  }
});
