const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../../island/scene_backend_preload.ts"), "utf8");

type Device = { media?: string[]; connection?: object; deviceMemory?: number; hardwareConcurrency?: number; prefers?: boolean };

function hintsFor(gpu: object | undefined, dataset: Record<string, string>, device: Device = {}) {
  const requests: Record<string, string>[] = [];
  vm.runInNewContext(source, {
    navigator: { gpu, connection: device.connection, deviceMemory: device.deviceMemory, hardwareConcurrency: device.hardwareConcurrency },
    matchMedia: (query: string) => ({ matches: (device.media || ["(pointer:fine)"]).includes(query) }),
    document: {
      currentScript: { nonce: "test-nonce", dataset: device.prefers ? { webgpu: "prefer" } : {} },
      // The hint reads the chunk URLs from the script tag before it.
      scripts: [{ dataset: {} }, { dataset }],
      createElement(tag: string) {
        assert.equal(tag, "link");
        return {};
      },
      head: { append(link: Record<string, string>) { requests.push({ ...link }); } },
    },
  });
  return requests;
}

test("the Scene3D head hint starts one backend fetch without requesting an adapter", () => {
  const gpu = { requestAdapter() { assert.fail("adapter selection belongs to the main probe"); } };
  const dataset = { gosxScene3dWebgpuUrl: "/gpu.js", gosxScene3dWebglUrl: "/gl.js", gosxScene3dWebgpuIntegrity: "sha256-gpu" };
  assert.deepEqual(hintsFor(gpu, dataset), [{
    rel: "preload", as: "script", crossOrigin: "anonymous",
    referrerPolicy: "no-referrer", href: "/gpu.js", integrity: "sha256-gpu", nonce: "test-nonce",
  }]);
  assert.deepEqual(hintsFor(undefined, dataset).map(link => [link.href, link.integrity]), [["/gl.js", ""]]);
  assert.deepEqual(hintsFor(gpu, { ...dataset, gosxScene3dWebgpuUrl: "" }), []);
});

test("the hint never downloads a WebGPU renderer the mount would not choose", () => {
  const gpu = { requestAdapter() {} };
  const dataset = { gosxScene3dWebgpuUrl: "/gpu.js", gosxScene3dWebglUrl: "/gl.js" };
  const touch = ["(any-pointer:coarse)"];
  const href = (device: Device) => hintsFor(gpu, dataset, device).map(link => link.href);
  // iPhone and iPad report no device memory.
  assert.deepEqual(href({ media: touch, hardwareConcurrency: 6 }), ["/gl.js"]);
  assert.deepEqual(href({ media: touch, deviceMemory: 4, hardwareConcurrency: 4 }), ["/gl.js"]);
  assert.deepEqual(href({ connection: { saveData: true }, deviceMemory: 8 }), ["/gl.js"]);
  assert.deepEqual(href({ media: ["(pointer:fine)", "(prefers-reduced-data:reduce)"] }), ["/gl.js"]);
  assert.deepEqual(href({ media: touch, deviceMemory: 8, hardwareConcurrency: 8 }), ["/gpu.js"]);
  assert.deepEqual(href({ media: ["(pointer:fine)", "(any-pointer:coarse)"] }), ["/gpu.js"], "a touch laptop");
  // A scene that asks for WebGPU gets it on every device.
  assert.deepEqual(href({ media: touch, prefers: true }), ["/gpu.js"]);
});

test("the hint reads a backend chunk from the file list", () => {
  const gpu = { requestAdapter() {} };
  const dataset = {
    gosxScene3dFilesUrl: "/a/bootstrap-feature-scene3d-,webgpu-post.p.js,webgpu.g.js,webgl.l.js",
    gosxScene3dWebgpuIntegrity: "sha256-gpu",
  };
  assert.deepEqual(hintsFor(gpu, dataset).map(link => [link.href, link.integrity]), [["/a/bootstrap-feature-scene3d-webgpu.g.js", "sha256-gpu"]]);
  assert.deepEqual(hintsFor(undefined, dataset).map(link => link.href), ["/a/bootstrap-feature-scene3d-webgl.l.js"]);
  assert.deepEqual(hintsFor(undefined, { gosxScene3dFilesUrl: "/a/bootstrap-feature-scene3d-,input.js" }), []);
});
