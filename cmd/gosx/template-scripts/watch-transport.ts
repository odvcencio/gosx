// The parts of the runtime document API this script reads.
interface WatchDocumentState {
  page?: { pattern?: string; path?: string };
  assets?: { runtime?: { bootstrapMode?: string }; scripts?: unknown[] };
  enhancement?: { navigation?: boolean; bootstrap?: boolean; ready?: boolean };
}
interface WatchDocumentAPI {
  get?: () => WatchDocumentState | null;
  observe?: (listener: (state: unknown, reason: unknown) => void) => void;
}
interface WatchGlobals {
  __gosx?: { document?: WatchDocumentAPI };
  __gosx_runtime_watch_transport?: { render?: (trigger: string) => void };
}

(function() {
  "use strict";

  const KEY = "__gosx_runtime_watch_transport";

  function currentPath() {
    if (!window.location) {
      return "/";
    }
    return String(window.location.pathname || "/")
      + String(window.location.search || "")
      + String(window.location.hash || "");
  }

  function text(value: unknown, fallback: string) {
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
    if (value == null) {
      return fallback;
    }
    return String(value);
  }

  function watchRoot() {
    return document.querySelector("[data-runtime-watch]");
  }

  function setField(root: Element | null, name: string, value: string) {
    if (!root) {
      return;
    }
    const node = root.querySelector('[data-runtime-watch-field="' + name + '"]');
    if (node) {
      node.textContent = value;
    }
  }

  const host = window as unknown as WatchGlobals;

  function snapshot(trigger: string) {
    const documentAPI = host.__gosx && host.__gosx.document;
    const state = documentAPI && typeof documentAPI.get === "function" ? documentAPI.get() : null;
    const runtime: { bootstrapMode?: string } = state && state.assets && state.assets.runtime ? state.assets.runtime : {};
    const enhancement: NonNullable<WatchDocumentState["enhancement"]> = state && state.enhancement ? state.enhancement : {};
    const scripts = state && state.assets && Array.isArray(state.assets.scripts) ? state.assets.scripts : [];

    return {
      trigger: text(trigger, "load"),
      page: state && state.page ? text(state.page.pattern || state.page.path, currentPath()) : currentPath(),
      path: currentPath(),
      navigation: enhancement.navigation ? "enabled" : "disabled",
      bootstrap: text(runtime.bootstrapMode, enhancement.bootstrap ? "bootstrap" : "none"),
      ready: enhancement.ready ? "ready" : "booting",
      scripts: String(scripts.length),
    };
  }

  function render(trigger: string) {
    const root = watchRoot();
    if (!root) {
      return;
    }
    const state = snapshot(trigger);
    root.setAttribute("data-runtime-watch-ready", state.ready);
    setField(root, "trigger", state.trigger);
    setField(root, "page", state.page);
    setField(root, "path", state.path);
    setField(root, "navigation", state.navigation);
    setField(root, "bootstrap", state.bootstrap);
    setField(root, "scripts", state.scripts);
  }

  function install() {
    render("load");
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function onReady() {
        document.removeEventListener("DOMContentLoaded", onReady);
        render("dom:ready");
      });
    }
    document.addEventListener("gosx:ready", function() {
      render("gosx:ready");
    });
    document.addEventListener("gosx:navigate", function() {
      render("gosx:navigate");
    });
    if (host.__gosx && host.__gosx.document && typeof host.__gosx.document.observe === "function") {
      host.__gosx.document.observe(function(_state, reason) {
        render("document:" + text(reason, "refresh"));
      });
    }
  }

  const installed = host[KEY];
  if (installed && typeof installed.render === "function") {
    installed.render("reenter");
    return;
  }

  host[KEY] = { render };
  install();
})();
