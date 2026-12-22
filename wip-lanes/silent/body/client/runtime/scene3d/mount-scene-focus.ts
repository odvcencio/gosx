// Accessible DOM controls that mirror the existing Scene3D ray picker.
// The mount owns calling syncSceneNodeFocusProxies with each frame's render
// bundle and scene state. The focus layer is created only when the scene has an
// interactive node, so scenes without one add no DOM.
//
function setupSceneNodeFocusProxies(host: any) {
  if (!host) return null;
  return { host: host, layer: null as any, elements: new Map(), hoverID: "", pressedID: "", disposed: false };
}

function sceneFocusEnsureLayer(state: any) {
  if (state.layer) return state.layer;
  const layer = document.createElement("div");
  layer.setAttribute("data-gosx-scene3d-focus-layer", "true");
  layer.style.position = "absolute";
  layer.style.inset = "0";
  layer.style.width = "auto";
  layer.style.height = "auto";
  layer.style.overflow = "hidden";
  layer.style.clipPath = "inset(50%)";
  layer.style.pointerEvents = "none";
  state.host.appendChild(layer);
  state.layer = layer;
  return layer;
}

// sceneFocusPools returns the node arrays to scan: the frame's render bundle and,
// when given, the scene state (which carries interactive and label).
function sceneFocusPools(bundle: any, sceneStateArg: any) {
  const pools = [];
  if (bundle && typeof bundle === "object") pools.push(bundle.meshObjects, bundle.objects, bundle.models);
  if (sceneStateArg && typeof sceneStateArg === "object") pools.push(sceneFocusStateNodes(sceneStateArg), sceneStateArg.models);
  return pools;
}

// sceneFocusStateNodes returns the scene state's interactive objects in table
// order. A scene can hold tens of thousands of objects (a hydrated crowd), so
// the list is rebuilt only when the table's interactiveRevision moves; a table
// without one (a plain Map or array) is read in full every time.
const sceneFocusStateCache = new WeakMap();
function sceneFocusStateNodes(sceneStateArg: any) {
  const table = sceneStateArg.objects;
  if (!table || typeof table !== "object" || typeof table.interactiveRevision !== "number") return sceneStateObjects(sceneStateArg);
  let cached = sceneFocusStateCache.get(table);
  if (!cached || cached.revision !== table.interactiveRevision) {
    cached = { revision: table.interactiveRevision, nodes: [] };
    for (const node of table.values()) if (node && node.interactive === true) cached.nodes.push(node);
    sceneFocusStateCache.set(table, cached);
  }
  return cached.nodes;
}

function sceneFocusCandidates(bundle: any, state: any) {
  const candidates = [];
  const seen = new Set();
  for (const pool of sceneFocusPools(bundle, state)) {
    if (!Array.isArray(pool)) continue;
    for (const node of pool) {
      if (!node || typeof node !== "object" || node.interactive !== true) continue;
      const id = typeof node.id === "string" ? node.id.trim() : "";
      const label = typeof node.label === "string" ? node.label.trim() : "";
      if (!id || !label || seen.has(id)) continue;
      seen.add(id);
      const rawOrder = Number(node.interactiveOrder);
      const order = Number.isFinite(rawOrder) && rawOrder > 0 ? rawOrder : Number.MAX_SAFE_INTEGER;
      candidates.push({ id: id, label: label, order: order });
    }
  }
  candidates.sort(function(left, right) { return left.order - right.order; });
  return candidates;
}

// sceneFocusEnabled reports whether the scene has an interactive node now; the
// pick setup uses it to decide whether canvas picking is needed.
function sceneFocusEnabled(state: any) {
  return sceneFocusCandidates(null, state).length > 0;
}

// sceneFocusPointerHandler returns the callback the pick setup calls for each
// pointer phase (type, targetID, clicked).
function sceneFocusPointerHandler(state: any) {
  return function() {
    dispatchSceneNodeFocusPointer(state, { type: arguments[0], targetID: arguments[1], clicked: arguments[2] });
  };
}

function sceneFocusDispatch(element: any, type: any) {
  if (!element || typeof element.dispatchEvent !== "function") return;
  let event;
  if (typeof Event === "function") {
    event = new Event(type, { bubbles: true, cancelable: true });
  } else {
    event = { type: type, bubbles: true, cancelable: true };
  }
  element.dispatchEvent(event);
}

function sceneFocusSetHover(state: any, id: any) {
  if (!state || state.hoverID === id) return;
  const previous = state.elements.get(state.hoverID);
  if (previous) {
    previous.removeAttribute("data-hover");
    sceneFocusDispatch(previous, "pointerleave");
  }
  state.hoverID = id || "";
  const next = state.elements.get(state.hoverID);
  if (next) {
    next.setAttribute("data-hover", "true");
    sceneFocusDispatch(next, "pointerenter");
  }
}

function syncSceneNodeFocusProxies(state: any, bundle: any, sceneState: any) {
  if (!state || state.disposed) return;
  const candidates = sceneFocusCandidates(bundle, sceneState);
  if (candidates.length === 0 && state.elements.size === 0) return;
  const nextIDs = new Set(candidates.map(function(item) { return item.id; }));
  for (const [id, element] of state.elements) {
    if (nextIDs.has(id)) continue;
    if (state.layer && element.parentNode === state.layer) state.layer.removeChild(element);
    state.elements.delete(id);
    if (state.hoverID === id) state.hoverID = "";
    if (state.pressedID === id) state.pressedID = "";
  }
  if (candidates.length === 0) return;
  const layer = sceneFocusEnsureLayer(state);
  for (let index = 0; index < candidates.length; index += 1) {
    const item = candidates[index];
    let element = state.elements.get(item.id);
    if (!element) {
      element = document.createElement("button");
      element.setAttribute("type", "button");
      element.setAttribute("role", "button");
      element.setAttribute("data-gosx-scene-node", item.id);
      element.style.pointerEvents = "none";
      element.style.position = "absolute";
      element.style.width = "1px";
      element.style.height = "1px";
      element.style.padding = "0";
      element.style.border = "0";
      element.style.margin = "-1px";
      element.addEventListener("focus", function() { sceneFocusSetHover(state, item.id); });
      element.addEventListener("blur", function() {
        if (state.hoverID === item.id) sceneFocusSetHover(state, "");
      });
      element.addEventListener("keydown", function(event: any) {
        if (event.key !== "Enter" && event.key !== " ") return;
        if (typeof event.preventDefault === "function") event.preventDefault();
        sceneFocusDispatch(element, "click");
      });
      state.elements.set(item.id, element);
    }
    // Keep DOM order equal to interactive order so Tab follows scene order.
    const atPosition = layer.children && layer.children[index];
    if (atPosition !== element) layer.insertBefore(element, atPosition || null);
    element.setAttribute("aria-label", item.label);
    element.setAttribute("tabindex", "0");
  }
}

// A picked part of a model is named modelID/part, while the control is the
// model's, so look for the picked ID and then for what stands before each slash.
function sceneFocusProxyID(state: any, id: string) {
  for (let end = id.length; end > 0; end = id.lastIndexOf("/", end - 1)) {
    const candidate = id.slice(0, end);
    if (state.elements.has(candidate)) return candidate;
  }
  return id;
}

function dispatchSceneNodeFocusPointer(state: any, detail: any) {
  if (!state || state.disposed || !detail) return;
  const type = typeof detail.type === "string" ? detail.type : "";
  const targetID = sceneFocusProxyID(state, typeof detail.targetID === "string" ? detail.targetID.trim() : "");
  if (type === "move") {
    sceneFocusSetHover(state, targetID);
  } else if (type === "leave") {
    if (!targetID || state.hoverID === targetID) sceneFocusSetHover(state, "");
  } else if (type === "down") {
    const element = state.elements.get(targetID);
    if (element) {
      state.pressedID = targetID;
      element.setAttribute("data-pressed", "true");
      sceneFocusDispatch(element, "pointerdown");
    }
  } else if (type === "up" || type === "cancel") {
    const pressedID = state.pressedID || targetID;
    const element = state.elements.get(pressedID);
    if (element) {
      element.removeAttribute("data-pressed");
      sceneFocusDispatch(element, type === "up" ? "pointerup" : "pointercancel");
      if (type === "up" && detail.clicked === true) sceneFocusDispatch(element, "click");
    }
    state.pressedID = "";
  }
}

function disposeSceneNodeFocusProxies(state: any) {
  if (!state || state.disposed) return;
  state.disposed = true;
  for (const element of state.elements.values()) {
    if (state.layer && element.parentNode === state.layer) state.layer.removeChild(element);
  }
  state.elements.clear();
  if (state.layer && state.layer.parentNode === state.host) state.host.removeChild(state.layer);
  state.layer = null;
  state.hoverID = "";
  state.pressedID = "";
}
