// @ts-check
// GoSX browser host: on-demand navigation loader.
//
// A page whose markup needs no live navigation feature carries this small
// script in place of the navigation runtime. The runtime loads on the first
// sign that it is needed: link intent, a managed link click, a managed form
// submit, a history traversal, or a call to the navigation API.
(function () {
  "use strict";

  const w = window as any;
  const d = document;
  const gosx = w.__gosx;
  const host = gosx.host;
  if (host.navigation || host.navigationLoader) return;

  const tag: any = d.currentScript || d.querySelector?.("script[data-gosx-navigation]");
  if (!tag || !tag.getAttribute("data-gosx-navigation-runtime-url")) return;
  // An exported page writes these relative to itself, and by the time the
  // runtime loads (on Back, say) the location may already be another page's.
  const urls: Record<string, string> = { "data-gosx-navigation": "true" };
  for (const part of ["runtime", "cues", "countdown", "reorder", "transfer"]) {
    const name = "data-gosx-navigation-" + part + "-url";
    const value = tag.getAttribute(name);
    if (value) urls[name] = new URL(value, w.location.href).href;
  }
  const source = urls["data-gosx-navigation-runtime-url"];

  let loading: Promise<any> | null = null;
  let api: any = null;
  const pendingForms = new Set<any>();
  const nonce = tag.nonce || tag.getAttribute("nonce") || "";

  function withoutHash(value: any) {
    return String(value).split("#")[0];
  }
  let lastDocumentURL = withoutHash(w.location.href);

  function load(): Promise<any> {
    if (api) return Promise.resolve(api);
    if (!loading) {
      loading = host.scripts.load({
        src: source,
        attributes: urls,
        nonce(script: any) { if (nonce) script.setAttribute("nonce", nonce); script.nonce = nonce; },
        ready() { return host.navigation; },
        failure() { return new Error("failed to load " + source); },
      }).then(function (runtime: any) {
        if (!runtime) throw new Error("navigation runtime did not start");
        api = runtime;
        detach();
        return runtime;
      }).catch(function (error: any) {
        loading = null;
        throw error;
      });
    }
    return loading!;
  }

  function report(error: any) {
    console.error("[gosx] navigation runtime unavailable:", error);
  }

  function url(value: any) {
    try {
      const parsed = new URL(String(value || w.location.href), w.location.href);
      const current = new URL(w.location.href);
      return /^https?:$/.test(parsed.protocol) && parsed.origin === current.origin ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  // The same link rules the runtime applies, so the loader never claims a
  // click the runtime would have left to the browser.
  function link(node: any): any {
    for (; node && node.getAttribute; node = node.parentNode) {
      if (node.hasAttribute("data-gosx-native")) return null;
      const href = node.getAttribute("href");
      const plain = String(node.tagName).toUpperCase() === "A";
      if (!node.hasAttribute("data-gosx-link") && !(plain && href)) continue;
      if (!href || href[0] === "#" || node.getAttribute("target") || node.hasAttribute("download")) return null;
      return url(href) ? node : null;
    }
    return null;
  }

  function onClick(event: any) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = link(event.target);
    if (!anchor) return;
    const target = url(anchor.getAttribute("href"))!;
    // A fragment of the current document stays a native scroll.
    if (target.hash && withoutHash(target.href) === withoutHash(w.location.href)) return;
    event.preventDefault();
    load().then(
      function (runtime: any) { runtime.followLink(anchor); },
      function (error: any) { report(error); w.location.href = target.href; },
    );
  }

  // Mirrors isManagedFormElement in navigation.ts.
  function managedForm(form: any, submitter: any) {
    if (!form || !form.getAttribute) return false;
    const attribute = function (name: string) {
      const override = submitter && submitter.getAttribute && submitter.getAttribute("form" + name);
      return String(override || form.getAttribute(name) || "");
    };
    if (form.hasAttribute("data-gosx-native") || submitter?.hasAttribute?.("data-gosx-native")) return false;
    if (attribute("target")) return false;
    const method = (attribute("method") || "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") return false;
    const action = url(attribute("action"));
    if (!action) return false;
    if (form.hasAttribute("data-gosx-form")) return true;
    if (form.hasAttribute("data-gosx-managed")) {
      return String(form.getAttribute("data-gosx-managed")).trim().toLowerCase() !== "false";
    }
    return method === "GET" || /\/__actions\/[^/]+\/?$/.test(action.pathname);
  }

  function onSubmit(event: any) {
    const form = event.target;
    const submitter = event.submitter || null;
    if (event.defaultPrevented || !managedForm(form, submitter)) return;
    event.preventDefault();
    if (pendingForms.has(form)) return;
    pendingForms.add(form);
    load().then(
      function (runtime: any) { pendingForms.delete(form); runtime.followForm(form, submitter); },
      function (error: any) { pendingForms.delete(form); report(error); form.submit(); },
    );
  }

  function onIntent(event: any) {
    const anchor = link(event.target);
    if (!anchor || anchor.getAttribute("data-gosx-prefetch") === "off") return;
    const trigger = event.type === "focusin" ? "focus" : "hover";
    load().then(function (runtime: any) { runtime.prefetchLink(anchor, trigger); }, report);
  }

  function onPopState(event: any) {
    const next = withoutHash(w.location.href);
    if (next === lastDocumentURL) return;
    lastDocumentURL = next;
    load().then(
      function (runtime: any) { runtime.popState(event); },
      function (error: any) { report(error); w.location.reload(); },
    );
  }

  const intents = ["mouseover", "focusin", "touchstart"];
  function listen(method: "addEventListener" | "removeEventListener") {
    d[method]("click", onClick);
    d[method]("submit", onSubmit);
    for (const type of intents) d[method](type, onIntent);
    w[method]("popstate", onPopState);
  }
  function detach() {
    listen("removeEventListener");
  }
  listen("addEventListener");

  function forward(method: string) {
    return function (...args: any[]) {
      return load().then(function (runtime: any) { return runtime[method](...args); });
    };
  }
  function snapshot() {
    if (api) return api.getState();
    const current = url(w.location.href);
    return {
      phase: "idle",
      currentURL: String(w.location.href),
      currentPath: current ? current.pathname : "/",
      pendingURL: "",
      reducedData: false,
      coarsePointer: false,
    };
  }

  // gosxHost.navigation stays unset: the runtime installs itself only when it
  // finds no navigation API there.
  const stub = {
    navigate: forward("navigate"),
    submitAction: forward("submitAction"),
    revalidate: forward("revalidate"),
    getState: snapshot,
    getFetchEpoch() { return api ? api.getFetchEpoch() : { started: 0, applied: 0 }; },
    refresh: snapshot,
    refreshState: snapshot,
    debugCueLog() { return []; },
  };
  gosx.navigation = stub;
  host.compatibility.install("__gosx_page_nav", stub);
  host.compatibility.install("__gosx_submit_action", stub.submitAction);
  host.navigationLoader = { load };

  const path = url(w.location.href)?.pathname || "/";
  const root = d.documentElement;
  for (const node of [root, d.body]) {
    node?.setAttribute("data-gosx-navigation-state", "idle");
    node?.setAttribute("data-gosx-navigation-current-path", path);
  }
  // A link to this page, or to a section above it, carries a current marker
  // that only the runtime writes.
  for (const anchor of Array.from(d.querySelectorAll?.("a[href]") || []) as any[]) {
    const target = link(anchor) && url(anchor.getAttribute("href"));
    if (target && (target.pathname === path || (target.pathname !== "/" && path.startsWith(target.pathname.replace(/\/$/, "") + "/")))) {
      load().catch(report);
      break;
    }
  }
})();
