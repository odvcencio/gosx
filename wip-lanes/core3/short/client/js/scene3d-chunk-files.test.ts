"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const { transpileScene3DSource } = require("./scene3d-test-source.ts");

const source = transpileScene3DSource("../runtime/scene3d/script-loader.ts");

function resolver(dataset: Record<string, string>) {
  const context = vm.createContext({
    window: {},
    document: { querySelector: () => ({ dataset }) },
  });
  vm.runInContext(source, context);
  return (key: string) => context.resolveSceneSubFeatureURL(key, "fallback");
}

test("a listed chunk resolves to the shared start of the addresses and its file", () => {
  const resolve = resolver({
    gosxScene3dFilesUrl: "/base/gosx/assets/runtime/bootstrap-feature-scene3d-,webgpu-post.ab.js,webgpu.cd.js,xr-session.js,ocean-fft.ef.js",
    gosxScene3dTimelineUrl: "/elsewhere/timeline.js",
  });
  const start = "/base/gosx/assets/runtime/bootstrap-feature-scene3d-";
  assert.equal(resolve("gosxScene3dWebgpuUrl"), start + "webgpu.cd.js");
  assert.equal(resolve("gosxScene3dWebgpuPostUrl"), start + "webgpu-post.ab.js");
  assert.equal(resolve("gosxScene3dXrSessionUrl"), start + "xr-session.js");
  assert.equal(resolve("gosxScene3dOceanFftUrl"), start + "ocean-fft.ef.js");
  assert.equal(resolve("gosxScene3dXrUrl"), "fallback");
  assert.equal(resolve("gosxScene3dTimelineUrl"), "/elsewhere/timeline.js");
  assert.equal(resolve("gosxScene3dWebgpuIntegrity"), "fallback");
});
