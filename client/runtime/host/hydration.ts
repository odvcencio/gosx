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
  const hasOwn = function(o: any, k: any) { return !!o && Object.prototype.hasOwnProperty.call(o, k); };

  function decodeAOTUTF8(b: any) { return aotTextDecoder ? aotTextDecoder.decode(b) : String.fromCharCode.apply(null, b); }
  function encodeAOTUTF8(t: any) { return aotTextEncoder ? aotTextEncoder.encode(t) : new Uint8Array(0); }

  function ensureIslandRegistry() {
    const g: any = window.__gosx;
    return g ? (g.islands || (g.islands = new Map())) : null;
  }

  function isAOTIslandEntry(entry: any) {
    const fmt = String((entry && entry.programFormat) || "").toLowerCase();
    return !!(entry && !entry.static && (fmt === "aot" || fmt === "wasm" || (!fmt && typeof entry.programRef === "string" && entry.programRef.endsWith(".wasm"))));
  }

  function tagLower(n: any) {
    return n ? String(n.localName || n.tagName || "").toLowerCase() : "";
  }

  const AOT_COMMENT_NODE = 8;
  const AOT_EMPTY_TEXT_MARKER = "gosx-empty-text";

  function isAOTEmptyTextMarker(n: any): boolean {
    return !!(n && n.nodeType === AOT_COMMENT_NODE && n.data === AOT_EMPTY_TEXT_MARKER);
  }

  function effectiveDOMChildren(node: any) {
    const nodes = node?.childNodes;
    if (!nodes) return [];
    const out: any[] = [];
    const isTbl = node.nodeType === AOT_ELEMENT_NODE && tagLower(node) === "table";
    const pushIf = (c: any) => {
      if (c?.nodeType === AOT_ELEMENT_NODE || c?.nodeType === AOT_TEXT_NODE || isAOTEmptyTextMarker(c)) out.push(c);
    };
    for (let i = 0; i < nodes.length; i++) {
      const c = nodes[i];
      if (!c) continue;
      if (isTbl && c.nodeType === AOT_ELEMENT_NODE && tagLower(c) === "tbody" && c.hasAttribute?.("data-gosx-implicit")) {
        const inner = c.childNodes || [];
        for (let j = 0; j < inner.length; j++) pushIf(inner[j]);
        continue;
      }
      pushIf(c);
    }
    return out;
  }

  function resolveDOMPath(root: any, path: any) {
    if (!root || !path) return root;
    let cur: any = root;
    for (const part of String(path).split("/")) {
      const idx = parseInt(part, 10);
      if (isNaN(idx) || idx < 0) return null;
      const children = effectiveDOMChildren(cur);
      if (idx >= children.length) return null;
      cur = children[idx];
    }
    return cur;
  }

  function createAOTText(parent: any, txt: string, owner?: any) { const doc = parent?.ownerDocument || owner || (typeof document !== "undefined" ? document : null); return typeof doc?.createTextNode === "function" ? doc.createTextNode(txt) : null; }

  function createMissingDOMTextNode(root: any, path: any) {
    if (!root || !path) return null;
    const parts = String(path).split("/");
    const idx = parseInt(parts.pop() || "", 10);
    if (isNaN(idx) || idx < 0) return null;
    const parent = resolveDOMPath(root, parts.join("/"));
    if (!parent || parent.nodeType !== AOT_ELEMENT_NODE) return null;
    const children = effectiveDOMChildren(parent);
    if (idx > children.length) return null;
    const textNode = createAOTText(parent, "");
    if (!textNode) return null;
    if (idx >= children.length || !children[idx] || typeof parent.insertBefore !== "function") {
      if (typeof parent.appendChild === "function") parent.appendChild(textNode);
      else return null;
    } else {
      parent.insertBefore(textNode, children[idx]);
    }
    return textNode;
  }

  function applyAOTPatchesFallback(componentRoot: any, ops: any) {
    if (!componentRoot || !Array.isArray(ops)) return;
    for (let i = 0; i < ops.length; i++) {
      const op: Record<string, any> = ops[i];
      if (!op) continue;
      const p = op.path || "";
      let target: any = resolveDOMPath(componentRoot, p);
      if (!target && op.kind === 0) target = createMissingDOMTextNode(componentRoot, p);
      if (!target) continue;
      const txt = String(op.text ?? "");
      const attr = op.attrName ? String(op.attrName) : "";
      const isBool = attr && AOT_BOOL_ATTRS.has(attr);
      if (op.kind === 0) {
        if (isAOTEmptyTextMarker(target) && target.parentNode) {
          const replacement = createAOTText(target.parentNode, txt, target.ownerDocument);
          if (replacement) target.parentNode.replaceChild(replacement, target);
        } else {
          target.textContent = txt;
        }
      }
      else if (op.kind === 8) target.value = txt;
      else if (attr) {
        const setB = op.kind === 1;
        if (setB) target.setAttribute?.(attr, isBool ? "" : txt);
        else target.removeAttribute?.(attr);
        if (isBool && (attr in target)) target[attr] = setB;
      }
    }
  }

  function encodeAOTScalar(memory: any, view: any, dstPtr: any, maxBytes: any, kind: any, value: any, present: any) {
    const u32 = function(o: any, v: any) { view.setUint32(dstPtr + o, v, true); };
    for (let o = 0; o < AOT_VALUE_BYTES; o += 4) u32(o, 0);
    const isInt = kind === "int" || kind === "int32";
    const isBool = kind === "bool";
    const kindCode = kind === "any" ? 5 : isInt ? 1 : isBool ? 3 : 0;
    if (isInt || isBool || !present) u32(0, kindCode);
    if (!present) return AOT_VALUE_BYTES;
    if (isInt) {
      const num = Math.trunc(Number(value) || 0);
      view.setInt32(dstPtr + 8, num | 0, true);
      view.setInt32(dstPtr + 12, num < 0 ? -1 : 0, true);
      return AOT_VALUE_BYTES;
    }
    if (isBool) {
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

  function readAOTInputValue(inputDesc: any, propsObj: any, eventData: any) {
    const out = function(present: any, kind: any, value: any) { return { present: present, kind: kind, value: value }; };
    if (inputDesc.source === "event") {
      const val = hasOwn(eventData, inputDesc.root) ? eventData[inputDesc.root] : undefined;
      return val == null ? out(false, inputDesc.kind, undefined) : out(true, inputDesc.kind, val);
    }
    const path = Array.isArray(inputDesc.path) ? inputDesc.path : [];
    let cur: any = inputDesc.root === "props" && path.length > 0
      ? propsObj
      : (typeof propsObj === "object" && hasOwn(propsObj, inputDesc.root) ? propsObj[inputDesc.root] : undefined);
    for (let i = 0; i < path.length; i++) {
      if (!cur || typeof cur !== "object" || !hasOwn(cur, path[i])) return out(false, "any", undefined);
      cur = cur[path[i]];
    }
    return cur == null ? out(false, path.length > 0 ? "any" : inputDesc.kind, undefined) : out(true, inputDesc.kind, cur);
  }

  function metaArr(m: any, k: any) {
    return m && Array.isArray(m[k]) ? m[k] : [];
  }

  function resolveAOTComponentRoot(root: any, metadata: any) {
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

  async function instantiateAOTModule(programRef: any, importObject: any, expectedHash?: any) {
    const loader: any = gosxRuntime && gosxRuntime.loader;
    if (loader && typeof loader.loadAOTIsland === "function") return loader.loadAOTIsland(programRef, importObject, expectedHash);
    const r = await fetch(programRef);
    if (!r || !r.ok) throw new Error("AOT fetch:" + (r ? r.status : ""));
    if (expectedHash) {
      const bytes = await r.arrayBuffer();
      const subtle = window.crypto && window.crypto.subtle;
      if (!subtle || typeof subtle.digest !== "function") throw new Error("Web Crypto SHA-256 is required to verify the runtime artifact");
      const digest = new Uint8Array(await subtle.digest("SHA-256", bytes));
      let actual = "";
      for (const value of digest) actual += value.toString(16).padStart(2, "0");
      const expected = String(expectedHash || "").toLowerCase();
      if (actual.slice(0, expected.length) !== expected) throw new Error("runtime asset hash mismatch");
      return WebAssembly.instantiate(bytes, importObject);
    }
    try { return await WebAssembly.instantiateStreaming(r.clone ? r.clone() : r, importObject); } catch (_: any) {}
    return WebAssembly.instantiate(await r.arrayBuffer(), importObject);
  }

  function eventSlotsFromMetadata(entry: any, metadata: any) {
    if (Array.isArray(entry && entry.events) && entry.events.length > 0) return entry.events;
    const slots: any[] = [];
    const bindings = metaArr(metadata, "bindings");
    for (let i = 0; i < bindings.length; i++) {
      const evs = metaArr(bindings[i], "events");
      for (let j = 0; j < evs.length; j++) {
        if (evs[j] && evs[j].type) slots.push({ eventType: evs[j].type });
      }
    }
    return slots.length > 0 ? slots : null;
  }

  async function hydrateAOTIsland(entry: any, root: any, existingListeners?: any) {
    if (!entry || !entry.programRef || !root) return null;

    let propsObj: any = entry.props || tryParse(entry.propsJSON, {});
    if (!propsObj || typeof propsObj !== "object") propsObj = {};

    let exports: any = null;
    let memory: any = null;
    let view: any = null;
    let metadata: any = null;
    let componentRoot: any = root;
    let seq = 0;
    let currentEventData: any = null;
    let pendingPatches: any[] = [];

    const meta = function(k: any) { return metaArr(metadata, k); };
    const imports = {
      gosx_aot_v1: {
        input: function(_instance: any, inputID: any, dstPtr: any, maxBytes: any) {
          const inputs = meta("inputs");
          let inputDesc: any = null;
          for (let i = 0; i < inputs.length; i++) {
            if (inputs[i] && inputs[i].id === inputID) { inputDesc = inputs[i]; break; }
          }
          if (!inputDesc) return -2;
          const resolved = readAOTInputValue(inputDesc, propsObj, currentEventData);
          return encodeAOTScalar(memory, view, dstPtr, maxBytes, resolved.kind, resolved.value, resolved.present);
        },
        bind: function(_instance: any, bindingID: any, kind: any, tagID: any) {
          const desc: any = meta("bindings")[bindingID];
          if (!desc || desc.kind !== kind) return -6;
          let node: any = resolveDOMPath(componentRoot, desc.path);
          if (kind === 0) {
            if (!node || node.nodeType !== AOT_ELEMENT_NODE) return -6;
            const unsignedTag = tagID >>> 0;
            if (unsignedTag !== AOT_NO_BINDING) {
              const expectedTag = meta("tags")[unsignedTag];
              if (expectedTag && tagLower(node) !== String(expectedTag).toLowerCase()) return -6;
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
        patch: function(_instance: any, kind: any, bindingID: any, attributeIdx: any, valuePtr: any) {
          const desc: any = meta("bindings")[bindingID];
          if (!desc) return -6;
          const op: Record<string, any> = { kind: kind, path: desc.path };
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
      const instantiated: any = await instantiateAOTModule(entry.programRef, imports, entry.programHash);
      if (!isLiveTarget(entry, root)) return null;
      exports = instantiated && instantiated.instance && instantiated.instance.exports;
      if (!exports || !exports.memory || typeof exports.metaPtr !== "function" || typeof exports.metaLen !== "function") {
        throw new Error("bad AOT");
      }
      memory = new Uint8Array((exports.memory as any).buffer);
      view = new DataView((exports.memory as any).buffer);
      const ptr = exports.metaPtr();
      metadata = JSON.parse(decodeAOTUTF8(memory.subarray(ptr, ptr + exports.metaLen())));
      componentRoot = resolveAOTComponentRoot(root, metadata);

      const writeSlot = function(slot: any, kind: any, val: any, present: any) {
        const n = encodeAOTScalar(memory, view, AOT_IO_ADDR, AOT_IO_MAX, kind, val, present);
        return n < 0 ? -n : exports.store(slot, AOT_IO_ADDR);
      };
      let status = exports.begin(0, 0, 1);
      const step = function(fn: any, a?: any, b?: any) { if (status === 0 && typeof fn === "function") status = (fn as any)(a, b); };
      const mdInputs = meta("inputs");
      for (let i = 0; i < mdInputs.length && status === 0; i++) {
        const d = mdInputs[i];
        if (!d || d.source !== "prop" || (d.rootSlot >>> 0) === AOT_NO_BINDING) continue;
        const r = readAOTInputValue(d, propsObj, null);
        status = writeSlot(d.rootSlot, r.kind, r.value, r.present);
      }
      step(exports.initSignals, 0);
      if (status === 0 && entry.state && typeof entry.state === "object") {
        const mdSignals = meta("signals");
        for (let i = 0; i < mdSignals.length && status === 0; i++) {
          const s = mdSignals[i];
          if (s && hasOwn(entry.state, s.name)) status = writeSlot(s.rootSlot, s.kind, entry.state[s.name], true);
        }
      }
      step(exports.initialize, 0);
      step(exports.bind, 0);
      step(exports.render, 0, 1);
      step(exports.commit, 0, 0);
      if (status !== 0) {
        if (typeof exports.abort === "function") exports.abort();
        throw new Error("AOT:" + status);
      }

      const dispatch = function(handlerName: any, eventData: any) {
        const handlerID = meta("handlers").indexOf(handlerName);
        if (handlerID < 0) return "unknown:" + handlerName;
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
          return "AOT:" + st;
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

      const listeners = existingListeners || (gosxHost.events as any)?.setup(root, entry.id, eventSlotsFromMetadata(entry, metadata));
      return setIslandRecord(entry, root, "hydrated", {
        listeners: listeners,
        backend: "aot",
        status: "hydrated",
        dispatch: dispatch,
        metadata: metadata,
        exports: exports,
      }, true);
    } catch (e: any) {
      reportIssue(entry, "hydrate", "AOT hydrate:" + entry.id, "server", root, e);
      return null;
    }
  }

  function setIslandRecord(entry: any, root: any, state: any, record: any, clear?: any) {
    if (root && root.setAttribute) root.setAttribute("data-gosx-hydrate-state", state);
    const g: any = window.__gosx;
    if (clear && g && typeof g.clearIssueState === "function") g.clearIssueState(root);
    const registry = ensureIslandRegistry();
    record.root = root;
    if (!record.component) record.component = (entry && entry.component) || "";
    if (!record.strategy) record.strategy = hydrateStrategy(entry, root) || "load";
    if (registry) registry.set(entry.id, record);
    return record;
  }

  function reportIssue(entry: any, type: any, message: any, fallback?: any, root?: any, error?: any, scope?: any) {
    const g: any = window.__gosx;
    if (g && typeof g.reportIssue === "function") {
      g.reportIssue({ scope: scope || "island", type, component: entry.component, source: entry.id, ref: entry.programRef, element: root, message, fallback, error });
    }
  }

  function emitHostError(scope: any, message: any, entry: any, extra?: any) {
    if (typeof window.__gosx_emit === "function") {
      window.__gosx_emit("error", scope, message, Object.assign({
        islandID: String(entry.id || ""),
        component: String(entry.component || ""),
      }, extra || {}));
    }
  }

  function gAttr(el: any, k: any) {
    return (el && el.getAttribute && el.getAttribute("data-gosx-" + k)) || "";
  }

  function hydrateStrategy(entry: any, root: any) {
    const raw = (entry && (entry.hydrate || entry.trigger)) || gAttr(root, "hydrate-on") || gAttr(root, "hydrate");
    const s = String(raw).trim().toLowerCase();
    return s === "visible" || s === "idle" || s === "interaction" ? s : "";
  }

  function isLiveTarget(entry: any, root: any) {
    const reg: any = ensureIslandRegistry();
    const rec: any = reg && reg.get(entry.id);
    return !!(root && root.isConnected !== false && (!rec || !rec.root || rec.root === root));
  }

  function scheduleLazyHydration(strategy: any, entry: any, root: any, run: any) {
    let gone = 0;
    let stop = function() {};
    const cancel = function() { gone = 1; stop(); };
    const fire = function() {
      if (gone) return;
      cancel();
      if (isLiveTarget(entry, root)) run();
    };
    if (strategy === "visible") {
      if (typeof IntersectionObserver !== "function") return run();
      const io = new IntersectionObserver(function(es: any) {
        for (let i = 0; i < es.length; i++) {
          if (es[i].isIntersecting) { fire(); break; }
        }
      }, { rootMargin: "200px" });
      stop = function() { io.disconnect(); };
      io.observe(root);
    } else if (typeof requestIdleCallback === "function") {
      const id = requestIdleCallback(fire);
      stop = function() { if (typeof cancelIdleCallback === "function") cancelIdleCallback(id); };
    } else {
      const id = setTimeout(fire, 1);
      stop = function() { clearTimeout(id); };
    }
    setIslandRecord(entry, root, strategy, { strategy: strategy, status: "pending", cancel: cancel });
  }

  function setupResumableAOTIsland(entry: any, root: any) {
    const listeners = (gosxHost.events as any)?.setup(root, entry.id, entry.events || null);
    let pendingResume: any = null;
    return setIslandRecord(entry, root, "resumable", {
      listeners: listeners,
      backend: "aot-resumable",
      strategy: "interaction",
      status: "pending",
      resume: function() {
        if (!pendingResume) {
          pendingResume = hydrateAOTIsland(entry, root, listeners).then(function(h: any) {
            if (!h) pendingResume = null;
            return h;
          }, function(err: any) {
            pendingResume = null;
            throw err;
          });
        }
        return pendingResume;
      },
    });
  }

  function tryParse(raw: any, fb?: any) {
    try { return raw ? JSON.parse(raw) : fb; } catch (_: any) { return fb; }
  }

  function parseHydrateElement(el: any, index: any) {
    if (!el || !el.getAttribute) return null;
    const raw = el.getAttribute("data-gosx-hydrate");
    if (raw === null) return null;
    const ga = function(k: any) { return gAttr(el, k); };
    const trimmed = String(raw).trim();
    let parsed: any = {};
    if (trimmed.startsWith("{")) {
      parsed = tryParse(raw, null);
      if (!parsed) return null;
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

    const programRef = String(parsed.programRef || ga("program") || ga("src")).trim();
    if (!programRef) return null;

    return {
      id: id,
      component: String(parsed.component || ga("island")),
      programRef: programRef,
      programFormat: String(parsed.programFormat || "aot"),
      programHash: String(parsed.programHash || ga("program-hash")),
      props: (parsed.props !== undefined ? parsed.props : tryParse(ga("props"), {})) || {},
      state: parsed.state !== undefined ? parsed.state : tryParse(ga("state"), undefined),
      trigger: String(parsed.trigger || ga("hydrate-on")),
    };
  }

  function mountWithStrategy(entry: any, root: any, aot: any, strat: any, run: any) {
    if (aot && strat === "interaction") {
      setupResumableAOTIsland(entry, root);
      return null;
    }
    if (strat === "visible" || strat === "idle") {
      scheduleLazyHydration(strat, entry, root, run);
      return null;
    }
    return run();
  }

  async function hydrateResumableElements() {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
    const nodes: any = document.querySelectorAll("[data-gosx-hydrate]");
    if (!nodes || nodes.length === 0) return;

    const registry: any = ensureIslandRegistry();
    const tasks: any[] = [];
    for (let i = 0; i < nodes.length; i++) {
      const el: any = nodes[i];
      const entry: any = parseHydrateElement(el, i);
      if (!entry || (registry && registry.has(entry.id))) continue;
      const t = mountWithStrategy(entry, el, true, hydrateStrategy(entry, el), function() { return hydrateAOTIsland(entry, el, null); });
      if (t) tasks.push(t);
    }
    if (tasks.length > 0) await Promise.all(tasks);
  }

  function dispatchAOTIslandAction(islandID: any, handlerName: any, eventData: any) {
    const reg: any = ensureIslandRegistry();
    const rec: any = reg && reg.get(islandID);
    if (!rec) return false;
    if (rec.dispatch) return rec.dispatch(handlerName, eventData);
    if (rec.resume) return rec.resume().then(function(r: any) { return r && r.dispatch ? r.dispatch(handlerName, eventData) : ""; });
    return false;
  }

  async function hydrateIsland(entry: any) {
    const root = islandRoot(entry);
    if (!root || entry.static) return;
    const strat = hydrateStrategy(entry, root);
    const aot = isAOTIslandEntry(entry);
    const run = aot
      ? function() { return hydrateAOTIsland(entry, root, null); }
      : async function() {
        const program = await loadIslandProgram(entry, root);
        if (!isLiveTarget(entry, root) || !program || !runIslandHydration(entry, root, program)) return;
        rememberHydratedIsland(entry, root, (gosxHost.events as any)?.setup(root, entry.id, entry.events), strat || "load", "wasm");
      };
    await mountWithStrategy(entry, root, aot, strat, run);
  }

  async function hydrateComputeIsland(entry: any) {
    if (!entry || entry.static) return;
    await prepareRuntimeCapabilityProbe(entry);
    const capabilityStatus: any = runtimeCapabilityStatus(entry);
    if (!capabilityStatus.ok) {
      const missing = capabilityStatus.missing.join(" ");
      const baseMsg = "missing required compute island capabilities";
      emitHostError("compute-island", baseMsg, entry, { missing: missing });
      reportIssue(entry, "capability", baseMsg + ": " + missing, "none", null, null, "compute-island");
      return;
    }
    const program = await loadIslandProgram(entry, null);
    if (!program || !runComputeIslandHydration(entry, program)) return;
    activateInputProviders(entry);
    rememberHydratedComputeIsland(entry);
  }

  function islandRoot(entry: any) {
    const root: any = document.getElementById(entry.id);
    if (!root) console.warn("[gosx] missing root", entry.id);
    return root;
  }

  async function loadIslandProgram(entry: any, root: any) {
    const programFormat: any = inferProgramFormat(entry);
    if (!entry.programRef) {
      emitHostError("island", "missing programRef", entry);
      reportIssue(entry, "program", "missing programRef:" + entry.id, "server", root);
      return null;
    }
    const programData: any = await fetchProgram(entry.programRef, programFormat);
    if (programData === null) {
      reportIssue(entry, "program", "program fetch:" + entry.id, "server", root);
      return null;
    }
    return { data: programData, format: programFormat };
  }

  function runHydrationFn(entry: any, root: any, program: any, scope: any, fallback: any, hydrateFn: any) {
    const prefix = "failed to hydrate " + scope;
    if (typeof hydrateFn !== "function") {
      reportIssue(entry, "hydrate", "no hydrate:" + scope + " " + entry.id, fallback, root, null, scope);
      return false;
    }
    try {
      const result = hydrateFn(entry.id, entry.component, entry.propsJSON || JSON.stringify(entry.props || {}), program.data, program.format);
      if (typeof result === "string" && result) {
        emitHostError(scope, prefix, entry, { programRef: String(entry.programRef || ""), reason: String(result) });
        reportIssue(entry, "hydrate", result, fallback, root, null, scope);
        return false;
      }
      return true;
    } catch (e: any) {
      reportIssue(entry, "hydrate", prefix + " " + entry.id, fallback, root, e, scope);
      return false;
    }
  }

  function runIslandHydration(entry: any, root: any, program: any) {
    return runHydrationFn(entry, root, program, "island", "server", window.__gosx_hydrate);
  }

  function runComputeIslandHydration(entry: any, program: any) {
    return runHydrationFn(entry, null, program, "compute-island", "none", typeof window.__gosx_hydrate_compute === "function" ? window.__gosx_hydrate_compute : window.__gosx_hydrate);
  }

  function rememberHydratedIsland(entry: any, root: any, listeners: any, strategy: any, backend?: any) {
    setIslandRecord(entry, root, "hydrated", {
      listeners: listeners,
      strategy: strategy,
      backend: backend || "wasm",
      status: "hydrated",
    }, true);
  }

  function rememberHydratedComputeIsland(entry: any) {
    const g: any = window.__gosx;
    (g.computeIslands || (g.computeIslands = new Map())).set(entry.id, { component: entry.component, capabilities: capabilityList(entry) });
  }

  async function hydrateAllIslands(manifest: any) {
    const catchLog = (label: any) => (e: any) => { console.error("[gosx]", label, e); };
    const mapRun = (arr: any, fn: any) => (Array.isArray(arr) ? arr : []).map((e: any) => fn(e).catch(catchLog(e.id)));
    await Promise.all(mapRun(manifest?.islands, hydrateIsland).concat(mapRun(manifest?.computeIslands, hydrateComputeIsland), hydrateResumableElements().catch(catchLog("resumable"))));
  }

  const baseDispose = (gosxHost.islands as any)?.dispose;
  if (typeof baseDispose === "function") {
    const wrappedDispose = function(id: any) {
      try { ensureIslandRegistry()?.get(id)?.cancel?.(); } catch {}
      return baseDispose(id);
    };
    (gosxHost.islands as any).dispose = wrappedDispose;
    gosxHostCompatibility.install("__gosx_dispose_island", wrappedDispose);
  }

  gosxHost.hydration = Object.assign(gosxHost.hydration || {}, {
    hydrateAll: hydrateAllIslands,
    hydrateIsland,
    hydrateComputeIsland,
    hydrateResumable: hydrateResumableElements,
    dispatch: dispatchAOTIslandAction,
  });
