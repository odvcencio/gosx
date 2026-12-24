// @ts-check
// GoSX browser host: soft-navigation lifecycle.
(function() {
  "use strict";

  const gosxHost = window.__gosx.host;
  const gosxHostCompatibility = gosxHost.compatibility;

  if (gosxHost.navigation && typeof gosxHost.navigation.navigate === "function") {
    return;
  }

  // Enhanced navigation stays in this document. Its native fallback must also
  // work through redirects and destinations without matching CSS opt-in. Some
  // browsers reject an inbound native transition before exposing it on
  // pagereveal, so catching that event's promises cannot make the path safe.
  // Own the outbound promises, then synchronously skip the native animation;
  // document navigation itself proceeds normally. Never filter global errors.
  function observeNativeViewTransition(event: any) {
    const transition = event && event.viewTransition;
    if (!transition) return;
    const settled = function(error: any) {
      if (error && (error.name === "AbortError" || error.name === "InvalidStateError")) return;
      if (typeof console !== "undefined" && typeof console.warn === "function") console.warn("[gosx] native view transition failed", error);
    };
    for (const promise of [transition.ready, transition.finished, transition.updateCallbackDone]) {
      if (promise && typeof promise.catch === "function") promise.catch(settled);
    }
    if (event.type === "pageswap" && typeof transition.skipTransition === "function") {
      transition.skipTransition();
    }
  }
  window.addEventListener("pageswap", observeNativeViewTransition);
  window.addEventListener("pagereveal", observeNativeViewTransition);

  const HEAD_START = "gosx-head-start";
  const HEAD_END = "gosx-head-end";
  const SCRIPT_ROLE = "data-gosx-script";
  const LINK_ATTR = "data-gosx-link";
  // EnableNavigation owns safe same-origin navigation by default. Authors can
  // put data-gosx-native on a link or form when native browser submission or
  // document navigation is intentional (downloads, integration hand-offs,
  // server streaming, and similar cases).
  const NATIVE_ATTR = "data-gosx-native";
  // id is the primary reconciliation key. data-gosx-key gives repeated or
  // generated markup the same stable identity contract without requiring an
  // addressable fragment target.
  const NAVIGATION_KEY_ATTR = "data-gosx-key";
  const LINK_STATE_ATTR = "data-gosx-link-state";
  const LINK_CURRENT_ATTR = "data-gosx-link-current";
  const LINK_CURRENT_POLICY_ATTR = "data-gosx-link-current-policy";
  const LINK_PREFETCH_STATE_ATTR = "data-gosx-prefetch-state";
  const LINK_MANAGED_CURRENT_ATTR = "data-gosx-aria-current-managed";
  const FORM_ATTR = "data-gosx-form";
  // FORM_MANAGED_SHORTHAND_ATTR is the .gsx template shorthand for the full
  // managed-form contract (gosx#179). The server expands it into FORM_ATTR
  // and the rest of the contract at render time when it can — see
  // gosx.ManagedFormShorthandTruthy and route.fileManagedFormShorthandTruthy
  // in the Go source — but a form built by client-side JS (an island's
  // re-render, or hand-authored markup that bypasses gosx rendering
  // entirely) never passes through that expansion. The runtime accepts the
  // shorthand directly at the matching level so those forms are still
  // discovered and intercepted.
  const FORM_MANAGED_SHORTHAND_ATTR = "data-gosx-managed";
  const FORM_MODE_ATTR = "data-gosx-form-mode";
  const FORM_STATE_ATTR = "data-gosx-form-state";
  const FORM_QUEUE_ATTR = "data-gosx-queue";
  const FORM_PENDING_ATTR = "data-gosx-pending";
  const FORM_PROJECT_ATTR = "data-gosx-form-project";
  const FORM_ERROR_DESCRIPTION_ATTR = "data-gosx-form-error-describedby";
  const PREFETCH_ATTR = "data-gosx-prefetch";
  const NAVIGATION_BEACON_ATTR = "data-gosx-navigation-beacon";
  const NAV_STATE_ATTR = "data-gosx-navigation-state";
  const NAV_CURRENT_PATH_ATTR = "data-gosx-navigation-current-path";
  const NAV_PENDING_URL_ATTR = "data-gosx-navigation-pending-url";
  const REVALIDATE_INTERVAL_ATTR = "data-gosx-revalidate-interval";
  const REVALIDATE_SRC_ATTR = "data-gosx-revalidate-src";
  const COUNTDOWN_ATTR = "data-gosx-countdown";
  const COUNTDOWN_THEN_ATTR = "data-gosx-countdown-then";
  // Declarative reorder (data-gosx-reorder, gosx#212). See the "Declarative
  // reorder" section below for the full contract; these are the attribute,
  // class, and field-name constants it reads and writes.
  const REORDER_CONTAINER_ATTR = "data-gosx-reorder";
  const REORDER_ITEM_ATTR = "data-gosx-reorder-item";
  const REORDER_HANDLE_ATTR = "data-gosx-reorder-handle";
  // Declarative fixed-target transfer (data-gosx-transfer). Unlike reorder,
  // transfer never changes the DOM optimistically: a source is picked up and
  // a fixed target is selected, then the managed action response owns the
  // authoritative reconciliation (normally a redirect or region refresh).
  const TRANSFER_ROOT_ATTR = "data-gosx-transfer";
  const TRANSFER_SOURCE_ATTR = "data-gosx-transfer-source";
  const TRANSFER_HANDLE_ATTR = "data-gosx-transfer-handle";
  const TRANSFER_TARGET_ATTR = "data-gosx-transfer-target";
  const TRANSFER_ELIGIBLE_FOR_ATTR = "data-gosx-transfer-eligible-for";
  // Both pointer gesture primitives use the same edge-scroll geometry: the
  // edge zone is measured inward from a scroll container's border box and the
  // fastest speed is reached at that box's edge. Keep the reorder aliases for
  // its public API/tests while transfer reuses the exact same constants.
  const AUTOSCROLL_EDGE_PX = 48;
  const AUTOSCROLL_MAX_PX = 18;
  const AUTOSCROLL_TICK_MS = 16;
  const REORDER_AUTOSCROLL_EDGE_PX = AUTOSCROLL_EDGE_PX;
  const REORDER_AUTOSCROLL_MAX_PX = AUTOSCROLL_MAX_PX;
  const MAIN_ATTR = "data-gosx-main";
  const ANNOUNCE_ATTR = "data-gosx-announce";
  const ANNOUNCER_ATTR = "data-gosx-announcer";
  const MANAGED_FOCUS_ATTR = "data-gosx-focus-managed";
  // A page opts into visible managed-action feedback by rendering one toast
  // host. The runtime owns semantics and lifecycle; applications own visual
  // styling through the stable gosx-toast class hooks.
  const TOAST_HOST_ATTR = "data-gosx-toast-host";
  const TOAST_ATTR = "data-gosx-toast";
  const TOAST_KIND_ATTR = "data-gosx-toast-kind";
  const TOAST_DISMISS_ATTR = "data-gosx-toast-dismiss";
  const TOAST_SUCCESS_LIFETIME_MS = 6000;
  const TOAST_MAX_VISIBLE = 4;
  const NAV_INLINE_REPLAY_ATTR = "data-gosx-navigation-replay";
  const NAV_INLINE_REPLAYED_ATTR = "data-gosx-navigation-replayed";
  const URL_ATTRS = ["href", "src", "action", "poster"];
  // These elements own browser/runtime state that cannot be reconstructed by
  // synchronizing HTML attributes and child text alone. Non-reused roots are
  // replaced after the outgoing page lifecycle has disposed them; reusable
  // engine mounts are adopted explicitly by replaceBody instead.
  const NAVIGATION_UNSAFE_ROOT_ATTRS = [
    "data-gosx-island",
    "data-gosx-engine",
    "data-gosx-engine-bytecode",
    "data-gosx-runtime-surface",
  ];
  const SUBMITTER_ATTRS = {
    formAction: "formaction",
    formMethod: "formmethod",
    formTarget: "formtarget",
  };
  // A prefetched page never revalidates on its own, so a stale entry can
  // outlive the session that time-boxed its content (rotating tokens,
  // bucketed data). PAGE_CACHE_TTL_MS bounds how long a cached page answers
  // before the next lookup treats it as a miss and refetches.
  const PAGE_CACHE_TTL_MS = 5 * 60 * 1000;
  const PAGE_CACHE_MAX_ENTRIES = 50;
  const PAGE_CACHE_OPT_OUT_META = "gosx-page-cache";
  const PAGE_CACHE_OPT_OUT_VALUE = "no-store";
  const scriptCache: any = gosxHost.navigationScriptCache || new Map();
  const pageCache: any = gosxHost.navigationPageCache || new Map();
  // The CSP header authorizes the nonce from the document that booted this
  // runtime. A fetched document's nonce belongs to a response header the live
  // document never received, so it must never become the authorization source
  // after a managed-head swap. Capture the active value exactly once, including
  // the meaningful "no nonce" case.
  let activeDocumentNonce = "";
  let activeDocumentNonceCaptured = false;
  let navigationState = {
    phase: "idle",
    currentURL: String(window.location && window.location.href || ""),
    pendingURL: "",
  };
  let navigationSequence = 0;
  let navigationFetchStarted = 0;
  let navigationFetchApplied = 0;
  let activeNavigationController: any = null;
  let activeNavigationURL = "";
  let activeNavigationCommit: any = null;
  let announceSeq = 0;
  let formErrorSeq = 0;
  let toastSeq = 0;
  let navigationFrameSequence = 0;
  // A Set (not a WeakSet) so its size doubles as the "a managed form
  // submission is in flight" signal periodic revalidation reads — see
  // navigationOrFormSubmissionInFlight below. submitForm's try/finally keeps
  // every entry reliably removed once its submission settles.
  // form -> outstanding submissions (more than one only for queued forms).
  const pendingManagedForms: Map<any, any> = new Map();
  const managedFormSubmissions: WeakMap<any, any> = new WeakMap();
  const sentNavigationBeacons: Set<any> = new Set();
  let revalidateTimerHandle: any = null;
  let revalidateSrc = "";
  let revalidateHasBaseline = false;
  let revalidateLastBody: any = null;
  // revalidateGeneration is bumped every time setupPageRevalidation runs
  // (page boot and every soft navigation). pollRevalidateSrc captures it
  // before its fetch and re-checks it after: a poll that started on the
  // page this counter belonged to, but settles after navigation moved on,
  // discards its response instead of writing a baseline (or triggering a
  // revalidate) for whatever page is current now.
  let revalidateGeneration = 0;
  let revalidateIntervalMs = 0;
  // Set the instant the document goes hidden, cleared on the next visible
  // transition. Backs the visibilitychange catch-up tick below.
  let revalidateHiddenSince: any = null;
  // True while pollRevalidateSrc's own fetch/text() awaits are unresolved.
  // Guards against an interval tick or visibility catch-up starting a
  // second overlapping poll before the first one has settled.
  let revalidatePollInFlight = false;
  gosxHost.navigationScriptCache = scriptCache;
  gosxHost.navigationPageCache = pageCache;
  gosxHostCompatibility.install("__gosx_loaded_scripts", scriptCache);
  gosxHostCompatibility.install("__gosx_page_cache", pageCache);

  function gosxRuntimeRequest(input: any, init: any) {
    if (window.__gosx && typeof window.__gosx.request === "function") {
      return window.__gosx.request(input, init);
    }
    return fetch(input, init);
  }

  function gosxRuntimeFrame(callback: any) {
    const motionScheduler = window.__gosx && window.__gosx.motion && window.__gosx.motion.scheduler;
    if (motionScheduler && typeof motionScheduler.request === "function") {
      return motionScheduler.request(callback);
    }
    const scheduler = window.__gosx && window.__gosx.scheduler;
    if (scheduler && typeof scheduler.frame === "function") {
      navigationFrameSequence += 1;
      return scheduler.frame("navigation:" + navigationFrameSequence, callback);
    }
    if (typeof requestAnimationFrame === "function") {
      return requestAnimationFrame(callback);
    }
    return setTimeout(callback, 16);
  }

  function toArray(listLike: any) {
    return Array.prototype.slice.call(listLike || []);
  }

  function isElement(node: any, tagName: any) {
    return !!node && node.nodeType === 1 && String(node.tagName || "").toUpperCase() === tagName;
  }

  function isMarker(node: any, name: any) {
    return isElement(node, "META") && node.getAttribute("name") === name;
  }

  function childIndex(parent: any, child: any) {
    const children = toArray(parent && parent.childNodes);
    return children.indexOf(child);
  }

  function windowLocationHref() {
    return String(window.location && window.location.href || "");
  }

  function scriptNonceValue(script: any) {
    if (!script) return "";
    return String(script.nonce || script.getAttribute && script.getAttribute("nonce") || "");
  }

  function discoverDocumentNonce() {
    const current = scriptNonceValue(document.currentScript);
    if (current) return current;
    const selectors = [
      "script[nonce][data-gosx-navigation]",
      "script[nonce][data-gosx-document-contract]",
      "script[nonce][data-gosx-script]",
      "script[nonce]",
    ];
    for (const selector of selectors) {
      const found = document.querySelector(selector);
      const nonce = scriptNonceValue(found);
      if (nonce) return nonce;
    }
    return "";
  }

  function currentDocumentNonce() {
    if (!activeDocumentNonceCaptured) {
      activeDocumentNonce = discoverDocumentNonce();
      activeDocumentNonceCaptured = true;
    }
    return activeDocumentNonce;
  }

  function setScriptNonce(script: any, nonce: any) {
    if (!script) return;
    // Clear any nonce copied from a fetched document before applying the
    // active document's authorization. Assigning both the property and the
    // attribute matches browser nonce reflection while keeping test DOMs and
    // older engines deterministic.
    script.nonce = "";
    if (script.removeAttribute) script.removeAttribute("nonce");
    if (nonce) {
      script.nonce = nonce;
      if (script.setAttribute) script.setAttribute("nonce", nonce);
    }
  }

  function applyCurrentNonce(script: any) {
    setScriptNonce(script, currentDocumentNonce());
  }

  // Run while this runtime is still document.currentScript. Waiting until a
  // navigation needs the value would allow a fetched nonce inserted by the
  // head replacement to win discovery.
  currentDocumentNonce();

  function keepsLiteralURL(value: any) {
    return !value || value[0] === "#" || value.startsWith("data:") || value.startsWith("javascript:");
  }

  function absolutizeURL(value: any, baseURL: any) {
    if (!value) return value;
    const trimmed = String(value).trim();
    if (!trimmed || keepsLiteralURL(trimmed)) {
      return value;
    }
    try {
      return new URL(trimmed, baseURL || windowLocationHref()).toString();
    } catch (_: any) {
      return value;
    }
  }

  function absolutizeSrcset(value: any, baseURL: any) {
    if (!value) return value;
    return String(value).split(",").map(function(candidate: any) {
      const trimmed = candidate.trim();
      if (!trimmed) return trimmed;

      const parts = trimmed.split(/\s+/);
      if (parts.length === 0) return trimmed;
      parts[0] = absolutizeURL(parts[0], baseURL);
      return parts.join(" ");
    }).join(", ");
  }

  function normalizeNodeURLs(node: any, baseURL: any) {
    if (!node || node.nodeType !== 1) {
      return;
    }

    for (const attr of URL_ATTRS) {
      if (node.hasAttribute && node.hasAttribute(attr)) {
        node.setAttribute(attr, absolutizeURL(node.getAttribute(attr), baseURL));
      }
    }
    if (node.hasAttribute && node.hasAttribute("srcset")) {
      node.setAttribute("srcset", absolutizeSrcset(node.getAttribute("srcset"), baseURL));
    }

    if (!node.childNodes) return;
    for (const child of toArray(node.childNodes)) {
      normalizeNodeURLs(child, baseURL);
    }
  }

  function cloneIntoDocument(node: any, baseURL: any) {
    if (node && typeof node.cloneNode === "function") {
      const clone = node.cloneNode(true);
      normalizeNodeURLs(clone, baseURL);
      return clone;
    }
    return node;
  }

  function findHeadMarkers(head: any) {
    const children = toArray(head && head.childNodes);
    let start: any = null;
    let end: any = null;
    for (const child of children) {
      if (isMarker(child, HEAD_START)) start = child;
      if (isMarker(child, HEAD_END)) end = child;
    }
    return { start, end };
  }

  function walkElements(root: any, visit: any) {
    const stack: any[] = [];
    if (root) {
      stack.push(root);
    }

    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || node.nodeType !== 1) {
        continue;
      }
      if (visit(node) === false) {
        return;
      }
      const children = toArray(node.childNodes);
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]);
      }
    }
  }

  function ensureHeadMarkers() {
    const head = document.head;
    let markers = findHeadMarkers(head);
    if (markers.start && markers.end) return markers;

    const start = document.createElement("meta");
    start.setAttribute("name", HEAD_START);
    start.setAttribute("content", "");
    const end = document.createElement("meta");
    end.setAttribute("name", HEAD_END);
    end.setAttribute("content", "");
    head.appendChild(start);
    head.appendChild(end);
    return { start, end };
  }

  function collectManagedHeadNodes(head: any) {
    const markers = findHeadMarkers(head);
    if (!markers.start || !markers.end) return [];

    const children = toArray(head.childNodes);
    const startIdx = children.indexOf(markers.start);
    const endIdx = children.indexOf(markers.end);
    if (startIdx < 0 || endIdx < 0 || endIdx <= startIdx) return [];
    return children.slice(startIdx + 1, endIdx);
  }

  function serializeNodeSignature(node: any) {
    if (!node) return "";
    if (node.nodeType !== 1) {
      return String(node.nodeType) + ":" + String(node.textContent || "");
    }

    const tagName = String(node.tagName || node.nodeName || "").toLowerCase();
    const attrs = attributeEntries(node)
      .map(function(entry: any) {
        return [String(entry.name), String(entry.value)];
      })
      .sort(function(a: any, b: any) {
        if (a[0] === b[0]) {
          return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
        }
        return a[0] < b[0] ? -1 : 1;
      })
      .map(function(entry: any) {
        return entry[0] + "=" + JSON.stringify(entry[1]);
      })
      .join(" ");

    let content = "";
    for (const child of toArray(node.childNodes)) {
      content += serializeNodeSignature(child);
    }
    if (!content) {
      content = String(node.textContent || "");
    }

    return "<" + tagName + (attrs ? " " + attrs : "") + ">" + content + "</" + tagName + ">";
  }

  function headNodeSignature(node: any, baseURL: any) {
    if (!node) return "";
    if (node.nodeType !== 1) {
      return String(node.nodeType) + ":" + String(node.textContent || "");
    }
    const clone = cloneIntoDocument(node, baseURL);
    if (isElement(clone, "SCRIPT")) {
      // A per-response nonce is authorization, not document content. Ignore it
      // when deciding whether an existing managed-head script can be retained.
      setScriptNonce(clone, "");
    }
    if (clone && typeof clone.outerHTML === "string") {
      return clone.outerHTML;
    }
    return serializeNodeSignature(clone || node);
  }

  // Attributes the script loader owns on the LIVE node. The parsed
  // next-document node never carries them, so a config sync must not treat
  // their absence as "remove".
  const MANAGED_SCRIPT_RUNTIME_ATTRS = ["data-gosx-script-loaded", "data-gosx-script-load", "nonce"];

  // managedScriptModuleKey identifies a managed runtime chunk by MODULE URL
  // rather than by its full attribute set. The same chunk legitimately
  // carries different per-route config: Scene3D advertises only the
  // sub-feature chunk URLs a given page can need, so /products ships no
  // data-gosx-scene3d-compute-url while the galaxy route does. Matching head
  // nodes on outerHTML made that config delta look like a different script,
  // so the live node was dropped and the chunk re-fetched and re-executed —
  // a module loadManagedScript itself documents as "not a re-entrant module
  // body" (it publishes non-writable globals and registers engine factories,
  // which then log "engine factory already registered"). Empty string means
  // "not a managed script": fall back to the exact-signature match.
  function managedScriptModuleKey(node: any, baseURL: any) {
    if (!isElement(node, "SCRIPT")) return "";
    if (!node.hasAttribute || !node.hasAttribute(SCRIPT_ROLE)) return "";
    const src = node.getAttribute("src");
    if (!src) return "";
    return "managed-script:" + absolutizeURL(src, baseURL);
  }

  function headNodeMatchKey(node: any, baseURL: any) {
    return managedScriptModuleKey(node, baseURL) || headNodeSignature(node, baseURL);
  }

  // syncManagedScriptConfig carries the incoming route's configuration onto
  // the retained (already-executed) script node. Scene3D reads its
  // sub-feature URLs lazily off the live tag at fetch time
  // (resolveSceneSubFeatureURL queries
  // script[data-gosx-script="feature-scene3d"].dataset), so a retained node
  // must advertise the NEW route's URLs or a route that needs a chunk the
  // previous route never listed would resolve an empty URL. src is left
  // alone: the module key already proved it equal, and re-pointing a live
  // script element is meaningless (a script executes once).
  function syncManagedScriptConfig(liveNode: any, nextNode: any) {
    if (!isElement(liveNode, "SCRIPT") || !isElement(nextNode, "SCRIPT")) return;
    if (!liveNode.setAttribute || !liveNode.removeAttribute) return;
    const owned = new Set(MANAGED_SCRIPT_RUNTIME_ATTRS);
    const desired: Map<any, any> = new Map();
    for (const entry of attributeEntries(nextNode) as any[]) {
      desired.set(entry.name, entry.value);
    }
    for (const entry of attributeEntries(liveNode) as any[]) {
      if (owned.has(entry.name) || entry.name === "src" || desired.has(entry.name)) continue;
      liveNode.removeAttribute(entry.name);
    }
    for (const [name, value] of desired) {
      if (owned.has(name) || name === "src") continue;
      if (liveNode.getAttribute(name) === value) continue;
      liveNode.setAttribute(name, value);
    }
  }

  function isStylesheetLink(node: any) {
    return isElement(node, "LINK")
      && /\bstylesheet\b/i.test(String(node.getAttribute("rel") || ""))
      && !!node.getAttribute("href");
  }

  function isDOMLoadedManagedScript(node: any) {
    return isElement(node, "SCRIPT")
      && node.hasAttribute(SCRIPT_ROLE)
      && !!node.getAttribute("src")
      && node.getAttribute("data-gosx-script-load") === "dom";
  }

  function waitForStylesheet(node: any) {
    if (!isStylesheetLink(node)) {
      return Promise.resolve();
    }
    if (node.sheet) {
      return Promise.resolve();
    }

    return new Promise<void>(function(resolve: any, reject: any) {
      let settled = false;
      const cleanup = function() {
        if (settled) return;
        settled = true;
        node.removeEventListener("load", onLoad);
        node.removeEventListener("error", onError);
      };
      const onLoad = function() {
        cleanup();
        resolve();
      };
      const onError = function() {
        cleanup();
        reject(new Error("stylesheet failed to load: " + (node.getAttribute("href") || "")));
      };

      node.addEventListener("load", onLoad);
      node.addEventListener("error", onError);

      const finalizeIfReady = function() {
        if (settled || !node.sheet) return;
        cleanup();
        resolve();
      };

      gosxRuntimeFrame(finalizeIfReady);
    });
  }

  async function replaceManagedHead(nextDoc: any, baseURL: any) {
    const documentNonce = currentDocumentNonce();
    document.title = nextDoc.title || "";

    const currentMarkers = ensureHeadMarkers();
    const head = document.head;
    const currentNodes = collectManagedHeadNodes(head);
    const currentBuckets: Map<any, any> = new Map();
    for (const node of currentNodes) {
      const key = headNodeMatchKey(node, window.location.href);
      if (!currentBuckets.has(key)) {
        currentBuckets.set(key, []);
      }
      currentBuckets.get(key).push(node);
    }

    const nextNodes = collectManagedHeadNodes(nextDoc.head);
    const orderedNodes: any[] = [];
    const insertedNodes: any[] = [];
    for (const node of nextNodes) {
      const key = headNodeMatchKey(node, baseURL);
      const bucket = currentBuckets.get(key);
      if (bucket && bucket.length > 0) {
        const retained = bucket.shift();
        syncManagedScriptConfig(retained, node);
        orderedNodes.push(retained);
        continue;
      }

      // Scripts parsed through DOMParser are inert. DOM-owned managed scripts
      // must be created by loadManagedScriptTag so CSP and browser execution
      // semantics apply; do not leave an inert clone that looks preloaded.
      if (isDOMLoadedManagedScript(node)) {
        continue;
      }

      const clone = cloneIntoDocument(node, baseURL);
      if (isElement(clone, "SCRIPT")) {
        setScriptNonce(clone, documentNonce);
      }
      if (isElement(clone, "SCRIPT") && clone.hasAttribute(SCRIPT_ROLE) && clone.getAttribute("src")) {
        clone.setAttribute("data-gosx-script-loaded", "pending");
      }
      head.insertBefore(clone, currentMarkers.end);
      orderedNodes.push(clone);
      insertedNodes.push(clone);
    }

    await Promise.all(insertedNodes.map(waitForStylesheet));

    const retained = new Set(orderedNodes);
    for (const node of currentNodes) {
      if (!retained.has(node) && node.parentNode === head) {
        head.removeChild(node);
      }
    }

    // Moving an already-loaded stylesheet through insertBefore detaches its
    // CSSStyleSheet in Chrome, even when the final head order is unchanged.
    // Keep retained styles connected unless the cascade actually changes.
    let headIndex = toArray(head.childNodes).indexOf(currentMarkers.start) + 1;
    for (const node of orderedNodes) {
      if (node.parentNode !== head) continue;
      const before = head.childNodes[headIndex] || currentMarkers.end;
      if (node !== before) head.insertBefore(node, before);
      headIndex += 1;
    }
  }

  function attributeEntries(element: any) {
    if (!element || !element.attributes) return [];
    if (typeof element.attributes.entries === "function") {
      return (Array.from(element.attributes.entries()) as any[]).map(([name, value]: [any, any]) => ({ name, value }));
    }
    return Array.from(element.attributes as any).map((attr: any) => ({ name: attr.name, value: attr.value }));
  }

  function findElement(root: any, predicate: any) {
    let found: any = null;
    walkElements(root, function(node: any) {
      if (!predicate(node)) {
        return true;
      }
      found = node;
      return false;
    });
    return found;
  }

  function normalizeTextValue(value: any) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function setOptionalAttr(node: any, name: any, value: any) {
    if (!node || !node.setAttribute || !name) {
      return;
    }
    if (value == null || value === "") {
      if (typeof node.removeAttribute === "function") {
        node.removeAttribute(name);
      }
      return;
    }
    node.setAttribute(name, String(value));
  }

  function parsedNavigationURL(value: any) {
    if (!value) return null;
    try {
      return new URL(value, windowLocationHref());
    } catch (_error: any) {
      return null;
    }
  }

  function normalizedNavigationPath(pathname: any) {
    let path = String(pathname || "/");
    if (!path.startsWith("/")) {
      path = "/" + path;
    }
    if (path.length > 1) {
      path = path.replace(/\/+$/, "");
    }
    return path || "/";
  }

  function navigationURLParts(value: any) {
    const parsed = parsedNavigationURL(value);
    if (!parsed) {
      return null;
    }
    return {
      protocol: parsed.protocol,
      origin: parsed.origin,
      path: normalizedNavigationPath(parsed.pathname),
      search: String(parsed.search || ""),
      hash: String(parsed.hash || ""),
      href: parsed.href,
    };
  }

  // Fetch deliberately omits URL fragments from the request and therefore
  // from Response.url. Keep the authored fragment attached to the final
  // same-origin response URL while allowing an HTTP redirect to change the
  // destination path and query. A response fragment remains authoritative
  // only when the original request did not name one.
  function mergeNavigationResponseHash(requestURL: any, responseURL: any) {
    const requested = navigationURLParts(requestURL);
    const response = navigationURLParts(responseURL || requestURL);
    if (!response) {
      return responseURL || requestURL;
    }
    if (!requested || !requested.hash || requested.origin !== response.origin) {
      return response.href;
    }
    const merged = new URL(response.href);
    merged.hash = requested.hash;
    return merged.href;
  }

  function isHTTPNavigationURL(url: any) {
    return !!url && (url.protocol === "http:" || url.protocol === "https:");
  }

  function sameNavigationURL(left: any, right: any) {
    return !!left && !!right && left.origin === right.origin && left.path === right.path && left.search === right.search;
  }

  // A queryless managed link names the page route, not only the empty-query
  // representation of that route. An authored query remains exact so tabs,
  // filters, and other query-addressed views do not all claim aria-current.
  function sameManagedCurrentURL(target: any, current: any) {
    return !!target && !!current && target.origin === current.origin &&
      target.path === current.path && (target.search === "" || target.search === current.search);
  }

  function navigationUUID() {
    const cryptoRef = window.crypto || null;
    if (cryptoRef && typeof cryptoRef.randomUUID === "function") {
      return cryptoRef.randomUUID();
    }
    const bytes = new Uint8Array(16);
    if (cryptoRef && typeof cryptoRef.getRandomValues === "function") {
      cryptoRef.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i += 1) {
        bytes[i] = Math.floor(Math.random() * 256);
      }
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.prototype.map.call(bytes, function(byte: any) {
      return byte.toString(16).padStart(2, "0");
    }).join("");
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join("-");
  }

  function navigationBeaconConfigs() {
    return collectElements(document.head, function(node: any) {
      return isElement(node, "SCRIPT")
        && node.hasAttribute
        && node.hasAttribute(NAVIGATION_BEACON_ATTR);
    }).map(function(node: any) {
      try {
        const config = JSON.parse(String(node.textContent || ""));
        return config && typeof config === "object" ? config : null;
      } catch (error: any) {
        reportNavigationFailure("navigation beacon config", error, {
          source: NAVIGATION_BEACON_ATTR,
        });
        return null;
      }
    }).filter(Boolean);
  }

  function sendNavigationBeacons(url: any) {
    const parsed = parsedNavigationURL(url);
    if (!parsed) return;
    const path = String(parsed.pathname || "/") + String(parsed.search || "");
    for (const config of navigationBeaconConfigs()) {
      const endpoint = String(config.url || "").trim();
      if (!endpoint) continue;
      const endpointURL = parsedNavigationURL(endpoint);
      if (!endpointURL || endpointURL.origin !== parsed.origin) {
        observeNavigation("warning", "navigation beacon rejected", {
          name: String(config.name || ""),
          reason: "cross-origin-endpoint",
        });
        continue;
      }
      const key = [String(config.name || ""), endpointURL.href, path].join("\n");
      if (sentNavigationBeacons.has(key)) continue;
      if (sentNavigationBeacons.size >= 512) {
        const oldest = sentNavigationBeacons.values().next().value;
        if (oldest !== undefined) sentNavigationBeacons.delete(oldest);
      }
      sentNavigationBeacons.add(key);

      const navigationID = navigationUUID();
      const payload: Record<string, any> = {};
      payload[String(config.pathField || "path")] = path;
      payload[String(config.navigationIDField || "navigation_id")] = navigationID;
      gosxRuntimeRequest(endpoint, {
        method: String(config.method || "POST").toUpperCase(),
        credentials: String(config.credentials || "same-origin"),
        keepalive: config.keepalive !== false,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      }).then(function(response: any) {
        if (!response || !response.ok) {
          throw new Error("navigation beacon failed with status " + String(response && response.status || 0));
        }
        observeNavigation("debug", "navigation beacon sent", {
          name: String(config.name || ""),
          path: path,
          navigationID: navigationID,
        });
      }).catch(function(error: any) {
        reportNavigationFailure("navigation beacon", error, {
          source: endpoint,
          telemetry: {
            name: String(config.name || ""),
            path: path,
            navigationID: navigationID,
          },
        });
      });
    }
  }

  function ancestorNavigationURL(parent: any, child: any) {
    if (!parent || !child || parent.origin !== child.origin) {
      return false;
    }
    if (parent.path === "/" || parent.search) {
      return false;
    }
    return child.path === parent.path || child.path.startsWith(parent.path + "/");
  }

  function collectElements(root: any, predicate?: any) {
    const found: any[] = [];
    walkElements(root, function(node: any) {
      if (!predicate || predicate(node)) {
        found.push(node);
      }
    });

    return found;
  }

  function managedLinks(root?: any) {
    return collectElements(root || document.body, function(node: any) {
      return isManagedNavigationLink(node);
    });
  }

  function currentNavigationURL() {
    return navigationURLParts(navigationState.currentURL || windowLocationHref()) || navigationURLParts(windowLocationHref());
  }

  function mediaQueryMatches(query: any) {
    return typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  }

  function reducedDataMode() {
    return Boolean(
      (window.navigator && window.navigator.connection && window.navigator.connection.saveData)
      || mediaQueryMatches("(prefers-reduced-data: reduce)")
    );
  }

  function coarsePointerMode() {
    return Boolean(
      mediaQueryMatches("(pointer: coarse)")
      || mediaQueryMatches("(any-pointer: coarse)")
    );
  }

  function currentNavigationSnapshot() {
    const current: any = currentNavigationURL();
    return {
      phase: navigationState.phase || "idle",
      currentURL: current ? current.href : windowLocationHref(),
      currentPath: current ? current.path : "/",
      pendingURL: String(navigationState.pendingURL || ""),
      reducedData: reducedDataMode(),
      coarsePointer: coarsePointerMode(),
    };
  }

  function applyNavigationState() {
    const snapshot = currentNavigationSnapshot();
    const root = document.documentElement || document.body;
    const body = document.body || root;
    for (const node of [root, body]) {
      if (!node) continue;
      setOptionalAttr(node, NAV_STATE_ATTR, snapshot.phase);
      setOptionalAttr(node, NAV_CURRENT_PATH_ATTR, snapshot.currentPath);
      setOptionalAttr(node, NAV_PENDING_URL_ATTR, snapshot.pendingURL);
    }
    refreshManagedLinks(snapshot.currentURL);
    refreshManagedForms();
  }

  function dispatchNavigationState(reason?: any) {
    dispatchManagedEvent("gosx:navigation:state", {
      detail: {
        reason: reason || "navigation",
        state: currentNavigationSnapshot(),
      },
    });
  }

  function setNavigationState(next: any, reason?: any) {
    navigationState = Object.assign({}, navigationState, next || {});
    applyNavigationState();
    dispatchNavigationState(reason);
  }

  function dispatchManagedEvent(type: any, init?: any) {
    if (typeof document.dispatchEvent !== "function" || typeof CustomEvent !== "function") {
      return;
    }
    document.dispatchEvent(new CustomEvent(type, init || {}));
  }

  function observeNavigation(level: any, message: any, fields?: any) {
    if (typeof window.__gosx_emit !== "function") return;
    window.__gosx_emit(level, "navigation", message, fields || {});
  }

  function reportNavigationFailure(operation: any, error: any, fields?: any) {
    if (error && String(error.name || "") === "AbortError") return null;
    const options = fields || {};
    if (window.__gosx && typeof window.__gosx.reportFailure === "function") {
      return window.__gosx.reportFailure(operation, error, Object.assign({
        scope: "navigation",
        type: "navigation",
        severity: "warning",
        fallback: "native",
        telemetry: options.telemetry || {},
      }, options));
    }
    if (window.__gosx && typeof window.__gosx.reportIssue === "function") {
      return window.__gosx.reportIssue(Object.assign({
        scope: "navigation",
        type: "navigation",
        severity: "warning",
        error,
        fallback: "native",
      }, options));
    }
    return null;
  }

  function linkPrefetchMode(anchor: any) {
    const value = String(anchor && anchor.getAttribute && anchor.getAttribute(PREFETCH_ATTR) || "").trim().toLowerCase();
    return value || "intent";
  }

  function shouldPrefetchLink(anchor: any, trigger?: any) {
    if (!isManagedNavigationLink(anchor) || !anchor.getAttribute) return false;
    const target: any = navigationURLParts(anchor.getAttribute("href"));
    if (!isSameOriginNavigation(target && target.href, windowLocationHref())) return false;
    if (sameNavigationURL(target, currentNavigationURL())) return false;
    const mode = linkPrefetchMode(anchor);
    if (mode === "off") return false;
    const snapshot = currentNavigationSnapshot();
    if (snapshot.reducedData && mode !== "force") {
      return false;
    }
    if (trigger === "render") {
      return mode === "render" || mode === "force";
    }
    if (trigger === "hover" && snapshot.coarsePointer && mode !== "force") {
      return false;
    }
    return mode === "intent" || mode === "render" || mode === "force";
  }

  function normalizeManagedLinkRelation(value: any, allowAuto?: any) {
    const relation = String(value || "").trim().toLowerCase();
    if (!relation) {
      return "";
    }
    if (allowAuto && relation === "auto") {
      return "auto";
    }
    if (relation === "page" || relation === "ancestor" || relation === "none") {
      return relation;
    }
    return "none";
  }

  function managedAutoCurrentRelation(anchor: any, currentURL?: any) {
    const href = anchor && anchor.getAttribute ? anchor.getAttribute("href") : "";
    const target: any = navigationURLParts(href);
    const current: any = navigationURLParts(currentURL || window.location.href);
    if (!target || !current || target.origin !== current.origin) {
      return "none";
    }
    if (sameManagedCurrentURL(target, current)) {
      return "page";
    }
    if (ancestorNavigationURL(target, current)) {
      return "ancestor";
    }
    return "none";
  }

  function managedCurrentPolicy(anchor: any, currentURL?: any) {
    if (!anchor || !anchor.getAttribute) {
      return "auto";
    }
    if (anchor.hasAttribute && anchor.hasAttribute(LINK_CURRENT_POLICY_ATTR)) {
      return normalizeManagedLinkRelation(anchor.getAttribute(LINK_CURRENT_POLICY_ATTR), true) || "auto";
    }
    const legacy = normalizeManagedLinkRelation(anchor.getAttribute(LINK_CURRENT_ATTR), false);
    if (!legacy) {
      return "auto";
    }
    const auto = managedAutoCurrentRelation(anchor, currentURL);
    return legacy === auto ? "auto" : legacy;
  }

  function managedCurrentRelation(anchor: any, currentURL?: any) {
    const policy = managedCurrentPolicy(anchor, currentURL);
    if (anchor && anchor.setAttribute) {
      anchor.setAttribute(LINK_CURRENT_POLICY_ATTR, policy);
    }
    if (policy !== "auto") {
      return policy;
    }
    return managedAutoCurrentRelation(anchor, currentURL);
  }

  function syncManagedAriaCurrent(anchor: any, relation: any) {
    if (!anchor || !anchor.setAttribute) {
      return;
    }
    if (relation === "page") {
      if (!anchor.hasAttribute("aria-current")) {
        anchor.setAttribute("aria-current", "page");
        anchor.setAttribute(LINK_MANAGED_CURRENT_ATTR, "true");
      }
      return;
    }
    if (anchor.getAttribute && anchor.getAttribute(LINK_MANAGED_CURRENT_ATTR) === "true") {
      anchor.removeAttribute("aria-current");
      anchor.removeAttribute(LINK_MANAGED_CURRENT_ATTR);
    }
  }

  function refreshManagedLinks(currentURL?: any) {
    const current: any = navigationURLParts(currentURL || window.location.href);
    const pending: any = navigationURLParts(navigationState.pendingURL);
    for (const anchor of managedLinks(document.body)) {
      const href: any = navigationURLParts(anchor.getAttribute("href"));
      const relation = managedCurrentRelation(anchor, current && current.href);
      anchor.setAttribute(LINK_CURRENT_ATTR, relation);
      syncManagedAriaCurrent(anchor, relation);
      const state = navigationState.phase === "pending" && href && pending && sameNavigationURL(href, pending) ? "pending" : "idle";
      anchor.setAttribute(LINK_STATE_ATTR, state);
      if (!anchor.hasAttribute(LINK_PREFETCH_STATE_ATTR)) {
        anchor.setAttribute(LINK_PREFETCH_STATE_ATTR, "idle");
      }
    }
  }

  // managedFormShorthandTruthy mirrors the server's truthy rule for
  // FORM_MANAGED_SHORTHAND_ATTR (gosx.ManagedFormShorthandTruthy in the Go
  // source, the single definition all three server render paths call): a
  // bare attribute and its `=""` spelling are indistinguishable once
  // parsed and both are truthy, "false" (case-insensitive, surrounding
  // whitespace ignored) opts out, and any other value is truthy — so
  // `data-gosx-managed`, `data-gosx-managed=""`, and
  // `data-gosx-managed="true"` all opt in. A null value (the attribute is
  // absent) is falsy; isManagedFormElement below only calls this after
  // confirming the attribute exists, so that branch is defensive only.
  function managedFormShorthandTruthy(value: any) {
    if (value == null) return false;
    const trimmed = String(value).trim();
    if (trimmed === "") return true;
    return trimmed.toLowerCase() !== "false";
  }

  // isManagedFormElement is the single place the runtime decides whether a
  // <form> is under managed navigation, so a form still carrying the raw
  // FORM_MANAGED_SHORTHAND_ATTR (never expanded server-side, or built
  // directly by client JS) is discovered exactly like one already carrying
  // the full FORM_ATTR contract.
  //
  // The shorthand branch below is scoped to <form> elements only (gosx#179
  // F5): every server render path leaves the shorthand inert on a non-form
  // element (see managedFormAttrs in route/fileprogram.go), so a
  // data-gosx-managed on, say, a <div> is not a managed form and must not
  // gain form-only lifecycle attributes (data-gosx-form-mode,
  // data-gosx-form-state) from refreshManagedForms. FORM_ATTR is left
  // unguarded: it is a framework-written attribute, never hand-authored on
  // a non-form element, so no equivalent risk exists there.
  function hasNativeNavigationOptOut(node: any) {
    return !!node && !!node.hasAttribute && node.hasAttribute(NATIVE_ATTR);
  }

  function isFrameworkActionURL(value: any) {
    const parsed: any = navigationURLParts(value || windowLocationHref());
    if (!isHTTPNavigationURL(parsed)) return false;
    const current: any = navigationURLParts(windowLocationHref());
    if (!isHTTPNavigationURL(current) || parsed.origin !== current.origin) return false;
    return /\/__actions\/[^/]+(?:\/)?$/.test(String(parsed.path || parsed.pathname || ""));
  }

  function isAutoManagedFormElement(form: any, submitter?: any) {
    if (!isElement(form, "FORM")) return false;
    if (hasNativeNavigationOptOut(form) || hasNativeNavigationOptOut(submitter)) return false;
    if (formSubmitTarget(form, submitter)) return false;
    const method = formSubmissionMethod(form, submitter);
    if (method === "GET") return true;
    if (method !== "POST") return false;
    return isFrameworkActionURL(formSubmissionAction(form, submitter));
  }

  function isManagedFormElement(node: any, submitter?: any) {
    if (!node || !node.hasAttribute || hasNativeNavigationOptOut(node) || hasNativeNavigationOptOut(submitter)) {
      return false;
    }
    if (node.hasAttribute(FORM_ATTR)) return true;
    if (isElement(node, "FORM") && node.hasAttribute(FORM_MANAGED_SHORTHAND_ATTR)) {
      // An explicit false is also an opt-out from the automatic GET/action
      // defaults, preserving the shorthand's established native behavior.
      return managedFormShorthandTruthy(node.getAttribute(FORM_MANAGED_SHORTHAND_ATTR));
    }
    return isAutoManagedFormElement(node, submitter);
  }

  function managedForms(root: any) {
    return collectElements(root, isManagedFormElement);
  }

  function normalizeManagedFormMode(value: any) {
    const mode = String(value || "").trim().toLowerCase();
    if (mode === "get" || mode === "post") {
      return mode;
    }
    return "";
  }

  function managedFormMode(form: any, submitter?: any) {
    const submitterMethod = submitterAttribute(submitter, "formMethod");
    if (submitterMethod) {
      return normalizeManagedFormMode(submitterMethod);
    }
    if (submitter && submitter.hasAttribute && submitter.hasAttribute(FORM_MODE_ATTR)) {
      return normalizeManagedFormMode(submitter.getAttribute(FORM_MODE_ATTR));
    }
    if (form && form.hasAttribute && form.hasAttribute(FORM_MODE_ATTR)) {
      return normalizeManagedFormMode(form.getAttribute(FORM_MODE_ATTR));
    }
    if (form && form.hasAttribute && form.hasAttribute("method")) {
      return normalizeManagedFormMode(form.getAttribute("method"));
    }
    return "get";
  }

  function refreshManagedForms() {
    for (const form of managedForms(document.body)) {
      const mode = managedFormMode(form, null);
      if (mode) {
        form.setAttribute(FORM_MODE_ATTR, mode);
      } else if (form.hasAttribute(FORM_MODE_ATTR)) {
        form.removeAttribute(FORM_MODE_ATTR);
      }
      if (!form.hasAttribute(FORM_STATE_ATTR)) {
        form.setAttribute(FORM_STATE_ATTR, "idle");
      }
    }
  }

  function submitAction(action: any, fields?: any, options?: any) {
    const opts = options || {};
    const actionURL = String(action || window.location.href);
    if (!isSameOriginNavigation(actionURL, windowLocationHref())) {
      throw new Error("blocked cross-origin managed action: " + actionURL);
    }
    const host: any = actionFormHost(opts);
    const form = document.createElement("form");
    const method = normalizeManagedFormMode(opts.method) || "post";
    form.setAttribute("method", method);
    form.setAttribute("action", String(action || window.location.href));
    form.setAttribute(FORM_ATTR, "");
    form.setAttribute(FORM_STATE_ATTR, "idle");
    form.setAttribute("hidden", "");
    form.hidden = true;
    if (opts.queue) form.setAttribute(FORM_QUEUE_ATTR, "serial");

    const entries = actionFieldEntries(fields);
    for (const entry of entries) {
      appendActionField(form, entry[0], entry[1]);
    }

    if (!entries.some(function(entry: any) { return entry[0] === "csrf_token"; })) {
      const csrfToken = resolveActionCSRFToken(host, opts);
      if (csrfToken) {
        appendActionField(form, "csrf_token", csrfToken);
      }
    }

    host.appendChild(form);
    refreshManagedForms();

    const done = submitForm(form, null).finally(function() {
      if (opts.keepForm === true) {
        return;
      }
      if (form.parentNode && typeof form.parentNode.removeChild === "function") {
        form.parentNode.removeChild(form);
      }
    });
    (form as any).__gosxSubmitPromise = done;
    return form;
  }

  function actionFormHost(options?: any) {
    const root = options && options.root;
    if (root && typeof root.appendChild === "function") {
      return root;
    }
    return resolveMainTarget(document.body) || document.body;
  }

  function actionFieldEntries(fields?: any) {
    const entries: any[] = [];
    if (!fields) {
      return entries;
    }
    if (Array.isArray(fields)) {
      for (const entry of fields) {
        if (!entry || entry.length < 1) continue;
        entries.push([String(entry[0]), entry.length > 1 ? entry[1] : ""]);
      }
      return entries;
    }
    if (typeof fields.forEach === "function") {
      fields.forEach(function(value: any, key: any) {
        entries.push([String(key), value]);
      });
      return entries;
    }
    for (const key of Object.keys(fields)) {
      entries.push([String(key), fields[key]]);
    }
    return entries;
  }

  function appendActionField(form: any, name: any, value: any) {
    if (Array.isArray(value)) {
      for (const item of value) {
        appendActionField(form, name, item);
      }
      return;
    }
    const input = document.createElement("input");
    input.setAttribute("type", "hidden");
    input.setAttribute("name", String(name));
    input.value = value == null ? "" : String(value);
    input.setAttribute("value", input.value);
    form.appendChild(input);
  }

  function resolveActionCSRFToken(host: any, options?: any) {
    if (options && options.csrf != null) {
      return String(options.csrf);
    }
    return csrfTokenFromElement(host)
      || csrfTokenFromElement(document.documentElement)
      || csrfTokenFromInput(host)
      || csrfTokenFromInput(document.body)
      || csrfTokenFromMeta();
  }

  function csrfTokenFromElement(element: any) {
    if (!element || !element.getAttribute) {
      return "";
    }
    return String(
      element.getAttribute("data-gosx-csrf-token")
      || element.getAttribute("data-csrf-token")
      || element.getAttribute("data-csrf")
      || ""
    );
  }

  function csrfTokenFromInput(root: any) {
    const input: any = findElement(root, function(node: any) {
      return isElement(node, "INPUT") && node.getAttribute && node.getAttribute("name") === "csrf_token";
    });
    return input ? String(input.value || input.getAttribute("value") || "") : "";
  }

  function csrfTokenFromMeta() {
    const meta: any = findElement(document.head, function(node: any) {
      return isElement(node, "META")
        && node.getAttribute
        && (node.getAttribute("name") === "csrf-token" || node.getAttribute("name") === "gosx-csrf-token");
    });
    return meta ? String(meta.getAttribute("content") || "") : "";
  }

  function prefetchManagedLinks(trigger?: any) {
    for (const anchor of managedLinks(document.body)) {
      prefetchLink(anchor, trigger);
    }
  }

  function findElementByID(root: any, id: any) {
    if (!id) return null;
    return findElement(root, function(node: any) {
      return node.getAttribute && node.getAttribute("id") === id;
    });
  }

  function isNaturallyFocusable(node: any) {
    if (!node || node.nodeType !== 1) {
      return false;
    }
    if (node.hasAttribute && node.hasAttribute("tabindex")) {
      return true;
    }

    switch (String(node.tagName || "").toUpperCase()) {
      case "A":
        return !!node.getAttribute("href");
      case "AUDIO":
      case "VIDEO":
        return node.hasAttribute("controls");
      case "BUTTON":
      case "IFRAME":
      case "INPUT":
      case "SELECT":
      case "SUMMARY":
      case "TEXTAREA":
        return !node.hasAttribute("disabled");
      default:
        return node.hasAttribute && node.hasAttribute("contenteditable");
    }
  }

  function ensureFocusable(node: any) {
    if (!node || !node.setAttribute || isNaturallyFocusable(node)) {
      return;
    }
    if (!node.hasAttribute("tabindex")) {
      node.setAttribute("tabindex", "-1");
      node.setAttribute(MANAGED_FOCUS_ATTR, "");
    }
  }

  function focusElement(node: any, preventScroll?: any) {
    if (!node || typeof node.focus !== "function") {
      return;
    }

    ensureFocusable(node);
    try {
      node.focus(preventScroll ? { preventScroll: true } : undefined);
    } catch (_) {
      node.focus();
    }
  }

  function ensureNavigationAnnouncer() {
    const existing: any = findElement(document.body, function(node: any) {
      return node.hasAttribute && node.hasAttribute(ANNOUNCER_ATTR);
    });
    if (existing) {
      return existing;
    }

    const region: any = document.createElement("div");
    region.setAttribute(ANNOUNCER_ATTR, "");
    region.setAttribute("role", "status");
    region.setAttribute("aria-live", "polite");
    region.setAttribute("aria-atomic", "true");
    region.setAttribute("style", "position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden;");
    document.body.appendChild(region);
    return region;
  }

  function announceNavigation(message: any) {
    const text = normalizeTextValue(message);
    if (!text) {
      return "";
    }

    const region = ensureNavigationAnnouncer();
    region.textContent = "";
    announceSeq += 1;
    const currentSeq = announceSeq;
    Promise.resolve().then(function() {
      if (currentSeq !== announceSeq) {
        return;
      }
      region.textContent = text;
    });
    return text;
  }

  function managedToastHost() {
    return findElement(document.body, function(node: any) {
      return node.hasAttribute && node.hasAttribute(TOAST_HOST_ATTR);
    });
  }

  function removeManagedToast(toast: any, reason?: any) {
    if (!toast || !toast.parentNode) return false;
    const host = toast.parentNode;
    host.removeChild(toast);
    dispatchManagedEvent("gosx:toast:dismiss", {
      detail: {
        id: toast.getAttribute ? String(toast.getAttribute("id") || "") : "",
        reason: String(reason || "dismiss"),
      },
    });
    return true;
  }

  function managedToastDismissTarget(node: any) {
    let current: any = node;
    while (current && current !== document.body) {
      if (current.hasAttribute && current.hasAttribute(TOAST_DISMISS_ATTR)) return current;
      current = current.parentNode;
    }
    return null;
  }

  function managedToastForDismiss(button: any) {
    let current: any = button;
    while (current && current !== document.body) {
      if (current.hasAttribute && current.hasAttribute(TOAST_ATTR)) return current;
      current = current.parentNode;
    }
    return null;
  }

  function presentManagedFormToast(response: any, result: any) {
    const host: any = managedToastHost();
    if (!host) return null;

    const failed = managedActionFailed(response, result);
    const message = normalizeTextValue(result && result.message) || (failed ? "Action failed." : "");
    if (!message) return null;

    toastSeq += 1;
    const toast = document.createElement("div");
    const id = "gosx-toast-" + toastSeq;
    toast.setAttribute("id", id);
    toast.setAttribute(TOAST_ATTR, "");
    toast.setAttribute(TOAST_KIND_ATTR, failed ? "error" : "success");
    toast.setAttribute("class", "gosx-toast gosx-toast--" + (failed ? "error" : "success"));
    toast.setAttribute("role", failed ? "alert" : "status");

    const copy = document.createElement("span");
    copy.setAttribute("class", "gosx-toast__message");
    copy.textContent = message;
    toast.appendChild(copy);

    const dismiss = document.createElement("button");
    dismiss.setAttribute("type", "button");
    dismiss.setAttribute("class", "gosx-toast__dismiss");
    dismiss.setAttribute(TOAST_DISMISS_ATTR, "");
    dismiss.setAttribute("aria-label", "Dismiss notification");
    dismiss.textContent = "×";
    toast.appendChild(dismiss);
    host.appendChild(toast);

    const visible: any[] = collectElements(host, function(node: any) {
      return node.hasAttribute && node.hasAttribute(TOAST_ATTR);
    });
    while (visible.length > TOAST_MAX_VISIBLE) {
      removeManagedToast(visible.shift(), "overflow");
    }

    dispatchManagedEvent("gosx:toast:show", {
      detail: { id: id, kind: failed ? "error" : "success", message: message },
    });
    if (!failed && typeof setTimeout === "function") {
      setTimeout(function() {
        removeManagedToast(toast, "timeout");
      }, TOAST_SUCCESS_LIFETIME_MS);
    }
    return toast;
  }

  function customAnnouncement(root: any) {
    const node: any = findElement(root, function(candidate: any) {
      return candidate.hasAttribute && candidate.hasAttribute(ANNOUNCE_ATTR);
    });
    if (!node) {
      return "";
    }

    const attrValue = normalizeTextValue(node.getAttribute(ANNOUNCE_ATTR));
    if (attrValue) {
      return attrValue;
    }
    return normalizeTextValue(node.textContent);
  }

  function resolveMainTarget(root: any) {
    return findElement(root, function(node: any) {
      return node.hasAttribute && node.hasAttribute(MAIN_ATTR);
    }) || findElement(root, function(node: any) {
      return isElement(node, "MAIN");
    }) || findElement(root, function(node: any) {
      return String((node.getAttribute && node.getAttribute("role")) || "").toLowerCase() === "main";
    }) || findElement(root, function(node: any) {
      return isElement(node, "H1");
    }) || document.body;
  }

  function resolveHashTarget(url: any) {
    const hash = String(url && url.hash || "");
    if (hash.length <= 1) {
      return null;
    }

    let targetID = hash.slice(1);
    try {
      targetID = decodeURIComponent(targetID);
    } catch (_) {}

    return findElementByID(document.body, targetID);
  }

  function resolveNavigationA11y(nextURL: any) {
    const url = new URL(nextURL, window.location.href);
    const hashTarget: any = resolveHashTarget(url);
    const focusTarget: any = hashTarget || resolveMainTarget(document.body);
    const announcement = customAnnouncement(document.body)
      || normalizeTextValue(document.title)
      || normalizeTextValue(focusTarget && focusTarget.textContent);

    return {
      announcement: announcement,
      focusTarget: focusTarget,
      hashTarget: hashTarget,
    };
  }

  // adoptOrClone mirrors cloneIntoDocument's deep-clone-and-normalize
  // behavior EXCEPT for elements whose id is a key in `reused` — those are
  // moved (not cloned) from the CURRENT live document, preserving their
  // identity. This is what lets a reused Scene3D engine's canvas keep its
  // WebGL/WebGPU rendering context across a soft navigation: a same-document
  // move (appendChild on a node already attached elsewhere) preserves the
  // context; cloneNode(true) + discarding the original does not — it
  // produces a brand-new canvas with no context at all, which is exactly
  // the "full re-mount" behavior reuse is meant to skip. Recurses so a
  // reusable element nested inside a freshly-cloned wrapper (its ancestor
  // isn't itself reused) still gets adopted.
  function adoptOrClone(node: any, baseURL: any, reused?: any) {
    if (!reused || reused.size === 0) {
      return cloneIntoDocument(node, baseURL);
    }
    if (node && node.nodeType === 1) {
      const id = node.getAttribute && node.getAttribute("id");
      if (id && reused.has(id)) {
        return reused.get(id);
      }
    }
    if (node && typeof node.cloneNode === "function") {
      const shallow: any = node.cloneNode(false);
      normalizeNodeURLs(shallow, baseURL);
      for (const child of toArray(node.childNodes)) {
        shallow.appendChild(adoptOrClone(child, baseURL, reused));
      }
      return shallow;
    }
    return node;
  }

  function navigationNodeKey(node: any) {
    if (!node || node.nodeType !== 1 || !node.getAttribute) return "";
    const id = String(node.getAttribute("id") || "");
    if (id) return "id:" + id;
    const key = String(node.getAttribute(NAVIGATION_KEY_ATTR) || "");
    return key ? "key:" + key : "";
  }

  function navigationRuntimeUnsafe(node: any) {
    if (!node || node.nodeType !== 1) return false;
    const tag = String(node.tagName || "").toUpperCase();
    // Custom elements and browser media/canvas containers carry opaque state;
    // replacing them is safer than pretending their HTML fully describes it.
    if (tag.indexOf("-") >= 0
        || tag === "SCRIPT"
        || tag === "CANVAS"
        || tag === "VIDEO"
        || tag === "AUDIO"
        || tag === "IFRAME"
        || tag === "OBJECT"
        || tag === "EMBED") {
      return true;
    }
    for (const attr of NAVIGATION_UNSAFE_ROOT_ATTRS) {
      if (node.hasAttribute && node.hasAttribute(attr)) return true;
    }
    return false;
  }

  function navigationNodesCanReconcile(current: any, incoming: any) {
    if (!current || !incoming || current.nodeType !== incoming.nodeType) return false;
    if (current.nodeType === 3) return true;
    if (current.nodeType !== 1) return false;
    if (navigationRuntimeUnsafe(current) || navigationRuntimeUnsafe(incoming)) return false;
    if (String(current.tagName || "").toUpperCase() !== String(incoming.tagName || "").toUpperCase()) {
      return false;
    }
    if (current.namespaceURI && incoming.namespaceURI && current.namespaceURI !== incoming.namespaceURI) {
      return false;
    }
    const currentKey = navigationNodeKey(current);
    const incomingKey = navigationNodeKey(incoming);
    if ((currentKey || incomingKey) && currentKey !== incomingKey) return false;

    const tag = String(current.tagName || "").toUpperCase();
    if (tag === "INPUT") {
      const currentType = String(current.getAttribute("type") || "text").toLowerCase();
      const incomingType = String(incoming.getAttribute("type") || "text").toLowerCase();
      if (currentType !== incomingType) return false;
    }
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      const currentName = String(current.getAttribute("name") || "");
      const incomingName = String(incoming.getAttribute("name") || "");
      if (currentName !== incomingName || (!currentKey && !currentName)) {
        return false;
      }
    }
    // An explicit key declares semantic form identity. Without one, action
    // and method prevent a conditional form at the same sibling index from
    // inheriting listeners or dirty controls from an unrelated operation.
    if (!currentKey && tag === "FORM") {
      const currentRawAction = String(current.getAttribute("action") || "");
      const incomingRawAction = String(incoming.getAttribute("action") || "");
      if (!currentRawAction || !incomingRawAction) return false;
      const currentAction = absolutizeURL(currentRawAction, windowLocationHref());
      const incomingAction = absolutizeURL(incomingRawAction, windowLocationHref());
      if (currentAction !== incomingAction) return false;
      if (String(current.getAttribute("method") || "get").toLowerCase()
          !== String(incoming.getAttribute("method") || "get").toLowerCase()) return false;
    }
    return true;
  }

  function navigationAttributeValue(name: any, value: any, baseURL: any) {
    if (URL_ATTRS.indexOf(name) >= 0) return absolutizeURL(value, baseURL);
    if (name === "srcset") return absolutizeSrcset(value, baseURL);
    return value;
  }

  function reconcileNavigationAttributes(current: any, incoming: any, baseURL: any) {
    const incomingEntries = attributeEntries(incoming).filter(function(entry: any) {
      return !gosxHost.attributes.isReservedDispatchName(entry.name);
    });
    const incomingNames = new Set(incomingEntries.map(function(entry: any) { return entry.name; }));
    for (const entry of attributeEntries(current) as any) {
      if (!gosxHost.attributes.isReservedDispatchName(entry.name) && !incomingNames.has(entry.name)) current.removeAttribute(entry.name);
    }
    for (const entry of incomingEntries as any) {
      const value = navigationAttributeValue(entry.name, entry.value, baseURL);
      if (current.getAttribute(entry.name) !== value) {
        current.setAttribute(entry.name, value);
      }
    }
  }

  function navigationControlKind(node: any) {
    const tag = String(node && node.tagName || "").toUpperCase();
    if (node && (node.isContentEditable === true
        || String(node.getAttribute && node.getAttribute("contenteditable") || "").toLowerCase() === "true")) {
      return "editable";
    }
    if (tag === "TEXTAREA") return "text";
    if (tag === "SELECT") return "select";
    if (tag !== "INPUT") return "";
    const type = String(node.getAttribute && node.getAttribute("type") || "text").toLowerCase();
    if (type === "hidden" || type === "button" || type === "submit" || type === "reset" || type === "image") {
      return "";
    }
    if (type === "checkbox" || type === "radio") return "check";
    if (type === "file") return "file";
    return "text";
  }

  function navigationDefaultValue(node: any) {
    if (typeof node.defaultValue === "string") return node.defaultValue;
    if (isElement(node, "TEXTAREA")) return String(node.textContent || "");
    return String(node.getAttribute && node.getAttribute("value") || "");
  }

  function navigationSelectDirty(node: any) {
    const options = node && typeof node.querySelectorAll === "function"
      ? toArray(node.querySelectorAll("option"))
      : [];
    for (const option of options) {
      const selected = typeof option.selected === "boolean" ? option.selected : option.hasAttribute("selected");
      const defaultSelected = typeof option.defaultSelected === "boolean"
        ? option.defaultSelected
        : option.hasAttribute("selected");
      if (selected !== defaultSelected) return true;
    }
    return false;
  }

  function navigationSelectedValues(node: any) {
    const values: any[] = [];
    const options = node && typeof node.querySelectorAll === "function"
      ? toArray(node.querySelectorAll("option"))
      : [];
    for (const option of options) {
      const selected = typeof option.selected === "boolean" ? option.selected : option.hasAttribute("selected");
      if (!selected) continue;
      values.push(String(option.value !== undefined
        ? option.value
        : option.getAttribute("value") || option.textContent || ""));
    }
    return values;
  }

  function captureNavigationControlState(node: any) {
    const kind = navigationControlKind(node);
    if (!kind) return null;
    const focused = document.activeElement === node;
    let dirty = false;
    if (kind === "check") {
      const checked = !!node.checked;
      const defaultChecked = typeof node.defaultChecked === "boolean"
        ? node.defaultChecked
        : node.hasAttribute("checked");
      dirty = checked !== defaultChecked;
    } else if (kind === "select") {
      dirty = navigationSelectDirty(node);
    } else if (kind === "editable") {
      dirty = focused;
    } else if (kind !== "file") {
      dirty = String(node.value == null ? "" : node.value) !== navigationDefaultValue(node);
    }

    const state = {
      kind: kind,
      preserve: focused || dirty || kind === "file",
      focused: focused,
      value: node.value,
      checked: node.checked,
      selectedIndex: node.selectedIndex,
      selectedValues: kind === "select" ? navigationSelectedValues(node) : null,
      selectionStart: node.selectionStart,
      selectionEnd: node.selectionEnd,
      selectionDirection: node.selectionDirection,
      html: kind === "editable" ? node.innerHTML : null,
    };
    return state;
  }

  function incomingNavigationControlValue(node: any) {
    if (isElement(node, "INPUT") && node.hasAttribute("value")) {
      return String(node.getAttribute("value") || "");
    }
    if (isElement(node, "TEXTAREA")) {
      return typeof node.value === "string" && node.value !== ""
        ? node.value
        : String(node.textContent || "");
    }
    return node.value;
  }

  function restoreNavigationSelection(node: any, state: any) {
    if (!state || !state.focused || typeof state.selectionStart !== "number" || typeof state.selectionEnd !== "number") {
      return;
    }
    try {
      if (typeof node.setSelectionRange === "function") {
        node.setSelectionRange(state.selectionStart, state.selectionEnd, state.selectionDirection || undefined);
      } else {
        node.selectionStart = state.selectionStart;
        node.selectionEnd = state.selectionEnd;
        if (state.selectionDirection !== undefined) node.selectionDirection = state.selectionDirection;
      }
    } catch (_) {}
  }

  function applyNavigationControlState(current: any, incoming: any, state: any) {
    if (!state) return;
    if (state.preserve) {
      if (state.kind === "editable") {
        if (state.html != null) current.innerHTML = state.html;
      } else if (state.kind === "check" && typeof state.checked === "boolean") {
        current.checked = state.checked;
      } else if (state.kind !== "file" && state.value !== undefined) {
        current.value = state.value;
      }
      if (state.kind === "select" && Array.isArray(state.selectedValues) && current.hasAttribute("multiple")) {
        const selected = new Set(state.selectedValues);
        const options = typeof current.querySelectorAll === "function" ? toArray(current.querySelectorAll("option")) : [];
        for (const option of options) {
          const value = String(option.value !== undefined
            ? option.value
            : option.getAttribute("value") || option.textContent || "");
          option.selected = selected.has(value);
        }
      }
      restoreNavigationSelection(current, state);
      return;
    }

    if (state.kind === "check") {
      current.checked = typeof incoming.checked === "boolean"
        ? incoming.checked
        : incoming.hasAttribute("checked");
      return;
    }
    if (state.kind !== "file") {
      const value = incomingNavigationControlValue(incoming);
      if (value !== undefined) current.value = value;
    }
    if (state.kind === "select" && typeof incoming.selectedIndex === "number") {
      current.selectedIndex = incoming.selectedIndex;
    }
  }

  function reconcileNavigationNode(current: any, incoming: any, baseURL: any, reused: any) {
    if (current.nodeType === 3) {
      const text = String(incoming.textContent || "");
      if (current.textContent !== text) current.textContent = text;
      return current;
    }

    const controlState = captureNavigationControlState(current);
    reconcileNavigationAttributes(current, incoming, baseURL);
    if (!isElement(current, "INPUT")) {
      reconcileNavigationChildren(current, incoming, baseURL, reused);
    }
    applyNavigationControlState(current, incoming, controlState);
    return current;
  }

  function uniqueNavigationChildrenByKey(parent: any) {
    const keyed = new Map();
    const duplicate = new Set();
    for (const child of toArray(parent && parent.childNodes)) {
      const key = navigationNodeKey(child);
      if (!key || duplicate.has(key)) continue;
      if (keyed.has(key)) {
        keyed.delete(key);
        duplicate.add(key);
      } else {
        keyed.set(key, child);
      }
    }
    return keyed;
  }

  function reusableNavigationNode(incoming: any, reused: any) {
    if (!incoming || incoming.nodeType !== 1 || !incoming.getAttribute || !reused) return null;
    const id = String(incoming.getAttribute("id") || "");
    return id && reused.has(id) ? reused.get(id) : null;
  }

  function navigatedBodyChildIncluded(child: any) {
    return !(isElement(child, "SCRIPT") && child.hasAttribute(SCRIPT_ROLE) && child.getAttribute("src"));
  }

  function longestIncreasingSubsequencePositions(values: any[]) {
    const tails: number[] = [];
    const previous = new Array(values.length).fill(-1);
    for (let i = 0; i < values.length; i++) {
      if (values[i] < 0) continue;
      let low = 0;
      let high = tails.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (values[tails[mid]] < values[i]) low = mid + 1;
        else high = mid;
      }
      if (low > 0) previous[i] = tails[low - 1];
      tails[low] = i;
    }
    const positions = new Set();
    let cursor = tails.length ? tails[tails.length - 1] : -1;
    while (cursor >= 0) {
      positions.add(cursor);
      cursor = previous[cursor];
    }
    return positions;
  }

  // Reconcile siblings in incoming order. Unique keys may move while keeping
  // identity; unkeyed nodes are reused only in the same position and only
  // when their element type is safe. This intentionally avoids a fuzzy global
  // match that could attach old listeners/state to unrelated route content.
  function reconcileNavigationChildren(parent: any, incomingParent: any, baseURL: any, reused: any) {
    const keyed = uniqueNavigationChildrenByKey(parent);
    const seenIncomingKeys = new Set();
    const incomingChildren = toArray(incomingParent && incomingParent.childNodes).filter(navigatedBodyChildIncluded);
    const originalChildren = toArray(parent.childNodes);
    const desired: any[] = [];
    const retainedIndices: number[] = [];

    for (let outputIndex = 0; outputIndex < incomingChildren.length; outputIndex++) {
      const incoming = incomingChildren[outputIndex];
      const atPosition = originalChildren[outputIndex] || null;
      const key = navigationNodeKey(incoming);
      const adopted = reusableNavigationNode(incoming, reused);
      let current: any = null;

      if (adopted) {
        current = adopted;
      } else if (key && !seenIncomingKeys.has(key)) {
        current = keyed.get(key) || null;
      } else if (!key && atPosition && !navigationNodeKey(atPosition)
          && navigationNodesCanReconcile(atPosition, incoming)) {
        current = atPosition;
      }
      if (key) seenIncomingKeys.add(key);

      if (current && !adopted && !navigationNodesCanReconcile(current, incoming)) {
        current = null;
      }
      desired.push({ current, incoming, adopted, key });
      retainedIndices.push(current && !adopted && current.parentNode === parent ? originalChildren.indexOf(current) : -1);
    }

    const stationary = longestIncreasingSubsequencePositions(retainedIndices);
    for (const item of desired) {
      if (item.current && !item.adopted) reconcileNavigationNode(item.current, item.incoming, baseURL, reused);
      if (item.key) keyed.delete(item.key);
    }
    const keep = new Set(desired.filter(item => item.current).map(item => item.current));
    for (const child of originalChildren) {
      if (!keep.has(child)) parent.removeChild(child);
    }
    let anchor: any = null;
    for (let i = desired.length - 1; i >= 0; i--) {
      const item = desired[i];
      if (!item.current) item.current = adoptOrClone(item.incoming, baseURL, reused);
      if (!stationary.has(i) || item.current.parentNode !== parent) {
        if (item.current !== anchor) parent.insertBefore(item.current, anchor);
      }
      anchor = item.current;
    }
  }

  function navigationNodeConnected(node: any) {
    const root = document.documentElement || document.body;
    return !!node && !!root && (!root.contains || root.contains(node));
  }

  function navigationEditableFocus(node: any) {
    if (!node || node.nodeType !== 1) return false;
    return !!navigationControlKind(node);
  }

  function replaceBody(nextDoc: any, baseURL: any, reuseIDs: any) {
    const body = document.body;
    const nextBody = nextDoc.body;
    const activeElement = document.activeElement;
    reconcileNavigationAttributes(body, nextBody, baseURL);

    // Capture live mount elements before reconciliation can move them. See
    // window.__gosx_reusable_engines and adoptOrClone above. Resolved via the
    // engine registry's OWN `mount`
    // element reference (not a fresh getElementById(engineID) lookup) since
    // the reuse set is keyed by engine id, while the actual DOM element id
    // is entry.mountId (defaults to entry.id, but is not guaranteed equal) —
    // record.mount.id sidesteps that distinction entirely by using whatever
    // id the live element actually has.
    const reused = new Map();
    if (reuseIDs && typeof reuseIDs.forEach === "function" && window.__gosx && (window.__gosx as any).engines) {
      reuseIDs.forEach(function(engineID: any) {
        const record = (window.__gosx as any).engines.get(engineID);
        const el = record && record.mount;
        if (el && el.id) reused.set(el.id, el);
      });
    }

    reconcileNavigationChildren(body, nextBody, baseURL, reused);
    return {
      focusElement: navigationEditableFocus(activeElement) && navigationNodeConnected(activeElement)
        ? activeElement
        : null,
    };
  }

  function inlineNavigationScriptCanReplay(script: any) {
    if (!isElement(script, "SCRIPT")) return false;
    if (!script.hasAttribute(NAV_INLINE_REPLAY_ATTR)) return false;
    if (script.hasAttribute(SCRIPT_ROLE)) return false;
    if (script.getAttribute("src")) return false;
    if (script.getAttribute(NAV_INLINE_REPLAYED_ATTR) === "true") return false;
    const type = String(script.getAttribute("type") || "").trim().toLowerCase();
    return !type
      || type === "text/javascript"
      || type === "application/javascript"
      || type === "module";
  }

  // The marker value selects when the script replays during navigation.
  // "pre-bootstrap" runs before managed scripts load and before the engine
  // bootstrap consumes the manifest. Every other value replays after
  // bootstrap completes.
  function inlineNavigationReplayPhase(script: any) {
    const value = String(script.getAttribute(NAV_INLINE_REPLAY_ATTR) || "").trim().toLowerCase();
    return value === "pre-bootstrap" ? "pre-bootstrap" : "post";
  }

  function replayInlineNavigationScripts(root: any, phase: any) {
    if (!root || typeof root.querySelectorAll !== "function") return;
    const activePhase = phase === "pre-bootstrap" ? "pre-bootstrap" : "post";
    const scripts = root.querySelectorAll("script[" + NAV_INLINE_REPLAY_ATTR + "]");
    for (const script of toArray(scripts)) {
      if (!inlineNavigationScriptCanReplay(script) || !script.parentNode) {
        continue;
      }
      if (inlineNavigationReplayPhase(script) !== activePhase) {
        continue;
      }
      const executable = document.createElement("script");
      for (const attr of attributeEntries(script) as any) {
        // The fetched document is untrusted with respect to the current
        // response's authorization. Never carry its nonce into the live
        // document; the active document's nonce is the only one that can
        // satisfy the current CSP header.
        if (attr.name === NAV_INLINE_REPLAYED_ATTR || attr.name === "nonce") continue;
        executable.setAttribute(attr.name, attr.value);
      }
      executable.removeAttribute("nonce");
      applyCurrentNonce(executable);
      executable.setAttribute(NAV_INLINE_REPLAYED_ATTR, "true");
      executable.textContent = script.textContent || "";
      script.setAttribute(NAV_INLINE_REPLAYED_ATTR, "true");
      script.parentNode.insertBefore(executable, script);
      script.parentNode.removeChild(script);
    }
  }

  function collectManagedScripts(root: any, baseURL: any) {
    const found: any[] = [];
    function walk(node: any) {
      if (!node || !node.childNodes) return;
      for (const child of toArray(node.childNodes)) {
        if (isElement(child, "SCRIPT") && child.hasAttribute(SCRIPT_ROLE) && child.getAttribute("src")) {
          const attributes: Record<string, any> = {};
          for (const name of ["type", "integrity", "crossorigin", "referrerpolicy",
            "data-gosx-bootstrap-mode", "data-gosx-navigation-patch-url"]) {
            if (child.hasAttribute(name)) attributes[name] = child.getAttribute(name) || "";
          }
          // Relative to the page that wrote it, like src.
          const patch = attributes["data-gosx-navigation-patch-url"];
          if (patch) attributes["data-gosx-navigation-patch-url"] = absolutizeURL(patch, baseURL);
          found.push({
            role: child.getAttribute(SCRIPT_ROLE),
            src: absolutizeURL(child.getAttribute("src"), baseURL),
            attributes: attributes,
          });
        }
        walk(child);
      }
    }
    walk(root);
    return found;
  }

  function findLoadedScript(src: any, includePending?: any) {
    const scripts = document.querySelectorAll("script[src]");
    for (const script of scripts as any) {
      if (absolutizeURL(script.getAttribute("src"), windowLocationHref()) === src) {
        if (!includePending && script.getAttribute("data-gosx-script-loaded") === "pending") {
          continue;
        }
        return script;
      }
    }
    return null;
  }

  function loadManagedScriptTag(role: any, src: any, attributes?: any) {
    const existing = findLoadedScript(src);
    if (existing) {
      existing.setAttribute(SCRIPT_ROLE, existing.getAttribute(SCRIPT_ROLE) || role || "managed");
      return Promise.resolve(false);
    }
    return (gosxHost as any).scripts.load({
      src, role: role || "managed", async: false, nonce: applyCurrentNonce, integrity: attributes && attributes.integrity,
      attributes: {
        type: attributes && attributes.type || "text/javascript",
        crossorigin: attributes && attributes.crossorigin || "anonymous",
        referrerpolicy: attributes && attributes.referrerpolicy || "no-referrer",
        "data-gosx-script-load": "dom", "data-gosx-script-loaded": "pending",
      },
      ready(script: any) { script.setAttribute("data-gosx-script-loaded", "true"); return false; },
      failure() { return new Error("script load failed: " + src); },
    });
  }

  async function loadManagedScript(role: any, src?: any, attributes?: any) {
    if (!src) return false;
    // gosxHost.lifecycle.bootstrapPage is a forwarding shim installed by
    // compatibility.ts on every page (see compatibility.ts), so it is always
    // a function — probing it can never detect whether the real bootstrap
    // bundle already ran. Probe the ambient name directly instead: it stays
    // absent until the bootstrap bundle installs it, matching the pre-typed
    // behavior this guard restores.
    if (role === "bootstrap" && typeof gosxHostCompatibility.read("__gosx_bootstrap_page") === "function") {
      return replaceBootstrap(src, attributes);
    }
    return loadManagedScriptOnce(role, src, attributes);
  }

  // A full bootstrap serves every page. A partial one ("lite", "islands")
  // records its name in window.__gosx.partialBootstrap and can be retired: when
  // the next page needs a different one, retire it and either wake the resident
  // bootstrap or load the new script, which then starts the page itself.
  async function replaceBootstrap(src: any, attributes?: any) {
    const page: any = window.__gosx;
    const running = page.partialBootstrap;
    const wanted = attributes && attributes["data-gosx-bootstrap-mode"];
    if (!running) {
      // The island-only core patches by itself, so its page carries no patch
      // script. A full runtime already running still needs one.
      const patch = attributes && attributes["data-gosx-navigation-patch-url"];
      if (patch && !(gosxHost.patch && (gosxHost.patch as any).apply)) {
        await loadManagedScriptOnce("patch", absolutizeURL(patch, windowLocationHref()));
      }
      return false;
    }
    if (!wanted || wanted === running) return false;
    const partials = page.partialBootstraps;
    partials[running].retire();
    if (partials[wanted]) {
      partials[wanted].activate();
      return false;
    }
    try {
      await loadManagedScriptOnce("bootstrap", src, attributes);
    } catch (error) {
      partials[running].activate();
      throw error;
    }
    return true;
  }

  async function loadManagedScriptOnce(role: any, src?: any, attributes?: any) {
    const cacheKey = "dom:" + src;
    // The initial document already executed its deferred runtime chunks, but
    // the navigation cache starts empty. Reusing the exact same chunk on the
    // next route must not load it again: Scene3D deliberately publishes
    // several non-writable globals and is not a re-entrant module body.
    if (findLoadedScript(src)) {
      scriptCache.set(cacheKey, Promise.resolve());
      return false;
    }
    if (scriptCache.has(cacheKey)) {
      await scriptCache.get(cacheKey);
      return false;
    }

    const promise = loadManagedScriptTag(role, src, attributes);

    scriptCache.set(cacheKey, promise);
    try {
      await promise;
    } catch (error) {
      if (scriptCache.get(cacheKey) === promise) scriptCache.delete(cacheKey);
      throw error;
    }
    return role === "bootstrap";
  }

  async function ensureManagedScripts(nextDoc: any, baseURL: any, collectedScripts: any) {
    const scripts = Array.isArray(collectedScripts)
      ? collectedScripts
      : collectManagedScripts(nextDoc.head, baseURL).concat(collectManagedScripts(nextDoc.body, baseURL));
    scripts.sort(function(a: any, b: any) {
      // The wrapped standard-Go shim captures its Go constructor without
      // replacing TinyGo's shared constructor. Load it first, then TinyGo,
      // before any bootstrap can instantiate either runtime.
      const order: Record<string, number> = {
        "host-compat": -2,
        relay: -1,
        "standard-go-wasm-exec": 0,
        "wasm-exec": 1,
        patch: 2,
        bootstrap: 3,
        lifecycle: 4,
        managed: 5,
      };
      const left = Object.prototype.hasOwnProperty.call(order, a.role) ? order[a.role] : 99;
      const right = Object.prototype.hasOwnProperty.call(order, b.role) ? order[b.role] : 99;
      return left - right;
    });

    let bootstrapLoadedNow = false;
    for (const script of scripts) {
      if (await loadManagedScript(script.role, script.src, script.attributes)) {
        bootstrapLoadedNow = true;
      }
    }
    return bootstrapLoadedNow;
  }

  // Both hooks resolve through the ambient compatibility name AT CALL TIME,
  // not through gosxHost.lifecycle.disposePage/bootstrapPage directly. Once
  // page-disposal.ts and 30k-tail-init.js run, they bind gosxHost.lifecycle
  // to their own concrete closures (Object.assign), which freezes those two
  // properties to whatever ran first. A later installer of the ambient name
  // — an optional lifecycle sidecar may replace the compatibility hook after
  // bootstrap initialized, and older navigation runtimes always read
  // window.__gosx_bootstrap_page/__gosx_dispose_page live at call time — would
  // then be silently skipped. Forwarding through
  // gosxHostCompatibility keeps every later installer live, matching main.
  async function disposeCurrentPage(reuseIDs: any, nextDoc: any) {
    await gosxHostCompatibility.forward("__gosx_dispose_page", [reuseIDs, nextDoc]);
  }

  async function bootstrapCurrentPage(bootstrapLoadedNow: any, reuseIDs: any) {
    if (!bootstrapLoadedNow) {
      await gosxHostCompatibility.forward("__gosx_bootstrap_page", [reuseIDs]);
    }
  }

  function updateHistory(url: any, replace: any) {
    if (!window.history) return;
    if (replace && typeof window.history.replaceState === "function") {
      window.history.replaceState({}, "", url);
      return;
    }
    if (typeof window.history.pushState === "function") {
      window.history.pushState({}, "", url);
    }
  }

  function shouldHandleLink(anchor: any, event: any) {
    if (!isManagedNavigationLink(anchor)) return false;
    if (!isPrimaryNavigationEvent(event)) return false;
    if (!allowsManagedLinkHandling(anchor)) return false;
    return isSameOriginNavigation(anchor.getAttribute("href"), windowLocationHref());
  }

  function isManagedNavigationLink(anchor: any) {
    if (!anchor || !anchor.hasAttribute || hasNativeNavigationOptOut(anchor)) return false;
    if (anchor.hasAttribute(LINK_ATTR)) return true;
    // Explicit markers remain supported for compatibility and policy
    // decoration. The default path is intentionally narrower: only ordinary
    // anchors that already satisfy native-navigation safety constraints.
    return isElement(anchor, "A")
      && allowsManagedLinkHandling(anchor)
      && isSameOriginNavigation(anchor.getAttribute("href"), windowLocationHref());
  }

  function isPrimaryNavigationEvent(event: any) {
    return !!event
      && !event.defaultPrevented
      && event.button === 0
      && !event.metaKey
      && !event.ctrlKey
      && !event.shiftKey
      && !event.altKey;
  }

  function allowsManagedLinkHandling(anchor: any) {
    if (!anchor) {
      return false;
    }
    if (anchor.getAttribute("target") || anchor.hasAttribute("download")) {
      return false;
    }
    const href = String(anchor.getAttribute("href") || "");
    return !!href && href[0] !== "#";
  }

  function isSameOriginNavigation(value: any, baseURL: any) {
    const url = navigationURLParts(value);
    const current = navigationURLParts(baseURL || windowLocationHref());
    return isHTTPNavigationURL(url) && isHTTPNavigationURL(current) && (url as any).origin === (current as any).origin;
  }

  function closestLink(node: any) {
    let current = node;
    while (current) {
      if (isManagedNavigationLink(current)) {
        return current;
      }
      current = current.parentNode;
    }
    return null;
  }

  function shouldHandleForm(form: any, event: any) {
    if (event.defaultPrevented) return false;
    const submitter = event && event.submitter ? event.submitter : null;
    if (!isManagedFormElement(form, submitter)) return false;
    if (formSubmitTarget(form, submitter)) return false;

    const method = formSubmissionMethod(form, submitter);
    if (method !== "GET" && method !== "POST") return false;

    const action = formSubmissionAction(form, submitter) || window.location.href;
    return isSameOriginNavigation(action, windowLocationHref());
  }

  function submitterAttribute(submitter: any, name: any) {
    if (!submitter) return "";
    const attrName = submitterAttributeName(name);
    if (!submitter.hasAttribute || !submitter.hasAttribute(attrName)) {
      return "";
    }
    const property = submitterProperty(submitter, name);
    if (property) {
      return property;
    }
    return typeof submitter.getAttribute === "function" ? String(submitter.getAttribute(attrName) || "") : "";
  }

  function submitterProperty(submitter: any, name: any) {
    if (!submitter || !name) return "";
    const value = submitter[name];
    return typeof value === "string" && value ? value : "";
  }

  function submitterAttributeName(name: any) {
    const key = String(name || "").trim();
    return (SUBMITTER_ATTRS as { formAction: string; formMethod: string; formTarget: string } as Record<string, string>)[key] || key.toLowerCase();
  }

  function formSubmissionMethod(form: any, submitter: any) {
    return managedFormMode(form, submitter).toUpperCase();
  }

  function formSubmissionAction(form: any, submitter: any) {
    return String(
      submitterAttribute(submitter, "formAction")
      || (form && form.getAttribute ? form.getAttribute("action") : "")
      || window.location.href
    );
  }

  function formSubmitTarget(form: any, submitter: any) {
    return String(
      submitterAttribute(submitter, "formTarget")
      || (form && form.getAttribute ? form.getAttribute("target") : "")
      || ""
    ).trim();
  }

  function serializeForm(form: any, submitter: any) {
    const formData = submitter ? new FormData(form, submitter) : new FormData(form);
    const submitterName = submitter && (submitter.name || (typeof submitter.getAttribute === "function" ? submitter.getAttribute("name") : ""));
    const submitterValue = submitter && (submitter.value || (typeof submitter.getAttribute === "function" ? submitter.getAttribute("value") : "") || "");
    if (submitterName && !formData.has(submitterName)) {
      formData.append(submitterName, submitterValue);
    }
    return formData;
  }

  function formCSRFToken(formData: any) {
    if (!formData || typeof formData.get !== "function") return "";
    const token = formData.get("csrf_token");
    if (token == null) return "";
    return String(token);
  }

  function captureManagedFormState(form: any) {
    if (!form || !form.getAttribute) {
      return { pending: null, state: null };
    }
    return {
      pending: form.getAttribute(FORM_PENDING_ATTR),
      state: form.getAttribute(FORM_STATE_ATTR),
    };
  }

  function setManagedFormPending(form: any) {
    if (!form || !form.setAttribute) {
      return;
    }
    form.setAttribute(FORM_PENDING_ATTR, "true");
    form.setAttribute(FORM_STATE_ATTR, "pending");
  }

  function restoreManagedFormState(form: any, snapshot: any) {
    if (!form) {
      return;
    }
    const previous = snapshot || { pending: null, state: null };
    if (previous.pending == null) {
      if (form.removeAttribute) {
        form.removeAttribute(FORM_PENDING_ATTR);
      }
    } else if (form.setAttribute) {
      form.setAttribute(FORM_PENDING_ATTR, previous.pending);
    }
    if (previous.state == null) {
      if (form.setAttribute) {
        form.setAttribute(FORM_STATE_ATTR, "idle");
      }
    } else if (form.setAttribute) {
      form.setAttribute(FORM_STATE_ATTR, previous.state);
    }
  }

  function dispatchManagedFormNavigate(action: any, method: any) {
    dispatchManagedEvent("gosx:form:navigate", {
      detail: {
        action: action,
        method: method,
      },
    });
  }

  function dispatchManagedFormResult(action: any, method: any, response: any, result: any) {
    dispatchManagedEvent("gosx:form:result", {
      detail: {
        action: action,
        method: method,
        ok: !managedActionFailed(response, result),
        status: response ? response.status : 0,
        result: result,
      },
    });
  }

  // A managed redirect intentionally returns a structured action Result with
  // HTTP 303. Fetch's response.ok is false for every 3xx status even when the
  // action contract says {ok:true}, so the parsed result is authoritative when
  // it carries a boolean ok field. Transport status remains the fallback for
  // non-action or malformed responses; field errors always fail the action.
  function managedActionFailed(response: any, result: any) {
    const fieldErrors = result && result.fieldErrors && typeof result.fieldErrors === "object"
      ? Object.keys(result.fieldErrors)
      : [];
    if (fieldErrors.length > 0) return true;
    if (result && typeof result.ok === "boolean") return result.ok === false;
    return !response || !response.ok;
  }

  async function parseJSONResponse(response: any) {
    if (window.__gosx && window.__gosx.transport && typeof window.__gosx.transport.json === "function") {
      return window.__gosx.transport.json(response);
    }
    try {
      return await response.json();
    } catch (_) {
      return null;
    }
  }

  function applyManagedFormData(result: any) {
    if (result && result.data && typeof window.__gosx_set_input_batch === "function") {
      window.__gosx_set_input_batch(JSON.stringify(result.data));
    }
  }

  function hasClass(node: any, className: any) {
    const value = String(node && node.getAttribute && node.getAttribute("class") || "");
    return value.split(/\s+/).indexOf(className) >= 0;
  }

  function managedFormControls(form: any) {
    return collectElements(form, function(node: any) {
      const tag = String(node.tagName || "").toUpperCase();
      return (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA")
        && !!node.getAttribute("name");
    });
  }

  function managedFormFieldControls(form: any, name: any, controls: any) {
    const fieldName = String(name);
    const css = window.CSS;
    if (form && typeof form.querySelectorAll === "function" && css && typeof css.escape === "function") {
      try {
        const matches = toArray(form.querySelectorAll('[name="' + css.escape(fieldName) + '"]')).filter(function(control: any) {
          return !form.contains || form.contains(control);
        });
        if (matches.length > 0) return matches;
      } catch (_) {}
    }
    return controls.filter(function(control: any) {
      return String(control.getAttribute("name") || "") === fieldName;
    });
  }

  function managedFormErrorNodes(form: any) {
    return collectElements(form, function(node: any) {
      return hasClass(node, "form-error");
    });
  }

  function describedFormError(form: any, control: any) {
    const ids = String(control && control.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
    for (const id of ids) {
      const node = document.getElementById(id);
      if (node && hasClass(node, "form-error") && (!form.contains || form.contains(node))) return node;
    }
    return null;
  }

  function managedFieldError(form: any, controls: any, fieldName: any, errors: any) {
    for (const control of controls) {
      const described = describedFormError(form, control);
      if (described) return described;
    }
    for (const node of errors) {
      if (String(node.getAttribute("data-gosx-field-error") || node.getAttribute("data-field-error") || "") === fieldName) {
        return node;
      }
    }
    return errors.length === 1 ? errors[0] : null;
  }

  function linkControlDescription(control: any, errorNode: any) {
    if (!control || !errorNode) return;
    let id = errorNode.getAttribute("id");
    if (!id) {
      formErrorSeq += 1;
      id = "gosx-form-error-" + formErrorSeq;
      errorNode.setAttribute("id", id);
    }
    const ids = String(control.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
    if (ids.indexOf(id) < 0) {
      ids.push(id);
      control.setAttribute("aria-describedby", ids.join(" "));
      const managed = String(control.getAttribute(FORM_ERROR_DESCRIPTION_ATTR) || "").split(/\s+/).filter(Boolean);
      if (managed.indexOf(id) < 0) managed.push(id);
      control.setAttribute(FORM_ERROR_DESCRIPTION_ATTR, managed.join(" "));
    }
  }

  function clearManagedControlDescription(control: any) {
    const managed = String(control.getAttribute(FORM_ERROR_DESCRIPTION_ATTR) || "").split(/\s+/).filter(Boolean);
    if (managed.length === 0) return;
    const ids = String(control.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean).filter(function(id: any) {
      return managed.indexOf(id) < 0;
    });
    if (ids.length > 0) {
      control.setAttribute("aria-describedby", ids.join(" "));
    } else {
      control.removeAttribute("aria-describedby");
    }
    control.removeAttribute(FORM_ERROR_DESCRIPTION_ATTR);
  }

  function managedFormStatus(form: any) {
    return findElement(form, function(node: any) {
      return hasClass(node, "form-status") || hasClass(node, "action-message");
    });
  }

  function managedFormControlFocusable(control: any, form: any) {
    if (!control || control.disabled === true || control.hasAttribute("disabled")) return false;
    if (String(control.tagName || "").toUpperCase() === "INPUT"
        && String(control.getAttribute("type") || "").toLowerCase() === "hidden") return false;
    let node = control;
    while (node) {
      if ((node.hasAttribute && node.hasAttribute("hidden")) || node.hidden === true) return false;
      if (typeof window.getComputedStyle === "function") {
        const style = window.getComputedStyle(node);
        if (style && (style.display === "none" || style.visibility === "hidden")) return false;
      }
      if (node === form) break;
      node = node.parentNode;
    }
    return true;
  }

  function projectManagedFormResult(form: any, response: any, result: any) {
    if (!form || String(form.getAttribute(FORM_PROJECT_ATTR) || "").toLowerCase() === "off") return;
    const controls = managedFormControls(form);
    const errorNodes = managedFormErrorNodes(form);
    for (const control of controls) {
      control.removeAttribute("aria-invalid");
      clearManagedControlDescription(control);
    }
    for (const node of errorNodes) node.textContent = "";
    const status = managedFormStatus(form);
    if (status) status.textContent = "";

    const fieldErrors = result && result.fieldErrors && typeof result.fieldErrors === "object"
      ? result.fieldErrors
      : {};
    const names = Object.keys(fieldErrors);
    for (const name of names) {
      const fieldControls = managedFormFieldControls(form, name, controls);
      if (fieldControls.length === 0) continue;
      const errorNode = managedFieldError(form, fieldControls, name, errorNodes);
      if (errorNode) {
        errorNode.textContent = String(fieldErrors[name] || "");
      }
      for (const control of fieldControls) {
        control.setAttribute("aria-invalid", "true");
        if (errorNode) linkControlDescription(control, errorNode);
      }
    }

    let firstInvalid: any = null;
    for (const control of controls) {
      if (control.getAttribute("aria-invalid") === "true" && managedFormControlFocusable(control, form)) {
        firstInvalid = control;
        break;
      }
    }

    const failed = managedActionFailed(response, result);
    const message = normalizeTextValue(result && result.message);
    const announcement = message || (failed ? "Action failed." : "Action completed.");
    if (status) status.textContent = announcement;
    form.setAttribute(FORM_STATE_ATTR, failed ? "error" : "success");
    announceNavigation(announcement);
    if (firstInvalid) {
      focusElement(firstInvalid, true);
      if (typeof firstInvalid.scrollIntoView === "function") {
        firstInvalid.scrollIntoView({
          behavior: mediaQueryMatches("(prefers-reduced-motion: reduce)") ? "auto" : "smooth",
          block: "center",
        });
      }
    }
  }

  async function submitManagedGetForm(url: any, method: any, formData?: any) {
    await navigate(formNavigationURL(url, formData).href, { replace: false });
    dispatchManagedFormNavigate(url.href, method);
  }

  function hardNavigate(url: any, replace?: any) {
    const location = window.location;
    if (replace && typeof location.replace === "function") {
      location.replace(url);
    } else if (!replace && typeof location.assign === "function") {
      location.assign(url);
    } else {
      location.href = url;
    }
  }

  function reportManagedActionResponseFailure(operation: any, error: any, url: any, method?: any) {
    console.error("[gosx] " + operation + " failed:", error);
    reportNavigationFailure(operation, error, {
      source: url,
      telemetry: { url: url, method: method },
    });
  }

  async function submitManagedActionForm(url: any, method: any, formData: any, form?: any) {
    const csrfToken = formCSRFToken(formData);
    let response: any;
    try {
      response = await gosxRuntimeRequest(url.href, {
        method: method,
        headers: {
          Accept: "application/json",
          "X-Requested-With": "XMLHttpRequest",
          ...(csrfToken ? { "X-CSRF-Token": csrfToken } : {}),
        },
        body: formData,
        redirect: "follow",
      });
    } catch (err) {
      // A rejected request may already have committed server-side; mark it
      // so callers surface an indeterminate result instead of resubmitting.
      if (err && typeof err === "object") (err as { __gosxActionDispatched?: boolean }).__gosxActionDispatched = true;
      else throw Object.assign(new Error(String(err)), { __gosxActionDispatched: true });
      throw err;
    }
    const conflict = window.__gosx && window.__gosx.editConflict;
    if (form && conflict && response.status === 409) return (conflict as any)(form, response, url.href, method);
    let result: any = null;
    try {
      result = await parseJSONResponse(response);
      applyManagedFormData(result);
    } catch (err) {
      reportManagedActionResponseFailure("form action response", err, url.href, method);
    }
    let redirected = false;
    if (result && result.redirect) {
      const redirectURL = navigationURLParts(result.redirect);
      if (!redirectURL || !isSameOriginNavigation(redirectURL.href, windowLocationHref())) {
        reportManagedActionResponseFailure(
          "form action redirect",
          new Error("blocked unsafe action redirect"),
          url.href,
          method,
        );
      } else {
        redirected = true;
        const redirectsCurrent = sameNavigationURL(redirectURL, currentNavigationURL());
        try {
          await navigate(redirectURL.href, {
            force: true,
            revalidate: true,
            mutationBarrier: true,
            replace: redirectsCurrent,
            preserveScroll: redirectsCurrent && !redirectURL.hash,
          });
        } catch (err) {
          reportManagedActionResponseFailure("form action redirect", err, redirectURL.href, method);
          try {
            hardNavigate(redirectURL.href, redirectsCurrent);
          } catch (fallbackError) {
            reportManagedActionResponseFailure("form action redirect fallback", fallbackError, redirectURL.href, method);
          }
        }
      }
    }
    try {
      // This runs after a redirect-backed soft navigation settles, so the
      // result is projected into the destination page's host rather than the
      // outgoing host that body replacement just detached.
      presentManagedFormToast(response, result);
    } catch (err) {
      reportManagedActionResponseFailure("form action toast", err, url.href, method);
    }
    try {
      dispatchManagedFormResult(url.href, method, response, result);
    } catch (err) {
      reportManagedActionResponseFailure("form action result", err, url.href, method);
    }
    return { response: response, result: result, redirected: redirected };
  }

  // captured is the form as the on-demand loader read it at submit time.
  async function submitForm(form: any, submitter?: any, captured?: any) {
    if (!form) return;
    const queue = window.__gosx && window.__gosx.editQueue;
    const queued = queue && form.hasAttribute(FORM_QUEUE_ATTR);
    if (!queued && pendingManagedForms.has(form)) return;
    // Serialize at enqueue: the queue sends this snapshot, not later edits.
    const snapshot = captured || serializeForm(form, submitter);
    // Hold the form from enqueue until this submission settles, so refresh
    // ticks and live regions cannot swap it while a queued edit waits. Holds
    // are counted per form: one settling submission must not release another.
    pendingManagedForms.set(form, (pendingManagedForms.get(form) || 0) + 1);
    try {
      return await (queued ? (queue as any).submit(form, submitter, snapshot, submitFormWith) : submitFormWith(form, submitter, snapshot));
    } finally {
      const holds = pendingManagedForms.get(form) - 1;
      if (holds) pendingManagedForms.set(form, holds);
      else pendingManagedForms.delete(form);
    }
  }

  async function submitFormWith(form: any, submitter: any, formData?: any) {

    const method = formSubmissionMethod(form, submitter);
    const action = formSubmissionAction(form, submitter) || window.location.href;
    const url = new URL(action, window.location.href);
    const previous = captureManagedFormState(form);
    const submission: any = {};
    managedFormSubmissions.set(form, submission);
    let outcome: any = null;

    setManagedFormPending(form);

    try {
      if (method === "GET") {
        await submitManagedGetForm(url, method, formData);
        return;
      }
      outcome = await submitManagedActionForm(url, method, formData, form);
      return outcome;
    } catch (err) {
      console.error("[gosx] form action failed:", err);
      reportNavigationFailure("form action", err, {
        source: url.href,
        telemetry: { url: url.href, method: method },
      });
      // Only failures known to precede dispatch (or idempotent GETs) may
      // fall back to a native resubmission; a failed POST may already
      // have committed, so a second submission could apply it twice.
      const dispatched = method !== "GET" || !!(err && (err as { __gosxActionDispatched?: boolean }).__gosxActionDispatched);
      if (!dispatched) {
        nativeSubmitForm(form, submitter);
      }
      return;
    } finally {
      try {
        if (managedFormSubmissions.get(form) === submission) {
          const acceptedRedirect = outcome && outcome.redirected && !managedActionFailed(outcome.response, outcome.result);
          const current: any = acceptedRedirect ? captureManagedFormState(form) : previous;
          // The destination can retain this form and render fresh lifecycle
          // state. Do not resurrect the previous validation error after an
          // accepted redirect, or overwrite a newer submission's feedback.
          if (acceptedRedirect) {
            if (current.pending === "true") current.pending = null;
            if (current.state === "pending") current.state = "idle";
          }
          restoreManagedFormState(form, current);
          if (outcome && !outcome.redirected
              && (!document.documentElement.contains || document.documentElement.contains(form))) {
            projectManagedFormResult(form, outcome.response, outcome.result);
          }
          managedFormSubmissions.delete(form);
        }
      } catch (err) {
        reportManagedActionResponseFailure("form action projection", err, url.href, method);
      }
    }
  }

  function formNavigationURL(url: any, formData?: any) {
    const next = new URL(url.href);
    const params = new URLSearchParams();
    if (formData && typeof formData.forEach === "function") {
      formData.forEach(function(value: any, key: any) {
        params.append(String(key), value == null ? "" : String(value));
      });
    }
    next.search = params.toString();
    return next;
  }

  function nativeSubmitForm(form: any, submitter?: any) {
    if (!form || !isManagedFormElement(form, submitter)) return;
    // Strip every attribute that makes isManagedFormElement true — FORM_ATTR
    // and/or the shorthand — and temporarily install the universal native
    // opt-out. The latter is required for automatically-managed GET and
    // /__actions/ forms, which have no opt-in attribute to strip. That makes
    // form.requestSubmit() dispatch a fresh event that shouldHandleForm lets
    // through natively instead of re-intercepting its own fallback.
    const hadForm = form.hasAttribute(FORM_ATTR);
    const previousForm: any = hadForm ? form.getAttribute(FORM_ATTR) : null;
    const hadShorthand = form.hasAttribute(FORM_MANAGED_SHORTHAND_ATTR);
    const previousShorthand: any = hadShorthand ? form.getAttribute(FORM_MANAGED_SHORTHAND_ATTR) : null;
    const hadNative = form.hasAttribute(NATIVE_ATTR);
    const previousNative: any = hadNative ? form.getAttribute(NATIVE_ATTR) : null;
    if (hadForm) form.removeAttribute(FORM_ATTR);
    if (hadShorthand) form.removeAttribute(FORM_MANAGED_SHORTHAND_ATTR);
    form.setAttribute(NATIVE_ATTR, "");
    try {
      if (typeof form.requestSubmit === "function") {
        if (submitter) {
          form.requestSubmit(submitter);
        } else {
          form.requestSubmit();
        }
        return;
      }
      if (submitter && typeof submitter.click === "function") {
        submitter.click();
        return;
      }
      if (typeof form.submit === "function") {
        (form as any).submit();
      }
    } finally {
      if (hadForm) form.setAttribute(FORM_ATTR, previousForm);
      if (hadShorthand) form.setAttribute(FORM_MANAGED_SHORTHAND_ATTR, previousShorthand);
      if (hadNative) form.setAttribute(NATIVE_ATTR, previousNative);
      else form.removeAttribute(NATIVE_ATTR);
    }
  }

  function parseDocument(html: any) {
    if (typeof DOMParser === "undefined") {
      throw new Error("DOMParser is not available");
    }
    return new DOMParser().parseFromString(html, "text/html");
  }

  // pageCacheOptsOut reads the FETCHED page's own head, not the live
  // document's — a page opts its own HTML out of pageCache with <meta
  // name="gosx-page-cache" content="no-store">, the same meta/attribute
  // lookup shape as csrfTokenFromMeta above.
  function pageCacheOptsOut(html: any) {
    let doc: any;
    try {
      doc = parseDocument(html);
    } catch (_e) {
      return false;
    }
    const meta: any = findElement(doc && doc.head, function(node: any) {
      return isElement(node, "META")
        && node.getAttribute
        && node.getAttribute("name") === PAGE_CACHE_OPT_OUT_META;
    });
    return !!meta && String(meta.getAttribute("content") || "").toLowerCase() === PAGE_CACHE_OPT_OUT_VALUE;
  }

  // A pageCache entry is a Promise, decorated with its own insertion time
  // (__gosxCachedAt) rather than wrapped in a {value, insertedAt} record, so
  // the map keeps its original Map<string, Promise<{html,url}>> shape for
  // any code outside this module that already reads window.__gosx_page_cache.
  function pageCacheEntryExpired(entry: any) {
    return typeof (entry as any).__gosxCachedAt === "number"
      && (Date.now() - (entry as any).__gosxCachedAt) > PAGE_CACHE_TTL_MS;
  }

  async function fetchPage(url: any, signal?: any, trackFetch?: any) {
    const key = String(url);
    // Evict every expired entry as new work arrives, not only the
    // requested key, and bound the retained HTML.
    for (const [cachedKey, entry] of pageCache) {
      if (pageCacheEntryExpired(entry)) pageCache.delete(cachedKey);
    }
    while (pageCache.size >= PAGE_CACHE_MAX_ENTRIES && !pageCache.has(key)) {
      const oldest = pageCache.keys().next().value;
      if (oldest === undefined) break;
      pageCache.delete(oldest);
    }
    const cached = pageCache.get(key);
    if (cached) {
      if (pageCacheEntryExpired(cached)) {
        pageCache.delete(key);
      } else {
        return cached;
      }
    }

    const fetchID = trackFetch ? ++navigationFetchStarted : 0;
    const request = (async function() {
      const request: RequestInit = {
        headers: {
          Accept: "text/html",
          "X-GoSX-Navigation": "1",
        } as Record<string, string>,
      };
      if (signal) request.signal = signal;
      const response = await gosxRuntimeRequest(url, request);
      if (!response.ok) {
        throw new Error("navigation fetch failed with status " + response.status);
      }
      const responseURL = response.url || key;
      if (!isSameOriginNavigation(responseURL, windowLocationHref())) {
        throw new Error("blocked cross-origin navigation response");
      }
      return {
        html: await response.text(),
        url: responseURL,
        fetchID: fetchID,
      };
    })();

    pageCache.set(key, request);
    (request as any).__gosxCachedAt = Date.now();
    try {
      const page = await request;
      if (pageCacheOptsOut(page.html) && pageCache.get(key) === request) {
        pageCache.delete(key);
      }
      return page;
    } catch (err) {
      if (pageCache.get(key) === request) pageCache.delete(key);
      throw err;
    }
  }

  function prefetchLink(anchor: any, trigger?: any) {
    if (!anchor || !anchor.getAttribute) return Promise.resolve(false);
    if (!shouldPrefetchLink(anchor, trigger || "intent")) return Promise.resolve(false);
    const url = navigationURLParts(anchor.getAttribute("href"));
    if (!url) return Promise.resolve(false);
    anchor.setAttribute(LINK_PREFETCH_STATE_ATTR, "pending");
    return fetchPage(url.href).then(function() {
      anchor.setAttribute(LINK_PREFETCH_STATE_ATTR, "ready");
      return true;
    }).catch(function() {
      anchor.setAttribute(LINK_PREFETCH_STATE_ATTR, "error");
      return false;
    });
  }

  function navigationIsCurrent(sequence: any) {
    return sequence === navigationSequence;
  }

  function navigationAbortError(error: any) {
    return !!error && String(error.name || "") === "AbortError";
  }

  // A managed link can remain on its current page only if navigation failed
  // before page disposal or replacement started.
  const navigationPreApplyFailures = new WeakSet();

  async function navigate(url: any, options?: any) {
    const opts = options || {};
    while (activeNavigationCommit) await activeNavigationCommit;
    const target: any = navigationURLParts(url);
    if (!isHTTPNavigationURL(target)) {
      throw new Error("blocked unsafe navigation URL");
    }
    const current: any = navigationURLParts(windowLocationHref());
    if (!isHTTPNavigationURL(current) || target.origin !== current.origin) {
      ++navigationSequence;
      if (activeNavigationController && typeof activeNavigationController.abort === "function") {
        activeNavigationController.abort();
      }
      activeNavigationController = null;
      activeNavigationURL = "";
      hardNavigate(target.href, !!opts.replace);
      return true;
    }
    const sequence = ++navigationSequence;
    const sharesPendingFetch = !opts.mutationBarrier
      && navigationState.phase === "pending"
      && activeNavigationURL === target.href;
    if (!sharesPendingFetch) {
      if (activeNavigationController && typeof activeNavigationController.abort === "function") {
        activeNavigationController.abort();
      }
      if (opts.revalidate) pageCache.delete(target.href);
    }
    const currentNavigation: any = currentNavigationURL();
    const sameDocument = sameNavigationURL(target, currentNavigation);
    if (!sharesPendingFetch && !opts.force && sameDocument && target.hash !== currentNavigation.hash) {
      activeNavigationController = null;
      activeNavigationURL = "";
      updateHistory(target.href, !!opts.replace);
      setNavigationState({
        phase: "idle",
        currentURL: target.href,
        pendingURL: "",
      }, "navigate:fragment");
      observeNavigation("debug", "navigation fragment changed", { url: target.href });
      finalizeNavigation(target.href, opts, resolveNavigationA11y(target.href));
      return true;
    }
    if (!sharesPendingFetch && !opts.force && sameNavigationURL(target, currentNavigationURL())) {
      activeNavigationController = null;
      activeNavigationURL = "";
      setNavigationState({
        phase: "idle",
        currentURL: target.href,
        pendingURL: "",
      }, "navigate:current");
      observeNavigation("debug", "navigation already current", { url: target.href });
      finalizeNavigation(target.href, opts, resolveNavigationA11y(target.href));
      return true;
    }
    if (!sharesPendingFetch) {
      activeNavigationController = typeof AbortController === "function" ? new AbortController() : null;
      activeNavigationURL = target.href;
    }
    const signal = activeNavigationController ? activeNavigationController.signal : null;
    startNavigation(target.href);
    let beforeApply = true;
    let finishCommit: any;
    let pageRequest: any;
    try {
      const loading = resolveNavigationPage(target.href, signal);
      pageRequest = pageCache.get(target.href);
      const page = await loading;
      if (!navigationIsCurrent(sequence)) {
        observeNavigation("debug", "navigation superseded", { url: String(url || "") });
        return false;
      }
      const nextNavScript = page.nextDoc.querySelector?.("script[data-gosx-navigation]");
      // A page that loads navigation on demand names the runtime beside its loader.
      const nextRuntimeSrc = nextNavScript?.getAttribute("data-gosx-navigation-runtime-url")
        || nextNavScript?.getAttribute("src");
      if (navigationRuntimeURL && nextRuntimeSrc && absolutizeURL(nextRuntimeSrc, page.nextURL) !== navigationRuntimeURL) {
        hardNavigate(page.nextURL, !!opts.replace);
        return true;
      }
      beforeApply = false;
      const reconciliation = await applyNavigatedPage(
        page.nextDoc,
        page.nextURL,
        !!opts.replace,
        () => {
          if (!navigationIsCurrent(sequence)) return false;
          activeNavigationCommit = new Promise((resolve: any) => { finishCommit = resolve; }) as any;
          return true;
        },
        opts.viewTransition === true && !opts.revalidate,
      );
      if (!navigationIsCurrent(sequence)) {
        observeNavigation("debug", "navigation superseded", { url: String(url || "") });
        return false;
      }
      completeNavigation(page.nextURL);
      if (page.fetchID > navigationFetchApplied) navigationFetchApplied = page.fetchID;
      const a11y = resolveNavigationA11y(page.nextURL) as Record<string, any>;
      if (reconciliation && navigationEditableFocus(reconciliation.focusElement)
          && navigationNodeConnected(reconciliation.focusElement)) {
        a11y.preservedFocus = reconciliation.focusElement;
      }
      finalizeNavigation(page.nextURL, opts, a11y);
      return true;
    } catch (err) {
      if (!navigationIsCurrent(sequence) || navigationAbortError(err)) return false;
      const stayOnPage = beforeApply && !!opts.sourceLink;
      // A response can fetch successfully yet fail to parse. Do not cache a
      // page that cannot be applied: a retry must fetch the destination again.
      if (beforeApply && pageRequest && pageCache.get(target.href) === pageRequest) {
        pageCache.delete(target.href);
      }
      // Preserve rejections for programmatic callers; only a managed link's
      // primitive rejection needs a wrapper to mark its pre-apply phase.
      let failure: any = err;
      if (stayOnPage) {
        if (!failure || (typeof failure !== "object" && typeof failure !== "function")) {
          failure = new Error(String(failure));
        }
        navigationPreApplyFailures.add(failure as any);
      }
      failNavigation(failure, url, stayOnPage);
      throw failure;
    } finally {
      if (navigationIsCurrent(sequence)) {
        activeNavigationController = null;
        activeNavigationURL = "";
      }
      if (finishCommit) {
        activeNavigationCommit = null;
        (finishCommit as any)();
      }
    }
  }

  function startNavigation(url: any) {
    setNavigationState({
      phase: "pending",
      pendingURL: String(url || ""),
    }, "navigate:start");
    observeNavigation("info", "navigation started", { url: String(url || "") });
  }

  function completeNavigation(url: any) {
    setNavigationState({
      phase: "idle",
      currentURL: String(url),
      pendingURL: "",
    }, "navigate:complete");
    observeNavigation("info", "navigation completed", { url: String(url || "") });
    sendNavigationBeacons(url);
    prefetchManagedLinks("render");
  }

  function failNavigation(error: any, url: any, stayOnPage?: any) {
    setNavigationState({
      phase: "idle",
      pendingURL: "",
    }, "navigate:error");
    reportNavigationFailure("navigation", error, {
      source: String(url || ""),
      fallback: stayOnPage ? "none" : "native",
      telemetry: { url: String(url || "") },
    });
    observeNavigation("error", "navigation failed", {});
  }

  async function resolveNavigationPage(url: any, signal?: any) {
    const page = await fetchPage(url, signal, true);
    const nextURL = mergeNavigationResponseHash(url, page.url || url);
    return {
      nextURL: nextURL,
      nextDoc: parseDocument(page.html),
      fetchID: Number(page.fetchID || 0),
    };
  }

  // reusableEngineIDs asks the mounted runtime (client/js/bootstrap-src/30-tail.js,
  // window.__gosx_reusable_engines) which currently-mounted engines are safe
  // to carry across this navigation instead of disposing and remounting —
  // same component, same mountId, byte-identical serialized scene props. See
  // that function's doc comment for the full (deliberately conservative)
  // rule. Absent in older bootstrap bundles or non-Scene3D pages, in which
  // case navigation behaves exactly as before (dispose + remount).
  async function reusableEngineIDs(nextDoc: any) {
    if (typeof window.__gosx_reusable_engines !== "function") {
      return new Set();
    }
    try {
      const ids = await Promise.resolve(((window as any).__gosx_reusable_engines as any)(nextDoc));
      return ids instanceof Set ? ids : new Set();
    } catch (_e) {
      return new Set();
    }
  }

  async function applyNavigatedPage(nextDoc: any, nextURL: any, replace: any, beginCommit: any, viewTransition?: any) {
    discoverNavigationCompanions(nextDoc, nextURL);
    // Computed BEFORE disposal — it compares the OUTGOING (still-live)
    // engines against the INCOMING manifest parsed from nextDoc.
    const reuseIDs = await reusableEngineIDs(nextDoc);
    // Head/body replacement adopts nodes out of the parsed document. Capture
    // managed scripts first so head-owned patch/lifecycle chunks are not lost
    // before the ordered loader sees them.
    const managedScripts: any[] = collectManagedScripts(nextDoc.head, nextURL)
      .concat(collectManagedScripts(nextDoc.body, nextURL));
    let reconciliation: any;
    let committing: any;
    function commit() {
      if (committing || !beginCommit()) return committing;
      committing = (async function() {
        await disposeCurrentPage(reuseIDs, nextDoc);
        captureNavigationCompanionURLs(nextDoc, nextDoc.querySelector?.("script[data-gosx-navigation]"), nextURL);
        await replaceManagedHead(nextDoc, nextURL);
        resetNavigationCompanions(nextURL);
        reconciliation = replaceBody(nextDoc, nextURL, reuseIDs);
        updateHistory(nextURL, !!replace);
      })();
      return committing;
    }

    if (viewTransition && typeof (document as any).startViewTransition === "function"
        && !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
      let transition: any;
      try {
        transition = ((document as any).startViewTransition as any)(commit);
      } catch (_error) {}
      if (transition) {
        transition.ready?.catch(function() {});
        transition.finished?.catch(function() {});
        try {
          await transition.updateCallbackDone;
        } catch (error) {
          if (committing) await committing;
          if (!navigationAbortError(error) && (error as any)?.name !== "InvalidStateError") throw error;
        }
      }
    }
    await commit();
    if (!committing) return;
    registerCountdownRoots();
    // Pre-bootstrap replays run before the managed scene chunks load and
    // before bootstrap consumes the manifest. A manifest-rewriting boot
    // script therefore observes the same ordering a full page load gives it.
    replayInlineNavigationScripts(document.body, "pre-bootstrap");
    const bootstrapLoadedNow = await ensureManagedScripts(nextDoc, nextURL, managedScripts);
    await bootstrapCurrentPage(bootstrapLoadedNow, reuseIDs);
    replayInlineNavigationScripts(document.body, "post");
    return reconciliation;
  }

  function applyNavigationScroll(a11y: any, preserveScroll?: any) {
    if (preserveScroll) {
      return;
    }
    if (a11y.hashTarget && typeof a11y.hashTarget.scrollIntoView === "function") {
      a11y.hashTarget.scrollIntoView({ behavior: "instant" });
    } else if (typeof window.scrollTo === "function") {
      window.scrollTo({ top: 0, left: 0, behavior: "instant" });
    }
  }

  function dispatchNavigate(url: any, replace: any, announcement: any, focusTarget?: any) {
    dispatchManagedEvent("gosx:navigate", {
      detail: {
        announcement: announcement,
        focusTargetId: focusTarget && focusTarget.getAttribute ? (focusTarget.getAttribute("id") || "") : "",
        url: url,
        replace: !!replace,
      },
    });
  }

  function finalizeNavigation(url: any, options: any, a11y: any) {
    const opts = options || {};
    applyNavigationScroll(a11y, !!opts.preserveScroll);
    const focusTarget = a11y.preservedFocus || a11y.focusTarget;
    if (!a11y.preservedFocus) focusElement(focusTarget, true);
    const announcement = announceNavigation(a11y.announcement);
    dispatchNavigate(url, opts.replace, announcement, focusTarget);
    // Runs after every soft navigation this function completes, whether it
    // fetched a new document or reconciled the already-current page — see
    // setupPageRevalidation's doc comment.
    setupPageRevalidation();
    // setupPageHeartbeat (gosx#216) follows the exact same rescan lifecycle
    // — see its own doc comment above.
    setupPageHeartbeat();
    discoverNavigationCompanions(document, windowLocationHref());
    syncCueToggles();
    // setupPageWatchers (gosx#214) and setupPageFilters (gosx#215) both
    // follow the exact same rescan lifecycle — see their own doc comments
    // above.
    setupPageWatchers();
    // setupLiveRegions (gosx#217) follows the exact same rescan lifecycle,
    // generalized to many independently-timed roots — see its own doc
    // comment above.
    setupLiveRegions();
    setupPageFilters();
  }

  // documentIsHidden prefers the real, read-only document.hidden a browser
  // provides. Test doubles (and any host that only tracks visibilityState)
  // fall back to the same "hidden" comparison mount-viewport.ts already uses
  // for its own pageVisible fallback.
  function documentIsHidden() {
    if (typeof document.hidden === "boolean") {
      return document.hidden;
    }
    return String(document.visibilityState || "visible").toLowerCase() === "hidden";
  }

  function focusedControlBlocksRevalidation() {
    const active = document.activeElement;
    if (!active) return false;
    switch (String(active.tagName || "").toUpperCase()) {
      case "INPUT":
      case "TEXTAREA":
      case "SELECT":
        return true;
      default:
        return false;
    }
  }

  // Reuses the runtime's own in-flight state: navigationState.phase covers a
  // soft navigation (including a GET form, which navigates) and
  // pendingManagedForms covers a POST/action form submission, which fetches
  // outside the navigate() path.
  function navigationOrFormSubmissionInFlight() {
    return navigationState.phase === "pending" || pendingManagedForms.size > 0;
  }

  // revalidateSuspendCount backs suspendRevalidation (gosx#212): an active
  // reorder drag holds one of these for its whole gesture (pointerdown/grab
  // through drop, cancel, or pointercancel) so a periodic-revalidation DOM
  // swap can never land mid-drag and pull the dragged element out from under
  // the user's pointer or focus. It is a count, not a flag, so two callers
  // that both need revalidation held off (unlikely today — only one reorder
  // gesture can be active at a time — but a real future caller might exist)
  // compose instead of one release accidentally waking the tick for the
  // other.
  let revalidateSuspendCount = 0;

  function revalidationSuspended() {
    return revalidateSuspendCount > 0;
  }

  // suspendRevalidation is the ONLY supported way to hold off periodic
  // revalidation from outside this file — it is deliberately not exposed on
  // navigationAPI: every current caller (the reorder section below) lives in
  // this same closure and can call it directly. Returns a release function;
  // call it exactly once when the interaction that needed quiet ends. A
  // leaked suspension (a release that is never called) disables periodic
  // revalidation for the rest of the page's life, so every caller releases
  // from a finally-equivalent cleanup path, never only from the success path.
  function suspendRevalidation() {
    revalidateSuspendCount += 1;
    let released = false;
    return function releaseRevalidation() {
      if (released) return;
      released = true;
      revalidateSuspendCount = Math.max(0, revalidateSuspendCount - 1);
    };
  }

  // A JS timer's delay is a 32-bit signed int internally; a larger value
  // does not error, it just fires almost immediately (or never, depending
  // on the engine) instead of after the requested delay. Reject a
  // declarative interval that would exceed this bound outright, the same
  // way any other malformed value is rejected below.
  const REVALIDATE_MAX_INTERVAL_MS = 2147483647;
  // A poll slower than this is a config mistake, not a real requirement —
  // clamp instead of rejecting outright so the page still revalidates.
  const REVALIDATE_INTERVAL_CLAMP_MS = 60 * 60 * 1000;

  // parseRevalidateInterval accepts only whole-second or whole-minute
  // Go-style duration literals ("4s", "90s", "2m") — this is a small
  // declarative subset, not a general Go duration parser. Anything else, a
  // duration under one second, or a duration past the 32-bit timer bound,
  // is invalid.
  function parseRevalidateInterval(value: any) {
    const trimmed = String(value == null ? "" : value).trim();
    const match = /^([0-9]+)(s|m)$/.exec(trimmed);
    if (!match) return null;
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const ms = match[2] === "m" ? amount * 60000 : amount * 1000;
    if (ms < 1000 || ms > REVALIDATE_MAX_INTERVAL_MS) return null;
    return ms;
  }

  function findRevalidateElement() {
    return findElement(document.body, function(node: any) {
      return node.hasAttribute && node.hasAttribute(REVALIDATE_INTERVAL_ATTR);
    });
  }

  function teardownPageRevalidation() {
    if (revalidateTimerHandle != null) {
      clearInterval(revalidateTimerHandle);
    }
    revalidateTimerHandle = null;
    revalidateSrc = "";
    revalidateHasBaseline = false;
    revalidateLastBody = null;
    revalidateIntervalMs = 0;
    revalidateHiddenSince = null;
  }

  function triggerPeriodicRevalidation() {
    revalidateNavigation().catch(function(error: any) {
      reportNavigationFailure("periodic revalidation", error, {
        source: revalidateSrc || windowLocationHref(),
      });
    });
  }

  async function pollRevalidateSrc() {
    // Skip if the previous poll's fetch/text() awaits have not settled yet
    // — an overlapping request in flight for the same src answers nothing
    // an already-pending one won't, and would race it for revalidateLastBody.
    if (revalidatePollInFlight) {
      return;
    }
    revalidatePollInFlight = true;
    const generation = revalidateGeneration;
    try {
      let response: any;
      try {
        response = await gosxRuntimeRequest(revalidateSrc, {
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
      } catch (_error: any) {
        return; // Fetch errors skip silently; the next tick tries again.
      }
      if (generation !== revalidateGeneration) {
        // Navigation moved on while this fetch was in flight. This response
        // belongs to whatever page was current when it started, not the one
        // current now — discard it rather than writing its baseline.
        return;
      }
      if (!response || !response.ok) {
        return;
      }
      let body: any;
      try {
        body = await response.text();
      } catch (_error: any) {
        return;
      }
      if (generation !== revalidateGeneration) {
        return;
      }
      if (!revalidateHasBaseline) {
        // The first successful poll only records the baseline — it never
        // triggers a revalidation on its own.
        revalidateHasBaseline = true;
        revalidateLastBody = body;
        return;
      }
      if (body === revalidateLastBody) {
        return;
      }
      revalidateLastBody = body;
      triggerPeriodicRevalidation();
    } finally {
      revalidatePollInFlight = false;
    }
  }

  function runRevalidateTick() {
    if (
      documentIsHidden()
      || focusedControlBlocksRevalidation()
      || navigationOrFormSubmissionInFlight()
      || revalidationSuspended()
    ) {
      return;
    }
    if (!revalidateSrc) {
      triggerPeriodicRevalidation();
      return;
    }
    pollRevalidateSrc();
  }

  // onRevalidateVisibilityChange runs a catch-up tick the moment the
  // document becomes visible again, if at least one full interval elapsed
  // while it was hidden — runRevalidateTick's own documentIsHidden() guard
  // otherwise means a page hidden for hours only revalidates once it is
  // looked at again, which can be long after its data went stale.
  function onRevalidateVisibilityChange() {
    if (documentIsHidden()) {
      if (revalidateHiddenSince == null) {
        revalidateHiddenSince = Date.now();
      }
      return;
    }
    const hiddenSince = revalidateHiddenSince;
    revalidateHiddenSince = null;
    if (hiddenSince == null || !revalidateIntervalMs) {
      return;
    }
    if (Date.now() - hiddenSince >= revalidateIntervalMs) {
      runRevalidateTick();
    }
  }

  // setupPageRevalidation scans for the FIRST element carrying
  // data-gosx-revalidate-interval on page boot and after every soft
  // navigation (see finalizeNavigation and the initial-document replay
  // below), tearing down any previous timer first so a page without the
  // attribute, or with new attribute values, always gets a fresh read.
  function setupPageRevalidation() {
    // Every call — page boot and every soft navigation — starts a new
    // generation, even one that ends up disabling or not finding periodic
    // revalidation. See revalidateGeneration's declaration for why.
    revalidateGeneration += 1;
    teardownPageRevalidation();
    const target: Element | any = findRevalidateElement();
    if (!target) {
      return;
    }

    const rawInterval = target.getAttribute(REVALIDATE_INTERVAL_ATTR);
    let intervalMs = parseRevalidateInterval(rawInterval);
    if (intervalMs == null) {
      console.warn(
        "[gosx] invalid " + REVALIDATE_INTERVAL_ATTR + " value "
        + JSON.stringify(String(rawInterval || "")) + "; periodic revalidation is disabled for this page",
      );
      return;
    }
    if (intervalMs > REVALIDATE_INTERVAL_CLAMP_MS) {
      console.warn(
        "[gosx] " + REVALIDATE_INTERVAL_ATTR + " value " + JSON.stringify(String(rawInterval || ""))
        + " exceeds the 1 hour maximum for periodic revalidation; clamping to 1 hour",
      );
      intervalMs = REVALIDATE_INTERVAL_CLAMP_MS;
    }

    const rawSrc = target.hasAttribute(REVALIDATE_SRC_ATTR) ? target.getAttribute(REVALIDATE_SRC_ATTR) : "";
    if (rawSrc) {
      if (!isSameOriginNavigation(rawSrc, windowLocationHref())) {
        console.warn(
          "[gosx] " + REVALIDATE_SRC_ATTR + " must be same-origin: " + JSON.stringify(String(rawSrc))
          + "; periodic revalidation is disabled for this page",
        );
        return;
      }
      const parsedSrc = navigationURLParts(rawSrc);
      revalidateSrc = parsedSrc ? parsedSrc.href : "";
    }

    revalidateIntervalMs = intervalMs;
    revalidateTimerHandle = setInterval(runRevalidateTick, intervalMs);
  }

  // ---------------------------------------------------------------------
  // Shared synthesized audio cues (data-gosx-countdown-cue and
  // data-gosx-watch's "cue" effect, gosx#213 / gosx#214)
  //
  // One AudioContext for the whole runtime, constructed lazily on the
  // page's first user gesture — a pointerdown or a keydown, whichever
  // comes first, through the once-listeners registered near the bottom of
  // this file — and never before, so construction never races a browser's
  // autoplay gate with nothing to resume it. Both data-gosx-countdown-cue
  // below and data-gosx-watch's "cue" effect (see "Attention watcher")
  // call the same playCountdownCue entry point against the same context
  // and the same fixed, tiny tone vocabulary; there is exactly one audio
  // subsystem here, not two kept in sync by hand.
  //
  // This is deliberately independent of window.__gosx.arcadeAudio
  // (client/js/bootstrap-src/30c2-tail-arcade-audio.ts): arcadeAudio ships
  // only inside the islands/hubs bootstrap bundle, while this file is the
  // always-on navigation runtime every page loads — a plain countdown-only
  // page must get its cues without depending on a bundle it may never
  // load.
  // ---------------------------------------------------------------------

  const AUDIO_CUE_NAMES = { beep: true, chime: true };
  let audioCueContext: any = null;

  // Cue mute (D1 item 7, gosx#217 extension): a runtime-wide switch that
  // silences every cue playCountdownCue would otherwise play, without
  // touching the countdown/watcher state that decides WHEN a cue would
  // fire. audioCuesMuted is the one module-level source of truth;
  // CUE_MUTED_STORAGE_KEY only persists a visitor's choice across a
  // reload, and is never read again after boot except through the public
  // cuesAPI below.
  const CUE_TOGGLE_ATTR = "data-gosx-cue-toggle";
  const CUE_TOGGLE_STATE_ATTR = "data-gosx-cue-state";
  const CUE_LABEL_ON_ATTR = "data-gosx-cue-label-on";
  const CUE_LABEL_OFF_ATTR = "data-gosx-cue-label-off";
  const CUE_MUTED_STORAGE_KEY = "gosx:cues:muted";
  let audioCuesMuted = false;
  let audioCueMuteRevision = 0;
  // cueToggleTagWarned is the same one-time-warning latch shape
  // regionBootstrapWarned uses below for checkRegionBootstrapDiagnostic:
  // set once, checked first, never reset — a page with several
  // data-gosx-cue-toggle controls gets exactly one console warning for
  // the first non-button one syncCueToggles ever finds, not one per
  // control and not one per rescan.
  let cueToggleTagWarned = false;

  // readStoredCueMute runs once at boot, before the first countdown tick,
  // so a stored mute silences the very first crossing. Every storage
  // access is wrapped: private mode and a sandboxed frame throw here.
  function readStoredCueMute() {
    try {
      const storage = typeof window !== "undefined" ? window.localStorage : null;
      return !!storage && storage.getItem(CUE_MUTED_STORAGE_KEY) === "1";
    } catch (_e: any) { return false; }
  }

  function writeStoredCueMute(muted: any) {
    try {
      const storage = typeof window !== "undefined" ? window.localStorage : null;
      if (storage) storage.setItem(CUE_MUTED_STORAGE_KEY, muted ? "1" : "0");
    } catch (_e: any) { /* the in-memory state is authoritative for this page */ }
  }

  function findCueToggleElements() {
    const found: any[] = [];
    walkElements(document.body, function(node: any) {
      if (node.hasAttribute && node.hasAttribute(CUE_TOGGLE_ATTR)) found.push(node);
      return true;
    });
    return found;
  }

  // syncCueToggles writes the live state onto every control: aria-pressed
  // ("true" means sound on), data-gosx-cue-state, and the optional label.
  // It runs at boot, after every soft navigation, and on every
  // gosx:region:after rescan, so a control a swap just rendered never
  // shows the server default over the visitor's own choice.
  function syncCueToggles() {
    const on = !audioCuesMuted;
    for (const node of findCueToggleElements()) {
      if (!cueToggleTagWarned && node.tagName && String(node.tagName).toUpperCase() !== "BUTTON") {
        cueToggleTagWarned = true;
        console.warn(
          "[gosx] " + CUE_TOGGLE_ATTR + " expects a <button type=\"button\">; found <" + String(node.tagName).toLowerCase() + ">",
        );
      }
      if (node.getAttribute("aria-pressed") !== String(on)) node.setAttribute("aria-pressed", String(on));
      if (node.getAttribute(CUE_TOGGLE_STATE_ATTR) !== (on ? "on" : "off")) node.setAttribute(CUE_TOGGLE_STATE_ATTR, on ? "on" : "off");
      const label = node.getAttribute(on ? CUE_LABEL_ON_ATTR : CUE_LABEL_OFF_ATTR);
      if (label != null && String(node.textContent || "").trim() !== label) node.textContent = label;
    }
  }

  function setCuesMuted(muted: any) {
    const next = !!muted;
    if (next === audioCuesMuted) return;
    audioCuesMuted = next;
    audioCueMuteRevision += 1;
    writeStoredCueMute(next);
    syncCueToggles();
    if (typeof CustomEvent === "function" && typeof document.dispatchEvent === "function") {
      document.dispatchEvent(new CustomEvent("gosx:cue:muted", { detail: { muted: next } }));
    }
  }

  function onCueToggleClick(event: any) {
    for (let node = event && event.target; node && node !== document; node = node.parentNode) {
      if (!node.hasAttribute || !node.hasAttribute(CUE_TOGGLE_ATTR)) continue;
      // NavigationCueToggleAttr's own doc comment asks for a dedicated
      // <button type="button">, which has no default action to preserve
      // — preventDefault here is normally a harmless no-op, not a real
      // behavior change. But a node that ALSO carries data-gosx-action or
      // href is deliberately left alone: this listener's only job is the
      // mute toggle, and it must never swallow a click actions.ts's own
      // listener, or an ordinary link navigation, still needs to see.
      const carriesOtherBehavior = node.hasAttribute("data-gosx-action") || node.hasAttribute("href");
      if (!carriesOtherBehavior && typeof event.preventDefault === "function") {
        event.preventDefault();
      }
      setCuesMuted(!audioCuesMuted);
      return;
    }
  }

  function audioCueMixer() {
    const mixer: any = typeof window !== "undefined" && window.__gosx && window.__gosx.audioMixer;
    return mixer && typeof mixer.context === "function" && typeof mixer.input === "function" ? mixer : null;
  }

  function audioCueContextConstructor() {
    return (typeof window !== "undefined" && (window.AudioContext || window.webkitAudioContext)) || null;
  }

  // primeAudioCueContext is the pointerdown/keydown once-listener body. It
  // is the ONLY place that ever constructs audioCueContext — playCountdownCue
  // below never does — so a cue threshold crossed before the visitor's
  // first gesture stays silent instead of constructing a context nothing
  // has unlocked yet.
  function primeAudioCueContext() {
    if (audioCueContext) {
      resumeAudioCueContextIfSuspended();
      return;
    }
    // Share the page's mixer context when one is installed, so countdown cues
    // obey the ui bus; otherwise construct a private context.
    const mixer = audioCueMixer();
    const Ctor: any = audioCueContextConstructor();
    if (!Ctor && !mixer) return;
    try {
      audioCueContext = (mixer && mixer.context()) || new Ctor();
    } catch (_e: any) {
      audioCueContext = null;
      return;
    }
    resumeAudioCueContextIfSuspended();
  }

  // resumeAudioCueContextIfSuspended is best-effort and fire-and-forget:
  // AudioContext#resume() returns a promise this runtime never awaits, so
  // a call site right after this can still observe state === "suspended"
  // for one more tick even on a successful resume. playCountdownCue below
  // schedules its tone regardless — a still-suspended context safely
  // queues a scheduled node in every browser gosx targets, and a context a
  // browser has permanently blocked drops the audio there, not here.
  function resumeAudioCueContextIfSuspended() {
    if (!audioCueContext) return;
    if (audioCueContext.state === "suspended" && typeof audioCueContext.resume === "function") {
      try {
        audioCueContext.resume()?.catch(function() {});
      } catch (_e: any) {
        // Best-effort: a later gesture or cue attempt tries again.
      }
    }
  }

  // daysFromCivil converts a proleptic-Gregorian calendar date to a day
  // count since the Unix epoch (Howard Hinnant's days_from_civil
  // algorithm). parseCountdownInstant uses this instead of `new Date(...)`
  // because a test's installManualClock replaces the global Date with a
  // now()-only double — the countdown timer must still parse instants
  // under that double the same way every other clock read in this file
  // only ever calls Date.now().
  //
  // The reference algorithm special-cases a negative `y` (era = floor((y
  // >= 0 ? y : y - 399) / 400)) to work around C++ integer division
  // truncating toward zero. JavaScript's Math.floor already floors
  // negative numbers correctly, and COUNTDOWN_INSTANT_RE's year group is
  // exactly four digits — the only negative `y` that expression can ever
  // reach is -1 (year "0000" with month <= 2) — so the special case is a
  // no-op here: Math.floor(y / 400) alone gives the identical result for
  // every reachable input. Verified against the reference formula across
  // the full reachable range with no divergence.
  function daysFromCivil(year: any, month: any, day: any) {
    const y = month <= 2 ? year - 1 : year;
    const era = Math.floor(y / 400);
    const yoe = y - era * 400;
    const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
    const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
    return era * 146097 + doe - 719468;
  }

  // daysInMonth returns how many days `month` (1-12) has in `year`,
  // derived from daysFromCivil itself — the gap between the first day of
  // `month` and the first day of the next one — instead of a separate
  // 28/29/30/31 table with its own leap-year rule to keep in sync with the
  // civil math above.
  function daysInMonth(year: any, month: any) {
    const nextMonth = month === 12 ? 1 : month + 1;
    const nextYear = month === 12 ? year + 1 : year;
    return daysFromCivil(nextYear, nextMonth, 1) - daysFromCivil(year, month, 1);
  }

  // No `i` flag and no trimming: Go's time.Parse(time.RFC3339, ...) is
  // case-sensitive ("T" and "Z" only, never "t"/"z") and rejects leading
  // or trailing whitespace. gosx#178 review finding m13 — the runtime must
  // fail closed on exactly the same strings the check-time validator
  // (ir/validate.go) and Go's own parser do, not a superset of them.
  const COUNTDOWN_INSTANT_RE =
    /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$/;

  // parseCountdownInstant returns the target instant in epoch
  // milliseconds, or null for anything that is not a valid RFC3339
  // instant. A static value this rejects never reaches the browser —
  // `gosx check` fails closed on it (see ir/validate.go) — so null here
  // means either a dynamic expression value that evaluated to a bad
  // string at render time, or hand-authored markup that bypassed gosx
  // rendering entirely.
  //
  // The day and zone-offset bounds below (gosx#178 review finding M5)
  // mirror exactly what Go's time.Parse(time.RFC3339, ...) accepts: a day
  // bounded by the actual length of its month (leap years included, via
  // daysInMonth above), and a zone offset whose hour is at most 24 and
  // whose minute is at most 60 — Go's own zone-offset parser uses `>` (not
  // `>=`) against those two figures, so e.g. "+24:00" is accepted by both
  // sides and "+99:99" is rejected by both. Differential-tested against
  // time.Parse across a 531-case corpus (every month/day boundary across
  // eight years, every offset edge case, every case/whitespace variant):
  // zero acceptance or value mismatches beyond the documented sub-millisecond
  // fraction rounding.
  function parseCountdownInstant(value: any) {
    const trimmed = String(value == null ? "" : value);
    const match = COUNTDOWN_INSTANT_RE.exec(trimmed);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month) || hour > 23 || minute > 59 || second > 59) {
      return null;
    }
    const fraction = match[7] ? Number("0" + match[7]) : 0;
    let offsetMinutes = 0;
    const zone = match[8];
    if (zone !== "Z") {
      const sign = zone[0] === "-" ? -1 : 1;
      const offsetHour = Number(zone.slice(1, 3));
      const offsetMinute = Number(zone.slice(4, 6));
      if (offsetHour > 24 || offsetMinute > 60) {
        return null;
      }
      offsetMinutes = sign * (offsetHour * 60 + offsetMinute);
    }
    const days = daysFromCivil(year, month, day);
    const utcSeconds = days * 86400 + hour * 3600 + minute * 60 + second - offsetMinutes * 60;
    const ms = utcSeconds * 1000 + Math.round(fraction * 1000);
    return Number.isFinite(ms) ? ms : null;
  }

  // isValidCountdownWarnClassToken accepts any non-empty, whitespace-free
  // token as a CSS class name for data-gosx-countdown-warn (gosx#213):
  // this is not a full CSS identifier grammar, just enough to reject a
  // token that could never work as one attribute-value class (embedded
  // whitespace would silently become two class names, or none, once
  // written through setAttribute("class", ...)).
  function isValidCountdownWarnClassToken(token: any) {
    return !/\s/.test(token);
  }

  function elementClassNames(el: any) {
    return String((el.getAttribute && el.getAttribute("class")) || "").split(/\s+/).filter(Boolean);
  }

  // setElementClassActive adds or removes one named class by editing the
  // class attribute directly rather than through element.classList —
  // matching every other DOM-attribute read/write in this file, and
  // keeping the toggle testable through the same getAttribute/setAttribute
  // surface the rest of the runtime's test doubles already implement.
  // Shared by data-gosx-countdown-warn's tiers below and data-gosx-watch's
  // "class" effect (gosx#213 / gosx#214) — both are the same "toggle one
  // class by name on some element" operation.
  //
  // It compares against the CURRENT state before writing anything: most
  // calls pass the same `active` value as the call before (a countdown
  // tick re-asserting a tier that has not changed, or a watcher rescan
  // re-asserting a still-true condition), and a real DOM write on every
  // one of them would both burn a style/layout recalculation for nothing
  // and re-serialize the class attribute (author whitespace collapsed to
  // single spaces) even though nothing changed. A real toggle still
  // normalizes the attribute the same way it always did.
  function setElementClassActive(el: any, className: any, active: any) {
    if (!el || typeof el.getAttribute !== "function" || typeof el.setAttribute !== "function") return;
    const classes = elementClassNames(el);
    const idx = classes.indexOf(className);
    const has = idx !== -1;
    if (active === has) {
      return;
    }
    if (active) {
      classes.push(className);
    } else {
      classes.splice(idx, 1);
    }
    if (classes.length) {
      el.setAttribute("class", classes.join(" "));
    } else if (typeof el.removeAttribute === "function") {
      el.removeAttribute("class");
    }
  }

  function findCountdownRootElements() {
    const found: any[] = [];
    walkElements(document.body, function(node: any) {
      if (node.hasAttribute && node.hasAttribute(COUNTDOWN_ATTR)) {
        found.push(node);
      }
      return true;
    });
    return found;
  }


  // reorderTargetIndex is the pure pointer-position -> target-index function
  // gosx#212 requires (see client/js's reorder unit tests). `pointerY` is a
  // viewport-space Y coordinate — the same space PointerEvent.clientY and
  // Element.getBoundingClientRect() both use, so a scrolled container needs
  // no special handling here: its items' rects already reflect the scroll
  // position, the same way they reflect anything else about layout. `rects`
  // lists every OTHER item in the sortable list — everything except the one
  // being dragged — in current top-to-bottom order, each as { top, height }.
  //
  // The rule is a midpoint crossing: the dragged item belongs immediately
  // before the first remaining item whose vertical midpoint the pointer has
  // not yet reached. The return value is an insertion index into `rects`:
  // 0 places the dragged item before rects[0], rects.length places it after
  // the last one. An empty `rects` (a single-item list, dragging the only
  // item) always returns 0 — there is nowhere else it could go.
  function reorderTargetIndex(pointerY: any, rects: any) {
    const list = rects || [];
    for (let i = 0; i < list.length; i += 1) {
      const rect = list[i];
      const midpoint = rect.top + rect.height / 2;
      if (pointerY < midpoint) {
        return i;
      }
    }
    return list.length;
  }

  function addManagedClass(node: any, className: any) {
    if (!node || !node.setAttribute || !node.getAttribute) return;
    const current = String(node.getAttribute("class") || "").split(/\s+/).filter(Boolean);
    if (current.indexOf(className) < 0) {
      current.push(className);
      node.setAttribute("class", current.join(" "));
    }
  }

  function removeManagedClass(node: any, className: any) {
    if (!node || !node.setAttribute || !node.getAttribute) return;
    const current = String(node.getAttribute("class") || "").split(/\s+/).filter(Boolean);
    const next = current.filter(function(name: any) { return name !== className; });
    if (next.length !== current.length) {
      node.setAttribute("class", next.join(" "));
    }
  }

  function reorderContainerTruthy(value: any) {
    // Mirrors managedFormShorthandTruthy's rule (gosx#179): a bare attribute
    // and "" are truthy, "false" opts out, anything else is truthy.
    return managedFormShorthandTruthy(value);
  }

  function isReorderContainer(node: any) {
    return !!(node
      && node.hasAttribute
      && node.hasAttribute(REORDER_CONTAINER_ATTR)
      && reorderContainerTruthy(node.getAttribute(REORDER_CONTAINER_ATTR)));
  }

  // reorderItems lists CONTAINER's direct children that carry
  // REORDER_ITEM_ATTR, in current DOM order. A pointer-drag placeholder has
  // that attribute stripped at creation (see beginReorderPointerDrag), so it
  // never appears here — every caller below can treat this list as "the
  // real, identity-bearing items" with no further filtering.
  function reorderItems(container: any) {
    return toArray(container && container.children).filter(function(child: any) {
      return child.nodeType === 1 && child.hasAttribute && child.hasAttribute(REORDER_ITEM_ATTR);
    });
  }

  // closestReorderAncestor walks up from `node` (inclusive) the same way
  // closestLink above walks up to find a managed link — this file's
  // established idiom for "nearest ancestor with attribute X" — rather than
  // the native Element.closest(), which not every embedding DOM guarantees.
  function closestReorderAncestor(node: any, attrName: any) {
    let current = node;
    while (current) {
      if (current.hasAttribute && current.hasAttribute(attrName)) {
        return current;
      }
      current = current.parentNode;
    }
    return null;
  }

  function reorderHandleFromTarget(target: any) {
    return closestReorderAncestor(target, REORDER_HANDLE_ATTR);
  }

  function reorderItemFromHandle(handle: any) {
    return closestReorderAncestor(handle, REORDER_ITEM_ATTR);
  }

  function reorderContainerFromItem(item: any) {
    return item && item.parentNode && item.parentNode.nodeType === 1 ? item.parentNode : null;
  }

  // reorderHandleForTarget resolves an event target (a pointerdown target or
  // a focused keydown target) to { handle, item, container }, or null if the
  // target is not part of any sortable list. A descendant explicitly marked
  // REORDER_HANDLE_ATTR is always the handle; failing that, the item itself
  // is the handle ONLY when it declares no dedicated handle anywhere in its
  // subtree — a click on an item's body text is not a drag gesture when that
  // item has its own handle element elsewhere.
  function reorderHandleForTarget(target: any) {
    const explicitHandle = reorderHandleFromTarget(target);
    if (explicitHandle) {
      const item = reorderItemFromHandle(explicitHandle);
      const container = reorderContainerFromItem(item);
      if (item && container && isReorderContainer(container)) {
        return { handle: explicitHandle, item: item, container: container };
      }
      return null;
    }
    const item = closestReorderAncestor(target, REORDER_ITEM_ATTR);
    if (!item || (item.querySelector && item.querySelector("[" + REORDER_HANDLE_ATTR + "]"))) {
      return null;
    }
    const container = reorderContainerFromItem(item);
    if (!container || !isReorderContainer(container)) return null;
    return { handle: item, item: item, container: container };
  }

  // autoScrollAxisDelta is shared by reorder and fixed-target transfer. The
  // edge is capped at half a short container so its two zones never overlap.
  function autoScrollAxisDelta(pointer: any, start: any, end: any, edgePx: any, maxPx: any) {
    const coordinate = Number(pointer);
    const from = Number(start);
    const to = Number(end);
    const max = Number(maxPx);
    if (!Number.isFinite(coordinate) || !Number.isFinite(from)
        || !Number.isFinite(to) || !(to > from) || !Number.isFinite(max) || !(max > 0)) {
      return 0;
    }
    const edge = Math.min(Math.max(0, Number(edgePx)), (to - from) / 2);
    if (!(edge > 0)) return 0;
    if (coordinate <= from) return -max;
    if (coordinate >= to) return max;
    const topZoneEnd = from + edge;
    if (coordinate < topZoneEnd) {
      const depth = (topZoneEnd - coordinate) / edge;
      return -Math.min(max, Math.max(1, Math.round(depth * max)));
    }
    const bottomZoneStart = to - edge;
    if (coordinate > bottomZoneStart) {
      const depth = (coordinate - bottomZoneStart) / edge;
      return Math.min(max, Math.max(1, Math.round(depth * max)));
    }
    return 0;
  }

  function reorderAutoScrollDelta(clientY: any, containerRect: any) {
    if (!containerRect) return 0;
    return autoScrollAxisDelta(
      clientY,
      containerRect.top,
      containerRect.bottom,
      REORDER_AUTOSCROLL_EDGE_PX,
      REORDER_AUTOSCROLL_MAX_PX,
    );
  }

  const reorderAPI = {
    targetIndexForPointer: reorderTargetIndex,
    autoScrollDeltaForPointer: reorderAutoScrollDelta,
  };
  gosxHost.reorder = reorderAPI;
  window.__gosx.reorder = Object.assign(window.__gosx.reorder || {}, reorderAPI);

  function transferTruthy(value: any) {
    return managedFormShorthandTruthy(value);
  }

  function isTransferRoot(node: any) {
    return !!(node
      && node.hasAttribute
      && node.hasAttribute(TRANSFER_ROOT_ATTR)
      && transferTruthy(node.getAttribute(TRANSFER_ROOT_ATTR)));
  }

  function closestTransferAncestor(node: any, attrName: any) {
    let current = node;
    while (current) {
      if (current.hasAttribute && current.hasAttribute(attrName)) {
        return current;
      }
      current = current.parentNode;
    }
    return null;
  }

  function transferRootForNode(node: any) {
    const root = closestTransferAncestor(node, TRANSFER_ROOT_ATTR);
    return root && isTransferRoot(root) ? root : null;
  }

  function transferSourceID(source: any) {
    return String((source && source.getAttribute && source.getAttribute(TRANSFER_SOURCE_ATTR)) || "").trim();
  }

  function transferTargetID(target: any) {
    return String((target && target.getAttribute && target.getAttribute(TRANSFER_TARGET_ATTR)) || "").trim();
  }

  function transferNodeDisabled(node: any, target: any) {
    if (!node) return true;
    if (node.disabled === true || (node.hasAttribute && node.hasAttribute("disabled"))) return true;
    if (node.getAttribute && String(node.getAttribute("aria-disabled") || "").trim().toLowerCase() === "true") {
      return true;
    }
    if (node.hasAttribute && node.hasAttribute("data-gosx-transfer-disabled")
        && transferTruthy(node.getAttribute("data-gosx-transfer-disabled"))) {
      return true;
    }
    if (target && node.hasAttribute && node.hasAttribute("data-gosx-transfer-locked")
        && transferTruthy(node.getAttribute("data-gosx-transfer-locked"))) {
      return true;
    }
    if (target && node.hasAttribute && node.hasAttribute("data-gosx-transfer-eligible")
        && !transferTruthy(node.getAttribute("data-gosx-transfer-eligible"))) {
      return true;
    }
    return false;
  }

  function transferSources(root: any) {
    return collectElements(root, function(node: any) {
      return !!(node.hasAttribute
        && node.hasAttribute(TRANSFER_SOURCE_ATTR)
        && transferSourceID(node)
        && transferRootForNode(node) === root);
    });
  }

  function transferTargets(root: any) {
    return collectElements(root, function(node: any) {
      return !!(node.hasAttribute
        && node.hasAttribute(TRANSFER_TARGET_ATTR)
        && transferTargetID(node)
        && transferRootForNode(node) === root);
    });
  }

  function transferTargetEligibleForSource(target: any, source: any) {
    const raw = String((target && target.getAttribute && target.getAttribute(TRANSFER_ELIGIBLE_FOR_ATTR)) || "").trim();
    if (!raw) return true;
    const sourceID = transferSourceID(source);
    return raw.split(/[\s,]+/).filter(Boolean).some(function(candidate: any) {
      return candidate === "*" || (!!sourceID && candidate === sourceID);
    });
  }

  function transferAvailableTargets(root: any, source: any) {
    return transferTargets(root).filter(function(target: any) {
      return !transferNodeDisabled(target, true) && transferTargetEligibleForSource(target, source);
    });
  }

  // A body click on a source with a dedicated handle is intentionally inert;
  // the author has chosen the exact grip that starts a transfer. If no grip
  // exists, the source itself is the handle, which keeps simple card markup
  // declarative and keyboard reachable.
  function transferResolvedSource(target: any) {
    const explicitHandle = closestTransferAncestor(target, TRANSFER_HANDLE_ATTR);
    if (explicitHandle) {
      const source = closestTransferAncestor(explicitHandle, TRANSFER_SOURCE_ATTR);
      const root = transferRootForNode(source);
      if (!source || !root || transferRootForNode(explicitHandle) !== root) return null;
      return { handle: explicitHandle, source: source, root: root };
    }

    const source = closestTransferAncestor(target, TRANSFER_SOURCE_ATTR);
    if (!source) return null;
    const root = transferRootForNode(source);
    if (!root || transferNodeDisabled(source, false)) return null;
    const dedicated = source.querySelector ? source.querySelector("[" + TRANSFER_HANDLE_ATTR + "]") : null;
    if (dedicated) return null;
    return { handle: source, source: source, root: root };
  }

  function transferTargetAtPoint(root: any, clientX: any, clientY: any, source: any) {
    const x = Number(clientX);
    const y = Number(clientY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    for (const target of transferAvailableTargets(root, source)) {
      if (!target.getBoundingClientRect) continue;
      const rect = target.getBoundingClientRect();
      const left = Number(rect.left) || 0;
      const top = Number(rect.top) || 0;
      const right = Number.isFinite(Number(rect.right)) ? Number(rect.right) : left + (Number(rect.width) || 0);
      const bottom = Number.isFinite(Number(rect.bottom)) ? Number(rect.bottom) : top + (Number(rect.height) || 0);
      if (x >= left && x <= right && y >= top && y <= bottom) return target;
    }
    return null;
  }

  const transferAPI = {
    targetForPointer: transferTargetAtPoint,
    eligibleTargets: transferAvailableTargets,
  };
  gosxHost.transfer = transferAPI;
  window.__gosx.transfer = Object.assign(window.__gosx.transfer || {}, transferAPI);

  const countdownAPI = {
    retarget: function(root: any, instant: any) {
      if (root) return retargetCountdownRoot(root, instant);
      let changed = false;
      for (const root of countdownTargets.keys()) changed = retargetCountdownRoot(root) || changed;
      return changed;
    },
  };
  gosxHost.countdown = countdownAPI;
  window.__gosx.countdown = Object.assign(window.__gosx.countdown || {}, countdownAPI);

  // ---------------------------------------------------------------------
  // Region-bootstrap diagnostic (data-gosx-region, gosx#227)
  //
  // data-gosx-region lives in regions.ts, which ships only inside a
  // BOOTSTRAP bundle — never in this lean framework-owned navigation
  // payload every page already gets from app.EnableNavigation(). A
  // page that renders data-gosx-region without also opting into a
  // bootstrap bundle (ctx.Runtime().EnableBootstrap(), or any of the
  // other PageRuntime calls that imply it — an island, an engine, a hub)
  // gets a region that is SILENTLY INERT: the server-rendered initial
  // content is correct, but nothing ever fetches RegionURLAttr, on any
  // trigger, ever — no error and no warning reaches a production
  // console. This is genuinely not knowable statically (see
  // runtime_contract.go's RegionAttr doc comment for the full reasoning:
  // whether a page ends up with an active PageRuntime is a runtime side
  // effect of executing arbitrary page and layout Go code — conditional
  // logic, shared helpers, feature flags — not a property `gosx check`
  // can read off the compiled template IR it inspects, which never even
  // looks at the paired .server.go file or the resolved layout chain).
  // So this is a runtime, dev-console-only safety net instead of a
  // build-time or check-time one: once the page has had a fair chance to
  // finish loading — giving a real bootstrap bundle, if the page
  // declares one, time to fetch, execute, and mount regions.ts — warn
  // exactly once — the diagnostic's own regionBootstrapWarned latch below
  // makes checkRegionBootstrapDiagnostic idempotent regardless of how many
  // times it is invoked — if a data-gosx-region element is present in the
  // DOM but window.__gosx.regions (the marker regions.ts itself installs
  // once it mounts) never appeared.
  //
  // Scoped deliberately to the INITIAL page load only, via window `load`:
  // once a real bootstrap bundle mounts once in a session it stays
  // mounted (this runtime never tears a loaded feature library back down
  // on a later soft navigation), so "never mounted" is a property of the
  // whole session, correctly observed once, near the moment a real
  // bootstrap bundle would reasonably have finished fetching, executing,
  // and installing window.__gosx.regions. A soft-navigated-to page is
  // deliberately NOT re-checked here: doing so on a useful timescale would
  // mean racing an asynchronously-fetched bootstrap script with no
  // reliable "it's had long enough" signal to wait for, trading one
  // silent failure mode for an unreliable, possibly-noisy one.
  //
  // REGION_DIAGNOSTIC_ATTR intentionally duplicates the literal string
  // RegionAttr holds in package gosx's runtime_contract.go rather than
  // importing it — this file has no dependency on that Go package, the
  // same "resolves runtime globals independently, small values duplicated
  // rather than imported" convention the live-region section above
  // documents for its own REGION_POLL_MAX_INTERVAL_MS.
  const REGION_DIAGNOSTIC_ATTR = "data-gosx-region";
  let regionBootstrapWarned = false;

  function checkRegionBootstrapDiagnostic() {
    if (regionBootstrapWarned) return;
    if (typeof console === "undefined" || typeof console.warn !== "function") return;
    if (!document || typeof document.querySelector !== "function") return;
    if (window.__gosx && window.__gosx.regions) return;
    if (!document.querySelector("[" + REGION_DIAGNOSTIC_ATTR + "]")) return;
    regionBootstrapWarned = true;
    console.warn(
      "[gosx] found " + REGION_DIAGNOSTIC_ATTR + " on this page, but its region runtime never "
      + "loaded. " + REGION_DIAGNOSTIC_ATTR + " lives in the bootstrap bundle, not in the lean "
      + "navigation runtime every page loads by default — call ctx.Runtime().EnableBootstrap() "
      + "(or otherwise opt this page or its layout into a bootstrap bundle) so the region "
      + "actually refreshes. Until then its server-rendered content is correct but never "
      + "updates. See the client runtime guide's \"Live-bound regions\" section "
      + "(\"Periodic region refresh\").",
    );
  }

  // A real browser fires window `load` exactly once, well past the point
  // any bootstrap bundle the page did request would reasonably have
  // fetched, executed, and mounted regions.ts.
  if (typeof window.addEventListener === "function") {
    window.addEventListener("load", checkRegionBootstrapDiagnostic);
  }

  function revalidateNavigation(options?: any) {
    // Force a same-URL revalidation through the normal navigation lifecycle.
    // The returned promise rejects without mutating the current document when
    // fetch fails, so callers can choose an appropriate hard-load fallback.
    const opts = Object.assign({
      replace: true,
      preserveScroll: true,
    }, options || {}, {
      force: true,
      revalidate: true,
    });
    return navigate(windowLocationHref(), opts);
  }

  function refreshNavigationState() {
    // Legacy refresh() is synchronous and state-only.
    applyNavigationState();
    return currentNavigationSnapshot();
  }

  function refreshInitialDocumentNavigation() {
    // The navigation host can execute from <head> while the parser is still
    // building <body>. Replay after DOMContentLoaded so initial-document links
    // receive the same current/prefetch state as links installed by soft nav.
    // Bindings depend on that current marker, so refresh them only after the
    // navigation replay. Both operations are synchronous and idempotent.
    refreshNavigationState();
    prefetchManagedLinks("render");
    setupPageRevalidation();
    setupPageHeartbeat();
    discoverNavigationCompanions(document, windowLocationHref());
    syncCueToggles();
    setupPageWatchers();
    setupLiveRegions();
    setupPageFilters();
    const actions = ((window.__gosx as any) && (window.__gosx as any).actions) || (gosxHost.actions as any);
    if (actions && typeof actions.refreshBindings === "function") {
      actions.refreshBindings();
    }
  }

  function currentNavigationFetchEpoch() {
    return {
      started: navigationFetchStarted,
      applied: navigationFetchApplied,
    };
  }

  function onClick(event: any) {
    const toastDismiss = managedToastDismissTarget(event.target);
    if (toastDismiss) {
      event.preventDefault();
      removeManagedToast(managedToastForDismiss(toastDismiss), "dismiss");
      return;
    }
    const anchor = closestLink(event.target);
    if (!shouldHandleLink(anchor, event)) return;
    event.preventDefault();
    followLink(anchor);
  }

  function followLink(anchor: any) {
    const url = new URL(anchor.getAttribute("href"), window.location.href);
    navigate(url.href, {
      replace: false,
      sourceLink: anchor,
      viewTransition: anchor.hasAttribute("data-gosx-view-transition"),
    }).catch(function(err: any) {
      console.error("[gosx] navigation failed:", err);
      if (navigationPreApplyFailures.has(err)) {
        navigationPreApplyFailures.delete(err);
        // The link remains available for retry, and the current page keeps
        // its unsaved controls, engines and focus. Do not turn a failed GET
        // into a full-page load that can discard that state.
        const message = "Could not open the page. Try the link again.";
        if (!presentManagedFormToast({ ok: false }, { message: message })) {
          const previous = findElement(document.body, function(node: any) {
            return node.hasAttribute && node.hasAttribute("data-gosx-navigation-error");
          });
          if (previous) removeManagedToast(previous, "replaced");
          const notice = document.createElement("div");
          if (typeof notice.showPopover !== "function") {
            // Native alerts avoid moving focus, scrolling to an offscreen
            // dialog, and reliance on inline CSS in older browsers.
            window.alert(message);
            return;
          }
          notice.setAttribute("popover", "manual");
          notice.setAttribute("role", "alert");
          notice.setAttribute("data-gosx-navigation-error", "");
          notice.setAttribute(TOAST_ATTR, "");
          const copy = document.createElement("span");
          copy.setAttribute("class", "gosx-toast__message");
          copy.textContent = " " + message + " Press Escape to dismiss. ";
          const dismiss = document.createElement("button");
          dismiss.setAttribute("type", "button");
          dismiss.setAttribute(TOAST_DISMISS_ATTR, "");
          dismiss.setAttribute("aria-label", "Dismiss notification");
          dismiss.textContent = "×";
          notice.appendChild(copy);
          notice.appendChild(dismiss);
          // Native popovers occupy the top layer without inline styles or
          // affecting a grid/flex layout or focus.
          document.body.appendChild(notice);
          notice.showPopover();
        }
        return;
      }
      window.location.href = url.href;
    });
  }

  function dismissNavigationErrorOnEscape(event: any) {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    const notice = findElement(document.body, function(node: any) {
      return node.hasAttribute && node.hasAttribute("data-gosx-navigation-error");
    });
    if (notice) {
      // The notice is above a managed disclosure. Consume Escape before
      // document capture handlers can close the underlying draft instead.
      event.preventDefault();
      event.stopPropagation();
      removeManagedToast(notice, "dismiss");
    }
  }

  function onMouseOver(event: any) {
    const anchor = closestLink(event.target);
    if (!isManagedNavigationLink(anchor)) return;
    prefetchLink(anchor, "hover");
  }

  function onSubmit(event: any) {
    const form = event.target;
    if (!shouldHandleForm(form, event)) return;
    event.preventDefault();
    followForm(form, event.submitter || null);
  }

  function followForm(form: any, submitter: any, captured?: any) {
    submitForm(form, submitter, captured).catch(function(err: any) {
      console.error("[gosx] form submit failed:", err);
      if (err && err.__gosxActionDispatched) {
        reportNavigationFailure("form action", err, {
          source: formSubmissionAction(form, submitter),
          telemetry: { method: formSubmissionMethod(form, submitter) },
        });
        return;
      }
      form.submit();
    });
  }

  function onFocusIn(event: any) {
    const anchor = closestLink(event.target);
    if (!isManagedNavigationLink(anchor)) return;
    prefetchLink(anchor, "focus");
  }

  function onPopState(event: any, force?: boolean) {
    // Local application state can own a history entry without replacing the
    // document. Emit the intent before starting navigation so handler order
    // cannot force an unnecessary page morph (for example, editor selection).
    if (typeof CustomEvent === "function" && typeof document.dispatchEvent === "function") {
      const intent = new CustomEvent("gosx:popstate", {
        cancelable: true,
        detail: { state: event && event.state, url: window.location.href },
      });
      if (!document.dispatchEvent(intent)) return;
    }
    // force: the traversal happened before this runtime loaded, so its state
    // already names the destination and would otherwise skip the render.
    navigate(window.location.href, { replace: true, preserveScroll: true, force: force === true }).catch(function(err: any) {
      console.error("[gosx] popstate navigation failed:", err);
      // The browser already moved the URL. A soft-nav failure here would
      // leave the old DOM under the new URL, so fall back to a hard load
      // of the URL the history entry points at — the same safety net
      // onClick has.
      window.location.reload();
    });
  }

  // A loaded script registers a factory. Installation belongs to the live
  // document, so preloading from a parsed response cannot touch outgoing DOM.
  let navigationDocumentGeneration = 0;
  let pendingNavigationGesture: any = null;
  const companionLoads: Map<any, any> = new Map();
  const navScript = document.currentScript || document.querySelector?.("script[data-gosx-navigation]");
  const navigationRuntimeSrc = navScript?.getAttribute("src");
  const navigationRuntimeURL = navigationRuntimeSrc ? absolutizeURL(navigationRuntimeSrc, windowLocationHref()) : "";
  const navigationCompanionURLs: Map<any, any> = new Map();
  const companionDefinitions: Record<string, any> = {
    cues: {
      matches: (node: any) => node.hasAttribute("data-gosx-countdown-cue")
        || /(?:^|,)\s*cue:/.test(node.getAttribute(WATCH_EFFECT_ATTR) || ""),
      api: () => ({ audioCueMixer, cueContextForPlayback }),
    },
    countdown: {
      matches: (node: any) => node.hasAttribute(COUNTDOWN_ATTR),
      api: () => ({
        AUDIO_CUE_NAMES, COUNTDOWN_ATTR, COUNTDOWN_THEN_ATTR, countdownTarget,
        findCountdownRootElements, isValidCountdownWarnClassToken,
        playCountdownCue, reportNavigationFailure, requestCountdownRevalidation, retargetCountdownRoot,
        setElementClassActive, toArray, windowLocationHref,
      }),
    },
    reorder: {
      matches: isReorderContainer,
      handle: (target: any) => reorderHandleForTarget(target)?.handle,
      api: () => ({
        AUTOSCROLL_TICK_MS, FORM_PENDING_ATTR, FORM_STATE_ATTR, REORDER_HANDLE_ATTR,
        REORDER_ITEM_ATTR, addManagedClass, announceNavigation, captureManagedFormState,
        collectElements, csrfTokenFromElement, csrfTokenFromMeta, dispatchManagedEvent,
        focusElement, gestureInUse, gosxRuntimeRequest, isReorderContainer,
        navigationURLParts, normalizeTextValue, parseJSONResponse, removeManagedClass,
        reorderAutoScrollDelta, reorderContainerFromItem, reorderHandleForTarget, reorderItemFromHandle,
        reorderItems, reorderTargetIndex, reportNavigationFailure, restoreManagedFormState,
        setManagedFormPending, suspendRevalidation, toArray, windowLocationHref,
      }),
    },
    transfer: {
      matches: isTransferRoot,
      handle(target: any) {
        const resolved = transferResolvedSource(target);
        if (resolved && !transferNodeDisabled(resolved.handle, false) && !transferNodeDisabled(resolved.source, false)) {
          return resolved.handle;
        }
      },
      api: () => ({
        AUTOSCROLL_EDGE_PX, AUTOSCROLL_MAX_PX, AUTOSCROLL_TICK_MS, FORM_PENDING_ATTR,
        FORM_STATE_ATTR, TRANSFER_HANDLE_ATTR, addManagedClass, announceNavigation,
        autoScrollAxisDelta, captureManagedFormState, collectElements, dispatchManagedEvent,
        focusElement, gestureInUse, isSameOriginNavigation, isTransferRoot,
        managedActionFailed, navigationURLParts, normalizeTextValue, removeManagedClass,
        reportNavigationFailure, restoreManagedFormState, setManagedFormPending, submitAction,
        suspendRevalidation, transferAvailableTargets, transferNodeDisabled, transferResolvedSource,
        transferSourceID, transferSources, transferTargetAtPoint, transferTargetID, windowLocationHref,
      }),
    },
  };
  const companionNames = Object.keys(companionDefinitions);
  const gestureCompanions = ["reorder", "transfer"];
  gosxHost.navigationCompanions = {
    register(name: any, install: any) {
      if (!Object.prototype.hasOwnProperty.call(companionDefinitions, name) || typeof install !== "function") return;
      const src = document.currentScript?.getAttribute("src");
      if (!src) return;
      const url = absolutizeURL(src, windowLocationHref());
      const feature = companionDefinitions[name];
      feature.factories ||= new Map();
      if (!feature.factories.has(url)) feature.factories.set(url, install);
      if (feature.url === url) installNavigationCompanion(name);
    },
  };

  function scriptCompanionURL(doc: any, script: any, name: any, baseURL: any) {
    const url = script?.getAttribute("data-gosx-navigation-" + name + "-url")
      || doc.querySelector?.('script[data-gosx-navigation-companion="' + name + '"][src]')?.getAttribute("src");
    return url ? absolutizeURL(url, baseURL) : "";
  }

  function captureNavigationCompanionURLs(doc: any, script: any, baseURL: any) {
    navigationCompanionURLs.clear();
    for (const name of companionNames) {
      const url = scriptCompanionURL(doc, script, name, baseURL);
      if (url) navigationCompanionURLs.set(name, url);
    }
  }

  captureNavigationCompanionURLs(document, navScript, windowLocationHref());

  function navigationCompanionURL(name: any, doc: any, baseURL: any) {
    const configured = doc === document
      ? navigationCompanionURLs.get(name)
      : scriptCompanionURL(doc, doc.querySelector?.("script[data-gosx-navigation]"), name, baseURL);
    const prefix = doc.querySelector?.('meta[name="gosx-base-path"]')?.getAttribute("content") || "";
    return configured
      || absolutizeURL(prefix + "/gosx/assets/runtime/navigation-" + name + ".js", baseURL);
  }

  function loadNavigationCompanion(name: any, doc: any, baseURL: any) {
    const url = navigationCompanionURL(name, doc, baseURL);
    const feature = companionDefinitions[name];
    if (feature.factories?.has(url)) return Promise.resolve();
    const pending = companionLoads.get(url);
    if (pending) return pending;
    const initial = findLoadedScript(url, true);
    const promise = (gosxHost as any).scripts.load({
      src: url, existing: initial, policy: false, nonce: applyCurrentNonce,
      attributes: { "data-gosx-navigation-companion": name },
      ready() { if (!feature.factories?.has(url)) throw new Error("navigation companion failed to load: " + url); },
      failure() { return new Error("navigation companion failed to load: " + url); },
    });
    companionLoads.set(url, promise);
    promise.catch(function() {
      if (companionLoads.get(url) === promise) companionLoads.delete(url);
    });
    return promise;
  }

  function installNavigationCompanion(name: any) {
    const feature = companionDefinitions[name];
    const install = feature.factories?.get(feature.url);
    if (!install || feature.instance || feature.generation !== navigationDocumentGeneration) return;
    if (!findElement(document.body, (node: any) => node.hasAttribute && feature.matches(node))) return;
    if (name === "countdown") registerCountdownRoots();
    feature.instance = install(feature.api());
    feature.instance.scan?.();
    if (pendingNavigationGesture?.name === name) replayNavigationGesture(feature);
  }

  function activateNavigationCompanion(name: any) {
    const feature = companionDefinitions[name];
    feature.url = navigationCompanionURL(name, document, windowLocationHref());
    feature.generation = navigationDocumentGeneration;
    if (feature.instance) {
      feature.instance.scan?.();
    } else if (feature.factories?.has(feature.url)) {
      installNavigationCompanion(name);
    } else {
      const generation = navigationDocumentGeneration;
      loadNavigationCompanion(name, document, windowLocationHref()).catch(function(error: any) {
        if (pendingNavigationGesture?.name === name && pendingNavigationGesture.generation === generation) clearNavigationGesture();
        if (generation === navigationDocumentGeneration) {
          reportNavigationFailure("navigation companion", error, { source: name });
        }
      });
    }
  }

  function discoverNavigationCompanions(doc: any, baseURL: any) {
    const live = doc === document;
    if (live) registerCountdownRoots();
    for (const name of companionNames) {
      const feature = companionDefinitions[name];
      if (findElement(doc.body, (node: any) => node.hasAttribute && feature.matches(node))) {
        if (live) activateNavigationCompanion(name);
        else loadNavigationCompanion(name, doc, baseURL).catch(function() {});
      } else if (live) {
        feature.generation = undefined;
        feature.instance?.cancel?.();
      }
    }
    if (live) {
      if (pendingNavigationGesture && !navigationNodeConnected(pendingNavigationGesture.handle)) clearNavigationGesture();
      for (const name of gestureCompanions) {
        const feature = companionDefinitions[name];
        const handle = feature.instance?.handle();
        if (handle && (!navigationNodeConnected(handle) || feature.handle(handle) !== handle)) feature.instance.cancel();
      }
    }
  }

  function resetNavigationCompanions(nextURL: any) {
    navigationDocumentGeneration += 1;
    clearNavigationGesture();
    countdownTargets.clear();
    for (const name of companionNames) {
      const feature = companionDefinitions[name];
      feature.instance?.cancel?.();
      if (feature.url !== navigationCompanionURL(name, document, nextURL)) feature.instance = undefined;
    }
  }

  const countdownTargets: Map<any, any> = new Map();

  function registerCountdownRoots() {
    const roots = new Set(findCountdownRootElements());
    for (const root of countdownTargets.keys()) {
      if (!roots.has(root)) countdownTargets.delete(root);
    }
    for (const root of roots) {
      const authored = root.getAttribute(COUNTDOWN_ATTR);
      const state = countdownTargets.get(root);
      if (!state || state.authored !== authored) {
        countdownTargets.set(root, { authored, instant: parseCountdownInstant(authored) });
      }
    }
  }

  function countdownTarget(root: any) {
    return countdownTargets.get(root)?.instant;
  }

  function retargetCountdownRoot(root: any, explicitInstant?: any) {
    const state = countdownTargets.get(root);
    if (!state || state.instant == null || !navigationNodeConnected(root)) return false;
    const authored = root.getAttribute(COUNTDOWN_ATTR);
    const instant = parseCountdownInstant(explicitInstant == null ? authored : String(explicitInstant));
    if (instant == null) return false;
    state.authored = authored;
    if (instant === state.instant) return false;
    state.instant = instant;
    companionDefinitions.countdown.instance?.retarget(root, instant);
    return true;
  }

  let countdownLastRevalidatedAt = -Infinity;

  function requestCountdownRevalidation(onError: any) {
    if (revalidateTimerHandle == null || revalidationSuspended() || documentIsHidden()
        || focusedControlBlocksRevalidation() || navigationOrFormSubmissionInFlight()) return false;
    const now = Date.now();
    if (now - countdownLastRevalidatedAt < revalidateIntervalMs) return false;
    countdownLastRevalidatedAt = now;
    revalidateNavigation().catch(onError);
    return true;
  }

  function cueContextForPlayback() {
    if (audioCuesMuted || !audioCueContext) return null;
    resumeAudioCueContextIfSuspended();
    return audioCueContext;
  }

  function playCountdownCue(name: any) {
    if (!audioCueContext || audioCuesMuted) return;
    const feature = companionDefinitions.cues;
    if (feature.instance) {
      feature.instance.play(name);
    } else {
      const generation = navigationDocumentGeneration;
      const muteRevision = audioCueMuteRevision;
      loadNavigationCompanion("cues", document, windowLocationHref()).then(function() {
        if (muteRevision === audioCueMuteRevision && feature.generation === generation
            && generation === navigationDocumentGeneration) feature.instance?.play(name);
      }).catch(function() {});
    }
  }

  function gestureInUse() {
    return !!pendingNavigationGesture || gestureCompanions.some((name: any) => companionDefinitions[name].instance?.active());
  }

  function clearNavigationGesture() {
    const gesture = pendingNavigationGesture;
    pendingNavigationGesture = null;
    if (gesture?.pointerId != null) {
      try { gesture.handle.releasePointerCapture?.(gesture.pointerId); } catch (_: any) {}
    }
    gesture?.release();
    return gesture;
  }

  function snapshotNavigationInput(event: any) {
    // Keep the original target and coordinates without retaining the DOM event
    // or depending on its defaultPrevented state after we consume it.
    return {
      type: event.type, target: event.target, key: event.key, shiftKey: event.shiftKey,
      pointerId: event.pointerId, pointerType: event.pointerType, isPrimary: event.isPrimary,
      button: event.button, clientX: event.clientX, clientY: event.clientY,
      preventDefault() {},
    };
  }

  function replayNavigationGesture(feature: any) {
    const gesture = clearNavigationGesture();
    if (gesture.generation !== navigationDocumentGeneration || !navigationNodeConnected(gesture.handle)
        || feature.handle(gesture.events[0].target) !== gesture.handle) return;
    for (const event of gesture.events) feature.instance[event.type](event);
  }

  function onNavigationGesture(event: any) {
    if (event.defaultPrevented) return;
    const key = event.key;
    const pending = pendingNavigationGesture;
    if (pending && !navigationNodeConnected(pending.handle)) clearNavigationGesture();
    if (pendingNavigationGesture) {
      if (key === "Escape") {
        event.preventDefault();
        clearNavigationGesture();
      } else if (pending.pointerId == null && /^(?: |Spacebar|Enter|Tab|Arrow(?:Up|Down|Left|Right))$/.test(key)) {
        event.preventDefault();
        if (pending.events.length < 64) pending.events.push(snapshotNavigationInput(event));
      }
      return;
    }
    const active = gestureCompanions.find((name: any) => companionDefinitions[name].instance?.active());
    if (active) {
      if (event.type === "keydown") companionDefinitions[active].instance.keydown(event);
      return;
    }
    const keyboard = event.type === "keydown";
    if (keyboard ? key !== " " && key !== "Spacebar" && key !== "Enter"
      : event.isPrimary === false || (event.pointerType === "mouse" && event.button !== 0) || event.pointerId == null) return;
    for (const name of gestureCompanions) {
      const feature = companionDefinitions[name];
      const handle = feature.handle(event.target);
      if (!handle) continue;
      if (feature.instance) {
        feature.instance[event.type](event);
      } else {
        event.preventDefault();
        pendingNavigationGesture = {
          name, handle, generation: navigationDocumentGeneration,
          pointerId: keyboard ? null : event.pointerId,
          events: [snapshotNavigationInput(event)],
          release: suspendRevalidation(),
        };
        if (!keyboard) {
          try { handle.setPointerCapture?.(event.pointerId); } catch (_: any) {}
        }
        activateNavigationCompanion(name);
      }
      return;
    }
  }

  function onPendingNavigationPointer(event: any) {
    const gesture = pendingNavigationGesture;
    if (!gesture || gesture.pointerId == null || gesture.pointerId !== event.pointerId || gesture.ended) return;
    if (event.type === "pointercancel" || event.type === "lostpointercapture" || !navigationNodeConnected(gesture.handle)) {
      clearNavigationGesture();
      return;
    }
    if (event.type === "pointerup") {
      gesture.ended = true;
      gesture.events.push(snapshotNavigationInput(event));
    } else {
      gesture.events[1] = snapshotNavigationInput(event);
    }
  }

  document.addEventListener("pointerdown", onNavigationGesture);
  document.addEventListener("keydown", onNavigationGesture);
  for (const type of ["pointermove", "pointerup", "pointercancel", "lostpointercapture"]) {
    document.addEventListener(type, onPendingNavigationPointer, true);
  }

  function initializeNavigation() {
    document.addEventListener("click", onClick);
    document.addEventListener("mouseover", onMouseOver);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("submit", onSubmit);
    // onFilterInput (gosx#215) is the delegated listener for every
    // data-gosx-filter input — see its own doc comment above.
    document.addEventListener("input", onFilterInput);
    // onFilterPointerOver/Out (gosx#215) keep filterHoverRow live, alongside
    // — not instead of — onMouseOver above, which is unrelated (prefetch).
    document.addEventListener("mouseover", onFilterPointerOver);
    document.addEventListener("mouseout", onFilterPointerOut);
    document.addEventListener("visibilitychange", onRevalidateVisibilityChange);
    // onHeartbeatVisibilityChange (gosx#216) runs alongside, not instead of,
    // onRevalidateVisibilityChange above — the two features pause and catch
    // up independently of each other.
    document.addEventListener("visibilitychange", onHeartbeatVisibilityChange);
    if (typeof window.addEventListener === "function") {
      window.addEventListener("keydown", dismissNavigationErrorOnEscape, true);
      window.addEventListener("popstate", onPopState);
      // onTitleFlashWindowFocus (gosx#214) stops the current data-gosx-watch
      // title flash, if any, the moment the visitor focuses this tab/window
      // again — one of the two documented ways a flash ends, alongside its
      // owning condition returning to false (see stopTitleFlash's callers).
      window.addEventListener("focus", onTitleFlashWindowFocus);
    }
    // primeAudioCueContext (gosx#213) constructs the shared AudioContext on
    // the page's first user gesture and never before — a pointerdown or a
    // keydown, whichever comes first. Each listener is `once`: it removes
    // itself after its own first firing, so a page the visitor only ever
    // clicks on still primes audio, and one that only ever types still
    // primes audio, with no listener left registered past the first of
    // either.
    document.addEventListener("pointerdown", primeAudioCueContext, { once: true, passive: true });
    document.addEventListener("keydown", primeAudioCueContext, { once: true, passive: true });

    setNavigationState({
      phase: "idle",
      currentURL: String(window.location && window.location.href || ""),
      pendingURL: "",
    }, "init");
    prefetchManagedLinks("render");
    setupPageRevalidation();
    setupPageHeartbeat();
    // Cue mute (D1 item 7): read the visitor's stored choice, and start
    // listening for a data-gosx-cue-toggle click, before the first
    // countdown tick below can ever fire a cue — a stored mute must
    // silence even the very first crossing.
    audioCuesMuted = readStoredCueMute();
    document.addEventListener("click", onCueToggleClick, true);
    syncCueToggles();
    discoverNavigationCompanions(document, windowLocationHref());
    setupPageWatchers();
    setupLiveRegions();
    setupPageFilters();
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", refreshInitialDocumentNavigation, { once: true });
    }
    // A declarative region (regions.ts) replaces its own subtree with
    // gosxHost.dom.replace/innerHTML on every refetch, entirely outside the
    // soft-navigation lifecycle finalizeNavigation and the initial-document
    // replay above already re-scan through. Without this listener a
    // countdown, watcher, or filter element swapped in by a region refetch
    // is never registered at all — the region draft pick clock symptom this
    // fix targets. Each of the three setup functions tears down its own
    // records and rescans the WHOLE document from scratch (not just the
    // swapped region), so this is exactly as safe to call here as it is
    // from a soft navigation: a detached old element simply drops out (its
    // root is no longer found by the relevant findXRootElements scan), and
    // an element newly inside the swapped region registers for the first
    // time. See regions.ts' own emit("gosx:region:after", ...) call for the
    // event contract (detail.element, detail.url).
    //
    // Deliberately only these three of the six boot-time setups above.
    // setupPageRevalidation, setupPageHeartbeat, and setupLiveRegions are
    // NEVER re-run here: each owns a phase-sensitive timer or an open
    // connection — the revalidate poll's own interval, the heartbeat ping's
    // own interval, and a live region's own EventSource/WebSocket — that a
    // swap elsewhere on the page must not restart. Restarting any of those
    // on every region rescan would either re-arm its interval's phase (the
    // exact class of bug setupPageCountdowns' own interval-reuse fix above
    // addresses) or tear down and reopen a live connection that has nothing
    // to do with the region that just refreshed. setupPageFilters also
    // passes { announce: false } here — see its own doc comment — so a
    // rescan never re-announces an unchanged filter result on every swap.
    document.addEventListener("gosx:navigate", function() {
      clearNavigationGesture();
      for (const name of gestureCompanions) companionDefinitions[name].instance?.cancel();
    });
    document.addEventListener("gosx:region:after", function() {
      companionDefinitions.transfer.instance?.cancel();
      discoverNavigationCompanions(document, windowLocationHref());
      syncCueToggles();
      setupPageWatchers();
      setupPageFilters({ announce: false });
    });

    // cuesAPI is the public surface for D1 item 7's cue mute: scripts that
    // want their own mute button, or that need to know the current state
    // before deciding whether to play a cue of their own, use this instead
    // of reaching into module-private state.
    const cuesAPI = {
      mute: function() { setCuesMuted(true); },
      unmute: function() { setCuesMuted(false); },
      toggle: function() { setCuesMuted(!audioCuesMuted); },
      muted: function() { return audioCuesMuted; },
    };
    gosxHost.cues = cuesAPI;
    window.__gosx.cues = Object.assign(window.__gosx.cues || {}, cuesAPI);

    const navigationAPI = {
      navigate: navigate,
      submitAction: submitAction,
      getState: currentNavigationSnapshot,
      getFetchEpoch: currentNavigationFetchEpoch,
      refresh: refreshNavigationState,
      refreshState: refreshNavigationState,
      revalidate: revalidateNavigation,
      transfer: transferAPI,
      // The on-demand loader hands over what it intercepted before this ran.
      followLink: followLink,
      followForm: followForm,
      prefetchLink: prefetchLink,
      popState: function(event: any) { onPopState(event, true); },
      // debugCueLog is a small, honest test/debug hook (gosx#213): a copy of
      // every {cue, at} entry recorded the moment a named tone actually
      // played (see recordAudioCueDebug above), not merely requested.
      // Array.from (rather than .slice()) rebuilds the copy through
      // whatever Array constructor this script's own execution realm
      // exposes as the global "Array" identifier — for the embedded
      // navigation runtime that is the same realm as everything else on the
      // page, but it also keeps a caller executing this script inside a
      // separate realm (for example a test harness's vm context) from
      // handing back an array a strict cross-realm equality check would
      // reject over prototype identity alone.
      debugCueLog: function() {
        return companionDefinitions.cues.instance?.debugLog() || [];
      },
      // debugWatchActive is the same kind of hook for gosx#214: whether
      // watchActiveState currently remembers `key` (a watch record's own
      // "id:<id>" or "pos:<index>" key, see buildWatchState) as active.
      debugWatchActive: function(key: any) {
        return watchActiveState.get(key) === true;
      },
      // debugParseLiveBindPairs is the same kind of hook for gosx#217's
      // "target:key[,target:key...]" grammar: a direct pass-through to
      // parseLiveBindPairs, so a test can pin its exact first-colon split
      // (see that function's own doc comment) without re-implementing the
      // parser.
      debugParseLiveBindPairs: function(spec: any) {
        return parseLiveBindPairs(spec);
      },
    };
    // Keep the original global for compatibility while publishing the
    // navigation runtime through the shared GoSX namespace. This lets optional
    // surfaces observe or initiate navigation without depending on a private
    // global name.
    gosxHost.navigation = navigationAPI as any;
    window.__gosx.navigation = navigationAPI as any;
    gosxHostCompatibility.install("__gosx_page_nav", navigationAPI as any);
    gosxHostCompatibility.install("__gosx_submit_action", submitAction as any);
  }
