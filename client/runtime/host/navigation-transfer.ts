// GoSX navigation transfer companion.
(window.__gosx.host.navigationCompanions as any).register("transfer", function install(api: any) {
  const {
    AUTOSCROLL_EDGE_PX, AUTOSCROLL_MAX_PX, AUTOSCROLL_TICK_MS, FORM_PENDING_ATTR,
    FORM_STATE_ATTR, TRANSFER_HANDLE_ATTR, addManagedClass, announceNavigation,
    autoScrollAxisDelta, captureManagedFormState, collectElements, dispatchManagedEvent,
    focusElement, gestureInUse, isSameOriginNavigation, isTransferRoot,
    managedActionFailed, navigationURLParts, normalizeTextValue, removeManagedClass,
    reportNavigationFailure, restoreManagedFormState, setManagedFormPending, submitAction,
    suspendRevalidation, transferAvailableTargets, transferNodeDisabled, transferResolvedSource,
    transferSourceID, transferSources, transferTargetAtPoint, transferTargetID,
    windowLocationHref,
  } = api;

  const TRANSFER_ACTION_ATTR = "data-gosx-transfer-action";

  const TRANSFER_SOURCE_FIELD_ATTR = "data-gosx-transfer-source-field";
  const TRANSFER_TARGET_FIELD_ATTR = "data-gosx-transfer-target-field";
  const TRANSFER_CONTEXT_ATTR = "data-gosx-transfer-context";

  const TRANSFER_HANDLE_READY_ATTR = "data-gosx-transfer-handle-ready";
  const TRANSFER_ACTIVE_CLASS = "gosx-transfer--active";
  const TRANSFER_SOURCE_ACTIVE_CLASS = "gosx-transfer-source--active";
  const TRANSFER_TARGET_OVER_CLASS = "gosx-transfer-target--over";
  const TRANSFER_DEFAULT_SOURCE_FIELD = "player_id";
  const TRANSFER_DEFAULT_TARGET_FIELD = "slot";

  const TRANSFER_AUTOSCROLL_EDGE_PX = AUTOSCROLL_EDGE_PX;
  const TRANSFER_AUTOSCROLL_MAX_PX = AUTOSCROLL_MAX_PX;
  const TRANSFER_AUTOSCROLL_TICK_MS = AUTOSCROLL_TICK_MS;

  // ---------------------------------------------------------------------
  // Declarative fixed-target transfer (data-gosx-transfer)
  //
  // A transfer root owns identity-bearing sources and fixed destinations:
  //
  //   <section data-gosx-transfer
  //     data-gosx-transfer-action="POST /team/actions/lineup-set"
  //     data-gosx-transfer-context="team_id=team-1&week=1">
  //     <article data-gosx-transfer-source="player-7">
  //       <button data-gosx-transfer-handle>Player 7</button>
  //     </article>
  //     <div data-gosx-transfer-target="QB">Quarterback</div>
  //   </section>
  //
  // This is deliberately separate from REORDER_CONTAINER_ATTR. A reorder
  // gesture describes a new index in one list and may optimistically move a
  // node; a transfer describes one stable source and one stable destination.
  // The source and target nodes never move here. The managed action response
  // (a redirect or a region/document reconciliation) is the only authority
  // that changes the rendered assignment.
  //
  // The listener is delegated at document level, so newly rendered sources
  // and targets work after a soft navigation or a region replacement. Only
  // handle preparation needs a rescan: it gives keyboard users a reachable
  // control before the first gesture and scopes touch-action:none to the
  // source handle instead of trapping native scrolling across the board.
  //
  // A touch/pointer transfer also keeps its last client coordinates while the
  // pointer is held. A shared edge timer scrolls the nearest scrollable
  // transfer ancestor (or the viewport when there is no such ancestor), then
  // re-tests that held point against the live target rects. This is what lets
  // a player reach a fixed destination below a phone-sized pool without a
  // second pointermove or an optimistic DOM relocation. The timer is cleared
  // on every terminal path before release, cancellation, or navigation.
  // ---------------------------------------------------------------------


  function transferHandleForSource(source: any) {
    if (!source) return null;
    if (source.hasAttribute && source.hasAttribute(TRANSFER_HANDLE_ATTR)) {
      return source;
    }
    return source.querySelector ? source.querySelector("[" + TRANSFER_HANDLE_ATTR + "]") || source : source;
  }


  function prepareTransferHandle(handle: any) {
    if (!handle || (handle.hasAttribute && handle.hasAttribute(TRANSFER_HANDLE_READY_ATTR))) {
      return;
    }
    handle.setAttribute(TRANSFER_HANDLE_READY_ATTR, "true");
    if (!handle.hasAttribute("tabindex")) handle.setAttribute("tabindex", "0");
    if (!handle.hasAttribute("role")) handle.setAttribute("role", "button");
    if (!handle.hasAttribute("aria-roledescription")) {
      handle.setAttribute("aria-roledescription", "Transfer source");
    }
    if (!handle.hasAttribute("aria-grabbed")) handle.setAttribute("aria-grabbed", "false");
    if (handle.style) handle.style.touchAction = "none";
  }

  function prepareAllTransferHandles() {
    for (const root of collectElements(document.body, isTransferRoot)) {
      for (const source of transferSources(root)) {
        prepareTransferHandle(transferHandleForSource(source));
      }
    }
  }

  function transferSourceLabel(source: any) {
    return normalizeTextValue(source && source.getAttribute && source.getAttribute("aria-label"))
      || normalizeTextValue(source && source.textContent)
      || transferSourceID(source)
      || "source";
  }

  function transferTargetLabel(target: any) {
    return normalizeTextValue(target && target.getAttribute && target.getAttribute("aria-label"))
      || normalizeTextValue(target && target.textContent)
      || transferTargetID(target)
      || "destination";
  }

  function transferContainerPending(root: any) {
    return !!(root && root.getAttribute && root.getAttribute(FORM_PENDING_ATTR) === "true");
  }

  function transferFieldName(root: any, attrName: any, fallback: any) {
    const value = root && root.getAttribute && root.getAttribute(attrName);
    const trimmed = String(value || "").trim();
    return trimmed || fallback;
  }

  function parseTransferActionSpec(root: any) {
    const raw = String((root && root.getAttribute && root.getAttribute(TRANSFER_ACTION_ATTR)) || "").trim();
    if ((window as any).__gosx && (window as any).__gosx.actions && typeof (window as any).__gosx.actions.parse === "function") {
      return (window as any).__gosx.actions.parse(raw, "POST");
    }
    const match = /^([A-Za-z]+)\s+(.+)$/.exec(raw);
    if (match) {
      return { method: match[1].toUpperCase(), url: match[2].trim() };
    }
    return { method: "POST", url: raw };
  }

  // Context is intentionally a small URLSearchParams grammar instead of
  // arbitrary JSON. This keeps the generated form stable across browsers,
  // lets a page use repeated keys, and makes it obvious which values are
  // server-owned context versus the two identity fields the runtime adds.
  function transferContextFieldPairs(root: any, reserved: any) {
    const raw = String((root && root.getAttribute && root.getAttribute(TRANSFER_CONTEXT_ATTR)) || "").trim();
    if (!raw) return [];
    const blocked = reserved || new Set();
    const pairs: any[] = [];
    try {
      const params = new URLSearchParams(raw.charAt(0) === "?" ? raw.slice(1) : raw);
      params.forEach(function(value: any, key: any) {
        if (!blocked.has(String(key))) pairs.push([String(key), String(value)]);
      });
      return pairs;
    } catch (_error: any) {
      for (const part of raw.replace(/^\?/, "").split("&")) {
        if (!part) continue;
        const pieces = part.split("=");
        let key = pieces.shift() || "";
        let value = pieces.join("=");
        try { key = decodeURIComponent(key.replace(/\+/g, " ")); } catch (_decodeError: any) {}
        try { value = decodeURIComponent(value.replace(/\+/g, " ")); } catch (_decodeError: any) {}
        if (key && !blocked.has(key)) pairs.push([key, value]);
      }
      return pairs;
    }
  }


  let activeTransferPointer: any = null;
  let activeTransferKeyboard: any = null;
  function transferViewportRect() {
    const docElement = document && document.documentElement;
    const body = document && document.body;
    const width = Number(window.innerWidth) || Number(docElement && docElement.clientWidth)
      || Number(body && body.clientWidth) || 0;
    const height = Number(window.innerHeight) || Number(docElement && docElement.clientHeight)
      || Number(body && body.clientHeight) || 0;
    return { left: 0, top: 0, right: width, bottom: height, width: width, height: height };
  }

  function transferScrollableOverflow(value: any) {
    const normalized = String(value || "").trim().toLowerCase();
    return normalized === "" || normalized === "auto" || normalized === "scroll"
      || normalized === "overlay";
  }

  function transferCanScrollAxis(node: any, axis: any) {
    if (!node) return false;
    const scrollSize = Number(axis === "x" ? node.scrollWidth : node.scrollHeight);
    const clientSize = Number(axis === "x" ? node.clientWidth : node.clientHeight);
    if (!Number.isFinite(scrollSize) || !Number.isFinite(clientSize) || !(scrollSize > clientSize)) {
      return false;
    }
    if (typeof window.getComputedStyle !== "function") return true;
    let style: any = null;
    try {
      style = window.getComputedStyle(node);
    } catch (_error: any) {}
    if (!style) return true;
    const value = axis === "x" ? (style.overflowX || style.overflow) : (style.overflowY || style.overflow);
    return transferScrollableOverflow(value);
  }

  function transferNearestScrollableContainer(root: any) {
    let node = root;
    while (node && node !== document) {
      if (node.nodeType === 1 && (transferCanScrollAxis(node, "x") || transferCanScrollAxis(node, "y"))) {
        return node;
      }
      node = node.parentNode;
    }
    return null;
  }

  function transferAutoScrollDeltas(clientX: any, clientY: any, rect: any) {
    if (!rect) return { x: 0, y: 0 };
    const left = Number(rect.left) || 0;
    const top = Number(rect.top) || 0;
    const right = Number.isFinite(Number(rect.right)) ? Number(rect.right) : left + (Number(rect.width) || 0);
    const bottom = Number.isFinite(Number(rect.bottom)) ? Number(rect.bottom) : top + (Number(rect.height) || 0);
    return {
      x: autoScrollAxisDelta(clientX, left, right, TRANSFER_AUTOSCROLL_EDGE_PX, TRANSFER_AUTOSCROLL_MAX_PX),
      y: autoScrollAxisDelta(clientY, top, bottom, TRANSFER_AUTOSCROLL_EDGE_PX, TRANSFER_AUTOSCROLL_MAX_PX),
    };
  }

  function transferScrollElement(element: any, deltas: any, ignoreOverflow: any = false) {
    const moved: Record<string, boolean> = { x: false, y: false };
    if (!element || !deltas) return moved;
    for (const axis of ["x", "y"]) {
      const delta = Number(deltas[axis]) || 0;
      const property = axis === "x" ? "scrollLeft" : "scrollTop";
      if (delta === 0 || typeof element[property] !== "number" || (!ignoreOverflow && !transferCanScrollAxis(element, axis))) continue;
      const before = Number(element[property]);
      let next = before + delta;
      const scrollSize = Number(axis === "x" ? element.scrollWidth : element.scrollHeight);
      const clientSize = Number(axis === "x" ? element.clientWidth : element.clientHeight);
      if (Number.isFinite(scrollSize) && Number.isFinite(clientSize) && scrollSize > clientSize) {
        next = Math.max(0, Math.min(scrollSize - clientSize, next));
      }
      if (typeof element.scrollTo === "function") {
        try {
          element.scrollTo({
            left: axis === "x" ? next : Number(element.scrollLeft) || 0,
            top: axis === "y" ? next : Number(element.scrollTop) || 0,
            behavior: "instant",
          });
        } catch (_error: any) {
          element[property] = next;
        }
      } else {
        element[property] = next;
      }
      moved[axis] = Number(element[property]) !== before;
    }
    return moved;
  }

  function transferScrollViewport(deltas: any) {
    if (!deltas || (deltas.x === 0 && deltas.y === 0)) return { x: false, y: false };
    if (typeof window.scrollBy === "function") {
      const left = Number(deltas.x) || 0;
      const top = Number(deltas.y) || 0;
      try {
        window.scrollBy({ left, top, behavior: "instant" } as any);
      } catch (_error: any) {
        window.scrollBy(left, top);
      }
      return { x: deltas.x !== 0, y: deltas.y !== 0 };
    }
    const scrollingElement = document.scrollingElement || document.documentElement || document.body;
    return transferScrollElement(scrollingElement, deltas, true);
  }

  function transferAutoScrollTick() {
    const state = activeTransferPointer;
    if (!state) return;
    const scrollContainer = state.scrollContainer;
    const viewportScroller = scrollContainer === document.documentElement || scrollContainer === document.body;
    const rect = scrollContainer && !viewportScroller && scrollContainer.getBoundingClientRect
      ? scrollContainer.getBoundingClientRect()
      : transferViewportRect();
    const deltas = transferAutoScrollDeltas(state.lastClientX, state.lastClientY, rect);
    const moved = !scrollContainer || viewportScroller
      ? transferScrollViewport(deltas)
      : transferScrollElement(scrollContainer, deltas);

    // If an inner scroller is already at an edge, permit a viewport scroll
    // when the held pointer is also at the viewport edge. This preserves the
    // nearest-container policy without trapping the user in a nested pane.
    if (scrollContainer && !viewportScroller && (!moved.x || !moved.y)) {
      const viewportDeltas = transferAutoScrollDeltas(
        state.lastClientX,
        state.lastClientY,
        transferViewportRect(),
      );
      transferScrollViewport({
        x: moved.x ? 0 : viewportDeltas.x,
        y: moved.y ? 0 : viewportDeltas.y,
      });
    }
    transferSetTarget(
      state,
      transferTargetAtPoint(state.root, state.lastClientX, state.lastClientY, state.source),
      true,
    );
  }


  function transferSetTarget(state: any, target: any, announce: any) {
    if (!state) return;
    if (state.target === target) return;
    if (state.target) removeManagedClass(state.target, TRANSFER_TARGET_OVER_CLASS);
    state.target = target || null;
    if (state.target) {
      addManagedClass(state.target, TRANSFER_TARGET_OVER_CLASS);
      if (announce) announceNavigation("Over " + transferTargetLabel(state.target) + ". Release to assign.");
    }
  }

  function transferCleanupState(state: any) {
    if (!state) return;
    if (state.scrollIntervalHandle != null) {
      clearInterval(state.scrollIntervalHandle);
      state.scrollIntervalHandle = null;
    }
    removeManagedClass(state.root, TRANSFER_ACTIVE_CLASS);
    removeManagedClass(state.source, TRANSFER_SOURCE_ACTIVE_CLASS);
    if (state.target) removeManagedClass(state.target, TRANSFER_TARGET_OVER_CLASS);
    if (state.handle) {
      if (state.previousGrabbed == null) {
        if (state.handle.removeAttribute) state.handle.removeAttribute("aria-grabbed");
      } else {
        state.handle.setAttribute("aria-grabbed", state.previousGrabbed);
      }
    }
    if (state.releaseRevalidation) state.releaseRevalidation();
  }

  function transferFocusSource(state: any) {
    if (state && state.handle) focusElement(state.handle, true);
  }

  function endTransferPointer(event: any, commit: any, options?: any) {
    const state = activeTransferPointer;
    if (!state) return;
    if (event && event.pointerId !== state.pointerId) return;
    activeTransferPointer = null;
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    if (state.handle && state.handle.removeEventListener) {
      state.handle.removeEventListener("pointermove", state.onMove);
      state.handle.removeEventListener("pointerup", state.onUp);
      state.handle.removeEventListener("pointercancel", state.onCancel);
      state.handle.removeEventListener("lostpointercapture", state.onCancel);
    }
    try {
      if (state.handle && typeof state.handle.releasePointerCapture === "function") {
        state.handle.releasePointerCapture(state.pointerId);
      }
    } catch (_error: any) {}

    const target = state.target;
    transferCleanupState(state);
    if (!commit || !target) {
      if (!options || options.announce !== false) announceNavigation("Transfer cancelled.");
      if (!options || options.focus !== false) transferFocusSource(state);
      return;
    }
    transferFocusSource(state);
    submitTransferAction(state.root, state.source, target);
  }

  function updateTransferPointer(event: any) {
    const state = activeTransferPointer;
    if (!state || !event || event.pointerId !== state.pointerId) return;
    if (typeof event.preventDefault === "function") event.preventDefault();
    if (Number.isFinite(Number(event.clientX))) state.lastClientX = Number(event.clientX);
    if (Number.isFinite(Number(event.clientY))) state.lastClientY = Number(event.clientY);
    const target = transferTargetAtPoint(state.root, state.lastClientX, state.lastClientY, state.source);
    transferSetTarget(state, target, true);
  }

  function beginTransferPointer(event: any, resolved: any) {
    if (!resolved || gestureInUse() || transferContainerPending(resolved.root)
        || transferNodeDisabled(resolved.source, false) || transferNodeDisabled(resolved.handle, false)) {
      return false;
    }
    if (typeof event.pointerId !== "number" && typeof event.pointerId !== "string") return false;
    const handle = resolved.handle;
    prepareTransferHandle(handle);
    activeTransferPointer = {
      pointerId: event.pointerId,
      root: resolved.root,
      source: resolved.source,
      handle: handle,
      target: null,
      lastClientX: Number(event.clientX),
      lastClientY: Number(event.clientY),
      scrollContainer: transferNearestScrollableContainer(resolved.handle || resolved.source || resolved.root),
      scrollIntervalHandle: null,
      previousGrabbed: handle.getAttribute && handle.getAttribute("aria-grabbed"),
      releaseRevalidation: suspendRevalidation(),
      onMove: null,
      onUp: null,
      onCancel: null,
    };
    addManagedClass(resolved.root, TRANSFER_ACTIVE_CLASS);
    addManagedClass(resolved.source, TRANSFER_SOURCE_ACTIVE_CLASS);
    handle.setAttribute("aria-grabbed", "true");
    try {
      if (typeof handle.setPointerCapture === "function") handle.setPointerCapture(event.pointerId);
    } catch (_error: any) {}
    const onMove = function(moveEvent: any) { updateTransferPointer(moveEvent); };
    const onUp = function(upEvent: any) { endTransferPointer(upEvent, true); };
    const onCancel = function(cancelEvent: any) { endTransferPointer(cancelEvent || event, false); };
    activeTransferPointer.onMove = onMove;
    activeTransferPointer.onUp = onUp;
    activeTransferPointer.onCancel = onCancel;
    if (handle.addEventListener) {
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("pointercancel", onCancel);
      handle.addEventListener("lostpointercapture", onCancel);
    }
    activeTransferPointer.scrollIntervalHandle = setInterval(
      transferAutoScrollTick,
      TRANSFER_AUTOSCROLL_TICK_MS,
    );
    announceNavigation("Picked up " + transferSourceLabel(resolved.source)
      + ". Move over a destination and release. Escape to cancel.");
    return true;
  }

  function transferKeyboardTargets(state: any) {
    return transferAvailableTargets(state.root, state.source);
  }

  function beginTransferKeyboard(handle: any, source: any, root: any) {
    if (!handle || !source || !root || gestureInUse() || transferContainerPending(root)
        || transferNodeDisabled(source, false) || transferNodeDisabled(handle, false)) {
      return false;
    }
    const targets = transferAvailableTargets(root, source);
    activeTransferKeyboard = {
      root: root,
      source: source,
      handle: handle,
      target: null,
      previousGrabbed: handle.getAttribute && handle.getAttribute("aria-grabbed"),
      releaseRevalidation: suspendRevalidation(),
    };
    addManagedClass(root, TRANSFER_ACTIVE_CLASS);
    addManagedClass(source, TRANSFER_SOURCE_ACTIVE_CLASS);
    handle.setAttribute("aria-grabbed", "true");
    const state = activeTransferKeyboard;
    if (targets.length > 0) {
      transferSetTarget(state, targets[0], false);
      focusElement(targets[0], true);
      announceNavigation("Picked up " + transferSourceLabel(source) + ". Over "
        + transferTargetLabel(targets[0]) + ". Press Space or Enter to assign. Escape to cancel.");
    } else {
      announceNavigation("Picked up " + transferSourceLabel(source) + ". No eligible destination. Escape to cancel.");
    }
    return true;
  }

  function moveTransferKeyboard(step: any) {
    const state = activeTransferKeyboard;
    if (!state) return;
    const targets = transferKeyboardTargets(state);
    if (targets.length === 0) {
      transferSetTarget(state, null, false);
      announceNavigation("No eligible destination.");
      return;
    }
    let index = targets.indexOf(state.target);
    if (index < 0) index = step > 0 ? -1 : 0;
    index = (index + step + targets.length) % targets.length;
    transferSetTarget(state, targets[index], false);
    focusElement(targets[index], true);
    announceNavigation("Over " + transferTargetLabel(targets[index]) + ". Press Space or Enter to assign.");
  }

  function commitTransferKeyboard() {
    const state = activeTransferKeyboard;
    if (!state) return;
    activeTransferKeyboard = null;
    const target = state.target;
    transferCleanupState(state);
    if (!target) {
      transferFocusSource(state);
      announceNavigation("No eligible destination.");
      return;
    }
    transferFocusSource(state);
    submitTransferAction(state.root, state.source, target);
  }

  function cancelTransferKeyboard(options?: any) {
    const state = activeTransferKeyboard;
    if (!state) return;
    activeTransferKeyboard = null;
    transferCleanupState(state);
    if (!options || options.announce !== false) announceNavigation("Transfer cancelled.");
    if (!options || options.focus !== false) transferFocusSource(state);
  }

  function transferResultMessage(result: any, fallback: any) {
    return normalizeTextValue(result && result.message) || fallback;
  }

  function transferFailure(root: any, source: any, target: any, spec: any, previousState: any, error: any, response: any, result: any) {
    restoreManagedFormState(root, previousState);
    root.setAttribute(FORM_STATE_ATTR, "error");
    const knownActionResult = !!(result && (typeof result.ok === "boolean"
      || (result.fieldErrors && typeof result.fieldErrors === "object")));
    const message = transferResultMessage(
      result,
      knownActionResult
        ? "Transfer failed. Nothing changed."
        : "Could not confirm transfer; refresh and check the current assignment.",
    );
    announceNavigation(message);
    dispatchManagedEvent("gosx:transfer:error", {
      detail: {
        root: root,
        source: source,
        target: target,
        sourceId: transferSourceID(source),
        targetId: transferTargetID(target),
        response: response || null,
        error: error || null,
      },
    });
    reportNavigationFailure("transfer action", error || new Error("transfer action failed"), {
      source: spec && spec.url ? spec.url : windowLocationHref(),
      telemetry: {
        method: spec && spec.method ? spec.method : "POST",
        url: spec && spec.url ? spec.url : "",
        sourceId: transferSourceID(source),
        targetId: transferTargetID(target),
      },
    });
  }

  function submitTransferAction(root: any, source: any, target: any) {
    const spec: any = parseTransferActionSpec(root);
    const actionURL = navigationURLParts(spec && spec.url);
    if (!spec || String(spec.method || "POST").toUpperCase() !== "POST"
        || !actionURL || !isSameOriginNavigation(actionURL.href, windowLocationHref())) {
      transferFailure(
        root,
        source,
        target,
        spec || { method: "POST", url: "" },
        captureManagedFormState(root),
        new Error(TRANSFER_ACTION_ATTR + " must be a same-origin POST URL"),
        null,
        null,
      );
      return Promise.resolve(null);
    }

    const sourceField = transferFieldName(root, TRANSFER_SOURCE_FIELD_ATTR, TRANSFER_DEFAULT_SOURCE_FIELD);
    const targetField = transferFieldName(root, TRANSFER_TARGET_FIELD_ATTR, TRANSFER_DEFAULT_TARGET_FIELD);
    const reserved = new Set([sourceField, targetField]);
    const fields = new URLSearchParams();
    for (const pair of transferContextFieldPairs(root, reserved)) {
      fields.append(pair[0], pair[1]);
    }
    fields.append(sourceField, transferSourceID(source));
    fields.append(targetField, transferTargetID(target));
    const previousState = captureManagedFormState(root);
    setManagedFormPending(root);
    dispatchManagedEvent("gosx:transfer:submit", {
      detail: {
        root: root,
        source: source,
        target: target,
        sourceId: transferSourceID(source),
        targetId: transferTargetID(target),
        sourceField: sourceField,
        targetField: targetField,
        fields: fields,
      },
    });

    let form: any;
    try {
      form = submitAction(actionURL.href, fields, { method: "POST", root: root });
    } catch (error: any) {
      transferFailure(root, source, target, spec, previousState, error, null, null);
      return Promise.resolve(null);
    }
    const submitPromise = form && form.__gosxSubmitPromise;
    if (!submitPromise) {
      const error = new Error("transfer action did not start");
      transferFailure(root, source, target, spec, previousState, error, null, null);
      return Promise.resolve(null);
    }
    return Promise.resolve(submitPromise).then(function(outcome: any) {
      const failed = !outcome || managedActionFailed(outcome.response, outcome.result);
      if (failed) {
        transferFailure(
          root,
          source,
          target,
          spec,
          previousState,
          new Error(transferResultMessage(outcome && outcome.result, "transfer action failed")),
          outcome && outcome.response,
          outcome && outcome.result,
        );
        return outcome;
      }
      restoreManagedFormState(root, previousState);
      root.setAttribute(FORM_STATE_ATTR, "success");
      announceNavigation(transferResultMessage(outcome.result, "Transfer completed."));
      dispatchManagedEvent("gosx:transfer:result", {
        detail: {
          root: root,
          source: source,
          target: target,
          sourceId: transferSourceID(source),
          targetId: transferTargetID(target),
          result: outcome.result || null,
          response: outcome.response || null,
        },
      });
      return outcome;
    }).catch(function(error: any) {
      transferFailure(root, source, target, spec, previousState, error, null, null);
      return null;
    });
  }

  function transferPointerDown(event: any) {
    if (event.isPrimary === false) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const resolved = transferResolvedSource(event.target);
    if (!resolved) return;
    prepareTransferHandle(resolved.handle);
    if (beginTransferPointer(event, resolved) && typeof event.preventDefault === "function") {
      event.preventDefault();
    }
  }

  function transferKeyDown(event: any) {
    const key = event.key;
    if (activeTransferPointer) {
      if (key === "Escape") {
        event.preventDefault();
        endTransferPointer(null, false);
      }
      return;
    }
    if (activeTransferKeyboard) {
      if (key === "Escape") {
        event.preventDefault();
        cancelTransferKeyboard();
        return;
      }
      if (key === " " || key === "Spacebar" || key === "Enter") {
        event.preventDefault();
        commitTransferKeyboard();
        return;
      }
      if (key === "ArrowUp" || key === "ArrowLeft" || key === "Tab") {
        event.preventDefault();
        moveTransferKeyboard(key === "Tab" && !event.shiftKey ? 1 : -1);
        return;
      }
      if (key === "ArrowDown" || key === "ArrowRight") {
        event.preventDefault();
        moveTransferKeyboard(1);
      }
      return;
    }
    if (event.defaultPrevented || (key !== " " && key !== "Spacebar" && key !== "Enter")) return;
    const resolved = transferResolvedSource(event.target);
    if (!resolved || transferNodeDisabled(resolved.source, false)) return;
    prepareTransferHandle(resolved.handle);
    if (beginTransferKeyboard(resolved.handle, resolved.source, resolved.root)) {
      event.preventDefault();
    }
  }

  function cancelActiveTransferGestures(options?: any) {
    if (activeTransferPointer) endTransferPointer(null, false, options || { announce: false, focus: false });
    if (activeTransferKeyboard) cancelTransferKeyboard(options || { announce: false, focus: false });
  }

  return {
    scan: prepareAllTransferHandles,
    active: () => !!(activeTransferPointer || activeTransferKeyboard),
    handle: () => activeTransferPointer?.handle || activeTransferKeyboard?.handle,
    cancel: cancelActiveTransferGestures,
    pointerdown: transferPointerDown,
    pointermove: updateTransferPointer,
    pointerup: (event: any) => endTransferPointer(event, true),
    keydown: transferKeyDown,
  };
});
