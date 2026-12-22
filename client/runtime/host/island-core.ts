// @ts-check
// GoSX browser host: island-only core patching and lifecycle.
declare function gosxBasePathURL(path: string): string;
  declare function gosxRequest(input: any, init?: any): Promise<any>;

// The four patch kinds an ahead-of-time island emits. The focus, caret,
// boolean-attribute and URL rules are those of patch.ts. Kinds follow vm.PatchKind.
  const CORE_BOOL_ATTRS = new Set([
    "allowfullscreen", "alpha", "async", "autofocus", "autoplay",
    "checked", "controls", "default", "defer", "disabled",
    "formnovalidate", "headingreset", "hidden", "inert", "ismap",
    "itemscope", "loop", "multiple", "muted", "nomodule", "novalidate",
    "open", "playsinline", "readonly", "required", "reversed", "selected",
    "shadowrootclonable", "shadowrootcustomelementregistry",
    "shadowrootdelegatesfocus", "shadowrootserializable",
  ]);
  const CORE_BOOL_PROPS: Record<string, string> = {
    allowfullscreen: "allowFullscreen", formnovalidate: "formNoValidate",
    headingreset: "headingReset", ismap: "isMap", itemscope: "itemScope",
    nomodule: "noModule", novalidate: "noValidate", playsinline: "playsInline",
    readonly: "readOnly", shadowrootclonable: "shadowRootClonable",
    shadowrootcustomelementregistry: "shadowRootCustomElementRegistry",
    shadowrootdelegatesfocus: "shadowRootDelegatesFocus",
    shadowrootserializable: "shadowRootSerializable",
  };

  // An ahead-of-time island only emits class, id, title, data-*, aria-*,
  // tabindex, value and boolean attributes, so only the framework data-gosx URL
  // attributes need the base path.
  function coreAttributeValue(name: string, value: string) {
    if (/^data-gosx-(engine-bytecode|region-(src|url)|revalidate-src|live-src|scene3d-.*-url)$/.test(name)
      && value.charAt(0) === "/" && value.charAt(1) !== "/" && value.charAt(1) !== "\\") {
      return gosxBasePathURL(value);
    }
    return value;
  }

  function coreApplyPatch(root: any, op: any) {
    let target: any = resolveDOMPath(root, op.path);
    if (!target && op.kind === 0) target = createMissingDOMTextNode(root, op.path);
    if (!target) return;
    if (op.kind === 0) {
      target.textContent = op.text;
      return;
    }
    if (op.kind === 8) {
      if (target.value === op.text) return;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      target.value = op.text;
      if (document.activeElement === target && start !== null) {
        target.selectionStart = Math.min(start, op.text.length);
        target.selectionEnd = Math.min(end, op.text.length);
      }
      return;
    }
    const name = op.attrName;
    if (!name || (gosxHost as any).attributes.isReservedDispatchName(name)) return;
    const normalized = String(name).toLowerCase();
    const property = CORE_BOOL_PROPS[normalized] || normalized;
    if (op.kind === 2) {
      target.removeAttribute(name);
      if (CORE_BOOL_ATTRS.has(normalized)) {
        if (property in target) target[property] = false;
      } else if (name === "value") target.value = "";
      return;
    }
    if (op.kind !== 1) return;
    const value = coreAttributeValue(normalized, String(op.text));
    if (normalized === "hidden" && value.toLowerCase() === "until-found") {
      target.setAttribute(name, "until-found");
    } else if (CORE_BOOL_ATTRS.has(normalized)) {
      target.setAttribute(name, "");
      if (property in target) target[property] = true;
    } else if (name === "value") target.value = value;
    else target.setAttribute(name, value);
  }

  function coreNodePath(root: any, node: any) {
    const path: number[] = [];
    while (node && node !== root) {
      const parent = node.parentNode;
      if (!parent) return null;
      const index = Array.prototype.indexOf.call(parent.childNodes, node);
      if (index < 0) return null;
      path.unshift(index);
      node = parent;
    }
    return node === root ? path : null;
  }

  function coreWalkPath(node: any, path: number[] | null) {
    if (!path) return null;
    for (const index of path) {
      node = node.childNodes[index];
      if (!node) return null;
    }
    return node;
  }

  // A text patch on an element replaces its children, so the focused node and
  // its selection can be replaced under the user.
  function coreSaveFocus(root: any) {
    const active: any = document.activeElement;
    if (!active || active === document.body || active === document.documentElement || !root.contains(active)) return null;
    const state: any = { element: active, id: active.id || null, tagName: active.tagName, start: null, end: null, path: null, range: null };
    if (active.isContentEditable && typeof window.getSelection === "function") {
      const selection = window.getSelection();
      if (selection && selection.anchorNode && selection.focusNode && root.contains(selection.anchorNode) && root.contains(selection.focusNode)) {
        const anchor = coreNodePath(root, selection.anchorNode);
        const focus = coreNodePath(root, selection.focusNode);
        if (anchor && focus) state.range = [anchor, selection.anchorOffset, focus, selection.focusOffset];
      }
    }
    try {
      if (active.selectionStart !== undefined) {
        state.start = active.selectionStart;
        state.end = active.selectionEnd;
      }
    } catch (_: any) {}
    if (!state.id) state.path = coreNodePath(root, active);
    return state;
  }

  function coreRestoreFocus(root: any, state: any) {
    if (!state) return;
    let target: any = state.element;
    if (!root.contains(target)) {
      target = state.id ? document.getElementById(state.id) : coreWalkPath(root, state.path);
      if (!target || !root.contains(target) || target.tagName !== state.tagName) return;
    }
    target.focus();
    if (state.start !== null && state.start !== undefined) {
      try {
        target.selectionStart = state.start;
        target.selectionEnd = state.end;
      } catch (_: any) {}
    }
    if (state.range && typeof window.getSelection === "function") {
      const selection = window.getSelection();
      const anchor = coreWalkPath(root, state.range[0]);
      const focus = coreWalkPath(root, state.range[2]);
      if (selection && anchor && focus && typeof selection.setBaseAndExtent === "function") {
        try { selection.setBaseAndExtent(anchor, state.range[1], focus, state.range[3]); } catch (_: any) {}
      }
    }
  }

  function coreApplyPatches(islandID: string, ops: any[]) {
    const wrapper: any = document.getElementById(islandID);
    if (!wrapper || !ops || ops.length === 0) return;
    const root = wrapper.firstElementChild || wrapper;
    const focus = coreSaveFocus(root);
    for (const op of ops) coreApplyPatch(root, op);
    coreRestoreFocus(root, focus);
  }

  // Lifecycle. The full runtime replaces this bootstrap when a later page
  // needs it; see loadManagedScript in navigation.ts.
  const corePage: any = (window as any).__gosx;

  async function coreBootstrapPage() {
    corePage.ready = false;
    let manifest: any = null;
    const node = document.getElementById("gosx-manifest");
    if (node) {
      try {
        manifest = JSON.parse(String(node.textContent || ""));
      } catch (error) {
        console.error("[gosx] failed to parse the page manifest:", error);
      }
    }
    if (manifest) await (gosxHost as any).hydration.hydrateAll(manifest);
    corePage.ready = true;
    document.dispatchEvent(new CustomEvent("gosx:ready"));
  }

  function coreDisposePage() {
    for (const islandID of Array.from(corePage.islands?.keys() || [])) {
      (gosxHost as any).islands.dispose(islandID);
    }
    corePage.ready = false;
  }

  // Forms and actions rely on this transport to send the csrf-token meta value.
  // A full bootstrap that replaces the core keeps it.
  corePage.request ||= gosxRequest;

  function coreActivate() {
    corePage.partialBootstrap = "islands";
    (gosxHost as any).patch = Object.assign((gosxHost as any).patch || {}, { apply: coreApplyPatches });
    (gosxHost as any).lifecycle = Object.assign((gosxHost as any).lifecycle || {}, {
      bootstrapPage: coreBootstrapPage,
      disposePage: coreDisposePage,
    });
    (gosxHostCompatibility as any).install("__gosx_bootstrap_page", coreBootstrapPage);
    (gosxHostCompatibility as any).install("__gosx_dispose_page", coreDisposePage);
  }

  // The core holds no document or window listeners of its own: disposePage has
  // already removed every island listener.
  function coreRetire() {
    corePage.partialBootstrap = undefined;
  }

  corePage.reportIssue ||= function (issue: any) {
    console.error("[gosx] " + (issue && issue.message), (issue && issue.error) || "");
  };
  corePage.islands ||= new Map();
  (corePage.partialBootstraps ||= {}).islands = { activate: coreActivate, retire: coreRetire };
  coreActivate();
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", coreBootstrapPage);
  } else {
    coreBootstrapPage();
  }
