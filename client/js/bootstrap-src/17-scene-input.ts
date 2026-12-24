  // Scene input — pointer, drag, and pick interaction handling for 3D scenes.
  var SCENE_PICK_MIN_EXTENT_X = 0.12;
  var SCENE_PICK_MIN_EXTENT_Y = 0.08;
  var SCENE_POINTER_PAD_MIN = 12;
  var SCENE_POINTER_PAD_RANGE = 22;
  var SCENE_POINTER_PAD_SCALE = 0.08;
  // SCENE_POINT_PICK_RADIUS is the world-space hit radius for a primitive that
  // has no world extent: one particle of a Points cloud, or a Sprite billboard.
  // Both size themselves in screen pixels, so neither owns a surface a ray can
  // intersect. The value mirrors scene.DefaultPointThreshold in
  // scene/raycast.go, so a headless trace and a browser pick return the same
  // distance for the same ray. Change both or neither.
  var SCENE_POINT_PICK_RADIUS = 0.1;

  function sceneLocalPointerPoint(event, canvas, width, height) {
    const rect = canvas.getBoundingClientRect();
    const safeWidth = Math.max(rect.width || 0, 1);
    const safeHeight = Math.max(rect.height || 0, 1);
    return {
      x: sceneClamp(((sceneNumber(event && event.clientX, rect.left) - rect.left) / safeWidth) * width, 0, width),
      y: sceneClamp(((sceneNumber(event && event.clientY, rect.top) - rect.top) / safeHeight) * height, 0, height),
    };
  }

  function scenePickSignalNamespace(props) {
    const value = props && props.pickSignalNamespace;
    return typeof value === "string" ? value.trim() : "";
  }

  function sceneEventSignalNamespace(props) {
    const value = props && props.eventSignalNamespace;
    return typeof value === "string" ? value.trim() : "";
  }

  function sceneTargetInt(target, key) {
    return target && target[key] != null ? Math.max(-1, Math.floor(sceneNumber(target[key], -1))) : -1;
  }

  function sceneBoundsSize(bounds) {
    if (!bounds || typeof bounds !== "object") return [0, 0, 0];
    return [
      Math.abs(sceneNumber(bounds.maxX, 0) - sceneNumber(bounds.minX, 0)),
      Math.abs(sceneNumber(bounds.maxY, 0) - sceneNumber(bounds.minY, 0)),
      Math.abs(sceneNumber(bounds.maxZ, 0) - sceneNumber(bounds.minZ, 0)),
    ].sort(function(a, b) { return b - a; });
  }

  function sceneObjectAllowsPointerPick(object) {
    if (!object || object.viewCulled) {
      return false;
    }
    if (typeof object.pickable === "boolean") {
      return object.pickable;
    }
    if (object.kind === "plane") {
      return false;
    }
    const extents = sceneBoundsSize(object.bounds);
    return extents[0] > SCENE_PICK_MIN_EXTENT_X && extents[1] > SCENE_PICK_MIN_EXTENT_Y;
  }

  function sceneWorldPointAt(source, vertexIndex, out) {
    if (!source || typeof source.length !== "number") return null;
    const offset = Math.max(0, vertexIndex * 3);
    if (offset + 2 >= source.length) return null;
    const x = sceneNumber(source[offset], 0), y = sceneNumber(source[offset + 1], 0), z = sceneNumber(source[offset + 2], 0);
    if (out) { out.x = x; out.y = y; out.z = z; return out; }
    return { x, y, z };
  }

  function sceneWorldUVAt(source, vertexIndex) {
    if (!source || typeof source.length !== "number") {
      return null;
    }
    const offset = Math.max(0, vertexIndex * 2);
    if (offset + 1 >= source.length) {
      return null;
    }
    return {
      x: sceneNumber(source[offset], 0),
      y: sceneNumber(source[offset + 1], 0),
    };
  }

  function sceneInterpolatedHitUV(uv0, uv1, uv2, hit) {
    if (!uv0 || !uv1 || !uv2 || !hit) {
      return null;
    }
    const u = sceneNumber(hit.u, 0);
    const v = sceneNumber(hit.v, 0);
    const w = 1 - u - v;
    return {
      x: uv0.x * w + uv1.x * u + uv2.x * v,
      y: uv0.y * w + uv1.y * u + uv2.y * v,
    };
  }

  function sceneProjectedObjectSegments(bundle, object, width, height) {
    if (!bundle || !bundle.camera || !object) {
      return [];
    }
    const vertexOffset = Math.max(0, Math.floor(sceneNumber(object.vertexOffset, 0)));
    const vertexCount = Math.max(0, Math.floor(sceneNumber(object.vertexCount, 0)));
    if (vertexCount < 2) {
      return [];
    }
    const source = bundle.worldPositions;
    if (!source || typeof source.length !== "number") {
      return [];
    }
    const segments = [];
    for (let i = 0; i + 1 < vertexCount; i += 2) {
      const fromWorld = sceneWorldPointAt(source, vertexOffset + i);
      const toWorld = sceneWorldPointAt(source, vertexOffset + i + 1);
      if (!fromWorld || !toWorld) {
        continue;
      }
      const from = sceneProjectPoint(fromWorld, bundle.camera, width, height);
      const to = sceneProjectPoint(toWorld, bundle.camera, width, height);
      if (!from || !to) {
        continue;
      }
      segments.push([from, to]);
    }
    return segments;
  }

  function sceneProjectedSegmentsBounds(segments) {
    if (!Array.isArray(segments) || !segments.length) {
      return null;
    }
    let minX = segments[0][0].x;
    let maxX = segments[0][0].x;
    let minY = segments[0][0].y;
    let maxY = segments[0][0].y;
    for (const segment of segments) {
      for (const point of segment) {
        minX = Math.min(minX, point.x);
        maxX = Math.max(maxX, point.x);
        minY = Math.min(minY, point.y);
        maxY = Math.max(maxY, point.y);
      }
    }
    return { minX, maxX, minY, maxY };
  }

  function scenePointerPadding(bounds) {
    if (!bounds) {
      return SCENE_POINTER_PAD_MIN;
    }
    const span = Math.max(bounds.maxX - bounds.minX, bounds.maxY - bounds.minY);
    return sceneClamp(span * SCENE_POINTER_PAD_SCALE, SCENE_POINTER_PAD_MIN, SCENE_POINTER_PAD_RANGE);
  }

  function sceneDistanceToSegment(point, from, to) {
    const deltaX = to.x - from.x;
    const deltaY = to.y - from.y;
    const lengthSquared = deltaX * deltaX + deltaY * deltaY;
    if (lengthSquared <= 0.0001) {
      return Math.hypot(point.x - from.x, point.y - from.y);
    }
    const t = sceneClamp(((point.x - from.x) * deltaX + (point.y - from.y) * deltaY) / lengthSquared, 0, 1);
    const closestX = from.x + deltaX * t;
    const closestY = from.y + deltaY * t;
    return Math.hypot(point.x - closestX, point.y - closestY);
  }

  function sceneProjectedObjectHull(segments) {
    const points = [];
    const seen = new Set();
    for (const segment of segments) {
      for (const point of segment) {
        const key = point.x.toFixed(3) + ":" + point.y.toFixed(3);
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        points.push({ x: point.x, y: point.y });
      }
    }
    if (points.length < 3) {
      return points;
    }
    points.sort(function(a, b) {
      return a.x === b.x ? a.y - b.y : a.x - b.x;
    });
    const lower = [];
    for (const point of points) {
      while (lower.length >= 2 && sceneTurnDirection(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) {
        lower.pop();
      }
      lower.push(point);
    }
    const upper = [];
    for (let i = points.length - 1; i >= 0; i -= 1) {
      const point = points[i];
      while (upper.length >= 2 && sceneTurnDirection(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) {
        upper.pop();
      }
      upper.push(point);
    }
    lower.pop();
    upper.pop();
    return lower.concat(upper);
  }

  function sceneTurnDirection(a, b, c) {
    return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  }

  function scenePointInPolygon(point, polygon) {
    if (!Array.isArray(polygon) || polygon.length < 3) {
      return false;
    }
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i, i += 1) {
      const xi = polygon[i].x;
      const yi = polygon[i].y;
      const xj = polygon[j].x;
      const yj = polygon[j].y;
      const intersects = ((yi > point.y) !== (yj > point.y)) &&
        (point.x < ((xj - xi) * (point.y - yi)) / ((yj - yi) || 0.000001) + xi);
      if (intersects) {
        inside = !inside;
      }
    }
    return inside;
  }

  function sceneObjectDepthCenter(object, camera) {
    const bounds = object && object.bounds;
    if (!bounds) {
      return sceneWorldPointDepth(0, camera);
    }
    return sceneBoundsDepthMetrics(bounds, camera).center;
  }

  function sceneObjectPointerCapture(bundle, object, point, width, height) {
    const segments = sceneProjectedObjectSegments(bundle, object, width, height);
    if (!segments.length) {
      return null;
    }
    const bounds = sceneProjectedSegmentsBounds(segments);
    if (!bounds) {
      return null;
    }
    const padding = scenePointerPadding(bounds);
    if (
      point.x < bounds.minX - padding ||
      point.x > bounds.maxX + padding ||
      point.y < bounds.minY - padding ||
      point.y > bounds.maxY + padding
    ) {
      return null;
    }
    let minDistance = Number.POSITIVE_INFINITY;
    for (const segment of segments) {
      minDistance = Math.min(minDistance, sceneDistanceToSegment(point, segment[0], segment[1]));
    }
    const inside = scenePointInPolygon(point, sceneProjectedObjectHull(segments));
    if (!inside && minDistance > padding) {
      return null;
    }
    return {
      inside,
      distance: inside ? 0 : minDistance,
      depth: sceneObjectDepthCenter(object, bundle.camera),
      area: Math.max(1, (bounds.maxX - bounds.minX) * (bounds.maxY - bounds.minY)),
    };
  }

  function scenePointerCaptureIsBetter(candidate, current) {
    if (!current) {
      return true;
    }
    if (candidate.inside !== current.inside) {
      return candidate.inside;
    }
    if (Math.abs(candidate.distance - current.distance) > 0.5) {
      return candidate.distance < current.distance;
    }
    if (Math.abs(candidate.depth - current.depth) > 0.01) {
      return candidate.depth < current.depth;
    }
    return candidate.area < current.area;
  }

  function sceneRaycastPick(pointerX, pointerY, width, height, camera, bundle) {
    if (!bundle) {
      return null;
    }

    return sceneRaycastPickRay(sceneScreenToRay(pointerX, pointerY, width, height, camera), bundle);
  }

  // The nearest thing a world-space ray hits. A pointer makes its ray from the
  // camera; a WebXR controller or hand supplies its own.
  function sceneRaycastPickRay(ray, bundle) {
    if (!bundle) return null;
    var closest = sceneRaycastPickGroup(ray, bundle.meshObjects, bundle.worldMeshPositions, 0, bundle.worldMeshUVs);
    closest = sceneNearestRaycastHit(closest, sceneRaycastPickInstancedMeshes(ray, bundle.instancedMeshes, 0));
    closest = sceneNearestRaycastHit(closest, sceneRaycastPickGroup(ray, bundle.objects, bundle.worldPositions, 0, null));
    closest = sceneNearestRaycastHit(closest, sceneRaycastPickLineDrawn(ray, bundle));
    closest = sceneNearestRaycastHit(closest, sceneRaycastPickPoints(ray, bundle));
    if (closest) closest.ray = ray;
    // A floating origin draws the scene relative to it; hits and their rays are
    // reported in world coordinates.
    const origin = bundle.worldOrigin;
    if (origin && closest) {
      const at = ray.origin;
      closest.ray = { origin: { x: at.x + origin.x, y: at.y + origin.y, z: at.z + origin.z }, dir: ray.dir };
      const point = closest.point;
      if (point) { point.x += origin.x; point.y += origin.y; point.z += origin.z; }
    }
    return closest;
  }

  // The nearest mesh or batch drawn as lines, hit on the surface its lines
  // outline. Its index follows those of the filled ones.
  function sceneRaycastPickLineDrawn(ray, bundle, allowObject) {
    const hit = sceneRaycastPickGroup(ray, bundle.pickObjects, null, (bundle.meshObjects || []).length, null, allowObject);
    if (allowObject) return hit;
    return sceneNearestRaycastHit(hit, sceneRaycastPickInstancedMeshes(ray, bundle.pickMeshes, (bundle.instancedMeshes || []).length));
  }

  // The nearest batched object the ray hits that allowObject accepts, judged by
  // the object's own kind and world bounds, as for a mesh drawn alone.
  function sceneRaycastPickBatches(ray, bundle, allowObject) {
    const batches = (bundle.instancedMeshes || []).filter(function(mesh) { return mesh && mesh._gosxObjectBatch === true; });
    const batched = sceneRaycastPickInstancedMeshes(ray, batches, (bundle.meshObjects || []).length, function(source, mesh, transforms, base) {
      const local = sceneMeshLocalBounds(mesh.vertices, sceneMeshGeometryRevision(source, mesh.vertices));
      return allowObject({ kind: source.kind, bounds: sceneTransformMeshBounds(local, transforms.subarray(base, base + 16)) });
    });
    return sceneNearestRaycastHit(batched, sceneRaycastPickLineDrawn(ray, bundle, allowObject));
  }

  function sceneNearestRaycastHit(current, candidate) {
    if (!candidate) return current;
    if (!current || candidate.distance < current.distance) return candidate;
    return current;
  }

  function sceneInstancedPickRadius(mesh) {
    if (mesh && mesh.vertices && mesh.vertices.positions && mesh.vertices.count > 0) {
      var vb = sceneMeshLocalBounds(mesh.vertices, mesh.vertices.revision);
      if (vb) {
        var vhx = Math.max(Math.abs(vb.minX), Math.abs(vb.maxX));
        var vhy = Math.max(Math.abs(vb.minY), Math.abs(vb.maxY));
        var vhz = Math.max(Math.abs(vb.minZ), Math.abs(vb.maxZ));
        var vr = Math.hypot(vhx, vhy, vhz);
        if (vr > 0) return vr;
      }
    }
    var kind = normalizeSceneKind(mesh && mesh.kind);
    if (kind === "lines" && Array.isArray(mesh.points)) {
      return mesh.points.reduce(function(far, point) { return Math.max(far, Math.hypot(sceneNumber(point.x, 0), sceneNumber(point.y, 0), sceneNumber(point.z, 0))); }, 0.0001);
    }
    if (kind === "torusknot") return Math.max(0.0001, (sceneNumber(mesh.radius, 0.7) + sceneNumber(mesh.tube, 0.3)) * 1.5);
    if (kind === "sphere") return Math.max(0.0001, sceneNumber(mesh.radius, sceneNumber(mesh.size, 1) * 0.5));
    if (kind === "torus") return Math.max(0.0001, sceneNumber(mesh.radius, 0.7) + sceneNumber(mesh.tube, 0.3));
    if (kind === "cylinder" || kind === "cone") {
      return Math.max(
        sceneNumber(mesh.radius, 0),
        sceneNumber(mesh.radiusTop, 0),
        sceneNumber(mesh.radiusBottom, 0),
        sceneNumber(mesh.height, sceneNumber(mesh.size, 1)) * 0.5,
      );
    }
    return Math.max(0.0001, Math.hypot(
      sceneNumber(mesh.width, sceneNumber(mesh.size, 1)),
      sceneNumber(mesh.height, sceneNumber(mesh.size, 1)),
      sceneNumber(mesh.depth, sceneNumber(mesh.size, 1)),
    ) * 0.5);
  }

  // Intersects the world-space ray with each transformed instance. The inverse
  // basis projection preserves the ray parameter, so non-uniformly scaled
  // spheres (the checkers sockets are flattened ellipsoids) remain exact.
  function sceneRaycastPickInstancedMeshes(ray, meshes, indexOffset, allowSlot) {
    if (!Array.isArray(meshes) || !meshes.length || !ray) return null;
    var closest = null;
    var localOrigin = {}, localDir = {};
    var safeIndexOffset = Math.max(0, Math.floor(sceneNumber(indexOffset, 0)));
    for (var meshIndex = 0; meshIndex < meshes.length; meshIndex++) {
      var mesh = meshes[meshIndex];
      if (!sceneObjectAllowsPointerPick(mesh) || mesh.viewCulled) continue;
      var transforms = mesh.transforms;
      if (!transforms || typeof transforms.length !== "number") continue;
      var count = Math.min(Math.max(0, Math.floor(sceneNumber(mesh.count, 0))), Math.floor(transforms.length / 16));
      // An automatic batch holds many source objects, slot by slot. Its shared
      // geometry is local, so pick its triangles as if each drew alone.
      var batch = mesh._gosxObjectBatch === true;
      var sources = batch ? mesh.sourceObjects : null;
      var radius = batch && mesh.localRadius > 0 ? mesh.localRadius : sceneInstancedPickRadius(mesh);
      var inverse = _sceneAffineInverseScratch;
      for (var instanceIndex = 0; instanceIndex < count; instanceIndex++) {
        var base = instanceIndex * 16;
        if (!sceneAffineDeterminant(transforms, base, inverse)) continue;
        sceneMatrixTransformInto(localOrigin, inverse, ray.origin.x - transforms[base + 12], ray.origin.y - transforms[base + 13], ray.origin.z - transforms[base + 14], 4, false);
        sceneMatrixTransformInto(localDir, inverse, ray.dir.x, ray.dir.y, ray.dir.z, 4, false);
        var ox = localOrigin.x, oy = localOrigin.y, oz = localOrigin.z;
        var dx = localDir.x, dy = localDir.y, dz = localDir.z;
        var directionLength = Math.hypot(dx, dy, dz);
        if (!(directionLength > 0) || !Number.isFinite(directionLength)) continue;
        dx /= directionLength; dy /= directionLength; dz /= directionLength;
        var b = ox * dx + oy * dy + oz * dz;
        var c = ox * ox + oy * oy + oz * oz - radius * radius;
        var discriminant = b * b - c;
        if (!Number.isFinite(discriminant) || discriminant < 0) continue;
        var root = Math.sqrt(discriminant);
        var localDistance = -b - root;
        if (localDistance < 0) localDistance = -b + root;
        var source = sources ? sources[instanceIndex] : null;
        // A vacated batch slot holds no object.
        if (sources && (!source || source.pickable === false)) continue;
        if (sources && allowSlot && !allowSlot(source, mesh, transforms, base)) continue;
        var triangle = null;
        if (batch && mesh.vertices && mesh.vertices.positions) {
          triangle = sceneRaycastLocalTriangles(localOrigin, { x: dx, y: dy, z: dz }, mesh.vertices);
          if (!triangle) continue;
          localDistance = triangle.distance;
        }
        var distance = localDistance / directionLength;
        if (!Number.isFinite(distance) || distance < 0 || (closest && distance >= closest.distance)) continue;
        var point = {
          x: ray.origin.x + ray.dir.x * distance,
          y: ray.origin.y + ray.dir.y * distance,
          z: ray.origin.z + ray.dir.z * distance,
        };
        // Report the source object, so its click handlers run.
        var sourceIndex = source && mesh.sourceObjectIndices ? mesh.sourceObjectIndices[instanceIndex] : -1;
        closest = {
          index: sourceIndex >= 0 ? sourceIndex : safeIndexOffset + meshIndex,
          object: source || mesh.sourceMesh || mesh,
          distance: distance,
          inside: true,
          depth: distance,
          area: Math.PI * radius * radius,
          point: point,
          worldPosition: point,
          localPosition: {
            x: ox + dx * localDistance,
            y: oy + dy * localDistance,
            z: oz + dz * localDistance,
          },
          instanceIndex: mesh.sourceInstances ? mesh.sourceInstances[instanceIndex] : instanceIndex,
          primitiveIndex: triangle ? triangle.index : -1,
          triangleIndex: triangle ? triangle.index : -1,
        };
      }
    }
    return closest;
  }

  // The nearest triangle of a local-space mesh that a ray crosses.
  function sceneRaycastLocalTriangles(origin, dir, vertices) {
    var positions = vertices.positions, indices = vertices.indices;
    var indexed = indices && indices.length >= 3 && indices.length % 3 === 0;
    var total = indexed ? indices.length : Math.min(Math.floor(sceneNumber(vertices.count, 0)), Math.floor(positions.length / 3));
    var v0 = {}, v1 = {}, v2 = {}, closest = null;
    for (var tri = 0; tri + 2 < total; tri += 3) {
      sceneWorldPointAt(positions, indexed ? indices[tri] : tri, v0);
      sceneWorldPointAt(positions, indexed ? indices[tri + 1] : tri + 1, v1);
      sceneWorldPointAt(positions, indexed ? indices[tri + 2] : tri + 2, v2);
      var hit = sceneRayIntersectsTriangle(origin, dir, v0, v1, v2);
      if (hit && hit.distance >= 0 && (!closest || hit.distance < closest.distance)) {
        closest = { distance: hit.distance, index: tri / 3 };
      }
    }
    return closest;
  }

  function sceneRaycastPickGroup(ray, objects, positions, indexOffset, uvs, allowObject) {
    if (!Array.isArray(objects) || !objects.length) {
      return null;
    }
    var closest = null;
    var safeIndexOffset = Math.max(0, Math.floor(sceneNumber(indexOffset, 0)));

    for (var i = 0; i < objects.length; i++) {
      var obj = objects[i];

      if (obj && obj._crowdBatch === true) {
        // One bundle record stands for every agent of a crowd batch. Test the
        // agents, which the record builds on demand, and report the hit
        // against the batch record's slot.
        if (obj.pickable === false || obj.viewCulled || typeof obj.crowdPickRecords !== "function") continue;
        var crowdHit = sceneRaycastPickGroup(ray, obj.crowdPickRecords(), positions, 0, uvs, allowObject);
        if (crowdHit && (!closest || crowdHit.distance < closest.distance)) {
          crowdHit.index = safeIndexOffset + i;
          closest = crowdHit;
        }
        continue;
      }

      if (allowObject ? !allowObject(obj) || obj.pickable === false : !sceneObjectAllowsPointerPick(obj)) continue;
      if (obj.viewCulled) continue;

      // Broad phase: AABB test. A skinned record has the box of its bind pose.
      var skinned = obj.skin && obj.directVertices && window.__gosx_scene3d_api.sceneSkinnedMesh;
      var bounds = skinned ? skinned.bounds(obj) : obj.bounds;
      if (!bounds) continue;

      var boundsMin = { x: sceneNumber(bounds.minX, 0), y: sceneNumber(bounds.minY, 0), z: sceneNumber(bounds.minZ, 0) };
      var boundsMax = { x: sceneNumber(bounds.maxX, 0), y: sceneNumber(bounds.maxY, 0), z: sceneNumber(bounds.maxZ, 0) };

      var aabbDist = sceneRayIntersectsAABB(ray.origin, ray.dir, boundsMin, boundsMax);
      if (aabbDist < 0) continue;

      // Narrow phase: triangle intersection against world positions.
      var vertexOffset = Math.max(0, Math.floor(sceneNumber(obj.vertexOffset, 0)));
      var vertexCount = Math.max(0, Math.floor(sceneNumber(obj.vertexCount, 0)));
      var directPositions = skinned ? skinned.positions(obj) : obj.directVertices && obj.vertices && obj.vertices.positions;
      var directUVs = obj.directVertices && obj.vertices && obj.vertices.uvs;
      // Indexed direct geometry keeps its authored triangle order: the pick
      // walk dereferences the index stream instead of assuming a flat soup, so
      // primitiveIndex stays the authored triangle identity and UVs interpolate
      // across the indexed corner vertices.
      var directIndices = obj.directVertices && obj.vertices &&
        obj.vertices.indices instanceof Uint32Array &&
        obj.vertices.indices.length >= 3 &&
        obj.vertices.indices.length % 3 === 0
        ? obj.vertices.indices
        : null;
      var modelMatrix = obj.directVertices && obj.modelMatrix && obj.modelMatrix.length >= 16
        ? obj.modelMatrix
        : null;

      function meshPointAt(localIndex, out) {
        if (!directPositions || typeof directPositions.length !== "number") return sceneWorldPointAt(positions, vertexOffset + localIndex, out);
        var p = sceneWorldPointAt(directPositions, localIndex, out);
        return p && modelMatrix ? sceneMatrixTransformInto(out || {}, modelMatrix, p.x, p.y, p.z, 4, true) : p;
      }

      function meshLocalPointAt(localIndex) {
        return directPositions && typeof directPositions.length === "number" ? sceneWorldPointAt(directPositions, localIndex) : null;
      }

      function meshUVAt(localIndex) {
        return directUVs && typeof directUVs.length === "number"
          ? sceneWorldUVAt(directUVs, localIndex)
          : sceneWorldUVAt(uvs, vertexOffset + localIndex);
      }

      var pickTriangleCount = directIndices ? directIndices.length : vertexCount;
      var sv0 = { x: 0, y: 0, z: 0 }, sv1 = { x: 0, y: 0, z: 0 }, sv2 = { x: 0, y: 0, z: 0 };
      for (var tri = 0; tri + 2 < pickTriangleCount; tri += 3) {
        var corner0 = directIndices ? directIndices[tri] : tri;
        var corner1 = directIndices ? directIndices[tri + 1] : tri + 1;
        var corner2 = directIndices ? directIndices[tri + 2] : tri + 2;
        var v0 = meshPointAt(corner0, sv0);
        var v1 = meshPointAt(corner1, sv1);
        var v2 = meshPointAt(corner2, sv2);
        if (!v0 || !v1 || !v2) continue;

        var hit = sceneRayIntersectsTriangle(ray.origin, ray.dir, v0, v1, v2);
        if (hit && (!closest || hit.distance < closest.distance)) {
          var point = {
            x: ray.origin.x + ray.dir.x * hit.distance,
            y: ray.origin.y + ray.dir.y * hit.distance,
            z: ray.origin.z + ray.dir.z * hit.distance,
          };
          var uv = sceneInterpolatedHitUV(
            meshUVAt(corner0),
            meshUVAt(corner1),
            meshUVAt(corner2),
            hit,
          );
          // Direct meshes are intersected in world space (meshPointAt applies
          // the model matrix), so the world point must not double as the
          // local one: interpolate the authored vertices with the same
          // barycentric weights instead. Non-direct hits keep the world
          // point as their local position, as before.
          var localPoint = point;
          var local0 = meshLocalPointAt(corner0);
          var local1 = meshLocalPointAt(corner1);
          var local2 = meshLocalPointAt(corner2);
          if (local0 && local1 && local2 && hit && typeof hit.u === "number" && typeof hit.v === "number") {
            var w = 1 - hit.u - hit.v;
            localPoint = {
              x: local0.x * w + local1.x * hit.u + local2.x * hit.v,
              y: local0.y * w + local1.y * hit.u + local2.y * hit.v,
              z: local0.z * w + local1.z * hit.u + local2.z * hit.v,
            };
          }
          var triangleIndex = Math.floor(tri / 3);
          closest = {
            index: safeIndexOffset + i,
            object: obj,
            distance: hit.distance,
            inside: true,
            depth: hit.distance,
            area: Math.max(1, (boundsMax.x - boundsMin.x) * (boundsMax.y - boundsMin.y)),
            point: point,
            worldPosition: point,
            localPosition: localPoint,
            uv: uv,
            instanceIndex: sceneTargetInt(obj, "instanceIndex"),
            primitiveIndex: triangleIndex,
            triangleIndex: triangleIndex,
          };
        }
      }
    }

    return closest;
  }

  // sceneRaycastSphereHit intersects a world-space sphere and returns the near
  // root, or the far root when the origin sits inside. It mirrors
  // intersectWorldSphere in scene/raycast.go term by term. The ray direction is
  // unit length, so the quadratic needs no leading coefficient.
  //
  // The two comparisons are written to reject a NaN as well as a miss. A NaN
  // coordinate in a points buffer would otherwise return a NaN distance, and
  // every later `distance < closest.distance` test reads false against a NaN, so
  // the first bad particle would keep the pick for the whole frame. This rejection
  // lets the callers read the buffer without a guard on each coordinate.
  function sceneRaycastSphereHit(ray, cx, cy, cz, radius) {
    var ox = ray.origin.x - cx;
    var oy = ray.origin.y - cy;
    var oz = ray.origin.z - cz;
    var b = ox * ray.dir.x + oy * ray.dir.y + oz * ray.dir.z;
    var c = ox * ox + oy * oy + oz * oz - radius * radius;
    var discriminant = b * b - c;
    if (!(discriminant >= 0)) return -1;
    var root = Math.sqrt(discriminant);
    var distance = -b - root;
    if (distance < 0) distance = -b + root;
    return distance >= 0 ? distance : -1;
  }

  // sceneZeroExtentHit builds the pick record for a hit on a Points particle or a
  // Sprite. It carries the same field set sceneRaycastPickGroup returns, because
  // sceneTargetHitSnapshot reads one shape for every hit and a missing field
  // publishes a silent zero.
  function sceneZeroExtentHit(ray, entry, index, kind, distance, radius, instanceIndex) {
    var point = {
      x: ray.origin.x + ray.dir.x * distance,
      y: ray.origin.y + ray.dir.y * distance,
      z: ray.origin.z + ray.dir.z * distance,
    };
    return {
      index: index,
      object: entry,
      kind: kind,
      distance: distance,
      inside: true,
      depth: distance,
      area: Math.PI * radius * radius,
      point: point,
      worldPosition: point,
      localPosition: point,
      instanceIndex: instanceIndex,
      primitiveIndex: -1,
      triangleIndex: -1,
    };
  }

  // scenePointsRotationMatrix returns the 3x3 rotation an Euler triple describes,
  // laid out row by row. The order is rotate X, then Y, then Z, which is what
  // sceneRotatePoint applies and what quaternionFromEuler builds in scene/scene.go
  // (qz * qy * qx).
  //
  // The matrix is built once per cloud instead of calling sceneRotatePoint per
  // particle, because that helper allocates a point and a starfield holds tens of
  // thousands of them. sceneRotatePoint stays the reference: a test compares the
  // two for a rotation about all three axes.
  function scenePointsRotationMatrix(rx, ry, rz) {
    var sx = Math.sin(rx), cx = Math.cos(rx);
    var sy = Math.sin(ry), cy = Math.cos(ry);
    var sz = Math.sin(rz), cz = Math.cos(rz);
    return [
      cy * cz, sx * sy * cz - cx * sz, cx * sy * cz + sx * sz,
      cy * sz, sx * sy * sz + cx * cz, cx * sy * sz - sx * cz,
      -sy, sx * cy, cx * cy,
    ];
  }

  // sceneSpriteWorldCenter returns the world point a sprite billboard sits on, or
  // null when the entry carries none.
  //
  // A render bundle stores the projected screen position under `position` and the
  // world point under `world`. An authored sprite carries x/y/z instead. Return
  // null rather than a default of the origin: a hit reported at (0, 0, 0) for a
  // sprite that sits elsewhere is worse than no hit at all.
  function sceneSpriteWorldCenter(sprite) {
    var world = sprite && sprite.world;
    if (world && typeof world === "object") {
      return [sceneNumber(world.x, 0), sceneNumber(world.y, 0), sceneNumber(world.z, 0)];
    }
    if (!sprite || (sprite.x == null && sprite.y == null && sprite.z == null)) {
      return null;
    }
    return [sceneNumber(sprite.x, 0), sceneNumber(sprite.y, 0), sceneNumber(sprite.z, 0)];
  }

  // sceneRaycastPickPoints picks the two primitive families with no world extent:
  // one particle of a Points cloud, and one Sprite billboard. Each is tested as a
  // sphere of SCENE_POINT_PICK_RADIUS.
  //
  // sceneRaycastPick walked bundle.meshObjects, bundle.instancedMeshes and
  // bundle.objects only, while scene.TraceGraph picked both families in Go. A
  // headless test therefore reported a hit the browser could not reproduce, and
  // the WebGPU picker inherited the same gap because it derives every geometric
  // field from these shared helpers. The loops below mirror raycastPoints and
  // raycastSprite in scene/raycast.go: the same radius, the same near-root sphere
  // test, the same rotate-then-translate order, and the same hit kind.
  //
  // One known difference stays: scene/raycast.go ignores Points.Spin, so both
  // sides pick a spinning cloud at its unspun pose. Honor spin here and the
  // browser would leave the oracle behind again. Fix the Go walk first.
  function sceneRaycastPickPoints(ray, bundle) {
    if (!ray || !bundle) return null;
    var closest = null;
    var transformed = { x: 0, y: 0, z: 0 };
    var clouds = Array.isArray(bundle.points) ? bundle.points : [];
    for (var cloudIndex = 0; cloudIndex < clouds.length; cloudIndex++) {
      var cloud = clouds[cloudIndex];
      var positions = cloud && cloud.positions;
      if (!positions || typeof positions.length !== "number") continue;
      var available = Math.floor(positions.length / 3);
      var count = Math.floor(sceneNumber(cloud.count, 0));
      if (count <= 0) count = available;
      if (count > available) count = available;
      var offsetX = sceneNumber(cloud.x, 0);
      var offsetY = sceneNumber(cloud.y, 0);
      var offsetZ = sceneNumber(cloud.z, 0);
      var rx = sceneNumber(cloud.rotationX, 0);
      var ry = sceneNumber(cloud.rotationY, 0);
      var rz = sceneNumber(cloud.rotationZ, 0);
      var m = rx || ry || rz ? scenePointsRotationMatrix(rx, ry, rz) : null;
      var parent = cloud && cloud.parentMatrix;
      for (var particle = 0; particle < count; particle++) {
        var lx = positions[particle * 3];
        var ly = positions[particle * 3 + 1];
        var lz = positions[particle * 3 + 2];
        var wx = m ? m[0] * lx + m[1] * ly + m[2] * lz : lx;
        var wy = m ? m[3] * lx + m[4] * ly + m[5] * lz : ly;
        var wz = m ? m[6] * lx + m[7] * ly + m[8] * lz : lz;
        wx += offsetX; wy += offsetY; wz += offsetZ;
        if (parent) {
          sceneMatrixTransformInto(transformed, parent, wx, wy, wz, 4, true);
          wx = transformed.x; wy = transformed.y; wz = transformed.z;
        }
        var distance = sceneRaycastSphereHit(ray, wx, wy, wz, SCENE_POINT_PICK_RADIUS);
        if (distance < 0 || (closest && distance >= closest.distance)) continue;
        closest = sceneZeroExtentHit(ray, cloud, cloudIndex, "points", distance, SCENE_POINT_PICK_RADIUS, particle);
      }
    }
    var sprites = Array.isArray(bundle.sprites) ? bundle.sprites : [];
    for (var spriteIndex = 0; spriteIndex < sprites.length; spriteIndex++) {
      var sprite = sprites[spriteIndex];
      // An anchored sprite takes its position from another node at a lower stage,
      // so it owns no point to intersect. raycastSprite skips it as well.
      if (sprite && typeof sprite.target === "string" && sprite.target.trim() !== "") continue;
      var center = sceneSpriteWorldCenter(sprite);
      if (!center) continue;
      var scale = sceneNumber(sprite.scale, 1);
      var radius = SCENE_POINT_PICK_RADIUS * (scale > 0 ? scale : 1);
      var spriteDistance = sceneRaycastSphereHit(ray, center[0], center[1], center[2], radius);
      if (spriteDistance < 0 || (closest && spriteDistance >= closest.distance)) continue;
      closest = sceneZeroExtentHit(ray, sprite, spriteIndex, "sprite", spriteDistance, radius, -1);
    }
    return closest;
  }

  function sceneBundlePointerTarget(bundle, point, width, height, allowObject) {
    if (!bundle || !bundle.camera || !Array.isArray(bundle.objects) || !bundle.objects.length) {
      return null;
    }
    let best = null;
    for (let index = 0; index < bundle.objects.length; index += 1) {
      const object = bundle.objects[index];
      if (typeof allowObject === "function" && !allowObject(object)) {
        continue;
      }
      const capture = sceneObjectPointerCapture(bundle, object, point, width, height);
      if (!capture) {
        continue;
      }
      const candidate = {
        index,
        object,
        inside: capture.inside,
        distance: capture.distance,
        depth: capture.depth,
        area: capture.area,
      };
      if (scenePointerCaptureIsBetter(candidate, best)) {
        best = candidate;
      }
    }
    return best;
  }

  function sceneBundlePointerPickTarget(bundle, point, width, height) {
    // Try raycast-based picking first when world positions are available.
    if (bundle && bundle.camera && (bundle.worldMeshPositions || bundle.worldPositions || (bundle.instancedMeshes && bundle.instancedMeshes.length) || (bundle.pickMeshes && bundle.pickMeshes.length))) {
      var rayHit = sceneRaycastPick(point.x, point.y, width, height, bundle.camera, bundle);
      if (rayHit) {
        return rayHit;
      }
    }
    // Fall back to bounds-based picking.
    return sceneBundlePointerTarget(bundle, point, width, height, sceneObjectAllowsPointerPick);
  }

  // The ray form of sceneBundlePointerPickTarget: triangles first, then the
  // bounds of objects that have none (line-drawn meshes).
  function sceneRayPointerPickTarget(bundle, ray) {
    var closest = sceneRaycastPickRay(ray, bundle);
    if (closest) return closest;
    var objects = bundle && bundle.objects || [];
    for (var i = 0; i < objects.length; i++) {
      var object = objects[i];
      if (!sceneObjectAllowsPointerPick(object) || object.viewCulled || !object.bounds) continue;
      var b = object.bounds;
      var distance = sceneRayIntersectsAABB(ray.origin, ray.dir,
        { x: b.minX, y: b.minY, z: b.minZ }, { x: b.maxX, y: b.maxY, z: b.maxZ });
      if (distance >= 0 && (!closest || distance < closest.distance)) closest = { index: i, object: object, distance: distance };
    }
    return closest;
  }

  function sceneViewportValue(viewport, key, fallback) {
    return sceneNumber(viewport && viewport[key], fallback);
  }

  function sceneDragViewportMetrics(readViewport, initialWidth, initialHeight) {
    const viewport = typeof readViewport === "function" ? readViewport() : null;
    return {
      width: Math.max(1, sceneViewportValue(viewport, "cssWidth", initialWidth)),
      height: Math.max(1, sceneViewportValue(viewport, "cssHeight", initialHeight)),
    };
  }

  function scenePickMetricsAtEvent(event, canvas, readViewport, initialWidth, initialHeight) {
    const metrics = sceneDragViewportMetrics(readViewport, initialWidth, initialHeight);
    return {
      metrics,
      pointer: sceneLocalPointerPoint(event, canvas, metrics.width, metrics.height),
    };
  }

  function scenePickTargetAtEvent(event, canvas, readViewport, readSceneBundle, initialWidth, initialHeight) {
    const sample = scenePickMetricsAtEvent(event, canvas, readViewport, initialWidth, initialHeight);
    return {
      metrics: sample.metrics,
      pointer: sample.pointer,
      target: event && event.gosxSceneRay
        ? sceneRayPointerPickTarget(readSceneBundle && readSceneBundle(), event.gosxSceneRay)
        : sceneBundlePointerPickTarget(readSceneBundle && readSceneBundle(), sample.pointer, sample.metrics.width, sample.metrics.height),
    };
  }

  if (window.__gosx_scene3d_api) {
    window.__gosx_scene3d_api.sceneRaycastPick = sceneRaycastPick;
    window.__gosx_scene3d_api.sceneRaycastPickGroup = sceneRaycastPickGroup;
    window.__gosx_scene3d_api.sceneRaycastPickInstancedMeshes = sceneRaycastPickInstancedMeshes;
    window.__gosx_scene3d_api.sceneRaycastPickLineDrawn = sceneRaycastPickLineDrawn;
  }
  window.__gosx_scene3d_raycast = sceneRaycastPick;
