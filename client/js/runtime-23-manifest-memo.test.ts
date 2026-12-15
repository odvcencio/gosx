"use strict";
// Manifest parse memoization and opt-in text release.
//
// The inline #gosx-manifest JSON can reach hundreds of kilobytes, and before
// memoization the WebGPU probe and the runtime tail each ran their own full
// JSON.parse of it during one boot. The parse now happens once per element,
// the result is published as window.__gosx_manifest for other bundles, and a
// page that sets data-gosx-release on the script tag additionally has the
// JSON text dropped from the DOM after the parse — the string is dead weight
// once the object graph exists.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  bootstrapSource,
  createContext,
  runScript,
  flushAsyncWork,
} = require("./runtime-test-harness.ts");

const MEMO_MANIFEST = {
  runtime: { path: "/runtime.wasm" },
  islands: [
    {
      id: "gosx-island-memo",
      component: "Counter",
      props: { initial: 1 },
      programRef: "/counter.json",
    },
  ],
};

function memoContext() {
  return createContext({
    fetchRoutes: {
      "/runtime.wasm": { bytes: [0, 97, 115, 109] },
      "/counter.json": { text: '{"name":"Counter"}' },
    },
    manifest: MEMO_MANIFEST,
    onAction: () => 1,
  });
}

test("boot publishes the memoized manifest parse as window.__gosx_manifest", async () => {
  const env = memoContext();
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  const memo = env.context.__gosx_manifest;
  assert.ok(memo, "boot must publish the parse");
  assert.equal(memo.element, env.context.document.getElementById("gosx-manifest"));
  assert.equal(memo.value.islands[0].id, "gosx-island-memo");
  // This manifest carries no "label" text, and the flag is captured at parse
  // time so feature selection still works after a text release.
  assert.equal(memo.textHasLabel, false);
});

test("manifest text is retained by default", async () => {
  const env = memoContext();
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  const el = env.context.document.getElementById("gosx-manifest");
  assert.ok(el.textContent.length > 0, "without data-gosx-release the JSON text must stay in the DOM");
});

test("data-gosx-release drops the manifest text after the parse", async () => {
  const env = memoContext();
  const el = env.context.document.getElementById("gosx-manifest");
  el.setAttribute("data-gosx-release", "");
  const originalLength = el.textContent.length;
  assert.ok(originalLength > 0);

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  assert.equal(el.textContent, "", "released text must leave the DOM");
  // The parse must still have succeeded and been published: releasing the
  // text must never cost the boot its manifest.
  const memo = env.context.__gosx_manifest;
  assert.ok(memo && memo.value, "memo survives the release");
  assert.equal(memo.value.islands[0].component, "Counter");

  // The boot must be indistinguishable from a retained boot: same ready flag,
  // same published manifest shape.
  const retained = memoContext();
  runScript(bootstrapSource, retained.context, "bootstrap.js");
  await flushAsyncWork();
  assert.equal(env.context.__gosx.ready, retained.context.__gosx.ready, "release must not change boot outcome");
  assert.deepEqual(
    Object.keys(memo.value).sort(),
    Object.keys(retained.context.__gosx_manifest.value).sort()
  );
});

test("textHasLabel is captured before the text is released", async () => {
  const env = createContext({
    fetchRoutes: {
      "/runtime.wasm": { bytes: [0, 97, 115, 109] },
    },
    manifest: {
      runtime: { path: "/runtime.wasm" },
      islands: [],
      // A Scene3D label entry: a "labels" array of objects.
      engines: [{ component: "Probe", mountId: "x", props: { labels: [{ id: "sun", text: "Sun" }] } }],
    },
  });
  const el = env.context.document.getElementById("gosx-manifest");
  el.setAttribute("data-gosx-release", "");

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  const memo = env.context.__gosx_manifest;
  assert.ok(memo);
  assert.equal(memo.textHasLabel, true, "label flag must come from the pre-release text");
  assert.equal(el.textContent, "");
});

test("textHasLabel ignores string-valued accessible labels", async () => {
  for (const [props, want] of [
    [{ label: "A beach at golden hour" }, false],
    [{ ariaLabel: "A beach", objects: [{ id: "rock", label: "Sea stack" }] }, false],
    [{ labels: [] }, false],
    [{ labels: [{ id: "sign", text: "Blackglass" }] }, true],
    [{ scene: { nodes: [{ id: "n", label: { text: "IR label" } }] } }, true],
    [{ scene: { objects: [{ id: "o", kind: "label", text: "Kind label" }] } }, true],
  ]) {
    const env = createContext({
      fetchRoutes: { "/runtime.wasm": { bytes: [0, 97, 115, 109] } },
      manifest: {
        runtime: { path: "/runtime.wasm" },
        islands: [],
        engines: [{ component: "Probe", mountId: "x", props }],
      },
    });
    runScript(bootstrapSource, env.context, "bootstrap.js");
    await flushAsyncWork();
    assert.equal(env.context.__gosx_manifest.textHasLabel, want, JSON.stringify(props));
  }
});

test("boot fetches external manifest via data-gosx-manifest-src and memoizes it", async () => {
  const externalManifest = {
    runtime: { path: "/runtime.wasm" },
    islands: [
      {
        id: "gosx-island-ext",
        component: "Counter",
        props: { initial: 7 },
        programRef: "/counter.json",
      },
    ],
    engines: [
      {
        component: "Probe",
        mountId: "x",
        props: { labels: [{ id: "hud", text: "Score" }] },
      },
    ],
  };
  let manifestFetches = 0;
  let externalJSON = "";
  const env = createContext({
    fetchRoutes: {
      "/runtime.wasm": { bytes: [0, 97, 115, 109] },
      "/counter.json": { text: '{"name":"Counter"}' },
      "gosx/assets/manifest.deadbeef12345678.json": () => {
        manifestFetches += 1;
        return { text: externalJSON };
      },
    },
    manifest: externalManifest,
    onAction: () => 1,
  });
  const el = env.context.document.getElementById("gosx-manifest");
  externalJSON = el.textContent;
  el.textContent = "{}";
  el.setAttribute("data-gosx-manifest-src", "gosx/assets/manifest.deadbeef12345678.json");

  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();

  assert.equal(manifestFetches, 1, "external manifest must be fetched exactly once");
  const memo = env.context.__gosx_manifest;
  assert.ok(memo, "external manifest must be published on window.__gosx_manifest");
  assert.equal(memo.element, el);
  assert.equal(memo.value.islands[0].id, "gosx-island-ext");
  assert.equal(memo.textHasLabel, true, "textHasLabel must be captured from fetched manifest JSON");
  assert.equal(env.context.__gosx.ready, true, "boot must complete and signal ready");
});
