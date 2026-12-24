"use strict";
// The island-only core: the bootstrap for pages whose islands are all compiled
// ahead of time. It is compiled here from the sources the bundle lists.
const test = require("node:test");
const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { transpileRuntimeSource } = require("./runtime-source.ts");
const { FakeElement, createContext, runScript, flushAsyncWork } = require("./runtime-test-harness.ts");

const hostDir = path.join(__dirname, "..", "runtime", "host");
const read = (name: string) => fs.readFileSync(path.join(hostDir, name), "utf8");
const hostCompat = transpileRuntimeSource("../runtime/host/compatibility.ts");
const coreSource = transpileRuntimeSource("island-core.bundle.ts",
  ["../../js/bootstrap-src/26a-island-core-prefix.ts", "../../js/bootstrap-src/04-telemetry.ts", "events.ts", "disposal.ts", "hydration.ts",
    "request.ts", "island-core.ts", "../../js/bootstrap-src/26a-island-core-suffix.ts"].map(read).join("\n"));
const patchSource = transpileRuntimeSource("../runtime/host/patch.ts");

interface AOTPatch { kind: number; binding: number; attribute?: number; text?: string }
interface AOTImports { gosx_aot_v1: { patch(island: number, kind: number, binding: number, attribute: number, value: number): void } }

// Compiled modules need a real WASM toolchain, so this stands in for one: it
// speaks the gosx_aot_v1 ABI and emits the patches a test asks for.
function fakeModule(script: { metadata: object; patches(): AOTPatch[] }) {
  const memory = new ArrayBuffer(65536);
  const bytes = new Uint8Array(memory);
  const view = new DataView(memory);
  const write = (at: number, text: string) => {
    const encoded = new TextEncoder().encode(text);
    bytes.set(encoded, at);
    return encoded.length;
  };
  return function (imports: AOTImports) {
    const metaLength = write(1024, JSON.stringify(script.metadata));
    let queued: AOTPatch[] = [];
    const exports = {
      memory: { buffer: memory }, metaPtr: () => 1024, metaLen: () => metaLength,
      store: () => 0, begin: () => 0, initSignals: () => 0, initialize: () => 0, bind: () => 0,
      dispatch() { queued = script.patches(); return 0; },
      render() {
        queued.forEach((patch, index) => {
          const value = 8192 + index * 512;
          view.setUint32(value + 16, value + 24, true);
          view.setUint32(value + 20, write(value + 24, patch.text || ""), true);
          imports.gosx_aot_v1.patch(0, patch.kind, patch.binding, patch.attribute ?? -1, value);
        });
        queued = [];
        return 0;
      },
      commit: () => 0, abort: () => {},
    };
    return { instance: { exports } };
  };
}

test("event delegation, the four patch kinds and disposal", async () => {
  const root = new FakeElement("div", null);
  root.id = "gosx-island-0";
  root.setAttribute("data-gosx-island", "Demo");
  const component = new FakeElement("div", null);
  const label = new FakeElement("span", null);
  const input = new FakeElement("input", null);
  const button = new FakeElement("button", null);
  button.setAttribute("data-gosx-on-click", "press");
  component.appendChild(label);
  component.appendChild(input);
  component.appendChild(button);
  root.appendChild(component);
  let patches: AOTPatch[] = [];
  const env = createContext({
    elements: [root],
    manifest: { version: "0.1.0", islands: [{ id: root.id, component: "Demo", programRef: "/demo.wasm", programFormat: "aot" }] },
    fetchRoutes: { "/demo.wasm": { bytes: [0, 97, 115, 109] } },
  });
  const instantiate = fakeModule({
    metadata: {
      handlers: ["press"], inputs: [], signals: [], tags: ["div"],
      bindings: [
        { kind: 0, tagId: 0, path: "" },
        { kind: 1, path: "0/0" },
        { kind: 0, path: "1", attributes: ["value", "disabled", "title"] },
      ],
    },
    patches: () => patches,
  });
  env.context.WebAssembly = { instantiate: async (_: unknown, imports: AOTImports) => instantiate(imports), instantiateStreaming: undefined };
  env.context.fetch = async () => ({ ok: true, clone() { return this; }, arrayBuffer: async () => new ArrayBuffer(4) });
  runScript(hostCompat, env.context, "host-compat.js");
  runScript(coreSource, env.context, "islands.js");
  await flushAsyncWork();
  await flushAsyncWork();
  assert.equal(env.context.__gosx.ready, true);
  assert.equal(env.context.__gosx.islands.size, 1);

  const press = () => root.dispatchEvent({ type: "click", target: button, button: 0, preventDefault() {} });
  input.disabled = false;
  env.document.activeElement = input;
  input.value = "hello";
  input.selectionStart = input.selectionEnd = 4;
  patches = [{ kind: 0, binding: 1, text: "1" }, { kind: 8, binding: 2, attribute: 0, text: "hi" }];
  press();
  assert.equal(label.textContent, "1");
  assert.equal(input.value, "hi");
  // As in patch.ts, the saved selection is written back; a browser clamps it.
  assert.equal(input.selectionStart, 4);
  assert.equal(env.document.activeElement, input);

  patches = [{ kind: 1, binding: 2, attribute: 1, text: "false" }, { kind: 1, binding: 2, attribute: 2, text: "t" }];
  press();
  assert.equal(input.getAttribute("disabled"), "", "a boolean attribute is present, not a string");
  assert.equal(input.disabled, true, "the property follows the attribute");
  assert.equal(input.getAttribute("title"), "t");

  patches = [{ kind: 2, binding: 2, attribute: 1 }, { kind: 2, binding: 2, attribute: 2 }];
  press();
  assert.equal(input.hasAttribute("disabled"), false);
  assert.equal(input.hasAttribute("title"), false);

  env.context.__gosx_dispose_page();
  assert.equal(env.context.__gosx.islands.size, 0);
  assert.equal(root.listenerCount("click"), 0);
});

// A text patch on an element replaces its children; focus moves to the element
// that took the focused one's place, found by id or else by position.
test("the core restores focus and caret like patch.ts when the node is replaced", () => {
  function run(useCore: boolean) {
    const root = new FakeElement("div", null);
    root.id = "gosx-island-0";
    const component = new FakeElement("div", null);
    const box = new FakeElement("div", null);
    const input = new FakeElement("input", null);
    box.appendChild(input);
    component.appendChild(box);
    root.appendChild(component);
    const env = createContext({ elements: [root] });
    runScript(hostCompat, env.context, "host-compat.js");
    runScript(useCore ? coreSource : patchSource, env.context, "apply.js");
    env.document.activeElement = input;
    input.selectionStart = 3;
    input.selectionEnd = 5;
    const next = new FakeElement("input", null);
    Object.defineProperty(box, "textContent", {
      configurable: true,
      set() { box.removeChild(input); box.appendChild(next); },
      get() { return ""; },
    });
    env.context.__gosx.host.patch.apply(root.id, [{ kind: 0, path: "0", text: "x" }]);
    return { focused: env.document.activeElement === next, start: next.selectionStart, end: next.selectionEnd };
  }
  assert.deepEqual(run(true), run(false));
  assert.deepEqual(run(true), { focused: true, start: 3, end: 5 });
});

// The core carries its own applier; both must leave the same DOM behind.
test("the core applier matches patch.ts for text, attributes and value", () => {
  const ops = [
    { kind: 0, path: "0/0", text: "after" },
    { kind: 0, path: "0/1", text: "added text node" },
    { kind: 1, path: "1", attrName: "value", text: "typed" },
    { kind: 8, path: "1", text: "set" },
    { kind: 1, path: "1", attrName: "checked", text: "" },
    { kind: 1, path: "1", attrName: "readonly", text: "x" },
    { kind: 2, path: "1", attrName: "checked" },
    { kind: 1, path: "1", attrName: "hidden", text: "until-found" },
    { kind: 1, path: "1", attrName: "data-gosx-on-click", text: "forged" },
    { kind: 1, path: "1", attrName: "aria-label", text: "name" },
    { kind: 2, path: "1", attrName: "value" },
  ];
  function run(useCore: boolean) {
    const root = new FakeElement("div", null);
    root.id = "gosx-island-0";
    const component = new FakeElement("div", null);
    const label = new FakeElement("span", null);
    label.appendChild(new FakeElement("#text", null));
    const input = new FakeElement("input", null);
    input.checked = false;
    input.readOnly = false;
    component.appendChild(label);
    component.appendChild(input);
    root.appendChild(component);
    const env = createContext({ elements: [root] });
    runScript(hostCompat, env.context, "host-compat.js");
    if (useCore) runScript(coreSource, env.context, "islands.js");
    else runScript(patchSource, env.context, "patch.js");
    env.context.__gosx.host.patch.apply(root.id, ops.map((op) => ({ ...op })));
    return {
      text: label.textContent,
      attributes: Array.from(input.attributes.entries()).sort(),
      value: input.value, checked: input.checked, readOnly: input.readOnly,
    };
  }
  assert.deepEqual(run(true), run(false));
});

// The visitor goes from an AOT page to a page that needs the full runtime and
// back: the full runtime then runs the AOT island the core ran before.
test("an AOT island still patches under the full runtime that replaced the core", async () => {
  const harness = require("./runtime-test-harness.ts");
  const root = new FakeElement("div", null);
  root.id = "gosx-island-0";
  root.setAttribute("data-gosx-island", "Demo");
  const component = new FakeElement("div", null);
  const button = new FakeElement("button", null);
  button.setAttribute("data-gosx-on-click", "press");
  component.appendChild(button);
  root.appendChild(component);
  const env = createContext({
    elements: [root],
    manifest: { version: "0.1.0", islands: [{ id: root.id, component: "Demo", programRef: "/demo.wasm", programFormat: "aot" }] },
    fetchRoutes: {
      "/demo.wasm": { bytes: [0, 97, 115, 109] },
      "/gosx/bootstrap-feature-islands.js": { text: harness.bootstrapFeatureIslandsSource },
    },
  });
  let count = 0;
  const instantiate = fakeModule({
    metadata: { handlers: ["press"], inputs: [], signals: [], tags: ["div"], bindings: [{ kind: 0, tagId: 0, path: "" }, { kind: 0, path: "0" }] },
    patches: () => [{ kind: 0, binding: 1, text: String(++count) }],
  });
  env.context.WebAssembly = { instantiate: async (_: unknown, imports: AOTImports) => instantiate(imports), instantiateStreaming: undefined };
  const fetchRoute = env.context.fetch;
  env.context.fetch = async (url: string, init: object) => String(url).endsWith(".wasm")
    ? { ok: true, clone() { return this; }, arrayBuffer: async () => new ArrayBuffer(4) }
    : fetchRoute(url, init);
  const settle = async () => { for (let i = 0; i < 6; i++) await flushAsyncWork(); };
  const press = () => root.dispatchEvent({ type: "click", target: button, button: 0, preventDefault() {} });
  runScript(hostCompat, env.context, "host-compat.js");
  runScript(coreSource, env.context, "islands.js");
  await settle();
  press();
  assert.equal(button.textContent, "1");

  env.context.__gosx_dispose_page();
  env.context.__gosx.partialBootstraps.islands.retire();
  runScript(patchSource, env.context, "patch.js");
  runScript(harness.bootstrapRuntimeSource, env.context, "bootstrap-runtime.js");
  await settle();
  assert.equal(env.context.__gosx.islands.size, 1, "the full runtime hydrates the island");
  press();
  await settle();
  assert.equal(button.textContent, "2", JSON.stringify(env.consoleLogs));
  assert.equal(root.listenerCount("click"), 1);
});

// actions rely on <meta name="csrf-token">: the request transport adds the
// header. A page on the core has to send it like a page on the full bootstrap.
test("a managed POST from a core page carries the csrf-token meta value", async () => {
  const harness = require("./runtime-test-harness.ts");
  const meta = new FakeElement("meta", null);
  meta.setAttribute("name", "csrf-token");
  meta.setAttribute("content", "tok-1");
  const form = new FakeElement("form", null);
  form.setAttribute("action", "/save");
  form.setAttribute("method", "post");
  form.setAttribute("data-gosx-form", "");
  const env = createContext({
    fetchRoutes: { "http://localhost:3000/save": { text: '{"ok":true}', headers: { "Content-Type": "application/json" } } },
  });
  env.document.head.appendChild(meta);
  env.document.body.appendChild(form);
  runScript(hostCompat, env.context, "host-compat.js");
  runScript(coreSource, env.context, "islands.js");
  await flushAsyncWork();
  runScript(harness.navigationSource, env.context, "navigation_runtime.js");
  env.document.dispatchEvent({ type: "submit", target: form, defaultPrevented: false, preventDefault() {} });
  for (let i = 0; i < 4; i++) await flushAsyncWork();
  const post = env.fetchCalls.find((call) => String(call.url).endsWith("/save"));
  assert.ok(post, "the form was submitted");
  assert.equal(post.init.headers!["X-CSRF-Token"], "tok-1");
});
