function sceneOverlayHDRPolicy(settings?: any): any {
  const config = settings || (typeof window !== "undefined" ? (window as any).__gosx_scene3d_overlay_hdr : null);
  const enabled = config === true || Boolean(config && (config.enabled === true || config.hdr === true || config.edr === true));
  const paperWhiteNits = Math.max(40, Math.min(1000, Number(config && config.paperWhiteNits) || 80));
  const brightness = enabled ? Math.max(0.5, Math.min(4, paperWhiteNits / 80)) : 1;
  return {
    enabled,
    paperWhiteNits,
    brightness,
    filter: enabled ? "brightness(" + brightness + ")" : "",
    blendMode: "normal",
    isolation: enabled ? "isolate" : "",
  };
}

// createSceneOverlayCover says for each label, sprite and HTML element with
// Occlude whether an opaque mesh covers its point. The point decides, not the
// box of the mesh as for lines: a floor is larger than what it hides.
//
// The cost is elements times triangles, so a frame tests a limited number of
// triangles. The elements take turns, and the rest keep their last answer.
function createSceneOverlayCover() {
  const trianglesPerFrame = 100000;
  const answers = new Map<string, any>(), poses = new WeakMap<any, Float32Array>();
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  let frame = 0, turn = 0, turnFrame = 0, spent = 0, waiting = false, changed = false, scene = 0;
  let meshes: any[] | null = null, shapes = new Map<any, any>();

  // follow notes when a mesh moves between two frames of one turn: the answers
  // of the frames before are then old, whatever the later ones say.
  function follow(list: any[]) {
    let now = 0;
    for (const mesh of list) {
      const box = mesh.bounds || {};
      for (const values of [[box.minX, box.minY, box.minZ, box.maxX, box.maxY, box.maxZ], mesh.transforms || mesh.modelMatrix || [], mesh.skin?.jointMatrices || []])
        for (let i = 0; i < values.length; i++) now = now * 0.99999 + values[i];
    }
    if (!Object.is(now, scene) && turnFrame !== frame) changed = true;
    scene = now;
  }

  // posed moves the bind pose by the joints, as the skinning shaders do. The
  // parts of a character share a skin, so each part has a buffer of its own.
  function posed(mesh: any): Float32Array {
    const { positions, joints, weights, count } = mesh.vertices, matrices = mesh.skin.jointMatrices;
    const owner = mesh.resourceOwner || mesh;
    let out = poses.get(owner);
    if (out?.length !== count * 3) poses.set(owner, out = new Float32Array(count * 3));
    else out.fill(0);
    for (let i = 0; i < count * 4; i++) {
      const weight = weights[i], m = joints[i] * 16, to = (i >> 2) * 3;
      if (!weight || m + 16 > matrices.length) continue;
      const x = positions[to], y = positions[to + 1], z = positions[to + 2];
      for (let axis = 0; axis < 3; axis++) out[to + axis] += weight * (matrices[m + axis] * x + matrices[m + axis + 4] * y + matrices[m + axis + 8] * z + matrices[m + axis + 12]);
    }
    spent += count;
    return out;
  }

  // shapeOf is the geometry of a mesh in this frame, with a sphere around it.
  function shapeOf(mesh: any, bundle: any): any {
    let shape = shapes.get(mesh);
    if (shape) return shape;
    const own = mesh.transforms || mesh.directVertices, first = own ? 0 : mesh.vertexOffset * 3;
    const positions = (own ? mesh.skin ? posed(mesh) : mesh.vertices?.positions : bundle.worldMeshPositions) || [];
    const count = Math.min(own ? mesh.vertices?.count || 0 : mesh.vertexCount, (positions.length - first) / 3);
    const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < count * 3; i++) {
      const value = positions[first + i], axis = i % 3;
      if (value < low[axis]) low[axis] = value;
      if (value > high[axis]) high[axis] = value;
    }
    const x = (low[0] + high[0]) / 2, y = (low[1] + high[1]) / 2, z = (low[2] + high[2]) / 2;
    let radius = 0;
    for (let i = first; i < first + count * 3; i += 3) radius = Math.max(radius, (positions[i] - x) ** 2 + (positions[i + 1] - y) ** 2 + (positions[i + 2] - z) ** 2);
    spent += count / 3;
    const indices = own && mesh.vertices.indices?.length >= 3 ? mesh.vertices.indices : null;
    shape = { positions, first, indices, total: indices ? indices.length : count, x, y, z, radius: radius * 1.0001 };
    shapes.set(mesh, shape);
    return shape;
  }

  // hit is where the ray meets a triangle of the shape before the limit, or 0.
  // Any such triangle will do, so it stops at the first.
  function hit(shape: any, matrix: any, base: number, ray: any, limit: number): number {
    const [ax, ay, az, , bx, by, bz, , cx, cy, cz, , wx, wy, wz] = matrix.slice(base, base + 16);
    const bcx = by * cz - bz * cy, bcy = bz * cx - bx * cz, bcz = bx * cy - by * cx, det = ax * bcx + ay * bcy + az * bcz;
    if (!det) return 0;
    // The ray in the space of the mesh, where its distances stay the same.
    const local = (x: number, y: number, z: number) => [(x * bcx + y * bcy + z * bcz) / det,
      (x * (cy * az - cz * ay) + y * (cz * ax - cx * az) + z * (cx * ay - cy * ax)) / det, (x * (ay * bz - az * by) + y * (az * bx - ax * bz) + z * (ax * by - ay * bx)) / det];
    const { positions, first, indices, total } = shape, { origin, dir } = ray;
    const [ox, oy, oz] = local(origin.x - wx, origin.y - wy, origin.z - wz), [dx, dy, dz] = local(dir.x, dir.y, dir.z);
    const sx = ox - shape.x, sy = oy - shape.y, sz = oz - shape.z;
    const a = dx * dx + dy * dy + dz * dz, b = sx * dx + sy * dy + sz * dz, root = Math.sqrt(b * b - a * (sx * sx + sy * sy + sz * sz - shape.radius));
    if (!(root - b > 0) || (-b - root) / a > limit) return 0;
    for (let i = 0; i + 2 < total; i += 3) {
      const p = first + (indices ? indices[i] : i) * 3, q = first + (indices ? indices[i + 1] : i + 1) * 3, r = first + (indices ? indices[i + 2] : i + 2) * 3;
      const px = positions[p], py = positions[p + 1], pz = positions[p + 2];
      const ux = positions[q] - px, uy = positions[q + 1] - py, uz = positions[q + 2] - pz, vx = positions[r] - px, vy = positions[r + 1] - py, vz = positions[r + 2] - pz;
      const nx = dy * vz - dz * vy, ny = dz * vx - dx * vz, nz = dx * vy - dy * vx, scale = 1 / (ux * nx + uy * ny + uz * nz);
      const tx = ox - px, ty = oy - py, tz = oz - pz, u = (tx * nx + ty * ny + tz * nz) * scale;
      if (!(u >= -1e-6 && u <= 1.000001)) continue;
      const mx = ty * uz - tz * uy, my = tz * ux - tx * uz, mz = tx * uy - ty * ux, v = (dx * mx + dy * my + dz * mz) * scale;
      if (!(v >= -1e-6 && u + v <= 1.000001)) continue;
      const distance = (vx * mx + vy * my + vz * mz) * scale;
      if (distance > 0 && distance < limit) { spent += i / 3; return distance; }
    }
    spent += total / 3;
    return 0;
  }

  // firstHit is the distance of a triangle in front of the point, or 0.
  function firstHit(bundle: any, at: any, depth: number, width: number, height: number): number {
    const api = (window as any).__gosx_scene3d_api, camera = bundle.camera, ray = api.sceneScreenToRay(at.x, at.y, width, height, camera), { origin, dir: to } = ray;
    const near = -api.sceneCameraLocalPoint(origin, camera).z, step = -api.sceneCameraLocalPoint({ x: origin.x + to.x, y: origin.y + to.y, z: origin.z + to.z }, camera).z - near;
    const limit = (depth - 0.05 - near) / step;
    // A crowd is posed on the graphics card, so only there is its shape known.
    if (!meshes) follow(meshes = [...bundle.meshObjects || [], ...(bundle.instancedMeshes || []).filter((mesh: any) => mesh._gosxObjectBatch)]
      .filter((mesh: any) => mesh.renderPass === "opaque" && !mesh.viewCulled && !mesh._crowdBatch && !mesh._crowdSkin));
    for (const mesh of meshes) {
      const box = mesh.bounds;
      // The box of a skinned mesh is that of its bind pose.
      if (!mesh.skin && !(box && api.sceneRayIntersectAABB(ray, { x: box.minX, y: box.minY, z: box.minZ }, { x: box.maxX, y: box.maxY, z: box.maxZ }))) continue;
      const shape = shapeOf(mesh, bundle), matrices = mesh.transforms || mesh.directVertices && mesh.modelMatrix || identity;
      for (let i = 0; i < (mesh.transforms ? mesh.count : 1); i++) {
        if (mesh.sourceObjects && !mesh.sourceObjects[i]) continue; // a vacated slot
        const distance = hit(shape, matrices, i * 16, ray, limit);
        if (distance) return distance;
      }
    }
    return 0;
  }

  return {
    begin() {
      frame++;
      spent = 0; meshes = null; shapes.clear();
      if (!waiting) { turn++; turnFrame = frame; changed = false; }
      waiting = false;
    },
    covers(key: string, bundle: any, at: any, depth: number, width: number, height: number): boolean {
      const place = depth + at.x + at.y;
      let answer = answers.get(key);
      if (!answer) answers.set(key, answer = { hidden: true, turn: 0, frame: 0, place });
      answer.frame = frame;
      if (answer.turn === turn) {
        if (!Object.is(place, answer.place)) changed = true;
        return answer.hidden;
      }
      if (spent >= trianglesPerFrame) { waiting = true; return answer.hidden; }
      answer.hidden = firstHit(bundle, at, depth, width, height) > 0;
      answer.turn = turn; answer.place = place;
      return answer.hidden;
    },
    // end says whether another frame is needed, also in a still scene: elements
    // wait for their turn, or some answers of a turn come from an older picture.
    end(): boolean {
      for (const [key, answer] of answers) if (answer.frame !== frame) answers.delete(key);
      return waiting || changed;
    },
  };
}

function createSceneOverlayDom(host: any) {
  const {
    applyTextLayoutPresentation, clamp01, clearChildren, gosxTextLayoutRevision,
    layoutBrowserText, normalizeSceneHTMLMode, normalizeSceneHTMLPointerEvents,
    normalizeSceneLabelAlign, normalizeSceneLabelCollision, normalizeSceneLabelWhiteSpace,
    normalizeSceneSpriteFit, normalizeTextLayoutOverflow, sceneLabelLayoutCacheLimit,
    sceneNumber, sceneObjectDepthCenter, scenePointInPolygon, sceneProjectedObjectHull,
    sceneProjectedObjectSegments, sceneProjectedSegmentsBounds, sceneStateHTML, setAttrValue,
    setStyleValue,
  } = host;
// overlay-dom.ts — the Scene3D DOM overlay: labels, sprites, HTML elements and HTML textures.
// @ts-check
//
// Projects scene-space anchors to screen space, lays out label text through
// the text-layout engine, resolves overlap by priority, and writes real DOM
// elements over the canvas. The HTML-texture path rasterizes an overlay
// element into a GPU texture instead.
//
// This file is a gate candidate: the server knows whether the scene declares
// any labels, sprites or html entries.

/**
 * @typedef {object} GoSXSceneDOMOverlayController
 * @property {HTMLElement|null} root
 * @property {() => void} dispose
 */
  function sceneLabelLayoutKey(label: any) {
    return [
      gosxTextLayoutRevision(),
      label.text,
      label.font,
      sceneNumber(label.maxWidth, 180),
      Math.max(0, Math.floor(sceneNumber(label.maxLines, 0))),
      normalizeTextLayoutOverflow(label.overflow),
      normalizeSceneLabelWhiteSpace(label.whiteSpace),
      sceneNumber(label.lineHeight, 18),
      normalizeSceneLabelAlign(label.textAlign),
    ].join("\n");
  }

  function sceneMeasureTextWidth(font: any, text: any) {
    if (typeof window.__gosx_measure_text_batch !== "function") {
      return String(text || "").length * 8;
    }
    try {
      const raw = window.__gosx_measure_text_batch(font, JSON.stringify([String(text || "")]));
      const widths = typeof raw === "string" ? JSON.parse(raw) : raw;
      return Array.isArray(widths) && widths.length > 0 ? sceneNumber(widths[0], String(text || "").length * 8) : String(text || "").length * 8;
    } catch (_error) {
      return String(text || "").length * 8;
    }
  }

  function fallbackSceneLabelLayout(label: any) {
    const text = String(label.text || "");
    const lineHeight = sceneNumber(label.lineHeight, 18);
    const layout = layoutBrowserText(
      text,
      label.font,
      sceneNumber(label.maxWidth, 180),
      normalizeSceneLabelWhiteSpace(label.whiteSpace),
      lineHeight,
      {
        maxLines: Math.max(0, Math.floor(sceneNumber(label.maxLines, 0))),
        overflow: normalizeTextLayoutOverflow(label.overflow),
      },
    );
    if (layout && Array.isArray(layout.lines)) {
      return layout;
    }
    // layoutBrowserText comes from window.__gosx_runtime_api. A bundle mix
    // without that bridge — a Scene3D chunk loaded beside a runtime that never
    // published the text-layout API — makes it return null, and every caller of
    // layoutSceneLabel then reads layout.lines on null and throws. Return a
    // single-line layout so a label degrades to unwrapped text instead.
    return {
      lines: [{ text: text }],
      maxLineWidth: 0,
      height: lineHeight,
      truncated: false,
    };
  }

  function layoutSceneLabel(label: any, layoutCache: any) {
    const revision = gosxTextLayoutRevision();
    if (layoutCache.__gosxRevision !== revision) {
      layoutCache.clear();
      layoutCache.__gosxRevision = revision;
    }
    const cacheKey = sceneLabelLayoutKey(label);
    if (layoutCache.has(cacheKey)) {
      return {
        key: cacheKey,
        value: layoutCache.get(cacheKey),
      };
    }

    let layout = null;
    if (typeof window.__gosx_text_layout === "function") {
      try {
        layout = window.__gosx_text_layout(
          label.text,
          label.font,
          sceneNumber(label.maxWidth, 180),
          normalizeSceneLabelWhiteSpace(label.whiteSpace),
          sceneNumber(label.lineHeight, 18),
          {
            maxLines: Math.max(0, Math.floor(sceneNumber(label.maxLines, 0))),
            overflow: normalizeTextLayoutOverflow(label.overflow),
          },
        );
      } catch (error) {
        console.error("[gosx] scene label layout failed:", error);
      }
    }

    if (!layout || !Array.isArray(layout.lines)) {
      layout = fallbackSceneLabelLayout(label);
    }
    if (layoutCache.size >= sceneLabelLayoutCacheLimit) {
      const oldest = layoutCache.keys().next();
      if (!oldest.done) {
        layoutCache.delete(oldest.value);
      }
    }
    layoutCache.set(cacheKey, layout);
    return {
      key: cacheKey,
      value: layout,
    };
  }

  const sceneLabelPaddingX = 10;
  const sceneLabelPaddingY = 8;

  function sceneLabelBoxMetrics(label: any, layout: any) {
    const contentWidth = Math.max(
      1,
      Math.min(
        sceneNumber(label.maxWidth, 180),
        Math.max(1, Math.ceil(sceneNumber(layout && layout.maxLineWidth, 0) || sceneMeasureTextWidth(label.font, label.text)))
      )
    );
    const contentHeight = Math.max(
      sceneNumber(label.lineHeight, 18),
      Math.ceil(sceneNumber(layout && layout.height, sceneNumber(label.lineHeight, 18)))
    );
    return {
      contentWidth,
      contentHeight,
      totalWidth: contentWidth + (sceneLabelPaddingX * 2),
      totalHeight: contentHeight + (sceneLabelPaddingY * 2),
      maxTotalWidth: Math.max(contentWidth + (sceneLabelPaddingX * 2), sceneNumber(label.maxWidth, 180) + (sceneLabelPaddingX * 2)),
    };
  }

  function sceneLabelBounds(label: any, metrics: any) {
    const anchorX = sceneNumber(label.anchorX, 0.5);
    const anchorY = sceneNumber(label.anchorY, 1);
    const anchorPointX = sceneNumber(label.position && label.position.x, 0) + sceneNumber(label.offsetX, 0);
    const anchorPointY = sceneNumber(label.position && label.position.y, 0) + sceneNumber(label.offsetY, 0);
    const left = anchorPointX - (anchorX * metrics.totalWidth);
    const top = anchorPointY - (anchorY * metrics.totalHeight);
    return {
      left,
      top,
      right: left + metrics.totalWidth,
      bottom: top + metrics.totalHeight,
      anchor: { x: anchorPointX, y: anchorPointY },
      center: { x: left + (metrics.totalWidth / 2), y: top + (metrics.totalHeight / 2) },
    };
  }

  function sceneRectArea(box: any) {
    if (!box) {
      return 0;
    }
    return Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);
  }

  function sceneRectOverlapArea(a: any, b: any) {
    if (!a || !b) {
      return 0;
    }
    const overlapX = Math.max(0, Math.min(a.right, b.maxX == null ? b.right : b.maxX) - Math.max(a.left, b.minX == null ? b.left : b.minX));
    const overlapY = Math.max(0, Math.min(a.bottom, b.maxY == null ? b.bottom : b.maxY) - Math.max(a.top, b.minY == null ? b.top : b.minY));
    return overlapX * overlapY;
  }

  function sceneRectsIntersect(a: any, b: any) {
    return sceneRectOverlapArea(a, b) > 0;
  }

  function sceneBoundsContainPoint(bounds: any, point: any) {
    if (!bounds || !point) {
      return false;
    }
    return point.x >= bounds.minX && point.x <= bounds.maxX && point.y >= bounds.minY && point.y <= bounds.maxY;
  }

  function buildSceneLabelOccluders(bundle: any, width: any, height: any) {
    if (!bundle || !bundle.camera || !Array.isArray(bundle.objects) || !bundle.objects.length) {
      return [];
    }
    var frame = bundle.frameId != null ? bundle.frameId : (bundle.frame != null ? bundle.frame : bundle.timestamp);
    var cached = bundle.__gosxSceneLabelOccluderCache;
    if (cached && cached.width === width && cached.height === height && cached.camera === bundle.camera && cached.objects === bundle.objects && (frame == null || cached.frame === frame)) {
      return cached.value;
    }
    const occluders = [];
    for (const object of bundle.objects) {
      if (!object || object.viewCulled) {
        continue;
      }
      const segments = sceneProjectedObjectSegments(bundle, object, width, height);
      if (!segments.length) {
        continue;
      }
      const bounds = sceneProjectedSegmentsBounds(segments);
      if (!bounds) {
        continue;
      }
      occluders.push({
        depth: sceneNumber(object.depthCenter, sceneObjectDepthCenter(object, bundle.camera)),
        bounds,
        hull: sceneProjectedObjectHull(segments),
      });
    }
    occluders.sort(function(a, b) {
      return a.depth - b.depth;
    });
    bundle.__gosxSceneLabelOccluderCache = { frame, width, height, camera: bundle.camera, objects: bundle.objects, value: occluders };
    return occluders;
  }

  const covers = new WeakMap<any, any>();
  function overlayCover(layer: any): any {
    if (!covers.has(layer)) covers.set(layer, createSceneOverlayCover());
    return covers.get(layer);
  }

  function sceneOverlayOccluded(entry: any, occluders: any, item: any, kind: string, layer: any, bundle: any, width: number, height: number) {
    if (!item?.occlude) {
      return false;
    }
    const depth = sceneNumber(entry.depth, 0), box = entry.box;
    return occluders.some(({ bounds, hull, depth: front }: any) => front <= depth + 0.05 && sceneRectsIntersect(box, bounds) && (
      sceneBoundsContainPoint(bounds, box.anchor) || scenePointInPolygon(box.center, hull)
      || sceneRectOverlapArea(box, bounds) / Math.max(1, sceneRectArea(box)) >= 0.28
    )) || overlayCover(layer).covers(kind + entry.id, bundle, item.position, depth, width, height);
  }

  function sceneLabelPriorityCompare(a: any, b: any) {
    const priorityDiff = sceneNumber(b && b.label && b.label.priority, 0) - sceneNumber(a && a.label && a.label.priority, 0);
    if (Math.abs(priorityDiff) > 0.001) {
      return priorityDiff;
    }
    const depthDiff = sceneNumber(a && a.label && a.label.depth, 0) - sceneNumber(b && b.label && b.label.depth, 0);
    if (Math.abs(depthDiff) > 0.001) {
      return depthDiff;
    }
    return sceneNumber(a && a.order, 0) - sceneNumber(b && b.order, 0);
  }

  function prepareSceneLabelEntries(layer: any, bundle: any, layoutCache: any, width: any, height: any) {
    const labels = bundle && Array.isArray(bundle.labels) ? bundle.labels : [];
    const occluders = buildSceneLabelOccluders(bundle, width, height);
    const entries = [];
    for (let index = 0; index < labels.length; index += 1) {
      const label = labels[index];
      if (!label || typeof label.text !== "string" || label.text.trim() === "") {
        continue;
      }
      const layout = layoutSceneLabel(label, layoutCache);
      const metrics = sceneLabelBoxMetrics(label, layout.value);
      const box = sceneLabelBounds(label, metrics);
      entries.push({
        id: label.id || ("scene-label-" + index),
        order: index,
        label,
        depth: sceneNumber(label.depth, 0),
        layoutKey: layout.key,
        layout: layout.value,
        metrics,
        box,
        occluded: false,
        hidden: false,
      });
    }

    const sorted = entries.slice().sort(sceneLabelPriorityCompare);
    const occupied = [];
    for (const entry of sorted) {
      entry.occluded = sceneOverlayOccluded(entry, occluders, entry.label, "label", layer, bundle, width, height);
      if (entry.occluded) {
        entry.hidden = true;
        continue;
      }
      if (normalizeSceneLabelCollision(entry.label.collision) !== "allow") {
        for (const prior of occupied) {
          if (sceneRectsIntersect(entry.box, prior)) {
            entry.hidden = true;
            break;
          }
        }
      }
      if (!entry.hidden) {
        occupied.push(entry.box);
      }
    }

    return entries;
  }

  function sceneSpriteBounds(sprite: any) {
    const anchorX = sceneNumber(sprite.anchorX, 0.5);
    const anchorY = sceneNumber(sprite.anchorY, 0.5);
    const spriteWidth = Math.max(1, sceneNumber(sprite.width, 1));
    const spriteHeight = Math.max(1, sceneNumber(sprite.height, 1));
    const anchorPointX = sceneNumber(sprite.position && sprite.position.x, 0) + sceneNumber(sprite.offsetX, 0);
    const anchorPointY = sceneNumber(sprite.position && sprite.position.y, 0) + sceneNumber(sprite.offsetY, 0);
    const left = anchorPointX - (anchorX * spriteWidth);
    const top = anchorPointY - (anchorY * spriteHeight);
    return {
      left,
      top,
      right: left + spriteWidth,
      bottom: top + spriteHeight,
      anchor: { x: anchorPointX, y: anchorPointY },
      center: { x: left + (spriteWidth / 2), y: top + (spriteHeight / 2) },
    };
  }

  function sceneSpritePriorityCompare(a: any, b: any) {
    const priorityDiff = sceneNumber(b && b.sprite && b.sprite.priority, 0) - sceneNumber(a && a.sprite && a.sprite.priority, 0);
    if (Math.abs(priorityDiff) > 0.001) {
      return priorityDiff;
    }
    const depthDiff = sceneNumber(a && a.sprite && a.sprite.depth, 0) - sceneNumber(b && b.sprite && b.sprite.depth, 0);
    if (Math.abs(depthDiff) > 0.001) {
      return depthDiff;
    }
    return sceneNumber(a && a.order, 0) - sceneNumber(b && b.order, 0);
  }

  function prepareSceneSpriteEntries(layer: any, bundle: any, width: any, height: any) {
    const sprites = bundle && Array.isArray(bundle.sprites) ? bundle.sprites : [];
    const occluders = buildSceneLabelOccluders(bundle, width, height);
    const entries = [];
    for (let index = 0; index < sprites.length; index += 1) {
      const sprite = sprites[index];
      if (!sprite || typeof sprite.src !== "string" || sprite.src.trim() === "") {
        continue;
      }
      const box = sceneSpriteBounds(sprite);
      entries.push({
        id: sprite.id || ("scene-sprite-" + index),
        order: index,
        sprite,
        depth: sceneNumber(sprite.depth, 0),
        box,
        occluded: false,
        hidden: false,
      });
    }
    const sorted = entries.slice().sort(sceneSpritePriorityCompare);
    for (const entry of sorted) {
      entry.occluded = sceneOverlayOccluded(entry, occluders, entry.sprite, "sprite", layer, bundle, width, height);
      if (entry.occluded) {
        entry.hidden = true;
      }
    }
    return entries;
  }

  function renderSceneLabelElement(element: any, label: any, layoutKey: any, layout: any, metrics: any, box: any, hidden: any, occluded: any) {
    const align = normalizeSceneLabelAlign(label.textAlign);
    const whiteSpace = normalizeSceneLabelWhiteSpace(label.whiteSpace);
    const zIndex = Math.max(1, 1000 + Math.round(sceneNumber(label.priority, 0) * 10) - Math.round(sceneNumber(label.depth, 0) * 10));

    setAttrValue(element, "data-gosx-scene-label", label.id || "");
    setAttrValue(element, "aria-hidden", "true");
    setAttrValue(element, "class", label.className ? ("gosx-scene-label " + label.className) : "gosx-scene-label");
    setAttrValue(element, "data-gosx-scene-label-collision", normalizeSceneLabelCollision(label.collision));
    setAttrValue(element, "data-gosx-scene-label-occlude", label.occlude ? "true" : "false");
    setAttrValue(element, "data-gosx-scene-label-occluded", occluded ? "true" : "false");
    setAttrValue(element, "data-gosx-scene-label-visibility", hidden ? "hidden" : "visible");
    setAttrValue(element, "data-gosx-scene-label-priority", sceneNumber(label.priority, 0));
    setAttrValue(element, "data-gosx-scene-label-depth", sceneNumber(label.depth, 0));
    setAttrValue(element, "data-gosx-scene-label-truncated", layout && layout.truncated ? "true" : "false");
    setStyleValue(element.style, "opacity", sceneNumber(label.opacity, 1) < 1 ? String(label.opacity) : "");

    if (element.__gosxLayoutKey !== layoutKey) applyTextLayoutPresentation(element, {
      font: label.font,
      whiteSpace: whiteSpace,
      lineHeight: sceneNumber(label.lineHeight, 18),
      maxLines: Math.max(0, Math.floor(sceneNumber(label.maxLines, 0))),
      overflow: normalizeTextLayoutOverflow(label.overflow),
      maxWidth: sceneNumber(label.maxWidth, 180),
    }, layout, {
      role: "label",
      surface: "scene3d",
      state: "ready",
      align: align,
      revision: gosxTextLayoutRevision(),
    });

    setStyleValue(element.style, "--gosx-scene-label-left", box.anchor.x + "px");
    setStyleValue(element.style, "--gosx-scene-label-top", box.anchor.y + "px");
    setStyleValue(element.style, "--gosx-scene-label-anchor-x", String(sceneNumber(label.anchorX, 0.5)));
    setStyleValue(element.style, "--gosx-scene-label-anchor-y", String(sceneNumber(label.anchorY, 1)));
    setStyleValue(element.style, "--gosx-scene-label-width", metrics.totalWidth + "px");
    setStyleValue(element.style, "--gosx-scene-label-max-width", metrics.maxTotalWidth + "px");
    setStyleValue(element.style, "--gosx-scene-label-height", metrics.totalHeight + "px");
    setStyleValue(element.style, "--gosx-scene-label-line-height", sceneNumber(label.lineHeight, 18) + "px");
    setStyleValue(element.style, "--gosx-scene-label-align", align);
    setStyleValue(element.style, "--gosx-scene-label-white-space", whiteSpace);
    setStyleValue(element.style, "--gosx-scene-label-font", label.font || '600 13px "IBM Plex Sans", "Segoe UI", sans-serif');
    setStyleValue(element.style, "--gosx-scene-label-color", label.color || "#ecf7ff");
    setStyleValue(element.style, "--gosx-scene-label-background", label.background || "rgba(8, 21, 31, 0.82)");
    setStyleValue(element.style, "--gosx-scene-label-border-color", label.borderColor || "rgba(141, 225, 255, 0.24)");
    setStyleValue(element.style, "--gosx-scene-label-z-index", String(zIndex));
    setStyleValue(element.style, "--gosx-scene-label-depth", String(sceneNumber(label.depth, 0)));
    element.__gosxTextLayout = layout;

    if (element.__gosxLayoutKey === layoutKey) {
      return;
    }

    clearChildren(element);
    const lines = Array.isArray(layout.lines) && layout.lines.length > 0 ? layout.lines : [{ text: label.text }];
    for (const line of lines) {
      const lineElement = document.createElement("div");
      lineElement.setAttribute("data-gosx-scene-label-line", "");
      lineElement.textContent = line && typeof line.text === "string" && line.text !== "" ? line.text : "\u00a0";
      if (whiteSpace !== "normal") {
        lineElement.style.whiteSpace = whiteSpace;
      }
      element.appendChild(lineElement);
    }
    element.__gosxLayoutKey = layoutKey;
  }

  function renderSceneLabels(layer: any, bundle: any, layoutCache: any, elements: any, width: any, height: any) {
    if (!layer) {
      return;
    }
    applySceneOverlayHDRPolicy(layer);

    overlayCover(layer).begin();
    const labels = prepareSceneLabelEntries(layer, bundle, layoutCache, width, height);
    const active = new Set();

    for (const entry of labels) {
      const id = entry.id;
      active.add(id);
      let element = elements.get(id);
      if (!element) {
        element = document.createElement("div");
        layer.appendChild(element);
        elements.set(id, element);
      }
      renderSceneLabelElement(element, entry.label, entry.layoutKey, entry.layout, entry.metrics, entry.box, entry.hidden, entry.occluded);
    }

    for (const [id, element] of elements.entries()) {
      if (active.has(id)) {
        continue;
      }
      if (element.parentNode === layer) {
        layer.removeChild(element);
      }
      elements.delete(id);
    }
  }

  function renderSceneSpriteElement(element: any, sprite: any, box: any, hidden: any, occluded: any) {
    const zIndex = Math.max(1, 1000 + Math.round(sceneNumber(sprite.priority, 0) * 10) - Math.round(sceneNumber(sprite.depth, 0) * 10));
    setAttrValue(element, "data-gosx-scene-sprite", sprite.id || "");
    setAttrValue(element, "aria-hidden", "true");
    setAttrValue(element, "class", sprite.className ? ("gosx-scene-sprite " + sprite.className) : "gosx-scene-sprite");
    setAttrValue(element, "data-gosx-scene-sprite-fit", normalizeSceneSpriteFit(sprite.fit));
    setAttrValue(element, "data-gosx-scene-sprite-occlude", sprite.occlude ? "true" : "false");
    setAttrValue(element, "data-gosx-scene-sprite-occluded", occluded ? "true" : "false");
    setAttrValue(element, "data-gosx-scene-sprite-visibility", hidden ? "hidden" : "visible");
    setAttrValue(element, "data-gosx-scene-sprite-priority", sceneNumber(sprite.priority, 0));
    setAttrValue(element, "data-gosx-scene-sprite-depth", sceneNumber(sprite.depth, 0));
    setStyleValue(element.style, "--gosx-scene-sprite-left", box.anchor.x + "px");
    setStyleValue(element.style, "--gosx-scene-sprite-top", box.anchor.y + "px");
    setStyleValue(element.style, "--gosx-scene-sprite-anchor-x", String(sceneNumber(sprite.anchorX, 0.5)));
    setStyleValue(element.style, "--gosx-scene-sprite-anchor-y", String(sceneNumber(sprite.anchorY, 0.5)));
    setStyleValue(element.style, "--gosx-scene-sprite-width", Math.max(1, sceneNumber(sprite.width, 1)) + "px");
    setStyleValue(element.style, "--gosx-scene-sprite-height", Math.max(1, sceneNumber(sprite.height, 1)) + "px");
    setStyleValue(element.style, "--gosx-scene-sprite-opacity", String(clamp01(sceneNumber(sprite.opacity, 1))));
    setStyleValue(element.style, "--gosx-scene-sprite-fit", normalizeSceneSpriteFit(sprite.fit));
    setStyleValue(element.style, "--gosx-scene-sprite-z-index", String(zIndex));
    setStyleValue(element.style, "--gosx-scene-sprite-depth", String(sceneNumber(sprite.depth, 0)));

    let image = element.firstChild;
    if (!image || image.tagName !== "IMG") {
      clearChildren(element);
      image = document.createElement("img");
      image.setAttribute("draggable", "false");
      image.setAttribute("alt", "");
      image.setAttribute("aria-hidden", "true");
      element.appendChild(image);
    }
    setAttrValue(image, "src", sprite.src || "");
    setStyleValue(image.style, "objectFit", normalizeSceneSpriteFit(sprite.fit) === "fill" ? "fill" : normalizeSceneSpriteFit(sprite.fit));
  }

  function renderSceneSprites(layer: any, bundle: any, elements: any, width: any, height: any) {
    if (!layer) {
      return;
    }
    applySceneOverlayHDRPolicy(layer);

    const sprites = prepareSceneSpriteEntries(layer, bundle, width, height);
    const active = new Set();
    for (const entry of sprites) {
      const id = entry.id;
      active.add(id);
      let element = elements.get(id);
      if (!element) {
        element = document.createElement("div");
        layer.appendChild(element);
        elements.set(id, element);
      }
      renderSceneSpriteElement(element, entry.sprite, entry.box, entry.hidden, entry.occluded);
    }
    for (const [id, element] of elements.entries()) {
      if (active.has(id)) {
        continue;
      }
      if (element.parentNode === layer) {
        layer.removeChild(element);
      }
      elements.delete(id);
    }
  }

  function sceneHTMLBounds(entry: any) {
    const anchorX = sceneNumber(entry.anchorX, 0.5);
    const anchorY = sceneNumber(entry.anchorY, 0.5);
    const htmlWidth = Math.max(1, sceneNumber(entry.width, 1));
    const htmlHeight = Math.max(1, sceneNumber(entry.height, 1));
    const anchorPointX = sceneNumber(entry.position && entry.position.x, 0) + sceneNumber(entry.offsetX, 0);
    const anchorPointY = sceneNumber(entry.position && entry.position.y, 0) + sceneNumber(entry.offsetY, 0);
    const left = anchorPointX - (anchorX * htmlWidth);
    const top = anchorPointY - (anchorY * htmlHeight);
    return {
      left,
      top,
      right: left + htmlWidth,
      bottom: top + htmlHeight,
      anchor: { x: anchorPointX, y: anchorPointY },
      center: { x: left + (htmlWidth / 2), y: top + (htmlHeight / 2) },
    };
  }

  function sceneHTMLPriorityCompare(a: any, b: any) {
    const priorityDiff = sceneNumber(b && b.html && b.html.priority, 0) - sceneNumber(a && a.html && a.html.priority, 0);
    if (Math.abs(priorityDiff) > 0.001) {
      return priorityDiff;
    }
    const depthDiff = sceneNumber(a && a.html && a.html.depth, 0) - sceneNumber(b && b.html && b.html.depth, 0);
    if (Math.abs(depthDiff) > 0.001) {
      return depthDiff;
    }
    return sceneNumber(a && a.order, 0) - sceneNumber(b && b.order, 0);
  }

  function prepareSceneHTMLEntries(layer: any, bundle: any, width: any, height: any) {
    const htmlEntries = bundle && Array.isArray(bundle.html) ? bundle.html : [];
    const occluders = buildSceneLabelOccluders(bundle, width, height);
    const entries = [];
    for (let index = 0; index < htmlEntries.length; index += 1) {
      const htmlEntry = htmlEntries[index];
      if (!htmlEntry || typeof htmlEntry.html !== "string" || htmlEntry.html.trim() === "") {
        continue;
      }
      const box = sceneHTMLBounds(htmlEntry);
      entries.push({
        id: htmlEntry.id || ("scene-html-" + index),
        order: index,
        html: htmlEntry,
        depth: sceneNumber(htmlEntry.depth, 0),
        box,
        occluded: false,
        hidden: false,
      });
    }
    const sorted = entries.slice().sort(sceneHTMLPriorityCompare);
    for (const entry of sorted) {
      entry.occluded = sceneOverlayOccluded(entry, occluders, entry.html, "html", layer, bundle, width, height);
      if (entry.occluded) {
        entry.hidden = true;
      }
    }
    return entries;
  }

  function sceneHTMLTextureSurfaceIsLive(htmlEntry: any) {
    return Boolean(
      htmlEntry &&
      normalizeSceneHTMLMode(htmlEntry.mode, "dom") === "texture" &&
      htmlEntry.textureReady &&
      htmlEntry.textureRasterized &&
      htmlEntry.textureRendererReady &&
      !htmlEntry.textureOverBudget
    );
  }

  function renderSceneHTMLElement(element: any, htmlEntry: any, box: any, hidden: any, occluded: any) {
    const zIndex = Math.max(1, 1000 + Math.round(sceneNumber(htmlEntry.priority, 0) * 10) - Math.round(sceneNumber(htmlEntry.depth, 0) * 10));
    const perspective = htmlEntry.perspective === true && normalizeSceneHTMLMode(htmlEntry.mode, "dom") === "dom";
    let isHidden = Boolean(hidden);
    if (element.__gosxHTMLMarkup !== htmlEntry.html) {
      element.innerHTML = htmlEntry.html;
      element.__gosxHTMLMarkup = htmlEntry.html;
    }
    setAttrValue(element, "data-gosx-scene-html", htmlEntry.id || "");
    setAttrValue(element, "class", htmlEntry.className ? ("gosx-scene-html " + htmlEntry.className) : "gosx-scene-html");
    setAttrValue(element, "data-gosx-scene-html-target", htmlEntry.target || "");
    setAttrValue(element, "data-gosx-scene-html-mode", htmlEntry.mode || "dom");
    setAttrValue(element, "data-gosx-scene-html-perspective", perspective ? "true" : "false");
    setAttrValue(element, "data-gosx-scene-html-perspective-error", htmlEntry.perspectiveError || (htmlEntry.perspective && !perspective ? "Perspective positioning applies only to DOM mode" : ""));
    setAttrValue(element, "data-gosx-scene-html-fallback", htmlEntry.fallback || "");
    setAttrValue(element, "data-gosx-scene-html-fallback-reason", htmlEntry.fallbackReason || "");
    // Raster keys may contain a complete data URL. This is renderer-owned
    // telemetry: avoid pulling the megabyte attribute back through the DOM
    // and comparing its contents on every camera frame.
    const textureKey = htmlEntry.textureKey || "";
    if (element.__gosxHTMLTextureKeyAttribute !== textureKey) {
      setAttrValue(element, "data-gosx-scene-html-texture-key", textureKey);
      element.__gosxHTMLTextureKeyAttribute = textureKey;
    }
    setAttrValue(element, "data-gosx-scene-html-texture-width", sceneNumber(htmlEntry.textureWidth, 0) > 0 ? sceneNumber(htmlEntry.textureWidth, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-height", sceneNumber(htmlEntry.textureHeight, 0) > 0 ? sceneNumber(htmlEntry.textureHeight, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-bytes", sceneNumber(htmlEntry.textureBytes, 0) > 0 ? sceneNumber(htmlEntry.textureBytes, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-cap-bytes", sceneNumber(htmlEntry.textureMaxBytes, 0) > 0 ? sceneNumber(htmlEntry.textureMaxBytes, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-over-budget", htmlEntry.textureOverBudget ? "true" : "false");
    setAttrValue(element, "data-gosx-scene-html-texture-ready", htmlEntry.textureReady ? "true" : "false");
    setAttrValue(element, "data-gosx-scene-html-texture-revision", sceneNumber(htmlEntry.textureRevision, 0) > 0 ? sceneNumber(htmlEntry.textureRevision, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-dirty", htmlEntry.textureDirty ? "true" : "false");
    setAttrValue(element, "data-gosx-scene-html-texture-dirty-bytes", sceneNumber(htmlEntry.textureDirtyBytes, 0) > 0 ? sceneNumber(htmlEntry.textureDirtyBytes, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-upload-pending-bytes", sceneNumber(htmlEntry.texturePendingUploadBytes, 0) > 0 ? sceneNumber(htmlEntry.texturePendingUploadBytes, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-manager", htmlEntry.textureManager || "");
    setAttrValue(element, "data-gosx-scene-html-texture-rasterized", htmlEntry.textureRasterized ? "true" : "false");
    setAttrValue(element, "data-gosx-scene-html-texture-renderer-ready", htmlEntry.textureRendererReady ? "true" : "false");
    setAttrValue(element, "data-gosx-scene-html-texture-upload-state", htmlEntry.textureUploadState || "idle");
    setAttrValue(element, "data-gosx-scene-html-texture-upload-failed", htmlEntry.textureUploadFailed ? "true" : "false");
    setAttrValue(element, "data-gosx-scene-html-texture-upload-bytes", sceneNumber(htmlEntry.textureUploadBytes, 0) > 0 ? sceneNumber(htmlEntry.textureUploadBytes, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-raster-width", sceneNumber(htmlEntry.textureRasterWidth, 0) > 0 ? sceneNumber(htmlEntry.textureRasterWidth, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-raster-height", sceneNumber(htmlEntry.textureRasterHeight, 0) > 0 ? sceneNumber(htmlEntry.textureRasterHeight, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-pixel-ratio", sceneNumber(htmlEntry.textureDevicePixelRatio, 0) > 0 ? sceneNumber(htmlEntry.textureDevicePixelRatio, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-style-sheets", sceneNumber(htmlEntry.textureStyleSheets, 0) > 0 ? sceneNumber(htmlEntry.textureStyleSheets, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-blocked-sheets", sceneNumber(htmlEntry.textureBlockedSheets, 0) > 0 ? sceneNumber(htmlEntry.textureBlockedSheets, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-font-faces", sceneNumber(htmlEntry.textureFontFaces, 0) > 0 ? sceneNumber(htmlEntry.textureFontFaces, 0) : "");
    setAttrValue(element, "data-gosx-scene-html-texture-font-state", htmlEntry.textureFontState || "");
    setAttrValue(
      element,
      "data-gosx-scene-html-texture-mirror",
      sceneHTMLTextureSurfaceIsLive(htmlEntry) ? "true" : "false"
    );
    setAttrValue(element, "data-gosx-scene-html-occlude", htmlEntry.occlude ? "true" : "false");
    setAttrValue(element, "data-gosx-scene-html-occluded", occluded ? "true" : "false");
    setAttrValue(element, "data-gosx-scene-html-priority", sceneNumber(htmlEntry.priority, 0));
    setAttrValue(element, "data-gosx-scene-html-depth", sceneNumber(htmlEntry.depth, 0));
    setAttrValue(element, "data-gosx-scene-html-pointer-events", normalizeSceneHTMLPointerEvents(htmlEntry.pointerEvents, "none"));
    setStyleValue(element.style, "--gosx-scene-html-left", perspective ? "0px" : box.anchor.x + "px");
    setStyleValue(element.style, "--gosx-scene-html-top", perspective ? "0px" : box.anchor.y + "px");
    setStyleValue(element.style, "--gosx-scene-html-anchor-x", perspective ? "0" : String(sceneNumber(htmlEntry.anchorX, 0.5)));
    setStyleValue(element.style, "--gosx-scene-html-anchor-y", perspective ? "0" : String(sceneNumber(htmlEntry.anchorY, 0.5)));
    setStyleValue(element.style, "--gosx-scene-html-width", perspective ? "auto" : Math.max(1, sceneNumber(htmlEntry.width, 1)) + "px");
    setStyleValue(element.style, "--gosx-scene-html-min-height", perspective ? "auto" : Math.max(1, sceneNumber(htmlEntry.height, 1)) + "px");
    setStyleValue(element.style, "--gosx-scene-html-opacity", String(clamp01(sceneNumber(htmlEntry.opacity, 1))));
    setStyleValue(element.style, "--gosx-scene-html-z-index", String(zIndex));
    setStyleValue(element.style, "--gosx-scene-html-depth", String(sceneNumber(htmlEntry.depth, 0)));
    setStyleValue(element.style, "--gosx-scene-html-pointer-events", normalizeSceneHTMLPointerEvents(htmlEntry.pointerEvents, "none"));
    if (perspective) {
      setStyleValue(element.style, "transform-origin", "0 0");
      const transform = sceneHTMLPerspectiveTransform.call(null, element, htmlEntry.perspectiveCorners);
      if (transform) {
        setStyleValue(element.style, "transform", transform);
      } else {
        setStyleValue(element.style, "transform", "none");
        isHidden = true;
      }
    } else {
      setStyleValue(element.style, "transform", "");
      setStyleValue(element.style, "transform-origin", "");
    }
    setStyleValue(element.style, "visibility", isHidden ? "hidden" : "visible");
    setAttrValue(element, "data-gosx-scene-html-visibility", isHidden ? "hidden" : "visible");
    setAttrValue(element, "aria-hidden", isHidden ? "true" : "false");
  }

  function sceneHTMLTextureTargetID(htmlEntry: any) {
    if (!htmlEntry || typeof htmlEntry !== "object") {
      return "";
    }
    if (typeof htmlEntry.target === "string" && htmlEntry.target.trim()) {
      return htmlEntry.target.trim();
    }
    if (typeof htmlEntry.targetID === "string" && htmlEntry.targetID.trim()) {
      return htmlEntry.targetID.trim();
    }
    return "";
  }

  function sceneHTMLTextureNumber(value: any, fallback: any) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function dispatchSceneHTMLTexturePointer(bundle: any, elements: any, detail: any) {
    if (!bundle || !elements || !detail || typeof detail !== "object") {
      return false;
    }
    const targetID = typeof detail.targetID === "string" ? detail.targetID.trim() : "";
    if (!targetID || !Array.isArray(bundle.html)) {
      return false;
    }
    let dispatched = false;
    for (const htmlEntry of bundle.html) {
      if (!htmlEntry || normalizeSceneHTMLMode(htmlEntry.mode, "dom") !== "texture") {
        continue;
      }
      const htmlTargetID = sceneHTMLTextureTargetID(htmlEntry);
      if (htmlTargetID !== targetID && htmlEntry.id !== targetID) {
        continue;
      }
      const id = htmlEntry.id || "";
      const element = elements.get(id);
      if (!element || typeof element.dispatchEvent !== "function") {
        continue;
      }
      const width = Math.max(1, sceneNumber(htmlEntry.textureWidth, sceneNumber(htmlEntry.width, 1)));
      const height = Math.max(1, sceneNumber(htmlEntry.textureHeight, sceneNumber(htmlEntry.height, 1)));
      const uvX = clamp01(sceneHTMLTextureNumber(detail.uvX, 0));
      const uvY = clamp01(sceneHTMLTextureNumber(detail.uvY, 0));
      const localX = uvX * width;
      const localY = uvY * height;
      const pointerDetail = {
        htmlID: id,
        targetID,
        type: typeof detail.type === "string" ? detail.type : "",
        pointerX: sceneHTMLTextureNumber(detail.pointerX, 0),
        pointerY: sceneHTMLTextureNumber(detail.pointerY, 0),
        uvX,
        uvY,
        localX,
        localY,
        width,
        height,
        fallback: htmlEntry.fallback || (normalizeSceneHTMLMode(htmlEntry.mode, "dom") === "texture" ? "dom-overlay" : ""),
        fallbackReason: htmlEntry.fallbackReason || (normalizeSceneHTMLMode(htmlEntry.mode, "dom") === "texture" ? "html-texture-manager-unavailable" : ""),
        scene: detail,
      };
      setAttrValue(element, "data-gosx-scene-html-hit-type", pointerDetail.type);
      setAttrValue(element, "data-gosx-scene-html-hit-target", pointerDetail.targetID);
      setAttrValue(element, "data-gosx-scene-html-hit-uv-x", pointerDetail.uvX);
      setAttrValue(element, "data-gosx-scene-html-hit-uv-y", pointerDetail.uvY);
      setAttrValue(element, "data-gosx-scene-html-hit-local-x", pointerDetail.localX);
      setAttrValue(element, "data-gosx-scene-html-hit-local-y", pointerDetail.localY);
      setStyleValue(element.style, "--gosx-scene-html-hit-uv-x", String(pointerDetail.uvX));
      setStyleValue(element.style, "--gosx-scene-html-hit-uv-y", String(pointerDetail.uvY));
      setStyleValue(element.style, "--gosx-scene-html-hit-local-x", pointerDetail.localX + "px");
      setStyleValue(element.style, "--gosx-scene-html-hit-local-y", pointerDetail.localY + "px");
      const event = typeof CustomEvent === "function"
        ? new CustomEvent("gosx:scene-html-texture-pointer", { detail: pointerDetail })
        : { type: "gosx:scene-html-texture-pointer", detail: pointerDetail };
      element.dispatchEvent(event);
      dispatched = true;
    }
    return dispatched;
  }

  const sceneHTMLTextureStates = new Set();

  function createSceneHTMLTextureState() {
    const state = {
      records: new Map(),
      revision: 0,
      disposed: 0,
      disposedBytes: 0,
      requestRender: null as any,
    };
    sceneHTMLTextureStates.add(state);
    return state;
  }

  function disposeSceneHTMLTextureState(state: any) {
    if (!state || !state.records) {
      return;
    }
    sceneHTMLTextureStates.delete(state);
    state.requestRender = null;
    state.records.clear();
  }

  function requestSceneHTMLTextureFontRefresh() {
    sceneHTMLTextureStates.forEach(function(state: any) {
      if (state && typeof state.requestRender === "function") {
        state.requestRender("html-texture-fonts");
      }
    });
  }

  function settleSceneHTMLTextureUpload(state: any, textureKey: any, loaded: any) {
    const key = typeof textureKey === "string" ? textureKey.trim() : "";
    if (!state || !state.records || !key) {
      return false;
    }
    let matched = false;
    state.records.forEach(function(record: any) {
      if (!record || record.textureKey !== key) {
        return;
      }
      record.rendererReady = loaded === true;
      record.uploadFailed = loaded !== true;
      record.uploadState = loaded === true ? "ready" : "failed";
      record.pendingUploadBytes = 0;
      matched = true;
    });
    return matched;
  }

  function sceneHTMLTextureLifecycleID(html: any, index: any) {
    if (html && typeof html.id === "string" && html.id.trim()) {
      return html.id.trim();
    }
    if (html && typeof html.textureKey === "string" && html.textureKey.trim()) {
      return html.textureKey.trim();
    }
    return "scene-html-" + index;
  }

  function sceneHTMLTextureCurrentDevicePixelRatio() {
    const dpr = sceneNumber(typeof window !== "undefined" ? window.devicePixelRatio : 1, 1);
    return dpr > 0 ? Math.min(4, dpr) : 1;
  }

  function applySceneHTMLTextureRasterFields(html: any, record: any) {
    if (!html || !record) {
      return;
    }
    html.textureRasterWidth = record.rasterWidth || 0;
    html.textureRasterHeight = record.rasterHeight || 0;
    html.textureDevicePixelRatio = record.devicePixelRatio || 0;
    html.textureStyleSheets = record.styleSheets || 0;
    html.textureBlockedSheets = record.blockedSheets || 0;
    html.textureFontFaces = record.fontFaces || 0;
    html.textureFontState = record.fontState || "";
  }

  function sceneHTMLTextureLifecycleSignature(html: any, record: any) {
    const textureKey = record && record.textureKey === (html && html.textureKey) && record.sourceKey
      ? record.sourceKey
      : (html && html.textureKey ? html.textureKey : "");
    return [
      textureKey,
      sceneNumber(html && html.textureWidth, 0),
      sceneNumber(html && html.textureHeight, 0),
      sceneNumber(html && html.textureBytes, 0),
      sceneNumber(html && html.textureMaxBytes, 0),
      sceneHTMLTextureCurrentDevicePixelRatio().toFixed(3),
      sceneHTMLTextureStyleCache.revision,
      host.sceneHTMLRevisions.token(record && record.id),
      html && html.html ? html.html : "",
    ].join("|");
  }

  function syncSceneHTMLTextureState(state: any, entries: any) {
    const lifecycle = { dirty: 0, dirtyBytes: 0, pendingUploadBytes: 0, disposed: 0, disposedBytes: 0, revision: 0 };
    if (!state || !state.records) {
      return lifecycle;
    }
    const active = new Set();
    for (let index = 0; index < entries.length; index += 1) {
      const html = entries[index] && entries[index].html;
      if (!html || normalizeSceneHTMLMode(html.mode, "dom") !== "texture") {
        continue;
      }
      const id = sceneHTMLTextureLifecycleID(html, index);
      active.add(id);
      let record = state.records.get(id);
      if (!record) {
        record = {
          id,
          revision: 0,
          signature: "",
          bytes: 0,
          dirty: false,
          dirtyBytes: 0,
          pendingUploadBytes: 0,
          rendererReady: false,
          uploadFailed: false,
          uploadState: "idle",
        };
        state.records.set(id, record);
      }
      const signature = sceneHTMLTextureLifecycleSignature(html, record);
      const bytes = Math.max(0, Math.floor(sceneNumber(html.textureBytes, 0)));
      if (record.signature !== signature) {
        record.signature = signature;
        record.revision += 1;
        state.revision += 1;
        record.dirty = !html.textureOverBudget;
        record.dirtyBytes = record.dirty ? bytes : 0;
        record.pendingUploadBytes = record.dirty && !html.textureReady ? bytes : 0;
      }
      record.bytes = bytes;
      record.ready = Boolean(html.textureReady && !html.textureOverBudget);
      if (record.ready && !record.dirty) {
        record.dirty = false;
        record.dirtyBytes = 0;
        record.pendingUploadBytes = !record.rendererReady && !record.uploadFailed && record.rasterized
          ? Math.max(0, Math.floor(sceneNumber(record.uploadBytes, 0)))
          : 0;
      }
      html.textureRevision = record.revision;
      html.textureDirty = record.dirty;
      html.textureDirtyBytes = record.dirtyBytes;
      html.texturePendingUploadBytes = record.pendingUploadBytes;
      html.textureManager = record.manager || "";
      html.textureRasterized = Boolean(record.rasterized);
      html.textureRendererReady = Boolean(record.rendererReady);
      html.textureUploadState = record.uploadState || "idle";
      html.textureUploadFailed = Boolean(record.uploadFailed);
      html.textureUploadBytes = record.uploadBytes || 0;
      applySceneHTMLTextureRasterFields(html, record);
      if (record.dirty) {
        lifecycle.dirty += 1;
        lifecycle.dirtyBytes += record.dirtyBytes;
      }
      lifecycle.pendingUploadBytes += record.pendingUploadBytes;
    }
    state.records.forEach(function(record: any, id: any) {
      if (active.has(id)) {
        return;
      }
      state.disposed += 1;
      state.disposedBytes += Math.max(0, Math.floor(sceneNumber(record && record.bytes, 0)));
      state.records.delete(id);
    });
    lifecycle.disposed = state.disposed;
    lifecycle.disposedBytes = state.disposedBytes;
    lifecycle.revision = state.revision;
    return lifecycle;
  }

  function sceneHTMLTextureStats(entries: any, lifecycle: any) {
    const stats = {
      bytes: 0,
      capBytes: 0,
      overBudget: 0,
      ready: 0,
      uploaded: 0,
      uploadFailed: 0,
      count: 0,
      dirty: 0,
      dirtyBytes: 0,
      pendingUploadBytes: 0,
      disposed: 0,
      disposedBytes: 0,
      revision: 0,
    };
    for (const entry of entries || []) {
      const html = entry && entry.html;
      if (!html || normalizeSceneHTMLMode(html.mode, "dom") !== "texture") {
        continue;
      }
      stats.count += 1;
      stats.bytes += Math.max(0, Math.floor(sceneNumber(html.textureBytes, 0)));
      stats.capBytes += Math.max(0, Math.floor(sceneNumber(html.textureMaxBytes, 0)));
      if (html.textureOverBudget) {
        stats.overBudget += 1;
      }
      if (html.textureReady) {
        stats.ready += 1;
      }
      if (html.textureRendererReady) {
        stats.uploaded += 1;
      }
      if (html.textureUploadFailed) {
        stats.uploadFailed += 1;
      }
    }
    if (lifecycle) {
      stats.dirty = Math.max(0, Math.floor(sceneNumber(lifecycle.dirty, 0)));
      stats.dirtyBytes = Math.max(0, Math.floor(sceneNumber(lifecycle.dirtyBytes, 0)));
      stats.pendingUploadBytes = Math.max(0, Math.floor(sceneNumber(lifecycle.pendingUploadBytes, 0)));
      stats.disposed = Math.max(0, Math.floor(sceneNumber(lifecycle.disposed, 0)));
      stats.disposedBytes = Math.max(0, Math.floor(sceneNumber(lifecycle.disposedBytes, 0)));
      stats.revision = Math.max(0, Math.floor(sceneNumber(lifecycle.revision, 0)));
    }
    return stats;
  }

  const sceneHTMLTextureStyleCache = host.sceneHTMLRevisions.styles;
  const SCENE_HTML_TEXTURE_FONT_BYTE_CAP = 4 * 1024 * 1024;
  const SCENE_HTML_TEXTURE_INHERITED = [
    "font-family",
    "font-size",
    "font-weight",
    "font-style",
    "font-variant",
    "font-feature-settings",
    "line-height",
    "letter-spacing",
    "word-spacing",
    "color",
    "text-align",
    "text-transform",
    "direction",
    "-webkit-font-smoothing",
  ];
  const SCENE_HTML_TEXTURE_CUSTOM_PROPERTY_CAP = 256;
  const SCENE_HTML_TEXTURE_SCOPE_ATTR = "data-gosx-s";

  function sceneHTMLTextureCSSOMAvailable() {
    return Boolean(
      typeof document !== "undefined" &&
      document &&
      typeof document.styleSheets === "object" &&
      document.styleSheets
    );
  }

  function sceneHTMLTextureCollectDocumentCSS() {
    if (!sceneHTMLTextureCSSOMAvailable()) {
      return { css: "", sheets: 0, blocked: 0 };
    }
    const parts = [];
    let sheets = 0;
    let blocked = 0;
    for (let index = 0; index < document.styleSheets.length; index += 1) {
      let rules = null;
      try {
        rules = document.styleSheets[index] && document.styleSheets[index].cssRules;
      } catch (_err) {
        rules = null;
      }
      if (!rules) {
        blocked += 1;
        continue;
      }
      sheets += 1;
      for (let ruleIndex = 0; ruleIndex < rules.length; ruleIndex += 1) {
        const rule = rules[ruleIndex];
        if (!rule || typeof rule.cssText !== "string" || rule.type === 5) {
          continue;
        }
        parts.push(rule.cssText);
      }
    }
    return { css: parts.join("\n"), sheets, blocked };
  }

  function sceneHTMLTextureEnsureDocumentCSS() {
    if (sceneHTMLTextureStyleCache.collected) {
      return sceneHTMLTextureStyleCache;
    }
    const collected = sceneHTMLTextureCollectDocumentCSS();
    sceneHTMLTextureStyleCache.css = collected.css;
    sceneHTMLTextureStyleCache.sheetCount = collected.sheets;
    sceneHTMLTextureStyleCache.blockedSheets = collected.blocked;
    sceneHTMLTextureStyleCache.collected = true;
    return sceneHTMLTextureStyleCache;
  }

  function sceneHTMLTextureFontURLs(cssText: any) {
    const urls = [];
    const pattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/g;
    let match = pattern.exec(cssText);
    while (match) {
      const url = match[1] || match[2] || match[3] || "";
      if (url && url.indexOf("data:") !== 0) {
        urls.push(url);
      }
      match = pattern.exec(cssText);
    }
    return urls;
  }

  function sceneHTMLTextureBase64(buffer: any) {
    if (typeof btoa !== "function") {
      return "";
    }
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let index = 0; index < bytes.length; index += 1) {
      binary += String.fromCharCode(bytes[index]);
    }
    return btoa(binary);
  }

  function sceneHTMLTextureFontMime(url: any) {
    const clean = String(url).split("?")[0].split("#")[0].toLowerCase();
    if (clean.endsWith(".woff2")) return "font/woff2";
    if (clean.endsWith(".woff")) return "font/woff";
    if (clean.endsWith(".otf")) return "font/otf";
    if (clean.endsWith(".ttf")) return "font/ttf";
    return "application/octet-stream";
  }

  function sceneHTMLTextureInlineFonts() {
    if (sceneHTMLTextureStyleCache.fontState !== "idle") {
      return;
    }
    if (!sceneHTMLTextureCSSOMAvailable() || typeof fetch !== "function" || typeof btoa !== "function") {
      sceneHTMLTextureStyleCache.fontState = "unavailable";
      return;
    }
    const faces = [];
    for (let index = 0; index < document.styleSheets.length; index += 1) {
      let rules = null;
      try {
        rules = document.styleSheets[index] && document.styleSheets[index].cssRules;
      } catch (_err) {
        rules = null;
      }
      if (!rules) continue;
      for (let ruleIndex = 0; ruleIndex < rules.length; ruleIndex += 1) {
        const rule = rules[ruleIndex];
        if (rule && rule.type === 5 && typeof rule.cssText === "string") {
          faces.push(rule.cssText);
        }
      }
    }
    if (faces.length === 0) {
      sceneHTMLTextureStyleCache.fontState = "none";
      return;
    }
    sceneHTMLTextureStyleCache.fontState = "loading";
    let budget = SCENE_HTML_TEXTURE_FONT_BYTE_CAP;
    const inlined: any[] = [];
    const pending = faces.map(function(cssText) {
      const urls = sceneHTMLTextureFontURLs(cssText);
      if (urls.length === 0) {
        return Promise.resolve();
      }
      const url = urls[0];
      return fetch(url, { credentials: "same-origin" }).then(function(response) {
        return response && response.ok ? response.arrayBuffer() : null;
      }).then(function(buffer) {
        if (!buffer || buffer.byteLength > budget) {
          return;
        }
        const base64 = sceneHTMLTextureBase64(buffer);
        if (!base64) {
          return;
        }
        budget -= buffer.byteLength;
        sceneHTMLTextureStyleCache.fontBytes += buffer.byteLength;
        sceneHTMLTextureStyleCache.fontFaces += 1;
        const dataURL = "url(data:" + sceneHTMLTextureFontMime(url) + ";base64," + base64 + ")";
        inlined.push(cssText.replace(/src\s*:[^;}]*/i, "src: " + dataURL));
      }).catch(function() {
        // A failed font is an observable fallback, not a surface failure.
      });
    });
    Promise.all(pending).then(function() {
      sceneHTMLTextureStyleCache.fontCSS = inlined.join("\n");
      sceneHTMLTextureStyleCache.fontState = inlined.length > 0 ? "ready" : "unavailable";
      sceneHTMLTextureStyleCache.revision += 1;
      requestSceneHTMLTextureFontRefresh();
    });
  }

  function sceneHTMLTextureInheritedStyle(element: any) {
    if (!element || typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
      return "";
    }
    let computed = null;
    try {
      computed = window.getComputedStyle(element);
    } catch (_err) {
      computed = null;
    }
    if (!computed || typeof computed.getPropertyValue !== "function") {
      return "";
    }
    const declarations = [];
    for (const property of SCENE_HTML_TEXTURE_INHERITED) {
      const value = computed.getPropertyValue(property);
      if (value) {
        declarations.push(property + ":" + value);
      }
    }
    let customCount = 0;
    const length = Math.max(0, Math.floor(sceneNumber(computed.length, 0)));
    for (let index = 0; index < length && customCount < SCENE_HTML_TEXTURE_CUSTOM_PROPERTY_CAP; index += 1) {
      const name = typeof computed.item === "function" ? computed.item(index) : "";
      if (typeof name !== "string" || name.indexOf("--") !== 0) {
        continue;
      }
      const value = computed.getPropertyValue(name);
      if (value) {
        declarations.push(name + ":" + value);
        customCount += 1;
      }
    }
    return declarations.join(";");
  }

  function sceneHTMLTextureScopeChain(element: any) {
    const scopes = [];
    const seen = new Set();
    let node = element;
    while (node && typeof node.getAttribute === "function") {
      const value = node.getAttribute(SCENE_HTML_TEXTURE_SCOPE_ATTR);
      if (value && !seen.has(value)) {
        seen.add(value);
        scopes.unshift(value);
      }
      node = node.parentElement;
    }
    return scopes;
  }

  function sceneHTMLTextureEscapeAttr(value: any) {
    return String(value)
      .split("&").join("&amp;")
      .split("<").join("&lt;")
      .split('"').join("&quot;");
  }

  function sceneHTMLTextureWrapInScopes(content: any, scopes: any) {
    let open = "";
    let close = "";
    for (const scope of scopes) {
      open += '<div xmlns="http://www.w3.org/1999/xhtml" ' +
        SCENE_HTML_TEXTURE_SCOPE_ATTR + '="' + sceneHTMLTextureEscapeAttr(scope) +
        '" style="display:contents">';
      close += "</div>";
    }
    return open + content + close;
  }

  function sceneHTMLTextureSerializeContent(html: any, element: any, width: any, height: any) {
    const inheritedStyle = sceneHTMLTextureInheritedStyle(element);
    const resetStyle = [
      "box-sizing:border-box",
      "position:static",
      "inset:auto",
      "margin:0",
      "transform:none",
      "opacity:1",
      "visibility:visible",
      "clip-path:none",
      "contain:none",
      "width:" + width + "px",
      "height:" + height + "px",
      "min-height:" + height + "px",
    ].join(";");
    if (
      element &&
      typeof element.cloneNode === "function" &&
      typeof XMLSerializer === "function" &&
      typeof document !== "undefined"
    ) {
      try {
        const clone = element.cloneNode(true);
        if (typeof clone.removeAttribute === "function") {
          // The accessibility mirror carries the previously generated SVG
          // URL for diagnostics. Serializing it into the next SVG recursively
          // embeds every earlier raster and eventually dominates planning,
          // hashing and texture uploads in a long-running scene.
          clone.removeAttribute("data-gosx-scene-html-texture-key");
          clone.removeAttribute("data-gosx-scene-html-visibility");
          clone.removeAttribute("data-gosx-scene-html-texture-mirror");
          clone.removeAttribute("aria-hidden");
        }
        if (clone.querySelectorAll) {
          const scripts = clone.querySelectorAll("script");
          for (let index = 0; index < scripts.length; index += 1) {
            if (scripts[index] && scripts[index].parentNode) {
              scripts[index].parentNode.removeChild(scripts[index]);
            }
          }
        }
        if (typeof clone.setAttribute === "function") {
          clone.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
          clone.setAttribute("style", (inheritedStyle ? inheritedStyle + ";" : "") + resetStyle);
        }
        const serialized = new XMLSerializer().serializeToString(clone);
        if (serialized) {
          return serialized;
        }
      } catch (_err) {
        // Fall back to the authored markup.
      }
    }
    const markup = typeof html.html === "string" ? html.html : "";
    if (!markup.trim()) {
      return "";
    }
    return '<div xmlns="http://www.w3.org/1999/xhtml" style="' +
      (inheritedStyle ? inheritedStyle + ";" : "") + resetStyle + '">' + markup + "</div>";
  }

  function sceneHTMLTextureDevicePixelRatio(html: any, width: any, height: any) {
    let dpr = sceneNumber(html && html.textureDevicePixelRatio, 0);
    if (dpr <= 0) {
      dpr = sceneHTMLTextureCurrentDevicePixelRatio();
    }
    dpr = Math.min(4, dpr > 0 ? dpr : 1);
    const maxPixels = Math.max(0, Math.floor(sceneNumber(html && html.maxTexturePixels, 0)));
    if (maxPixels > 0) {
      dpr = Math.min(dpr, Math.sqrt(maxPixels / Math.max(1, width * height)));
    }
    return Math.max(0.5, dpr);
  }

  function sceneHTMLTextureDataURL(html: any, element: any) {
    const width = Math.max(1, Math.floor(sceneNumber(html && html.textureWidth, 512)));
    const height = Math.max(1, Math.floor(sceneNumber(html && html.textureHeight, 320)));
    const content = sceneHTMLTextureSerializeContent(html, element, width, height);
    if (!content) {
      return null;
    }
    const styles = sceneHTMLTextureEnsureDocumentCSS();
    sceneHTMLTextureInlineFonts();
    const dpr = sceneHTMLTextureDevicePixelRatio(html, width, height);
    const rasterWidth = Math.max(1, Math.round(width * dpr));
    const rasterHeight = Math.max(1, Math.round(height * dpr));
    const css = [sceneHTMLTextureStyleCache.fontCSS, styles.css].filter(Boolean).join("\n");
    const styleBlock = css
      ? '<style xmlns="http://www.w3.org/1999/xhtml" type="text/css"><![CDATA[' +
        css.split("]]>").join("]]&gt;") +
        "]]></style>"
      : "";
    const svg = [
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + rasterWidth + '" height="' + rasterHeight +
        '" viewBox="0 0 ' + width + " " + height + '">',
      '<foreignObject x="0" y="0" width="100%" height="100%">',
      '<div xmlns="http://www.w3.org/1999/xhtml" style="box-sizing:border-box;width:' + width +
        "px;height:" + height + 'px">',
      styleBlock,
      sceneHTMLTextureWrapInScopes(content, sceneHTMLTextureScopeChain(element)),
      "</div></foreignObject></svg>",
    ].join("");
    return {
      url: "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg),
      width,
      height,
      rasterWidth,
      rasterHeight,
      devicePixelRatio: dpr,
      sheetCount: styles.sheetCount,
      blockedSheets: styles.blockedSheets,
      fontFaces: sceneHTMLTextureStyleCache.fontFaces,
      fontState: sceneHTMLTextureStyleCache.fontState,
    };
  }

  function rasterizeSceneHTMLTextureEntry(textureState: any, html: any, element: any, index: any) {
    if (!textureState || !textureState.records || !html || normalizeSceneHTMLMode(html.mode, "dom") !== "texture") {
      return false;
    }
    const id = sceneHTMLTextureLifecycleID(html, index || 0);
    const record = textureState.records.get(id);
    if (!record || html.textureOverBudget || !record.dirty) {
      return false;
    }
    const raster = sceneHTMLTextureDataURL(html, element);
    if (!raster || !raster.url) {
      record.manager = "unavailable";
      return false;
    }
    const textureKey = raster.url;
    const textureChanged = record.textureKey !== textureKey;
    record.sourceKey = record.textureKey === html.textureKey && record.sourceKey
      ? record.sourceKey
      : (html.textureKey || ("gosx-html://" + id));
    record.textureKey = textureKey;
    record.manager = "svg-foreignobject";
    record.rasterized = true;
    record.ready = true;
    record.dirty = false;
    record.dirtyBytes = 0;
    record.uploadBytes = raster.rasterWidth * raster.rasterHeight * 4;
    if (textureChanged) {
      record.rendererReady = false;
      record.uploadFailed = false;
      record.uploadState = "pending";
    }
    record.pendingUploadBytes = record.rendererReady || record.uploadFailed ? 0 : record.uploadBytes;
    record.rasterWidth = raster.rasterWidth;
    record.rasterHeight = raster.rasterHeight;
    record.devicePixelRatio = raster.devicePixelRatio;
    record.styleSheets = raster.sheetCount;
    record.blockedSheets = raster.blockedSheets;
    record.fontFaces = raster.fontFaces;
    record.fontState = raster.fontState;
    html.textureKey = textureKey;
    html.textureReady = true;
    html.textureManager = record.manager;
    html.textureRasterized = true;
    html.textureRendererReady = Boolean(record.rendererReady);
    html.textureUploadState = record.uploadState;
    html.textureUploadFailed = Boolean(record.uploadFailed);
    html.textureDirty = false;
    html.textureDirtyBytes = 0;
    html.texturePendingUploadBytes = record.pendingUploadBytes;
    html.textureUploadBytes = record.uploadBytes;
    applySceneHTMLTextureRasterFields(html, record);
    if (html.fallbackReason === "html-texture-manager-unavailable" || !html.fallbackReason) {
      html.fallbackReason = "html-texture-accessibility-mirror";
    }
    if (element) {
      element.__gosxHTMLTextureKey = textureKey;
    }
    if (typeof textureState.requestRender === "function") {
      textureState.requestRender("html-texture");
    }
    return true;
  }

  function applySceneHTMLTextureRecordsToState(sceneState: any, textureState: any) {
    if (!sceneState || !textureState || !textureState.records || typeof sceneStateHTML !== "function") {
      return;
    }
    const entries = sceneStateHTML(sceneState);
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      if (!entry || normalizeSceneHTMLMode(entry.mode, "dom") !== "texture") {
        continue;
      }
      const record = textureState.records.get(sceneHTMLTextureLifecycleID(entry, index));
      if (!record || !record.ready || !record.textureKey) {
        continue;
      }
      entry.textureKey = record.textureKey;
      entry.textureReady = true;
      entry.textureManager = record.manager || "";
      entry.textureRasterized = Boolean(record.rasterized);
      entry.textureRendererReady = Boolean(record.rendererReady);
      entry.textureUploadState = record.uploadState || "idle";
      entry.textureUploadFailed = Boolean(record.uploadFailed);
      entry.textureUploadBytes = record.uploadBytes || 0;
      applySceneHTMLTextureRasterFields(entry, record);
      entry.textureDirty = false;
      entry.textureDirtyBytes = 0;
      entry.texturePendingUploadBytes = record.pendingUploadBytes;
      if (entry.fallbackReason === "html-texture-manager-unavailable" || !entry.fallbackReason) {
        entry.fallbackReason = "html-texture-accessibility-mirror";
      }
    }
  }

  function setSceneHTMLTextureLayerAttrs(layer: any, textureStats: any, entryCount: any) {
    setAttrValue(layer, "aria-hidden", entryCount > 0 ? "false" : "true");
    setAttrValue(layer, "data-gosx-scene-html-texture-count", textureStats.count > 0 ? textureStats.count : "");
    setAttrValue(layer, "data-gosx-scene-html-texture-ready", textureStats.ready > 0 ? textureStats.ready : "");
    setAttrValue(layer, "data-gosx-scene-html-texture-uploaded", textureStats.uploaded > 0 ? textureStats.uploaded : "");
    setAttrValue(layer, "data-gosx-scene-html-texture-upload-failed", textureStats.uploadFailed > 0 ? textureStats.uploadFailed : "");
    setAttrValue(layer, "data-gosx-scene-html-texture-bytes", textureStats.bytes > 0 ? textureStats.bytes : "");
    setAttrValue(layer, "data-gosx-scene-html-texture-cap-bytes", textureStats.capBytes > 0 ? textureStats.capBytes : "");
    setAttrValue(layer, "data-gosx-scene-html-texture-over-budget", textureStats.overBudget > 0 ? textureStats.overBudget : "");
    setAttrValue(layer, "data-gosx-scene-html-texture-dirty", textureStats.dirty > 0 ? textureStats.dirty : "");
    setAttrValue(layer, "data-gosx-scene-html-texture-dirty-bytes", textureStats.dirtyBytes > 0 ? textureStats.dirtyBytes : "");
    setAttrValue(layer, "data-gosx-scene-html-texture-upload-pending-bytes", textureStats.pendingUploadBytes > 0 ? textureStats.pendingUploadBytes : "");
    setAttrValue(layer, "data-gosx-scene-html-texture-disposed", textureStats.disposed > 0 ? textureStats.disposed : "");
    setAttrValue(layer, "data-gosx-scene-html-texture-disposed-bytes", textureStats.disposedBytes > 0 ? textureStats.disposedBytes : "");
    setAttrValue(layer, "data-gosx-scene-html-texture-revision", textureStats.revision > 0 ? textureStats.revision : "");
  }

  function renderSceneHTML(layer: any, bundle: any, elements: any, width: any, height: any, textureState: any) {
    if (!layer) {
      return;
    }
    applySceneOverlayHDRPolicy(layer);
    const entries = prepareSceneHTMLEntries(layer, bundle, width, height);
    if (overlayCover(layer).end()) textureState.requestRender?.("overlay-occlusion");
    const textureLifecycle = syncSceneHTMLTextureState(textureState, entries);
    const textureStats = sceneHTMLTextureStats(entries, textureLifecycle);
    setSceneHTMLTextureLayerAttrs(layer, textureStats, entries.length);
    const active = new Set();
    let rasterizedAny = false;
    for (const entry of entries) {
      const id = entry.id;
      active.add(id);
      let element = elements.get(id);
      if (!element) {
        element = document.createElement("div");
        layer.appendChild(element);
        elements.set(id, element);
      }
      renderSceneHTMLElement(element, entry.html, entry.box, entry.hidden, entry.occluded);
      if (rasterizeSceneHTMLTextureEntry(textureState, entry.html, element, entry.order)) {
        rasterizedAny = true;
        renderSceneHTMLElement(element, entry.html, entry.box, entry.hidden, entry.occluded);
      }
    }
    for (const [id, element] of elements.entries()) {
      if (active.has(id)) {
        continue;
      }
      if (element.parentNode === layer) {
        layer.removeChild(element);
      }
      elements.delete(id);
    }
    if (rasterizedAny) {
      const nextLifecycle = syncSceneHTMLTextureState(textureState, entries);
      setSceneHTMLTextureLayerAttrs(layer, sceneHTMLTextureStats(entries, nextLifecycle), entries.length);
    }
  }

  function applySceneOverlayHDRPolicy(layer: any) {
    const policy = sceneOverlayHDRPolicy();
    setStyleValue(layer.style, "filter", policy.filter);
    setStyleValue(layer.style, "mix-blend-mode", policy.blendMode);
    setStyleValue(layer.style, "isolation", policy.isolation);
  }

  // arguments[0] is the overlay host (its measured size is cached on it) and
  // arguments[1] the four projected plane corners, with null entries behind the
  // camera. Read through arguments so the function adds no implicit-any
  // parameters and stays plain JavaScript for the test harnesses.
  function sceneHTMLPerspectiveTransform(host: HTMLElement, corners: ({ x: number; y: number } | null)[]): string | null;
  function sceneHTMLPerspectiveTransform() {
    const element = arguments[0], corners = arguments[1];
    if (!Array.isArray(corners) || corners.length !== 4) return null;
    for (const point of corners) {
      if (!point || !Number.isFinite(Number(point.x)) || !Number.isFinite(Number(point.y))) return null;
    }
    let size = element.__gosxHTMLPerspectiveSize;
    if (!size) {
      size = { width: Number(element.offsetWidth), height: Number(element.offsetHeight) };
      if (size.width > 0 && size.height > 0) element.__gosxHTMLPerspectiveSize = size;
    }
    const width = size.width, height = size.height;
    if (!(width > 0) || !(height > 0)) return null;
    const source = [[0, 0], [width, 0], [0, height], [width, height]];
    const equations = [];
    for (let index = 0; index < 4; index += 1) {
      const x = source[index][0], y = source[index][1], u = Number(corners[index].x), v = Number(corners[index].y);
      equations.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
      equations.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
    }
    for (let pivot = 0; pivot < 8; pivot += 1) {
      let best = pivot;
      for (let row = pivot + 1; row < 8; row += 1) if (Math.abs(equations[row][pivot]) > Math.abs(equations[best][pivot])) best = row;
      if (Math.abs(equations[best][pivot]) < 1e-12) return null;
      if (best !== pivot) [equations[best], equations[pivot]] = [equations[pivot], equations[best]];
      const divisor = equations[pivot][pivot];
      for (let column = pivot; column <= 8; column += 1) equations[pivot][column] /= divisor;
      for (let row = 0; row < 8; row += 1) {
        if (row === pivot) continue;
        const factor = equations[row][pivot];
        for (let column = pivot; column <= 8; column += 1) equations[row][column] -= factor * equations[pivot][column];
      }
    }
    const h = equations.map(function(row) { return row[8]; });
    return "matrix3d(" + [h[0], h[3], 0, h[6], h[1], h[4], 0, h[7], 0, 0, 1, 0, h[2], h[5], 0, 1].join(",") + ")";
  }
  return { renderSceneLabels, renderSceneSprites, renderSceneHTML, createSceneHTMLTextureState, disposeSceneHTMLTextureState, settleSceneHTMLTextureUpload, dispatchSceneHTMLTexturePointer, applySceneHTMLTextureRecordsToState, sceneOverlayHDRPolicy };
}

if (typeof window !== "undefined") {
  const overlayAPI = { initialize(host: any) {
    Object.assign(overlayAPI, createSceneOverlayDom(host));
  } };
  (window as any).__gosx_scene3d_overlay_dom_api = overlayAPI;
}
