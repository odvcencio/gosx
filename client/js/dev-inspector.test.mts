import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

type Listeners = Record<string, ((event: object) => void)[]>;

interface FakeNode {
  tagName: string; id: string; className: string; textContent: string; value: string; checked: boolean;
  style: Record<string, string>; attrs: Record<string, string>; children: FakeNode[]; listeners: Listeners;
  parentNode: FakeNode | null;
  setAttribute(k: string, v: unknown): void;
  getAttribute(k: string): string | null;
  appendChild(c: FakeNode): FakeNode;
  removeChild(c: FakeNode): void;
  addEventListener(ev: string, fn: (event: object) => void): void;
  removeEventListener(): void;
  contains(target: FakeNode): boolean;
  querySelectorAll(sel: string): FakeNode[];
  querySelector(sel: string): FakeNode | null;
}

function makeNode(tag: string) {
  const n: FakeNode = {
    tagName: String(tag || "DIV").toUpperCase(),
    id: "",
    className: "",
    textContent: "",
    value: "",
    checked: false,
    style: {},
    attrs: {},
    children: [],
    listeners: {},
    parentNode: null,
    setAttribute(k, v) {
      this.attrs[k] = String(v);
      if (k === "id") this.id = String(v);
    },
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    },
    appendChild(c) {
      c.parentNode = this;
      this.children.push(c);
      return c;
    },
    removeChild(c) {
      const idx = this.children.indexOf(c);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        c.parentNode = null;
      }
    },
    addEventListener(ev, fn) {
      (this.listeners[ev] = this.listeners[ev] || []).push(fn);
    },
    removeEventListener() {},
    contains(target) {
      if (target === this) return true;
      return this.children.some((c) => c.contains && c.contains(target));
    },
    querySelectorAll(sel) {
      const out: FakeNode[] = [];
      const attrMatch = sel.match(/^\[([^\]=]+)(?:="([^"]*)")?\]$/);
      const tagAttrMatch = sel.match(/^a\[href\]$/);
      const walk = (node: FakeNode) => {
        if (!node || !node.children) return;
        for (const ch of node.children) {
          if (attrMatch) {
            const val = ch.getAttribute && ch.getAttribute(attrMatch[1]);
            if (val !== null && (attrMatch[2] === undefined || val === attrMatch[2])) out.push(ch);
          } else if (tagAttrMatch && ch.tagName === "A" && ch.getAttribute("href") !== null) {
            out.push(ch);
          }
          walk(ch);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };
  let html = "";
  Object.defineProperty(n, "innerHTML", {
    get() { return html; },
    set(v) {
      html = String(v);
      if (v === "") n.children = [];
    },
  });
  return n;
}

function collectText(node: FakeNode | null) {
  if (!node) return "";
  let s = node.textContent || "";
  for (const c of (node.children || [])) s += " " + collectText(c);
  return s;
}

function findById(root: FakeNode, id: string): FakeNode | null {
  if (!root) return null;
  if (root.id === id) return root;
  for (const ch of (root.children || [])) {
    const hit = findById(ch, id);
    if (hit) return hit;
  }
  return null;
}

/** The page global that the inspector script runs in, with the members that this file adds or reads. */
interface InspectorPage {
  [name: string]: unknown;
  addEventListener?(ev: string, fn: (event: object) => void): void;
  dispatchEvent?(ev: { type: string; detail?: object }): void;
  __gosx_inspector?: { open(): void; getTab(): string };
}

function createHarness({ surfaces = [] }: { surfaces?: string[] } = {}) {
  const docRoot = makeNode("HTML");
  const head = makeNode("HEAD");
  const body = makeNode("BODY");
  docRoot.appendChild(head);
  docRoot.appendChild(body);

  const winListeners: Listeners = {};
  const docListeners: Listeners = {};
  const document = {
    documentElement: docRoot,
    head,
    body,
    activeElement: null,
    createElement: (tag: string) => makeNode(tag),
    createDocumentFragment: () => makeNode("FRAG"),
    getElementById: (id: string) => findById(docRoot, id),
    querySelectorAll: (sel: string) => docRoot.querySelectorAll(sel),
    querySelector: (sel: string) => docRoot.querySelector(sel),
    addEventListener: (ev: string, fn: (event: object) => void) => { (docListeners[ev] = docListeners[ev] || []).push(fn); },
    removeEventListener: () => {},
  };

  const sandbox: InspectorPage = {
    console: { info() {}, warn() {}, error() {}, debug() {} },
    document,
    location: { pathname: "/demos/configurator", search: "?slot=2" },
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
  };
  const sharedMap = new Map([
    ["$configSlot", { peek: () => 2 }],
  ]);
  const aotSignals = { "$themeMode": { get: () => "dark" } };

  const islands = new Map([
    ["slot-1", { id: "slot-1", component: "SlotControl", backend: "aot-esm", hydrate: "visible", hydrated: true }],
    ["chart-2", { id: "chart-2", component: "TelemetryChart", backend: "wasm", hydrate: "idle", status: "pending" }],
  ]);

  sandbox.window = sandbox;
  sandbox.addEventListener = (ev, fn) => { (winListeners[ev] = winListeners[ev] || []).push(fn); };
  sandbox.removeEventListener = () => {};
  sandbox.dispatchEvent = (ev) => {
    for (const fn of (winListeners[ev.type] || [])) fn(ev);
  };
  sandbox.__gosxSharedSignals = aotSignals;
  sandbox.__gosx = { islands, sharedSignals: sharedMap };

  if (surfaces.length) {
    sandbox.__gosx_scene3d_debug = {
      listSurfaces: () => surfaces.map((id) => ({ id, backend: "webgl2" })),
      inspect: (id: string) => ({ id, backend: "webgl2", mounts: [{ engineID: id }] }),
    };
  }

  // Populate DOM with document contract, route links, declarative action, and island markers.
  const contractEl = makeNode("SCRIPT");
  contractEl.setAttribute("data-gosx-document-contract", "");
  contractEl.textContent = JSON.stringify({
    pattern: "/demos/configurator",
    layer: "enhanced",
    routes: ["/", "/docs/islands", "/demos/configurator"],
  });
  body.appendChild(contractEl);

  const linkEl = makeNode("A");
  linkEl.setAttribute("href", "/docs/islands");
  body.appendChild(linkEl);

  const actForm = makeNode("FORM");
  actForm.setAttribute("data-gosx-action", "POST /__actions/save-slot");
  actForm.setAttribute("data-gosx-action-signal", "$configSlot");
  actForm.setAttribute("data-gosx-action-target", "#slot-panel");
  body.appendChild(actForm);

  const src = fs.readFileSync(path.resolve("server/devtools_inspector.js"), "utf8");
  vm.runInNewContext(src, sandbox, { filename: "server/devtools_inspector.js" });

  return { sandbox, body, winListeners };
}

test("Inspector Web Inspector opens on Web tab when no Scene3D canvas exists and renders islands, signals, routes, and actions", () => {
  const { sandbox, body } = createHarness({ surfaces: [] });
  const inspector = sandbox.__gosx_inspector!;
  inspector.open();

  assert.equal(inspector.getTab(), "web");
  sandbox.dispatchEvent!({ type: "gosx:action:commit", detail: { url: "/__actions/save-slot" } });

  const panel = findById(body, "inspector-panel");
  assert.ok(panel, "expected inspector panel mounted");
  const text = collectText(panel);
  for (const want of [
    "Web Inspector",
    "SlotControl",
    "AOT (ESM)",
    "visible",
    "hydrated",
    "TelemetryChart",
    "WASM",
    "idle",
    "pending",
    "$configSlot [shared]",
    "$themeMode [aot]",
    "/demos/configurator",
    "/docs/islands",
    "POST /__actions/save-slot",
    "/__actions/save-slot",
  ]) {
    assert.ok(text.includes(want), `expected Web Inspector output to contain ${JSON.stringify(want)}, got:\n${text}`);
  }
});

test("Inspector defaults to Scene3D when surfaces exist and toggles cleanly to Web Inspector", () => {
  const { sandbox, body } = createHarness({ surfaces: ["viewport-1"] });
  const inspector = sandbox.__gosx_inspector!;
  inspector.open();

  assert.equal(inspector.getTab(), "scene3d");

  const webBtn = body.querySelector('[data-inspector-tab="web"]');
  assert.ok(webBtn && webBtn.listeners.click, "expected clickable Web Inspector tab button");
  webBtn.listeners.click[0]({});

  assert.equal(inspector.getTab(), "web");
  const text = collectText(findById(body, "inspector-panel"));
  assert.ok(text.includes("SlotControl") && text.includes("TelemetryChart"));
});
