  registerFeature("engines", function(api) {
    const gosxHost = window.__gosx.host;
    const gosxHostCompatibility = gosxHost.compatibility;
    const gosxRuntime = window.__gosx.runtime;
    const engineFactories = api.engineFactories;
    const fetchProgram = api.fetchProgram;
    const inferProgramFormat = api.inferProgramFormat;
    const loadScriptTag = api.loadScriptTag;
    const gosxBasePathURL = api.gosxBasePathURL;
    const ensureBootstrapFeature = api.ensureBootstrapFeature;
    const engineFrame = api.engineFrame || function(callback) {
      const scheduler = window.__gosx && window.__gosx.motion && window.__gosx.motion.scheduler;
      if (scheduler && typeof scheduler.request === "function") return scheduler.request(callback);
      if (typeof window.requestAnimationFrame === "function") return window.requestAnimationFrame(callback);
      return setTimeout(function() { callback(Date.now()); }, 16);
    };
    const cancelEngineFrame = api.cancelEngineFrame || function(handle) {
      const scheduler = window.__gosx && window.__gosx.motion && window.__gosx.motion.scheduler;
      if (scheduler && typeof scheduler.cancel === "function") scheduler.cancel(handle);
      else if (typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(handle);
      else clearTimeout(handle);
    };
    const capabilityList = api.capabilityList;
    const requiredCapabilityList = api.requiredCapabilityList;
    const engineCapabilityStatus = api.engineCapabilityStatus;
    const applyRuntimeCapabilityState = api.applyRuntimeCapabilityState;
    const activateInputProviders = api.activateInputProviders;
    const releaseInputProviders = api.releaseInputProviders;
    const clearChildren = api.clearChildren;
    const sceneNumber = api.sceneNumber;
    const sceneBool = api.sceneBool;
    const gosxReadSharedSignal = api.gosxReadSharedSignal;
    const gosxNotifySharedSignal = api.gosxNotifySharedSignal;
    const gosxSubscribeSharedSignal = api.gosxSubscribeSharedSignal;
    const setSharedSignalValue = api.setSharedSignalValue;

    // Use shared normalizers when present; otherwise keep non-Scene3D shared
    // engines self-contained in the split engines bundle.
    const runtimeApi = window.__gosx_runtime_api || {};
    const normalizeTextLayoutOverflow = runtimeApi.normalizeTextLayoutOverflow || function(value) {
      const mode = typeof value === "string" ? value.trim().toLowerCase() : "";
      return mode === "ellipsis" ? "ellipsis" : "clip";
    };
    const normalizeSceneCameraKind = runtimeApi.normalizeSceneCameraKind || function(value, fallback) {
      const kind = typeof value === "string" ? value.trim().toLowerCase() : "";
      if (kind === "orthographic" || kind === "ortho") return "orthographic";
      if (kind === "perspective" || kind === "persp") return "perspective";
      return fallback === "orthographic" ? "orthographic" : "perspective";
    };
    const sceneRenderCamera = runtimeApi.sceneRenderCamera || function(camera, out) {
      const target = out || {
        kind: "perspective",
        x: 0, y: 0, z: 0,
        rotationX: 0, rotationY: 0, rotationZ: 0,
        fov: 0,
        left: 0, right: 0, top: 0, bottom: 0, zoom: 1,
        near: 0, far: 0,
      };
      target.kind = normalizeSceneCameraKind(camera && camera.kind, "perspective");
      target.x = sceneNumber(camera && camera.x, 0);
      target.y = sceneNumber(camera && camera.y, 0);
      target.z = sceneNumber(camera && camera.z, 6);
      target.rotationX = sceneNumber(camera && camera.rotationX, 0);
      target.rotationY = sceneNumber(camera && camera.rotationY, 0);
      target.rotationZ = sceneNumber(camera && camera.rotationZ, 0);
      target.fov = sceneNumber(camera && camera.fov, 75);
      target.left = sceneNumber(camera && camera.left, 0);
      target.right = sceneNumber(camera && camera.right, 0);
      target.top = sceneNumber(camera && camera.top, 0);
      target.bottom = sceneNumber(camera && camera.bottom, 0);
      target.zoom = Math.max(0.0001, sceneNumber(camera && camera.zoom, 1));
      target.near = sceneNumber(camera && camera.near, 0.05);
      target.far = sceneNumber(camera && camera.far, 128);
      return target;
    };
    const sceneLabelClassName = runtimeApi.sceneLabelClassName || function(item) {
      if (!item || typeof item !== "object") return "";
      if (typeof item.className === "string" && item.className.trim()) return item.className.trim();
      if (typeof item.class === "string" && item.class.trim()) return item.class.trim();
      return "";
    };
    const normalizeSceneLabelCollision = runtimeApi.normalizeSceneLabelCollision || function(value) {
      const mode = typeof value === "string" ? value.trim().toLowerCase() : "";
      switch (mode) {
        case "allow":
        case "none":
        case "overlap":
          return "allow";
        default:
          return "avoid";
      }
    };
    const normalizeSceneLabelWhiteSpace = runtimeApi.normalizeSceneLabelWhiteSpace || function(value) {
      const mode = typeof value === "string" ? value.trim().toLowerCase() : "";
      switch (mode) {
        case "pre-wrap":
          return "pre-wrap";
        case "pre":
          return "pre";
        default:
          return "normal";
      }
    };
    const normalizeSceneLabelAlign = runtimeApi.normalizeSceneLabelAlign || function(value) {
      const align = typeof value === "string" ? value.trim().toLowerCase() : "";
      switch (align) {
        case "left":
        case "start":
          return "left";
        case "right":
        case "end":
          return "right";
        default:
          return "center";
      }
    };
    const normalizeSceneHTMLMode = runtimeApi.normalizeSceneHTMLMode || function(value, fallback) {
      const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
      switch (raw) {
        case "texture":
        case "htmltexture":
          return "texture";
        case "dom":
        case "world":
        case "htmldom":
          return "dom";
        default:
          return fallback || "dom";
      }
    };
    const normalizeSceneHTMLPointerEvents = runtimeApi.normalizeSceneHTMLPointerEvents || function(value, fallback) {
      const raw = typeof value === "string" ? value.trim().toLowerCase() : "";
      switch (raw) {
        case "auto":
        case "true":
        case "interactive":
          return "auto";
        case "none":
        case "false":
          return "none";
        default:
          return fallback || "none";
      }
    };
    const clamp01 = runtimeApi.clamp01 || function(value) {
      return Math.max(0, Math.min(1, value));
    };

    // -------------------------------------------------------------------------
    // Engine-surface bytecode hydration (//gosx:engine surface)
    //
    // Post-buildsurface-deletion (gosx PR #16), engine surfaces no longer
    // ship as per-component WASM artifacts. Instead the server emits a
    // <canvas data-gosx-engine-bytecode="/gosx/engines/<name>.<hash>.json">
    // placeholder, and the shared client WASM hosts the unified VM. Each
    // mount fetches the program JSON, hands it to the shared WASM's
    // __gosx_hydrate_engine_surface entry, and bridges DOM events +
    // requestAnimationFrame back into the bridge via the four
    // __gosx_*_engine_surface globals (hydrate / dispatch / tick / dispose).
    // -------------------------------------------------------------------------

    // surfaceInstances tracks live engine-surface instances by mount id:
    //   id -> { canvas, listeners, observer, resizeObserver, raf, disposed }
    const surfaceInstances = new Map();
    let _surfaceIDCounter = 0;

    function nextSurfaceID() {
      return "gosx-engine-surface-" + (++_surfaceIDCounter);
    }

    // modBits packs shift/ctrl/alt/meta into a single byte bitfield.
    function modBits(e) {
      return (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0);
    }

    // _decodeBase64Props decodes engine/surface props: encodeProps
    // base64-encodes the UTF-8 JSON bytes, so atob()'s byte string must go
    // through a UTF-8 decoder rather than be used as text directly (which
    // corrupts non-ASCII values such as "café" into "cafÃ©").
    function _decodeBase64Props(base64) {
      const binary = atob(base64);
      if (typeof TextDecoder !== "function") return binary;
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new TextDecoder("utf-8").decode(bytes);
    }

    // mountEngineSurface mounts a single canvas placeholder that carries
    // a data-gosx-engine-bytecode URL. Fetches the program JSON, calls
    // __gosx_hydrate_engine_surface to run Mount + bind the canvas host
    // receiver, then wires DOM events, rAF, and disposal back into the
    // shared WASM via the bridge globals.
    async function mountEngineSurface(placeholder) {
      const component = placeholder.getAttribute("data-gosx-engine-component") || "";
      const bytecodeURL = placeholder.getAttribute("data-gosx-engine-bytecode") || "";
      const propsB64 = placeholder.getAttribute("data-gosx-engine-props") || "";
      const status = placeholder.getAttribute("data-gosx-engine-status") || "";
      if (!bytecodeURL || status === "missing") {
        paintEngineSurfaceMissing(placeholder, component);
        return;
      }
      const hydrateFn = window.__gosx_hydrate_engine_surface;
      if (typeof hydrateFn !== "function") {
        console.error("[gosx] __gosx_hydrate_engine_surface not available — shared WASM not loaded");
        paintEngineSurfaceMissing(placeholder, component);
        return;
      }

      // Replace placeholder with an actual <canvas> if it isn't one.
      const canvas = _ensureSurfaceCanvas(placeholder);

      const id = nextSurfaceID();
      const instance = { canvas: canvas, listeners: [], observer: null, resizeObserver: null, raf: 0, disposed: false };
      surfaceInstances.set(id, instance);

      // Decode base64 props (the renderer base64-encodes the props JSON
      // so the data-* attribute stays HTML-safe — see
      // engine/surface/surface.go's encodeProps).
      let propsJSON = "{}";
      if (propsB64) {
        try {
          propsJSON = _decodeBase64Props(propsB64);
        } catch (e) {
          console.warn("[gosx] failed to decode props for engine surface " + component + ":", e);
          propsJSON = "{}";
        }
      }

      // Fetch the program JSON. Surface payloads are tiny (~1-100 KB per
      // ADR 0003); a single fetch + arrayBuffer is the simplest path.
      let programData;
      try {
        const resp = await fetch(bytecodeURL);
        if (!resp.ok) {
          throw new Error("HTTP " + resp.status);
        }
        // Pass the raw JSON bytes through to WASM; the bridge decodes via
        // program.DecodeJSON. Using arrayBuffer + Uint8Array keeps the
        // path consistent with the islands hydrate (decodeProgramData).
        const buf = await resp.arrayBuffer();
        programData = new Uint8Array(buf);
      } catch (e) {
        console.error("[gosx] failed to fetch engine surface bytecode " + component + " from " + bytecodeURL + ":", e);
        surfaceInstances.delete(id);
        paintEngineSurfaceMissing(canvas, component);
        return;
      }

      // Page disposal may have run while the fetch was pending: it marked
      // the instance disposed and removed it from surfaceInstances, so a
      // late hydration would create a WASM instance nothing can dispose.
      if (instance.disposed || surfaceInstances.get(id) !== instance) {
        return;
      }

      try {
        const result = hydrateFn(id, component, propsJSON, programData, "json", canvas);
        if (typeof result === "string" && result !== "") {
          console.error("[gosx] hydrate engine surface " + component + " failed: " + result);
          surfaceInstances.delete(id);
          paintEngineSurfaceMissing(canvas, component);
          return;
        }
      } catch (e) {
        console.error("[gosx] hydrate engine surface " + component + " threw:", e);
        surfaceInstances.delete(id);
        paintEngineSurfaceMissing(canvas, component);
        return;
      }

      _bridgeEngineSurfaceEvents(id, canvas, instance);
      _startEngineSurfaceRAF(id, instance);
    }

    function _bridgeEngineSurfaceEvents(id, canvas, instance) {
      function dispatch(kind, payload, payloadStr) {
        if (instance.disposed) return;
        const fn = window.__gosx_dispatch_engine_surface_event;
        if (typeof fn !== "function") return;
        const buf = payload && payload.length > 0 ? new Float64Array(payload) : new Float64Array(0);
        fn(id, kind, buf, payloadStr || "");
      }

      function pointerHandler(kind) {
        return function(e) {
          const rect = canvas.getBoundingClientRect();
          const x = e.clientX - rect.left;
          const y = e.clientY - rect.top;
          dispatch(kind, [x, y, e.button || 0, e.buttons || 0, modBits(e)], "");
        };
      }

      const handlers = [
        ["click",         pointerHandler(1)],
        ["dblclick",      pointerHandler(2)],
        ["pointerdown",   pointerHandler(3)],
        ["pointermove",   pointerHandler(4)],
        ["pointerup",     pointerHandler(5)],
        ["pointercancel", pointerHandler(6)],
        ["wheel", function(e) {
          e.preventDefault();
          const rect = canvas.getBoundingClientRect();
          const x = e.clientX - rect.left;
          const y = e.clientY - rect.top;
          dispatch(7, [x, y, e.deltaX, e.deltaY, modBits(e)], "");
        }],
        ["keydown", function(e) {
          dispatch(8, [modBits(e)], e.key + "\t" + e.code);
        }],
        ["keyup", function(e) {
          dispatch(9, [modBits(e)], e.key + "\t" + e.code);
        }],
      ];

      for (const [evtName, handler] of handlers) {
        canvas.addEventListener(evtName, handler, evtName === "wheel" ? { passive: false } : undefined);
        instance.listeners.push([evtName, handler]);
      }

      if (typeof ResizeObserver === "function") {
        const ro = new ResizeObserver(function() {
          if (instance.disposed) return;
          _initEngineSurfaceCanvasSize(canvas);
          const dpr = window.devicePixelRatio || 1;
          dispatch(10, [canvas.clientWidth, canvas.clientHeight, dpr], "");
        });
        canvas.__gosxResizeObserver = ro;
        ro.observe(canvas);
        instance.resizeObserver = ro;
      }

      if (typeof MutationObserver === "function" && canvas.parentNode) {
        const mo = new MutationObserver(function() {
          if (!document.contains(canvas)) {
            _disposeEngineSurface(id);
          }
        });
        // Observe a stable document ancestor, not just the canvas parent:
        // removing an enclosing wrapper mutates an ancestor's child list,
        // which a parent-only, non-subtree observer never sees.
        const root = typeof document !== "undefined" && document.documentElement ? document.documentElement : canvas.parentNode;
        mo.observe(root, { childList: true, subtree: true });
        instance.observer = mo;
      }
    }

    function _startEngineSurfaceRAF(id, instance) {
      const tickFn = window.__gosx_tick_engine_surface;
      if (typeof tickFn !== "function") return;
      function tick() {
        if (instance.disposed) return;
        try {
          tickFn(id, 1);
        } catch (e) {
          // Surface owns its errors — log once and keep ticking; a buggy
          // surface shouldn't break the rest of the page.
          console.error("[gosx] engine surface tick threw for " + id + ":", e);
        }
        instance.raf = engineFrame(tick);
      }
      instance.raf = engineFrame(tick);
    }

    // _canvasDeclaredSize returns the server-authored width/height — the
    // initial HTML width/height attributes gosx.CanvasBoard (or an engine
    // surface placeholder) renders with, e.g. 1280x720 — captured ONCE,
    // before this module ever overwrites canvas.width/height. It gives the
    // self-recovery fallback below a stable ceiling instead of chasing its
    // own prior writes.
    function _canvasDeclaredSize(canvas) {
      if (canvas.__gosxDeclaredSize) return canvas.__gosxDeclaredSize;
      const wAttr = parseInt(canvas.getAttribute("width") || "0", 10);
      const hAttr = parseInt(canvas.getAttribute("height") || "0", 10);
      const size = {
        width: Number.isFinite(wAttr) && wAttr > 0 ? wAttr : 0,
        height: Number.isFinite(hAttr) && hAttr > 0 ? hAttr : 0,
      };
      canvas.__gosxDeclaredSize = size;
      return size;
    }

    // _measuredCanvasCSSBox resolves the CSS box the canvas's backing store
    // should be sized to. Ordinarily this is just the canvas's own
    // getBoundingClientRect() — the common case where host CSS gives the
    // canvas (or a wrapper it fills via width:100%/height:100%) an explicit,
    // non-degenerate box.
    //
    // FALLBACK (self-referential collapse): a <canvas> is a replaced element,
    // so WITHOUT an explicit CSS size its rendered box equals its OWN
    // width/height CONTENT ATTRIBUTES — the very attributes this function
    // writes. That makes a bare getBoundingClientRect() measurement circular
    // in at least two real scenarios this module must recover from:
    //   1. Hydrating while an ancestor is display:none (e.g. mounted inside a
    //      hidden workbench mode panel) floors the canvas to 1x1. Even after
    //      the ancestor becomes visible again, the canvas now renders at the
    //      1x1 it was JUST set to — a stable fixed point, not a
    //      ResizeObserver failure (the observer fires fine on the reveal; it
    //      just measures a box that can never grow back on its own).
    //   2. Host CSS meant to size the canvas (or an ancestor) never matches —
    //      e.g. an upstream DOM-nesting change breaks a descendant-combinator
    //      selector the host authored against an older structure — leaving
    //      the exact same self-reference.
    // Recover by walking up the ancestor chain (bounded) for the element
    // reporting the LARGEST real (>1 CSS px both axes) box and using that
    // instead, capped at the board's own declared size so a still-degenerate
    // or unbounded ancestor chain never balloons the canvas past what it was
    // authored for.
    function _measuredCanvasCSSBox(canvas) {
      const rect = canvas.getBoundingClientRect();
      if (rect.width > 1 && rect.height > 1) {
        return { width: rect.width, height: rect.height, source: canvas };
      }
      const declared = _canvasDeclaredSize(canvas);
      let bestEl = null;
      let bestW = 0;
      let bestH = 0;
      let bestArea = 0;
      let el = canvas.parentElement;
      let hops = 0;
      while (el && hops < 8) {
        const w = el.clientWidth;
        const h = el.clientHeight;
        const area = w * h;
        if (w > 1 && h > 1 && area > bestArea) {
          bestEl = el;
          bestW = w;
          bestH = h;
          bestArea = area;
        }
        el = el.parentElement;
        hops += 1;
      }
      if (bestEl) {
        return {
          width: declared.width > 0 ? Math.min(bestW, declared.width) : bestW,
          height: declared.height > 0 ? Math.min(bestH, declared.height) : bestH,
          source: bestEl,
        };
      }
      return { width: rect.width, height: rect.height, source: canvas };
    }

    function _initEngineSurfaceCanvasSize(canvas) {
      const dpr = window.devicePixelRatio || 1;
      const box = _measuredCanvasCSSBox(canvas);
      const w = Math.max(1, Math.floor(box.width));
      const h = Math.max(1, Math.floor(box.height));
      if (canvas.width !== w * dpr) canvas.width = w * dpr;
      if (canvas.height !== h * dpr) canvas.height = h * dpr;
      // If sizing fell back to an ancestor (the canvas's own box is still
      // self-referentially collapsed), also observe that ancestor so a LATER
      // layout change there (window resize, rail drag, a host CSS fix)
      // re-triggers this same recovery — the canvas's own box never changes
      // on its own once an unrelated ancestor's resize is the only thing that
      // moved.
      const ro = canvas.__gosxResizeObserver;
      if (ro && box.source !== canvas && canvas.__gosxSizeFallbackAncestor !== box.source) {
        canvas.__gosxSizeFallbackAncestor = box.source;
        // This recovery can run in the canvas's ResizeObserver delivery.
        // Observing a shallower ancestor there leaves undelivered notifications
        // in WebKit. Register it in a later task outside that delivery cycle.
        clearTimeout(canvas.__gosxROTimer);
        const ancestor = box.source;
        canvas.__gosxROTimer = setTimeout(function() {
          canvas.__gosxROTimer = null;
          if (canvas.__gosxResizeObserver !== ro) return;
          try { ro.observe(ancestor); } catch (e) { /* tolerate */ }
        }, 0);
      }
    }

    // _ensureSurfaceCanvas returns the placeholder as a <canvas>, swapping a
    // non-canvas placeholder for a real canvas that carries the same
    // attributes, then sizes it for the device pixel ratio. Shared by the
    // bytecode and surface-kind mount paths.
    function _ensureSurfaceCanvas(placeholder) {
      let canvas = placeholder;
      if (canvas.tagName.toLowerCase() !== "canvas") {
        canvas = document.createElement("canvas");
        for (const attr of Array.from(placeholder.attributes)) {
          canvas.setAttribute(attr.name, attr.value);
        }
        placeholder.parentNode.replaceChild(canvas, placeholder);
      }
      _initEngineSurfaceCanvasSize(canvas);
      return canvas;
    }

    function _disposeEngineSurface(id) {
      const inst = surfaceInstances.get(id);
      if (!inst || inst.disposed) return;
      inst.disposed = true;
      if (inst.raf) {
        cancelEngineFrame(inst.raf);
        inst.raf = 0;
      }
      for (const [evtName, handler] of inst.listeners) {
        inst.canvas.removeEventListener(evtName, handler);
      }
      // Run any extra teardown a surface registered (e.g. the canvas2d marquee
      // path's in-flight document pointer listeners + the overlay element), so a
      // board torn down mid-drag leaves nothing dangling on document.
      if (Array.isArray(inst.extraCleanup)) {
        for (const cleanup of inst.extraCleanup) {
          try { cleanup(); } catch (e) { /* swallow */ }
        }
        inst.extraCleanup.length = 0;
      }
      clearTimeout(inst.canvas.__gosxROTimer);
      inst.canvas.__gosxROTimer = null;
      inst.canvas.__gosxResizeObserver = null;
      if (inst.resizeObserver && typeof inst.resizeObserver.disconnect === "function") {
        inst.resizeObserver.disconnect();
      }
      if (inst.observer && typeof inst.observer.disconnect === "function") {
        inst.observer.disconnect();
      }
      // canvas2d boards routed to the 16a WebGPU renderer own a GPU renderer + a
      // DOM label overlay (set by _startCanvasSurfaceWebGPURAF). Release both; a
      // no-op for painter-path boards (webgpuRenderer is null).
      if (inst.webgpuRenderer) {
        _disposeCanvasWebGPURenderer(inst, inst.webgpuRenderer, inst.canvas);
      }
      if (inst.canvasHTMLHost) {
        const htmlDispose = typeof window !== "undefined" ? window.__gosx_canvas_board_html_dispose : null;
        if (typeof htmlDispose === "function") {
          try { htmlDispose(inst.canvasHTMLHost); } catch (e) { /* tolerate */ }
        }
        inst.canvasHTMLHost = null;
      }
      // Tear down the matching WASM-side instance. canvas2d boards live in the
      // CanvasBoardAdapter map (__gosx_dispose_canvas); every other surface
      // kind (and the bytecode path) lives in the engine-surface map
      // (__gosx_dispose_engine_surface). Both globals are no-ops for ids they
      // don't own, so calling the wrong one is harmless — but routing by kind
      // keeps the teardown precise.
      const disposeName = inst.kind === "canvas2d"
        ? "__gosx_dispose_canvas"
        : "__gosx_dispose_engine_surface";
      const fn = window[disposeName];
      if (typeof fn === "function") {
        try { fn(id); } catch (e) { /* swallow */ }
      }
      surfaceInstances.delete(id);
    }

    function paintEngineSurfaceMissing(el, name) {
      try {
        if (!el || !el.getContext) return;
        const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 200, height: 80 };
        const w = Math.max(80, Math.floor(rect.width));
        const h = Math.max(40, Math.floor(rect.height));
        if (el.width !== w) el.width = w;
        if (el.height !== h) el.height = h;
        const ctx = el.getContext("2d");
        if (!ctx) return;
        ctx.fillStyle = "rgba(120,100,75,0.08)";
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = "rgba(60,50,40,0.7)";
        ctx.font = "13px -apple-system, system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText("surface unavailable" + (name ? " — " + name : ""), w / 2, h / 2);
      } catch (e) { /* tolerate */ }
    }

    // mountAllEngineSurfaces finds every <canvas data-gosx-engine-bytecode>
    // placeholder on the page and hydrates each one.
    async function mountAllEngineSurfaces() {
      const placeholders = document.querySelectorAll("[data-gosx-engine-bytecode]");
      if (!placeholders.length) return;
      const promises = Array.from(placeholders).map(function(el) {
        return mountEngineSurface(el).catch(function(e) {
          console.error("[gosx] unexpected error mounting engine surface:", e);
        });
      });
      await Promise.all(promises);
    }

    // -------------------------------------------------------------------------
    // Surface-kind hydration (gosx.CanvasBoard and other no-code primitives)
    //
    // Server-rendered surface primitives that carry data-gosx-surface-kind but
    // NO data-gosx-engine-bytecode ship a self-describing canvas with their
    // state inlined in data-gosx-engine-props — there is no separate program
    // artifact to fetch (a static CanvasBoard is a no-code primitive). They are
    // dispatched through the UNIFIED Phase 1d entry __gosx_hydrate(surfaceKind,
    // id, componentName, propsJSON, programData, format) instead of the
    // bytecode-specific __gosx_hydrate_engine_surface. The discovery query
    // explicitly excludes [data-gosx-engine-bytecode] so the two paths never
    // double-mount the same element.
    // -------------------------------------------------------------------------

    // decodeSurfaceProps resolves the data-gosx-engine-props attribute to a JSON
    // string. gosx.CanvasBoard emits raw (HTML-escaped) JSON, which the browser
    // un-escapes when read via getAttribute, so the attribute value parses as
    // JSON directly. The engine/surface Renderer.Mount path base64-encodes the
    // same attribute (see engine/surface/surface.go encodeProps); to stay
    // tolerant of both encodings we try the value as JSON first, then fall back
    // to base64-decode. Anything unparseable degrades to "{}".
    function decodeSurfaceProps(raw, component) {
      if (!raw) return "{}";
      try {
        JSON.parse(raw);
        return raw;
      } catch (e) {
        // not raw JSON — try base64.
      }
      try {
        const decoded = _decodeBase64Props(raw);
        JSON.parse(decoded);
        return decoded;
      } catch (e) {
        console.warn("[gosx] failed to decode props for surface " + (component || "") + ":", e);
        return "{}";
      }
    }

    // mountSurfaceKind hydrates a single data-gosx-surface-kind placeholder via
    // the unified __gosx_hydrate dispatcher. It reuses the same canvas
    // preparation, event bridging, and teardown observers as the bytecode path
    // (mountEngineSurface) — only the discovery and the hydrate-call arguments
    // differ. A static board carries no program, so a valid-empty "{}" program
    // (format "json") is passed; the canvas2d bridge tolerates empty programs
    // (see client/bridge/bridge_canvasboard_full.go DecodeCanvasBoardProgram).
    async function mountSurfaceKind(placeholder) {
      const surfaceKind = placeholder.getAttribute("data-gosx-surface-kind") || "";
      const component = placeholder.getAttribute("data-gosx-engine-component") || "";
      const status = placeholder.getAttribute("data-gosx-engine-status") || "";
      if (!surfaceKind || status === "missing" || surfaceKind === "scene3d") {
        paintEngineSurfaceMissing(placeholder, component);
        return;
      }
      const hydrateFn = window.__gosx_hydrate;
      if (typeof hydrateFn !== "function") {
        console.error("[gosx] __gosx_hydrate not available — shared WASM not loaded");
        paintEngineSurfaceMissing(placeholder, component);
        return;
      }

      // Replace placeholder with an actual <canvas> if it isn't one (mirrors
      // mountEngineSurface so the shared sizing/event helpers apply uniformly).
      const canvas = _ensureSurfaceCanvas(placeholder);

      const id = nextSurfaceID();
      const instance = { canvas: canvas, listeners: [], observer: null, resizeObserver: null, raf: 0, disposed: false };
      surfaceInstances.set(id, instance);

      const propsJSON = decodeSurfaceProps(placeholder.getAttribute("data-gosx-engine-props") || "", component);

      // No-code primitives ship no program artifact; pass a valid-empty program.
      try {
        const result = hydrateFn(surfaceKind, id, component, propsJSON, "{}", "json");
        if (typeof result === "string" && result !== "") {
          console.error("[gosx] hydrate surface " + component + " (" + surfaceKind + ") failed: " + result);
          surfaceInstances.delete(id);
          paintEngineSurfaceMissing(canvas, component);
          return;
        }
      } catch (e) {
        console.error("[gosx] hydrate surface " + component + " (" + surfaceKind + ") threw:", e);
        surfaceInstances.delete(id);
        paintEngineSurfaceMissing(canvas, component);
        return;
      }

      // canvas2d boards own a distinct input + paint path: their pointer/
      // wheel/click events route through __gosx_canvas_event (camera pan/zoom
      // + pick), NOT the engine-surface dispatcher, and they paint through the
      // bundle-driven render loop below (tick → render → paintCanvasBundle on
      // the 2D context). Every OTHER surface kind — and the bytecode/GPU
      // engine-surface path — keeps the engine-surface DOM bridging (its
      // dispatch/tick globals are no-ops for ids the engine-surface map does
      // not own, so the wiring is harmless there) and owns its own GPU draw
      // loop (engine_surface_full.go).
      if (surfaceKind === "canvas2d") {
        instance.kind = "canvas2d";
        // Expose the WASM-side board id on the element so external callers
        // (tooling, e2e harnesses) can address this board's __gosx_render_canvas
        // / __gosx_canvas_event without reaching into the closure-scoped
        // surfaceInstances map. Read-only handle; nothing in the runtime keys
        // off it.
        try { canvas.setAttribute("data-gosx-surface-id", id); } catch (e) { /* tolerate */ }
        // Input (pan/zoom/pick/marquee/nav) is backend-INDEPENDENT: it routes
        // through __gosx_canvas_event regardless of which path paints. Wire it
        // BEFORE choosing a paint backend so picking works identically on both.
        _bridgeCanvasBoardEvents(id, canvas, instance);
        // Backend routing (M1 slice 4): a canvas2d surface opts into the 16a
        // WebGPU renderer via data-gosx-canvas-backend="webgpu" (read once, at
        // hydration). window.__gosx_canvas_board_webgpu === true forces it on
        // for experiments (a documented dev override, also read only here).
        // Anything else keeps the default 26b1 2D-context painter. The routed
        // path probes WebGPU + the 16a factory and falls back to the painter on
        // ANY failure, so the surface always works — the flag only chooses which
        // path runs when the GPU path is genuinely available.
        if (_canvasSurfaceWantsWebGPU(canvas)) {
          _startCanvasSurfaceWebGPURAF(id, canvas, instance);
        } else {
          _startCanvasSurfaceRAF(id, canvas, instance);
        }
      } else {
        _bridgeEngineSurfaceEvents(id, canvas, instance);
      }
    }

    // _startCanvasSurfaceRAF drives the canvas2d paint loop for a hydrated
    // gosx.CanvasBoard. Each frame it (cheaply) reconciles the board via
    // __gosx_tick_canvas, fetches the RenderBundle JSON via __gosx_render_canvas
    // at the canvas's CSS size, parses it, and replays it onto the 2D context
    // through the shared painter (window.__gosx_paint_canvas_bundle, installed
    // by bootstrap-src/26b1-canvas2d-painter.ts). The backing store is sized
    // for the device pixel ratio (via _ensureSurfaceCanvas / the ResizeObserver),
    // and the context is pre-scaled by dpr so the painter can work in CSS pixels.
    function _startCanvasSurfaceRAF(id, canvas, instance) {
      const renderFn = window.__gosx_render_canvas;
      const paintFn = window.__gosx_paint_canvas_bundle;
      if (typeof renderFn !== "function" || typeof paintFn !== "function") {
        // Shared WASM or painter not present — leave the placeholder as-is.
        return;
      }
      const tickFn = window.__gosx_tick_canvas;
      let ctx = null;
      try {
        ctx = canvas.getContext("2d");
      } catch (e) {
        ctx = null;
      }
      if (!ctx) return;
      const htmlSync = typeof window !== "undefined" ? window.__gosx_canvas_board_html_sync : null;
      const host = canvas.parentNode || null;
      if (host && typeof htmlSync === "function") {
        instance.canvasHTMLHost = host;
      }

      function frame() {
        if (instance.disposed) return;
        const dpr = window.devicePixelRatio || 1;
        // CSS (logical) size the OrthoCamera2D transform centers on. Fall back
        // to the backing-store size divided by dpr when layout is unavailable.
        const cssW = Math.max(1, canvas.clientWidth || Math.floor(canvas.width / dpr) || 1);
        const cssH = Math.max(1, canvas.clientHeight || Math.floor(canvas.height / dpr) || 1);
        try {
          if (typeof tickFn === "function") {
            tickFn(id);
          }
          const json = renderFn(id, cssW, cssH, frame._t || 0);
          frame._t = (frame._t || 0) + 1 / 60;
          if (typeof json === "string" && json !== "" && json[0] !== "e") {
            const bundle = JSON.parse(json);
            // Pre-scale the context so the painter draws in CSS pixels onto a
            // dpr-sized backing store. setTransform resets any prior scale.
            if (typeof ctx.setTransform === "function") {
              ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            }
            paintFn(ctx, bundle, cssW, cssH, dpr);
            if (typeof htmlSync === "function" && host) {
              htmlSync(host, bundle.html || [], bundle.camera, cssW, cssH);
            }
          }
        } catch (e) {
          // A buggy board shouldn't break the rest of the page — log once a
          // frame and keep going. (The render-loop owns its errors, mirroring
          // _startEngineSurfaceRAF.)
          console.error("[gosx] canvas2d paint loop threw for " + id + ":", e);
        }
        instance.raf = engineFrame(frame);
      }
      instance.raf = engineFrame(frame);
    }

    // _canvasSurfaceWantsWebGPU reads the per-surface backend opt-in ONCE, at
    // hydration. data-gosx-canvas-backend="webgpu" on the canvas2d element opts
    // that board into the 16a WebGPU renderer; window.__gosx_canvas_board_webgpu
    // === true is a global dev override (documented; for experiments) that forces
    // it on for every board. Any other attribute value (or its absence) keeps the
    // default 26b1 painter. This only expresses INTENT — _startCanvasSurfaceWebGPURAF
    // still probes the GPU path and falls back to the painter if it isn't usable.
    function _canvasSurfaceWantsWebGPU(canvas) {
      try {
        if (typeof window !== "undefined" && window.__gosx_canvas_board_webgpu === true) {
          return true;
        }
        var attr = canvas && typeof canvas.getAttribute === "function"
          ? canvas.getAttribute("data-gosx-canvas-backend")
          : null;
        return attr === "webgpu";
      } catch (e) {
        return false;
      }
    }

    // _canvasSurfaceWebGPUFactory returns the 16a WebGPU renderer factory
    // (createSceneWebGPURenderer) if the scene3d-webgpu chunk has published its
    // API, else null. The factory lives in the scene3d-webgpu chunk, NOT the
    // engines chunk — there is no lazy-loader reachable from here (20-scene-mount's
    // ensureWebGPUFeatureLoaded is closure-scoped to the scene3d chunk), so the
    // honest contract is: a board that opts into WebGPU requires that chunk to be
    // present (script-tag include); when it is, it has published
    // window.__gosx_scene3d_webgpu_api.createRenderer here. Absent → null → the
    // routed path warns once and falls back to the painter.
    function _canvasSurfaceWebGPUFactory() {
      try {
        var api = typeof window !== "undefined" ? window.__gosx_scene3d_webgpu_api : null;
        if (api && typeof api.createRenderer === "function") {
          return api.createRenderer;
        }
      } catch (e) { /* tolerate */ }
      return null;
    }

    // _canvasSurfaceWebGPUUsable runs the cheap pre-flight the 16a factory itself
    // requires: navigator.gpu present (the 16z probe gate) AND the factory's
    // adapter/device probe already resolved successfully. createSceneWebGPURenderer
    // reuses the 16z-probed device and returns null unless probe.ready — so a
    // board must not try to route until the probe is ready, or it would taint the
    // canvas with a webgpu context that then fails (and a tainted canvas can never
    // fall back to 2d). When __gosx_scene3d_webgpu_probe is unavailable we
    // optimistically allow the attempt (the factory's own null-return still guards
    // it); when it IS available we require ready === true.
    function _canvasSurfaceWebGPUUsable() {
      try {
        if (typeof navigator === "undefined" || !navigator.gpu) {
          return false;
        }
        if (typeof window !== "undefined" && typeof window.__gosx_scene3d_webgpu_probe === "function") {
          var probe = window.__gosx_scene3d_webgpu_probe();
          if (!probe || probe.ready !== true || !probe.device) {
            return false;
          }
        }
        return true;
      } catch (e) {
        return false;
      }
    }

    // _startCanvasSurfaceWebGPURAF is the WebGPU-routed twin of
    // _startCanvasSurfaceRAF: it paints the board through the 16a WebGPU renderer
    // instead of the 2D-context painter, keeping labels/html in DOM overlays. It
    // probes the GPU path up front and, on ANY failure (no navigator.gpu, factory
    // absent, probe not ready, device request rejects, render throws on the first
    // frame), logs ONE console.warn and falls back to _startCanvasSurfaceRAF — the
    // fallback is COMPLETE: the painter loop drives the same id/canvas/instance and
    // the surface behaves identically to the default path.
    //
    // CONTEXT-CREATION ORDER (load-bearing): the 16a factory calls
    // canvas.getContext("webgpu"), and a canvas that has ALREADY had
    // getContext("2d") called on it can never get a webgpu context. So this path
    // must run BEFORE any 2d context is created on the canvas — it is invoked from
    // mountSurfaceKind in place of _startCanvasSurfaceRAF (which is the only place
    // getContext("2d") happens), and it only creates the webgpu context after the
    // probe passes. On fallback it hands the still-clean canvas to the painter.
    function _startCanvasSurfaceWebGPURAF(id, canvas, instance) {
      function fallback(reason, err) {
        // ONE warn, then a COMPLETE fallback to the painter path. The canvas is
        // still clean (no 2d context yet on the routed path's failure points
        // before getContext("webgpu"); if the webgpu context was created and the
        // factory then failed, the factory returned null and we never painted —
        // the painter's getContext("2d") on the already-webgpu canvas would fail,
        // but that only happens on a genuinely broken device and still degrades to
        // the placeholder rather than crashing the page).
        console.warn("[gosx] canvas2d WebGPU backend unavailable for " + id + " (" + reason + "); falling back to the 2D painter." + (err ? " " + err : ""));
        _startCanvasSurfaceRAF(id, canvas, instance);
      }

      var renderFn = window.__gosx_render_canvas;
      var tickFn = window.__gosx_tick_canvas;
      var setBackendFn = window.__gosx_canvas_set_backend;
      var labelsSync = window.__gosx_canvas_board_labels_sync;
      var htmlSync = window.__gosx_canvas_board_html_sync;
      if (typeof renderFn !== "function") {
        // Shared WASM not present — neither path can paint; leave the placeholder.
        return;
      }
      if (!_canvasSurfaceWebGPUUsable()) {
        // The WebGPU probe (async requestAdapter -> requestDevice) resolves a few
        // ticks AFTER WASM-ready synchronously drives mountSurfaceKind into this
        // function, so a one-shot sync check permanently falls back to the painter
        // even on a fully capable GPU. Mirror the Scene3D mount path
        // (20-scene-mount.js: await window.__gosx_scene3d_webgpu_probe_ready())
        // and await the probe ONCE before giving up. Guard with a canvas expando
        // so we re-enter at most once (terminates: a resolved-not-ready probe
        // re-enters, fails _canvasSurfaceWebGPUUsable, and falls back cleanly).
        if (typeof navigator !== "undefined" && navigator.gpu &&
            !canvas.__gosxWebgpuProbeAwaited &&
            typeof window !== "undefined" &&
            typeof window.__gosx_scene3d_webgpu_probe_ready === "function") {
          canvas.__gosxWebgpuProbeAwaited = true;
          Promise.resolve(window.__gosx_scene3d_webgpu_probe_ready()).then(function() {
            _startCanvasSurfaceWebGPURAF(id, canvas, instance);
          }, function() {
            fallback("navigator.gpu / probe not ready");
          });
          return;
        }
        fallback("navigator.gpu / probe not ready");
        return;
      }
      var createRenderer = _canvasSurfaceWebGPUFactory();
      if (!createRenderer) {
        fallback("scene3d-webgpu chunk / factory not loaded");
        return;
      }

      // Size the backing store for the device pixel ratio BEFORE creating the
      // renderer: 16a sizes its render targets from canvas.width/height (the
      // backing store), not a viewport argument — the 2D path's setTransform(dpr)
      // trick does not apply here. The viewport passed to render() stays in CSS
      // px (for the OrthoCamera2D screen math), and the backing store carries the
      // dpr scale. _initEngineSurfaceCanvasSize already sets width/height = CSS×dpr.
      _initEngineSurfaceCanvasSize(canvas);

      var renderer = null;
      try {
        // createSceneWebGPURenderer(canvas, options) calls getContext("webgpu")
        // internally (only after its own probe passes) and binds the renderer to
        // this canvas. Returns null if anything fails — handled below as a
        // fallback (the canvas may be webgpu-tainted at that point, so the painter
        // fallback is best-effort; in practice the factory only fails here on a
        // device that the up-front probe already cleared, so this is rare).
        renderer = createRenderer(canvas, {});
      } catch (e) {
        fallback("factory threw", e && e.message ? e.message : String(e));
        return;
      }
      if (!renderer || typeof renderer.render !== "function") {
        fallback("factory returned no renderer");
        return;
      }

      // Tell the WASM board to emit GPU geometry (boardgpu.AttachBoardGPUGeometry)
      // in every subsequent __gosx_render_canvas frame. Without this the bundle is
      // the painter display list (Objects only, no World* buffers) and 16a would
      // draw nothing. A failure here is non-fatal to the page but means the GPU
      // path can't work, so fall back.
      if (typeof setBackendFn === "function") {
        try {
          var setErr = setBackendFn(id, "webgpu");
          if (typeof setErr === "string" && setErr !== "") {
            fallback("set-backend failed: " + setErr);
            _disposeCanvasWebGPURenderer(instance, renderer, canvas);
            return;
          }
        } catch (e) {
          fallback("set-backend threw", e && e.message ? e.message : String(e));
          _disposeCanvasWebGPURenderer(instance, renderer, canvas);
          return;
        }
      } else {
        fallback("__gosx_canvas_set_backend missing");
        _disposeCanvasWebGPURenderer(instance, renderer, canvas);
        return;
      }

      // host is the canvas's PARENT element — the overlay layers cover it (the
      // label layer positions real DOM <span>s over the GPU canvas so text keeps
      // subpixel rendering; the HTML layer mounts editable DOM entries). 26b2
      // installs the sync helpers.
      var host = canvas.parentNode || null;
      // Stash the renderer + host on the instance so _disposeEngineSurface tears
      // them down alongside the WASM board and the DOM overlay.
      instance.webgpuRenderer = renderer;
      instance.webgpuHost = host;

      // Skip-frame contract: identical JSON AND identical viewport → skip.
      // A pan/zoom/edit mutates the camera → the JSON differs → a full frame
      // runs. A pure resize does NOT change the JSON: OrthoCamera2D serialises
      // only {mode,x,y,z,near,far} — width/height are intentionally discarded
      // (render/bundle/ortho_camera_2d.go:44-45: `_ = width; _ = height`), and
      // the resize event (kind 10) is not an adapter mutation. So the skip key
      // must include the viewport (cssW, cssH, dpr); resize must re-render so
      // _initEngineSurfaceCanvasSize (swapchain resync), renderer.render, and
      // label sync all run for the new dimensions.
      var prevJSON = null;
      var prevW = 0;
      var prevH = 0;
      var prevDpr = 0;
      var t = 0;
      function frame() {
        if (instance.disposed) return;
        var dpr = window.devicePixelRatio || 1;
        var cssW = Math.max(1, canvas.clientWidth || Math.floor(canvas.width / dpr) || 1);
        var cssH = Math.max(1, canvas.clientHeight || Math.floor(canvas.height / dpr) || 1);
        try {
          if (typeof tickFn === "function") {
            tickFn(id);
          }
          var json = renderFn(id, cssW, cssH, t);
          t += 1 / 60;
          if (typeof json === "string" && json !== "" && json[0] !== "e") {
            // Idle-board fast path: identical JSON AND identical viewport →
            // no parse, no render, no label sync. (json[0] !== "e" filters
            // the bridge's "error: …" strings, matching the painter loop's
            // guard.) Viewport is part of the skip key because the camera
            // JSON carries no width/height (see contract above).
            if (json !== prevJSON || cssW !== prevW || cssH !== prevH || dpr !== prevDpr) {
              prevJSON = json;
              prevW = cssW;
              prevH = cssH;
              prevDpr = dpr;
              var bundle = JSON.parse(json);
              // 16a sizes from the canvas backing store; the viewport carries the
              // CSS-px logical size for the OrthoCamera2D screen transform. Keep
              // the backing store in sync with the current dpr/layout each frame.
              _initEngineSurfaceCanvasSize(canvas);
              renderer.render(bundle, { width: cssW, height: cssH });
              // Labels ride a DOM overlay on the host, transformed with the same
              // OrthoCamera2D math (camera = {mode,x:panX,y:panY,z:zoom}).
              if (typeof labelsSync === "function" && host) {
                labelsSync(host, bundle.labels || [], bundle.camera, cssW, cssH);
              }
              if (typeof htmlSync === "function" && host) {
                htmlSync(host, bundle.html || [], bundle.camera, cssW, cssH);
              }
            }
          }
        } catch (e) {
          // A buggy board shouldn't break the rest of the page — log once a frame
          // and keep going (mirrors the painter loop). NOT a backend fallback: by
          // here the GPU path is live; a transient render error is not a reason to
          // tear down and re-mount on the painter.
          console.error("[gosx] canvas2d WebGPU paint loop threw for " + id + ":", e);
        }
        instance.raf = engineFrame(frame);
      }
      instance.raf = engineFrame(frame);
    }

    // _disposeCanvasWebGPURenderer disposes a 16a renderer + its DOM overlays for
    // a canvas2d board. Shared by the routed-path setup's failure unwind and
    // _disposeEngineSurface's teardown so both release the GPU resources and the
    // overlays exactly once. Idempotent and tolerant of partial state.
    function _disposeCanvasWebGPURenderer(instance, renderer, canvas) {
      var r = renderer || (instance && instance.webgpuRenderer) || null;
      if (r && typeof r.dispose === "function") {
        try { r.dispose(); } catch (e) { /* tolerate */ }
      }
      var host = (instance && instance.webgpuHost) || (canvas && canvas.parentNode) || null;
      var labelsDispose = typeof window !== "undefined" ? window.__gosx_canvas_board_labels_dispose : null;
      if (typeof labelsDispose === "function" && host) {
        try { labelsDispose(host); } catch (e) { /* tolerate */ }
      }
      var htmlDispose = typeof window !== "undefined" ? window.__gosx_canvas_board_html_dispose : null;
      if (typeof htmlDispose === "function" && host) {
        try { htmlDispose(host); } catch (e) { /* tolerate */ }
      }
      if (instance) {
        instance.webgpuRenderer = null;
        instance.webgpuHost = null;
      }
    }

    // Canvas2D interaction event kinds — must match bridge.CanvasBoardEventKind
    // (client/bridge/bridge_canvasboard_event_full.go). The integers cross the
    // JS↔WASM boundary as __gosx_canvas_event's second argument.
    const CANVAS_EVENT_PAN = 1;
    const CANVAS_EVENT_ZOOM = 2;
    const CANVAS_EVENT_PICK = 3;
    const CANVAS_EVENT_MARQUEE = 4;
    const CANVAS_EVENT_NAV = 5;

    // Arrow-key direction codes — must match bridge.CanvasNavDirection
    // (client/bridge/bridge_canvasboard_event_full.go). Sent as the single float
    // in a CANVAS_EVENT_NAV payload.
    const CANVAS_NAV_UP = 0;
    const CANVAS_NAV_DOWN = 1;
    const CANVAS_NAV_LEFT = 2;
    const CANVAS_NAV_RIGHT = 3;

    // Sub-threshold pointer travel (CSS px) below which a press→release counts
    // as a click (→ pick) rather than a drag (→ pan). Matches the Figma-style
    // "a tiny wobble during a click is still a click" affordance.
    const CANVAS_CLICK_SLOP = 4;

    // _bridgeCanvasBoardEvents wires a canvas2d board's pointer/wheel input into
    // the WASM camera + pick path via window.__gosx_canvas_event(id, kind, …):
    // drag-to-pan, wheel-to-zoom (toward cursor), click-to-pick (press+release
    // under the slop). It also installs the SAME resize + MutationObserver
    // teardown observers the engine-surface path uses, so _disposeEngineSurface
    // cleans a canvas2d board up identically. Coordinates are CSS-logical pixels
    // (clientX/Y minus the canvas rect), matching the OrthoCamera2D transform.
    function _bridgeCanvasBoardEvents(id, canvas, instance) {
      function emit(kind, floats) {
        if (instance.disposed) return;
        const fn = window.__gosx_canvas_event;
        if (typeof fn !== "function") return;
        try {
          fn(id, kind, new Float64Array(floats), "");
        } catch (e) {
          console.error("[gosx] __gosx_canvas_event threw for " + id + ":", e);
        }
      }

      function cssSize() {
        const dpr = window.devicePixelRatio || 1;
        const w = Math.max(1, canvas.clientWidth || Math.floor(canvas.width / dpr) || 1);
        const h = Math.max(1, canvas.clientHeight || Math.floor(canvas.height / dpr) || 1);
        return { w: w, h: h };
      }

      // Drag state: active pointer, last point we panned from (delta source),
      // press origin, and whether travel crossed the slop (a drag suppresses
      // the click→pick on release).
      let activePointer = null;
      let lastX = 0;
      let lastY = 0;
      let pressX = 0;
      let pressY = 0;
      let dragged = false;
      // Marquee state: when a shift+left-drag begins on the canvas, marqueeing is
      // true and pointer travel grows a screen-space overlay rect instead of
      // panning. On release the rect is sent as a CANVAS_EVENT_MARQUEE. Matches
      // the DOM board's startMarquee (sitemapruntime/island_runtime.js): plain
      // left-drag pans, shift+left-drag marquee-selects.
      let marqueeing = false;
      let marqueeViewport = null;
      function restoreMarqueeViewport() {
        if (marqueeViewport && !instance.disposed) window.scrollTo(...marqueeViewport);
      }

      function localPoint(e) {
        const rect = canvas.getBoundingClientRect();
        return { x: e.clientX - rect.left, y: e.clientY - rect.top };
      }

      // Keep the overlay mounted so dragging does not change the board's tree.
      const marqueeOverlay = document.createElement("div");
      marqueeOverlay.setAttribute("data-gosx-canvas-marquee", "true");
      marqueeOverlay.style.cssText = "position:absolute;pointer-events:none;display:none;z-index:2;border:1px solid rgba(120,170,255,0.9);background:rgba(120,170,255,0.15)";
      (canvas.parentNode || document.body).appendChild(marqueeOverlay);
      function clearMarqueeOverlay() {
        marqueeOverlay.style.display = "none";
      }
      if (!Array.isArray(instance.extraCleanup)) instance.extraCleanup = [];
      instance.extraCleanup.push(() => marqueeOverlay.remove());

      // Draw the overlay from the press origin to the current local point,
      // positioned relative to the canvas's offset within its positioned parent.
      function drawMarquee(curX, curY) {
        const s = marqueeOverlay.style;
        s.display = "block";
        s.left = (canvas.offsetLeft + Math.min(pressX, curX)) + "px";
        s.top = (canvas.offsetTop + Math.min(pressY, curY)) + "px";
        s.width = Math.abs(curX - pressX) + "px";
        s.height = Math.abs(curY - pressY) + "px";
        // WebKit can scroll the focused canvas when its overlay changes.
        window.requestAnimationFrame(restoreMarqueeViewport);
      }

      const onPointerDown = function(e) {
        // Primary button / touch / pen only — let middle/right pass through.
        if (e.button !== undefined && e.button !== 0) return;
        const p = localPoint(e);
        activePointer = e.pointerId !== undefined ? e.pointerId : 0;
        lastX = p.x;
        lastY = p.y;
        pressX = p.x;
        pressY = p.y;
        dragged = false;
        // Shift+left-drag = marquee multi-select; plain left-drag = pan. (The
        // DOM board uses the same shift gate.)
        marqueeing = !!e.shiftKey;
        marqueeViewport = marqueeing ? [window.scrollX, window.scrollY] : null;
        // Focus the canvas so arrow-key navigation (keydown below) applies to the
        // board surface, matching a click-to-focus affordance.
        try { if (typeof canvas.focus === "function") canvas.focus({ preventScroll: true }); } catch (err) { /* tolerate */ }
        if (typeof canvas.setPointerCapture === "function" && e.pointerId !== undefined) {
          try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* tolerate */ }
        }
        if (marqueeing && e.preventDefault) e.preventDefault();
      };

      const onPointerMove = function(e) {
        if (activePointer === null) return;
        if (e.pointerId !== undefined && e.pointerId !== activePointer) return;
        const p = localPoint(e);
        const dx = p.x - lastX;
        const dy = p.y - lastY;
        if (dx === 0 && dy === 0) return;
        if (Math.abs(p.x - pressX) > CANVAS_CLICK_SLOP || Math.abs(p.y - pressY) > CANVAS_CLICK_SLOP) {
          dragged = true;
        }
        lastX = p.x;
        lastY = p.y;
        if (marqueeing) {
          // Grow the overlay; do NOT pan while marqueeing.
          drawMarquee(p.x, p.y);
          return;
        }
        // pan payload: [dxScreen, dyScreen, _, _]
        emit(CANVAS_EVENT_PAN, [dx, dy, 0, 0]);
      };

      const onPointerUp = function(e) {
        if (activePointer === null) return;
        if (e.pointerId !== undefined && e.pointerId !== activePointer) return;
        restoreMarqueeViewport();
        const p = localPoint(e);
        const wasDrag = dragged;
        const wasMarquee = marqueeing;
        activePointer = null;
        marqueeing = false;
        if (typeof canvas.releasePointerCapture === "function" && e.pointerId !== undefined) {
          try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* tolerate */ }
        }
        if (wasMarquee) {
          // End the marquee: send the screen rect (press origin → release point)
          // as [x0, y0, x1, y1, cssW, cssH]. A sub-slop shift-click (no real
          // travel) is treated as an empty marquee — the bridge clears the
          // multi-selection, matching the DOM board's "moved" gate.
          clearMarqueeOverlay();
          restoreMarqueeViewport();
          marqueeViewport = null;
          const sz = cssSize();
          if (wasDrag) {
            emit(CANVAS_EVENT_MARQUEE, [pressX, pressY, p.x, p.y, sz.w, sz.h]);
          } else {
            emit(CANVAS_EVENT_MARQUEE, [0, 0, 0, 0, sz.w, sz.h]);
          }
          return;
        }
        // Sub-slop press+release = a click → pick. A real drag already panned.
        if (!wasDrag) {
          const sz = cssSize();
          emit(CANVAS_EVENT_PICK, [p.x, p.y, sz.w, sz.h]);
        }
      };

      const onPointerCancel = function(e) {
        if (e.pointerId !== undefined && e.pointerId !== activePointer) return;
        activePointer = null;
        dragged = false;
        marqueeing = false;
        marqueeViewport = null;
        clearMarqueeOverlay();
      };

      const onWheel = function(e) {
        e.preventDefault();
        const p = localPoint(e);
        const sz = cssSize();
        // deltaY < 0 (wheel up) zooms IN. A multiplicative factor keeps zoom
        // uniform across scales; the small exponent stops a notch over-shooting.
        let dy = e.deltaY;
        if (e.deltaMode === 1) dy *= 16; // lines
        else if (e.deltaMode === 2) dy *= sz.h; // pages
        const factor = Math.exp(-dy * 0.0015);
        // zoom payload: [factor, cursorX, cursorY, cssW, cssH]
        emit(CANVAS_EVENT_ZOOM, [factor, p.x, p.y, sz.w, sz.h]);
      };

      // navCodeForKey maps an arrow KeyboardEvent.key to the wire direction code,
      // or -1 when the key is not an arrow. Mirrors the DOM board's isArrowKey +
      // navigateNodes (sitemapruntime/island_runtime.js).
      function navCodeForKey(key) {
        switch (key) {
          case "ArrowUp": return CANVAS_NAV_UP;
          case "ArrowDown": return CANVAS_NAV_DOWN;
          case "ArrowLeft": return CANVAS_NAV_LEFT;
          case "ArrowRight": return CANVAS_NAV_RIGHT;
          default: return -1;
        }
      }

      // onKeydown handles spatial arrow-key navigation and Escape-to-clear when
      // the canvas board has focus. Arrow keys send a CANVAS_EVENT_NAV (the
      // bridge walks the selection to the spatial neighbor); Escape sends an
      // empty CANVAS_EVENT_MARQUEE (clears the multi-selection). Both apply only
      // to the board surface — a focused form field is never hijacked.
      const onKeydown = function(e) {
        const target = e.target;
        if (target && typeof target.matches === "function" && target.matches("input, textarea, select")) return;
        const navCode = navCodeForKey(e.key);
        if (navCode >= 0) {
          if (e.preventDefault) e.preventDefault();
          emit(CANVAS_EVENT_NAV, [navCode]);
          return;
        }
        if (e.key === "Escape") {
          if (e.preventDefault) e.preventDefault();
          const sz = cssSize();
          // Zero-area marquee = clear the multi-selection.
          emit(CANVAS_EVENT_MARQUEE, [0, 0, 0, 0, sz.w, sz.h]);
        }
      };

      const handlers = [
        ["pointerdown", onPointerDown],
        ["pointermove", onPointerMove],
        ["pointerup", onPointerUp],
        ["pointercancel", onPointerCancel],
        ["wheel", onWheel],
        ["keydown", onKeydown],
      ];
      for (const [evtName, handler] of handlers) {
        canvas.addEventListener(evtName, handler, evtName === "wheel" ? { passive: false } : undefined);
        instance.listeners.push([evtName, handler]);
      }
      // touch-action:none lets pointer events drive pan/zoom without the
      // browser hijacking the gesture for native scroll/zoom.
      try { canvas.style.touchAction = "none"; } catch (e) { /* tolerate */ }
      // Make the canvas keyboard-focusable so arrow-key navigation reaches it
      // (a non-focusable <canvas> never receives keydown). tabindex=0 puts it in
      // the natural tab order; the DOM board's keydown lives on its root, so the
      // two boards never both consume the same key (only the focused one does).
      try {
        if (!canvas.hasAttribute("tabindex")) canvas.setAttribute("tabindex", "0");
        canvas.style.outline = "none"; // selection feedback is the painted highlight, not a focus ring
      } catch (e) { /* tolerate */ }

      // Resize + teardown observers — identical contract to the engine-surface
      // path so _disposeEngineSurface cleans canvas2d boards up the same way.
      if (typeof ResizeObserver === "function") {
        const ro = new ResizeObserver(function() {
          if (instance.disposed) return;
          _initEngineSurfaceCanvasSize(canvas);
        });
        canvas.__gosxResizeObserver = ro;
        ro.observe(canvas);
        instance.resizeObserver = ro;
      }
      if (typeof MutationObserver === "function" && canvas.parentNode) {
        const mo = new MutationObserver(function() {
          if (!document.contains(canvas)) {
            _disposeEngineSurface(id);
          }
        });
        // Observe a stable document ancestor, not just the canvas parent:
        // removing an enclosing wrapper mutates an ancestor's child list,
        // which a parent-only, non-subtree observer never sees.
        const root = typeof document !== "undefined" && document.documentElement ? document.documentElement : canvas.parentNode;
        mo.observe(root, { childList: true, subtree: true });
        instance.observer = mo;
      }
    }

    // mountAllSurfaceKinds finds every server-rendered surface primitive that
    // carries data-gosx-surface-kind but NOT data-gosx-engine-bytecode (the
    // latter has its own mount path) and hydrates each one.
    async function mountAllSurfaceKinds() {
      const placeholders = document.querySelectorAll("[data-gosx-surface-kind]:not([data-gosx-engine-bytecode])");
      if (!placeholders.length) return;
      const promises = Array.from(placeholders).map(function(el) {
        return mountSurfaceKind(el).catch(function(e) {
          console.error("[gosx] unexpected error mounting surface-kind placeholder:", e);
        });
      });
      await Promise.all(promises);
    }
