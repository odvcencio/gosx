  // Canvas interactions: picking, object drag and gizmo drag. Ships in
  // bootstrap-feature-scene3d-input.js; 17-scene-input.ts keeps the projection
  // and raycast helpers that other parts read.


  var SCENE_DRAG_MIN_EXTENT_X = 0.6;
  var SCENE_DRAG_MIN_EXTENT_Y = 0.35;
  var SCENE_ORBIT_PITCH_MIN = -1.35;
  var SCENE_ORBIT_PITCH_MAX = 1.35;
  var SCENE_ORBIT_YAW_MIN = -1.1;
  var SCENE_ORBIT_YAW_MAX = 1.1;

  function resetScenePointerSample(width, height, state) {
    state.lastX = width / 2;
    state.lastY = height / 2;
    publishPointerSignals({
      x: state.lastX,
      y: state.lastY,
      deltaX: 0,
      deltaY: 0,
      buttons: 0,
      button: 0,
      active: false,
    });
  }

  function sceneDragSignalNamespace(props) {
    const value = props && props.dragSignalNamespace;
    return typeof value === "string" ? value.trim() : "";
  }

  function sceneCursorSignalNamespace(props) {
    const v = props && props.cursorOutputSignal;
    return typeof v === "string" ? v.trim() : "";
  }

  function sceneSignalSegment(value, fallback) {
    const source = typeof value === "string" ? value.trim().toLowerCase() : "";
    if (!source) {
      return fallback;
    }
    const normalized = source
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    return normalized || fallback;
  }

  function sceneTargetIndex(target) {
    return target && target.index != null ? Math.max(-1, Math.floor(sceneNumber(target.index, -1))) : -1;
  }

  function sceneTargetID(target) {
    return target && target.object && typeof target.object.id === "string" ? target.object.id : "";
  }

  // sceneTargetKind reports the kind a pick landed on. A mesh carries its kind on
  // the object; a Points cloud and a Sprite carry none, so the raycast records
  // "points" or "sprite" on the hit itself and this reads that instead. Without
  // the second branch every points and sprite pick would publish an empty kind,
  // while scene/raycast.go sets RayHit.Kind for both.
  function sceneTargetKind(target) {
    if (target && target.object && typeof target.object.kind === "string") {
      return target.object.kind;
    }
    return target && typeof target.kind === "string" ? target.kind : "";
  }

  // sceneTargetHitSnapshot flattens a pick record into the scalar fields the
  // signal batch and the interaction event publish.
  //
  // The ray comes from sceneScreenToRay, which names its direction `dir`. This
  // read asked for `direction` alone until 2026-07-26, so every ray pick
  // published a direction of (0, 0, 0) while the origin came through — the
  // failure mode of a field that is declared and never assigned. Read both names:
  // `dir` is what the producer writes, `direction` is what scene.Ray calls it in
  // Go, and a bundle replayed from a Go trace uses that spelling.
  function sceneTargetHitSnapshot(target) {
    const world = target && (target.worldPosition || target.point) ? (target.worldPosition || target.point) : null;
    const local = target && target.localPosition ? target.localPosition : world;
    const uv = target && target.uv ? target.uv : null;
    const dir = target && target.ray ? (target.ray.dir || target.ray.direction) : null;
    return {
      targetInstanceIndex: sceneTargetInt(target, "instanceIndex"),
      targetPrimitiveIndex: sceneTargetInt(target, "primitiveIndex"),
      targetTriangleIndex: sceneTargetInt(target, "triangleIndex"),
      worldX: sceneNumber(world && world.x, 0),
      worldY: sceneNumber(world && world.y, 0),
      worldZ: sceneNumber(world && world.z, 0),
      localX: sceneNumber(local && local.x, 0),
      localY: sceneNumber(local && local.y, 0),
      localZ: sceneNumber(local && local.z, 0),
      uvX: sceneNumber(uv && uv.x, 0),
      uvY: sceneNumber(uv && uv.y, 0),
      depth: sceneNumber(target && target.depth, 0),
      rayOriginX: sceneNumber(target && target.ray && target.ray.origin && target.ray.origin.x, 0),
      rayOriginY: sceneNumber(target && target.ray && target.ray.origin && target.ray.origin.y, 0),
      rayOriginZ: sceneNumber(target && target.ray && target.ray.origin && target.ray.origin.z, 0),
      rayDirX: sceneNumber(dir && dir.x, 0),
      rayDirY: sceneNumber(dir && dir.y, 0),
      rayDirZ: sceneNumber(dir && dir.z, 0),
    };
  }

  function sceneObjectSignalSlug(index, id, kind) {
    const targetID = typeof id === "string" ? id.trim() : "";
    if (targetID) {
      return sceneSignalSegment(targetID, "object");
    }
    const targetKind = typeof kind === "string" ? kind.trim() : "";
    if (targetKind && index >= 0) {
      return sceneSignalSegment(targetKind + "-" + index, "object-" + index);
    }
    if (index >= 0) {
      return "object-" + index;
    }
    return "";
  }

  function publishSceneDragSignals(namespace, state, active) {
    if (!namespace) {
      return;
    }
    queueInputSignal(namespace + ".x", sceneNumber(state.orbitX, 0));
    queueInputSignal(namespace + ".y", sceneNumber(state.orbitY, 0));
    queueInputSignal(namespace + ".targetIndex", Math.max(-1, Math.floor(sceneNumber(state.targetIndex, -1))));
    queueInputSignal(namespace + ".active", Boolean(active));
  }

  function publishScenePickSignals(namespace, state) {
    if (!namespace) {
      return;
    }
    const snapshot = scenePickSignalSnapshot(state);
    const nextKey = scenePickSignalSnapshotKey(snapshot);
    if (nextKey === state.publishedKey) {
      return;
    }
    state.publishedKey = nextKey;
    queueInputSignal(namespace + ".hovered", snapshot.hovered);
    queueInputSignal(namespace + ".hoverIndex", snapshot.hoverIndex);
    queueInputSignal(namespace + ".hoverID", snapshot.hoverID);
    queueInputSignal(namespace + ".down", snapshot.down);
    queueInputSignal(namespace + ".downIndex", snapshot.downIndex);
    queueInputSignal(namespace + ".downID", snapshot.downID);
    queueInputSignal(namespace + ".selected", snapshot.selected);
    queueInputSignal(namespace + ".selectedIndex", snapshot.selectedIndex);
    queueInputSignal(namespace + ".selectedID", snapshot.selectedID);
    queueInputSignal(namespace + ".clickCount", snapshot.clickCount);
    queueInputSignal(namespace + ".pointerX", snapshot.pointerX);
    queueInputSignal(namespace + ".pointerY", snapshot.pointerY);
  }

  function publishSceneEventSignals(namespace, state) {
    if (!namespace) {
      return;
    }
    const snapshot = sceneInteractionSnapshot(state);
    const nextKey = sceneInteractionSnapshotKey(snapshot);
    if (nextKey === state.publishedEventKey) {
      return;
    }
    state.publishedEventKey = nextKey;
    queueInputSignal(namespace + ".revision", snapshot.revision);
    queueInputSignal(namespace + ".type", snapshot.type);
    queueInputSignal(namespace + ".targetIndex", snapshot.targetIndex);
    queueInputSignal(namespace + ".targetID", snapshot.targetID);
    queueInputSignal(namespace + ".targetKind", snapshot.targetKind);
    queueInputSignal(namespace + ".targetInstanceIndex", snapshot.targetInstanceIndex);
    queueInputSignal(namespace + ".targetPrimitiveIndex", snapshot.targetPrimitiveIndex);
    queueInputSignal(namespace + ".targetTriangleIndex", snapshot.targetTriangleIndex);
    queueInputSignal(namespace + ".worldX", snapshot.worldX);
    queueInputSignal(namespace + ".worldY", snapshot.worldY);
    queueInputSignal(namespace + ".worldZ", snapshot.worldZ);
    queueInputSignal(namespace + ".localX", snapshot.localX);
    queueInputSignal(namespace + ".localY", snapshot.localY);
    queueInputSignal(namespace + ".localZ", snapshot.localZ);
    queueInputSignal(namespace + ".uvX", snapshot.uvX);
    queueInputSignal(namespace + ".uvY", snapshot.uvY);
    queueInputSignal(namespace + ".depth", snapshot.depth);
    queueInputSignal(namespace + ".hovered", snapshot.hovered);
    queueInputSignal(namespace + ".hoverIndex", snapshot.hoverIndex);
    queueInputSignal(namespace + ".hoverID", snapshot.hoverID);
    queueInputSignal(namespace + ".hoverKind", snapshot.hoverKind);
    queueInputSignal(namespace + ".down", snapshot.down);
    queueInputSignal(namespace + ".downIndex", snapshot.downIndex);
    queueInputSignal(namespace + ".downID", snapshot.downID);
    queueInputSignal(namespace + ".downKind", snapshot.downKind);
    queueInputSignal(namespace + ".selected", snapshot.selected);
    queueInputSignal(namespace + ".selectedIndex", snapshot.selectedIndex);
    queueInputSignal(namespace + ".selectedID", snapshot.selectedID);
    queueInputSignal(namespace + ".selectedKind", snapshot.selectedKind);
    queueInputSignal(namespace + ".clickCount", snapshot.clickCount);
    queueInputSignal(namespace + ".pointerX", snapshot.pointerX);
    queueInputSignal(namespace + ".pointerY", snapshot.pointerY);
    publishSceneObjectEventSignals(namespace, state, snapshot);
  }

  function scenePickSignalSnapshot(state) {
    return {
      hovered: Boolean(state.hoverIndex >= 0),
      hoverIndex: Math.max(-1, Math.floor(sceneNumber(state.hoverIndex, -1))),
      hoverID: state.hoverID || "",
      down: Boolean(state.downIndex >= 0),
      downIndex: Math.max(-1, Math.floor(sceneNumber(state.downIndex, -1))),
      downID: state.downID || "",
      selected: Boolean(state.selectedIndex >= 0),
      selectedIndex: Math.max(-1, Math.floor(sceneNumber(state.selectedIndex, -1))),
      selectedID: state.selectedID || "",
      clickCount: Math.max(0, Math.floor(sceneNumber(state.clickCount, 0))),
      pointerX: sceneNumber(state.pointerX, 0),
      pointerY: sceneNumber(state.pointerY, 0),
    };
  }

  function sceneInteractionSnapshot(state) {
    var pick = scenePickSignalSnapshot(state);
    pick.revision = Math.max(0, Math.floor(sceneNumber(state.eventRevision, 0)));
    pick.type = state.eventType || "";
    pick.targetIndex = Math.max(-1, Math.floor(sceneNumber(state.eventTargetIndex, -1)));
    pick.targetID = state.eventTargetID || "";
    pick.targetKind = state.eventTargetKind || "";
    pick.targetInstanceIndex = Math.max(-1, Math.floor(sceneNumber(state.eventTargetInstanceIndex, -1)));
    pick.targetPrimitiveIndex = Math.max(-1, Math.floor(sceneNumber(state.eventTargetPrimitiveIndex, -1)));
    pick.targetTriangleIndex = Math.max(-1, Math.floor(sceneNumber(state.eventTargetTriangleIndex, -1)));
    pick.worldX = sceneNumber(state.eventTargetWorldX, 0);
    pick.worldY = sceneNumber(state.eventTargetWorldY, 0);
    pick.worldZ = sceneNumber(state.eventTargetWorldZ, 0);
    pick.localX = sceneNumber(state.eventTargetLocalX, 0);
    pick.localY = sceneNumber(state.eventTargetLocalY, 0);
    pick.localZ = sceneNumber(state.eventTargetLocalZ, 0);
    pick.uvX = sceneNumber(state.eventTargetUVX, 0);
    pick.uvY = sceneNumber(state.eventTargetUVY, 0);
    pick.depth = sceneNumber(state.eventTargetDepth, 0);
    pick.rayOriginX = sceneNumber(state.eventTargetRayOriginX, 0);
    pick.rayOriginY = sceneNumber(state.eventTargetRayOriginY, 0);
    pick.rayOriginZ = sceneNumber(state.eventTargetRayOriginZ, 0);
    pick.rayDirX = sceneNumber(state.eventTargetRayDirX, 0);
    pick.rayDirY = sceneNumber(state.eventTargetRayDirY, 0);
    pick.rayDirZ = sceneNumber(state.eventTargetRayDirZ, 0);
    pick.hoverKind = state.hoverKind || "";
    pick.downKind = state.downKind || "";
    pick.selectedKind = state.selectedKind || "";
    return pick;
  }

  function scenePickSignalSnapshotKey(snapshot) {
    return [
      snapshot.hovered ? 1 : 0,
      snapshot.hoverIndex,
      snapshot.hoverID,
      snapshot.down ? 1 : 0,
      snapshot.downIndex,
      snapshot.downID,
      snapshot.selected ? 1 : 0,
      snapshot.selectedIndex,
      snapshot.selectedID,
      snapshot.clickCount,
      snapshot.pointerX,
      snapshot.pointerY,
    ].join("|");
  }

  function sceneInteractionSnapshotKey(snapshot) {
    return [
      snapshot.revision,
      snapshot.type,
      snapshot.targetIndex,
      snapshot.targetID,
      snapshot.targetKind,
      snapshot.targetInstanceIndex,
      snapshot.targetPrimitiveIndex,
      snapshot.targetTriangleIndex,
      snapshot.worldX,
      snapshot.worldY,
      snapshot.worldZ,
      snapshot.localX,
      snapshot.localY,
      snapshot.localZ,
      snapshot.uvX,
      snapshot.uvY,
      snapshot.depth,
      snapshot.hovered ? 1 : 0,
      snapshot.hoverIndex,
      snapshot.hoverID,
      snapshot.hoverKind,
      snapshot.down ? 1 : 0,
      snapshot.downIndex,
      snapshot.downID,
      snapshot.downKind,
      snapshot.selected ? 1 : 0,
      snapshot.selectedIndex,
      snapshot.selectedID,
      snapshot.selectedKind,
      snapshot.clickCount,
      snapshot.pointerX,
      snapshot.pointerY,
    ].join("|");
  }

  function publishSceneObjectEventSignals(namespace, state, snapshot) {
    publishSceneObjectBoolSignal(namespace, "hovered", state.publishedHoverSlug, sceneObjectSignalSlug(snapshot.hoverIndex, snapshot.hoverID, snapshot.hoverKind));
    state.publishedHoverSlug = sceneObjectSignalSlug(snapshot.hoverIndex, snapshot.hoverID, snapshot.hoverKind);
    publishSceneObjectBoolSignal(namespace, "down", state.publishedDownSlug, sceneObjectSignalSlug(snapshot.downIndex, snapshot.downID, snapshot.downKind));
    state.publishedDownSlug = sceneObjectSignalSlug(snapshot.downIndex, snapshot.downID, snapshot.downKind);
    publishSceneObjectBoolSignal(namespace, "selected", state.publishedSelectedSlug, sceneObjectSignalSlug(snapshot.selectedIndex, snapshot.selectedID, snapshot.selectedKind));
    state.publishedSelectedSlug = sceneObjectSignalSlug(snapshot.selectedIndex, snapshot.selectedID, snapshot.selectedKind);

    const nextCounts = state.objectClickCounts || Object.create(null);
    const previousCounts = state.publishedObjectClickCounts || Object.create(null);
    const slugs = new Set(Object.keys(previousCounts).concat(Object.keys(nextCounts)));
    slugs.forEach(function(slug) {
      const nextCount = Math.max(0, Math.floor(sceneNumber(nextCounts[slug], 0)));
      const previousCount = Math.max(0, Math.floor(sceneNumber(previousCounts[slug], 0)));
      if (nextCount === previousCount) {
        return;
      }
      queueInputSignal(namespace + ".object." + slug + ".clickCount", nextCount);
    });
    state.publishedObjectClickCounts = Object.assign(Object.create(null), nextCounts);
  }

  function publishSceneObjectBoolSignal(namespace, key, previousSlug, nextSlug) {
    if (previousSlug && previousSlug !== nextSlug) {
      queueInputSignal(namespace + ".object." + previousSlug + "." + key, false);
    }
    if (nextSlug && nextSlug !== previousSlug) {
      queueInputSignal(namespace + ".object." + nextSlug + "." + key, true);
    }
  }

  function sceneObjectAllowsPointerDrag(object) {
    if (!object || object.kind === "plane" || object.viewCulled) {
      return false;
    }
    const extents = sceneBoundsSize(object.bounds);
    return extents[0] > SCENE_DRAG_MIN_EXTENT_X && extents[1] > SCENE_DRAG_MIN_EXTENT_Y;
  }

  function sceneBundlePointerDragTarget(bundle, point, width, height) {
    // Solid meshes have triangle positions in worldMeshPositions. The
    // projected-segment fallback only sees the separate line-list stream.
    if (bundle && bundle.camera && (bundle.meshObjects && bundle.meshObjects.length || bundle.instancedMeshes && bundle.instancedMeshes.length)) {
      const ray = sceneScreenToRay(point.x, point.y, width, height, bundle.camera);
      const hit = sceneRaycastPickGroup(ray, bundle.meshObjects || [], bundle.worldMeshPositions, 0, bundle.worldMeshUVs, sceneObjectAllowsPointerDrag);
      // Meshes drawn in a batch are grabbed like any other.
      const batched = sceneRaycastPickBatches(ray, bundle, sceneObjectAllowsPointerDrag);
      if (batched && (!hit || batched.distance < hit.distance)) return batched;
      if (hit) return hit;
    }
    return sceneBundlePointerTarget(bundle, point, width, height, sceneObjectAllowsPointerDrag);
  }

  function createSceneDragState(initialWidth, initialHeight) {
    return {
      active: false,
      orbitX: 0,
      orbitY: 0,
      pointerId: null,
      targetIndex: -1,
      lastX: initialWidth / 2,
      lastY: initialHeight / 2,
    };
  }

  function createScenePickState(initialWidth, initialHeight) {
    return {
      pointerId: null,
      hoverIndex: -1,
      hoverID: "",
      hoverKind: "",
      downIndex: -1,
      downID: "",
      downKind: "",
      selectedIndex: -1,
      selectedID: "",
      selectedKind: "",
      clickCount: 0,
      pointerX: initialWidth / 2,
      pointerY: initialHeight / 2,
      eventRevision: 0,
      eventType: "",
      eventTargetIndex: -1,
      eventTargetID: "",
      eventTargetKind: "",
      eventTargetInstanceIndex: -1,
      eventTargetPrimitiveIndex: -1,
      eventTargetTriangleIndex: -1,
      eventTargetWorldX: 0,
      eventTargetRayOriginX: 0,
      eventTargetRayOriginY: 0,
      eventTargetRayOriginZ: 0,
      eventTargetRayDirX: 0,
      eventTargetRayDirY: 0,
      eventTargetRayDirZ: 0,
      eventTargetWorldY: 0,
      eventTargetWorldZ: 0,
      eventTargetLocalX: 0,
      eventTargetLocalY: 0,
      eventTargetLocalZ: 0,
      eventTargetUVX: 0,
      eventTargetUVY: 0,
      eventTargetDepth: 0,
      targetInstanceIndex: -1,
      targetPrimitiveIndex: -1,
      targetTriangleIndex: -1,
      targetWorldX: 0,
      targetWorldY: 0,
      targetWorldZ: 0,
      targetLocalX: 0,
      targetLocalY: 0,
      targetLocalZ: 0,
      targetUVX: 0,
      targetUVY: 0,
      targetDepth: 0,
      targetRayOriginX: 0,
      targetRayOriginY: 0,
      targetRayOriginZ: 0,
      targetRayDirX: 0,
      targetRayDirY: 0,
      targetRayDirZ: 0,
      publishedKey: "",
      publishedEventKey: "",
      publishedHoverSlug: "",
      publishedDownSlug: "",
      publishedSelectedSlug: "",
      objectClickCounts: Object.create(null),
      publishedObjectClickCounts: Object.create(null),
    };
  }

  function sceneDragTargetAtEvent(event, canvas, readViewport, readSceneBundle, initialWidth, initialHeight) {
    const metrics = sceneDragViewportMetrics(readViewport, initialWidth, initialHeight);
    const pointer = sceneLocalPointerPoint(event, canvas, metrics.width, metrics.height);
    return sceneBundlePointerDragTarget(readSceneBundle && readSceneBundle(), pointer, metrics.width, metrics.height);
  }

  function updateSceneDragOrbit(state, sample, width, height) {
    state.orbitX = sceneClamp(state.orbitX + sample.deltaX / Math.max(width / 2, 1), SCENE_ORBIT_PITCH_MIN, SCENE_ORBIT_PITCH_MAX);
    state.orbitY = sceneClamp(state.orbitY - sample.deltaY / Math.max(height / 2, 1), SCENE_ORBIT_YAW_MIN, SCENE_ORBIT_YAW_MAX);
  }

  function publishSceneDragInteraction(canvas, event, phase, state, dragNamespace, readViewport, initialWidth, initialHeight) {
    const metrics = sceneDragViewportMetrics(readViewport, initialWidth, initialHeight);
    const sample = sceneLocalPointerSample(event, canvas, metrics.width, metrics.height, state, phase);
    if (!dragNamespace) {
      publishPointerSignals(sample);
      return;
    }
    if (phase === "move") {
      updateSceneDragOrbit(state, sample, metrics.width, metrics.height);
    }
    publishSceneDragSignals(dragNamespace, state, phase !== "end");
  }

  function resetSceneDragInteraction(state, dragNamespace, readViewport, initialWidth, initialHeight) {
    state.pointerId = null;
    state.targetIndex = -1;
    if (dragNamespace) {
      return;
    }
    const metrics = sceneDragViewportMetrics(readViewport, initialWidth, initialHeight);
    resetScenePointerSample(metrics.width, metrics.height, state);
  }

  function scenePrimaryPointerEvent(event) {
    if (!event) {
      return false;
    }
    if (event.pointerType === "mouse") {
      return event.button === 0 || event.button == null;
    }
    return event.button == null || event.button === 0;
  }

  function scenePickMatchesPointer(state, event) {
    if (state.pointerId == null) {
      return true;
    }
    if (!event || event.type === "lostpointercapture") {
      return true;
    }
    if (event.pointerId == null) {
      return true;
    }
    return event.pointerId === state.pointerId;
  }

  function sceneApplyCurrentHitMetadata(state, target) {
    const hit = sceneTargetHitSnapshot(target);
    state.targetInstanceIndex = hit.targetInstanceIndex;
    state.targetPrimitiveIndex = hit.targetPrimitiveIndex;
    state.targetTriangleIndex = hit.targetTriangleIndex;
    state.targetWorldX = hit.worldX;
    state.targetWorldY = hit.worldY;
    state.targetWorldZ = hit.worldZ;
    state.targetLocalX = hit.localX;
    state.targetLocalY = hit.localY;
    state.targetLocalZ = hit.localZ;
    state.targetUVX = hit.uvX;
    state.targetUVY = hit.uvY;
    state.targetDepth = hit.depth;
    state.targetRayOriginX = hit.rayOriginX;
    state.targetRayOriginY = hit.rayOriginY;
    state.targetRayOriginZ = hit.rayOriginZ;
    state.targetRayDirX = hit.rayDirX;
    state.targetRayDirY = hit.rayDirY;
    state.targetRayDirZ = hit.rayDirZ;
  }

  function sceneApplyEventHitMetadata(state, target) {
    const hit = sceneTargetHitSnapshot(target);
    state.eventTargetInstanceIndex = hit.targetInstanceIndex;
    state.eventTargetPrimitiveIndex = hit.targetPrimitiveIndex;
    state.eventTargetTriangleIndex = hit.targetTriangleIndex;
    state.eventTargetWorldX = hit.worldX;
    state.eventTargetWorldY = hit.worldY;
    state.eventTargetWorldZ = hit.worldZ;
    state.eventTargetLocalX = hit.localX;
    state.eventTargetLocalY = hit.localY;
    state.eventTargetLocalZ = hit.localZ;
    state.eventTargetUVX = hit.uvX;
    state.eventTargetUVY = hit.uvY;
    state.eventTargetDepth = hit.depth;
    state.eventTargetRayOriginX = hit.rayOriginX;
    state.eventTargetRayOriginY = hit.rayOriginY;
    state.eventTargetRayOriginZ = hit.rayOriginZ;
    state.eventTargetRayDirX = hit.rayDirX;
    state.eventTargetRayDirY = hit.rayDirY;
    state.eventTargetRayDirZ = hit.rayDirZ;
  }

  function sceneApplyPickTarget(state, sample) {
    const target = sample && sample.target ? sample.target : null;
    const pointer = sample && sample.pointer ? sample.pointer : { x: 0, y: 0 };
    state.pointerX = sceneNumber(pointer.x, 0);
    state.pointerY = sceneNumber(pointer.y, 0);
    state.hoverIndex = target ? target.index : -1;
    state.hoverID = sceneTargetID(target);
    state.hoverKind = sceneTargetKind(target);
    sceneApplyCurrentHitMetadata(state, target);
    return target;
  }

  function sceneClearPickDown(state) {
    state.pointerId = null;
    state.downIndex = -1;
    state.downID = "";
    state.downKind = "";
  }

  function sceneSelectPickTarget(state, target) {
    state.selectedIndex = target ? target.index : -1;
    state.selectedID = sceneTargetID(target);
    state.selectedKind = sceneTargetKind(target);
  }

  function scenePickTargetsMatch(target, index, id) {
    if (!target) {
      return false;
    }
    const targetID = target.object && typeof target.object.id === "string" ? target.object.id : "";
    // A mesh changes index when it joins or leaves a batch; its id stays.
    return id ? targetID === id : target.index === index && targetID === id;
  }

  function scenePointerID(event) {
    return event && event.pointerId != null ? event.pointerId : null;
  }

  function sceneCapturePointer(canvas, pointerID) {
    if (pointerID == null || !canvas || typeof canvas.setPointerCapture !== "function") {
      return;
    }
    try {
      canvas.setPointerCapture(pointerID);
    } catch (_) {}
  }

  function sceneReleasePointer(canvas, pointerID) {
    if (pointerID == null || !canvas || typeof canvas.releasePointerCapture !== "function") {
      return;
    }
    try {
      canvas.releasePointerCapture(pointerID);
    } catch (_) {}
  }

  function sceneCurrentHitTarget(state) {
    return {
      instanceIndex: Math.max(-1, Math.floor(sceneNumber(state && state.targetInstanceIndex, -1))),
      primitiveIndex: Math.max(-1, Math.floor(sceneNumber(state && state.targetPrimitiveIndex, -1))),
      triangleIndex: Math.max(-1, Math.floor(sceneNumber(state && state.targetTriangleIndex, -1))),
      worldPosition: {
        x: sceneNumber(state && state.targetWorldX, 0),
        y: sceneNumber(state && state.targetWorldY, 0),
        z: sceneNumber(state && state.targetWorldZ, 0),
      },
      localPosition: {
        x: sceneNumber(state && state.targetLocalX, 0),
        y: sceneNumber(state && state.targetLocalY, 0),
        z: sceneNumber(state && state.targetLocalZ, 0),
      },
      uv: {
        x: sceneNumber(state && state.targetUVX, 0),
        y: sceneNumber(state && state.targetUVY, 0),
      },
      depth: sceneNumber(state && state.targetDepth, 0),
      ray: {
        origin: {
          x: sceneNumber(state && state.targetRayOriginX, 0),
          y: sceneNumber(state && state.targetRayOriginY, 0),
          z: sceneNumber(state && state.targetRayOriginZ, 0),
        },
        dir: {
          x: sceneNumber(state && state.targetRayDirX, 0),
          y: sceneNumber(state && state.targetRayDirY, 0),
          z: sceneNumber(state && state.targetRayDirZ, 0),
        },
      },
    };
  }

  function sceneSnapshotTarget(index, id, kind, hit) {
    const targetIndex = Math.max(-1, Math.floor(sceneNumber(index, -1)));
    const targetID = typeof id === "string" ? id : "";
    const targetKind = typeof kind === "string" ? kind : "";
    if (targetIndex < 0 && !targetID && !targetKind) {
      return null;
    }
    return Object.assign({
      index: targetIndex,
      object: {
        id: targetID,
        kind: targetKind,
      },
    }, hit || {});
  }

  function scenePickStateSnapshot(state) {
    const hit = sceneCurrentHitTarget(state);
    return {
      hover: sceneSnapshotTarget(state.hoverIndex, state.hoverID, state.hoverKind, hit),
      down: sceneSnapshotTarget(state.downIndex, state.downID, state.downKind, hit),
      selected: sceneSnapshotTarget(state.selectedIndex, state.selectedID, state.selectedKind, hit),
      clickCount: Math.max(0, Math.floor(sceneNumber(state.clickCount, 0))),
      pointerX: sceneNumber(state.pointerX, 0),
      pointerY: sceneNumber(state.pointerY, 0),
    };
  }

  function sceneTargetsEqual(left, right) {
    if (!left || !right) {
      return left === right;
    }
    return (sceneTargetID(left) !== "" || sceneTargetIndex(left) === sceneTargetIndex(right)) &&
      sceneTargetID(left) === sceneTargetID(right) &&
      sceneTargetKind(left) === sceneTargetKind(right);
  }

  function sceneDeriveInteractionEvent(action, before, after) {
    switch (action) {
      case "move":
        if (!sceneTargetsEqual(before.hover, after.hover)) {
          return after.hover ? { type: "hover", target: after.hover } : before.hover ? { type: "leave", target: before.hover } : null;
        }
        return null;
      case "down":
        if (after.down) {
          return { type: "down", target: after.down };
        }
        if (before.selected && !after.selected) {
          return { type: "deselect", target: before.selected };
        }
        return null;
      case "up":
        if (after.selected && (!sceneTargetsEqual(before.selected, after.selected) || after.clickCount !== before.clickCount)) {
          return { type: "select", target: after.selected };
        }
        if (before.selected && !after.selected) {
          return { type: "deselect", target: before.selected };
        }
        return null;
      case "cancel":
        return before.down ? { type: "cancel", target: before.down } : null;
      case "leave":
        return before.hover && !after.hover ? { type: "leave", target: before.hover } : null;
      default:
        return null;
    }
  }

  function sceneRecordInteractionEvent(state, interaction) {
    if (!state || !interaction || !interaction.type) {
      return null;
    }
    state.eventRevision = Math.max(0, Math.floor(sceneNumber(state.eventRevision, 0))) + 1;
    state.eventType = interaction.type;
    state.eventTargetIndex = sceneTargetIndex(interaction.target);
    state.eventTargetID = sceneTargetID(interaction.target);
    state.eventTargetKind = sceneTargetKind(interaction.target);
    sceneApplyEventHitMetadata(state, interaction.target);
    const detail = sceneInteractionSnapshot(state);
    return {
      type: detail.type,
      revision: detail.revision,
      targetIndex: detail.targetIndex,
      targetID: detail.targetID,
      targetKind: detail.targetKind,
      targetInstanceIndex: detail.targetInstanceIndex,
      targetPrimitiveIndex: detail.targetPrimitiveIndex,
      targetTriangleIndex: detail.targetTriangleIndex,
      worldX: detail.worldX,
      worldY: detail.worldY,
      worldZ: detail.worldZ,
      localX: detail.localX,
      localY: detail.localY,
      localZ: detail.localZ,
      uvX: detail.uvX,
      uvY: detail.uvY,
      depth: detail.depth,
      rayOriginX: detail.rayOriginX,
      rayOriginY: detail.rayOriginY,
      rayOriginZ: detail.rayOriginZ,
      rayDirX: detail.rayDirX,
      rayDirY: detail.rayDirY,
      rayDirZ: detail.rayDirZ,
      hovered: detail.hovered,
      hoverIndex: detail.hoverIndex,
      hoverID: detail.hoverID,
      hoverKind: detail.hoverKind,
      down: detail.down,
      downIndex: detail.downIndex,
      downID: detail.downID,
      downKind: detail.downKind,
      selected: detail.selected,
      selectedIndex: detail.selectedIndex,
      selectedID: detail.selectedID,
      selectedKind: detail.selectedKind,
      clickCount: detail.clickCount,
      pointerX: detail.pointerX,
      pointerY: detail.pointerY,
    };
  }

  function publishSceneInteractionState(pickNamespace, eventNamespace, state) {
    publishScenePickSignals(pickNamespace, state);
    publishSceneEventSignals(eventNamespace, state);
  }

  function sceneHandlePickMove(state, event, canvas, readViewport, readSceneBundle, initialWidth, initialHeight) {
    if (!scenePickMatchesPointer(state, event)) {
      return false;
    }
    sceneApplyPickTarget(state, scenePickTargetAtEvent(event, canvas, readViewport, readSceneBundle, initialWidth, initialHeight));
    return true;
  }

  function sceneHandlePickDown(state, event, canvas, readViewport, readSceneBundle, initialWidth, initialHeight) {
    if (!scenePrimaryPointerEvent(event)) {
      return false;
    }
    const sample = scenePickTargetAtEvent(event, canvas, readViewport, readSceneBundle, initialWidth, initialHeight);
    const target = sceneApplyPickTarget(state, sample);
    if (!target) {
      sceneClearPickDown(state);
      sceneSelectPickTarget(state, null);
      return false;
    }
    state.pointerId = scenePointerID(event);
    state.downIndex = target.index;
    state.downID = sceneTargetID(target);
    state.downKind = sceneTargetKind(target);
    return true;
  }

  function sceneHandlePickUp(state, event, canvas, readViewport, readSceneBundle, initialWidth, initialHeight) {
    if (!scenePickMatchesPointer(state, event)) {
      return { handled: false, pointerId: null };
    }
    const downIndex = state.downIndex;
    const downID = state.downID;
    const pointerID = state.pointerId;
    const sample = scenePickTargetAtEvent(event, canvas, readViewport, readSceneBundle, initialWidth, initialHeight);
    const target = sceneApplyPickTarget(state, sample);
    if (downIndex >= 0) {
      if (scenePickTargetsMatch(target, downIndex, downID)) {
        state.clickCount += 1;
        sceneSelectPickTarget(state, target);
        const selectedSlug = sceneObjectSignalSlug(state.selectedIndex, state.selectedID, state.selectedKind);
        if (selectedSlug) {
          const previousCount = state.objectClickCounts && state.objectClickCounts[selectedSlug];
          state.objectClickCounts[selectedSlug] = Math.max(0, Math.floor(sceneNumber(previousCount, 0))) + 1;
        }
      } else if (!target) {
        sceneSelectPickTarget(state, null);
      }
    }
    sceneClearPickDown(state);
    return { handled: pointerID != null || downIndex >= 0, pointerId: pointerID };
  }

  function sceneHandlePickCancel(state, event) {
    if (!scenePickMatchesPointer(state, event)) {
      return { handled: false, pointerId: null };
    }
    const pointerID = state.pointerId;
    const handled = pointerID != null || state.downIndex >= 0;
    sceneClearPickDown(state);
    return { handled, pointerId: pointerID };
  }

  function sceneHandlePickLeave(state) {
    if (state.pointerId != null) {
      return false;
    }
    state.hoverIndex = -1;
    state.hoverID = "";
    state.hoverKind = "";
    sceneApplyCurrentHitMetadata(state, null);
    return true;
  }

  // --- TransformControls gizmo drag commit ------------------------------
  // Mirrors the pure-Go helpers in scene/controls.go (AxisDragParameter,
  // RingDragAngle) so interactive drags and headless tests share one
  // definition. The controller reserves the pointer gesture when the press
  // lands near an active gizmo form; background presses fall through to the
  // camera controls registered after it.

  function sceneGizmoAxisParameter(ray, axisOrigin, axisDir) {
    var axis = sceneNormalizeVec(axisDir);
    var dir = sceneNormalizeVec(ray.dir);
    if (!axis || !dir) return null;
    var w = { x: ray.origin.x - axisOrigin.x, y: ray.origin.y - axisOrigin.y, z: ray.origin.z - axisOrigin.z };
    var b = axis.x * dir.x + axis.y * dir.y + axis.z * dir.z;
    var denom = 1 - b * b;
    if (Math.abs(denom) < 1e-12) return null;
    var d = axis.x * w.x + axis.y * w.y + axis.z * w.z;
    var e = dir.x * w.x + dir.y * w.y + dir.z * w.z;
    return -((b * e - d) / denom);
  }

  function sceneGizmoRayPointDistance(ray, point) {
    var dir = sceneNormalizeVec(ray.dir);
    if (!dir) return Infinity;
    var w = { x: point.x - ray.origin.x, y: point.y - ray.origin.y, z: point.z - ray.origin.z };
    var t = Math.max(0, w.x * dir.x + w.y * dir.y + w.z * dir.z);
    var c = { x: ray.origin.x + dir.x * t, y: ray.origin.y + dir.y * t, z: ray.origin.z + dir.z * t };
    return Math.hypot(point.x - c.x, point.y - c.y, point.z - c.z);
  }

  function sceneGizmoRingAngle(ray, center, normal) {
    var n = sceneNormalizeVec(normal);
    var dir = sceneNormalizeVec(ray.dir);
    if (!n || !dir) return null;
    var denom = n.x * dir.x + n.y * dir.y + n.z * dir.z;
    if (Math.abs(denom) < 1e-9) return null;
    var t = ((center.x - ray.origin.x) * n.x + (center.y - ray.origin.y) * n.y + (center.z - ray.origin.z) * n.z) / denom;
    if (t < 0) return null;
    var hit = { x: ray.origin.x + dir.x * t, y: ray.origin.y + dir.y * t, z: ray.origin.z + dir.z * t };
    var reference = Math.abs(n.x) > 0.999 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
    var refDot = reference.x * n.x + reference.y * n.y + reference.z * n.z;
    var tx = sceneNormalizeVec({ x: reference.x - n.x * refDot, y: reference.y - n.y * refDot, z: reference.z - n.z * refDot });
    if (!tx) return null;
    var ty = { x: n.y * tx.z - n.z * tx.y, y: n.z * tx.x - n.x * tx.z, z: n.x * tx.y - n.y * tx.x };
    var local = { x: hit.x - center.x, y: hit.y - center.y, z: hit.z - center.z };
    return {
      angle: Math.atan2(local.x * ty.x + local.y * ty.y + local.z * ty.z, local.x * tx.x + local.y * tx.y + local.z * tx.z),
      radius: Math.hypot(local.x, local.y, local.z),
    };
  }

  function sceneNormalizeVec(v) {
    if (!v) return null;
    var length = Math.hypot(sceneNumber(v.x, 0), sceneNumber(v.y, 0), sceneNumber(v.z, 0));
    if (!(length > 1e-12)) return null;
    return { x: sceneNumber(v.x, 0) / length, y: sceneNumber(v.y, 0) / length, z: sceneNumber(v.z, 0) / length };
  }

  var SCENE_GIZMO_AXES = { x: { x: 1, y: 0, z: 0 }, y: { x: 0, y: 1, z: 0 }, z: { x: 0, y: 0, z: 1 } };

  function setupSceneGizmoDragInteractions(canvas, props, readViewport, readSceneBundle, readGizmoContext, emitGizmo) {
    if (!canvas || typeof readGizmoContext !== "function") {
      return { dispose: function() {} };
    }
    var size = 1.25;
    var drag = null;

    function pointerRay(event) {
      var bundle = typeof readSceneBundle === "function" ? readSceneBundle() : null;
      if (!bundle || !bundle.camera) return null;
      var metrics = sceneDragViewportMetrics(readViewport, sceneNumber(props.width, 720), sceneNumber(props.height, 420));
      var rect = canvas.getBoundingClientRect();
      var px = ((event.clientX - rect.left) / Math.max(rect.width, 1)) * metrics.width;
      var py = ((event.clientY - rect.top) / Math.max(rect.height, 1)) * metrics.height;
      return sceneScreenToRay(px, py, metrics.width, metrics.height, bundle.camera, bundle.worldOrigin);
    }

    function payloadFor(phase) {
      var out = { target: drag.target, mode: drag.mode, axis: drag.axis, phase: phase };
      if (drag.position) out.position = { x: drag.position.x, y: drag.position.y, z: drag.position.z };
      if (drag.mode === "scale") out.scaleFactor = drag.scaleFactor;
      if (drag.mode === "rotate") out.angleDelta = drag.angleDelta;
      return out;
    }

    function onPointerDown(event) {
      if (event.button !== 0 || drag) return;
      var context = readGizmoContext();
      if (!context || !context.targetID || !context.mode || !context.anchor) return;
      var ray = pointerRay(event);
      if (!ray) return;
      var anchor = context.anchor;
      var mode = context.mode;
      var reserve = null;
      if (mode === "translate" || mode === "scale") {
        var bestAxis = "";
        var bestDistance = size * 0.18;
        for (var key in SCENE_GIZMO_AXES) {
          var axis = SCENE_GIZMO_AXES[key];
          var t = sceneGizmoAxisParameter(ray, anchor, axis);
          if (t == null || t < -size * 0.1 || t > size * 1.2) continue;
          var onAxis = { x: anchor.x + axis.x * t, y: anchor.y + axis.y * t, z: anchor.z + axis.z * t };
          var distance = sceneGizmoRayPointDistance(ray, onAxis);
          if (distance < bestDistance) {
            bestDistance = distance;
            bestAxis = key;
            reserve = { axis: key, t0: t };
          }
        }
        if (!reserve) return;
      } else if (mode === "rotate") {
        var ring = sceneGizmoRingAngle(ray, anchor, SCENE_GIZMO_AXES.z);
        if (!ring || Math.abs(ring.radius - size) > size * 0.3) return;
        reserve = { axis: "z", angle0: ring.angle };
      } else {
        return;
      }
      drag = {
        pointerId: event.pointerId,
        target: context.targetID,
        mode: mode,
        axis: reserve.axis,
        anchor: { x: anchor.x, y: anchor.y, z: anchor.z },
        t0: reserve.t0,
        angle0: reserve.angle0,
        position: null,
        scaleFactor: 1,
        angleDelta: 0,
      };
      event.preventDefault();
      if (typeof event.stopImmediatePropagation === "function") event.stopImmediatePropagation();
      if (typeof canvas.setPointerCapture === "function" && event.pointerId != null) {
        try { canvas.setPointerCapture(event.pointerId); } catch (_) {}
      }
      document.addEventListener("pointermove", onPointerMove);
      document.addEventListener("pointerup", onPointerUp);
      document.addEventListener("pointercancel", onPointerUp);
      if (typeof emitGizmo === "function") emitGizmo(payloadFor("start"));
    }

    function applyPointer(event) {
      var ray = pointerRay(event);
      if (!ray || !drag) return false;
      var axis = SCENE_GIZMO_AXES[drag.axis];
      if (drag.mode === "rotate") {
        var ring = sceneGizmoRingAngle(ray, drag.anchor, SCENE_GIZMO_AXES.z);
        if (!ring) return false;
        drag.angleDelta = ring.angle - drag.angle0;
        return true;
      }
      var t = sceneGizmoAxisParameter(ray, drag.anchor, axis);
      if (t == null) return false;
      if (drag.mode === "translate") {
        var delta = t - drag.t0;
        drag.position = { x: drag.anchor.x + axis.x * delta, y: drag.anchor.y + axis.y * delta, z: drag.anchor.z + axis.z * delta };
        return true;
      }
      if (drag.mode === "scale") {
        if (Math.abs(drag.t0) < 1e-9) return false;
        drag.scaleFactor = Math.max(0.01, t / drag.t0);
        return true;
      }
      return false;
    }

    function onPointerMove(event) {
      if (!drag || (drag.pointerId != null && event.pointerId !== drag.pointerId)) return;
      if (applyPointer(event) && typeof emitGizmo === "function") emitGizmo(payloadFor("move"));
    }

    function onPointerUp(event) {
      if (!drag || (drag.pointerId != null && event.pointerId !== drag.pointerId)) return;
      applyPointer(event);
      var payload = payloadFor("end");
      var pointerId = drag.pointerId;
      drag = null;
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("pointercancel", onPointerUp);
      if (typeof canvas.releasePointerCapture === "function" && pointerId != null) {
        try { canvas.releasePointerCapture(pointerId); } catch (_) {}
      }
      if (typeof emitGizmo === "function") emitGizmo(payload);
    }

    canvas.addEventListener("pointerdown", onPointerDown);
    return {
      dispose: function() {
        canvas.removeEventListener("pointerdown", onPointerDown);
        document.removeEventListener("pointermove", onPointerMove);
        document.removeEventListener("pointerup", onPointerUp);
        document.removeEventListener("pointercancel", onPointerUp);
        drag = null;
      },
    };
  }

  function setupSceneDragInteractions(canvas, props, readViewport, readSceneBundle) {
    if (!canvas || !sceneBool(props.dragToRotate, false)) {
      return { dispose() {} };
    }

    const dragNamespace = sceneDragSignalNamespace(props);
    const initialMetrics = sceneDragViewportMetrics(readViewport, sceneNumber(props.width, 720), sceneNumber(props.height, 420));
    const initialWidth = initialMetrics.width;
    const initialHeight = initialMetrics.height;
    const state = createSceneDragState(initialWidth, initialHeight);
    let documentListenersAttached = false;

    canvas.style.cursor = "grab";
    canvas.style.touchAction = "none";

    function attachDocumentListeners() {
      if (documentListenersAttached) {
        return;
      }
      documentListenersAttached = true;
      document.addEventListener("pointermove", onPointerMove);
      document.addEventListener("pointerup", finishDrag);
      document.addEventListener("pointercancel", finishDrag);
    }

    function detachDocumentListeners() {
      if (!documentListenersAttached) {
        return;
      }
      documentListenersAttached = false;
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerup", finishDrag);
      document.removeEventListener("pointercancel", finishDrag);
    }

    function onPointerDown(event) {
      if (!scenePointerCanStartDrag(state, event)) {
        return;
      }
      const target = sceneDragTargetAtEvent(event, canvas, readViewport, readSceneBundle, initialWidth, initialHeight);
      if (!target) {
        return;
      }
      state.active = true;
      state.pointerId = event.pointerId;
      state.targetIndex = target.index;
      canvas.style.cursor = "grabbing";
      attachDocumentListeners();
      if (typeof canvas.setPointerCapture === "function") {
        canvas.setPointerCapture(event.pointerId);
      }
      event.preventDefault();
      event.stopPropagation();
      publishSceneDragInteraction(canvas, event, "start", state, dragNamespace, readViewport, initialWidth, initialHeight);
    }

    function onPointerMove(event) {
      if (!sceneDragMatchesActivePointer(state, event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      publishSceneDragInteraction(canvas, event, "move", state, dragNamespace, readViewport, initialWidth, initialHeight);
    }

    function finishDrag(event) {
      if (!sceneDragMatchesActivePointer(state, event)) {
        return;
      }
      const wasActive = state.active;
      state.active = false;
      canvas.style.cursor = "grab";
      detachDocumentListeners();
      if (!wasActive) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (state.pointerId != null && typeof canvas.releasePointerCapture === "function") {
        try {
          canvas.releasePointerCapture(state.pointerId);
        } catch (_) {}
      }
      state.pointerId = null;
      state.targetIndex = -1;
      publishSceneDragInteraction(canvas, event, "end", state, dragNamespace, readViewport, initialWidth, initialHeight);
      resetSceneDragInteraction(state, dragNamespace, readViewport, initialWidth, initialHeight);
    }

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", finishDrag);
    canvas.addEventListener("pointercancel", finishDrag);
    canvas.addEventListener("lostpointercapture", finishDrag);

    return {
      dispose() {
        canvas.removeEventListener("pointerdown", onPointerDown);
        canvas.removeEventListener("pointermove", onPointerMove);
        canvas.removeEventListener("pointerup", finishDrag);
        canvas.removeEventListener("pointercancel", finishDrag);
        canvas.removeEventListener("lostpointercapture", finishDrag);
        detachDocumentListeners();
        canvas.style.cursor = "";
        canvas.style.touchAction = "";
        if (state.active && dragNamespace) {
          state.active = false;
          state.pointerId = null;
          state.targetIndex = -1;
          publishSceneDragSignals(dragNamespace, state, false);
        } else {
          state.active = false;
        }
        resetSceneDragInteraction(state, dragNamespace, readViewport, initialWidth, initialHeight);
      },
    };
  }

  function setupScenePickInteractions(canvas, props, readViewport, readSceneBundle, emitInteraction, interactiveEnabled, emitPointerPhase) {
    const pickNamespace = scenePickSignalNamespace(props);
    const eventNamespace = sceneEventSignalNamespace(props);
    const cursorNamespace = sceneCursorSignalNamespace(props);
    if (!canvas || (!pickNamespace && !eventNamespace && !cursorNamespace && !interactiveEnabled)) {
      return {
        getSnapshot() {
          return null;
        },
        dispose() {},
      };
    }

    const initialMetrics = sceneDragViewportMetrics(readViewport, sceneNumber(props.width, 720), sceneNumber(props.height, 420));
    const initialWidth = initialMetrics.width;
    const initialHeight = initialMetrics.height;
    const state = createScenePickState(initialWidth, initialHeight);
    let documentListenersAttached = false;
    let publishedCursorKey = "";

    function publish() {
      publishSceneInteractionState(pickNamespace, eventNamespace, state);
      if (cursorNamespace) {
        const metrics = sceneDragViewportMetrics(readViewport, initialWidth, initialHeight);
        const nx = sceneClamp(state.pointerX / Math.max(metrics.width, 1), 0, 1);
        const ny = sceneClamp(state.pointerY / Math.max(metrics.height, 1), 0, 1);
        const key = nx + "|" + ny;
        if (key !== publishedCursorKey) { publishedCursorKey = key; queueInputSignal(cursorNamespace, { x: nx, y: ny }); }
      }
    }

    function emit(action, before) {
      const interaction = sceneDeriveInteractionEvent(action, before, scenePickStateSnapshot(state));
      const detail = sceneRecordInteractionEvent(state, interaction);
      if (detail && typeof emitInteraction === "function") {
        emitInteraction(detail);
      }
    }

    function emitFocusPointer(type, targetID, clicked) {
      if (typeof emitPointerPhase === "function") emitPointerPhase(type, targetID || "", clicked === true);
    }

    function attachDocumentListeners() {
      if (documentListenersAttached) {
        return;
      }
      documentListenersAttached = true;
      document.addEventListener("pointermove", onPointerMove);
      document.addEventListener("pointerup", onPointerUp);
      document.addEventListener("pointercancel", onPointerCancel);
    }

    function detachDocumentListeners() {
      if (!documentListenersAttached) {
        return;
      }
      documentListenersAttached = false;
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("pointercancel", onPointerCancel);
    }

    var lastMoveEvent = null;
    function onPointerMove(event) {
      if (event && event === lastMoveEvent) return;
      lastMoveEvent = event;
      const before = scenePickStateSnapshot(state);
      if (!sceneHandlePickMove(state, event, canvas, readViewport, readSceneBundle, initialWidth, initialHeight)) {
        return;
      }
      emit("move", before);
      emitFocusPointer("move", state.hoverID, false);
      publish();
    }

    function onPointerDown(event) {
      const before = scenePickStateSnapshot(state);
      const handled = sceneHandlePickDown(state, event, canvas, readViewport, readSceneBundle, initialWidth, initialHeight);
      emit("down", before);
      emitFocusPointer("move", state.hoverID, false);
      if (handled) {
        emitFocusPointer("down", state.downID, false);
        attachDocumentListeners();
        sceneCapturePointer(canvas, state.pointerId);
        event.preventDefault?.();
        event.stopPropagation?.();
      }
      publish();
    }

    function onPointerUp(event) {
      const before = scenePickStateSnapshot(state);
      const downID = state.downID;
      const previousClickCount = state.clickCount;
      const result = sceneHandlePickUp(state, event, canvas, readViewport, readSceneBundle, initialWidth, initialHeight);
      if (!result.handled) {
        return;
      }
      emit("up", before);
      emitFocusPointer("move", state.hoverID, false);
      emitFocusPointer("up", downID, state.clickCount > previousClickCount);
      detachDocumentListeners();
      sceneReleasePointer(canvas, result.pointerId);
      if (typeof event.preventDefault === "function") {
        event.preventDefault();
      }
      if (typeof event.stopPropagation === "function") {
        event.stopPropagation();
      }
      publish();
    }

    function onPointerCancel(event) {
      const before = scenePickStateSnapshot(state);
      const downID = state.downID;
      const result = sceneHandlePickCancel(state, event);
      if (!result.handled) {
        return;
      }
      emit("cancel", before);
      emitFocusPointer("cancel", downID, false);
      detachDocumentListeners();
      sceneReleasePointer(canvas, result.pointerId);
      publish();
    }

    function onPointerLeave() {
      const before = scenePickStateSnapshot(state);
      const hoverID = state.hoverID;
      if (!sceneHandlePickLeave(state)) {
        return;
      }
      emitFocusPointer("leave", hoverID, false);
      emit("leave", before);
      publish();
    }

    // WebXR controller and hand presses arrive as their own event (xr-session.ts),
    // so they reach picking without also driving the orbit or drag controls.
    function onXRPointer(event) {
      const press = event && event.detail;
      if (!press) return;
      if (press.type === "pointerdown") onPointerDown(press);
      else if (press.type === "pointerup") onPointerUp(press);
      else if (press.type === "pointercancel") onPointerCancel(press);
      else if (press.type === "pointerleave") onPointerLeave();
      else onPointerMove(press);
    }

    canvas.addEventListener("gosx:scene3d:xr-pointer", onXRPointer);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerCancel);
    canvas.addEventListener("pointerleave", onPointerLeave);
    canvas.addEventListener("lostpointercapture", onPointerCancel);
    publish();

    return {
      getSnapshot() {
        return sceneInteractionSnapshot(state);
      },
      dispose() {
        canvas.removeEventListener("gosx:scene3d:xr-pointer", onXRPointer);
        canvas.removeEventListener("pointermove", onPointerMove);
        canvas.removeEventListener("pointerdown", onPointerDown);
        canvas.removeEventListener("pointerup", onPointerUp);
        canvas.removeEventListener("pointercancel", onPointerCancel);
        canvas.removeEventListener("pointerleave", onPointerLeave);
        canvas.removeEventListener("lostpointercapture", onPointerCancel);
        detachDocumentListeners();
        sceneReleasePointer(canvas, state.pointerId);
        state.pointerId = null;
        state.hoverIndex = -1;
        state.hoverID = "";
        state.hoverKind = "";
        state.downIndex = -1;
        state.downID = "";
        state.downKind = "";
        state.selectedIndex = -1;
        state.selectedID = "";
        state.selectedKind = "";
        state.clickCount = 0;
        state.eventType = "";
        state.eventTargetIndex = -1;
        state.eventTargetID = "";
        state.eventTargetKind = "";
        sceneApplyEventHitMetadata(state, null);
        sceneApplyCurrentHitMetadata(state, null);
        state.objectClickCounts = Object.create(null);
        publish();
      },
    };
  }
