// Contract tests for the core server-fragment replacement lifecycle.
import test from "node:test";
import { hostFragmentScope } from "./host-test-source.ts";
import { transpileRuntimeSource } from "./runtime-source.ts";
import assert from "node:assert/strict";
import vm from "node:vm";

type TelemetryRecord = import("./runtime-test-harness.ts").TelemetryRecord;
// The parts of what dom.ts publishes that the tests use.
interface DOMScope {
  root: object;
  signal: AbortSignal;
  query(selector: string): unknown;
  queryAll(selector: string): unknown[];
  contains(node: unknown): boolean;
  listen(target: object, type: string, listener: () => void): () => void;
  own(node: object): () => void;
  portal(node: object): () => void;
  dispatch(type: string, detail: object): void;
  dispose(): void;
}
interface DOMService {
  replace(target: object, html: string): boolean;
  replaceFragment(target: object, fragment: object): boolean;
  reconcile<R extends object>(target: object, updater: (root: unknown) => R): (R & { lifecycle: string }) | null;
  scope(target: object, signal?: AbortSignal): DOMScope;
}
interface DOMWindow {
  __gosx: { [service: string]: unknown; dom?: DOMService };
  __gosx_replace_runtime_content?: DOMService["replace"];
  __gosx_replace_runtime_fragment?: DOMService["replaceFragment"];
  [name: string]: unknown;
}

const moduleSrc = [
  hostFragmentScope,
  transpileRuntimeSource("../runtime/host/dom.ts"),
].join("\n");

test("runtime DOM replacement owns dispose, swap, and enhancement ordering", () => {
  const calls: string[] = [];
  const events: { type: string }[] = [];
  const telemetry: TelemetryRecord[] = [];
  let html = "<p>old</p>";
  const target = {
    id: "fragment",
    get innerHTML() { return html; },
    set innerHTML(value) { html = value; calls.push("swap"); },
  };
  const body = { id: "body" };
  const document = {
    body,
    documentElement: body,
    dispatchEvent(event: { type: string }) { events.push(event); },
  };
  const window: DOMWindow = {
    __gosx: {
      reportIssue() {},
      motion: {
      disposeAll(root: unknown) {
        calls.push("dispose-motion");
        assert.equal(root, target);
      },
      mountAll(root: unknown) {
        calls.push("mount-motion");
        assert.equal(root, target);
      },
    },
    textLayout: {
      disposeAll(root: unknown) {
        calls.push("dispose-text");
        assert.equal(root, target);
      },
      mountAll(root: unknown) {
        calls.push("mount-text");
        assert.equal(root, target);
      },
      },
    },
    __gosx_emit(level: string, category: string, message: string, fields: unknown) {
      telemetry.push({ level, category, message, fields });
    },
    __gosx_dispose_declarative_regions(root: unknown, options: { preserveRoot: boolean }) {
      calls.push("dispose-regions");
      assert.equal(root, target);
      assert.equal(options.preserveRoot, true);
    },
    __gosx_dispose_runtime_surfaces(root: unknown) {
      calls.push("dispose-surfaces");
      assert.equal(root, target);
    },
    __gosx_mount_stream_templates(root: unknown) {
      calls.push("mount-streams");
      assert.equal(root, target);
    },
    __gosx_apply_scene_command_scripts(root: unknown) {
      calls.push("apply-scene");
      assert.equal(root, target);
    },
    __gosx_mount_runtime_surfaces(root: unknown) {
      calls.push("mount-surfaces");
      assert.equal(root, target);
    },
    __gosx_mount_declarative_regions(root: unknown) {
      calls.push("mount-regions");
      assert.equal(root, target);
    },
  };
  class CustomEvent {
    declare type: string;
    declare detail: unknown;
    constructor(type: string, init: { detail?: unknown } = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  const context = { window, document, CustomEvent, AbortController, console };
  vm.createContext(context);
  vm.runInContext(moduleSrc, context);

  const replaced = context.window.__gosx_replace_runtime_content!(target, "<p>new</p>");
  assert.equal(replaced, true);
  assert.equal(html, "<p>new</p>");
  assert.deepEqual(calls, [
    "dispose-motion",
    "dispose-text",
    "dispose-regions",
    "dispose-surfaces",
    "swap",
    "mount-streams",
    "apply-scene",
    "mount-motion",
    "mount-text",
    "mount-surfaces",
    "mount-regions",
  ]);
  assert.equal(events.map((event) => event.type).join(","), "gosx:runtime:content:before,gosx:runtime:content:after");
  assert.equal(telemetry.at(-1)!.category, "runtime-dom");
  assert.equal(context.window.__gosx.dom!.replace, context.window.__gosx_replace_runtime_content);
  assert.equal(typeof context.window.__gosx.dom!.reconcile, "function");
});

test("runtime DOM reconciliation brackets product updates with lifecycle cleanup", () => {
  const calls: string[] = [];
  const events: { type: string }[] = [];
  const target = { id: "preview" };
  const body = { id: "body" };
  const document = {
    body,
    documentElement: body,
    dispatchEvent(event: { type: string }) { events.push(event); },
  };
  const window: DOMWindow = {
    __gosx: {},
    __gosx_dispose_runtime_surfaces(root: unknown) {
      assert.equal(root, target);
      calls.push("dispose");
    },
    __gosx_mount_runtime_surfaces(root: unknown) {
      assert.equal(root, target);
      calls.push("mount");
    },
  };
  class CustomEvent {
    declare type: string;
    declare detail: unknown;
    constructor(type: string, init: { detail?: unknown } = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  const context = { window, document, CustomEvent, AbortController, console };
  vm.createContext(context);
  vm.runInContext(moduleSrc, context);

  const result = context.window.__gosx.dom!.reconcile(target, (root: unknown) => {
    assert.equal(root, target);
    calls.push("update");
    return { firstChanged: 2, changed: true };
  })!;

  assert.deepEqual(calls, ["dispose", "update", "mount"]);
  assert.equal(result.firstChanged, 2);
  assert.equal(result.changed, true);
  assert.equal(result.lifecycle, "mounted");
  assert.equal(events.map((event) => event.type).join(","), "gosx:runtime:content:before,gosx:runtime:content:after");
});

test("runtime DOM fragment replacement disposes the marker and mounts every inserted element", () => {
  const calls: string[] = [];
  const events: { type: string }[] = [];
  const inserted = { nodeType: 1, id: "resolved" };
  const fragment = { childNodes: [inserted] };
  const target: { id: string; parentNode?: object } = { id: "slot" };
  const parent = {
    replaceChild(next: unknown, previous: unknown) {
      assert.equal(next, fragment);
      assert.equal(previous, target);
      calls.push("swap");
    },
  };
  target.parentNode = parent;
  const document = {
    body: { id: "body" },
    documentElement: { id: "body" },
    dispatchEvent(event: { type: string }) { events.push(event); },
  };
  const window: DOMWindow = {
    __gosx: {
      motion: {
        disposeAll(root: unknown) { assert.equal(root, target); calls.push("dispose-motion"); },
        mountAll(root: unknown) { assert.equal(root, inserted); calls.push("mount-motion"); },
      },
      textLayout: {
        disposeAll(root: unknown) { assert.equal(root, target); calls.push("dispose-text"); },
        mountAll(root: unknown) { assert.equal(root, inserted); calls.push("mount-text"); },
      },
    },
    __gosx_dispose_declarative_regions(root: unknown, options: { preserveRoot: boolean }) {
      assert.equal(root, target);
      assert.equal(options.preserveRoot, false);
      calls.push("dispose-regions");
    },
    __gosx_dispose_runtime_surfaces(root: unknown) {
      assert.equal(root, target);
      calls.push("dispose-surfaces");
    },
    __gosx_mount_runtime_surfaces(root: unknown) {
      assert.equal(root, inserted);
      calls.push("mount-surfaces");
    },
    __gosx_mount_declarative_regions(root: unknown) {
      assert.equal(root, inserted);
      calls.push("mount-regions");
    },
  };
  class CustomEvent {
    declare type: string;
    declare detail: unknown;
    constructor(type: string, init: { detail?: unknown } = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  const context = { window, document, CustomEvent, AbortController, console };
  vm.createContext(context);
  vm.runInContext(moduleSrc, context);

  assert.equal(context.window.__gosx.dom!.replaceFragment(target, fragment), true);
  assert.deepEqual(calls, [
    "dispose-motion",
    "dispose-text",
    "dispose-regions",
    "dispose-surfaces",
    "swap",
    "mount-motion",
    "mount-text",
    "mount-surfaces",
    "mount-regions",
  ]);
  assert.equal(events.map((event) => event.type).join(","), "gosx:runtime:content:before,gosx:runtime:content:after");
  assert.equal(context.window.__gosx_replace_runtime_fragment, context.window.__gosx.dom!.replaceFragment);
});

test("scoped DOM bridge owns queries, events, dispatch, and parent abort cleanup", () => {
  const removed: string[] = [];
  const dispatched: { type: string; detail: unknown }[] = [];
  const listeners = new Map<string, { listener: EventListener; options: AddEventListenerOptions }>();
  const target = {
    ownerDocument: {
      dispatchEvent(event: { type: string; detail: unknown }) { dispatched.push(event); },
    },
    addEventListener(type: string, listener: EventListener, options: AddEventListenerOptions) {
      listeners.set(type, { listener, options });
    },
    removeEventListener(type: string, listener: EventListener) {
      removed.push(type);
      if (listeners.get(type)?.listener === listener) listeners.delete(type);
    },
    querySelector(selector: string) { return selector === ".child" ? "child" : null; },
    querySelectorAll(selector: string) { return selector === ".child" ? ["child", "other"] : []; },
    contains(node: string) { return node === "child"; },
  };
  const body = { id: "body" };
  const document = {
    body,
    documentElement: body,
    dispatchEvent(event: { type: string; detail: unknown }) { dispatched.push(event); },
  };
  const window: DOMWindow = { __gosx: {} };
  class CustomEvent {
    declare type: string;
    declare detail: unknown;
    constructor(type: string, init: { detail?: unknown } = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  const context = { window, document, CustomEvent, AbortController, console };
  vm.createContext(context);
  vm.runInContext(moduleSrc, context);

  const parent = new AbortController();
  const scope = context.window.__gosx.dom!.scope(target, parent.signal);
  assert.equal(scope.root, target);
  assert.equal(scope.query(".child"), "child");
  assert.equal(Array.from(scope.queryAll(".child")).join(","), "child,other");
  assert.equal(scope.contains("child"), true);
  assert.equal(scope.contains("missing"), false);

  const listener = () => {};
  scope.listen(target, "input", listener);
  assert.equal(listeners.get("input")!.options.signal, scope.signal);
  scope.dispatch("gosx:test", { value: 1 });
  assert.equal(dispatched[0].type, "gosx:test");
  assert.deepEqual(dispatched[0].detail, { value: 1 });

  parent.abort();
  assert.equal(scope.signal.aborted, true);
  assert.deepEqual(removed, ["input"]);
  assert.equal(listeners.size, 0);
});

test("scoped DOM bridge owns and removes portal nodes outside the surface root", () => {
  interface Portal { parentNode: { removeChild(node: Portal): void } | null; }
  const removed: Portal[] = [];
  const portal: Portal = {
    parentNode: {
      removeChild(node) {
        removed.push(node);
        node.parentNode = null;
      },
    },
  };
  const target = { id: "surface" };
  const document = {
    body: target,
    documentElement: target,
    dispatchEvent() {},
  };
  const window: DOMWindow = { __gosx: {} };
  class CustomEvent {
    declare type: string;
    declare detail: unknown;
    constructor(type: string, init: { detail?: unknown } = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }
  const context = { window, document, CustomEvent, AbortController, console };
  vm.createContext(context);
  vm.runInContext(moduleSrc, context);

  const scope = context.window.__gosx.dom!.scope(target);
  const release = scope.portal(portal);
  assert.equal(typeof release, "function");
  release();
  assert.deepEqual(removed, [portal]);

  const secondPortal: Portal = {
    parentNode: {
      removeChild(node) {
        removed.push(node);
        node.parentNode = null;
      },
    },
  };
  scope.own(secondPortal);
  scope.dispose();
  assert.deepEqual(removed, [portal, secondPortal]);
});
