const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../../island/scene_backend_preload.ts"), "utf8");

function hintsFor(gpu: object | undefined, dataset: Record<string, string>) {
  const requests: HTMLLinkElement[] = [];
  class HTMLScriptElement {
    nonce = "test-nonce";
    dataset = dataset;
  }
  vm.runInNewContext(source, {
    HTMLScriptElement,
    navigator: { gpu },
    document: {
      currentScript: new HTMLScriptElement(),
      createElement(tag: string) {
        assert.equal(tag, "link");
        return {};
      },
      head: { append(link: HTMLLinkElement) { requests.push(link); } },
    },
  });
  return requests;
}

test("the Scene3D head hint starts one backend fetch without requesting an adapter", () => {
  const gpu = { requestAdapter() { assert.fail("adapter selection belongs to the main probe"); } };
  const dataset = { gosxScene3dWebgpuUrl: "/gpu.js", gosxScene3dWebglUrl: "/gl.js" };
  assert.deepEqual(hintsFor(gpu, dataset), [{
    rel: "preload", as: "script", crossOrigin: "anonymous",
    referrerPolicy: "no-referrer", href: "/gpu.js", nonce: "test-nonce",
  }]);
  assert.deepEqual(hintsFor(undefined, dataset).map(link => link.href), ["/gl.js"]);
  assert.deepEqual(hintsFor(gpu, { ...dataset, gosxScene3dWebgpuUrl: "" }), []);
});
