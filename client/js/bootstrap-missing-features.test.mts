// bootstrap.js holds most of the runtime in one file and has no loader for the
// other feature chunks. A page whose author writes that script tag by hand and
// asks for such a feature gets one clear error instead of an empty spot.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { bootstrapSource, createContext, FakeElement, flushAsyncWork, runScript } = require("./runtime-test-harness.ts");
const { readBuilt } = require("./built-runtime.ts");

type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type RuntimeTestOptions = import("./runtime-test-harness.ts").RuntimeTestOptions;
interface Chunk { name: string; sources: string[] }
const { chunks }: { chunks: Chunk[] } = JSON.parse(readFileSync(new URL("bootstrap-src/chunks.json", import.meta.url), "utf8"));
const included = new Set(chunks.find((chunk) => chunk.name === "bootstrap.js")!.sources);

const advice = ". See docs/immutable-asset-caching.md for what to use instead.";

// open runs bootstrap.js and then the chunks of these features, the way script tags in that order do.
async function open(manifest: RuntimeTestOptions["manifest"] | null, elements: FakeElement[] = [], tags: string[] = [], framed = false) {
  const env = createContext({ elements, ...(manifest ? { manifest } : {}) });
  env.context.parent = framed ? {} : env.context;
  env.document.readyState = "interactive";
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  assert.deepEqual(env.consoleLogs.error, [], "the page's other scripts come first");
  for (const name of tags) runScript(readBuilt(`bootstrap-feature-${name}.js`), env.context, name);
  env.document.readyState = "complete";
  env.context.dispatchEvent({ type: "load" });
  await flushAsyncWork();
  return env;
}

// navigate opens the next page the way a soft navigation does.
async function navigate(env: Awaited<ReturnType<typeof open>>, manifest: object) {
  await env.context.__gosx_dispose_page();
  env.document.getElementById("gosx-manifest")!.textContent = JSON.stringify(manifest);
  env.context.__gosx_manifest = null;
  await env.context.__gosx_bootstrap_page(new Set());
}

function tag(name: string) {
  const element = new FakeElement("script", null);
  element.setAttribute("src", `/gosx/bootstrap-feature-${name}.js`);
  return element;
}

function canvas(attribute: string, value: string) {
  const element = new FakeElement("canvas", null);
  element.id = attribute;
  element.setAttribute(attribute, value);
  return element;
}

// A scene asks for its own chunks by address. Only the animation graph has a feature name.
const names = chunks.map((chunk) => /^bootstrap-feature-(.+)\.js$/.exec(chunk.name)?.[1])
  .filter((name): name is string => name !== undefined && (!name.startsWith("scene3d") || name === "scene3d-animation-graph"));

test("bootstrap.js reports exactly the features whose code it leaves out", async () => {
  // It loads the video chunk itself, runs worker engines on the main thread and
  // mounts engines. What it lacks of the engines chunk is canvas boards and
  // engine surfaces, in the tests below.
  const loaded = new Set(["video", "engine-worker", "engines"]);
  assert.ok(names.includes("workbench") && names.includes("hubs") && names.includes("scene3d-animation-graph"));
  for (const name of names) {
    const own = chunks.find((chunk) => chunk.name === `bootstrap-feature-${name}.js`)!.sources.filter((source) => !/-(prefix|suffix)\.ts$/.test(source));
    const missing = !loaded.has(name) && !own.every((source) => included.has(source));
    const env = await open({ features: [name] });
    const expected = missing ? [`[gosx] bootstrap.js does not include ${name}${advice}`] : [];
    assert.deepEqual(env.consoleLogs.error, expected, name);
    const issues = Array.from(env.context.__gosx.listIssues() as { type: string; ref: string }[], (issue) => [issue.type, issue.ref]);
    assert.deepEqual(issues, missing ? [["feature", name]] : []);
    assert.equal(env.context.__gosx.ready, true);
  }
});

test("canvas boards and engine surfaces are reported too, with or without a manifest", async () => {
  for (const [name, element] of [
    ["gosx.CanvasBoard", canvas("data-gosx-surface-kind", "canvas2d")],
    ["engine surfaces", canvas("data-gosx-engine-bytecode", "/gosx/engines/a.json")],
  ] as const) {
    for (const manifest of [null, { engines: [] }]) {
      const env = await open(manifest, [element]);
      assert.deepEqual(env.consoleLogs.error, [`[gosx] bootstrap.js does not include ${name}${advice}`]);
    }
  }
});

test("engine surfaces are reported if the loader of surface.HeadAssets() isn't there or doesn't mount them", async () => {
  const surface = () => canvas("data-gosx-engine-bytecode", "/gosx/engines/a.json");
  const env = createContext({ elements: [surface()], manifest: { engines: [] } });
  env.context.__gosx_surface_discover = () => {};
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  assert.deepEqual(env.consoleLogs.error, []);
  // That loader mounts what a page load brings, but not what a soft navigation brings.
  await navigate(env, { engines: [] });
  assert.deepEqual(env.consoleLogs.error, [`[gosx] bootstrap.js does not include engine surfaces${advice}`]);
});

test("a feature chunk with a script tag of its own is reported exactly if it does nothing", async () => {
  const idle: string[] = [];
  for (const name of names) {
    const plain = await open({ features: [name] }), env = await open({ features: [name] }, [], [name]);
    const reported = plain.consoleLogs.error;
    if (!reported.length) continue;
    // A chunk may leave its factory in __gosx_bootstrap_features, but only a loader calls it.
    // That of canvas boards also leaves their painter, which nothing calls then.
    const api = ({ context }: typeof env) => Object.keys(context).filter((key) => /^(__gosx_|goSX|OpenGame)/.test(key) && key !== "__gosx_bootstrap_features")
      .concat(Object.keys(context.__gosx), Object.keys(context.__gosx.motion));
    const runs = name !== "engine-surfaces" && api(env).some((key) => !api(plain).includes(key));
    if (!runs) idle.push(name);
    assert.deepEqual(env.consoleLogs.error, runs ? [] : reported, name);
  }
  assert.deepEqual(idle, ["lit2d", "engine-surfaces", "workbench", "hub-document"]);
});

test("a script tag whose chunk did nothing doesn't hide a missing feature", async () => {
  // It stands before bootstrap.js, or came with a soft navigation, which doesn't run it.
  const missing = [`[gosx] bootstrap.js does not include netplay${advice}`];
  const before = await open({ features: ["netplay"] }, [tag("netplay")]);
  assert.deepEqual(before.consoleLogs.error, missing);
  const next = await open({ features: [] }, [tag("netplay")]);
  assert.deepEqual(next.consoleLogs.error, []);
  await navigate(next, { features: ["netplay"] });
  assert.deepEqual(next.consoleLogs.error, missing);
});

test("the OpenGame adapter is reported only where it waits for its SDK", async () => {
  for (const [framed, tags, missing] of [
    [false, [], "opengame"],
    [false, ["opengame"], ""],
    [true, ["opengame"], "opengame-sdk"],
    [true, ["opengame-sdk", "opengame"], ""],
  ] as const) {
    const env = await open({ features: ["opengame"] }, [], [...tags], framed);
    assert.deepEqual(env.consoleLogs.error, missing ? [`[gosx] bootstrap.js does not include ${missing}${advice}`] : [], `framed ${framed}, tags ${tags}`);
  }
});

test("an engine that must run in a worker is reported, because it runs on the main thread", async () => {
  for (const workerMode of ["preferred", "required"]) {
    const env = await open({ features: ["engine-worker"], engines: [{ id: "worker", component: "Worker", kind: "worker", thread: "worker", workerMode }] });
    const reported = env.consoleLogs.error.filter((line) => String(line).includes("does not include"));
    assert.deepEqual(reported, workerMode === "required" ? [`[gosx] bootstrap.js does not include engine-worker${advice}`] : []);
  }
});

test("one page logs one error, and the next page may log its own", async () => {
  const env = await open({ features: ["workbench", "netplay"] }, [canvas("data-gosx-surface-kind", "canvas2d")]);
  const first = `[gosx] bootstrap.js does not include workbench, netplay, gosx.CanvasBoard${advice}`;
  assert.deepEqual(env.consoleLogs.error, [first]);
  await env.context.__gosx.applyManifestDelta({ features: ["lit2d"] });
  assert.deepEqual(env.consoleLogs.error, [first]);
  await env.context.__gosx_dispose_page();
  await env.context.__gosx_bootstrap_page(new Set());
  assert.equal(env.consoleLogs.error.length, 2);
});

test("a streamed part of a page that asks for a missing feature is reported", async () => {
  const env = await open({ features: ["browser-services"] });
  assert.deepEqual(env.consoleLogs.error, []);
  await env.context.__gosx.applyManifestDelta({ features: ["lit2d"] });
  assert.deepEqual(env.consoleLogs.error, [`[gosx] bootstrap.js does not include lit2d${advice}`]);
});

test("a page that is left before it has loaded doesn't report its features on the next one", async () => {
  const env = createContext({ manifest: { features: ["workbench"] } });
  env.document.readyState = "interactive";
  runScript(bootstrapSource, env.context, "bootstrap.js");
  await flushAsyncWork();
  await navigate(env, { features: ["netplay"] });
  env.document.readyState = "complete";
  env.context.dispatchEvent({ type: "load" });
  assert.deepEqual(env.consoleLogs.error, [`[gosx] bootstrap.js does not include netplay${advice}`]);
});
