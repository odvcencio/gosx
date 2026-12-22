"use strict";
// Grass sways only in the WebGPU renderer, so a static scene with grass must
// stop its frame loop anywhere else.
const test = require("node:test");
const assert = require("node:assert/strict");
const { bootstrapSource, FakeElement, createContext, runScript, flushAsyncWork } = require("./runtime-test-harness.ts");

test("a static scene with foliage stops its loop without WebGPU", async () => {
  const mount = new FakeElement("div", null);
  mount.id = "foliage-root";
  const env = createContext({
    elements: [mount],
    manifest: { engines: [{
      id: "gosx-engine-foliage", component: "GoSXScene3D", kind: "surface", mountId: "foliage-root", jsExport: "GoSXScene3D",
      capabilities: ["canvas", "animation"],
      props: { width: 320, height: 240, autoRotate: false, scene: {
        points: [{ id: "dust", count: 1, positions: [0, 0, 0], sizes: [2], color: "#ffffff" }],
        environment: { foliage: { enabled: true, windStrength: 0.35, windSpeed: 1.2, trampleNodes: ["ball"] } },
      } },
    }] },
  });
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  await flushAsyncWork();
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-loop-reason"), "static");
  assert.equal(mount.getAttribute("data-gosx-scene3d-render-loop"), "stopped");
});
