  // Extension factors, line and point conversion, and the Scene3D extras of a glTF file.
  // Read a scalar factor from an extension object, clamped to [min, max].
  function gltfExtensionFactor(extension: any, key: any, fallback: any, min: any, max: any) {
    if (!extension || extension[key] == null) {
      return fallback;
    }
    var value = Number(extension[key]);
    if (!isFinite(value)) {
      return fallback;
    }
    return Math.max(min, Math.min(max, value));
  }

  // Read a strictly typed scalar factor. Unlike gltfExtensionFactor this
  // never coerces: Number("0.5") or Number(true) would silently accept a
  // malformed asset and change how it renders. Only finite numbers qualify;
  // they clamp to [min, max], so an explicit zero stays zero and out-of-range
  // values saturate. Everything else — missing, null, boolean, string, object
  // or non-finite — returns the fallback.
  function gltfExtensionStrictFactor(extension: any, key: any, fallback: any, min: any, max: any) {
    var value = extension ? extension[key] : undefined;
    if (!Number.isFinite(value)) {
      return fallback;
    }
    return Math.max(min, Math.min(max, value));
  }

  // Read a linear RGB colour triple from an extension. The spec triple is
  // exactly three finite, nonnegative numbers; anything else — wrong length,
  // a string, boolean, null, negative or non-finite component — rejects the
  // whole triple, so a malformed asset never renders half a colour. HDR
  // components above 1 stay unclamped and unconverted. The result is a fresh
  // array, so extracted materials never alias the document or each other.
  function gltfExtensionColor3(extension: any, key: any) {
    var value = extension ? extension[key] : null;
    if (!Array.isArray(value) || value.length !== 3) {
      return null;
    }
    for (var i = 0; i < 3; i++) {
      var component = value[i];
      if (!Number.isFinite(component) || component < 0) {
        return null;
      }
    }
    return [value[0], value[1], value[2]];
  }

  // Read a top-level (non-extension) linear RGB colour triple straight off a
  // material, such as emissiveFactor. Per spec every component is a finite
  // number in [0, 1]; a malformed or partial component falls back to the
  // matching component of `fallback` rather than rejecting the whole triple,
  // so one bad channel in a hand-edited asset does not blank the other two.
  // The result is always a fresh array.
  function gltfColor3Property(value: any, fallback: any) {
    var base = Array.isArray(fallback) ? fallback : [0, 0, 0];
    if (!Array.isArray(value) || value.length < 3) {
      return base.slice(0, 3);
    }
    var out = [];
    for (var i = 0; i < 3; i++) {
      var component = Number(value[i]);
      out.push(isFinite(component) ? Math.max(0, Math.min(1, component)) : base[i]);
    }
    return out;
  }

  function gltfTransformPositions(positions: any, worldTransform: any) {
    const transformed = new Float32Array(positions.length);
    for (let i = 0; i < positions.length; i += 3) {
      const point = gltfTransformPoint(worldTransform, positions[i], positions[i + 1], positions[i + 2]);
      transformed[i] = point.x;
      transformed[i + 1] = point.y;
      transformed[i + 2] = point.z;
    }
    return transformed;
  }

  function gltfPositionsToLinePoints(positions: any) {
    var count = Math.floor(positions.length / 3);
    var points = new Array(count);
    for (var i = 0; i < count; i++) {
      points[i] = {
        x: positions[i * 3],
        y: positions[i * 3 + 1],
        z: positions[i * 3 + 2],
      };
    }
    return points;
  }

  function gltfLineSegments(mode: any, pointCount: any, indices: any) {
    const total = indices?.length || pointCount;
    const at = (i: number) => indices?.length ? Math.floor(indices[i]) : i;
    // LINES pairs corners two by two; LINE_STRIP/LINE_LOOP chain them.
    const segments = [];
    for (let i = 0; i + 1 < total; i += mode === 1 ? 2 : 1) {
      segments.push([at(i), at(i + 1)]);
    }
    if (mode === 2 && total > 2) segments.push([at(total - 1), at(0)]);
    return segments;
  }

  function gltfPointSizeBuffer(gltf: any, primitive: any, binaryBuffer: any, count: any) {
    var record = gltfReadPrimitiveAttribute(gltf, primitive, pointSizeNames, binaryBuffer);
    if (!record?.values?.length) return null;
    // Quantized sizes: a builder may store _POINT_SIZE as a normalized integer
    // accessor (half the bytes of float32) and carry the dequantization factor
    // in the primitive extras. The accessor decodes to 0..1 above, and the
    // factor restores source units. A float32 accessor omits the factor and
    // multiplies by 1.
    const extras = primitive.extras;
    const factor = Number((extras?.gosx || extras?.scene3d)?.pointSizeScale);
    const scale = factor > 0 ? factor : 1;
    var componentCount = gltfAccessorTypeCount(record.accessor.type);
    var sizes = new Float32Array(count);
    for (var i = 0; i < count; i++) {
      sizes[i] = Math.max(0, Number(record.values[i * componentCount]) || 0) * scale;
    }
    return sizes;
  }

  function gltfCollectScene3DExtras(node: any, mesh: any, primitive: any) {
    const target: Record<string, any> = {};
    for (const record of [node, mesh, primitive]) {
      const extras = record?.extras;
      if (!extras || typeof extras !== "object") continue;
      for (const group of [extras, extras.gosx, extras.scene3d, extras.scene3D]) {
        if (!group || typeof group !== "object") continue;
        for (const key of Object.keys(group)) {
          if (key !== "gosx" && key !== "scene3d" && key !== "scene3D") target[key] = group[key];
        }
      }
    }
    return target;
  }

  function gltfApplyScene3DExtras(target: any, extras: any, allowedKeys: string[]) {
    for (const key of allowedKeys) if (Object.hasOwn(extras, key)) target[key] = extras[key];
    return target;
  }

  var GLTF_POINT_EXTRA_KEYS = [
    "id", "material", "color", "style", "size", "opacity", "blendMode",
    "depthWrite", "attenuation", "x", "y", "z", "rotationX", "rotationY",
    "rotationZ", "spinX", "spinY", "spinZ", "minPixelSize", "maxPixelSize",
    "transition", "inState", "outState", "live",
  ];

  var GLTF_OBJECT_EXTRA_KEYS = [
    "id", "material", "materialKind", "color", "texture", "opacity",
    "emissive", "roughness", "metalness", "blendMode", "renderPass",
    "wireframe", "depthWrite", "x", "y", "z", "rotationX", "rotationY",
    "rotationZ", "spinX", "spinY", "spinZ", "transition", "inState",
    "outState", "live", "static", "pickable", "castShadow", "receiveShadow", "staticShadow",
  ];
