// html-surface.ts — Interactive HTMLSurface v2 raycast routing and WebGPU-safe uploads.
// @ts-check

(function() {
  "use strict";

  var DEFAULT_MAX_TEXTURE_PIXELS = 1024 * 1024;
  var INTERSECT_EPSILON = 1e-8;

  function toFiniteNumber(value: any, fallback: number): number {
    var n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function clampUnit(value: number): number {
    if (!Number.isFinite(value) || value < 0) return 0;
    if (value > 1) return 1;
    return value;
  }

  function uvToDOMCoordinates(
    u: number,
    v: number,
    textureWidth: number,
    textureHeight: number,
  ): { u: number; v: number; domX: number; domY: number; pixelWidth: number; pixelHeight: number } {
    var nu = clampUnit(toFiniteNumber(u, 0));
    var nv = clampUnit(toFiniteNumber(v, 0));
    var width = Math.max(1, Math.floor(toFiniteNumber(textureWidth, 1)));
    var height = Math.max(1, Math.floor(toFiniteNumber(textureHeight, 1)));
    return {
      u: nu,
      v: nv,
      domX: nu * width,
      domY: nv * height,
      pixelWidth: width,
      pixelHeight: height,
    };
  }

  function normalizeVec3(v: any): { x: number; y: number; z: number } | null {
    if (!v || typeof v !== "object") return null;
    var x = toFiniteNumber(v.x, 0);
    var y = toFiniteNumber(v.y, 0);
    var z = toFiniteNumber(v.z, 0);
    var len = Math.hypot(x, y, z);
    if (!(len > 1e-12)) return null;
    return { x: x / len, y: y / len, z: z / len };
  }

  function rayIntersectsAABB(origin: any, dir: any, bounds: any): boolean {
    if (!bounds || typeof bounds !== "object") return true;
    var minX = toFiniteNumber(bounds.minX, -Infinity);
    var minY = toFiniteNumber(bounds.minY, -Infinity);
    var minZ = toFiniteNumber(bounds.minZ, -Infinity);
    var maxX = toFiniteNumber(bounds.maxX, Infinity);
    var maxY = toFiniteNumber(bounds.maxY, Infinity);
    var maxZ = toFiniteNumber(bounds.maxZ, Infinity);
    var tMin = -Infinity;
    var tMax = Infinity;
    var axes: Array<[number, number, number, number]> = [
      [origin.x, dir.x, minX, maxX],
      [origin.y, dir.y, minY, maxY],
      [origin.z, dir.z, minZ, maxZ],
    ];
    for (var i = 0; i < axes.length; i += 1) {
      var o = axes[i][0];
      var d = axes[i][1];
      var bMin = axes[i][2];
      var bMax = axes[i][3];
      if (Math.abs(d) < 1e-12) {
        if (o < bMin || o > bMax) return false;
      } else {
        var inv = 1 / d;
        var t1 = (bMin - o) * inv;
        var t2 = (bMax - o) * inv;
        if (t1 > t2) {
          var tmp = t1;
          t1 = t2;
          t2 = tmp;
        }
        if (t1 > tMin) tMin = t1;
        if (t2 < tMax) tMax = t2;
        if (tMin > tMax) return false;
      }
    }
    return tMax >= 0;
  }

  function intersectTriangleUV(
    origin: { x: number; y: number; z: number },
    dir: { x: number; y: number; z: number },
    v0: { x: number; y: number; z: number },
    v1: { x: number; y: number; z: number },
    v2: { x: number; y: number; z: number },
  ): { distance: number; b1: number; b2: number; normal: { x: number; y: number; z: number } } | null {
    var e1x = v1.x - v0.x;
    var e1y = v1.y - v0.y;
    var e1z = v1.z - v0.z;
    var e2x = v2.x - v0.x;
    var e2y = v2.y - v0.y;
    var e2z = v2.z - v0.z;

    var hx = dir.y * e2z - dir.z * e2y;
    var hy = dir.z * e2x - dir.x * e2z;
    var hz = dir.x * e2y - dir.y * e2x;

    var a = e1x * hx + e1y * hy + e1z * hz;
    if (a > -INTERSECT_EPSILON && a < INTERSECT_EPSILON) return null;

    var f = 1 / a;
    var sx = origin.x - v0.x;
    var sy = origin.y - v0.y;
    var sz = origin.z - v0.z;

    var u = f * (sx * hx + sy * hy + sz * hz);
    if (u < -1e-6 || u > 1 + 1e-6) return null;

    var qx = sy * e1z - sz * e1y;
    var qy = sz * e1x - sx * e1z;
    var qz = sx * e1y - sy * e1x;

    var v = f * (dir.x * qx + dir.y * qy + dir.z * qz);
    if (v < -1e-6 || u + v > 1 + 1e-6) return null;

    var t = f * (e2x * qx + e2y * qy + e2z * qz);
    if (!(t > INTERSECT_EPSILON)) return null;

    var nx = e1y * e2z - e1z * e2y;
    var ny = e1z * e2x - e1x * e2z;
    var nz = e1x * e2y - e1y * e2x;
    var nLen = Math.hypot(nx, ny, nz) || 1;

    return {
      distance: t,
      b1: clampUnit(u),
      b2: clampUnit(v),
      normal: { x: nx / nLen, y: ny / nLen, z: nz / nLen },
    };
  }

  function raycastQuadUV(ray: any, positions: any, uvs: any, options?: any): any {
    if (!ray || !ray.origin || !positions || typeof positions.length !== "number" || positions.length < 9) {
      return null;
    }
    var dir = normalizeVec3(ray.dir || ray.direction);
    if (!dir) return null;
    var origin = {
      x: toFiniteNumber(ray.origin.x, 0),
      y: toFiniteNumber(ray.origin.y, 0),
      z: toFiniteNumber(ray.origin.z, 0),
    };
    var doubleSided = Boolean(options && options.doubleSided);
    var maxDistance = toFiniteNumber(options && options.maxDistance, 0);
    var vertexCount = Math.floor(positions.length / 3);
    var triCount = Math.floor(vertexCount / 3);
    var best: any = null;

    for (var tri = 0; tri < triCount; tri += 1) {
      var i0 = tri * 3;
      var i1 = i0 + 1;
      var i2 = i0 + 2;
      var v0 = { x: toFiniteNumber(positions[i0 * 3], 0), y: toFiniteNumber(positions[i0 * 3 + 1], 0), z: toFiniteNumber(positions[i0 * 3 + 2], 0) };
      var v1 = { x: toFiniteNumber(positions[i1 * 3], 0), y: toFiniteNumber(positions[i1 * 3 + 1], 0), z: toFiniteNumber(positions[i1 * 3 + 2], 0) };
      var v2 = { x: toFiniteNumber(positions[i2 * 3], 0), y: toFiniteNumber(positions[i2 * 3 + 1], 0), z: toFiniteNumber(positions[i2 * 3 + 2], 0) };
      var hit = intersectTriangleUV(origin, dir, v0, v1, v2);
      if (!hit) continue;
      if (maxDistance > 0 && hit.distance > maxDistance) continue;
      var frontFace = (dir.x * hit.normal.x + dir.y * hit.normal.y + dir.z * hit.normal.z) <= 0;
      if (!frontFace && !doubleSided) continue;
      if (best && hit.distance >= best.distance) continue;

      var b0 = 1 - hit.b1 - hit.b2;
      var u0 = uvs && uvs.length > i0 * 2 + 1 ? toFiniteNumber(uvs[i0 * 2], 0) : 0;
      var v0uv = uvs && uvs.length > i0 * 2 + 1 ? toFiniteNumber(uvs[i0 * 2 + 1], 0) : 0;
      var u1 = uvs && uvs.length > i1 * 2 + 1 ? toFiniteNumber(uvs[i1 * 2], 0) : 1;
      var v1uv = uvs && uvs.length > i1 * 2 + 1 ? toFiniteNumber(uvs[i1 * 2 + 1], 0) : 1;
      var u2 = uvs && uvs.length > i2 * 2 + 1 ? toFiniteNumber(uvs[i2 * 2], 0) : 1;
      var v2uv = uvs && uvs.length > i2 * 2 + 1 ? toFiniteNumber(uvs[i2 * 2 + 1], 0) : 0;

      var uvX = clampUnit(b0 * u0 + hit.b1 * u1 + hit.b2 * u2);
      var uvY = clampUnit(b0 * v0uv + hit.b1 * v1uv + hit.b2 * v2uv);
      best = {
        distance: hit.distance,
        point: {
          x: origin.x + dir.x * hit.distance,
          y: origin.y + dir.y * hit.distance,
          z: origin.z + dir.z * hit.distance,
        },
        normal: hit.normal,
        u: uvX,
        v: uvY,
        frontFace: frontFace,
        triangleIndex: tri,
      };
    }
    return best;
  }

  function matchHTMLEntryForSurface(surface: any, htmlEntries: any[]): any {
    if (!surface || !Array.isArray(htmlEntries)) return null;
    var id = String(surface.sourceID || surface.id || "").trim();
    if (!id) return null;
    for (var i = 0; i < htmlEntries.length; i += 1) {
      var entry = htmlEntries[i];
      if (entry && (entry.id === id || entry.target === id)) {
        return entry;
      }
    }
    return null;
  }

  function isHTMLSurfaceInteractive(surface: any, htmlEntry: any): boolean {
    if (surface && surface.interactive === false) return false;
    if (htmlEntry && htmlEntry.interactive === false) return false;
    var pe = String((surface && surface.pointerEvents) || (htmlEntry && htmlEntry.pointerEvents) || "").trim().toLowerCase();
    if (pe === "none") return Boolean((surface && surface.interactive) || (htmlEntry && htmlEntry.interactive));
    return pe === "auto" || Boolean((surface && surface.interactive) || (htmlEntry && htmlEntry.interactive));
  }

  function raycastHTMLSurfaceQuads(ray: any, surfaces: any, htmlEntries?: any, options?: any): any {
    if (!ray || !Array.isArray(surfaces) || surfaces.length === 0) return null;
    var dir = normalizeVec3(ray.dir || ray.direction);
    if (!dir || !ray.origin) return null;
    var best: any = null;
    var includeNonInteractive = Boolean(options && options.includeNonInteractive);

    for (var i = 0; i < surfaces.length; i += 1) {
      var surface = surfaces[i];
      if (!surface || surface.viewCulled) continue;
      if (surface.kind !== "html" && surface.sourceKind !== "html") continue;
      var htmlEntry = matchHTMLEntryForSurface(surface, htmlEntries);
      var interactive = isHTMLSurfaceInteractive(surface, htmlEntry);
      if (!includeNonInteractive && !interactive) continue;
      if (!rayIntersectsAABB(ray.origin, dir, surface.bounds)) continue;

      var doubleSided = surface.doubleSided != null
        ? Boolean(surface.doubleSided)
        : Boolean(htmlEntry && htmlEntry.doubleSided);
      var hit = raycastQuadUV(ray, surface.positions, surface.uv, {
        doubleSided: doubleSided,
        maxDistance: options && options.maxDistance,
      });
      if (!hit) continue;
      if (best && hit.distance >= best.distance) continue;

      var textureWidth = Math.max(1, Math.floor(toFiniteNumber(surface.textureWidth, htmlEntry && htmlEntry.textureWidth || 512)));
      var textureHeight = Math.max(1, Math.floor(toFiniteNumber(surface.textureHeight, htmlEntry && htmlEntry.textureHeight || 320)));
      var mapped = uvToDOMCoordinates(hit.u, hit.v, textureWidth, textureHeight);
      var id = String(surface.sourceID || surface.id || (htmlEntry && htmlEntry.id) || ("surface-" + i));
      var targetID = String((htmlEntry && htmlEntry.target) || surface.target || id);

      best = {
        index: i,
        id: id,
        targetID: targetID,
        kind: "html",
        surface: surface,
        htmlEntry: htmlEntry,
        interactive: interactive,
        wheelScroll: Boolean((surface && surface.wheelScroll) || (htmlEntry && htmlEntry.wheelScroll) || interactive),
        distance: hit.distance,
        depth: hit.distance,
        point: hit.point,
        normal: hit.normal,
        uvX: mapped.u,
        uvY: mapped.v,
        domX: mapped.domX,
        domY: mapped.domY,
        textureWidth: textureWidth,
        textureHeight: textureHeight,
        frontFace: hit.frontFace,
        triangleIndex: hit.triangleIndex,
      };
    }
    return best;
  }

  function resolveRect(el: any): { left: number; top: number; width: number; height: number } | null {
    if (!el || typeof el.getBoundingClientRect !== "function") return null;
    var r = el.getBoundingClientRect();
    if (!r) return null;
    return {
      left: toFiniteNumber(r.left, 0),
      top: toFiniteNumber(r.top, 0),
      width: toFiniteNumber(r.width, toFiniteNumber(r.right, 0) - toFiniteNumber(r.left, 0)),
      height: toFiniteNumber(r.height, toFiniteNumber(r.bottom, 0) - toFiniteNumber(r.top, 0)),
    };
  }

  function resolveHTMLSurfaceDOMTarget(rootElement: any, domX: number, domY: number, textureWidth?: number, textureHeight?: number): any {
    if (!rootElement) return null;
    var rootRect = resolveRect(rootElement);
    var clientX = domX;
    var clientY = domY;
    if (rootRect && rootRect.width > 0 && rootRect.height > 0) {
      var scaleX = textureWidth && textureWidth > 0 ? rootRect.width / textureWidth : 1;
      var scaleY = textureHeight && textureHeight > 0 ? rootRect.height / textureHeight : 1;
      clientX = rootRect.left + domX * scaleX;
      clientY = rootRect.top + domY * scaleY;
    }
    if (typeof document !== "undefined" && typeof document.elementFromPoint === "function") {
      try {
        var hit = document.elementFromPoint(clientX, clientY);
        if (hit && (hit === rootElement || (typeof rootElement.contains === "function" && rootElement.contains(hit)))) {
          return hit;
        }
      } catch (_err) {}
    }
    // Descendant bounding-box walk for offscreen / fake DOM environments.
    var nodes = rootElement.__gosxSceneHTMLTargetNodes;
    if (!Array.isArray(nodes)) {
      nodes = [];
      function collect(node: any): void {
        if (!node || !node.children) return;
        for (var i = 0; i < node.children.length; i += 1) {
          var child = node.children[i];
          nodes.push(child);
          collect(child);
        }
      }
      collect(rootElement);
      rootElement.__gosxSceneHTMLTargetNodes = nodes;
    }
    var deepest: any = rootElement;
    // Texture pixels to the pixels of the element's own box.
    var localX = clientX - (rootRect ? rootRect.left : 0), localY = clientY - (rootRect ? rootRect.top : 0);
    for (var i = 0; i < nodes.length; i += 1) {
      var child = nodes[i];
      var rect = resolveRect(child);
      if (rect && rect.width > 0 && rect.height > 0) {
        var relLeft = rootRect ? rect.left - rootRect.left : rect.left;
        var relTop = rootRect ? rect.top - rootRect.top : rect.top;
        if (localX >= relLeft && localX <= relLeft + rect.width && localY >= relTop && localY <= relTop + rect.height) {
          deepest = child;
        }
      }
    }
    return deepest;
  }

  function createCanvas2D(width: number, height: number): { canvas: any; ctx: any } | null {
    var w = Math.max(1, Math.floor(toFiniteNumber(width, 1)));
    var h = Math.max(1, Math.floor(toFiniteNumber(height, 1)));
    if (typeof OffscreenCanvas === "function") {
      var off = new OffscreenCanvas(w, h);
      var offCtx = off.getContext("2d");
      if (offCtx) return { canvas: off, ctx: offCtx };
    }
    if (typeof document !== "undefined" && typeof document.createElement === "function") {
      var el = document.createElement("canvas");
      el.width = w;
      el.height = h;
      var ctx = typeof el.getContext === "function" ? el.getContext("2d") : null;
      if (ctx) return { canvas: el, ctx: ctx };
    }
    return null;
  }

  function isForbiddenDirectExternalSource(source: any): boolean {
    if (!source || typeof source !== "object") return false;
    var tag = typeof source.tagName === "string" ? source.tagName.toUpperCase() : "";
    if (tag === "SVG" || tag === "FOREIGNOBJECT") return true;
    if (tag && tag !== "CANVAS" && tag !== "VIDEO" && tag !== "IMG") return true;
    return false;
  }

  function drawTextQuadToCanvas(spec: any, width: number, height: number): any {
    var staged = createCanvas2D(width, height);
    if (!staged) {
      throw new Error("html-surface: Canvas2D unavailable for GPU text quad staging");
    }
    var ctx = staged.ctx;
    var w = Math.max(1, Math.floor(width));
    var h = Math.max(1, Math.floor(height));
    if (typeof ctx.clearRect === "function") ctx.clearRect(0, 0, w, h);
    if (spec.background) {
      ctx.fillStyle = String(spec.background);
      if (typeof ctx.fillRect === "function") ctx.fillRect(0, 0, w, h);
    }
    ctx.font = String(spec.font || "700 28px system-ui, sans-serif");
    ctx.fillStyle = String(spec.color || "#ffffff");
    ctx.textAlign = spec.align === "left" || spec.align === "right" ? spec.align : "center";
    ctx.textBaseline = "middle";
    var x = ctx.textAlign === "left" ? 16 : ctx.textAlign === "right" ? w - 16 : w * 0.5;
    if (typeof ctx.fillText === "function") ctx.fillText(String(spec.text || ""), x, h * 0.5, Math.max(1, w - 32));
    return staged.canvas;
  }

  // prepareWebGPUSafeHTMLTextureSource enforces the WebGPU copyExternalImageToTexture
  // contract: SVG <foreignObject> data URLs and GPU text quads are always rasterized
  // into a Canvas2D/OffscreenCanvas buffer before GPUQueue.copyExternalImageToTexture,
  // never passing raw SVG or DOM elements directly to WebGPU.
  function prepareWebGPUSafeHTMLTextureSource(source: any, width: number, height: number, options?: any): Promise<any> {
    var w = Math.max(1, Math.floor(toFiniteNumber(width, 512)));
    var h = Math.max(1, Math.floor(toFiniteNumber(height, 320)));
    var maxPixels = Math.max(1, Math.floor(toFiniteNumber(options && options.maxTexturePixels, DEFAULT_MAX_TEXTURE_PIXELS)));
    if (w * h > maxPixels) {
      return Promise.reject(new Error("html-surface: texture exceeds maxTexturePixels budget (" + (w * h) + " > " + maxPixels + ")"));
    }
    if (isForbiddenDirectExternalSource(source)) {
      return Promise.reject(new Error("html-surface: raw DOM/SVG element cannot pass directly to copyExternalImageToTexture; stage through SVG foreignObject -> Canvas2D"));
    }
    if (source && typeof source === "object" && (source.kind === "gpu-text-quad" || typeof source.text === "string")) {
      return Promise.resolve({
        source: drawTextQuadToCanvas(source, w, h),
        width: w,
        height: h,
        premultipliedAlpha: false,
        mode: "gpu-text-quad",
        stagedViaCanvas2D: true,
      });
    }
    // Already a Canvas2D / OffscreenCanvas / ImageBitmap.
    var tag = source && typeof source.tagName === "string" ? source.tagName.toUpperCase() : "";
    if (
      tag === "CANVAS" ||
      (typeof OffscreenCanvas === "function" && source instanceof OffscreenCanvas) ||
      (typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap)
    ) {
      return Promise.resolve({
        source: source,
        width: toFiniteNumber(source.width, w),
        height: toFiniteNumber(source.height, h),
        premultipliedAlpha: false,
        mode: "canvas-2d",
        stagedViaCanvas2D: true,
      });
    }
    var url = typeof source === "string" ? source : (source && typeof source.url === "string" ? source.url : "");
    if (!url) {
      return Promise.reject(new Error("html-surface: unsupported texture source for copyExternalImageToTexture"));
    }
    var staged = createCanvas2D(w, h);
    if (!staged) {
      return Promise.reject(new Error("html-surface: Canvas2D unavailable for SVG foreignObject staging"));
    }
    var ImageCtor = (options && options.Image) || (typeof Image === "function" ? Image : null);
    if (!ImageCtor) {
      return Promise.reject(new Error("html-surface: Image constructor unavailable"));
    }
    return new Promise(function(resolve, reject) {
      var img = new ImageCtor();
      img.onload = function() {
        try {
          staged.ctx.clearRect(0, 0, w, h);
          staged.ctx.drawImage(img, 0, 0, w, h);
          resolve({
            source: staged.canvas,
            width: w,
            height: h,
            premultipliedAlpha: false,
            mode: url.indexOf("foreignObject") >= 0 ? "svg-foreignobject" : "image-canvas",
            stagedViaCanvas2D: true,
          });
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = function() {
        reject(new Error("html-surface: failed to decode SVG foreignObject texture"));
      };
      img.crossOrigin = "anonymous";
      img.src = url;
    });
  }

  function uploadHTMLSurfaceToWebGPU(device: any, texture: any, source: any, width: number, height: number, options?: any): Promise<any> {
    if (!device || !device.queue || typeof device.queue.copyExternalImageToTexture !== "function" || !texture) {
      return Promise.reject(new Error("html-surface: WebGPU queue.copyExternalImageToTexture unavailable"));
    }
    return prepareWebGPUSafeHTMLTextureSource(source, width, height, options).then(function(prepared: any) {
      device.queue.copyExternalImageToTexture(
        { source: prepared.source },
        { texture: texture, premultipliedAlpha: prepared.premultipliedAlpha === true },
        [prepared.width, prepared.height],
      );
      return prepared;
    });
  }

  function createDOMEvent(type: string, detail: any, init: Record<string, any>): any {
    if (type === "wheel" && typeof WheelEvent === "function") {
      return new WheelEvent("wheel", init);
    }
    if ((type === "pointermove" || type === "pointerdown" || type === "pointerup" || type === "pointerover" || type === "pointerout" || type === "pointerenter" || type === "pointerleave") && typeof PointerEvent === "function") {
      return new PointerEvent(type, init);
    }
    if ((type === "click" || type === "mousemove" || type === "mousedown" || type === "mouseup" || type === "mouseover" || type === "mouseout") && typeof MouseEvent === "function") {
      return new MouseEvent(type, init);
    }
    if (typeof CustomEvent === "function") {
      return new CustomEvent(type, { bubbles: init.bubbles !== false, cancelable: true, detail: detail });
    }
    return Object.assign({ type: type, detail: detail, bubbles: init.bubbles !== false }, init);
  }

  function applySurfaceHitAttrs(element: any, detail: any): void {
    if (!element || typeof element.setAttribute !== "function") return;
    element.setAttribute("data-gosx-scene-html-hit-type", String(detail.type || ""));
    element.setAttribute("data-gosx-scene-html-hit-target", String(detail.targetID || ""));
    element.setAttribute("data-gosx-scene-html-hit-uv-x", String(detail.uvX));
    element.setAttribute("data-gosx-scene-html-hit-uv-y", String(detail.uvY));
    element.setAttribute("data-gosx-scene-html-hit-local-x", String(detail.localX));
    element.setAttribute("data-gosx-scene-html-hit-local-y", String(detail.localY));
    if (element.style) {
      if (typeof element.style.setProperty === "function") {
        element.style.setProperty("--gosx-scene-html-hit-uv-x", String(detail.uvX));
        element.style.setProperty("--gosx-scene-html-hit-uv-y", String(detail.uvY));
        element.style.setProperty("--gosx-scene-html-hit-local-x", detail.localX + "px");
        element.style.setProperty("--gosx-scene-html-hit-local-y", detail.localY + "px");
      } else {
        element.style["--gosx-scene-html-hit-uv-x"] = String(detail.uvX);
        element.style["--gosx-scene-html-hit-uv-y"] = String(detail.uvY);
        element.style["--gosx-scene-html-hit-local-x"] = detail.localX + "px";
        element.style["--gosx-scene-html-hit-local-y"] = detail.localY + "px";
      }
    }
  }

  function applyWheelScrollToElement(target: any, root: any, deltaX: number, deltaY: number): boolean {
    var cur = target;
    while (cur) {
      var canScrollY = toFiniteNumber(cur.scrollHeight, 0) > toFiniteNumber(cur.clientHeight, 0);
      var canScrollX = toFiniteNumber(cur.scrollWidth, 0) > toFiniteNumber(cur.clientWidth, 0);
      if (canScrollY || canScrollX) {
        var maxY = Math.max(0, toFiniteNumber(cur.scrollHeight, 0) - toFiniteNumber(cur.clientHeight, 0));
        var maxX = Math.max(0, toFiniteNumber(cur.scrollWidth, 0) - toFiniteNumber(cur.clientWidth, 0));
        if (canScrollY && deltaY !== 0) {
          cur.scrollTop = Math.max(0, Math.min(maxY, toFiniteNumber(cur.scrollTop, 0) + deltaY));
        }
        if (canScrollX && deltaX !== 0) {
          cur.scrollLeft = Math.max(0, Math.min(maxX, toFiniteNumber(cur.scrollLeft, 0) + deltaX));
        }
        return true;
      }
      if (cur === root) break;
      cur = cur.parentElement || cur.parentNode || null;
    }
    return false;
  }

  function createSceneHTMLSurfaceRouter(options?: any): any {
    var opts = options || {};
    var getBundle = typeof opts.getBundle === "function" ? opts.getBundle : function() { return opts.bundle || null; };
    var getElements = typeof opts.getElements === "function" ? opts.getElements : function() { return opts.elements || null; };
    var onDirty = typeof opts.onDirty === "function" ? opts.onDirty : function() {};
    var hoveredSurfaceID = "";
    var hoveredElement: any = null;
    var downSurfaceID = "";
    var downElement: any = null;
    var attachedCanvases = 0;
    var disposed = false;
    var cleanups: Array<() => void> = [];

    function lookupSurfaceElement(surfaceID: string): any {
      var elements = getElements();
      if (!elements) return null;
      if (typeof elements.get === "function") return elements.get(surfaceID) || null;
      return elements[surfaceID] || null;
    }

    function clearHover(nextSurfaceID: string, nextElement: any): void {
      if (hoveredElement && hoveredElement !== nextElement && typeof hoveredElement.dispatchEvent === "function") {
        if (typeof hoveredElement.removeAttribute === "function") {
          hoveredElement.removeAttribute("data-gosx-scene-html-hover");
        }
        hoveredElement.dispatchEvent(createDOMEvent("pointerleave", { surfaceID: hoveredSurfaceID }, { bubbles: false }));
      }
      if (hoveredSurfaceID && hoveredSurfaceID !== nextSurfaceID) {
        var prevRoot = lookupSurfaceElement(hoveredSurfaceID);
        if (prevRoot && typeof prevRoot.removeAttribute === "function") {
          prevRoot.removeAttribute("data-gosx-scene-html-hover");
        }
        onDirty(hoveredSurfaceID, "leave");
      }
      hoveredSurfaceID = nextSurfaceID;
      hoveredElement = nextElement;
    }

    function routePointerEvent(eventType: string, ray: any, eventInit?: any): any {
      if (disposed) return null;
      var type = String(eventType || "").toLowerCase().trim();
      if (!type) return null;
      if (type === "leave") {
        clearHover("", null);
        return { routed: true, type: "leave" };
      }
      var bundle = getBundle();
      var surfaces = bundle && Array.isArray(bundle.surfaces) ? bundle.surfaces : [];
      var htmlEntries = bundle && Array.isArray(bundle.html) ? bundle.html : [];
      var hit = raycastHTMLSurfaceQuads(ray, surfaces, htmlEntries);
      if (!hit) {
        if (type === "pointermove" || type === "hover") {
          clearHover("", null);
        }
        return null;
      }

      var rootElement = lookupSurfaceElement(hit.id);
      var targetElement = rootElement
        ? resolveHTMLSurfaceDOMTarget(rootElement, hit.domX, hit.domY, hit.textureWidth, hit.textureHeight)
        : null;

      var hoverTransition = false;
      if (type === "pointermove" || type === "hover") {
        hoverTransition = hoveredSurfaceID !== hit.id || !rootElement || rootElement.__gosxSceneHTMLHoverTarget !== targetElement;
        clearHover(hit.id, targetElement);
        if (rootElement) rootElement.__gosxSceneHTMLHoverTarget = targetElement;
        if (rootElement && typeof rootElement.setAttribute === "function") {
          rootElement.setAttribute("data-gosx-scene-html-hover", "true");
        }
        if (targetElement && targetElement !== rootElement && typeof targetElement.setAttribute === "function") {
          targetElement.setAttribute("data-gosx-scene-html-hover", "true");
        }
        if (hoverTransition && targetElement && typeof targetElement.dispatchEvent === "function") {
          targetElement.dispatchEvent(createDOMEvent("pointerenter", { surfaceID: hit.id }, { bubbles: false }));
        }
      }

      var deltaX = toFiniteNumber(eventInit && eventInit.deltaX, 0);
      var deltaY = toFiniteNumber(eventInit && eventInit.deltaY, 0);
      var rootRect = resolveRect(rootElement);
      var clientX = (rootRect ? rootRect.left : 0) + hit.domX;
      var clientY = (rootRect ? rootRect.top : 0) + hit.domY;
      var pointerDetail = {
        htmlID: hit.id,
        targetID: hit.targetID,
        type: type,
        uvX: hit.uvX,
        uvY: hit.uvY,
        localX: hit.domX,
        localY: hit.domY,
        domX: hit.domX,
        domY: hit.domY,
        deltaX: deltaX,
        deltaY: deltaY,
        width: hit.textureWidth,
        height: hit.textureHeight,
        distance: hit.distance,
        frontFace: hit.frontFace,
        targetTag: targetElement && targetElement.tagName ? String(targetElement.tagName).toLowerCase() : "",
        targetIDAttr: targetElement && targetElement.id ? String(targetElement.id) : "",
      };

      if (rootElement) {
        applySurfaceHitAttrs(rootElement, pointerDetail);
      }

      var wheelScrolled = false;
      if (type === "wheel") {
        if (hit.wheelScroll && rootElement) {
          wheelScrolled = applyWheelScrollToElement(targetElement || rootElement, rootElement, deltaX, deltaY);
        }
        if (targetElement && typeof targetElement.dispatchEvent === "function") {
          targetElement.dispatchEvent(createDOMEvent("wheel", pointerDetail, {
            bubbles: true,
            clientX: clientX,
            clientY: clientY,
            deltaX: deltaX,
            deltaY: deltaY,
          }));
        }
      } else {
        var domEventType = type === "hover" ? "pointermove" : type;
        if (targetElement && typeof targetElement.dispatchEvent === "function") {
          targetElement.dispatchEvent(createDOMEvent(domEventType, pointerDetail, {
            bubbles: true,
            clientX: clientX,
            clientY: clientY,
            button: toFiniteNumber(eventInit && eventInit.button, 0),
          }));
        }
        if (type === "pointerdown") {
          downSurfaceID = hit.id;
          downElement = targetElement;
        } else if (type === "pointerup") {
          if (attachedCanvases === 0 && downSurfaceID === hit.id && (!downElement || downElement === targetElement)) {
            if (targetElement && typeof targetElement.dispatchEvent === "function") {
              targetElement.dispatchEvent(createDOMEvent("click", pointerDetail, {
                bubbles: true,
                clientX: clientX,
                clientY: clientY,
                button: 0,
              }));
            }
          }
          downSurfaceID = "";
          downElement = null;
        }
      }

      if (rootElement && typeof rootElement.dispatchEvent === "function") {
        rootElement.dispatchEvent(createDOMEvent("gosx:scene-html-texture-pointer", pointerDetail, { bubbles: true }));
      }
      if (type === "click" || type === "pointerdown" || type === "pointerup" || type === "wheel" || ((type === "hover" || type === "pointermove") && hoverTransition)) {
        onDirty(hit.id, type);
      }

      return Object.assign({}, pointerDetail, {
        routed: true,
        targetElement: targetElement,
        wheelScrolled: wheelScrolled,
      });
    }

    function attachToCanvas(canvas: any, readRayForEvent: (event: any) => any): () => void {
      if (!canvas || typeof canvas.addEventListener !== "function" || typeof readRayForEvent !== "function") {
        return function() {};
      }
      var downX = 0, downY = 0;
      var handlers: Array<[string, (event: any) => void, any]> = [
        ["pointermove", function(ev: any) { routePointerEvent("pointermove", readRayForEvent(ev), ev); }, false],
        ["pointerdown", function(ev: any) { downX = ev?.clientX || 0; downY = ev?.clientY || 0; routePointerEvent("pointerdown", readRayForEvent(ev), ev); }, false],
        ["pointerup", function(ev: any) { routePointerEvent("pointerup", readRayForEvent(ev), ev); }, false],
        // A click that ends a drag of the camera is not a click on the panel.
        ["click", function(ev: any) { if (Math.hypot((ev?.clientX || 0) - downX, (ev?.clientY || 0) - downY) <= 5) routePointerEvent("click", readRayForEvent(ev), ev); }, false],
        ["wheel", function(ev: any) {
          var res = routePointerEvent("wheel", readRayForEvent(ev), ev);
          if (res && res.wheelScrolled && ev) {
            ev.preventDefault?.();
            ev.stopImmediatePropagation?.(); // the camera does not zoom too
          }
        }, { passive: false, capture: true }],
        ["pointerleave", function() { routePointerEvent("leave", null); }, false],
      ];
      attachedCanvases += 1;
      for (var i = 0; i < handlers.length; i += 1) {
        canvas.addEventListener(handlers[i][0], handlers[i][1], handlers[i][2]);
      }
      var detached = false;
      var detach = function() {
        if (detached) return;
        detached = true;
        attachedCanvases = Math.max(0, attachedCanvases - 1);
        for (var j = 0; j < handlers.length; j += 1) {
          if (typeof canvas.removeEventListener === "function") {
            canvas.removeEventListener(handlers[j][0], handlers[j][1], handlers[j][2]);
          }
        }
      };
      cleanups.push(detach);
      return detach;
    }

    return {
      routePointerEvent: routePointerEvent,
      attachToCanvas: attachToCanvas,
      getState: function() {
        return {
          hoveredSurfaceID: hoveredSurfaceID,
          downSurfaceID: downSurfaceID,
          disposed: disposed,
        };
      },
      dispose: function() {
        disposed = true;
        clearHover("", null);
        downSurfaceID = "";
        downElement = null;
        for (var i = 0; i < cleanups.length; i += 1) {
          cleanups[i]();
        }
        cleanups.length = 0;
      },
    };
  }

  var api = {
    schema: "gosx.scene3d.html_surface.v2",
    uvToDOMCoordinates: uvToDOMCoordinates,
    raycastQuadUV: raycastQuadUV,
    raycastHTMLSurfaceQuads: raycastHTMLSurfaceQuads,
    resolveHTMLSurfaceDOMTarget: resolveHTMLSurfaceDOMTarget,
    prepareWebGPUSafeHTMLTextureSource: prepareWebGPUSafeHTMLTextureSource,
    uploadHTMLSurfaceToWebGPU: uploadHTMLSurfaceToWebGPU,
    createRouter: createSceneHTMLSurfaceRouter,
  };

  if (typeof window !== "undefined") {
    (window as any).__gosx_scene3d_html_surface_api = api;
    (window as any).__gosx_scene3d_html_surface = api;
  }
  if (typeof globalThis !== "undefined") {
    (globalThis as any).createSceneHTMLSurfaceRouter = createSceneHTMLSurfaceRouter;
  }
})();
