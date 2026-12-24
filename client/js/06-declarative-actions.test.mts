// Unit tests for runtime/host/actions.ts — the declarative
// interaction primitives (data-gosx-action / -submit-on / -set). Runs the module
// in a node:vm with a minimal DOM stub and asserts the delegated handlers.
import test from "node:test";
import { hostFragmentScope } from "./host-test-source.ts";
import { transpileRuntimeSource } from "./runtime-source.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import type { Context } from "node:vm";
import { fileURLToPath } from "node:url";

type TelemetryRecord = import("./runtime-test-harness.ts").TelemetryRecord;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const moduleSrc = [
  hostFragmentScope,
  transpileRuntimeSource("../runtime/host/request.ts"),
  transpileRuntimeSource("../runtime/host/actions.ts"),
].join("\n");

// integratedModuleSrc loads the REAL shared-signal store (00-textlayout.js)
// alongside actions.ts, in the same order every bundle ships them (see
// cmd/buildbootstrap/main.go's outputs). No window.__gosx_set_shared_signal
// is installed here — no WASM engine has run — so this exercises the
// gosx#233 fallback path end to end: setSignal falls through to
// window.__gosx_notify_shared_signal, which is the exact function backing
// window.__gosx_subscribe_shared_signal's store. A passing test here proves
// delivery, not just that a fallback function got called.
//
// 00-textlayout.js's own IIFE never closes itself — real bundles concatenate
// dozens more files into that same function scope before a tail file closes
// it (see cmd/buildbootstrap/main.go). This slice needs only its public
// window.* surface, so it closes the IIFE itself right after the file.
const textLayoutSourceStandalone = fs.readFileSync(
  path.join(__dirname, "bootstrap-src", "00-textlayout.ts"), "utf8"
) + "\n})();\n";
const integratedModuleSrc = [
  hostFragmentScope,
  textLayoutSourceStandalone,
  transpileRuntimeSource("../runtime/host/request.ts"),
  transpileRuntimeSource("../runtime/host/actions.ts"),
].join("\n");

interface FakeElement {
  _attrs: Record<string, string>;
  _parent?: FakeElement;
  _formEntries?: string[][];
  tagName: string;
  disabled: boolean;
  isConnected: boolean;
  name: string;
  value: string;
  form: { requestSubmit(): void } | null;
  textContent?: string;
  focused?: boolean;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  matches(selector: string): boolean;
  closest(selector: string): FakeElement | null;
  querySelector(selector: string): unknown;
  querySelectorAll(selector: string): unknown[];
  focus(options?: FocusOptions): void;
}
interface ElementOptions {
  tag?: string;
  isConnected?: boolean;
  name?: string;
  value?: string;
  form?: { requestSubmit(): void };
  children?: FakeElement[];
  submitBtn?: FakeElement;
  textInputs?: { value: string }[];
  querySelector?(selector: string): unknown;
  querySelectorAll?(selector: string): unknown[];
}

interface FakeEvent { target: FakeElement; submitter?: FakeElement; preventDefault(): void; }
type Listeners = Record<string, (event?: FakeEvent) => void>;
interface ActionRequest { method: string; headers: Record<string, string>; body?: URLSearchParams; }
interface SentAction { url: string; opts: ActionRequest; }
interface ActionEvent { type: string; detail: { url: string; ok: boolean; tags?: string[] }; }
interface SignalWrite { name: string; payload: string; }
interface FakeResponse {
  ok: boolean;
  status?: number;
  headers?: { get(name: string): string | null };
  json?(): Promise<unknown>;
}
interface ActionTarget { innerHTML: string; querySelector?(selector: string): FakeElement; }
interface CopyField { value: string; remove(): void; }

interface ModuleOptions {
  baseURI?: string;
  csrfToken?: string;
  responseToken?: string;
  responseOK?: boolean;
  responseStatus?: number;
  responsePayload?: unknown;
  constructRequests?: boolean;
  targetSelector?: string;
  target?: ActionTarget;
  queryMap?: Record<string, unknown>;
  queryAll?: Record<string, unknown[]>;
  activeElement?: FakeElement;
  documentElement?: FakeElement;
  body?: { appendChild(child: CopyField): void };
  createElement?(tag: string): CopyField;
  execCommand?(command: string): boolean;
  coreRequest?(url: string, opts: ActionRequest): Promise<FakeResponse>;
  reportFailure?(operation: string, error: Error, fields: { telemetry: unknown }): void;
  noSharedSignalWriter?: boolean;
  // Returns a message when the engine refuses the write.
  sharedSignalWriter?(name: string, valueJSON: string): string | null;
  replaceRuntimeContent?(target: ActionTarget, html: string): boolean;
  clipboard?(text: string): Promise<void>;
}

function runIntegratedActionsModule(options: Pick<ModuleOptions, "baseURI" | "responseOK" | "responseStatus" | "responsePayload"> = {}) {
  const listeners: Listeners = {};
  const ctx: Context = {
    console,
    URL,
    URLSearchParams,
    // 00-textlayout.js reads this bare name at module scope — it normally
    // comes from 05-document-env.ts, concatenated into the same bundle
    // scope in every real bootstrap (see cmd/buildbootstrap/main.go). This
    // slice carries neither the definition nor any caller of it.
    gosxLowEndHardware: false,
    fetch: () => Promise.resolve({
      ok: options.responseOK !== false,
      status: options.responseStatus || 200,
      json: () => Promise.resolve(options.responsePayload),
      clone() { return this; },
    }),
    document: {
      baseURI: options.baseURI || "https://app.example/",
      addEventListener: (type: string, fn: Listeners[string]) => { listeners[type] = fn; },
      dispatchEvent: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
      readyState: "complete",
    },
    window: {location:{href:"https://app.example/",origin:"https://app.example"}},
  };
  ctx.window.document = ctx.document;
  ctx.window.fetch = ctx.fetch;
  class CustomEvent {
    declare type: string;
    declare detail: unknown;
    constructor(type: string, init: { detail?: unknown } = {}) { this.type = type; this.detail = init.detail; }
  }
  ctx.CustomEvent = CustomEvent;
  vm.createContext(ctx);
  vm.runInContext(integratedModuleSrc, ctx);
  return { listeners, ctx };
}

// Minimal selector matcher: tag, [attr], [attr='val'], tag[attr], tag[attr='val'].
function matchSel(el: FakeElement, sel: string) {
  const m = /^([a-zA-Z]*)(?:\[([a-zA-Z-]+)(?:=['"]?([^'"\]]*)['"]?)?\])?$/.exec(sel.trim());
  if (!m) return false;
  const [, tag, attr, val] = m;
  if (tag && el.tagName !== tag.toUpperCase()) return false;
  if (attr) {
    if (!el.hasAttribute(attr)) return false;
    if (val !== undefined && val !== "" && el.getAttribute(attr) !== val) return false;
  }
  return true;
}

function makeEl(attrs: Record<string, string> = {}, opts: ElementOptions = {}) {
  const el: FakeElement = {
    _attrs: attrs,
    tagName: (opts.tag || "div").toUpperCase(),
    disabled: false,
    isConnected: opts.isConnected !== false,
    name: opts.name || attrs.name || "",
    value: opts.value || attrs.value || "",
    form: opts.form || null,
    getAttribute(n) { return n in this._attrs ? this._attrs[n] : null; },
    hasAttribute(n) { return n in this._attrs; },
    setAttribute(n, v) { this._attrs[n] = String(v); },
    removeAttribute(n) { delete this._attrs[n]; },
    matches(sel) { return matchSel(this, sel); },
    closest(sel) { let e: FakeElement | null = this; while (e) { if (matchSel(e, sel)) return e; e = e._parent || null; } return null; },
    querySelector(sel) { return opts.querySelector ? opts.querySelector(sel) : (opts.submitBtn || null); },
    querySelectorAll(sel) { return opts.querySelectorAll ? opts.querySelectorAll(sel) : (opts.textInputs || []); },
    focus() { this.focused = true; },
  };
  (opts.children || []).forEach((c) => { c._parent = el; });
  return el;
}

// runModule(options.csrfToken) stubs document.querySelector('meta[name="csrf-token"]')
// to return a fake <meta> element carrying options.csrfToken as its "content"
// attribute — mirrors the meta tag m31labs.dev/gosx/server's AddHeadDecorator
// hook renders when a page's session carries a CSRF token (see
// kiln/authwire/wire.go). Omitting csrfToken (or passing "") mimics a page
// with no Protect-backed token — the backward-compat case.
function runModule(options: ModuleOptions = {}) {
  const listeners: Listeners = {};
  const fetches: SentAction[] = [];
  const requests: Request[] = [];
  const signals: SignalWrite[] = [];
  const notifications: SignalWrite[] = [];
  const dispatched: ActionEvent[] = [];
  const telemetry: TelemetryRecord[] = [];
  let metaToken = options.csrfToken;
  const meta = { tagName: "META", getAttribute: (n: string) => n === "content" ? metaToken : null, setAttribute: (n: string, v: string) => { if (n === "content") metaToken = v; } };
  const hidden: Record<string, unknown> = { tagName: "INPUT", value: metaToken, setAttribute(n: string, v: string) { this[n] = v; } };
  const ctx: Context = {
    console,
    URL,
    URLSearchParams,
    FormData: class {
      declare entries: string[][];
      constructor(form?: FakeElement) {
        this.entries = form && Array.isArray(form._formEntries) ? form._formEntries.slice() : [];
      }
      append(key: string, value?: string | null) {
        this.entries.push([String(key), value == null ? "" : String(value)]);
      }
      has(key: string) {
        return this.entries.some((entry) => entry[0] === String(key));
      }
      [Symbol.iterator]() {
        return this.entries[Symbol.iterator]();
      }
    },
    fetch: (url: string, opts: ActionRequest) => {
      fetches.push({ url, opts });
      if (options.constructRequests) requests.push(new Request(url, opts));
      const response: FakeResponse = {
        headers: { get: () => options.responseToken ?? null },
        ok: options.responseOK !== false,
        status: options.responseStatus || (options.responseOK === false ? 500 : 200),
      };
      if (options.responsePayload !== undefined) {
        response.json = () => Promise.resolve(options.responsePayload);
      }
      return Promise.resolve(response);
    },
    document: {
      baseURI: options.baseURI || "https://app.example/",
      addEventListener: (type: string, fn: Listeners[string]) => { listeners[type] = fn; },
      dispatchEvent: (event: ActionEvent) => { dispatched.push(event); },
      querySelector: (sel: string) => {
        if (sel === 'meta[name="csrf-token"]' && metaToken !== undefined) {
          return meta;
        }
        if (sel === options.targetSelector) return options.target || null;
        if (options.queryMap && sel in options.queryMap) return options.queryMap[sel];
        return null;
      },
      querySelectorAll: (sel: string) => sel === 'meta[name="csrf-token"],input[name="csrf_token"]' ? [meta, hidden] : options.queryAll && sel in options.queryAll ? options.queryAll[sel] : [],
      activeElement: options.activeElement || null,
      body: options.body || null,
      documentElement: options.documentElement || null,
      createElement: options.createElement,
      execCommand: options.execCommand,
    },
    window: {
      location: { href: "https://app.example/", origin: "https://app.example" },
      __gosx: Object.assign(
        {},
        options.coreRequest ? { request: options.coreRequest } : {},
        options.reportFailure ? { reportFailure: options.reportFailure } : {}
      ),
      // A page with no WASM engine never installs __gosx_set_shared_signal
      // (gosx#233). options.noSharedSignalWriter models that page so tests
      // can assert on the window.__gosx_notify_shared_signal fallback below.
      ...(options.noSharedSignalWriter ? {} : {
        __gosx_set_shared_signal: options.sharedSignalWriter || ((name: string, payload: string) => { signals.push({ name, payload }); }),
      }),
      __gosx_notify_shared_signal: (name: string, payload: string) => { notifications.push({ name, payload }); },
      __gosx_emit: (level: string, category: string, message: string, fields: unknown) => telemetry.push({ level, category, message, fields }),
      ...(options.replaceRuntimeContent ? {
        __gosx_replace_runtime_content: options.replaceRuntimeContent,
      } : {}),
      ...(options.clipboard ? { navigator: { clipboard: { writeText: options.clipboard } } } : {}),
    },
  };
  class CustomEvent {
    declare type: string;
    declare detail: unknown;
    constructor(type: string, init: { detail?: unknown } = {}) { this.type = type; this.detail = init.detail; }
  }
  ctx.window.document = ctx.document;
  ctx.window.fetch = ctx.fetch;
  ctx.CustomEvent = CustomEvent;
  vm.createContext(ctx);
  vm.runInContext(moduleSrc, ctx);
  return { listeners, fetches, requests, signals, notifications, dispatched, telemetry, ctx };
}

function fire(listener: Listeners[string], target: FakeElement) {
  let prevented = false;
  listener({ target, preventDefault: () => { prevented = true; } });
  return prevented;
}

test("data-gosx-set writes the shared signal on click", () => {
  const { listeners, signals } = runModule();
  const row = makeEl({ "data-gosx-set": "$sel", "data-gosx-set-value": "obj-7" }, { tag: "a" });
  const prevented = fire(listeners.click, row);
  assert.equal(prevented, true);
  assert.deepEqual(signals, [{ name: "$sel", payload: JSON.stringify("obj-7") }]);
});

// --- shared-signal write fallback with no WASM engine (gosx#233) -----------
//
// A page with no WASM engine never installs window.__gosx_set_shared_signal.
// Before gosx#233, setSignal simply did nothing in that case: an action
// declaring data-gosx-action-signal (or a data-gosx-set click) wrote
// nothing, and every subscriber stayed silent with no error. setSignal now
// falls back to window.__gosx_notify_shared_signal — the same JS-only
// writer 00-textlayout.js already uses for its own store — whenever the
// engine hook is absent or fails.

test("data-gosx-set falls back to window.__gosx_notify_shared_signal when no WASM engine is installed", () => {
  const { listeners, signals, notifications } = runModule({ noSharedSignalWriter: true });
  const row = makeEl({ "data-gosx-set": "$sel", "data-gosx-set-value": "obj-7" }, { tag: "a" });
  fire(listeners.click, row);
  assert.deepEqual(signals, [], "no engine writer means no engine call");
  assert.deepEqual(notifications, [{ name: "$sel", payload: JSON.stringify("obj-7") }]);
});

test("data-gosx-action-signal falls back to window.__gosx_notify_shared_signal when no WASM engine is installed", async () => {
  const { listeners, signals, notifications } = runModule({
    noSharedSignalWriter: true,
    responsePayload: { value: "saved" },
  });
  const btn = makeEl({
    "data-gosx-action": "POST /api/save",
    "data-gosx-action-signal": "$note.status",
  }, { tag: "button" });
  fire(listeners.click, btn);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(signals, []);
  assert.deepEqual(notifications, [{ name: "$note.status", payload: JSON.stringify("saved") }]);
});

test("an installed WASM engine writer wins and setSignal does not also call the JS-only fallback", () => {
  const { listeners, signals, notifications } = runModule({
    sharedSignalWriter: (name, payload) => { signals.push({ name, payload }); return null; },
  });
  const row = makeEl({ "data-gosx-set": "$sel", "data-gosx-set-value": "obj-7" }, { tag: "a" });
  fire(listeners.click, row);
  assert.deepEqual(signals, [{ name: "$sel", payload: JSON.stringify("obj-7") }]);
  assert.deepEqual(notifications, [], "the engine succeeded, so the fallback must not also fire");
});

test("a WASM engine writer that reports an error still reaches subscribers through the fallback", () => {
  const { listeners, signals, notifications } = runModule({
    sharedSignalWriter: (name, payload) => { signals.push({ name, payload }); return "error: island disposed"; },
  });
  const row = makeEl({ "data-gosx-set": "$sel", "data-gosx-set-value": "obj-7" }, { tag: "a" });
  fire(listeners.click, row);
  assert.deepEqual(signals, [{ name: "$sel", payload: JSON.stringify("obj-7") }], "the engine writer still ran once");
  assert.deepEqual(notifications, [{ name: "$sel", payload: JSON.stringify("obj-7") }], "its error routes the write through the fallback too");
});

test("declarative actions publish a core API while retaining the delegated transport", () => {
  const { ctx } = runModule();
  assert.equal(typeof ctx.window.__gosx.actions.run, "function");
  assert.equal(typeof ctx.window.__gosx.actions.parse, "function");
  assert.equal(typeof ctx.window.__gosx.actions.applyResult, "function");
  assert.equal(typeof ctx.window.__gosx.actions.refreshBindings, "function");
  assert.equal(ctx.window.__gosx.actions.openDisclosure, undefined);
  assert.equal(ctx.window.__gosx.actions.closeDisclosure, undefined);
  assert.equal(ctx.window.__gosx.actions.parse("PUT /notes", "POST").method, "PUT");
  assert.equal(ctx.window.__gosx.actions.parse("PUT /notes", "POST").url, "/notes");
  assert.equal(ctx.window.__gosx_declarative_actions, ctx.window.__gosx.actions);
});

test("data-gosx-toggle-target owns attribute and aria state without page JS", () => {
  const drawer = makeEl();
  const trigger = makeEl({
    "data-gosx-toggle-target": "#drawer",
    "data-gosx-toggle-attribute": "data-open",
    "aria-expanded": "false",
  }, { tag: "button" });
  const { listeners } = runModule({ queryMap: { "#drawer": drawer } });
  fire(listeners.click, trigger);
  assert.equal(drawer.getAttribute("data-open"), "true");
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  fire(listeners.click, trigger);
  assert.equal(drawer.hasAttribute("data-open"), false);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
});

test("copy controls work before runtime startup and recover readiness after navigation", async () => {
  const copied: string[] = [];
  const root = makeEl({ "data-gosx-runtime-ready": "false" }, { tag: "html" });
  const setAttribute = root.setAttribute.bind(root);
  let readinessWrites = 0;
  root.setAttribute = (name, value) => {
    if (name === "data-gosx-copy-ready") readinessWrites++;
    setAttribute(name, value);
  };
  const code = { textContent: "fmt.Println(\"Hello, GoSX\")" };
  const status = { textContent: "" };
  const button = makeEl({
    "data-gosx-copy-button": "",
    "data-gosx-copy-label": "Copy",
  }, { tag: "button" });
  const scope = makeEl({ "data-gosx-copy-scope": "" }, {
    children: [button],
    querySelector: (selector) => selector === "pre code" ? code : status,
  });
  const { listeners, ctx } = runModule({
    documentElement: root,
    noSharedSignalWriter: true,
    clipboard: (text) => {
      copied.push(text);
      return Promise.resolve();
    },
  });

  assert.equal(root.getAttribute("data-gosx-copy-ready"), "true");
  assert.equal(root.getAttribute("data-gosx-runtime-ready"), "false");
  const prevented = fire(listeners.click, button);
  assert.equal(prevented, true);
  assert.equal(button.disabled, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(copied, [code.textContent]);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "Copied");
  assert.equal(status.textContent, "Copied code to the clipboard.");
  root.removeAttribute("data-gosx-copy-ready");
  listeners["gosx:navigate"]();
  assert.equal(root.getAttribute("data-gosx-copy-ready"), "true");
  assert.equal(root.getAttribute("data-gosx-runtime-ready"), "false");
  ctx.window.__gosx.actions.refreshBindings();
  ctx.window.__gosx.actions.refreshBindings();
  assert.equal(readinessWrites, 2, "steady refreshes do not repeatedly mutate the root");
});

test("data-gosx-copy-button falls back to a temporary textarea", async () => {
  const code = { textContent: "fmt.Println(\"Hello, GoSX\")" };
  const status = { textContent: "" };
  const button = makeEl({ "data-gosx-copy-button": "" }, { tag: "button" });
  makeEl({ "data-gosx-copy-scope": "" }, {
    children: [button],
    querySelector: (selector) => selector === "pre code" ? code : status,
  });
  let field!: CopyField;
  let removed = false;
  const { listeners } = runModule({
    body: { appendChild: (next) => { field = next; } },
    createElement: (name) => {
      assert.equal(name, "textarea");
      return {
        style: {},
        value: "",
        setAttribute() {},
        select() {},
        remove() { removed = true; },
      };
    },
    execCommand: (command) => command === "copy",
  });

  fire(listeners.click, button);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(field.value, code.textContent);
  assert.equal(removed, true);
  assert.equal(button.textContent, "Copied");
  assert.equal(status.textContent, "Copied code to the clipboard.");
});

test("data-gosx-copy-button reports a failed fallback accurately", async () => {
  const code = { textContent: "fmt.Println(\"Hello, GoSX\")" };
  const status = { textContent: "" };
  const button = makeEl({ "data-gosx-copy-button": "" }, { tag: "button" });
  makeEl({ "data-gosx-copy-scope": "" }, {
    children: [button],
    querySelector: (selector) => selector === "pre code" ? code : status,
  });
  const { listeners } = runModule({
    body: { appendChild() {} },
    createElement: () => ({
      style: {},
      value: "",
      setAttribute() {},
      select() {},
      remove() {},
    }),
    execCommand: () => false,
  });

  fire(listeners.click, button);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(button.textContent, "Try again");
  assert.equal(status.textContent, "Copy failed. Select the code and copy it manually.");
});

test("navigation context binding projects selected source data declaratively", () => {
  const source = makeEl({ "data-title": "Water Lab", "data-slug": "water" }, { tag: "a" });
  const title = makeEl({ "data-gosx-bind-text": "data-title" });
  const root = makeEl({
    "data-gosx-bind-source": ".active",
    "data-gosx-bind-attr": "data-active:data-slug",
  }, { querySelectorAll: () => [title] });
  const { ctx } = runModule({
    queryMap: { ".active": source },
    queryAll: { "[data-gosx-bind-source]": [root] },
  });
  ctx.window.__gosx.actions.refreshBindings();
  assert.equal(root.getAttribute("data-active"), "water");
  assert.equal(title.textContent, "Water Lab");
});

test("data-gosx-action button POSTs, disables during flight, re-enables on settle", async () => {
  const { listeners, fetches } = runModule();
  const btn = makeEl({ "data-gosx-action": "POST /api/x/accept" }, { tag: "button" });
  fire(listeners.click, btn);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].url, "https://app.example/api/x/accept");
  assert.equal(fetches[0].opts.method, "POST");
  assert.equal(btn.disabled, true, "disabled during flight");
  // After the fetch settles (2xx), the button must be usable again so a
  // persistent submit (composer/comment/suggest) can be re-fired without reload.
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(btn.disabled, false, "re-enabled on settle");
});

test("action buttons stay disabled until the response body is available", async (t) => {
  for (const ok of [true, false]) {
    await t.test(ok ? "success" : "HTTP failure", async () => {
      let finishBody!: (body: unknown) => void;
      let readingBody = false;
      const body = new Promise((resolve) => { finishBody = resolve; });
      const response = {
        ok,
        status: ok ? 200 : 422,
        json() { readingBody = true; return body; },
      };
      const { ctx, signals, dispatched } = runModule({ coreRequest: () => Promise.resolve(response) });
      const button = makeEl({ "data-gosx-action-signal": "$result" }, { tag: "button" });
      const pending = ctx.window.__gosx.actions.run(button, "POST", "/publish");
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(readingBody, true, "headers arrived and body consumption started");
      assert.equal(button.disabled, true, "headers alone must not release the button");
      assert.equal(dispatched.length, 0);
      assert.equal(signals.length, 0);

      finishBody({ value: "published" });
      assert.equal(await pending, response);
      assert.equal(button.disabled, false);
      assert.deepEqual(signals, [{ name: "$result", payload: '"published"' }]);
      assert.equal(dispatched.filter((event) => event.type === "gosx:action:result").length, 1);
    });
  }
});

test("action result projection restores focus to an enabled trigger", async () => {
  const target = { innerHTML: "" };
  const { ctx } = runModule({ targetSelector: "#result", target, responsePayload: { html: "<p>Saved</p>" } });
  const button = makeEl({ "data-gosx-action-target": "#result" }, { tag: "button" });
  let focused = false;
  button.focus = () => { assert.equal(button.disabled, false); focused = true; };
  const response = await ctx.window.__gosx.actions.run(button, "POST", "/publish");
  assert.equal(response.ok, true);
  assert.equal(focused, true);
  assert.equal(target.innerHTML, "<p>Saved</p>");
});

test("action buttons become usable again after a request rejects", async () => {
  let fail!: (error: Error) => void;
  const request = new Promise<never>((_, reject) => { fail = reject; });
  const { ctx, dispatched } = runModule({ coreRequest: () => request });
  const button = makeEl({}, { tag: "button" });
  const pending = ctx.window.__gosx.actions.run(button, "POST", "/publish");
  assert.equal(button.disabled, true);
  fail(new Error("connection lost"));
  await pending;
  assert.equal(button.disabled, false);
  assert.equal(dispatched.filter((event) => event.type === "gosx:action:error").length, 1);
});

test("action buttons become usable again when the response body rejects", async () => {
  let failBody!: (error: Error) => void;
  const body = new Promise((_, reject) => { failBody = reject; });
  const response = { ok: true, status: 200, json: () => body };
  const { ctx } = runModule({ coreRequest: () => Promise.resolve(response) });
  const button = makeEl({}, { tag: "button" });
  const pending = ctx.window.__gosx.actions.run(button, "POST", "/publish");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(button.disabled, true);
  failBody(new Error("truncated response body"));
  assert.equal(await pending, response);
  assert.equal(button.disabled, false);
});

test("data-gosx-action form submits via fetch and does not navigate", () => {
  const { listeners, fetches } = runModule();
  const form = makeEl({ "data-gosx-action": "" , method: "POST", action: "/api/x/agent" }, { tag: "form" });
  const prevented = fire(listeners.submit, form);
  assert.equal(prevented, true);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].url, "https://app.example/api/x/agent");
  assert.equal(fetches[0].opts.method, "POST");
});

test("data-gosx-action form includes the clicked submitter value", () => {
  const { listeners, fetches } = runModule();
  const submit = makeEl({ type: "submit", name: "post_action", value: "publish" }, { tag: "button" });
  const form = makeEl({ "data-gosx-action": "", method: "POST", action: "/api/x/post" }, {
    tag: "form",
    submitBtn: submit,
  });
  form._formEntries = [["title", "Hello"]];
  const prevented = listeners.submit({
    target: form,
    submitter: submit,
    preventDefault: () => true,
  });
  assert.equal(prevented, undefined);
  assert.equal(fetches.length, 1);
  assert.equal(String(fetches[0].opts.body), "title=Hello&post_action=publish");
});

test("data-gosx-action form honors submitter formaction and formmethod", () => {
  const { listeners, fetches } = runModule();
  const submit = makeEl({
    type: "submit",
    name: "post_action",
    value: "schedule",
    formaction: "/api/x/schedule",
    formmethod: "PATCH",
  }, { tag: "button" });
  const form = makeEl({ "data-gosx-action": "", method: "POST", action: "/api/x/update" }, {
    tag: "form",
    submitBtn: submit,
  });
  form._formEntries = [["publish_at", "2026-07-29T16:30"]];
  listeners.submit({ target: form, submitter: submit, preventDefault() {} });
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].url, "https://app.example/api/x/schedule");
  assert.equal(fetches[0].opts.method, "PATCH");
  assert.equal(String(fetches[0].opts.body), "publish_at=2026-07-29T16%3A30&post_action=schedule");
});

for (const method of ["GET", "HEAD"]) {
  test(`data-gosx-action ${method} form sends controls in a valid request URL`, async () => {
    const { listeners, fetches, requests, dispatched } = runModule({
      constructRequests: true,
      csrfToken: "private-token",
      baseURI: "https://app.example/operator/",
    });
    const submit = makeEl({ type: "submit", name: "view", value: "list" }, { tag: "button" });
    const form = makeEl({
      "data-gosx-action": "",
      method,
      action: "search?scope=drafts&scope=ready&q=old&tag=old#results",
    }, { tag: "form", submitBtn: submit });
    form._formEntries = [["q", "scene & labels"], ["tag", "go"], ["tag", "web"], ["empty", ""]];
    listeners.submit({ target: form, submitter: submit, preventDefault() {} });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(requests.length, 1, "Fetch Request accepts the submission");
    const request = requests[0];
    const url = new URL(request.url);
    assert.equal(url.pathname, "/operator/search");
    assert.equal(url.hash, "#results");
    assert.deepEqual(url.searchParams.getAll("scope"), ["drafts", "ready"]);
    assert.equal(url.searchParams.get("q"), "scene & labels");
    assert.deepEqual(url.searchParams.getAll("tag"), ["go", "web"]);
    assert.equal(url.searchParams.get("empty"), "");
    assert.equal(url.searchParams.get("view"), "list");
    assert.equal(request.method, method);
    assert.equal(request.body, null);
    assert.equal(request.headers.has("Content-Type"), false);
    assert.equal(request.headers.has("X-CSRF-Token"), false);
    assert.equal("body" in fetches[0].opts, false);
    assert.equal(dispatched.some((event) => event.type === "gosx:action:error"), false);
    assert.equal(form.getAttribute("data-gosx-pending"), null);
  });
}

test("data-gosx-action form honors a GET submitter override through the core transport", () => {
  const calls: Request[] = [];
  const { listeners } = runModule({
    coreRequest(url, opts) {
      calls.push(new Request(url, opts));
      return Promise.resolve({ ok: true, status: 200 });
    },
  });
  const submit = makeEl({
    type: "submit",
    name: "intent",
    value: "preview",
    formaction: "/search?scope=all",
    formmethod: "get",
  }, { tag: "button" });
  const form = makeEl({ "data-gosx-action": "", method: "POST", action: "/save" }, {
    tag: "form", submitBtn: submit,
  });
  form._formEntries = [["q", "galaxy"]];
  listeners.submit({ target: form, submitter: submit, preventDefault() {} });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://app.example/search?scope=all&q=galaxy&intent=preview");
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].body, null);
});

test("data-gosx-action form preserves fields with the submitter name", () => {
  const { listeners, fetches } = runModule();
  const submit = makeEl({ type: "submit", name: "tag", value: "submitter" }, { tag: "button" });
  const form = makeEl({ "data-gosx-action": "", method: "POST", action: "/save" }, {
    tag: "form", submitBtn: submit,
  });
  form._formEntries = [["tag", "first"], ["tag", "second"]];
  listeners.submit({ target: form, submitter: submit, preventDefault() {} });
  assert.deepEqual(new URLSearchParams(fetches[0].opts.body).getAll("tag"), ["first", "second", "submitter"]);
});

test("data-gosx-action form lets the submitter own the patch target", async () => {
  const formTarget = { innerHTML: "<p>form</p>" };
  const buttonTarget = { innerHTML: "<p>button</p>" };
  const submit = makeEl({
    type: "submit",
    name: "post_action",
    value: "publish",
    "data-gosx-action-target": "#button-status",
  }, { tag: "button" });
  const form = makeEl({
    "data-gosx-action": "",
    "data-gosx-action-target": "#form-status",
    method: "POST",
    action: "/api/x/post",
  }, { tag: "form", submitBtn: submit });
  const { listeners } = runModule({
    queryMap: {
      "#form-status": formTarget,
      "#button-status": buttonTarget,
    },
    responsePayload: { html: "<p>Published</p>" },
  });
  listeners.submit({ target: form, submitter: submit, preventDefault() {} });
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(formTarget.innerHTML, "<p>form</p>");
  assert.equal(buttonTarget.innerHTML, "<p>Published</p>");
});

test("data-gosx-action form exposes pending state during request and restores it", async () => {
  let resolveFetch!: () => void;
  const { listeners } = runModule({
    coreRequest() {
      return new Promise((resolve) => {
        resolveFetch = () => resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      });
    },
  });
  const submit = makeEl({ type: "submit" }, { tag: "button" });
  const form = makeEl({
    "data-gosx-action": "",
    "data-gosx-form-state": "idle",
    method: "POST",
    action: "/api/x/post",
  }, { tag: "form", submitBtn: submit });
  listeners.submit({ target: form, submitter: submit, preventDefault() {} });
  assert.equal(form.getAttribute("data-gosx-pending"), "true");
  assert.equal(form.getAttribute("data-gosx-form-state"), "pending");
  resolveFetch();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(form.hasAttribute("data-gosx-pending"), false);
  assert.equal(form.getAttribute("data-gosx-form-state"), "idle");
});

test("a late form body cannot replace a newer result or clear subsequent edits", async () => {
  const target = { innerHTML: "" };
  const input = { value: "original" };
  const button = makeEl({ type: "submit" }, { tag: "button" });
  const form = makeEl({
    "data-gosx-action": "POST /save", "data-gosx-reset": "",
    "data-gosx-action-signal": "$saved", "data-gosx-action-target": "#status",
    "data-gosx-form-state": "editing",
  }, { tag: "form", submitBtn: button, textInputs: [input] });
  const bodies: Array<(result: unknown) => void> = [];
  const env = runModule({
    targetSelector: "#status", target,
    coreRequest: async () => ({
      ok: true, status: 200, json: () => new Promise(resolve => bodies.push(resolve)),
    }),
  });
  fire(env.listeners.submit, form);
  fire(env.listeners.submit, form);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(bodies.length, 2);
  bodies[1]!({ html: "new", value: "new", invalidateTags: ["new"] });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(form.getAttribute("data-gosx-pending"), null);
  assert.equal(form.getAttribute("data-gosx-form-state"), "editing");
  assert.equal(button.disabled, false);
  assert.equal(input.value, "");
  input.value = "next edit";
  bodies[0]!({ html: "old", value: "old", invalidateTags: ["old"] });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(target.innerHTML, "new");
  assert.deepEqual(env.signals.map((s) => s.payload), [JSON.stringify("new")]);
  assert.equal(input.value, "next edit");
  assert.deepEqual(env.dispatched.filter((e) => e.type === "gosx:action:invalidate")
    .map((e) => e.detail.tags![0]), ["new", "old"], "both writes committed on the server");
});

test("superseded form errors keep the current submitter pending and other forms independent", async () => {
  const responses: Array<(body: string, ok: boolean) => void> = [];
  const targets = { "#first": { innerHTML: "" }, "#second": { innerHTML: "" } };
  const env = runModule({
    queryMap: targets,
    coreRequest: () => new Promise(resolve => responses.push((html, ok) =>
      resolve({ ok, status: ok ? 200 : 422, json: async () => ({ html }) }))),
  });
  const button = makeEl({ type: "submit" }, { tag: "button" });
  const first = makeEl({ "data-gosx-action": "POST /save", "data-gosx-action-target": "#first" },
    { tag: "form", submitBtn: button });
  const second = makeEl({ "data-gosx-action": "POST /save", "data-gosx-action-target": "#second" },
    { tag: "form" });
  fire(env.listeners.submit, first);
  fire(env.listeners.submit, first);
  fire(env.listeners.submit, second);
  responses[0]!("old validation errors", false);
  responses[2]!("other saved", true);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(targets["#second"].innerHTML, "other saved");
  assert.equal(targets["#first"].innerHTML, "");
  assert.equal(first.getAttribute("data-gosx-pending"), "true");
  assert.equal(button.disabled, true);
  responses[1]!("current validation errors", false);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(targets["#first"].innerHTML, "current validation errors");
  assert.equal(first.getAttribute("data-gosx-pending"), null);
  assert.equal(button.disabled, false);
});

test("data-gosx-submit-on=change requests its form submit", () => {
  const { listeners } = runModule();
  let submitted = false;
  const form = { requestSubmit: () => { submitted = true; } };
  const input = makeEl({ "data-gosx-submit-on": "change" }, { tag: "input", form });
  fire(listeners.change, input);
  assert.equal(submitted, true);
});

// --- CSRF token attachment (mirrors m31labs.dev/gosx/session.Manager.Protect's
// expected X-CSRF-Token header) ---

test("data-gosx-action click POST attaches X-CSRF-Token when the page carries a csrf-token meta tag", () => {
  const { listeners, fetches } = runModule({ csrfToken: "tok-abc123" });
  const btn = makeEl({ "data-gosx-action": "POST /api/x/accept" }, { tag: "button" });
  fire(listeners.click, btn);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].opts.headers["X-CSRF-Token"], "tok-abc123");
});

test("standard action requests delegate CSRF policy to the core transport", async () => {
  const requests: SentAction[] = [];
  const { listeners } = runModule({
    csrfToken: "tok-core",
    coreRequest(url, opts) {
      requests.push({ url, opts });
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    },
  });
  const btn = makeEl({ "data-gosx-action": "POST /api/core" }, { tag: "button" });
  fire(listeners.click, btn);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].opts.headers["X-CSRF-Token"], undefined);
});

test("data-gosx-action form submit attaches X-CSRF-Token when a csrf-token meta tag is present", () => {
  const { listeners, fetches } = runModule({ csrfToken: "tok-form-1" });
  const form = makeEl({ "data-gosx-action": "", method: "POST", action: "/api/x/agent" }, { tag: "form" });
  fire(listeners.submit, form);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].opts.headers["X-CSRF-Token"], "tok-form-1");
});

test("data-gosx-action attaches X-CSRF-Token for PUT/PATCH/DELETE, not just POST", () => {
  for (const method of ["PUT", "PATCH", "DELETE"]) {
    const { listeners, fetches } = runModule({ csrfToken: "tok-mut" });
    const btn = makeEl({ "data-gosx-action": method + " /api/x/thing" }, { tag: "button" });
    fire(listeners.click, btn);
    assert.equal(fetches.length, 1, method + " should fetch once");
    assert.equal(fetches[0].opts.headers["X-CSRF-Token"], "tok-mut", method + " should carry the token");
  }
});

test("data-gosx-action does not attach X-CSRF-Token for a GET action, even with a token present", () => {
  const { listeners, fetches } = runModule({ csrfToken: "tok-get" });
  const btn = makeEl({ "data-gosx-action": "GET /api/x/refresh" }, { tag: "button" });
  fire(listeners.click, btn);
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].opts.method, "GET");
  assert.equal("X-CSRF-Token" in fetches[0].opts.headers, false, "GET must never carry a CSRF header");
});

test("data-gosx-action omits X-CSRF-Token when no csrf-token meta tag is present (backward compat)", () => {
  // No csrfToken option at all — document.querySelector('meta[name="csrf-token"]')
  // returns null, matching an app that never mounted session.Manager.Protect.
  const { listeners, fetches } = runModule();
  const btn = makeEl({ "data-gosx-action": "POST /api/x/accept" }, { tag: "button" });
  fire(listeners.click, btn);
  assert.equal(fetches.length, 1);
  assert.equal("X-CSRF-Token" in fetches[0].opts.headers, false);
});

test("data-gosx-action omits X-CSRF-Token when the csrf-token meta tag is present but empty", () => {
  const { listeners, fetches } = runModule({ csrfToken: "" });
  const btn = makeEl({ "data-gosx-action": "POST /api/x/accept" }, { tag: "button" });
  fire(listeners.click, btn);
  assert.equal(fetches.length, 1);
  assert.equal("X-CSRF-Token" in fetches[0].opts.headers, false);
});

test("data-gosx-action emits typed result and custom lifecycle events", async () => {
  const { listeners, dispatched, telemetry } = runModule();
  const btn = makeEl({
    "data-gosx-action": "POST /api/save",
    "data-gosx-action-event": "note:saved",
  }, { tag: "button" });
  fire(listeners.click, btn);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(dispatched.map((event) => event.type), ["gosx:action:result", "note:saved"]);
  assert.equal(dispatched[0].detail.url, "/api/save");
  assert.equal(dispatched[0].detail.ok, true);
  assert.equal(telemetry.at(-1)!.category, "action");
  assert.equal(telemetry.at(-1)!.message, "action completed");
});

test("action failures delegate diagnostics and telemetry policy to core", async () => {
  const failures: { operation: string; error: Error; fields: { telemetry: unknown } }[] = [];
  const { listeners } = runModule({
    responseOK: false,
    responseStatus: 503,
    reportFailure(operation, error, fields) {
      failures.push({ operation, error, fields });
    },
  });
  const btn = makeEl({ "data-gosx-action": "POST /api/save" }, { tag: "button" });
  fire(listeners.click, btn);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(failures.length, 1);
  assert.equal(failures[0].operation, "action response");
  assert.match(failures[0].error.message, /503/);
  assert.equal(JSON.stringify(failures[0].fields.telemetry), JSON.stringify({
    method: "POST",
    url: "/api/save",
    status: 503,
  }));
});

test("data-gosx-action transports response values to signals and HTML to a target", async () => {
  const target = { innerHTML: "<p>old</p>" };
  const { listeners, signals } = runModule({
    targetSelector: "#status",
    target,
    responsePayload: { value: "saved", html: "<p>Saved</p>" },
  });
  const btn = makeEl({
    "data-gosx-action": "POST /api/save",
    "data-gosx-action-signal": "$note.status",
    "data-gosx-action-target": "#status",
  }, { tag: "button" });
  fire(listeners.click, btn);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(signals, [{ name: "$note.status", payload: JSON.stringify("saved") }]);
  assert.equal(target.innerHTML, "<p>Saved</p>");
});

test("data-gosx-action delegates target replacement to the core runtime DOM lifecycle", async () => {
  const target = { innerHTML: "<p>old</p>" };
  const replacements: { nextTarget: ActionTarget; html: string }[] = [];
  const { listeners } = runModule({
    targetSelector: "#status",
    target,
    responsePayload: { html: "<p>Saved</p>" },
    replaceRuntimeContent(nextTarget, html) {
      replacements.push({ nextTarget, html });
      nextTarget.innerHTML = html;
      return true;
    },
  });
  const btn = makeEl({
    "data-gosx-action": "POST /api/save",
    "data-gosx-action-target": "#status",
  }, { tag: "button" });
  fire(listeners.click, btn);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(replacements, [{ nextTarget: target, html: "<p>Saved</p>" }]);
});

test("data-gosx-action target patch restores focus without scrolling", async () => {
  const nextButton = makeEl({}, { tag: "button" });
  let focusOptions = null as FocusOptions | null | undefined;
  nextButton.focus = (options) => { focusOptions = options; nextButton.focused = true; };
  const target = {
    innerHTML: "<p>old</p>",
    querySelector: () => nextButton,
  };
  const oldButton = makeEl({
    "data-gosx-action": "POST /api/save",
    "data-gosx-action-target": "#status",
  }, { tag: "button", isConnected: false });
  const { listeners } = runModule({
    targetSelector: "#status",
    target,
    responsePayload: { html: "<button>Saved</button>" },
  });
  fire(listeners.click, oldButton);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(nextButton.focused, true);
  assert.equal(focusOptions && focusOptions.preventScroll, true);
});

// --- end-to-end shared-signal delivery against the real store (gosx#233) ---

test("data-gosx-action-signal delivers to a real window.__gosx_subscribe_shared_signal listener with no WASM engine installed", async () => {
  const { listeners, ctx } = runIntegratedActionsModule({
    responsePayload: { value: "saved-42" },
  });
  assert.equal(typeof ctx.window.__gosx_set_shared_signal, "undefined", "no engine writer is installed");
  assert.equal(typeof ctx.window.__gosx_subscribe_shared_signal, "function", "00-textlayout.js installed the real subscribe API");

  const received: { value: unknown; name: string }[] = [];
  ctx.window.__gosx_subscribe_shared_signal("$note.status", (value: unknown, name: string) => {
    received.push({ value, name });
  }, { immediate: false });

  const btn = makeEl({
    "data-gosx-action": "POST /api/save",
    "data-gosx-action-signal": "$note.status",
  }, { tag: "button" });
  fire(listeners.click, btn);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));

  assert.deepEqual(received, [{ value: "saved-42", name: "$note.status" }]);
});

test("data-gosx-action-signal prefers an installed WASM engine writer and does not double-notify the real store", async () => {
  const { listeners, ctx } = runIntegratedActionsModule({
    responsePayload: { value: "engine-value" },
  });
  const engineCalls: { name: string; valueJSON: string }[] = [];
  // Mirrors client/wasm/main.go's sharedSignalRuntimeFunc: js.Null() (not a
  // string) on success.
  ctx.window.__gosx_set_shared_signal = (name: string, valueJSON: string) => {
    engineCalls.push({ name, valueJSON });
    return null;
  };

  const received: { value: unknown; name: string }[] = [];
  ctx.window.__gosx_subscribe_shared_signal("$note.status", (value: unknown, name: string) => {
    received.push({ value, name });
  }, { immediate: false });

  const btn = makeEl({
    "data-gosx-action": "POST /api/save",
    "data-gosx-action-signal": "$note.status",
  }, { tag: "button" });
  fire(listeners.click, btn);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));

  assert.deepEqual(engineCalls, [{ name: "$note.status", valueJSON: JSON.stringify("engine-value") }]);
  // The engine already owns notifying its own subscribers; the JS-only
  // fallback store must stay untouched, or a subscriber on the engine's own
  // channel would see the write twice.
  assert.deepEqual(received, [], "the JS-only store does not also receive the write when the engine succeeds");
});


test("isolated action requests attach CSRF headers only to the same origin", () => {
  for (const [url, sameOrigin] of [["/save", true], ["https://app.example/save", true], ["//other.example/save", false], ["https://other.example/save", false], ["http://app.example/save", false]]) {
    const { listeners, fetches } = runModule({ csrfToken: "response-token" });
    fire(listeners.click, makeEl({ "data-gosx-action": "POST " + url }, { tag: "button" }));
    assert.equal(fetches.length, 1);
    assert.equal(fetches[0].opts.headers["X-CSRF-Token"], sameOrigin ? "response-token" : undefined);
  }
});

test("isolated actions resolve the document base before attaching CSRF", () => {
 for (const [url, expected, token] of [["/save", "https://other.example/save", undefined], ["save", "https://other.example/forms/save", undefined], ["https://app.example/save", "https://app.example/save", "token"]]) {
  const { listeners, fetches } = runModule({ csrfToken: "token", baseURI: "https://other.example/forms/" });
  fire(listeners.click, makeEl({"data-gosx-action":"POST " + url}, {tag:"button"}));
  assert.equal(fetches[0].url, expected);
  assert.equal(fetches[0].opts.headers["X-CSRF-Token"], token);
 }
});

test("isolated sign-in actions refresh the token before the next mutation", async () => {
 const { listeners, fetches } = runModule({ csrfToken: "before-login", responseToken: "after-login" });
 fire(listeners.click, makeEl({"data-gosx-action":"POST /login"}, {tag:"button"}));
 await new Promise(resolve => setTimeout(resolve, 0));
 fire(listeners.click, makeEl({"data-gosx-action":"POST /save"}, {tag:"button"}));
 assert.equal(fetches[0].opts.headers["X-CSRF-Token"], "before-login");
 assert.equal(fetches[1].opts.headers["X-CSRF-Token"], "after-login");
});

test("declarative attribute bindings cannot overwrite or remove dispatch markers", () => {
  for (const name of ["data-gosx-handler", "data-gosx-path", "data-gosx-on-click", "DATA-GOSX-ON-INPUT", "data-gosx-on-"]) {
    for (const value of ["evil", ""]) {
      const source = makeEl({ "data-value": value });
      const root = makeEl({
        "data-gosx-bind-source": ".active",
        "data-gosx-bind-attr": `${name}:data-value;data-gosx-link:data-value`,
        [name]: "real",
        "data-gosx-link": "trusted",
      });
      const { ctx } = runModule({ queryMap: { ".active": source }, queryAll: { "[data-gosx-bind-source]": [root] } });
      ctx.window.__gosx.actions.refreshBindings();
      assert.equal(root.getAttribute(name), "real", name);
      assert.equal(root.getAttribute("data-gosx-link"), "trusted");
    }
  }
});

test("declarative toggles cannot inject or remove reserved dispatch markers", () => {
  for (const name of ["data-gosx-handler", "data-gosx-path", "DATA-GOSX-ON-CLICK", "data-gosx-on-"]) {
    for (const existing of [null, "real"]) {
      const target = makeEl(existing == null ? {} : { [name]: existing });
      const trigger = makeEl({ "data-gosx-toggle-target": "#target", "data-gosx-toggle-attribute": name });
      const { listeners } = runModule({ queryMap: { "#target": target } });
      fire(listeners.click, trigger);
      assert.equal(target.getAttribute(name), existing, name);
    }
  }
});

test("attribute bindings refuse executable and framework targets before mutation", () => {
 for (const name of ["onclick", "OnError", "ONLOAD", "style", "STYLE", "data-gosx-action", "DATA-GOSX-BIND-ATTR", "data-gosx-on-click", "x y", "x=onclick"]) {
  for (const value of ["alert(1)", "", null]) {
   const source = makeEl(value === null ? {} : { "data-value": value });
   const root = makeEl({ "data-gosx-bind-source": ".active", "data-gosx-bind-attr": name+":data-value", [name]: "original" });
   const { ctx } = runModule({ queryMap: { ".active": source }, queryAll: { "[data-gosx-bind-source]": [root] } });
   ctx.window.__gosx.actions.refreshBindings();
   assert.equal(root.getAttribute(name), "original", name+"="+value);
  }
 }
});

test("attribute bindings use a positive allowlist before writing or removing targets", () => {
 for (const name of ["srcdoc", "SRCDOC", "data", "attributeName", "values", "to", "from", "by", "begin", "end", "keyTimes", "keySplines", "data-csrf", "DATA-CSRF-TOKEN", "class", "id", "name", "src", "action", "formaction", "poster"]) {
  for (const value of ["payload", "", null]) {
   const source = makeEl(value === null ? {} : { "data-value": value });
   const root = makeEl({ "data-gosx-bind-source": ".active", "data-gosx-bind-attr": name+":data-value", [name]: "original" });
   const { ctx } = runModule({ queryMap: { ".active": source }, queryAll: { "[data-gosx-bind-source]": [root] } });
   ctx.window.__gosx.actions.refreshBindings();
   assert.equal(root.getAttribute(name), "original", name+"="+value);
  }
 }
});

test("attribute bindings retain inert targets and their removal semantics", () => {
 for (const name of ["title", "value", "datetime", "disabled", "hidden", "data-app-state", "aria-label"]) {
  for (const value of ["safe", "", null]) {
   const source = makeEl(value === null ? {} : { "data-value": value });
   const root = makeEl({ "data-gosx-bind-source": ".active", "data-gosx-bind-attr": name+":data-value", [name]: "original" });
   const { ctx } = runModule({ queryMap: { ".active": source }, queryAll: { "[data-gosx-bind-source]": [root] } });
   ctx.window.__gosx.actions.refreshBindings();
   assert.equal(root.getAttribute(name), value || null, name+"="+value);
  }
 }
});

test("attribute bindings refuse unsafe URLs and retain safe href values", () => {
 for (const name of ["href", "HREF"]) {
  const safeValues = ["/safe", "https://example.com/img", "http://example.com", "../img", "#item", "?q=javascript:x"];
  for (const value of ["javascript:alert(1)", " JaVaScRiPt:alert(1)", "java\tscript:alert(1)", "java\nscript:alert(1)", "\u0000javascript:alert(1)", "data:text/html,x", "vbscript:x", "mailto:user@example.com", "//evil.example", "/\\evil.example", "\\\\evil.example", ...safeValues]) {
   const source = makeEl({ "data-value": value });
   const root = makeEl({ "data-gosx-bind-source": ".active", "data-gosx-bind-attr": name+":data-value", [name]: "/original" });
   const { ctx } = runModule({ queryMap: { ".active": source }, queryAll: { "[data-gosx-bind-source]": [root] } });
   ctx.window.__gosx.actions.refreshBindings();
   const safe = safeValues.includes(value);
   assert.equal(root.getAttribute(name), safe ? value : "/original", name+"="+value);
  }
 }
});
