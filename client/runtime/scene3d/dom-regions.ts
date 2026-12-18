// dom-regions.ts — Scene3D DOM-region overlay host.
// @ts-check

/**
 * @typedef {object} GoSXSceneDOMRegionConfig
 * @property {string} name
 * @property {string} selector
 * @property {number} max
 * @property {object} uniforms
 */

(function() {
  "use strict";

  var SCENE_DOM_REGION_MAX = 16;
  var SCENE_DOM_REGION_DEFAULT_MAX = 8;
  var SCENE3D_DEFAULT_CAMERA_PROPS: Array<[string, string]> = [
    ["--scene-cam-x", "x"],
    ["--scene-cam-y", "y"],
    ["--scene-cam-z", "z"],
    ["--scene-cam-fov", "fov"],
    ["--scene-cam-near", "near"],
    ["--scene-cam-far", "far"],
    ["--scene-cam-rot-x", "rotationX"],
    ["--scene-cam-rot-y", "rotationY"],
    ["--scene-cam-rot-z", "rotationZ"],
    ["--scene-cam-target-x", "targetX"],
    ["--scene-cam-target-y", "targetY"],
    ["--scene-cam-target-z", "targetZ"],
  ];
  var SCENE3D_DEFAULT_LIGHTING_PROPS: Array<[string, string]> = [
    ["--scene-ambient-color", "ambientColor"],
    ["--scene-ambient-intensity", "ambientIntensity"],
    ["--scene-sky-color", "skyColor"],
    ["--scene-sky-intensity", "skyIntensity"],
    ["--scene-ground-color", "groundColor"],
    ["--scene-ground-intensity", "groundIntensity"],
    ["--scene-fog-color", "fogColor"],
    ["--scene-fog-density", "fogDensity"],
    ["--scene-exposure", "exposure"],
    ["--scene-sun-color", "sunColor"],
    ["--scene-sun-intensity", "sunIntensity"],
    ["--scene-sun-dir", "sunDirection"],
    ["--scene-light-color", "lightColor"],
    ["--scene-light-intensity", "lightIntensity"],
  ];

  function sceneDOMRegionNumber(value: any, fallback: any) {
    var n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function sceneDOMRegionMax(value: any) {
    var n = Math.floor(sceneDOMRegionNumber(value, SCENE_DOM_REGION_DEFAULT_MAX));
    if (n <= 0) n = SCENE_DOM_REGION_DEFAULT_MAX;
    return Math.max(1, Math.min(SCENE_DOM_REGION_MAX, n));
  }

  function sceneDOMRegionUniformName(value: any, fallback: any) {
    var name = typeof value === "string" ? value.trim() : "";
    if (!name) return fallback;
    for (var i = 0; i < name.length; i += 1) {
      if (!/[A-Za-z0-9_[\].]/.test(name.charAt(i))) return fallback;
    }
    return name;
  }

  function sceneDOMRegionUniformPattern(value: any, fallback: any) {
    var pattern = typeof value === "string" ? value.trim() : "";
    if (!pattern) return fallback;
    if ((pattern.match(/%d/g) || []).length !== 1) return fallback;
    for (var i = 0; i < pattern.length; i += 1) {
      var c = pattern.charAt(i);
      if (c === "%") {
        if (pattern.charAt(i + 1) !== "d") return fallback;
        i += 1;
        continue;
      }
      if (!/[A-Za-z0-9_[\].]/.test(c)) return fallback;
    }
    return pattern;
  }

  function sceneDOMRegionFormat(pattern: any, index: any) {
    return pattern.replace("%d", String(index));
  }

  function sceneCustomPostDOMRegionsConfig(effect: any) {
    var raw = effect && effect.domRegions && typeof effect.domRegions === "object" ? effect.domRegions : null;
    var selector = raw && typeof raw.selector === "string" ? raw.selector.trim() : "";
    if (!selector || !effect || typeof effect.name !== "string" || !effect.name.trim()) return null;
    var uniforms = raw.uniforms && typeof raw.uniforms === "object" ? raw.uniforms : {};
    var bounds = sceneDOMRegionBoundsConfig(raw.bounds);
    return {
      name: effect.name.trim(),
      selector: selector,
      max: sceneDOMRegionMax(raw.max),
      uniforms: {
        count: sceneDOMRegionUniformName(uniforms.count, "regionCount"),
        aspect: sceneDOMRegionUniformName(uniforms.aspect, "regionAspect"),
        rect: sceneDOMRegionUniformPattern(uniforms.rect, "region%dRect"),
        meta: sceneDOMRegionUniformPattern(uniforms.meta, "region%dMeta"),
      },
      bounds: bounds,
    };
  }

  function sceneDOMRegionBoundsConfig(raw: any) {
    if (!raw || typeof raw !== "object") return null;
    var mode = typeof raw.mode === "string" ? raw.mode.trim().toLowerCase() : "";
    if (mode !== "union") return null;
    return {
      mode: "union",
      paddingPx: Math.max(0, Math.min(2048, sceneDOMRegionNumber(raw.paddingPx, 0))),
    };
  }

  function sceneDOMRegionRect(element: any) {
    if (!element || typeof element.getBoundingClientRect !== "function") {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    }
    var rect = element.getBoundingClientRect();
    var left = sceneDOMRegionNumber(rect && rect.left, 0);
    var top = sceneDOMRegionNumber(rect && rect.top, 0);
    var width = Math.max(0, sceneDOMRegionNumber(rect && rect.width, sceneDOMRegionNumber(rect && rect.right, 0) - left));
    var height = Math.max(0, sceneDOMRegionNumber(rect && rect.height, sceneDOMRegionNumber(rect && rect.bottom, 0) - top));
    return {
      left: left,
      top: top,
      width: width,
      height: height,
      right: sceneDOMRegionNumber(rect && rect.right, left + width),
      bottom: sceneDOMRegionNumber(rect && rect.bottom, top + height),
    };
  }

  function sceneDOMRegionStyle(element: any) {
    if (typeof window === "undefined" || typeof window.getComputedStyle !== "function" || !element) return null;
    try {
      return window.getComputedStyle(element);
    } catch (_err) {
      return null;
    }
  }

  function sceneDOMRegionStyleValue(style: any, name: any) {
    if (!style) return "";
    if (typeof style.getPropertyValue === "function") {
      var value = style.getPropertyValue(name);
      if (value) return String(value);
    }
    var camel = String(name || "").replace(/-([a-z])/g, function(_match, letter) { return String(letter || "").toUpperCase(); });
    return style[camel] != null ? String(style[camel]) : "";
  }

  function sceneDOMRegionPixels(value: any) {
    if (typeof value !== "string") return 0;
    var match = value.match(/-?\d+(?:\.\d+)?/);
    return match ? Math.max(0, Number(match[0]) || 0) : 0;
  }

  function sceneDOMRegionCornerRadius(element: any, basis: any, style?: any) {
    var computedStyle = arguments.length > 2 ? style : sceneDOMRegionStyle(element);
    var px = Math.max(
      sceneDOMRegionPixels(sceneDOMRegionStyleValue(computedStyle, "border-top-left-radius")),
      sceneDOMRegionPixels(sceneDOMRegionStyleValue(computedStyle, "border-radius"))
    );
    return basis > 0 ? px / basis : 0;
  }

  function sceneDOMRegionHidden(element: any, rect: any, style?: any) {
    if (!element) return true;
    if (rect.width <= 0 || rect.height <= 0) return true;
    var computedStyle = arguments.length > 2 ? style : sceneDOMRegionStyle(element);
    var display = sceneDOMRegionStyleValue(computedStyle, "display");
    var visibility = sceneDOMRegionStyleValue(computedStyle, "visibility");
    var opacity = sceneDOMRegionNumber(sceneDOMRegionStyleValue(computedStyle, "opacity"), 1);
    return display === "none" || visibility === "hidden" || visibility === "collapse" || opacity <= 0.001;
  }

  function sceneDOMRegionOverlapPresence(target: any, viewport: any) {
    var left = Math.max(target.left, viewport.left);
    var top = Math.max(target.top, viewport.top);
    var right = Math.min(target.right, viewport.right);
    var bottom = Math.min(target.bottom, viewport.bottom);
    var area = Math.max(0, right - left) * Math.max(0, bottom - top);
    var targetArea = Math.max(0, target.width) * Math.max(0, target.height);
    if (targetArea <= 0) return 0;
    return Math.max(0, Math.min(1, area / targetArea));
  }

  function sceneDOMRegionMeasure(canvas: any, targets: any, max: any, boundsConfig: any) {
    var viewport = sceneDOMRegionRect(canvas);
    var width = Math.max(1, viewport.width);
    var height = Math.max(1, viewport.height);
    var basis = Math.max(1, Math.min(width, height));
    var limit = sceneDOMRegionMax(max);
    var rects = new Array(limit * 4).fill(0);
    var meta = new Array(limit * 4).fill(0);
    var count = 0;
    var hasUnion = boundsConfig && boundsConfig.mode === "union";
    var unionLeft = Infinity;
    var unionTop = Infinity;
    var unionRight = -Infinity;
    var unionBottom = -Infinity;
    var list = Array.isArray(targets) ? targets : [];
    for (var i = 0; i < list.length && count < limit; i += 1) {
      var element = list[i];
      var rect = sceneDOMRegionRect(element);
      var style = sceneDOMRegionStyle(element);
      var presence = sceneDOMRegionHidden(element, rect, style) ? 0 : sceneDOMRegionOverlapPresence(rect, viewport);
      if (hasUnion && presence > 0) {
        unionLeft = Math.min(unionLeft, Math.max(rect.left, viewport.left));
        unionTop = Math.min(unionTop, Math.max(rect.top, viewport.top));
        unionRight = Math.max(unionRight, Math.min(rect.right, viewport.right));
        unionBottom = Math.max(unionBottom, Math.min(rect.bottom, viewport.bottom));
      }
      var centerX = ((rect.left + rect.right) * 0.5 - viewport.left) / width;
      var centerY = ((rect.top + rect.bottom) * 0.5 - viewport.top) / height;
      var base = count * 4;
      rects[base] = centerX;
      rects[base + 1] = centerY;
      rects[base + 2] = rect.width / width * 0.5;
      rects[base + 3] = rect.height / height * 0.5;
      meta[base] = sceneDOMRegionCornerRadius(element, basis, style);
      meta[base + 1] = presence;
      meta[base + 2] = count;
      meta[base + 3] = 0;
      count += 1;
    }
    var bounds = null;
    if (hasUnion) {
      var padding = Math.max(0, Math.min(2048, sceneDOMRegionNumber(boundsConfig.paddingPx, 0)));
      var active = unionRight > unionLeft && unionBottom > unionTop;
      var leftPx = active ? Math.max(viewport.left, unionLeft - padding) : viewport.left;
      var topPx = active ? Math.max(viewport.top, unionTop - padding) : viewport.top;
      var rightPx = active ? Math.min(viewport.right, unionRight + padding) : viewport.left;
      var bottomPx = active ? Math.min(viewport.bottom, unionBottom + padding) : viewport.top;
      bounds = {
        mode: "union",
        active: active && rightPx > leftPx && bottomPx > topPx,
        left: active ? Math.max(0, Math.min(1, (leftPx - viewport.left) / width)) : 0,
        top: active ? Math.max(0, Math.min(1, (topPx - viewport.top) / height)) : 0,
        right: active ? Math.max(0, Math.min(1, (rightPx - viewport.left) / width)) : 0,
        bottom: active ? Math.max(0, Math.min(1, (bottomPx - viewport.top) / height)) : 0,
        paddingPx: padding,
      };
    }
    return {
      count: count,
      aspect: width / height,
      rects: rects,
      meta: meta,
      bounds: bounds,
    };
  }

  function sceneDOMRegionPatch(config: any, measurement: any) {
    var uniforms: Record<string, any> = {};
    uniforms[config.uniforms.count] = measurement.count;
    uniforms[config.uniforms.aspect] = measurement.aspect;
    for (var i = 0; i < config.max; i += 1) {
      var base = i * 4;
      uniforms[sceneDOMRegionFormat(config.uniforms.rect, i)] = [
        measurement.rects[base] || 0,
        measurement.rects[base + 1] || 0,
        measurement.rects[base + 2] || 0,
        measurement.rects[base + 3] || 0,
      ];
      uniforms[sceneDOMRegionFormat(config.uniforms.meta, i)] = [
        measurement.meta[base] || 0,
        measurement.meta[base + 1] || 0,
        measurement.meta[base + 2] || 0,
        measurement.meta[base + 3] || 0,
      ];
    }
    var patch: Record<string, any> = { name: config.name, uniforms: uniforms };
    if (config.bounds && config.bounds.mode === "union") {
      patch.domRegionBounds = measurement && measurement.bounds ? measurement.bounds : {
        mode: "union",
        active: false,
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
        paddingPx: config.bounds.paddingPx || 0,
      };
    } else {
      patch.domRegionBounds = null;
    }
    return patch;
  }

  function createSceneCustomPostDOMRegionTracker(mount: any, canvas: any, state: any, scheduleRender: any, applyUniforms = (window as any).__gosx_scene3d_api?.applyScenePostUniformsCommand) {
    var disposed = false;
    var raf: any = 0;
    var configs: any[] = [];
    var key = "";
    var lastPatchKey = "";
    var resizeObserver: any = null;
    var observed: any[] = [];
    var geometryTracking = false;
    var scheduledRender = typeof scheduleRender === "function" ? scheduleRender : function() {};

    function currentCanvas(): any {
      if (typeof canvas === "function") {
        var resolved = canvas();
        if (resolved) return resolved;
      } else if (canvas) {
        return canvas;
      }
      if (mount && typeof mount.querySelector === "function") {
        return mount.querySelector("[data-gosx-scene3d-canvas]");
      }
      return mount;
    }

    function disconnectObserved() {
      if (resizeObserver && typeof resizeObserver.disconnect === "function") {
        resizeObserver.disconnect();
      }
      observed = [];
    }

    function observeTargets(targets: any) {
      if (!resizeObserver || typeof resizeObserver.observe !== "function") return;
      var next: any[] = [];
      if (mount) {
        next.push(mount);
      }
      var activeCanvas = currentCanvas();
      if (activeCanvas) {
        next.push(activeCanvas);
      }
      for (var i = 0; i < targets.length; i += 1) {
        next.push(targets[i]);
      }
      if (next.length === observed.length) {
        var unchanged = true;
        for (var j = 0; j < next.length; j += 1) {
          if (next[j] !== observed[j]) {
            unchanged = false;
            break;
          }
        }
        if (unchanged) return;
      }
      disconnectObserved();
      for (var k = 0; k < next.length; k += 1) {
        resizeObserver.observe(next[k]);
      }
      observed = next;
    }

    function queryTargets(selector: any) {
      if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return [];
      try {
        return Array.prototype.slice.call(document.querySelectorAll(selector));
      } catch (_err) {
        return [];
      }
    }

    function measureNow() {
      raf = 0;
      if (disposed || configs.length === 0) return;
      var entries: any[] = [];
      var targetKeyParts: any[] = [];
      var allTargets: any[] = [];
      var activeCanvas = currentCanvas();
      for (var i = 0; i < configs.length; i += 1) {
        var config = configs[i];
        var targets = queryTargets(config.selector);
        allTargets = allTargets.concat(targets.slice(0, config.max));
        targetKeyParts.push(config.name + ":" + config.selector + ":" + targets.length);
        entries.push(sceneDOMRegionPatch(config, sceneDOMRegionMeasure(activeCanvas || mount, targets, config.max, config.bounds)));
      }
      observeTargets(allTargets);
      var patchKey = JSON.stringify(entries);
      if (patchKey === lastPatchKey) return;
      lastPatchKey = patchKey;
      if (typeof applyUniforms === "function") {
        applyUniforms(state, { effects: entries });
      }
      scheduledRender("custom-post-dom-regions");
      if (mount && typeof mount.setAttribute === "function") {
        mount.setAttribute("data-gosx-scene3d-dom-regions", String(entries.length));
        mount.setAttribute("data-gosx-scene3d-dom-region-targets", targetKeyParts.join("|"));
        var activeBounds = entries.reduce(function(sum: any, entry: any) {
          return sum + (entry && entry.domRegionBounds && entry.domRegionBounds.active ? 1 : 0);
        }, 0);
        var area = entries.reduce(function(sum: any, entry: any) {
          var b = entry && entry.domRegionBounds;
          if (!b || !b.active) return sum;
          return sum + Math.max(0, b.right - b.left) * Math.max(0, b.bottom - b.top);
        }, 0);
        mount.setAttribute("data-gosx-scene3d-dom-region-bounds", String(activeBounds));
        mount.setAttribute("data-gosx-scene3d-dom-region-bounds-area", String(Math.round(area * 1000000) / 1000000));
      }
    }

    function scheduleMeasure() {
      if (disposed || configs.length === 0 || raf !== 0) return;
      var motionScheduler = typeof window !== "undefined" && window.__gosx && window.__gosx.motion && window.__gosx.motion.scheduler;
      raf = motionScheduler && typeof motionScheduler.request === "function"
        ? motionScheduler.request(measureNow)
        : (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
          ? window.requestAnimationFrame(measureNow)
          : setTimeout(function() { measureNow(); }, 0));
    }

    function cancelMeasure() {
      if (raf === 0) return;
      var motionScheduler = typeof window !== "undefined" && window.__gosx && window.__gosx.motion && window.__gosx.motion.scheduler;
      if (motionScheduler && typeof motionScheduler.cancel === "function") motionScheduler.cancel(raf);
      else if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(raf);
      else clearTimeout(raf);
      raf = 0;
    }

    function enableGeometryTracking() {
      if (geometryTracking || disposed) return;
      geometryTracking = true;
      if (typeof ResizeObserver === "function") {
        resizeObserver = new ResizeObserver(onGeometryChange);
      }
      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("scroll", onScrollChange, { passive: true, capture: true });
        window.addEventListener("resize", onGeometryChange);
      }
    }

    function disableGeometryTracking() {
      disconnectObserved();
      resizeObserver = null;
      cancelMeasure();
      if (geometryTracking && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("scroll", onScrollChange, true);
        window.removeEventListener("resize", onGeometryChange);
      }
      geometryTracking = false;
    }

    function configure(postEffects: any) {
      var next: any[] = [];
      var effects = Array.isArray(postEffects) ? postEffects : [];
      for (var i = 0; i < effects.length; i += 1) {
        var config = sceneCustomPostDOMRegionsConfig(effects[i]);
        if (config) next.push(config);
      }
      var nextKey = JSON.stringify(next);
      if (nextKey === key) return;
      key = nextKey;
      configs = next;
      lastPatchKey = "";
      disconnectObserved();
      if (configs.length === 0) {
        disableGeometryTracking();
        if (mount && typeof mount.setAttribute === "function") {
          mount.setAttribute("data-gosx-scene3d-dom-regions", "0");
          mount.setAttribute("data-gosx-scene3d-dom-region-targets", "");
          mount.setAttribute("data-gosx-scene3d-dom-region-bounds", "0");
          mount.setAttribute("data-gosx-scene3d-dom-region-bounds-area", "0");
        }
        return;
      }
      enableGeometryTracking();
      scheduleMeasure();
    }

    function onScrollChange() {
      scheduleMeasure();
    }

    function onGeometryChange() {
      lastPatchKey = "";
      scheduleMeasure();
    }

    var uniformSync = createScene3DUniformSync(mount, currentCanvas, state, scheduledRender);

    configure(state && state.postEffects);
    if (state && (Array.isArray(state.scene3dBindings) && state.scene3dBindings.length > 0 || Array.isArray(state.scene3dRules) && state.scene3dRules.length > 0)) {
      uniformSync.configure(state.scene3dBindings || state.scene3dRules);
    }

    return {
      configure: configure,
      configureBindings: function(bindings: any) {
        return uniformSync.configure(bindings);
      },
      schedule: function() {
        scheduleMeasure();
        uniformSync.schedule();
      },
      dispose: function() {
        disposed = true;
        disableGeometryTracking();
        uniformSync.dispose();
      },
      _measureNow: measureNow,
      _syncUniformsNow: function() {
        return uniformSync._syncNow();
      },
    };
  }

  function scene3DClamp01(n: number): number {
    if (!Number.isFinite(n) || n < 0) return 0;
    if (n > 1) return 1;
    return n;
  }

  function parseScene3DHexColor(text: string): number[] | null {
    if (!text || text.charAt(0) !== "#") return null;
    var hex = text.slice(1);
    if (/^[0-9a-fA-F]{3}$/.test(hex)) {
      return [
        parseInt(hex.charAt(0) + hex.charAt(0), 16) / 255,
        parseInt(hex.charAt(1) + hex.charAt(1), 16) / 255,
        parseInt(hex.charAt(2) + hex.charAt(2), 16) / 255,
      ];
    }
    if (/^[0-9a-fA-F]{6}$/.test(hex)) {
      return [
        parseInt(hex.slice(0, 2), 16) / 255,
        parseInt(hex.slice(2, 4), 16) / 255,
        parseInt(hex.slice(4, 6), 16) / 255,
      ];
    }
    if (/^[0-9a-fA-F]{8}$/.test(hex)) {
      return [
        parseInt(hex.slice(0, 2), 16) / 255,
        parseInt(hex.slice(2, 4), 16) / 255,
        parseInt(hex.slice(4, 6), 16) / 255,
        parseInt(hex.slice(6, 8), 16) / 255,
      ];
    }
    return null;
  }

  function parseScene3DNumber(raw: any): number | null {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
    if (typeof raw !== "string") return null;
    var s = raw.trim().toLowerCase();
    if (!s) return null;
    var scale = 1;
    if (s.endsWith("deg")) s = s.slice(0, -3).trim();
    else if (s.endsWith("rad")) s = s.slice(0, -3).trim();
    else if (s.endsWith("px")) s = s.slice(0, -2).trim();
    else if (s.endsWith("%")) {
      s = s.slice(0, -1).trim();
      scale = 0.01;
    }
    if (!/^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/.test(s)) return null;
    var n = Number(s);
    return Number.isFinite(n) ? n * scale : null;
  }

  function parseScene3DUniformValue(rawValue: any, scrollProgress?: number): any {
    if (typeof rawValue === "number") return Number.isFinite(rawValue) ? rawValue : 0;
    if (Array.isArray(rawValue)) return rawValue.slice();
    if (typeof rawValue !== "string") return rawValue;
    var trimmed = rawValue.trim();
    if (!trimmed) return "";

    var scrollMatch = /^scroll\(\s*([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s*\)$/i.exec(trimmed);
    if (scrollMatch) {
      var from = Number(scrollMatch[1]);
      var to = Number(scrollMatch[2]);
      var t = scene3DClamp01(Number(scrollProgress || 0));
      return from + (to - from) * t;
    }

    var hex = parseScene3DHexColor(trimmed);
    if (hex) return hex;

    var rgbMatch = /^rgba?\(([^)]+)\)$/i.exec(trimmed);
    if (rgbMatch) {
      var channels = rgbMatch[1].split(/[\s,/]+/).filter(Boolean);
      if (channels.length >= 3) {
        var outRgb: number[] = [];
        for (var i = 0; i < Math.min(4, channels.length); i += 1) {
          var ch = parseScene3DNumber(channels[i]);
          if (ch == null) return trimmed;
          outRgb.push(i < 3 && ch > 1 ? ch / 255 : ch);
        }
        return outRgb;
      }
    }

    var num = parseScene3DNumber(trimmed);
    if (num != null) return num;

    var parts = trimmed.replace(/[(),]/g, " ").split(/\s+/).filter(Boolean);
    if (parts.length >= 2 && parts.length <= 4) {
      var vec: number[] = [];
      for (var j = 0; j < parts.length; j += 1) {
        var v = parseScene3DNumber(parts[j]);
        if (v == null) return trimmed;
        vec.push(v);
      }
      return vec;
    }
    return trimmed;
  }

  function evaluateScene3DMediaMatch(media: any): boolean {
    var query = typeof media === "string" ? media.trim() : "";
    if (!query) return true;
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    try {
      return Boolean(window.matchMedia(query).matches);
    } catch (_err) {
      return false;
    }
  }

  function measureScene3DScrollProgress(mount: any): { scrollX: number; scrollY: number; progress: number; elementProgress: number } {
    var scrollX = typeof window !== "undefined" ? sceneDOMRegionNumber(window.scrollX != null ? window.scrollX : window.pageXOffset, 0) : 0;
    var scrollY = typeof window !== "undefined" ? sceneDOMRegionNumber(window.scrollY != null ? window.scrollY : window.pageYOffset, 0) : 0;
    var docEl = typeof document !== "undefined" ? document.documentElement : null;
    var docHeight = docEl ? sceneDOMRegionNumber(docEl.scrollHeight, 0) : 0;
    var viewHeight = typeof window !== "undefined" ? sceneDOMRegionNumber(window.innerHeight, docEl ? sceneDOMRegionNumber(docEl.clientHeight, 0) : 0) : 0;
    var maxScroll = Math.max(1, docHeight - viewHeight);
    var progress = docHeight > viewHeight ? scene3DClamp01(scrollY / maxScroll) : 0;
    var elementProgress = progress;
    if (mount && typeof mount.getBoundingClientRect === "function" && viewHeight > 0) {
      var rect = sceneDOMRegionRect(mount);
      var denom = Math.max(1, viewHeight + rect.height);
      elementProgress = scene3DClamp01((viewHeight - rect.top) / denom);
    }
    return {
      scrollX: scrollX,
      scrollY: scrollY,
      progress: progress,
      elementProgress: elementProgress,
    };
  }

  function scene3DCamelFromCustomProp(prop: string): string {
    var clean = prop.replace(/^--scene-(?:uniform-|shader-)?/, "");
    return clean.replace(/-([a-z0-9])/g, function(_m: string, c: string) {
      return c.toUpperCase();
    });
  }

  function collectScene3DWebGPUUniforms(mount: any, bindings: any[], runtimeCtx?: any): Record<string, any> {
    var ctx = runtimeCtx || {};
    var scroll = ctx.scroll || measureScene3DScrollProgress(mount);
    var hovered = Boolean(ctx.hovered);
    var style = sceneDOMRegionStyle(mount);
    var camera: Record<string, any> = {};
    var lighting: Record<string, any> = {};
    var shaderUniforms: Record<string, any> = {};
    var activeMedia: string[] = [];

    // 1. Read mirrored / authored CSS custom properties on mount.
    for (var i = 0; i < SCENE3D_DEFAULT_CAMERA_PROPS.length; i += 1) {
      var camVar = SCENE3D_DEFAULT_CAMERA_PROPS[i][0];
      var camField = SCENE3D_DEFAULT_CAMERA_PROPS[i][1];
      var camRaw = sceneDOMRegionStyleValue(style, camVar);
      if (camRaw) {
        var camParsed = parseScene3DUniformValue(camRaw, scroll.progress);
        if (typeof camParsed === "number") camera[camField] = camParsed;
      }
    }

    for (var j = 0; j < SCENE3D_DEFAULT_LIGHTING_PROPS.length; j += 1) {
      var lightVar = SCENE3D_DEFAULT_LIGHTING_PROPS[j][0];
      var lightField = SCENE3D_DEFAULT_LIGHTING_PROPS[j][1];
      var lightRaw = sceneDOMRegionStyleValue(style, lightVar);
      if (lightRaw) {
        lighting[lightField] = lightField.indexOf("Color") >= 0
          ? String(lightRaw).trim()
          : parseScene3DUniformValue(lightRaw, scroll.progress);
      }
    }

    if (style && typeof style.length === "number" && typeof style.item === "function") {
      for (var idx = 0; idx < style.length; idx += 1) {
        var propName = style.item(idx);
        if (typeof propName === "string" && (propName.indexOf("--scene-uniform-") === 0 || propName.indexOf("--scene-shader-") === 0)) {
          var rawVal = sceneDOMRegionStyleValue(style, propName);
          if (rawVal) {
            shaderUniforms[scene3DCamelFromCustomProp(propName)] = parseScene3DUniformValue(rawVal, scroll.progress);
          }
        }
      }
    } else if (style && typeof style === "object") {
      var keys = Object.keys(style);
      for (var kIdx = 0; kIdx < keys.length; kIdx += 1) {
        var kName = keys[kIdx];
        if (kName.indexOf("--scene-uniform-") === 0 || kName.indexOf("--scene-shader-") === 0) {
          var val = sceneDOMRegionStyleValue(style, kName);
          if (val) {
            shaderUniforms[scene3DCamelFromCustomProp(kName)] = parseScene3DUniformValue(val, scroll.progress);
          }
        }
      }
    }

    // 2. Apply compiled @scene3d v2 rule bindings gated by @media, :hover, and scroll.
    var list = Array.isArray(bindings) ? bindings : [];
    for (var bIdx = 0; bIdx < list.length; bIdx += 1) {
      var binding = list[bIdx];
      if (!binding || typeof binding !== "object") continue;
      var media = typeof binding.media === "string" ? binding.media.trim() : "";
      if (media) {
        if (!evaluateScene3DMediaMatch(media)) continue;
        if (activeMedia.indexOf(media) < 0) activeMedia.push(media);
      }
      if (binding.hover && !hovered) continue;

      var targetEl = mount;
      var baseSelector = typeof binding.baseSelector === "string" ? binding.baseSelector.trim() : "";
      if (baseSelector && !/^Scene3D\b/i.test(baseSelector) && typeof document !== "undefined" && typeof document.querySelector === "function") {
        try {
          var matchedEl = document.querySelector(baseSelector);
          if (matchedEl) targetEl = matchedEl;
        } catch (_err) {}
      }
      var targetStyle = targetEl === mount ? style : sceneDOMRegionStyle(targetEl);
      var cssVarName = typeof binding.cssVar === "string" ? binding.cssVar.trim() : "";
      var cssVarVal = cssVarName ? sceneDOMRegionStyleValue(targetStyle, cssVarName) : "";
      var effectiveRaw = cssVarVal || binding.value;
      var resolved = binding.hasNumeric && !cssVarVal && !binding.scroll
        ? binding.numeric
        : (Array.isArray(binding.vector) && binding.vector.length > 0 && !cssVarVal && !binding.scroll
          ? binding.vector.slice()
          : parseScene3DUniformValue(effectiveRaw, scroll.progress));

      var uniformName = String(binding.uniform || "").trim();
      if (!uniformName) continue;
      if (binding.target === "camera") {
        if (typeof resolved === "number") camera[uniformName] = resolved;
      } else if (binding.target === "lighting") {
        lighting[uniformName] = uniformName.indexOf("Color") >= 0 && typeof binding.value === "string" && !cssVarVal && !Array.isArray(resolved)
          ? binding.value
          : resolved;
      } else if (binding.target === "shader") {
        if (uniformName === "scroll" && !cssVarVal && !/^scroll\(/i.test(String(binding.value || ""))) {
          resolved = scroll.progress;
        }
        shaderUniforms[uniformName] = resolved;
      }
    }

    var scrollVar = sceneDOMRegionStyleValue(style, "--scene-scroll");
    if (scrollVar) {
      shaderUniforms.scroll = parseScene3DUniformValue(scrollVar, scroll.progress);
    } else if (ctx.trackScroll || Object.prototype.hasOwnProperty.call(shaderUniforms, "scroll")) {
      shaderUniforms.scroll = scroll.progress;
    }
    if (ctx.trackHover) {
      shaderUniforms.hover = hovered ? 1 : 0;
    }

    return {
      camera: camera,
      lighting: lighting,
      shaderUniforms: shaderUniforms,
      meta: {
        scrollProgress: scroll.progress,
        elementScrollProgress: scroll.elementProgress,
        hovered: hovered,
        activeMedia: activeMedia,
      },
    };
  }

  function applyScene3DUniformPatchToState(state: any, patch: any): void {
    if (!state || typeof state !== "object" || !patch) return;
    if (patch.camera && Object.keys(patch.camera).length > 0) {
      state.camera = Object.assign({}, state.camera || {}, patch.camera);
    }
    if (patch.lighting && Object.keys(patch.lighting).length > 0) {
      state.environment = Object.assign({}, state.environment || {}, patch.lighting);
      if (state.lights instanceof Map) {
        state.lights.forEach(function(light: any) {
          if (!light || typeof light !== "object") return;
          var isDir = String(light.kind || "").toLowerCase() === "directional";
          if (isDir && patch.lighting.sunColor != null) light.color = patch.lighting.sunColor;
          else if (patch.lighting.lightColor != null) light.color = patch.lighting.lightColor;
          if (isDir && patch.lighting.sunIntensity != null) light.intensity = patch.lighting.sunIntensity;
          else if (patch.lighting.lightIntensity != null) light.intensity = patch.lighting.lightIntensity;
        });
      } else if (Array.isArray(state.lights)) {
        for (var i = 0; i < state.lights.length; i += 1) {
          var light = state.lights[i];
          if (!light || typeof light !== "object") continue;
          var isDir = String(light.kind || "").toLowerCase() === "directional";
          if (isDir && patch.lighting.sunColor != null) light.color = patch.lighting.sunColor;
          else if (patch.lighting.lightColor != null) light.color = patch.lighting.lightColor;
          if (isDir && patch.lighting.sunIntensity != null) light.intensity = patch.lighting.sunIntensity;
          else if (patch.lighting.lightIntensity != null) light.intensity = patch.lighting.lightIntensity;
        }
      }
    }
    if (patch.shaderUniforms && Object.keys(patch.shaderUniforms).length > 0) {
      state.shaderUniforms = Object.assign({}, state.shaderUniforms || {}, patch.shaderUniforms);
      if (Array.isArray(state.materials)) {
        for (var m = 0; m < state.materials.length; m += 1) {
          var mat = state.materials[m];
          if (mat && typeof mat === "object" && (mat.customFragmentWGSL || mat.customVertexWGSL || mat.shaderBackend === "selena")) {
            mat.customUniforms = Object.assign({}, mat.customUniforms || {}, patch.shaderUniforms);
          }
        }
      }
      if (Array.isArray(state.postEffects)) {
        for (var p = 0; p < state.postEffects.length; p += 1) {
          var fx = state.postEffects[p];
          if (fx && typeof fx === "object" && fx.kind === "customPost") {
            fx.uniforms = Object.assign({}, fx.uniforms || {}, patch.shaderUniforms);
          }
        }
      }
    }
    if (typeof state.onWebGPUUniforms === "function") {
      state.onWebGPUUniforms(patch);
    }
  }

  function createScene3DUniformSync(mount: any, _canvas: any, state: any, scheduleRender: any): any {
    var disposed = false;
    var raf: any = 0;
    var bindings: any[] = [];
    var trackScroll = false;
    var trackHover = false;
    var hovered = false;
    var mediaQueries: Array<{ mql: any; handler: () => void }> = [];
    var listenersActive = false;
    var lastKey = "";
    var renderFn = typeof scheduleRender === "function" ? scheduleRender : function() {};

    function cancelSync(): void {
      if (raf === 0) return;
      var motionScheduler = typeof window !== "undefined" && window.__gosx && window.__gosx.motion && window.__gosx.motion.scheduler;
      if (motionScheduler && typeof motionScheduler.cancel === "function") motionScheduler.cancel(raf);
      else if (typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(raf);
      else clearTimeout(raf);
      raf = 0;
    }

    function detachListeners(): void {
      cancelSync();
      if (listenersActive && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("scroll", onSyncTrigger, true);
        window.removeEventListener("resize", onSyncTrigger);
      }
      if (listenersActive && mount && typeof mount.removeEventListener === "function") {
        mount.removeEventListener("pointerenter", onPointerEnter);
        mount.removeEventListener("pointerleave", onPointerLeave);
      }
      for (var i = 0; i < mediaQueries.length; i += 1) {
        var entry = mediaQueries[i];
        if (entry.mql && typeof entry.mql.removeEventListener === "function") {
          entry.mql.removeEventListener("change", entry.handler);
        } else if (entry.mql && typeof entry.mql.removeListener === "function") {
          entry.mql.removeListener(entry.handler);
        }
      }
      mediaQueries = [];
      listenersActive = false;
    }

    function onPointerEnter(): void {
      if (hovered) return;
      hovered = true;
      scheduleSync();
    }

    function onPointerLeave(): void {
      if (!hovered) return;
      hovered = false;
      scheduleSync();
    }

    function onSyncTrigger(): void {
      scheduleSync();
    }

    function syncNow(): any {
      raf = 0;
      if (disposed || bindings.length === 0) return null;
      var patch = collectScene3DWebGPUUniforms(mount, bindings, {
        hovered: hovered,
        trackScroll: trackScroll,
        trackHover: trackHover,
      });
      var key = JSON.stringify(patch);
      if (key === lastKey) return patch;
      lastKey = key;
      applyScene3DUniformPatchToState(state, patch);
      if (typeof (globalThis as any).applySceneShaderUniforms === "function") {
        (globalThis as any).applySceneShaderUniforms(state, patch);
      }
      renderFn("scene3d-css-uniforms");
      return patch;
    }

    function scheduleSync(): void {
      if (disposed || bindings.length === 0 || raf !== 0) return;
      var motionScheduler = typeof window !== "undefined" && window.__gosx && window.__gosx.motion && window.__gosx.motion.scheduler;
      raf = motionScheduler && typeof motionScheduler.request === "function"
        ? motionScheduler.request(syncNow)
        : (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
          ? window.requestAnimationFrame(syncNow)
          : setTimeout(function() { syncNow(); }, 0));
    }

    function attachListeners(): void {
      if (listenersActive || disposed || bindings.length === 0) return;
      listenersActive = true;
      if (trackScroll && typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("scroll", onSyncTrigger, { capture: true, passive: true } as any);
        window.addEventListener("resize", onSyncTrigger, { passive: true } as any);
      }
      if (trackHover && mount && typeof mount.addEventListener === "function") {
        mount.addEventListener("pointerenter", onPointerEnter);
        mount.addEventListener("pointerleave", onPointerLeave);
      }
      if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
        var seenMedia: Record<string, boolean> = {};
        for (var i = 0; i < bindings.length; i += 1) {
          var media = bindings[i] && typeof bindings[i].media === "string" ? bindings[i].media.trim() : "";
          if (!media || seenMedia[media]) continue;
          seenMedia[media] = true;
          try {
            var mql = window.matchMedia(media);
            if (mql) {
              if (typeof mql.addEventListener === "function") {
                mql.addEventListener("change", onSyncTrigger);
              } else if (typeof mql.addListener === "function") {
                mql.addListener(onSyncTrigger);
              }
              mediaQueries.push({ mql: mql, handler: onSyncTrigger });
            }
          } catch (_err) {}
        }
      }
    }

    function configure(nextBindings: any): void {
      detachListeners();
      bindings = Array.isArray(nextBindings) ? nextBindings.slice() : [];
      lastKey = "";
      trackScroll = false;
      trackHover = false;
      for (var i = 0; i < bindings.length; i += 1) {
        var b = bindings[i];
        if (!b || typeof b !== "object") continue;
        if (b.scroll || b.cssVar === "--scene-scroll" || b.property === "scene-scroll") trackScroll = true;
        if (b.hover) trackHover = true;
      }
      if (bindings.length === 0) return;
      attachListeners();
      scheduleSync();
    }

    return {
      configure: configure,
      schedule: scheduleSync,
      dispose: function() {
        disposed = true;
        detachListeners();
        bindings = [];
      },
      _syncNow: syncNow,
    };
  }

  function loadScene3DOptionalChunk(kind: string, datasetKey: string, fallback: string): Promise<any> {
    if (typeof (globalThis as any).ensureSceneGatedFeatureLoaded === "function") {
      return (globalThis as any).ensureSceneGatedFeatureLoaded(kind, datasetKey, fallback, false);
    }
    var globalKey = "__gosx_scene3d_" + String(kind || "").replace(/-/g, "_") + "_api";
    if (typeof window !== "undefined" && (window as any)[globalKey]) {
      return Promise.resolve((window as any)[globalKey]);
    }
    return Promise.reject(new Error("scene3d-" + kind + " optional chunk is not advertised"));
  }

  var domRegionsAPI = {
    config: sceneCustomPostDOMRegionsConfig,
    measure: sceneDOMRegionMeasure,
    createTracker: createSceneCustomPostDOMRegionTracker,
    createUniformSync: createScene3DUniformSync,
    collectUniforms: collectScene3DWebGPUUniforms,
    parseUniformValue: parseScene3DUniformValue,
    loadOptionalChunk: loadScene3DOptionalChunk,
  };

  if (typeof window !== "undefined") {
    window.__gosx_scene3d_dom_regions = domRegionsAPI;
    window.__gosx_scene3d_dom_regions_api = domRegionsAPI;
  }
  if (typeof globalThis !== "undefined") {
    globalThis.createSceneCustomPostDOMRegionTracker = createSceneCustomPostDOMRegionTracker;
    (globalThis as any).createScene3DUniformSync = createScene3DUniformSync;
  }
})();
