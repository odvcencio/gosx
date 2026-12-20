// @ts-check
// GoSX browser host: managed DOM lifecycle.
// 26-runtime-dom.js — one core lifecycle for replacing server-rendered HTML.
//
// Actions, regions, and future browser surfaces can replace a fragment without
// each reimplementing the same dispose → swap → enhance sequence. The bridge
// deliberately stays HTML-first: callers can continue to provide complete
// server-rendered fallback markup and opt into the runtime only when bootstrap
// is present.
type DomCleanup = () => void;

interface DomOwnedNodeRecord {
  node: Node;
  remove: boolean;
}

interface DomMotionLike {
  disposeAll?: (host: Element) => unknown;
  mountAll?: (host: Element) => unknown;
}

interface DomRuntimeLike {
  _lifecycleDepth?: number;
  beginTransaction?: () => void;
  endTransaction?: () => void;
}

interface DomGlobalLike {
  dom?: DomRuntimeLike | null;
  motion?: DomMotionLike | null;
  textLayout?: DomMotionLike | null;
  reportFailure?: (operation: string, error: unknown, metadata: Record<string, unknown>) => unknown;
  reportIssue?: (issue: Record<string, unknown>) => unknown;
}

interface DomWindowLike {
  __gosx?: DomGlobalLike | null;
  __gosx_runtime_dom?: DomRuntimeLike | null;
  __gosx_emit?: (level: string, scope: string, message: string, fields: Record<string, unknown>) => unknown;
  __gosx_apply_scene_command_scripts?: (host: Element) => unknown;
}

interface DomHostLike {
  regions?: {
    dispose?: (host: Element, options: { preserveRoot: boolean }) => unknown;
    mount?: (host: Element) => unknown;
  } | null;
  surfaces?: {
    dispose?: (host: Element) => unknown;
    mount?: (host: Element) => unknown;
  } | null;
  stream?: {
    consume?: (host: Element) => unknown;
  } | null;
  dom?: DomRuntimeLike | null;
}

interface DomCompatibilityLike {
  forward: (name: string, args: unknown[]) => unknown;
  install: (name: string, value: unknown) => unknown;
}

interface DomScopeLike {
  root: Element;
  signal: AbortSignal | null;
  listen: (target: EventTarget | null | undefined, type: string, listener: (event: Event) => void, options?: boolean | AddEventListenerOptions) => DomCleanup;
  on: (target: EventTarget | null | undefined, type: string, listener: (event: Event) => void, options?: boolean | AddEventListenerOptions) => DomCleanup;
  query: (selector: string) => Element | null;
  queryAll: (selector: string) => Element[];
  contains: (node: Node | null | undefined) => boolean;
  own: (node: Node | null | undefined, options?: { remove?: boolean } | null) => DomCleanup;
  portal: (node: Node | null | undefined, options?: { remove?: boolean } | null) => DomCleanup;
  dispatch: (type: string, detail: unknown) => void;
  dispose: () => void;
  abort: () => void;
}

(function () {
  "use strict";

  if (typeof window === "undefined" || typeof document === "undefined") return;
  if ((window as unknown as DomWindowLike).__gosx_runtime_dom) return;

  function linkAbort(parent: AbortSignal | null | undefined, child: AbortController | null | undefined): DomCleanup {
    if (!parent || !child || typeof parent.addEventListener !== "function") return function () {};
    if (parent.aborted) {
      child.abort();
      return function () {};
    }
    const onAbort = () => child.abort();
    parent.addEventListener("abort", onAbort, { once: true });
    return () => {
      if (typeof parent.removeEventListener === "function") parent.removeEventListener("abort", onAbort);
    };
  }

  // A scoped DOM bridge gives optional surfaces the same lifecycle discipline
  // as the core HTML replacement path. It is intentionally small: products
  // own their semantics, while GoSX owns listener cleanup, query scoping, and
  // parent-signal composition.
  function createDOMScope(root: Element | null | undefined, parentSignal: AbortSignal | null | undefined): DomScopeLike {
    const host = root || document.body || document.documentElement;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const cleanups = new Set<DomCleanup>();
    const ownedNodes = new Map<Node, DomOwnedNodeRecord>();
    const parentCleanup = linkAbort(parentSignal, controller);
    const removeOwnedNode = (node: Node | null | undefined): void => {
      if (!node) return;
      if (node.parentNode && typeof node.parentNode.removeChild === "function") {
        node.parentNode.removeChild(node);
      } else if (typeof (node as unknown as ChildNode).remove === "function") {
        (node as unknown as ChildNode).remove();
      }
    };
    const own = (node: Node | null | undefined, options?: { remove?: boolean } | null): DomCleanup => {
      if (!node) return function () {};
      const config: { remove?: boolean } = options || {};
      const record = { node, remove: config.remove !== false };
      ownedNodes.set(node, record);
      const release = () => {
        if (ownedNodes.get(node) !== record) return;
        ownedNodes.delete(node);
        if (record.remove) removeOwnedNode(node);
      };
      return release;
    };
    const listen = (target: EventTarget | null | undefined, type: string, listener: (event: Event) => void, options?: boolean | AddEventListenerOptions): DomCleanup => {
      if (!target || typeof target.addEventListener !== "function") return function () {};
      const config: AddEventListenerOptions = typeof options === "boolean" ? { capture: options } : Object.assign({}, options || {}) as unknown as AddEventListenerOptions;
      if (controller) config.signal = controller.signal;
      target.addEventListener(type, listener, config);
      const cleanup: DomCleanup = () => {
        target.removeEventListener(type, listener, typeof options === "boolean" ? options : config);
        cleanups.delete(cleanup);
      };
      cleanups.add(cleanup);
      return cleanup;
    };
    const clearScope = (): void => {
      for (const cleanup of Array.from(cleanups)) cleanup();
      cleanups.clear();
      for (const record of Array.from(ownedNodes.values())) {
        if (record.remove) removeOwnedNode(record.node);
      }
      ownedNodes.clear();
      parentCleanup();
    };
    const dispose = (): void => {
      if (controller) {
        controller.abort();
        return;
      }
      clearScope();
    };
    if (controller) {
      if (controller.signal.aborted) clearScope();
      else controller.signal.addEventListener("abort", clearScope, { once: true });
    }
    return {
      root: host,
      signal: controller ? controller.signal : parentSignal || null,
      listen,
      on: listen,
      query(selector: string) {
        return host && typeof host.querySelector === "function" ? host.querySelector(selector) : null;
      },
      queryAll(selector: string) {
        return host && typeof host.querySelectorAll === "function" ? Array.from(host.querySelectorAll(selector)) : [];
      },
      contains(node: Node | null | undefined) {
        return !!(host && typeof host.contains === "function" && host.contains(node as Node | null));
      },
      // Own a node mounted outside the surface root (for example, a dialog
      // portaled to document.body). Releasing the returned handle removes it;
      // disposing the scope releases every owned node automatically.
      own,
      portal: own,
      dispatch(type: string, detail: unknown) {
        const targetDocument = host && host.ownerDocument ? host.ownerDocument : document;
        if (targetDocument && typeof targetDocument.dispatchEvent === "function" && typeof CustomEvent === "function") {
          targetDocument.dispatchEvent(new CustomEvent(type, { detail }));
        }
      },
      dispose,
      abort: dispose,
    };
  }

  function emit(type: string, detail: unknown): void {
    if (typeof document.dispatchEvent !== "function" || typeof CustomEvent !== "function") return;
    document.dispatchEvent(new CustomEvent(type, { detail }));
  }

  function observe(level: string, message: string, fields?: Record<string, unknown> | null): void {
    const gosxWindow = window as unknown as DomWindowLike;
    if (typeof gosxWindow.__gosx_emit !== "function") return;
    gosxWindow.__gosx_emit(level, "runtime-dom", message, fields || {});
  }

  function reportRuntimeDOMFailure(operation: string, target: Element, error: unknown, fields?: Record<string, unknown> | null): unknown {
    const metadata: Record<string, unknown> = Object.assign({
      scope: "runtime-dom",
      type: "replace",
      fallback: "server",
      element: target,
    }, fields || {}) as unknown as Record<string, unknown>;
    const gosxGlobal = (window as unknown as DomWindowLike).__gosx;
    if (gosxGlobal && typeof gosxGlobal.reportFailure === "function") {
      return gosxGlobal.reportFailure(operation, error, metadata);
    }
    if (gosxGlobal && typeof gosxGlobal.reportIssue === "function") {
      return gosxGlobal.reportIssue(Object.assign({ error }, metadata) as unknown as Record<string, unknown>);
    }
    console.error("[gosx] runtime DOM operation failed:", error);
    return null;
  }

  function disposeRuntimeContent(root: Element | null | undefined, options?: { preserveRegionRoot?: boolean } | null): Element {
    const host = root || document.body || document.documentElement;
    const config: { preserveRegionRoot?: boolean } = options || {};
    const gosxGlobal = (window as unknown as DomWindowLike).__gosx;
    const hostApi = gosxHost as unknown as DomHostLike;
    if (gosxGlobal && gosxGlobal.motion && typeof gosxGlobal.motion.disposeAll === "function") {
      gosxGlobal.motion.disposeAll(host);
    }
    if (gosxGlobal && gosxGlobal.textLayout && typeof gosxGlobal.textLayout.disposeAll === "function") {
      gosxGlobal.textLayout.disposeAll(host);
    }
    if (hostApi.regions && typeof hostApi.regions.dispose === "function") {
      hostApi.regions.dispose(host, {
        preserveRoot: config.preserveRegionRoot === true,
      });
    }
    if (hostApi.surfaces && typeof hostApi.surfaces.dispose === "function") {
      hostApi.surfaces.dispose(host);
    }
    return host;
  }

  function mountRuntimeContent(root: Element | null | undefined): Element | null {
    const host = root || document.body || document.documentElement;
    if (!host) return null;
    const gosxWindow = window as unknown as DomWindowLike;
    const gosxGlobal = gosxWindow.__gosx;
    const hostApi = gosxHost as unknown as DomHostLike;
    if (hostApi.stream && typeof hostApi.stream.consume === "function") {
      hostApi.stream.consume(host);
    } else {
      (gosxHostCompatibility as unknown as DomCompatibilityLike).forward("__gosx_mount_stream_templates", [host]);
    }
    if (typeof gosxWindow.__gosx_apply_scene_command_scripts === "function") {
      gosxWindow.__gosx_apply_scene_command_scripts(host);
    }
    if (gosxGlobal && gosxGlobal.motion && typeof gosxGlobal.motion.mountAll === "function") {
      gosxGlobal.motion.mountAll(host);
    }
    if (gosxGlobal && gosxGlobal.textLayout && typeof gosxGlobal.textLayout.mountAll === "function") {
      gosxGlobal.textLayout.mountAll(host);
    }
    if (hostApi.surfaces && typeof hostApi.surfaces.mount === "function") {
      hostApi.surfaces.mount(host);
    }
    if (hostApi.regions && typeof hostApi.regions.mount === "function") {
      hostApi.regions.mount(host);
    }
    return host;
  }

  function replaceRuntimeContent(target: Element | null | undefined, html: unknown): boolean {
    if (!target || typeof target.innerHTML !== "string") return false;
    emit("gosx:runtime:content:before", { target });
    observe("debug", "runtime content replacement started", { target: target.id || "" });
    disposeRuntimeContent(target, { preserveRegionRoot: true });
    try {
      target.innerHTML = String(html == null ? "" : html);
      mountRuntimeContent(target);
      emit("gosx:runtime:content:after", { target });
      observe("info", "runtime content replacement completed", { target: target.id || "" });
      return true;
    } catch (error) {
      reportRuntimeDOMFailure("replace", target, error);
      emit("gosx:runtime:content:error", { target, error });
      observe("error", "runtime content replacement failed", { target: target.id || "" });
      return false;
    }
  }

  // Replace a marker element with a DocumentFragment while preserving the
  // framework-owned lifecycle. HTML replacement can keep a region root and
  // mount one host; streamed templates replace the marker itself and may
  // contain several top-level nodes, so each inserted element becomes a new
  // mount root after the old marker is disposed.
  function replaceRuntimeFragment(target: Element | null | undefined, fragment: DocumentFragment | null | undefined): boolean {
    if (!target || !target.parentNode || !fragment) return false;
    const parent = target.parentNode;
    const inserted = fragment.childNodes ? Array.from(fragment.childNodes) : [];
    const detail = { target, mode: "fragment" };
    emit("gosx:runtime:content:before", detail);
    observe("debug", "runtime fragment replacement started", { target: target.id || "" });
    disposeRuntimeContent(target, { preserveRegionRoot: false });
    try {
      if (typeof target.replaceWith === "function") {
        target.replaceWith(fragment);
      } else if (typeof parent.replaceChild === "function") {
        parent.replaceChild(fragment, target);
      } else {
        return false;
      }
      for (const node of inserted) {
        if (node && node.nodeType === 1) mountRuntimeContent(node as unknown as Element);
      }
      const after = Object.assign({}, detail, { nodes: inserted });
      emit("gosx:runtime:content:after", after);
      observe("info", "runtime fragment replacement completed", {
        target: target.id || "",
        nodes: inserted.length,
      });
      return true;
    } catch (error) {
      reportRuntimeDOMFailure("replace-fragment", target, error, { type: "stream" });
      emit("gosx:runtime:content:error", Object.assign({}, detail, { error }));
      observe("error", "runtime fragment replacement failed", { target: target.id || "" });
      return false;
    }
  }

  // Wrap a product-owned DOM reconciliation in the same lifecycle used for
  // server fragment replacement. The updater runs after old enhancements are
  // disposed and before the new subtree is mounted, so streaming surfaces do
  // not need to manually close dialogs, abort work, or re-run sibling
  // enhancers after changing their HTML.
  function reconcileRuntimeContent(target: Element | null | undefined, updater: ((target: Element) => unknown) | null | undefined, options?: { preserveRegionRoot?: boolean } | null): Record<string, unknown> | null {
    if (!target || typeof updater !== "function") return null;
    const config: { preserveRegionRoot?: boolean } = options || {};
    const detail = { target, mode: "reconcile" };
    emit("gosx:runtime:content:before", detail);
    observe("debug", "runtime content reconciliation started", { target: target.id || "" });
    disposeRuntimeContent(target, {
      preserveRegionRoot: config.preserveRegionRoot !== false,
    });
    const existingDOM: DomRuntimeLike | null | undefined = (window as unknown as DomWindowLike).__gosx_runtime_dom;
    if (existingDOM && typeof existingDOM.beginTransaction === "function") {
      existingDOM.beginTransaction();
    }
    try {
      const result = updater(target);
      mountRuntimeContent(target);
      emit("gosx:runtime:content:after", Object.assign({}, detail, { result }));
      observe("info", "runtime content reconciliation completed", { target: target.id || "" });
      if (result && typeof result === "object") {
        return Object.assign({}, result, { lifecycle: "mounted" }) as unknown as Record<string, unknown>;
      }
      return { changed: true, result, lifecycle: "mounted" };
    } catch (error) {
      reportRuntimeDOMFailure("reconcile", target, error, { type: "reconcile" });
      emit("gosx:runtime:content:error", Object.assign({}, detail, { error }));
      observe("error", "runtime content reconciliation failed", { target: target.id || "" });
      return null;
    } finally {
      if (existingDOM && typeof existingDOM.endTransaction === "function") {
        existingDOM.endTransaction();
      }
    }
  }

  const domWindow = window as unknown as DomWindowLike;
  const existingDOM: DomRuntimeLike = domWindow.__gosx && domWindow.__gosx.dom && typeof domWindow.__gosx.dom === "object"
    ? domWindow.__gosx.dom
    : {};
  const runtimeDOM = Object.assign(existingDOM, {
    mount: mountRuntimeContent,
    dispose: disposeRuntimeContent,
    replace: replaceRuntimeContent,
    replaceFragment: replaceRuntimeFragment,
    reconcile: reconcileRuntimeContent,
    scope: createDOMScope,
    beginTransaction() {
      existingDOM._lifecycleDepth = Number(existingDOM._lifecycleDepth || 0) + 1;
    },
    endTransaction() {
      existingDOM._lifecycleDepth = Math.max(0, Number(existingDOM._lifecycleDepth || 0) - 1);
    },
    inTransaction() {
      return Number(existingDOM._lifecycleDepth || 0) > 0;
    },
  });
  (gosxHost as unknown as DomHostLike).dom = runtimeDOM;
  (window as unknown as DomWindowLike).__gosx!.dom = runtimeDOM;
  const domCompatibility = gosxHostCompatibility as unknown as DomCompatibilityLike;
  domCompatibility.install("__gosx_mount_runtime_content", mountRuntimeContent);
  domCompatibility.install("__gosx_dispose_runtime_content", disposeRuntimeContent);
  domCompatibility.install("__gosx_replace_runtime_content", replaceRuntimeContent);
  domCompatibility.install("__gosx_replace_runtime_fragment", replaceRuntimeFragment);
  domCompatibility.install("__gosx_reconcile_runtime_content", reconcileRuntimeContent);
  domCompatibility.install("__gosx_runtime_dom", runtimeDOM);
})();
