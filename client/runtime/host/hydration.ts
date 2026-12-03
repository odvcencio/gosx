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

  function decodeAOTUTF8(bytes) {
    if (aotTextDecoder) return aotTextDecoder.decode(bytes);
    let out = "";
    for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }

  function encodeAOTUTF8(text) {
    if (aotTextEncoder) return aotTextEncoder.encode(text);
    const bytes = [];
    for (let i = 0; i < text.length; i++) {
      let code = text.charCodeAt(i);
      if (code < 0x80) {
        bytes.push(code);
      } else if (code < 0x800) {
        bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          bytes.push(
            0xf0 | (code >> 18),
            0x80 | ((code >> 12) & 0x3f),
            0x80 | ((code >> 6) & 0x3f),
            0x80 | (code & 0x3f)
          );
          i++;
          continue;
        }
      } else {
        bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    }
    return new Uint8Array(bytes);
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

  function effectiveDOMChildren(node) {
    if (!node || !node.childNodes) return [];
    const out = [];
    const tag = node.nodeType === AOT_ELEMENT_NODE ? String(node.localName || node.tagName || "").toLowerCase() : "";
    for (let i = 0; i < node.childNodes.length; i++) {
      const child = node.childNodes[i];
      if (!child) continue;
      if (child.nodeType === AOT_ELEMENT_NODE && tag === "table" &&
          String(child.localName || child.tagName || "").toLowerCase() === "tbody" &&
          child.hasAttribute && child.hasAttribute("data-gosx-implicit")) {
        const inner = child.childNodes || [];
        for (let j = 0; j < inner.length; j++) {
          if (inner[j] && (inner[j].nodeType === AOT_ELEMENT_NODE || inner[j].nodeType === AOT_TEXT_NODE)) {
            out.push(inner[j]);
          }
        }
        continue;
      }
      if (child.nodeType === AOT_ELEMENT_NODE || child.nodeType === AOT_TEXT_NODE) {
        out.push(child);
      }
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
    if (!componentRoot || !Array.isArray(ops) || ops.length === 0) return;
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (!op) continue;
      let target = resolveDOMPath(componentRoot, op.path || "");
      if (!target && op.kind === 0) {
        target = createMissingDOMTextNode(componentRoot, op.path || "");
      }
      if (!target) continue;
      if (op.kind === 0) {
        target.textContent = String(op.text == null ? "" : op.text);
      } else if (op.kind === 1 && op.attrName) {
        const attr = String(op.attrName);
        if (AOT_BOOL_ATTRS.has(attr)) {
          if (typeof target.setAttribute === "function") target.setAttribute(attr, "");
          if (attr in target) target[attr] = true;
        } else if (typeof target.setAttribute === "function") {
          target.setAttribute(attr, String(op.text == null ? "" : op.text));
        }
      } else if (op.kind === 2 && op.attrName) {
        const attr = String(op.attrName);
        if (typeof target.removeAttribute === "function") target.removeAttribute(attr);
        if (AOT_BOOL_ATTRS.has(attr) && (attr in target)) target[attr] = false;
      } else if (op.kind === 8) {
        target.value = String(op.text == null ? "" : op.text);
      }
    }
  }

  function encodeAOTScalar(memory, view, dstPtr, maxBytes, kind, value, present) {
    for (let o = 0; o < AOT_VALUE_BYTES; o += 4) {
      view.setUint32(dstPtr + o, 0, true);
    }
    if (!present) {
      let typ = 0;
      if (kind === "any") typ = 5;
      else if (kind === "int" || kind === "int32") typ = 1;
      else if (kind === "bool") typ = 3;
      view.setUint32(dstPtr, typ, true);
      return AOT_VALUE_BYTES;
    }
    if (kind === "int" || kind === "int32") {
      const num = Math.trunc(Number(value) || 0);
      view.setUint32(dstPtr, 1, true);
      view.setInt32(dstPtr + 8, num | 0, true);
      view.setInt32(dstPtr + 12, num < 0 ? -1 : 0, true);
      return AOT_VALUE_BYTES;
    }
    if (kind === "bool") {
      view.setUint32(dstPtr, 3, true);
      view.setUint32(dstPtr + 4, value ? 2 : 0, true);
      return AOT_VALUE_BYTES;
    }
    const encoded = encodeAOTUTF8(String(value == null ? "" : value));
    if (AOT_VALUE_BYTES + encoded.length > maxBytes) return -4;
    view.setUint32(dstPtr, 0, true);
    view.setUint32(dstPtr + 4, 1, true);
    if (encoded.length > 0) {
      memory.set(encoded, dstPtr + AOT_VALUE_BYTES);
      view.setUint32(dstPtr + 16, dstPtr + AOT_VALUE_BYTES, true);
      view.setUint32(dstPtr + 20, encoded.length, true);
    }
    return AOT_VALUE_BYTES + encoded.length;
  }

  function readAOTInputValue(inputDesc, propsObj, eventData) {
    if (inputDesc.source === "event") {
      const val = eventData && Object.prototype.hasOwnProperty.call(eventData, inputDesc.root)
        ? eventData[inputDesc.root]
        : undefined;
      if (val === undefined || val === null) {
        return { present: false, kind: inputDesc.kind, value: undefined };
      }
      return { present: true, kind: inputDesc.kind, value: val };
    }
    const hasPath = Array.isArray(inputDesc.path) && inputDesc.path.length > 0;
    if (inputDesc.root === "props" && hasPath) {
      let cur = propsObj;
      for (let i = 0; i < inputDesc.path.length; i++) {
        if (!cur || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, inputDesc.path[i])) {
          return { present: false, kind: "any", value: undefined };
        }
        cur = cur[inputDesc.path[i]];
      }
      if (cur === undefined || cur === null) {
        return { present: false, kind: "any", value: undefined };
      }
      return { present: true, kind: inputDesc.kind, value: cur };
    }
    let cur = propsObj && typeof propsObj === "object" && Object.prototype.hasOwnProperty.call(propsObj, inputDesc.root)
      ? propsObj[inputDesc.root]
      : undefined;
    if (hasPath) {
      for (let i = 0; i < inputDesc.path.length; i++) {
        if (!cur || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, inputDesc.path[i])) {
          return { present: false, kind: "any", value: undefined };
        }
        cur = cur[inputDesc.path[i]];
      }
    }
    if (cur === undefined || cur === null) {
      return { present: false, kind: hasPath ? "any" : inputDesc.kind, value: undefined };
    }
    return { present: true, kind: inputDesc.kind, value: cur };
  }

  function resolveAOTComponentRoot(root, metadata) {
    if (!root) return root;
    const bindings = metadata && Array.isArray(metadata.bindings) ? metadata.bindings : [];
    const rootBinding = bindings[0];
    const tags = metadata && Array.isArray(metadata.tags) ? metadata.tags : [];
    const expectedTag = rootBinding && rootBinding.kind === 0 && (rootBinding.tagId >>> 0) !== AOT_NO_BINDING
      ? String(tags[rootBinding.tagId] || "").toLowerCase()
      : "";
    const firstEl = root.firstElementChild || null;
    if (root.hasAttribute && root.hasAttribute("data-gosx-island") && firstEl) {
      return firstEl;
    }
    if (firstEl && expectedTag) {
      const rootTag = String(root.tagName || "").toLowerCase();
      const firstTag = String(firstEl.tagName || "").toLowerCase();
      if (rootTag !== expectedTag && firstTag === expectedTag) {
        return firstEl;
      }
    }
    return root;
  }

  async function instantiateAOTModule(programRef, importObject, expectedHash) {
    const loader = gosxRuntime && gosxRuntime.loader;
    if (loader && typeof loader.loadAOTIsland === "function") {
      return loader.loadAOTIsland(programRef, importObject, expectedHash);
    }
    const response = await fetch(programRef);
    if (!response || !response.ok) {
      throw new Error("AOT island fetch failed with status " + (response ? response.status : "unknown"));
    }
    if (typeof WebAssembly.instantiateStreaming === "function") {
      try {
        const streamResp = typeof response.clone === "function" ? response.clone() : response;
        return await WebAssembly.instantiateStreaming(streamResp, importObject);
      } catch (_) {
        const bytes = await response.arrayBuffer();
        return WebAssembly.instantiate(bytes, importObject);
      }
    }
    const bytes = await response.arrayBuffer();
    return WebAssembly.instantiate(bytes, importObject);
  }

  function eventSlotsFromMetadata(entry, metadata) {
    if (Array.isArray(entry && entry.events) && entry.events.length > 0) {
      return entry.events;
    }
    const slots = [];
    const bindings = metadata && Array.isArray(metadata.bindings) ? metadata.bindings : [];
    for (let i = 0; i < bindings.length; i++) {
      const b = bindings[i];
      if (!b || !Array.isArray(b.events)) continue;
      for (let j = 0; j < b.events.length; j++) {
        if (b.events[j] && b.events[j].type) {
          slots.push({ eventType: b.events[j].type });
        }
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
            const start = view.getUint32(valuePtr + 16, true);
            const length = view.getUint32(valuePtr + 20, true);
            op.text = decodeAOTUTF8(new Uint8Array(memory.buffer, start, length));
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
        throw new Error("invalid AOT WASM module exports");
      }
      memory = new Uint8Array(exports.memory.buffer);
      view = new DataView(exports.memory.buffer);
      const ptr = exports.metaPtr();
      const len = exports.metaLen();
      metadata = JSON.parse(decodeAOTUTF8(memory.subarray(ptr, ptr + len)));
      componentRoot = resolveAOTComponentRoot(root, metadata);

      let status = exports.begin(0, 0, 1);
      if (status === 0 && Array.isArray(metadata.inputs)) {
        for (let i = 0; i < metadata.inputs.length; i++) {
          const inputDesc = metadata.inputs[i];
          if (!inputDesc || inputDesc.source !== "prop" || (inputDesc.rootSlot >>> 0) === AOT_NO_BINDING) continue;
          const resolved = readAOTInputValue(inputDesc, propsObj, null);
          const written = encodeAOTScalar(memory, view, AOT_IO_ADDR, AOT_IO_MAX, resolved.kind, resolved.value, resolved.present);
          if (written < 0) {
            status = -written;
            break;
          }
          status = exports.store(inputDesc.rootSlot, AOT_IO_ADDR);
          if (status !== 0) break;
        }
      }
      if (status === 0 && typeof exports.initSignals === "function") {
        status = exports.initSignals(0);
      }
      if (status === 0 && entry.state && typeof entry.state === "object" && Array.isArray(metadata.signals)) {
        for (let i = 0; i < metadata.signals.length; i++) {
          const sig = metadata.signals[i];
          if (!sig || !Object.prototype.hasOwnProperty.call(entry.state, sig.name)) continue;
          const written = encodeAOTScalar(memory, view, AOT_IO_ADDR, AOT_IO_MAX, sig.kind, entry.state[sig.name], true);
          if (written < 0) {
            status = -written;
            break;
          }
          status = exports.store(sig.rootSlot, AOT_IO_ADDR);
          if (status !== 0) break;
        }
      }
      const initExportName = "initialize";
      const initFn = exports[initExportName];
      if (status === 0 && typeof initFn === "function") {
        status = initFn(0);
      }
      if (status === 0) status = exports.bind(0);
      if (status === 0) status = exports.render(0, 1);
      if (status === 0) status = exports.commit(0, 0);
      if (status !== 0) {
        if (typeof exports.abort === "function") exports.abort();
        throw new Error("AOT initialization failed with status " + status);
      }

      const dispatch = function(handlerName, eventData) {
        const handlers = metadata && Array.isArray(metadata.handlers) ? metadata.handlers : [];
        const handlerID = handlers.indexOf(handlerName);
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
          return "AOT dispatch failed with status " + st;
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
      if (root.setAttribute) {
        root.setAttribute("data-gosx-hydrate-state", "hydrated");
      }
      const registry = ensureIslandRegistry();
      const record = {
        component: entry.component || (metadata && metadata.component) || "",
        root: root,
        listeners: listeners,
        backend: "aot",
        dispatch: dispatch,
        metadata: metadata,
        exports: exports,
      };
      if (window.__gosx && typeof window.__gosx.clearIssueState === "function") {
        window.__gosx.clearIssueState(root);
      }
      if (registry) {
        registry.set(entry.id, record);
      }
      return record;
    } catch (e) {
      console.error(`[gosx] failed to hydrate AOT island ${entry.id}:`, e);
      if (window.__gosx && typeof window.__gosx.reportIssue === "function") {
        window.__gosx.reportIssue({
          scope: "island",
          type: "hydrate",
          component: entry.component,
          source: entry.id,
          ref: entry.programRef,
          element: root,
          message: `failed to hydrate AOT island ${entry.id}`,
          error: e,
          fallback: "server",
        });
      }
      return null;
    }
  }

  function setupResumableAOTIsland(entry, root) {
    const registry = ensureIslandRegistry();
    const listeners = gosxHost.events.setup(root, entry.id, entry.events || null);
    let pendingResume = null;
    const record = {
      component: entry.component || "",
      root: root,
      listeners: listeners,
      backend: "aot-resumable",
      resume: function() {
        if (!pendingResume) {
          pendingResume = hydrateAOTIsland(entry, root, listeners).then(function(hydrated) {
            if (!hydrated) pendingResume = null;
            return hydrated;
          }, function(err) {
            pendingResume = null;
            throw err;
          });
        }
        return pendingResume;
      },
    };
    if (root.setAttribute) {
      root.setAttribute("data-gosx-hydrate-state", "resumable");
    }
    if (registry) {
      registry.set(entry.id, record);
    }
    return record;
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
    } else if (trimmed === "interaction" || trimmed === "eager" || trimmed === "immediate" || trimmed === "idle" || trimmed === "visible" || trimmed === "true" || trimmed === "") {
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

    let props = parsed.props;
    if (props === undefined) {
      const propsAttr = el.getAttribute("data-gosx-props");
      if (propsAttr) {
        try { props = JSON.parse(propsAttr); } catch (_) { props = {}; }
      }
    }

    let state = parsed.state;
    if (state === undefined) {
      const stateAttr = el.getAttribute("data-gosx-state");
      if (stateAttr) {
        try { state = JSON.parse(stateAttr); } catch (_) { state = undefined; }
      }
    }

    return {
      id: id,
      component: String(parsed.component || el.getAttribute("data-gosx-island") || ""),
      programRef: programRef,
      programFormat: String(parsed.programFormat || (programRef.endsWith(".wasm") ? "aot" : "") || "aot"),
      programHash: String(parsed.programHash || el.getAttribute("data-gosx-program-hash") || ""),
      props: props || {},
      state: state,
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
      if (entry.trigger === "interaction") {
        setupResumableAOTIsland(entry, el);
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
    if (typeof record.dispatch === "function") {
      return record.dispatch(handlerName, eventData);
    }
    if (typeof record.resume === "function") {
      return record.resume().then(function(resumed) {
        if (resumed && typeof resumed.dispatch === "function") {
          return resumed.dispatch(handlerName, eventData);
        }
        return "";
      });
    }
    return false;
  }

  async function hydrateIsland(entry) {
    const root = islandRoot(entry);
    if (!root) return;
    if (entry.static) return;

    if (isAOTIslandEntry(entry)) {
      const hydrateAttr = root.getAttribute ? String(root.getAttribute("data-gosx-hydrate") || "").trim() : "";
      if (entry.hydrate === "interaction" || hydrateAttr === "interaction") {
        setupResumableAOTIsland(entry, root);
        return;
      }
      await hydrateAOTIsland(entry, root, null);
      return;
    }

    const program = await loadIslandProgram(entry, root);
    if (!program) return;
    if (!runIslandHydration(entry, root, program)) return;
    const listeners = gosxHost.events.setup(root, entry.id, entry.events);
    rememberHydratedIsland(entry, root, listeners);
  }

  async function hydrateComputeIsland(entry) {
    if (!entry || entry.static) return;
    await prepareRuntimeCapabilityProbe(entry);
    const capabilityStatus = runtimeCapabilityStatus(entry);
    if (!capabilityStatus.ok) {
      reportMissingComputeIslandCapabilities(entry, capabilityStatus);
      return;
    }

    const program = await loadIslandProgram(entry, null);
    if (!program) return;
    if (!runComputeIslandHydration(entry, program)) return;
    activateInputProviders(entry);
    rememberHydratedComputeIsland(entry);
  }

  function reportMissingComputeIslandCapabilities(entry, status) {
    const missing = status.missing.join(" ");
    console.error(`[gosx] missing required compute island capabilities for ${entry.id}: ${missing}`);
    if (typeof window.__gosx_emit === "function") {
      window.__gosx_emit("error", "compute-island", "missing required compute island capabilities", {
        islandID: String(entry.id || ""),
        component: String(entry.component || ""),
        missing,
      });
    }
    if (window.__gosx && typeof window.__gosx.reportIssue === "function") {
      window.__gosx.reportIssue({
        scope: "compute-island",
        type: "capability",
        component: entry.component,
        source: entry.id,
        message: `missing required compute island capabilities: ${missing}`,
        fallback: "none",
      });
    }
  }

  function islandRoot(entry) {
    const root = document.getElementById(entry.id);
    if (!root) {
      console.warn(`[gosx] island root #${entry.id} not found in DOM`);
      return null;
    }
    return root;
  }

  async function loadIslandProgram(entry, root) {
    const programFormat = inferProgramFormat(entry);
    if (!entry.programRef) {
      console.error(`[gosx] skipping island ${entry.id} — missing programRef`);
      if (typeof window.__gosx_emit === "function") {
        window.__gosx_emit("error", "island", "missing programRef", {
          islandID: String(entry.id || ""),
          component: String(entry.component || ""),
        });
      }
      if (window.__gosx && typeof window.__gosx.reportIssue === "function") {
        window.__gosx.reportIssue({
          scope: "island",
          type: "program",
          component: entry.component,
          source: entry.id,
          ref: entry.programRef,
          element: root,
          message: `missing programRef for island ${entry.id}`,
          fallback: "server",
        });
      }
      return null;
    }

    const programData = await fetchProgram(entry.programRef, programFormat);
    if (programData === null) {
      console.error(`[gosx] skipping island ${entry.id} — program fetch failed`);
      if (window.__gosx && typeof window.__gosx.reportIssue === "function") {
        window.__gosx.reportIssue({
          scope: "island",
          type: "program",
          component: entry.component,
          source: entry.id,
          ref: entry.programRef,
          element: root,
          message: `failed to fetch island program for ${entry.id}`,
          fallback: "server",
        });
      }
      return null;
    }
    return { data: programData, format: programFormat };
  }

  function runIslandHydration(entry, root, program) {
    const hydrateFn = window.__gosx_hydrate;
    if (typeof hydrateFn !== "function") {
      console.error("[gosx] __gosx_hydrate not available — cannot hydrate island", entry.id);
      if (window.__gosx && typeof window.__gosx.reportIssue === "function") {
        window.__gosx.reportIssue({
          scope: "island",
          type: "hydrate",
          component: entry.component,
          source: entry.id,
          ref: entry.programRef,
          element: root,
          message: `__gosx_hydrate not available for island ${entry.id}`,
          fallback: "server",
        });
      }
      return false;
    }

    try {
      const result = hydrateFn(
        entry.id,
        entry.component,
        entry.propsJSON || JSON.stringify(entry.props || {}),
        program.data,
        program.format
      );
      if (typeof result === "string" && result) {
        console.error(`[gosx] failed to hydrate island ${entry.id}: ${result}`);
        if (typeof window.__gosx_emit === "function") {
          window.__gosx_emit("error", "island", "failed to hydrate island", {
            islandID: String(entry.id || ""),
            component: String(entry.component || ""),
            programRef: String(entry.programRef || ""),
            reason: String(result),
          });
        }
        if (window.__gosx && typeof window.__gosx.reportIssue === "function") {
          window.__gosx.reportIssue({
            scope: "island",
            type: "hydrate",
            component: entry.component,
            source: entry.id,
            ref: entry.programRef,
            element: root,
            message: result,
            fallback: "server",
          });
        }
        return false;
      }
      return true;
    } catch (e) {
      console.error(`[gosx] failed to hydrate island ${entry.id}:`, e);
      if (window.__gosx && typeof window.__gosx.reportIssue === "function") {
        window.__gosx.reportIssue({
          scope: "island",
          type: "hydrate",
          component: entry.component,
          source: entry.id,
          ref: entry.programRef,
          element: root,
          message: `failed to hydrate island ${entry.id}`,
          error: e,
          fallback: "server",
        });
      }
      return false;
    }
  }

  function runComputeIslandHydration(entry, program) {
    const hydrateFn = typeof window.__gosx_hydrate_compute === "function"
      ? window.__gosx_hydrate_compute
      : window.__gosx_hydrate;
    if (typeof hydrateFn !== "function") {
      console.error("[gosx] __gosx_hydrate_compute not available — cannot hydrate compute island", entry.id);
      if (window.__gosx && typeof window.__gosx.reportIssue === "function") {
        window.__gosx.reportIssue({
          scope: "compute-island",
          type: "hydrate",
          component: entry.component,
          source: entry.id,
          ref: entry.programRef,
          message: `__gosx_hydrate_compute not available for compute island ${entry.id}`,
          fallback: "none",
        });
      }
      return false;
    }

    try {
      const result = hydrateFn(
        entry.id,
        entry.component,
        entry.propsJSON || JSON.stringify(entry.props || {}),
        program.data,
        program.format
      );
      if (typeof result === "string" && result) {
        console.error(`[gosx] failed to hydrate compute island ${entry.id}: ${result}`);
        if (typeof window.__gosx_emit === "function") {
          window.__gosx_emit("error", "compute-island", "failed to hydrate compute island", {
            islandID: String(entry.id || ""),
            component: String(entry.component || ""),
            programRef: String(entry.programRef || ""),
            reason: String(result),
          });
        }
        if (window.__gosx && typeof window.__gosx.reportIssue === "function") {
          window.__gosx.reportIssue({
            scope: "compute-island",
            type: "hydrate",
            component: entry.component,
            source: entry.id,
            ref: entry.programRef,
            message: result,
            fallback: "none",
          });
        }
        return false;
      }
      return true;
    } catch (e) {
      console.error(`[gosx] failed to hydrate compute island ${entry.id}:`, e);
      if (window.__gosx && typeof window.__gosx.reportIssue === "function") {
        window.__gosx.reportIssue({
          scope: "compute-island",
          type: "hydrate",
          component: entry.component,
          source: entry.id,
          ref: entry.programRef,
          message: `failed to hydrate compute island ${entry.id}`,
          error: e,
          fallback: "none",
        });
      }
      return false;
    }
  }

  function rememberHydratedIsland(entry, root, listeners) {
    if (window.__gosx && typeof window.__gosx.clearIssueState === "function") {
      window.__gosx.clearIssueState(root);
    }
    const registry = ensureIslandRegistry();
    if (registry) {
      registry.set(entry.id, {
        component: entry.component,
        root: root,
        listeners: listeners,
      });
    }
  }

  function rememberHydratedComputeIsland(entry) {
    if (!window.__gosx.computeIslands) {
      window.__gosx.computeIslands = new Map();
    }
    window.__gosx.computeIslands.set(entry.id, {
      component: entry.component,
      capabilities: capabilityList(entry),
    });
  }

  // Hydrate all islands from the manifest and any resumable [data-gosx-hydrate]
  // elements in the DOM. Called once the runtime signals readiness.
  async function hydrateAllIslands(manifest) {
    const islands = Array.isArray(manifest && manifest.islands) ? manifest.islands : [];
    const computeIslands = Array.isArray(manifest && manifest.computeIslands) ? manifest.computeIslands : [];

    const promises = islands.map(function(entry) {
      return hydrateIsland(entry).catch(function(e) {
        console.error(`[gosx] unexpected error hydrating ${entry.id}:`, e);
      });
    });
    for (const entry of computeIslands) {
      promises.push(hydrateComputeIsland(entry).catch(function(e) {
        console.error(`[gosx] unexpected error hydrating compute island ${entry.id}:`, e);
      }));
    }
    promises.push(hydrateResumableElements().catch(function(e) {
      console.error("[gosx] unexpected error hydrating resumable islands:", e);
    }));

    await Promise.all(promises);
  }

  gosxHost.hydration = Object.assign(gosxHost.hydration || {}, {
    hydrateAll: hydrateAllIslands,
    hydrateIsland,
    hydrateComputeIsland,
    hydrateResumable: hydrateResumableElements,
    dispatch: dispatchAOTIslandAction,
  });
