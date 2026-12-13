// @ts-check
// GoSX browser host: complete delegated event transport.
// 30a — delegated DOM event listeners for island roots.
//
// Chunks: bootstrap.js, bootstrap-feature-islands.js.
// Reads from the enclosing IIFE: window.__gosx, the island registry.
// Publishes: gosxHost.events.setup plus the event extraction/dispatch helpers.
  // --------------------------------------------------------------------------
  // Event delegation
  // --------------------------------------------------------------------------

  // Event types that may be delegated on each island root element. A modern
  // manifest declares the subset an island uses; older manifests attach all.
  const DELEGATED_EVENTS = [
    "click", "input", "change", "submit",
    "keydown", "keyup", "focus", "blur",
    "dragstart", "dragend", "dragover", "dragleave", "drop",
    "pointerdown", "pointermove", "pointerup", "pointercancel",
    // Gesture events (wave 1): wheel needs a non-passive listener so a handler
    // may call browser.PreventDefault(); lostpointercapture pairs with
    // browser.CapturePointer. A pre-selective manifest attaches all of them; a
    // modern manifest attaches only the declared subset.
    "wheel", "dblclick", "contextmenu", "lostpointercapture",
  ];

  // Convention-based events that intentionally escape an island root. Their
  // marker still lives on an element inside the island, but the underlying
  // listener belongs to document/window and is removed from that same target.
  const GLOBAL_DELEGATED_EVENTS = [
    { marker: "document-keydown", type: "keydown", target: document },
    { marker: "document-keyup", type: "keyup", target: document },
    { marker: "window-resize", type: "resize", target: window },
  ];

  // DataTransfer is an external input boundary. Authored
  // data-gosx-event-value strings are trusted application markup and are not
  // subject to this cap; only text/plain read from a drop is bounded before it
  // can enter JSON/WASM.
  const MAX_EXTERNAL_DROP_TEXT_BYTES = 64 * 1024;

  // Extract a small payload from a DOM event for forwarding to WASM.
  function extractEventData(e: any, handlerElement: any) {
    const data: Record<string, any> = { type: e.type };
    const target = e.target;

    switch (e.type) {
      case "click":
        if (target && target.value !== undefined) {
          const value = String(target.value == null ? "" : target.value);
          if (value !== "") data.value = value;
        }
        break;
      case "input":
      case "change":
        if (target && target.value !== undefined) {
          const value = String(target.value == null ? "" : target.value);
          if (value !== "") data.value = value;
        }
        break;
      case "keydown":
      case "keyup":
        if (e.key) data.key = String(e.key);
        if (e.code) data.code = e.code;
        break;
      case "submit":
        // The WASM handler decides when and how to submit.
        if (typeof e.preventDefault === "function") e.preventDefault();
        break;
      // click, focus, blur and pointer/drag events are completed below.
    }

    if (target) {
      if (target.checked === true) data.checked = true;
      if (typeof target.selectedIndex === "number" && target.selectedIndex !== 0) {
        data.selectedIndex = target.selectedIndex;
      }
      if (target.id) data.targetID = String(target.id);
      if (eventTargetEditable(target)) data.editable = true;
    }
    if (handlerElement && handlerElement.id) {
      data.currentTargetID = String(handlerElement.id);
    }
    if (e.ctrlKey) data.ctrlKey = true;
    if (e.metaKey) data.metaKey = true;
    if (e.altKey) data.altKey = true;
    if (e.shiftKey) data.shiftKey = true;
    if (e.repeat) data.repeat = true;
    // Keyboard timeStamp is retained even when zero: route chord timing
    // depends on the browser clock and cannot reconstruct it later. Other
    // event families omit it to keep their common payloads minimal.
    if (e.type === "keydown" || e.type === "keyup") {
      copyNumberField(data, e, "timeStamp", "timeStamp", true);
    }
    // "pointer" also matches lostpointercapture; "click" also matches dblclick.
    const pointerEvent = e.type.indexOf("pointer") >= 0;
    const mouseEvent = pointerEvent || /click|drop|drag|contextmenu|wheel/.test(e.type);
    if (pointerEvent) {
      copyNumberField(data, e, "pointerId", "pointerID");
      if (e.pointerType) data.pointerType = String(e.pointerType);
      if (e.isPrimary === true) data.isPrimary = true;
      copyNumberField(data, e, "pressure", "pressure");
      copyNumberField(data, e, "width", "width");
      copyNumberField(data, e, "height", "height");
    }
    if (mouseEvent) {
      copyNumberField(data, e, "clientX", "clientX");
      copyNumberField(data, e, "clientY", "clientY");
      copyNumberField(data, e, "button", "button");
      copyNumberField(data, e, "buttons", "buttons");
    }
    if (mouseEvent && handlerElement && handlerElement.getBoundingClientRect) {
      // Relative to the element that owns the handler, not to e.target: a
      // fader's inner track must not change the coordinate space. A missing
      // clientX/clientY gives NaN, which copyNumberField drops.
      const rect = handlerElement.getBoundingClientRect();
      const fields = {
        offsetX: e.clientX - rect.left, offsetY: e.clientY - rect.top,
        elementWidth: rect.width, elementHeight: rect.height,
        deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode,
      };
      for (const name in fields) copyNumberField(data, fields, name, name);
    }
    if (e.type === "resize") {
      if (typeof window.innerWidth === "number" && window.innerWidth !== 0) data.width = window.innerWidth;
      if (typeof window.innerHeight === "number" && window.innerHeight !== 0) data.height = window.innerHeight;
    }

    const dataset = handlerDataset(handlerElement);
    if (dataset) data.data = dataset;
    const authoredEventData = handlerElement && handlerElement.getAttribute
      ? handlerElement.getAttribute("data-gosx-event-value")
      : null;
    if (authoredEventData !== null) data.eventData = authoredEventData;
    if (e.type === "dragstart" && authoredEventData !== null && e.dataTransfer && typeof e.dataTransfer.setData === "function") {
      e.dataTransfer.setData("text/plain", authoredEventData);
    }
    if (e.type === "drop" && e.dataTransfer && typeof e.dataTransfer.getData === "function") {
      const transferred = e.dataTransfer.getData("text/plain");
      if (transferred !== "" && externalDropTextWithinLimit(transferred)) data.eventData = transferred;
    }

    return data;
  }

  function copyNumberField(data: any, event: any, sourceName: any, targetName: any, preserveZero?: any) {
    const value = event && event[sourceName];
    if (typeof value === "number" && Number.isFinite(value) && (preserveZero || value !== 0)) {
      data[targetName] = value;
    }
  }

  function externalDropTextWithinLimit(text: any) {
    let bytes = 0;
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length &&
        text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) {
        bytes += 4;
        index++;
      } else bytes += 3;
      if (bytes > MAX_EXTERNAL_DROP_TEXT_BYTES) return false;
    }
    return true;
  }

  function eventTargetEditable(target: any) {
    if (!target) return false;
    if (target.isContentEditable || target.contentEditable === "true") return true;
    const tag = String(target.tagName || "").toLowerCase();
    return tag === "input" || tag === "textarea" || tag === "select";
  }

  function handlerDataset(element: any) {
    if (!element || !element.dataset) return null;
    // Framework-owned data-gosx-* markers describe wiring, not application
    // data. Excluding them keeps application datasets compact and intentional.
    const keys = Object.keys(element.dataset).filter(function(key: any) {
      return !key.startsWith("gosx");
    });
    if (keys.length === 0) return null;
    const data: Record<string, any> = {};
    for (const key of keys) data[key] = String(element.dataset[key]);
    return data;
  }

  function findHandlerForEvent(target: any, root: any, eventType: any) {
    if (!elementOwnedByIslandRoot(target, root)) return null;
    const specificAttr = handlerAttrName(eventType);
    let el = target;
    while (el) {
      const handlerName = elementHandlerName(el, eventType, specificAttr);
      if (handlerName) return { name: handlerName, element: el };
      if (el === root) break;
      el = el.parentNode;
    }
    return null;
  }

  function elementOwnedByIslandRoot(element: any, root: any) {
    let current = element;
    while (current) {
      if (current === root) return true;
      if (hasAttributeName(current, "data-gosx-island")) return false;
      current = current.parentNode;
    }
    return false;
  }

  function handlerAttrName(eventType: any) {
    return "data-gosx-on-" + eventType;
  }

  function elementHandlerName(el: any, eventType: any, specificAttr: any) {
    if (hasAttributeName(el, specificAttr)) return el.getAttribute(specificAttr);
    if (eventType === "click" && hasAttributeName(el, "data-gosx-handler")) {
      return el.getAttribute("data-gosx-handler");
    }
    return null;
  }

  function hasAttributeName(el: any, attr: any) {
    return Boolean(el && el.hasAttribute && el.hasAttribute(attr));
  }

  function addDelegatedListener(islandRoot: any, islandID: any, eventType: any, passive: any) {
    const listener = createDelegatedListener(islandRoot, islandID, eventType);
    const capture = delegatedEventCapture(eventType);
    // passive: false lets a wheel handler call browser.PreventDefault(); it
    // is already the default for non-document targets, so other events are
    // unchanged.
    islandRoot.addEventListener(eventType, listener, { capture, passive });
    return { target: islandRoot, type: eventType, listener, capture };
  }

  function setupEventDelegation(islandRoot: any, islandID: any, eventSlots: any) {
    const entries: any[] = [];
    const declared = delegatedEventSet(eventSlots);

    // Canvas gestures can suppress a browser's compatibility click. A completed
    // touch tap on an authored type=button control still runs its Go handler.
    // Native forms, links, cancelled drags and keyboard clicks keep their rules.
    if ((!declared || declared.has("click")) && typeof navigator !== "undefined" && navigator.maxTouchPoints > 0) {
      entries.push(...setupButtonTapDelegation(islandRoot));
    }

    for (const eventType of DELEGATED_EVENTS) {
      if (declared && !declared.has(eventType)) continue;
      // Legacy manifests declare nothing. Their wheel listener is passive unless
      // a wheel handler exists now, so scrolling stays fast; a handler added
      // later still fires, but cannot block scrolling.
      const passive = !declared && eventType === "wheel" && !findGlobalHandler(islandRoot, "wheel");
      entries.push(addDelegatedListener(islandRoot, islandID, eventType, passive));
    }

    for (const config of GLOBAL_DELEGATED_EVENTS) {
      if (declared && !declared.has(config.marker)) continue;
      if (!findGlobalHandler(islandRoot, config.marker)) continue;
      const listener = createGlobalDelegatedListener(islandRoot, islandID, config);
      config.target.addEventListener(config.type, listener, false);
      entries.push({ target: config.target, type: config.type, listener, capture: false });
    }

    return entries;
  }

  function setupButtonTapDelegation(root: any) {
    let tap: any = null;
    const entries: any[] = [];
    function listen(type: any, listener: any) {
      root.addEventListener(type, listener, {capture:true,passive:false});
      entries.push({target:root,type,listener,capture:true});
    }
    listen("pointerdown", (event: any) => {
      tap = null;
      root.__gosxButtonTap = null;
      if (event.pointerType !== "touch" || event.defaultPrevented || event.button > 0) return;
      const found = findHandlerForEvent(event.target, root, "click"), button = found && found.element;
      if (!button || button.tagName !== "BUTTON" || button.getAttribute("type") !== "button" || button.disabled || button.hasAttribute("disabled")) return;
      tap = {button,id:event.pointerId,x:event.clientX,y:event.clientY};
    });
    listen("pointercancel", () => {tap=null;});
    listen("pointerup", (event: any) => {
      const current=tap;tap=null;
      if (!current || current.id!==event.pointerId || event.defaultPrevented || Math.hypot(event.clientX-current.x,event.clientY-current.y)>12 || current.button.disabled || current.button.hasAttribute("disabled")) return;
      const rect=current.button.getBoundingClientRect();
      if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)return;
      event.preventDefault();root.__gosxButtonTap={button:current.button,time:event.timeStamp};
      current.button.focus();current.button.click();
    });
    return entries;
  }

  // A missing events property means a pre-selective-listener manifest. An
  // explicit array, including an empty one, is authoritative and de-duplicated.
  function delegatedEventSet(eventSlots: any) {
    if (!Array.isArray(eventSlots)) return null;
    const declared: Set<any> = new Set();
    for (const slot of eventSlots) {
      const eventType = normalizeDelegatedEventName(slot && slot.eventType);
      if (eventType) declared.add(eventType);
    }
    return declared;
  }

  function normalizeDelegatedEventName(value: any) {
    const eventType = String(value || "").trim().replace(/[_\s]+/g, "-").toLowerCase();
    const compact = eventType.replace(/-/g, "");
    if (compact === "documentkeydown") return "document-keydown";
    if (compact === "documentkeyup") return "document-keyup";
    if (compact === "windowresize") return "window-resize";
    return eventType;
  }

  function findGlobalHandler(root: any, marker: any) {
    const attr = "data-gosx-on-" + marker;
    let element = hasAttributeName(root, attr) ? root : null;
    if (!element && root && typeof root.querySelectorAll === "function") {
      try {
        const matches = root.querySelectorAll("[" + attr + "]");
        for (let index = 0; index < matches.length; index++) {
          if (elementOwnedByIslandRoot(matches[index], root)) {
            element = matches[index];
            break;
          }
        }
      } catch (_) {
        element = null;
      }
    }
    if (!element) return null;
    const name = element.getAttribute(attr);
    return name ? { name, element } : null;
  }

  function delegatedEventCapture(eventType: any) {
    return eventType === "focus" || eventType === "blur";
  }

  function createDelegatedListener(islandRoot: any, islandID: any, eventType: any) {
    return function(e: any) {
      if (e.__gosx_handled) return;
      const tap=islandRoot.__gosxButtonTap;
      // A Go update may replace the tapped button before the browser emits its
      // compatibility click. Suppress that touch click even if it retargets.
      if(eventType==="click"&&e.detail>0&&tap&&(e.target===tap.button||e.pointerType==="touch")&&e.timeStamp>=tap.time&&e.timeStamp-tap.time<600){e.preventDefault();return;}
      const match = findHandlerForEvent(e.target, islandRoot, eventType);
      if (!match) return;
      if ((eventType === "dragover" || eventType === "drop") && typeof e.preventDefault === "function") {
        e.preventDefault();
      }
      e.__gosx_handled = true;
      dispatchIslandAction(islandID, match.name, extractEventData(e, match.element), e, match.element);
    };
  }

  function createGlobalDelegatedListener(islandRoot: any, islandID: any, config: any) {
    return function(e: any) {
      // Global conventions fan out to every registered island. A regular
      // __gosx_handled marker only prevents duplicate root delegation; an
      // explicit browser.StopPropagation sets this separate fanout stop bit.
      if (e.__gosx_stop_island_fanout) return;
      const match = findGlobalHandler(islandRoot, config.marker);
      if (!match) return;
      e.__gosx_handled = true;
      dispatchIslandAction(islandID, match.name, extractEventData(e, match.element), e, match.element);
    };
  }

  function runWithCurrentEvent(event: any, handlerElement: any, fn: any) {
    const previousEvent = gosxHostCompatibility.read("__gosx_current_event");
    const previousHandler = gosxHostCompatibility.read("__gosx_current_handler");
    gosxHostCompatibility.install("__gosx_current_event", event);
    gosxHostCompatibility.install("__gosx_current_handler", handlerElement);
    try {
      return fn();
    } finally {
      if (previousEvent === undefined) gosxHostCompatibility.clear("__gosx_current_event");
      else gosxHostCompatibility.install("__gosx_current_event", previousEvent);
      if (previousHandler === undefined) gosxHostCompatibility.clear("__gosx_current_handler");
      else gosxHostCompatibility.install("__gosx_current_handler", previousHandler);
    }
  }

  function lookupIslandRecord(islandID: any) {
    const islands = window.__gosx && window.__gosx.islands;
    if (islands && typeof islands.get === "function") {
      return islands.get(islandID) || null;
    }
    return null;
  }

  function dispatchIslandAction(islandID: any, handlerName: any, eventData: any, event: any, handlerElement: any) {
    const record = lookupIslandRecord(islandID);
    if (record && typeof (record as any).dispatch === "function") {
      return runWithCurrentEvent(event, handlerElement, function() {
        try {
          const result = (record as any).dispatch(handlerName, eventData, event, handlerElement);
          if (typeof result === "string" && result !== "") {
            console.error(`[gosx] action error (${islandID}/${handlerName}):`, result);
          }
        } catch (err) {
          console.error(`[gosx] action error (${islandID}/${handlerName}):`, err);
        }
      });
    }
    if (record && typeof (record as any).resume === "function") {
      return Promise.resolve((record as any).resume()).then(function(resumed: any) {
        const nextRecord = resumed || lookupIslandRecord(islandID);
        if (!nextRecord || typeof (nextRecord as any).dispatch !== "function") return;
        return runWithCurrentEvent(event, handlerElement, function() {
          try {
            const result = (nextRecord as any).dispatch(handlerName, eventData, event, handlerElement);
            if (typeof result === "string" && result !== "") {
              console.error(`[gosx] action error (${islandID}/${handlerName}):`, result);
            }
          } catch (err) {
            console.error(`[gosx] action error (${islandID}/${handlerName}):`, err);
          }
        });
      }).catch(function(err: any) {
        console.error(`[gosx] resume error (${islandID}/${handlerName}):`, err);
      });
    }

    const actionFn = window.__gosx_action;
    if (typeof actionFn !== "function") return;

    runWithCurrentEvent(event, handlerElement, function() {
      try {
        const result = actionFn(islandID, handlerName, JSON.stringify(eventData));
        if (typeof result === "string" && result !== "") {
          console.error(`[gosx] action error (${islandID}/${handlerName}):`, result);
        }
      } catch (err) {
        console.error(`[gosx] action error (${islandID}/${handlerName}):`, err);
      }
    });
  }

  gosxHost.events = Object.assign(gosxHost.events || {}, {
    setup: setupEventDelegation,
    extract: extractEventData,
    dispatch: dispatchIslandAction,
  });
