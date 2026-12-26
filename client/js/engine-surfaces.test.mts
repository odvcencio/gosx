// Canvas boards and engine surfaces have a file of their own. The engines file
// loads it if the page holds one, and then every board has to start as if the
// two were still one file.

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const { createContext, FakeElement, flushAsyncWork, installManualRAF, runScript } = require("./runtime-test-harness.ts");
const { readBuilt } = require("./built-runtime.ts");

type FakeElement = import("./runtime-test-harness.ts").FakeElement;
type FetchAnswer = import("./runtime-test-harness.ts").FetchAnswer;

const FILE = "/gosx/bootstrap-feature-engine-surfaces.js";
const engine = (id: string, extra: object = {}) => ({ id, component: "Helper", kind: "surface", mountId: id + "-root", props: {}, ...extra });
const shared = engine("shared", { runtime: "shared" });

function board(id: string) {
  const canvas = new FakeElement("canvas", null);
  canvas.id = id;
  canvas.setAttribute("data-gosx-surface-kind", "canvas2d");
  canvas.setAttribute("data-gosx-engine-props", JSON.stringify({ name: id }));
  return canvas;
}

// A route that answers when the test opens it.
function gate(answer: FetchAnswer) {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, route: () => opened.then(() => answer) };
}

// openPage starts a page with the scripts of PageHead(). It logs the engines
// that mount, the boards that the Go runtime gets, and when the page is ready.
async function openPage(manifest: object, boards: FakeElement[] = [], routes: Record<string, unknown> = {}) {
  const log: string[] = [];
  const env = createContext({
    elements: ["shared", "plain", "late"].map((id) => { const mount = new FakeElement("div", null); mount.id = id + "-root"; return mount; }).concat(boards),
    engineFactories: { Helper(ctx) { log.push(ctx.id); return {}; } },
    fetchRoutes: {
      "/gosx/bootstrap-feature-engines.js": { text: readBuilt("bootstrap-feature-engines.js") },
      [FILE]: { text: readBuilt("bootstrap-feature-engine-surfaces.js") },
      "/runtime.wasm": { bytes: [0, 97, 115, 109] },
      ...routes,
    },
    manifest: { runtime: { path: "/runtime.wasm" }, ...manifest },
    onHydrate: (...call) => { log.push("board " + JSON.parse(String(call[3])).name); return ""; },
  });
  installManualRAF(env.context);
  env.document.addEventListener("gosx:ready", () => log.push("ready"));
  runScript(readBuilt("bootstrap-runtime.js"), env.context, "bootstrap-runtime.js");
  await flushAsyncWork();
  return {
    env, log,
    requests: () => env.fetchCalls.filter((entry) => entry.url === FILE).length,
    add: (canvas: FakeElement) => { env.document.body.appendChild(canvas); return canvas; },
    // navigate opens the next page the way a soft navigation does.
    async navigate(next: object | null, elements: FakeElement[] = []) {
      await env.context.__gosx_dispose_page();
      for (const old of env.document.querySelectorAll("[data-gosx-surface-kind]")) old.remove();
      for (const canvas of elements) env.document.body.appendChild(canvas);
      if (next) {
        env.document.getElementById("gosx-manifest")!.textContent = JSON.stringify(next);
        env.context.__gosx_manifest = null;
      }
      await env.context.__gosx_bootstrap_page(new Set());
      await flushAsyncWork();
    },
  };
}

test("a page without a board or an engine surface doesn't load their file", async () => {
  for (const engines of [[engine("plain")], [shared], [engine("shared", { runtime: "kernel" })]]) {
    const page = await openPage({ engines });
    assert.deepEqual(page.log, [engines[0]!.id, "ready"]);
    assert.equal(page.requests(), 0);
    assert.deepEqual(page.env.consoleLogs.error, []);
  }
  // Without the engines feature nothing would start the board.
  assert.equal((await openPage({}, [board("only")])).requests(), 0);
});

test("the file of a board loads beside the Go runtime, and the board starts once", async () => {
  const runtime = gate({ bytes: [] });
  const page = await openPage({ engines: [shared] }, [board("first")], { "/runtime.wasm": runtime.route });
  assert.equal(page.requests(), 1, "it doesn't wait for the runtime");
  assert.deepEqual(page.log, []);
  runtime.open();
  await flushAsyncWork();
  assert.deepEqual(page.log, ["shared", "board first", "ready"]);
  assert.equal(page.requests(), 1);
  assert.deepEqual(page.env.consoleLogs.error, []);
});

test("engines don't wait for the file of a board, and the page does", async () => {
  const file = gate({ text: readBuilt("bootstrap-feature-engine-surfaces.js") });
  const page = await openPage({ engines: [shared] }, [board("first")], { [FILE]: file.route });
  assert.deepEqual(page.log, ["shared"]);
  file.open();
  await flushAsyncWork();
  assert.deepEqual(page.log, ["shared", "board first", "ready"]);
});

test("the page waits for the program of an engine surface", async () => {
  const runtime = gate({ bytes: [] }), program = gate({ bytes: [1] });
  const surface = new FakeElement("canvas", null);
  surface.setAttribute("data-gosx-engine-bytecode", "/graph.json");
  const page = await openPage({ engines: [shared] }, [surface], { "/runtime.wasm": runtime.route, "/graph.json": program.route });
  page.env.context.__gosx_hydrate_engine_surface = () => { page.log.push("surface"); };
  runtime.open();
  await flushAsyncWork();
  assert.deepEqual(page.log, ["shared"]);
  program.open();
  await flushAsyncWork();
  assert.deepEqual(page.log, ["shared", "surface", "ready"]);
  assert.deepEqual(page.env.consoleLogs.error, []);
});

test("a board that comes into the page while the Go runtime loads starts as well", async () => {
  const runtime = gate({ bytes: [] });
  const page = await openPage({ engines: [shared] }, [], { "/runtime.wasm": runtime.route });
  assert.equal(page.requests(), 0);
  page.add(board("late"));
  runtime.open();
  await flushAsyncWork();
  assert.deepEqual(page.log, ["shared", "board late", "ready"]);
  assert.deepEqual(page.env.consoleLogs.error, []);
});

test("a board that a streamed part brings with an engine starts", async () => {
  const page = await openPage({ engines: [engine("plain")] });
  assert.deepEqual(page.log, ["plain", "ready"]);
  page.add(board("streamed"));
  const { runtime } = JSON.parse(page.env.document.getElementById("gosx-manifest")!.textContent);
  await page.env.context.__gosx.applyManifestDelta({ runtime, engines: [engine("late", { runtime: "shared" })] });
  assert.deepEqual(page.log, ["plain", "ready", "late", "board streamed"]);
  assert.deepEqual(page.env.consoleLogs.error, []);
});

test("a streamed part doesn't start the boards again that run", async () => {
  const page = await openPage({ engines: [shared] }, [board("first")]);
  const { runtime } = JSON.parse(page.env.document.getElementById("gosx-manifest")!.textContent);
  page.add(board("streamed"));
  await page.env.context.__gosx.applyManifestDelta({ runtime, engines: [engine("late", { runtime: "shared" })] });
  assert.deepEqual(page.log, ["shared", "board first", "ready", "late", "board streamed"]);
});

test("a streamed part ends with its page", async () => {
  const file = gate({ text: readBuilt("bootstrap-feature-hubs.js") });
  const page = await openPage({ engines: [shared] }, [board("first")], { "/gosx/bootstrap-feature-hubs.js": file.route });
  const { runtime } = JSON.parse(page.env.document.getElementById("gosx-manifest")!.textContent);
  const late = { runtime, engines: [engine("late", { runtime: "shared" })], features: ["hubs"] };
  const first = page.env.context.__gosx.applyManifestDelta(late);
  await flushAsyncWork();
  const second = page.env.context.__gosx.applyManifestDelta(late); // waits for the first
  await page.navigate({ runtime, engines: [engine("plain", { runtime: "shared" })] }, [board("second")]);
  page.log.length = 0;
  file.open();
  await Promise.all([first, second]);
  assert.deepEqual(page.log, []);
});

test("the Go runtime of a page that was left doesn't start the next page again", async () => {
  const wasm = gate({ bytes: [] });
  const page = await openPage({ engines: [shared] }, [], { "/runtime.wasm": wasm.route });
  const { runtime } = JSON.parse(page.env.document.getElementById("gosx-manifest")!.textContent);
  await page.navigate({ runtime, engines: [engine("plain")] });
  wasm.open();
  await flushAsyncWork();
  assert.deepEqual(page.log, ["plain", "ready"]);
});

test("a page that uses the Go runtime moves to one that takes over, and its board once", async () => {
  const page = await openPage({ engines: [shared] }, [board("first")]);
  const { context } = page.env, ended: string[] = [];
  context.__gosx_dispose_canvas = (id: string) => { ended.push(id); };
  context.__gosx_runtime_ready();
  await flushAsyncWork();
  assert.deepEqual([page.log, ended], [["shared", "board first", "ready"], []], "the same runtime keeps the page");
  // The loader of surface.HeadAssets() brings a runtime of its own.
  context.__gosx_hydrate = () => { page.log.push("board again"); return ""; };
  context.__gosx_runtime_ready();
  await flushAsyncWork();
  assert.deepEqual(page.log.slice(3), ["shared", "board again", "ready"]);
  assert.equal(ended.length, 1);
});

test("a board starts on the first Go runtime that comes, even if the manifest needs none", async () => {
  const page = await openPage({ engines: [engine("plain")] }, [board("first")]);
  const { context } = page.env;
  assert.deepEqual(page.log, ["plain", "ready"]);
  // The loader of surface.HeadAssets() is done after the page.
  context.__gosx_hydrate = (...call: unknown[]) => { page.log.push("board " + JSON.parse(String(call[3])).name); return ""; };
  context.__gosx_runtime_ready();
  await flushAsyncWork();
  context.__gosx_runtime_ready();
  await flushAsyncWork();
  assert.deepEqual(page.log, ["plain", "ready", "board first"]);
});

test("a board whose page is left while its file loads doesn't start on the next page", async () => {
  const file = gate({ text: readBuilt("bootstrap-feature-engine-surfaces.js") });
  const page = await openPage({ engines: [shared] }, [board("first")], { [FILE]: file.route });
  const { runtime } = JSON.parse(page.env.document.getElementById("gosx-manifest")!.textContent);
  await page.navigate({ runtime, engines: [engine("plain", { runtime: "shared" })] }, [board("second")]);
  assert.deepEqual(page.log, ["shared", "plain"]);
  file.open();
  await flushAsyncWork();
  assert.deepEqual(page.log, ["shared", "plain", "board second", "ready"]);
  assert.equal(page.requests(), 1);
  assert.deepEqual(page.env.consoleLogs.error, []);
});

test("a page that is left while the engines file loads doesn't start on the next page", async () => {
  for (const runtime of ["shared", undefined]) {
    const file = gate({ text: readBuilt("bootstrap-feature-engines.js") });
    const page = await openPage({ engines: [engine("plain", { runtime })] }, [board("first")], { "/gosx/bootstrap-feature-engines.js": file.route });
    // The next page has the same manifest, whose element a soft navigation keeps.
    const next = page.navigate(null, [board("second")]);
    await flushAsyncWork();
    assert.deepEqual(page.log, []);
    file.open();
    await next;
    await flushAsyncWork();
    assert.deepEqual(page.log, runtime ? ["plain", "board second", "ready"] : ["plain", "ready"]);
  }
});

test("the boards of a page end with it", async () => {
  const page = await openPage({ engines: [shared] }, [board("first")]);
  const ended: string[] = [];
  page.env.context.__gosx_dispose_canvas = (id: string) => { ended.push(id); };
  await page.navigate({ engines: [engine("plain")] });
  assert.equal(ended.length, 1);
  assert.equal(page.requests(), 1);
});

test("a page whose manifest names the feature starts each board once", async () => {
  const page = await openPage({ engines: [shared], features: ["engine-surfaces"] }, [board("first")]);
  assert.deepEqual(page.log.toSorted(), ["board first", "ready", "shared"]);
  assert.equal(page.requests(), 1);
});

test("the engines of a page start if the file of its board is missing, and the page reports it", async () => {
  const page = await openPage({ engines: [shared] }, [board("first")], { [FILE]: { ok: false, status: 404, text: "" } });
  assert.deepEqual(page.log, ["shared", "ready"]);
  assert.equal(page.env.consoleLogs.error.length, 1);
  assert.match(String(page.env.consoleLogs.error[0]), /feature engine-surfaces unavailable/);
  const issues = Array.from(page.env.context.__gosx.listIssues() as { type: string; ref: string }[], (issue) => [issue.type, issue.ref]);
  assert.deepEqual(issues, [["feature", "engine-surfaces"]]);
});
