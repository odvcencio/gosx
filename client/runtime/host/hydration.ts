// @ts-check
// GoSX browser host: island hydration.
// 30i — island hydration: fetch island program data (VM or standalone AOT WASM),
// run hydration / resumable binding, and attach delegated listeners.
//
// Chunks: bootstrap.js, bootstrap-feature-islands.js.
// Calls 30h for the capability probe and 30a for event delegation.
  const AOT_ELEMENT_NODE = 1;
  const AOT_TEXT_NODE = 3;
  const AOT_IO_ADDR = 32768;
  const AOT_IO_MAX = 4120;
  const AOT_VALUE_BYTES = 24;
  const AOT_NO_BINDING = 0xffffffff;
  const AOT_BOOL_ATTRS = new Set([
    "checked", "disabled", "hidden", "selected", "required", "readonly", "multiple",
  ]);

  const aotTextDecoder = typeof TextDecoder === "function" ? new TextDecoder() : null;
  const aotTextEncoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
  const hasOwn = function(o, k) { return !!o && Object.prototype.hasOwnProperty.call(o, k); };

  function decodeAOTUTF8(bytes) {
    if (aotTextDecoder) return aotTextDecoder.decode(bytes);
    return String.fromCharCode.apply(null, bytes);
  }

  function encodeAOTUTF8(text) {
    if (aotTextEncoder) return aotTextEncoder.encode(text);
    const b = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) b[i] = text.charCodeAt(i);
    return b;
  }

  function ensureIslandRegistry() {
    if (window.__gosx && !window.__gosx.islands) {
      window.__gosx.islands = new Map();
    }
    return window.__gosx && window.__gosx.islands ? window.__gosx.islands : null;
  }

  function isAOTIslandEntry(entry) {
    if (!entry || entry.static) return false;
    const fmt = String(entry.programFormat || "").toLowerCase();
    if (fmt === "aot" || fmt === "wasm") return true;
    if (!fmt && typeof entry.programRef === "string" && entry.programRef.endsWith(".wasm")) return true;
    return false;
  }

  function tagLower(n) {
    return n ? String(n.localName || n.tagName || "").toLowerCase() : "";
  }

  function effectiveDOMChildren(node) {
    if (!node || !node.childNodes) return [];
    const out = [];
    const isTbl = node.nodeType === AOT_ELEMENT_NODE && tagLower(node) === "table";
    const pushIf = function(c) {
      if (c && (c.nodeType === AOT_ELEMENT_NODE || c.nodeType === AOT_TEXT_NODE)) out.push(c);
    };
    for (let i = 0; i < node.childNodes.length; i++) {
      const c = node.childNodes[i];
      if (!c) continue;
      if (isTbl && c.nodeType === AOT_ELEMENT_NODE && tagLower(c) === "tbody" && c.hasAttribute && c.hasAttribute("data-gosx-implicit")) {
        const inner = c.childNodes || [];
        for (let j = 0; j < inner.length; j++) pushIf(inner[j]);
        continue;
      }
      pushIf(c);
    }
    return out;
  }

  function resolveDOMPath(root, path) {
    if (!root || !path || path === "") return root;
    const parts = String(path).split("/");
    let cur = root;
    for (let i = 0; i < parts.length; i++) {
      const idx = parseInt(parts[i], 10);
      if (isNaN(idx) || idx < 0) return null;
      const children = effectiveDOMChildren(cur);
      if (idx >= children.length) return null;
      cur = children[idx];
    }
    return cur;
  }

  function createMissingDOMTextNode(root, path) {
    if (!root || !path) return null;
    const parts = String(path).split("/");
    const idx = parseInt(parts.pop(), 10);
    if (isNaN(idx) || idx < 0) return null;
    const parent = resolveDOMPath(root, parts.join("/"));
    if (!parent || parent.nodeType !== AOT_ELEMENT_NODE) return null;
    const children = effectiveDOMChildren(parent);
    if (idx > children.length) return null;
    const doc = parent.ownerDocument || (typeof document !== "undefined" ? document : null);
    if (!doc || typeof doc.createTextNode !== "function") return null;
    const textNode = doc.createTextNode("");
    if (idx >= children.length || !children[idx] || typeof parent.insertBefore !== "function") {
      if (typeof parent.appendChild === "function") parent.appendChild(textNode);
      else return null;
    } else {
      parent.insertBefore(textNode, children[idx]);
    }
    return textNode;
  }

  function applyAOTPatchesFallback(componentRoot, ops) {
    if (!componentRoot || !Array.isArray(ops)) return;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (!op) continue;
      const p = op.path || "";
      let target = resolveDOMPath(componentRoot, p);
      if (!target && op.kind === 0) target = createMissingDOMTextNode(componentRoot, p);
      if (!target) continue;
      const txt = String(op.text == null ? "" : op.text);
      const attr = op.attrName ? String(op.attrName) : "";
      const isBool = attr && AOT_BOOL_ATTRS.has(attr);
      if (op.kind === 0) target.textContent = txt;
      else if (op.kind === 1 && attr) {
        if (target.setAttribute) target.setAttribute(attr, isBool ? "" : txt);
        if (isBool && (attr in target)) target[attr] = true;
      } else if (op.kind === 2 && attr) {
        if (target.removeAttribute) target.removeAttribute(attr);
        if (isBool && (attr in target)) target[attr] = false;
      } else if (op.kind === 8) target.value = txt;
    }
  }

  function encodeAOTScalar(memory, view, dstPtr, maxBytes, kind, value, present) {
    const u32 = function(o, v) { view.setUint32(dstPtr + o, v, true); };
    for (let o = 0; o < AOT_VALUE_BYTES; o += 4) u32(o, 0);
    const isInt = kind === "int" || kind === "int32";
    const isBool = kind === "bool";
    if (!present) {
      u32(0, kind === "any" ? 5 : isInt ? 1 : isBool ? 3 : 0);
      return AOT_VALUE_BYTES;
    }
    if (isInt) {
      const num = Math.trunc(Number(value) || 0);
      u32(0, 1);
      view.setInt32(dstPtr + 8, num | 0, true);
      view.setInt32(dstPtr + 12, num < 0 ? -1 : 0, true);
      return AOT_VALUE_BYTES;
    }
    if (isBool) {
      u32(0, 3);
      u32(4, value ? 2 : 0);
      return AOT_VALUE_BYTES;
    }
    const encoded = encodeAOTUTF8(String(value == null ? "" : value));
    if (AOT_VALUE_BYTES + encoded.length > maxBytes) return -4;
    u32(4, 1);
    if (encoded.length > 0) {
      memory.set(encoded, dstPtr + AOT_VALUE_BYTES);
      u32(16, dstPtr + AOT_VALUE_BYTES);
      u32(20, encoded.length);
    }
    return AOT_VALUE_BYTES + encoded.length;
  }

  function readAOTInputValue(inputDesc, propsObj, eventData) {
    if (inputDesc.source === "event") {
      const val = hasOwn(eventData, inputDesc.root) ? eventData[inputDesc.root] : undefined;
      return val == null
        ? { present: false, kind: inputDesc.kind, value: undefined }
        : { present: true, kind: inputDesc.kind, value: val };
    }
    const path = Array.isArray(inputDesc.path) ? inputDesc.path : [];
    let cur = inputDesc.root === "props" && path.length > 0
      ? propsObj
      : (typeof propsObj === "object" && hasOwn(propsObj, inputDesc.root) ? propsObj[inputDesc.root] : undefined);
    for (let i = 0; i < path.length; i++) {
      if (!cur || typeof cur !== "object" || !hasOwn(cur, path[i])) {
        return { present: false, kind: "any", value: undefined };
      }
      cur = cur[path[i]];
    }
    if (cur == null) {
      return { present: false, kind: path.length > 0 ? "any" : inputDesc.kind, value: undefined };
    }
    return { present: true, kind: inputDesc.kind, value: cur };
  }

  function metaArr(m, k) {
    return m && Array.isArray(m[k]) ? m[k] : [];
  }

  function resolveAOTComponentRoot(root, metadata) {
    if (!root) return root;
    const b0 = metaArr(metadata, "bindings")[0];
    const tags = metaArr(metadata, "tags");
    const expectedTag = b0 && b0.kind === 0 && (b0.tagId >>> 0) !== AOT_NO_BINDING ? String(tags[b0.tagId] || "").toLowerCase() : "";
    const firstEl = root.firstElementChild || null;
    if (firstEl && ((root.hasAttribute && root.hasAttribute("data-gosx-island")) || (expectedTag && tagLower(root) !== expectedTag && tagLower(firstEl) === expectedTag))) {
      return firstEl;
    }
    return root;
  }

  async function instantiateAOTModule(programRef, importObject, expectedHash) {
    const loader = gosxRuntime && gosxRuntime.loader;
    if (loader && typeof loader.loadAOTIsland === "function") return loader.loadAOTIsland(programRef, importObject, expectedHash);
    const r = await fetch(programRef);
    if (!r || !r.ok) throw new Error("AOT fetch: " + (r ? r.status : ""));
    if (typeof WebAssembly.instantiateStreaming === "function") {
      try { return await WebAssembly.instantiateStreaming(r.clone ? r.clone() : r, importObject); } catch (_) {}
    }
    return WebAssembly.instantiate(await r.arrayBuffer(), importObject);
  }

  function eventSlotsFromMetadata(entry, metadata) {
    if (Array.isArray(entry && entry.events) && entry.events.length > 0) return entry.events;
    const slots = [];
    const bindings = metaArr(metadata, "bindings");
    for (let i = 0; i < bindings.length; i++) {
      const evs = metaArr(bindings[i], "events");
      for (let j = 0; j < evs.length; j++) {
        if (evs[j] && evs[j].type) slots.push({ eventType: evs[j].type });
      }
    }
    return slots.length > 0 ? slots : null;
  }

  async function hydrateAOTIsland(entry, root, existingListeners) {
    if (!entry || !entry.programRef || !root) return null;

    let propsObj = entry.props;
    if (!propsObj && entry.propsJSON) {
      try { propsObj = JSON.parse(entry.propsJSON); } catch (_) { propsObj = {}; }
    }
    if (!propsObj || typeof propsObj !== "object") propsObj = {};

    let exports = null;
    let memory = null;
    let view = null;
    let metadata = null;
    let componentRoot = root;
    let seq = 0;
    let currentEventData = null;
    let pendingPatches = [];

    const imports = {
      gosx_aot_v1: {
        input: function(_instance, inputID, dstPtr, maxBytes) {
          const inputs = metadata && Array.isArray(metadata.inputs) ? metadata.inputs : [];
          let inputDesc = null;
          for (let i = 0; i < inputs.length; i++) {
            if (inputs[i] && inputs[i].id === inputID) {
              inputDesc = inputs[i];
              break;
            }
          }
          if (!inputDesc) return -2;
          const resolved = readAOTInputValue(inputDesc, propsObj, currentEventData);
          return encodeAOTScalar(memory, view, dstPtr, maxBytes, resolved.kind, resolved.value, resolved.present);
        },
        bind: function(_instance, bindingID, kind, tagID) {
          const bindings = metadata && Array.isArray(metadata.bindings) ? metadata.bindings : [];
          const desc = bindings[bindingID];
          if (!desc || desc.kind !== kind) return -6;
          let node = resolveDOMPath(componentRoot, desc.path);
          if (kind === 0) {
            if (!node || node.nodeType !== AOT_ELEMENT_NODE) return -6;
            const unsignedTag = tagID >>> 0;
            if (unsignedTag !== AOT_NO_BINDING) {
              const expectedTag = metadata.tags && metadata.tags[unsignedTag];
              if (expectedTag && String(node.tagName || "").toLowerCase() !== String(expectedTag).toLowerCase()) {
                return -6;
              }
            }
          } else if (kind === 1) {
            if (node) {
              if (node.nodeType !== AOT_TEXT_NODE) return -6;
            } else {
              node = createMissingDOMTextNode(componentRoot, desc.path);
              if (!node) return -6;
            }
          }
          return 0;
        },
        patch: function(_instance, kind, bindingID, attributeIdx, valuePtr) {
          const bindings = metadata && Array.isArray(metadata.bindings) ? metadata.bindings : [];
          const desc = bindings[bindingID];
          if (!desc) return -6;
          const op = { kind: kind, path: desc.path };
          if (kind !== 2 && valuePtr) {
            const s = view.getUint32(valuePtr + 16, true);
            op.text = decodeAOTUTF8(memory.subarray(s, s + view.getUint32(valuePtr + 20, true)));
          }
          if (attributeIdx !== -1 && Array.isArray(desc.attributes) && attributeIdx < desc.attributes.length) {
            op.attrName = desc.attributes[attributeIdx];
          }
          pendingPatches.push(op);
          return 0;
        },
      },
    };

    try {
      const instantiated = await instantiateAOTModule(entry.programRef, imports, entry.programHash);
      exports = instantiated && instantiated.instance && instantiated.instance.exports;
      if (!exports || !exports.memory || typeof exports.metaPtr !== "function" || typeof exports.metaLen !== "function") {
        throw new Error("invalid AOT exports");
      }
      memory = new Uint8Array(exports.memory.buffer);
      view = new DataView(exports.memory.buffer);
      const ptr = exports.metaPtr();
      metadata = JSON.parse(decodeAOTUTF8(memory.subarray(ptr, ptr + exports.metaLen())));
      componentRoot = resolveAOTComponentRoot(root, metadata);

      const writeSlot = function(slot, kind, val, present) {
        const n = encodeAOTScalar(memory, view, AOT_IO_ADDR, AOT_IO_MAX, kind, val, present);
        return n < 0 ? -n : exports.store(slot, AOT_IO_ADDR);
      };
      let status = exports.begin(0, 0, 1);
      const mdInputs = metaArr(metadata, "inputs");
      for (let i = 0; i < mdInputs.length && status === 0; i++) {
        const d = mdInputs[i];
        if (!d || d.source !== "prop" || (d.rootSlot >>> 0) === AOT_NO_BINDING) continue;
        const r = readAOTInputValue(d, propsObj, null);
        status = writeSlot(d.rootSlot, r.kind, r.value, r.present);
      }
      if (status === 0 && typeof exports.initSignals === "function") status = exports.initSignals(0);
      if (status === 0 && entry.state && typeof entry.state === "object") {
        const mdSignals = metaArr(metadata, "signals");
        for (let i = 0; i < mdSignals.length && status === 0; i++) {
          const s = mdSignals[i];
          if (s && hasOwn(entry.state, s.name)) status = writeSlot(s.rootSlot, s.kind, entry.state[s.name], true);
        }
      }
      if (status === 0 && typeof exports.initialize === "function") status = exports.initialize(0);
      if (status === 0) status = exports.bind(0);
      if (status === 0) status = exports.render(0, 1);
      if (status === 0) status = exports.commit(0, 0);
      if (status !== 0) {
        if (typeof exports.abort === "function") exports.abort();
        throw new Error("AOT init: " + status);
      }

      const dispatch = function(handlerName, eventData) {
        const handlerID = metaArr(metadata, "handlers").indexOf(handlerName);
        if (handlerID < 0) return "unknown handler: " + handlerName;
        seq++;
        const seqLo = seq >>> 0;
        const seqHi = Math.floor(seq / 4294967296) >>> 0;
        currentEventData = eventData || null;
        pendingPatches = [];
        let st = exports.begin(seqLo, seqHi, 0);
        if (st === 0) st = exports.dispatch(0, handlerID);
        if (st === 0) st = exports.render(0, 0);
        if (st === 0) st = exports.commit(seqLo, seqHi);
        currentEventData = null;
        if (st !== 0) {
          if (typeof exports.abort === "function") exports.abort();
          pendingPatches = [];
          return "AOT dispatch: " + st;
        }
        const applied = pendingPatches.splice(0);
        if (applied.length > 0) {
          if (componentRoot !== root && gosxHost && gosxHost.patch && typeof gosxHost.patch.apply === "function") {
            gosxHost.patch.apply(entry.id, applied);
          } else {
            applyAOTPatchesFallback(componentRoot, applied);
          }
        }
        return "";
      };

      const listeners = existingListeners || gosxHost.events.setup(root, entry.id, eventSlotsFromMetadata(entry, metadata));
      return setIslandRecord(entry, root, "hydrated", {
        component: entry.component || (metadata && metadata.component) || "",
        root: root,
        listeners: listeners,
        backend: "aot",
        strategy: hydrateStrategy(entry, root) || "load",
        status: "hydrated",
        dispatch: dispatch,
        metadata: metadata,
        exports: exports,
      }, true);
    } catch (e) {
      console.error("[gosx] failed to hydrate AOT island", entry.id, e);
      reportIssue(entry, "hydrate", "failed to hydrate AOT island " + entry.id, "server", root, e);
      return null;
    }
  }

  function setIslandRecord(entry, root, state, record, clear) {
    setHydrateState(root, state);
    if (clear && window.__gosx && typeof window.__gosx.clearIssueState === "function") {
      window.__gosx.clearIssueState(root);
    }
    const registry = ensureIslandRegistry();
    if (registry) registry.set(entry.id, record);
    return record;
  }

  function reportIssue(entry, type, message, fallback, root, error, scope) {
    const g = window.__gosx;
    if (g && typeof g.reportIssue === "function") {
      g.reportIssue({ scope: scope || "island", type, component: entry.component, source: entry.id, ref: entry.programRef, element: root, message, fallback, error });
    }
  }

  function emitHostError(scope, message, entry, extra) {
    if (typeof window.__gosx_emit === "function") {
      window.__gosx_emit("error", scope, message, Object.assign({
        islandID: String(entry.id || ""),
        component: String(entry.component || ""),
      }, extra || {}));
    }
  }

  function hydrateStrategy(entry, root) {
    const raw = (entry && (entry.hydrate || entry.trigger)) || (root && root.getAttribute && (root.getAttribute("data-gosx-hydrate-on") || root.getAttribute("data-gosx-hydrate"))) || "";
    const s = String(raw).trim().toLowerCase();
    return s === "visible" || s === "idle" || s === "interaction" ? s : "";
  }

  function setHydrateState(root, state) {
    if (root && root.setAttribute) root.setAttribute("data-gosx-hydrate-state", state);
  }

  function scheduleLazyHydration(strategy, entry, root, run) {
    setIslandRecord(entry, root, strategy, { component: entry.component || "", root: root, strategy: strategy, status: "pending" });
    if (strategy === "visible") {
      if (typeof IntersectionObserver !== "function") return run();
      const io = new IntersectionObserver(function(es) {
        for (let i = 0; i < es.length; i++) {
          if (es[i].isIntersecting) { io.disconnect(); run(); break; }
        }
      }, { rootMargin: "200px" });
      io.observe(root);
      return;
    }
    if (typeof requestIdleCallback === "function") requestIdleCallback(run);
    else setTimeout(run, 1);
  }

  function setupResumableAOTIsland(entry, root) {
    const listeners = gosxHost.events.setup(root, entry.id, entry.events || null);
    let pendingResume = null;
    return setIslandRecord(entry, root, "resumable", {
      component: entry.component || "",
      root: root,
      listeners: listeners,
      backend: "aot-resumable",
      strategy: "interaction",
      status: "pending",
      resume: function() {
        if (!pendingResume) {
          pendingResume = hydrateAOTIsland(entry, root, listeners).then(function(h) {
            if (!h) pendingResume = null;
            return h;
          }, function(err) {
            pendingResume = null;
            throw err;
          });
        }
        return pendingResume;
      },
    });
  }

  function parseJSONAttr(el, name, fb) {
    const raw = el.getAttribute(name);
    if (!raw) return fb;
    try { return JSON.parse(raw); } catch (_) { return fb; }
  }

  function parseHydrateElement(el, index) {
    if (!el || !el.getAttribute) return null;
    const raw = el.getAttribute("data-gosx-hydrate");
    if (raw === null) return null;
    const trimmed = String(raw).trim();
    let parsed = {};
    if (trimmed.startsWith("{")) {
      try {
        parsed = JSON.parse(trimmed) || {};
      } catch (e) {
        console.error("[gosx] invalid data-gosx-hydrate JSON:", e);
        return null;
      }
    } else if (/^(interaction|eager|immediate|idle|visible|true|)$/.test(trimmed)) {
      parsed = { trigger: trimmed };
    } else {
      parsed = { programRef: trimmed, programFormat: "aot" };
    }

    let id = el.id || el.getAttribute("id") || "";
    if (!id) {
      id = "gosx-hydrate-" + index;
      if (el.setAttribute) el.setAttribute("id", id);
      el.id = id;
    }

    const programRef = String(parsed.programRef || el.getAttribute("data-gosx-program") || el.getAttribute("data-gosx-src") || "").trim();
    if (!programRef) return null;

    return {
      id: id,
      component: String(parsed.component || el.getAttribute("data-gosx-island") || ""),
      programRef: programRef,
      programFormat: String(parsed.programFormat || (programRef.endsWith(".wasm") ? "aot" : "") || "aot"),
      programHash: String(parsed.programHash || el.getAttribute("data-gosx-program-hash") || ""),
      props: (parsed.props !== undefined ? parsed.props : parseJSONAttr(el, "data-gosx-props", {})) || {},
      state: parsed.state !== undefined ? parsed.state : parseJSONAttr(el, "data-gosx-state", undefined),
      trigger: String(parsed.trigger || el.getAttribute("data-gosx-hydrate-on") || ""),
    };
  }

  async function hydrateResumableElements() {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
    const nodes = document.querySelectorAll("[data-gosx-hydrate]");
    if (!nodes || nodes.length === 0) return;

    const registry = ensureIslandRegistry();
    const tasks = [];
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      const entry = parseHydrateElement(el, i);
      if (!entry) continue;
      if (registry && registry.has(entry.id)) continue;
      const strat = hydrateStrategy(entry, el);
      if (strat === "interaction") {
        setupResumableAOTIsland(entry, el);
      } else if (strat === "visible" || strat === "idle") {
        scheduleLazyHydration(strat, entry, el, function() { return hydrateAOTIsland(entry, el, null); });
      } else {
        tasks.push(hydrateAOTIsland(entry, el, null));
      }
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  function dispatchAOTIslandAction(islandID, handlerName, eventData) {
    const registry = ensureIslandRegistry();
    const record = registry ? registry.get(islandID) : null;
    if (!record) return false;
    if (typeof record.dispatch === "function") return record.dispatch(handlerName, eventData);
    if (typeof record.resume === "function") {
      return record.resume().then(function(r) { return r && typeof r.dispatch === "function" ? r.dispatch(handlerName, eventData) : ""; });
    }
    return false;
  }

  async function hydrateIsland(entry) {
    const root = islandRoot(entry);
    if (!root || entry.static) return;
    const strat = hydrateStrategy(entry, root);
    const aot = isAOTIslandEntry(entry);
    if (aot && strat === "interaction") {
      setupResumableAOTIsland(entry, root);
      return;
    }
    const run = aot
      ? function() { return hydrateAOTIsland(entry, root, null); }
      : async function() {
        const program = await loadIslandProgram(entry, root);
        if (!program || !runIslandHydration(entry, root, program)) return;
        rememberHydratedIsland(entry, root, gosxHost.events.setup(root, entry.id, entry.events), strat || "load", "wasm");
      };
    if (strat === "visible" || strat === "idle") {
      scheduleLazyHydration(strat, entry, root, run);
      return;
    }
    await run();
  }

  async function hydrateComputeIsland(entry) {
    if (!entry || entry.static) return;
    await prepareRuntimeCapabilityProbe(entry);
    const capabilityStatus = runtimeCapabilityStatus(entry);
    if (!capabilityStatus.ok) {
      const missing = capabilityStatus.missing.join(" ");
      const msg = "missing required compute island capabilities: " + missing;
      console.error("[gosx]", msg, entry.id);
      emitHostError("compute-island", "missing required compute island capabilities", entry, { missing: missing });
      reportIssue(entry, "capability", msg, "none", null, null, "compute-island");
      return;
    }
    const program = await loadIslandProgram(entry, null);
    if (!program || !runComputeIslandHydration(entry, program)) return;
    activateInputProviders(entry);
    rememberHydratedComputeIsland(entry);
  }

  function islandRoot(entry) {
    const root = document.getElementById(entry.id);
    if (!root) console.warn("[gosx] missing root", entry.id);
    return root || null;
  }

  async function loadIslandProgram(entry, root) {
    const programFormat = inferProgramFormat(entry);
    if (!entry.programRef) {
      console.error("[gosx] missing programRef", entry.id);
      emitHostError("island", "missing programRef", entry);
      reportIssue(entry, "program", "missing programRef for island " + entry.id, "server", root);
      return null;
    }
    const programData = await fetchProgram(entry.programRef, programFormat);
    if (programData === null) {
      console.error("[gosx] program fetch failed", entry.id);
      reportIssue(entry, "program", "failed to fetch island program for " + entry.id, "server", root);
      return null;
    }
    return { data: programData, format: programFormat };
  }

  function runHydrationFn(entry, root, program, scope, fallback, hydrateFn) {
    if (typeof hydrateFn !== "function") {
      const msg = "hydrate unavailable for " + scope + " " + entry.id;
      console.error("[gosx]", msg);
      reportIssue(entry, "hydrate", msg, fallback, root, null, scope);
      return false;
    }
    try {
      const result = hydrateFn(entry.id, entry.component, entry.propsJSON || JSON.stringify(entry.props || {}), program.data, program.format);
      if (typeof result === "string" && result) {
        console.error("[gosx]", scope, entry.id, result);
        emitHostError(scope, "failed to hydrate " + scope, entry, { programRef: String(entry.programRef || ""), reason: String(result) });
        reportIssue(entry, "hydrate", result, fallback, root, null, scope);
        return false;
      }
      return true;
    } catch (e) {
      console.error("[gosx]", scope, entry.id, e);
      reportIssue(entry, "hydrate", "failed to hydrate " + scope + " " + entry.id, fallback, root, e, scope);
      return false;
    }
  }

  function runIslandHydration(entry, root, program) {
    return runHydrationFn(entry, root, program, "island", "server", window.__gosx_hydrate);
  }

  function runComputeIslandHydration(entry, program) {
    return runHydrationFn(entry, null, program, "compute-island", "none", typeof window.__gosx_hydrate_compute === "function" ? window.__gosx_hydrate_compute : window.__gosx_hydrate);
  }

  function rememberHydratedIsland(entry, root, listeners, strategy, backend) {
    setIslandRecord(entry, root, "hydrated", {
      component: entry.component,
      root: root,
      listeners: listeners,
      strategy: strategy || (entry && entry.hydrate) || "load",
      backend: backend || "wasm",
      status: "hydrated",
    }, true);
  }

  function rememberHydratedComputeIsland(entry) {
    if (!window.__gosx.computeIslands) window.__gosx.computeIslands = new Map();
    window.__gosx.computeIslands.set(entry.id, { component: entry.component, capabilities: capabilityList(entry) });
  }

  async function hydrateAllIslands(manifest) {
    const islands = Array.isArray(manifest && manifest.islands) ? manifest.islands : [];
    const computeIslands = Array.isArray(manifest && manifest.computeIslands) ? manifest.computeIslands : [];
    const catchLog = function(label) { return function(e) { console.error("[gosx] unexpected error hydrating", label, e); }; };
    const promises = islands.map(function(entry) { return hydrateIsland(entry).catch(catchLog(entry.id)); });
    for (let i = 0; i < computeIslands.length; i++) {
      const entry = computeIslands[i];
      promises.push(hydrateComputeIsland(entry).catch(catchLog(entry.id)));
    }
    promises.push(hydrateResumableElements().catch(catchLog("resumable")));
    await Promise.all(promises);
  }

  gosxHost.hydration = Object.assign(gosxHost.hydration || {}, {
    hydrateAll: hydrateAllIslands,
    hydrateIsland,
    hydrateComputeIsland,
    hydrateResumable: hydrateResumableElements,
    dispatch: dispatchAOTIslandAction,
  });
