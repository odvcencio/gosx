  // gltf.ts — Scene3D glTF/GLB loader — parses glTF 2.0 binary and JSON formats into
  // @ts-check
  // the scene model asset structure consumed by 20-scene-mount.js.
  //
  // This file is concatenated into the bootstrap IIFE alongside all other
  // bootstrap-src/*.js files. No imports or exports.

  /**
   * @typedef {object} GoSXSceneModelAsset
   * @property {object} json
   * @property {ArrayBuffer|ArrayBuffer[]|null} [binaryBuffer]
   */

  // ---------------------------------------------------------------------------
  // GLB binary parser
  // ---------------------------------------------------------------------------

  function sceneDecodeUTF8Bytes(bytes) {
    return new TextDecoder().decode(bytes);
  }

  function sceneParseGLB(arrayBuffer) {
    var view = new DataView(arrayBuffer);

    // Header: magic(4) + version(4) + length(4) = 12 bytes.
    var magic = view.getUint32(0, true);
    if (magic !== 0x46546C67) {
      throw new Error("Invalid GLB magic");
    }
    var version = view.getUint32(4, true);
    if (version !== 2) {
      throw new Error("Unsupported glTF version: " + version);
    }

    // Chunk 0: JSON (type 0x4E4F534A).
    var jsonChunkLength = view.getUint32(12, true);
    var jsonBytes = new Uint8Array(arrayBuffer, 20, jsonChunkLength);
    var json = JSON.parse(sceneDecodeUTF8Bytes(jsonBytes));

    // Chunk 1: binary buffer (type 0x004E4942), optional.
    var binaryBuffer = null;
    var binaryOffset = 20 + jsonChunkLength;
    if (binaryOffset < arrayBuffer.byteLength) {
      var binChunkLength = view.getUint32(binaryOffset, true);
      binaryBuffer = arrayBuffer.slice(binaryOffset + 8, binaryOffset + 8 + binChunkLength);
    }

    return { json: json, binaryBuffer: binaryBuffer };
  }

  // ---------------------------------------------------------------------------
  // Accessor / buffer-view reading
  // ---------------------------------------------------------------------------

  // Per-componentType record: [byte size, typed-array constructor, DataView
  // reader name, normalized-integer divisor, signed flag]. The signed flag
  // keeps the -1 endpoint of signed types alive through division rounding.
  // The flag is only recorded for signed types; normalization reads it by
  // truthiness, so unsigned records leave slot 4 undefined (falsy).
  // FLOAT32, an omitted view slot, and anything unlisted all resolve through
  // GLTF_FLOAT32_FORMAT below, so every fallback matches the old default
  // branches exactly (4-byte size, Float32Array view) and those same keys
  // copy through normalization unchanged. Every table literal opens with
  // __proto__: null, so a hostile or corrupt componentType or type string
  // ("constructor", "toString", "__proto__") misses and falls through to the
  // defaults instead of matching inherited Object.prototype members.
  var GLTF_COMPONENT_FORMATS = {
    __proto__: null,
    5120: [1, Int8Array, "getInt8", 127, true],
    5121: [1, Uint8Array, "getUint8", 255],
    5122: [2, Int16Array, "getInt16", 32767, true],
    5123: [2, Uint16Array, "getUint16", 65535],
    5125: [4, Uint32Array, "getUint32", 4294967295],
  };
  var GLTF_FLOAT32_FORMAT = [4, Float32Array, "getFloat32"];

  // Per-accessor decoded-byte budget, charged before any typed-array
  // allocation. A zero-initialised accessor (no bufferView) otherwise
  // allocates count * componentCount elements from the document alone,
  // so a tiny file could exhaust memory before any other validation.
  // Tests may lower it through the context global of the same name.
  var GLTF_MAX_DECODED_ACCESSOR_BYTES = 256 * 1024 * 1024;
  function gltfChargeDecodedBytes(label: string, bytes: number) {
    if (!isFinite(bytes) || bytes > GLTF_MAX_DECODED_ACCESSOR_BYTES) {
      throw new Error("glTF " + label + " decoded size " + bytes + " exceeds the per-accessor budget " + GLTF_MAX_DECODED_ACCESSOR_BYTES);
    }
  }

  // Elements per accessor record by glTF type name; anything unlisted reads
  // as one scalar component.
  var GLTF_TYPE_COUNTS = {
    __proto__: null,
    SCALAR: 1,
    VEC2: 2,
    VEC3: 3,
    VEC4: 4,
    MAT2: 4,
    MAT3: 9,
    MAT4: 16,
  };

  function gltfAccessorTypeCount(type) {
    return GLTF_TYPE_COUNTS[type] || 1;
  }

  function gltfTypedArrayView(buffer, byteOffset, componentType, count) {
    var format = GLTF_COMPONENT_FORMATS[componentType] || GLTF_FLOAT32_FORMAT;
    return new format[1](buffer, byteOffset, count);
  }

  function gltfNormalizeAccessorValues(values, componentType) {
    var normalized = new Float32Array(values.length);
    var quantization = GLTF_COMPONENT_FORMATS[componentType];
    if (!quantization) {
      normalized.set(values);
      return normalized;
    }
    var divisor = quantization[3];
    var signed = quantization[4];
    for (var i = 0; i < values.length; i++) {
      var value = values[i] / divisor;
      normalized[i] = signed && value < -1 ? -1 : value;
    }
    return normalized;
  }

  // ---------------------------------------------------------------------------
  // Extension helpers
  // ---------------------------------------------------------------------------

  // Read one extension object from any glTF record (material, texture,
  // primitive, bufferView). Returns null when the record does not carry it.
  function gltfExtension(record, name) {
    if (!record || !record.extensions) {
      return null;
    }
    var value = record.extensions[name];
    return value && typeof value === "object" ? value : null;
  }

  // Read a scalar factor from an extension object, clamped to [min, max].
  function gltfExtensionFactor(extension, key, fallback, min, max) {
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
  function gltfExtensionStrictFactor(extension, key, fallback, min, max) {
    var value = extension ? extension[key] : undefined;
    if (typeof value !== "number" || !isFinite(value)) {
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
  function gltfExtensionColor3(extension, key) {
    var value = extension ? extension[key] : null;
    if (!Array.isArray(value) || value.length !== 3) {
      return null;
    }
    for (var i = 0; i < 3; i++) {
      var component = value[i];
      if (typeof component !== "number" || !isFinite(component) || component < 0) {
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
  function gltfColor3Property(value, fallback) {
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

  // EXT_meshopt_compression stores a bufferView's bytes compressed in another
  // buffer range. The decoder ships beside this loader (asset-meshopt.ts) and
  // returns the plain bytes, which the rest of the loader reads as an ordinary
  // bufferView. The result is cached per bufferView record, so an accessor pair
  // sharing a view decodes it once.
  var gltfMeshoptViews: WeakMap<any, any> = new WeakMap();

  function gltfDecodeMeshoptBufferView(gltf: any, source: any, bufferView: any, index: number, owner: string) {
    var ext = gltfExtension(bufferView, "EXT_meshopt_compression");
    if (!ext) {
      return null;
    }
    var cached = gltfMeshoptViews.get(bufferView);
    if (cached) {
      return cached;
    }
    var api = (window as any).__gosx_scene3d_asset_ext && (window as any).__gosx_scene3d_asset_ext.meshopt;
    if (!api) {
      throw new Error("glTF bufferView " + index + " uses EXT_meshopt_compression but the decoder is not loaded");
    }
    var resolved = gltfResolveBuffer(gltf, source, ext.buffer == null ? 0 : ext.buffer, owner + " meshopt bufferView " + index);
    var offset = ext.byteOffset == null ? 0 : ext.byteOffset;
    var length = ext.byteLength;
    if (!gltfNonnegativeInteger(offset) || !gltfNonnegativeInteger(length) || offset + length > resolved.byteLength) {
      throw new Error("glTF bufferView " + index + " meshopt range exceeds its buffer");
    }
    if (!gltfNonnegativeInteger(ext.count) || !gltfNonnegativeInteger(ext.byteStride) || ext.byteStride < 1) {
      throw new Error("glTF bufferView " + index + " has an invalid meshopt count or byteStride");
    }
    var decoded = api.decode(ext.count, ext.byteStride, resolved.bytes.subarray(offset, offset + length), ext.mode, ext.filter || "NONE");
    gltfMeshoptViews.set(bufferView, decoded);
    return decoded;
  }

  function gltfRejectCompressedPrimitive(primitive) {
    if (gltfExtension(primitive, "KHR_draco_mesh_compression")) {
      throw new Error(
        "glTF uses KHR_draco_mesh_compression, which this loader cannot decode. " +
        "Re-export the asset without Draco compression."
      );
    }
  }

  function gltfNonnegativeInteger(value) {
    return Number.isInteger(value) && value >= 0;
  }

  function gltfResolveBuffer(gltf, source, index, owner) {
    if (!gltfNonnegativeInteger(index)) {
      throw new Error("glTF " + owner + " has invalid buffer index " + index);
    }
    var declarations = gltf && gltf.buffers;
    if (declarations != null && !Array.isArray(declarations)) {
      throw new Error("glTF buffers are invalid for " + owner);
    }
    if (declarations && index >= declarations.length) {
      throw new Error("glTF " + owner + " references unavailable buffer " + index);
    }
    var declaration = declarations ? declarations[index] : null;
    if (declarations && (!declaration || typeof declaration !== "object")) {
      throw new Error("glTF buffer " + index + " is unavailable for " + owner);
    }
    var buffer = Array.isArray(source) ? source[index] : index === 0 ? source : null;
    if (!(typeof ArrayBuffer !== "undefined" && buffer instanceof ArrayBuffer)) {
      throw new Error("glTF buffer " + index + " is unavailable for " + owner);
    }
    var bytes = new Uint8Array(buffer);
    return { bytes: bytes, byteLength: gltfBufferByteLength(index, declaration?.byteLength, bytes.byteLength) };
  }

  function gltfBufferByteLength(index: number, declaredLength: number | null | undefined, available: number): number {
    if (declaredLength == null) return available;
    if (!gltfNonnegativeInteger(declaredLength)) {
      throw new Error("glTF buffer " + index + " has invalid byteLength " + declaredLength);
    }
    if (available < declaredLength) {
      throw new Error("glTF buffer " + index + " is shorter than declared byteLength " + declaredLength);
    }
    return declaredLength;
  }

  function gltfResolveBufferView(gltf, source, index, owner) {
    if (!gltf || !gltfNonnegativeInteger(index) || !Array.isArray(gltf.bufferViews) ||
        index >= gltf.bufferViews.length || !gltf.bufferViews[index] ||
        typeof gltf.bufferViews[index] !== "object") {
      throw new Error("glTF " + owner + " references unavailable bufferView " + index);
    }
    var bufferView = gltf.bufferViews[index];
    var meshopt = gltfDecodeMeshoptBufferView(gltf, source, bufferView, index, owner);
    if (meshopt) {
      return { record: bufferView, bytes: meshopt, bufferByteLength: meshopt.byteLength, offset: 0, byteLength: meshopt.byteLength };
    }
    var bufferIndex = bufferView.buffer == null ? 0 : bufferView.buffer;
    var resolved = gltfResolveBuffer(gltf, source, bufferIndex, owner + " bufferView " + index);
    var offset = bufferView.byteOffset == null ? 0 : bufferView.byteOffset;
    if (!gltfNonnegativeInteger(offset)) {
      throw new Error("glTF bufferView " + index + " has invalid byteOffset " + offset);
    }
    var length = bufferView.byteLength == null ? resolved.byteLength - offset : bufferView.byteLength;
    if (!gltfNonnegativeInteger(length) || offset > resolved.byteLength ||
        length > resolved.byteLength - offset) {
      throw new Error("glTF bufferView " + index + " exceeds buffer " + bufferIndex + " bounds");
    }
    return {
      record: bufferView,
      bytes: resolved.bytes,
      bufferByteLength: resolved.byteLength,
      offset: offset,
      byteLength: length,
    };
  }

  function gltfReadAccessorBase(gltf, accessor, label, source) {
    var componentCount = gltfAccessorTypeCount(accessor.type);
    var componentFormat = GLTF_COMPONENT_FORMATS[accessor.componentType] || GLTF_FLOAT32_FORMAT;
    var componentSize = componentFormat[0];
    var count = accessor.count;
    if (!gltfNonnegativeInteger(count)) {
      throw new Error("glTF " + label + " has invalid count " + count);
    }
    var totalElements = count * componentCount;
    if (!isFinite(totalElements)) {
      throw new Error("glTF " + label + " has an oversized element count");
    }
    gltfChargeDecodedBytes(label, totalElements * componentSize);
    if (accessor.bufferView == null) {
      return new componentFormat[1](totalElements);
    }
    var view = gltfResolveBufferView(gltf, source, accessor.bufferView, label);
    var accessorOffset = accessor.byteOffset == null ? 0 : accessor.byteOffset;
    if (!gltfNonnegativeInteger(accessorOffset)) {
      throw new Error("glTF " + label + " has invalid byteOffset " + accessorOffset);
    }
    var elementBytes = componentCount * componentSize;
    var stride = view.record.byteStride == null ? 0 : view.record.byteStride;
    if (!gltfNonnegativeInteger(stride) || (stride && stride < elementBytes) ||
        (stride && stride % componentSize !== 0)) {
      throw new Error("glTF bufferView " + accessor.bufferView + " has invalid byteStride " + stride);
    }
    var step = stride || elementBytes;
    var required = count ? (count - 1) * step + elementBytes : 0;
    if (!isFinite(required) || accessorOffset > view.byteLength ||
        required > view.byteLength - accessorOffset) {
      throw new Error("glTF " + label + " exceeds bufferView " + accessor.bufferView + " bounds");
    }
    var byteOffset = view.offset + accessorOffset;
    if (byteOffset % componentSize !== 0) {
      throw new Error("glTF " + label + " has an unaligned byteOffset " + byteOffset);
    }
    if (!stride || stride === elementBytes) {
      return gltfTypedArrayView(
        view.bytes.buffer, view.bytes.byteOffset + byteOffset,
        accessor.componentType, totalElements);
    }
    // Interleaved: copy element-by-element.
    var result = new Float32Array(totalElements);
    var src = new DataView(view.bytes.buffer, view.bytes.byteOffset, view.bufferByteLength);
    for (var i = 0; i < count; i++) {
      var elemOffset = byteOffset + i * stride;
      for (var c = 0; c < componentCount; c++) {
        var co = elemOffset + c * componentSize;
        // One reader per componentType, little-endian throughout; single-byte
        // readers ignore the endianness argument and unknown types read
        // through the getFloat32 fallback recorded above.
        result[i * componentCount + c] = src[componentFormat[2]](co, true);
      }
    }
    return result;
  }

  function gltfReadAccessor(gltf, accessorIndex, binaryBuffer) {
    if (!gltf || !Array.isArray(gltf.accessors) || !gltf.accessors[accessorIndex]) {
      throw new Error("glTF accessor " + accessorIndex + " is unavailable");
    }
    var accessor = gltf.accessors[accessorIndex];
    var sparsePre = accessor.sparse;
    if (sparsePre && typeof sparsePre === "object" && gltfNonnegativeInteger(sparsePre.count) && sparsePre.count <= accessor.count) {
      // Component size by componentType, mirroring GLTF_COMPONENT_FORMATS
      // (5125 and the Float32 fallback are both 4 bytes).
      var preComponentSize: number = 4;
      if (accessor.componentType === 5120 || accessor.componentType === 5121) {
        preComponentSize = 1;
      } else if (accessor.componentType === 5122 || accessor.componentType === 5123) {
        preComponentSize = 2;
      }
      var preComponents = gltfAccessorTypeCount(accessor.type);
      var baseBytes = accessor.count * preComponents * preComponentSize;
      var sparseBytes = sparsePre.count * preComponents * preComponentSize + sparsePre.count * 4 * 4;
      // Base copy + sparse values/indices + the sparse result copy (and a
      // normalized copy of the same size when requested) all charge here,
      // before the base allocation and before sparse validation below.
      gltfChargeDecodedBytes("accessor " + accessorIndex, baseBytes + sparseBytes + baseBytes + (accessor.normalized ? baseBytes : 0));
    }
    var result = gltfReadAccessorBase(gltf, accessor, "accessor " + accessorIndex, binaryBuffer);
    var sparse = accessor.sparse;
    if (sparse && typeof sparse === "object") {
      var sparseCount = sparse.count;
      if (!gltfNonnegativeInteger(sparseCount) || sparseCount > accessor.count) {
        throw new Error("glTF accessor " + accessorIndex + " has invalid sparse count " + sparseCount);
      }
      if (sparseCount) {
        var indices = sparse.indices;
        var values = sparse.values;
        if (!indices || !values || indices.bufferView == null || values.bufferView == null) {
          throw new Error("glTF accessor " + accessorIndex + " has incomplete sparse data");
        }
        if (indices.componentType !== 5121 && indices.componentType !== 5123 && indices.componentType !== 5125) {
          throw new Error("glTF accessor " + accessorIndex + " has invalid sparse index componentType " + indices.componentType);
        }
        var indexAccessor = {
          bufferView: indices.bufferView,
          byteOffset: indices.byteOffset == null ? 0 : indices.byteOffset,
          componentType: indices.componentType,
          count: sparseCount,
          type: "SCALAR",
        };
        var valueAccessor = {
          bufferView: values.bufferView,
          byteOffset: values.byteOffset == null ? 0 : values.byteOffset,
          componentType: accessor.componentType,
          count: sparseCount,
          type: accessor.type,
        };
        var sparseIndices = gltfReadAccessorBase(
          gltf, indexAccessor, "accessor " + accessorIndex + " sparse indices", binaryBuffer);
        var sparseValues = gltfReadAccessorBase(
          gltf, valueAccessor, "accessor " + accessorIndex + " sparse values", binaryBuffer);
        var componentCount = gltfAccessorTypeCount(accessor.type);
        var componentFormat = GLTF_COMPONENT_FORMATS[accessor.componentType] || GLTF_FLOAT32_FORMAT;
        var sparseResult = new componentFormat[1](result);
        var previous = -1;
        for (var s = 0; s < sparseCount; s++) {
          var destination = sparseIndices[s];
          if (!gltfNonnegativeInteger(destination) || destination >= accessor.count) {
            throw new Error("glTF accessor " + accessorIndex + " sparse index " + destination + " is out of range");
          }
          if (destination <= previous) {
            throw new Error("glTF accessor " + accessorIndex + " sparse indices are not strictly increasing");
          }
          previous = destination;
          for (var c = 0; c < componentCount; c++) {
            sparseResult[destination * componentCount + c] = sparseValues[s * componentCount + c];
          }
        }
        result = sparseResult;
      }
    }
    return accessor.normalized ? gltfNormalizeAccessorValues(result, accessor.componentType) : result;
  }

  // ---------------------------------------------------------------------------
  // Flat normal generation (when NORMAL attribute is absent)
  // ---------------------------------------------------------------------------

  function gltfGenerateFlatNormals(positions) {
    var normals = new Float32Array(positions.length);
    var triCount = positions.length / 9;
    for (var t = 0; t < triCount; t++) {
      var i = t * 9;
      var ax = positions[i],     ay = positions[i + 1], az = positions[i + 2];
      var bx = positions[i + 3], by = positions[i + 4], bz = positions[i + 5];
      var cx = positions[i + 6], cy = positions[i + 7], cz = positions[i + 8];

      var e1x = bx - ax, e1y = by - ay, e1z = bz - az;
      var e2x = cx - ax, e2y = cy - ay, e2z = cz - az;

      var nx = e1y * e2z - e1z * e2y;
      var ny = e1z * e2x - e1x * e2z;
      var nz = e1x * e2y - e1y * e2x;
      var len = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (len > 1e-8) { nx /= len; ny /= len; nz /= len; }
      else { nx = 0; ny = 1; nz = 0; }

      for (var v = 0; v < 3; v++) {
        normals[i + v * 3]     = nx;
        normals[i + v * 3 + 1] = ny;
        normals[i + v * 3 + 2] = nz;
      }
    }
    return normals;
  }

  // ---------------------------------------------------------------------------
  // Default UV generation (when TEXCOORD_0 is absent)
  // ---------------------------------------------------------------------------

  function gltfGenerateDefaultUVs(vertexCount) {
    return new Float32Array(vertexCount * 2);
  }

  // ---------------------------------------------------------------------------
  // Tangent computation (simplified MikkTSpace)
  // ---------------------------------------------------------------------------

  function gltfComputeTangents(positions: any, normals: any, uvs: any, indices?: any) {
    var vertexCount = positions.length / 3;
    var tangents = new Float32Array(vertexCount * 4);
    var tan1 = new Float32Array(vertexCount * 3);
    var tan2 = new Float32Array(vertexCount * 3);

    var triCount = indices && indices.length ? Math.floor(indices.length / 3) : Math.floor(vertexCount / 3);
    for (var t = 0; t < triCount; t++) {
      var i0 = indices ? indices[t * 3] : t * 3;
      var i1 = indices ? indices[t * 3 + 1] : t * 3 + 1;
      var i2 = indices ? indices[t * 3 + 2] : t * 3 + 2;

      var p0x = positions[i0 * 3],     p0y = positions[i0 * 3 + 1], p0z = positions[i0 * 3 + 2];
      var p1x = positions[i1 * 3],     p1y = positions[i1 * 3 + 1], p1z = positions[i1 * 3 + 2];
      var p2x = positions[i2 * 3],     p2y = positions[i2 * 3 + 1], p2z = positions[i2 * 3 + 2];

      var u0 = uvs[i0 * 2], v0 = uvs[i0 * 2 + 1];
      var u1 = uvs[i1 * 2], v1 = uvs[i1 * 2 + 1];
      var u2 = uvs[i2 * 2], v2 = uvs[i2 * 2 + 1];

      var e1x = p1x - p0x, e1y = p1y - p0y, e1z = p1z - p0z;
      var e2x = p2x - p0x, e2y = p2y - p0y, e2z = p2z - p0z;

      var du1 = u1 - u0, dv1 = v1 - v0;
      var du2 = u2 - u0, dv2 = v2 - v0;

      var denom = du1 * dv2 - du2 * dv1;
      var r = Math.abs(denom) > 1e-10 ? 1.0 / denom : 0.0;

      var sx = (dv2 * e1x - dv1 * e2x) * r;
      var sy = (dv2 * e1y - dv1 * e2y) * r;
      var sz = (dv2 * e1z - dv1 * e2z) * r;

      var tx = (du1 * e2x - du2 * e1x) * r;
      var ty = (du1 * e2y - du2 * e1y) * r;
      var tz = (du1 * e2z - du2 * e1z) * r;

      var corners = [i0, i1, i2];
      for (var vi = 0; vi < 3; vi++) {
        var idx = corners[vi] * 3;
        tan1[idx] += sx; tan1[idx + 1] += sy; tan1[idx + 2] += sz;
        tan2[idx] += tx; tan2[idx + 1] += ty; tan2[idx + 2] += tz;
      }
    }

    // Orthogonalize and compute handedness.
    for (var i = 0; i < vertexCount; i++) {
      var nx = normals[i * 3], ny = normals[i * 3 + 1], nz = normals[i * 3 + 2];
      var t1x = tan1[i * 3], t1y = tan1[i * 3 + 1], t1z = tan1[i * 3 + 2];

      // Gram-Schmidt orthogonalize: tangent = normalize(t - n * dot(n, t))
      var dot = nx * t1x + ny * t1y + nz * t1z;
      var ox = t1x - nx * dot;
      var oy = t1y - ny * dot;
      var oz = t1z - nz * dot;
      var len = Math.sqrt(ox * ox + oy * oy + oz * oz);
      if (len > 1e-8) { ox /= len; oy /= len; oz /= len; }
      else { ox = 1; oy = 0; oz = 0; }

      // Handedness: sign(dot(cross(n, t), t2))
      var cx = ny * t1z - nz * t1y;
      var cy = nz * t1x - nx * t1z;
      var cz = nx * t1y - ny * t1x;
      var t2x = tan2[i * 3], t2y = tan2[i * 3 + 1], t2z = tan2[i * 3 + 2];
      var w = (cx * t2x + cy * t2y + cz * t2z) < 0 ? -1.0 : 1.0;

      tangents[i * 4]     = ox;
      tangents[i * 4 + 1] = oy;
      tangents[i * 4 + 2] = oz;
      tangents[i * 4 + 3] = w;
    }

    return tangents;
  }

  // ---------------------------------------------------------------------------
  // Index expansion — convert indexed geometry to flat triangle arrays
  // ---------------------------------------------------------------------------

  // One specialized fixed-width expansion for the optional stride-4 streams
  // (tangents, joints, weights): null streams stay null, empty index lists
  // yield zero-length outputs, byte-for-byte identical to the inline
  // branches this replaces.
  function gltfExpandIndexedWidth4(src, indices, count) {
    if (!src) {
      return null;
    }
    var out = new Float32Array(count * 4);
    for (var i = 0; i < count; i++) {
      var idx = indices[i] * 4;
      out[i * 4]     = src[idx];
      out[i * 4 + 1] = src[idx + 1];
      out[i * 4 + 2] = src[idx + 2];
      out[i * 4 + 3] = src[idx + 3];
    }
    return out;
  }

  function gltfExpandIndexed(positions: any, normals: any, uvs: any, tangents: any, joints: any, weights: any, indices: any, colors?: any) {
    var count = indices.length;
    var outPos = new Float32Array(count * 3);
    var outNrm = new Float32Array(count * 3);
    var outUV  = new Float32Array(count * 2);
    for (var i = 0; i < count; i++) {
      var idx = indices[i];
      outPos[i * 3]     = positions[idx * 3];
      outPos[i * 3 + 1] = positions[idx * 3 + 1];
      outPos[i * 3 + 2] = positions[idx * 3 + 2];

      outNrm[i * 3]     = normals[idx * 3];
      outNrm[i * 3 + 1] = normals[idx * 3 + 1];
      outNrm[i * 3 + 2] = normals[idx * 3 + 2];

      outUV[i * 2]     = uvs[idx * 2];
      outUV[i * 2 + 1] = uvs[idx * 2 + 1];
    }

    return {
      positions: outPos,
      normals: outNrm,
      uvs: outUV,
      tangents: gltfExpandIndexedWidth4(tangents, indices, count),
      joints: gltfExpandIndexedWidth4(joints, indices, count),
      weights: gltfExpandIndexedWidth4(weights, indices, count),
      colors: gltfExpandIndexedWidth4(colors, indices, count),
    };
  }

  function gltfNormalizeColorAttribute(attr: any): Float32Array | null {
    if (!attr || !attr.values || !attr.accessor) return null;
    var vals = attr.values;
    var acc = attr.accessor;
    var comp = acc.type === "VEC3" ? 3 : acc.type === "VEC4" ? 4 : 0;
    if (!comp) return null;
    var count = Math.floor(vals.length / comp);
    if (count <= 0) return null;
    var out = new Float32Array(count * 4);
    var scale = 1.0;
    if (acc.componentType === 5121 && !acc.normalized) scale = 1 / 255;
    else if (acc.componentType === 5123 && !acc.normalized) scale = 1 / 65535;
    for (var i = 0; i < count; i++) {
      out[i * 4] = vals[i * comp] * scale;
      out[i * 4 + 1] = vals[i * comp + 1] * scale;
      out[i * 4 + 2] = vals[i * comp + 2] * scale;
      out[i * 4 + 3] = comp === 4 ? vals[i * 4 + 3] * scale : 1.0;
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Static morph-target folding (primitive.targets, load time only)
  // ---------------------------------------------------------------------------

  // Fold primitive.targets POSITION/NORMAL/TANGENT deltas into primitive-local
  // streams using the authored node-over-mesh weights:
  //   result = base + sum_i weights[i] * target[i]
  // Runs once per node instantiation during primitive extraction, never per
  // frame, and always BEFORE any node/world transform or skinning: the Khronos
  // glTF 2.0 invariant requires POSITION/NORMAL/TANGENT deltas to land in
  // primitive-local space first. Because extraction folds before UV baking and
  // fallback-tangent generation, computed tangents describe the morphed
  // surface. Each present channel reads straight from its target accessor and
  // walks the SAME index map as the base attributes, so delta vertex
  // indices[v] feeds corner v; unindexed primitives pair vertex v directly.
  // Corners whose delta index falls outside a short accessor are left
  // untouched, an incomplete trailing vertex shorter than one full stride is
  // likewise never folded, and target channels naming missing accessors are
  // skipped, so malformed assets degrade safely instead of poisoning the
  // streams. Tangent w survives because deltas displace xyz only.
  //
  // Copy-on-effective-fold: the streams handed in may still be views over the
  // shared GLB buffer (unindexed primitives skip the eager expansion copies),
  // so each channel is copied with its exact source length only when a valid
  // finite non-zero morph weight AND a present target accessor mean the fold
  // can actually write it. Absent, invalid, all-zero, and channel-missing
  // morphs allocate no stream copies and hand the untouched streams back. The
  // returned list echoes the inputs where a channel never wrote (positions is
  // always present; 3-wide channels are POSITION and NORMAL, TANGENT is the
  // lone 4-wide channel and the copy keeps its w). Weights are validated one
  // by one: non-array lists read as all-zero, and every entry must be a
  // finite non-zero number to apply.
  function gltfFoldMorphTargets(gltf, primitive, binaryBuffer, indices, positions, normals, tangents, weights) {
    var targets = primitive && primitive.targets;
    if (!targets || !targets.length || !positions) {
      return null;
    }
    // One slot per channel; the no-normal/no-tangent case skips two.
    var streams = normals || tangents ? [positions, normals, tangents] : [positions];
    // Per-channel copy flags: each channel detaches from the shared GLB view
    // exactly once, at the first corner a fold actually writes (a valid finite
    // non-zero weight over a present target accessor whose deltas carry at
    // least three components AND an in-range delta index over a COMPLETE
    // destination vertex), keeping the exact source length so a short view
    // stays short. A trailing fragment narrower than one stride never folds,
    // so a two-float base with a three-wide delta stays bit-identical.
    // POSITION/NORMAL are 3-wide; TANGENT is the lone 4-wide channel.
    var copied = [];
    function foldChannel(channel, accessorIndex, stride) {
      var values = streams[channel];
      if (!values || accessorIndex == null || !gltf.accessors[accessorIndex]) {
        return;
      }
      var deltas = gltfReadAccessor(gltf, accessorIndex, binaryBuffer);
      if (!deltas || !deltas.length) {
        return;
      }
      var srcVertices = Math.floor(deltas.length / 3);
      // Whole destination vertices only: no copy and no write for a trailing
      // fragment that cannot hold a full stride.
      var dstVertices = Math.floor(values.length / stride);
      for (var v = 0; v < dstVertices; v++) {
        var d = indices ? indices[v] : v;
        if (!(d >= 0 && d < srcVertices)) {
          continue;
        }
        if (!copied[channel]) {
          // First writable corner only: targets that index nothing real never
          // allocate a copy and hand the input stream straight back.
          // Float32Array(source) copies the input values directly.
          values = streams[channel] = new Float32Array(values);
          copied[channel] = true;
        }
        var offset = v * stride;
        values[offset]     += weight * deltas[d * 3];
        values[offset + 1] += weight * deltas[d * 3 + 1];
        values[offset + 2] += weight * deltas[d * 3 + 2];
      }
    }
    for (var t = 0; t < targets.length; t++) {
      var weight = Array.isArray(weights) && weights[t] != null ? Number(weights[t]) : 0;
      if (!isFinite(weight) || weight === 0) {
        continue;
      }
      var source = targets[t];
      if (!source || typeof source !== "object") {
        continue;
      }
      foldChannel(0, source.POSITION, 3);
      if (streams.length > 1) {
        foldChannel(1, source.NORMAL, 3);
        foldChannel(2, source.TANGENT, 4);
      }
    }
    return streams;
  }

  function gltfReadPrimitiveAttribute(gltf, primitive, names, binaryBuffer) {
    var attrs = primitive && primitive.attributes ? primitive.attributes : {};
    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      if (!Object.prototype.hasOwnProperty.call(attrs, name)) {
        continue;
      }
      var accessorIndex = attrs[name];
      var accessor = gltf.accessors && gltf.accessors[accessorIndex];
      if (!accessor) {
        return null;
      }
      return {
        accessor: accessor,
        values: gltfReadAccessor(gltf, accessorIndex, binaryBuffer),
      };
    }
    return null;
  }

  function gltfTransformPositions(positions, worldTransform) {
    var count = Math.floor(positions.length / 3);
    var transformed = new Float32Array(count * 3);
    for (var i = 0; i < count; i++) {
      var point = gltfTransformPoint(
        worldTransform,
        positions[i * 3],
        positions[i * 3 + 1],
        positions[i * 3 + 2]
      );
      transformed[i * 3] = point.x;
      transformed[i * 3 + 1] = point.y;
      transformed[i * 3 + 2] = point.z;
    }
    return transformed;
  }

  function gltfPositionsToLinePoints(positions) {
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

  function gltfLineSegments(mode, pointCount, indices) {
    var indexed = indices && indices.length;
    var total = indexed ? indices.length : pointCount;
    var order = [];
    for (var i = 0; i < total; i++) {
      order.push(indexed ? Math.floor(indices[i]) : i);
    }

    // LINES pairs corners two by two; LINE_STRIP/LINE_LOOP chain them.
    var step = mode === 1 ? 2 : 1;
    var segments = [];
    for (var s = 0; s + 1 < order.length; s += step) {
      segments.push([order[s], order[s + 1]]);
    }
    if (mode === 1) {
      return segments;
    }
    if (mode === 2 && order.length > 2) {
      segments.push([order[order.length - 1], order[0]]);
    }
    return segments;
  }

  function gltfColorComponent(value, componentType) {
    var n = Number(value) || 0;
    if (n > 1 && componentType === 5121) {
      n = n / 255;
    } else if (n > 1 && componentType === 5123) {
      n = n / 65535;
    } else if (n > 1 && componentType === 5125) {
      n = n / 4294967295;
    }
    return Math.max(0, Math.min(1, n));
  }

  function gltfPointColorBuffer(gltf, primitive, binaryBuffer, count) {
    var record = gltfReadPrimitiveAttribute(gltf, primitive, ["COLOR_0"], binaryBuffer);
    if (!record || !record.values || !record.values.length) {
      return null;
    }
    var componentCount = gltfAccessorTypeCount(record.accessor.type);
    if (componentCount < 3) {
      return null;
    }
    var componentType = record.accessor.componentType;
    var colors = new Float32Array(count * 4);
    for (var i = 0; i < count; i++) {
      var src = i * componentCount;
      colors[i * 4] = gltfColorComponent(record.values[src], componentType);
      colors[i * 4 + 1] = gltfColorComponent(record.values[src + 1], componentType);
      colors[i * 4 + 2] = gltfColorComponent(record.values[src + 2], componentType);
      colors[i * 4 + 3] = componentCount > 3
        ? gltfColorComponent(record.values[src + 3], componentType)
        : 1;
    }
    return colors;
  }

  function gltfPointSizeBuffer(gltf, primitive, binaryBuffer, count) {
    var record = gltfReadPrimitiveAttribute(gltf, primitive, [
      "_POINT_SIZE",
      "_POINTSIZE",
      "_SIZE",
      "POINT_SIZE",
      "POINTSIZE",
      "SIZE",
      "PSIZE",
    ], binaryBuffer);
    if (!record || !record.values || !record.values.length) {
      return null;
    }
    // Quantized sizes: a builder may store _POINT_SIZE as a normalized integer
    // accessor (half the bytes of float32) and carry the dequantization factor
    // in the primitive extras. The accessor decodes to 0..1 above, and the
    // factor restores source units. A float32 accessor omits the factor and
    // multiplies by 1.
    var scale = 1;
    var extras = primitive.extras;
    var extrasGroup = extras && (extras.gosx || extras.scene3d);
    if (extrasGroup && Number(extrasGroup.pointSizeScale) > 0) {
      scale = Number(extrasGroup.pointSizeScale);
    }
    var componentCount = gltfAccessorTypeCount(record.accessor.type);
    var sizes = new Float32Array(count);
    for (var i = 0; i < count; i++) {
      sizes[i] = Math.max(0, Number(record.values[i * componentCount]) || 0) * scale;
    }
    return sizes;
  }

  function gltfMergeScene3DExtraObject(target, extras) {
    if (!extras || typeof extras !== "object") {
      return;
    }
    var keys = Object.keys(extras);
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (key === "gosx" || key === "scene3d" || key === "scene3D") {
        continue;
      }
      target[key] = extras[key];
    }
  }

  function gltfCollectScene3DExtras(node, mesh, primitive) {
    var target = {};
    function mergeRecord(record) {
      var extras = record && record.extras;
      if (!extras || typeof extras !== "object") {
        return;
      }
      gltfMergeScene3DExtraObject(target, extras);
      gltfMergeScene3DExtraObject(target, extras.gosx);
      gltfMergeScene3DExtraObject(target, extras.scene3d);
      gltfMergeScene3DExtraObject(target, extras.scene3D);
    }
    mergeRecord(node);
    mergeRecord(mesh);
    mergeRecord(primitive);
    return target;
  }

  function gltfApplyScene3DExtras(target, extras, allowedKeys) {
    if (!extras || typeof extras !== "object") {
      return target;
    }
    for (var i = 0; i < allowedKeys.length; i++) {
      var key = allowedKeys[i];
      if (Object.prototype.hasOwnProperty.call(extras, key)) {
        target[key] = extras[key];
      }
    }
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

  // ---------------------------------------------------------------------------
  // Mesh primitive extraction
  // ---------------------------------------------------------------------------

  // Renormalize a VEC3 stream in place. KHR_mesh_quantization stores a normal
  // as a normalized BYTE or SHORT, so the decoded vector is up to half a
  // lattice step short of unit length. The world-transform path renormalizes
  // already, but the skinned path keeps the model-space vector, so do it here.
  function gltfRenormalizeVec3(values) {
    for (var i = 0; i + 2 < values.length; i += 3) {
      var x = values[i], y = values[i + 1], z = values[i + 2];
      var length = Math.sqrt(x * x + y * y + z * z);
      if (length > 1e-8) {
        values[i] = x / length;
        values[i + 1] = y / length;
        values[i + 2] = z / length;
      }
    }
    return values;
  }

  // Hand back an owned Float32Array unless the stream already is one.
  function gltfToFloat32Array(values) {
    return values && !(values instanceof Float32Array)
      ? new Float32Array(values)
      : values;
  }

  // True when any glTF animation channel drives the morph weights of this
  // node. Raw glTF graph field: channel.target.path per glTF 2.0. Animated
  // morphs are the only reason to retain per-primitive morph metadata past
  // load time; static morph assets keep the load-time fold and allocate
  // nothing extra.
  function gltfNodeHasWeightAnimation(gltf, nodeIndex) {
    var animations = gltf && gltf.animations;
    if (!animations || !animations.length) {
      return false;
    }
    for (var a = 0; a < animations.length; a++) {
      var channels = animations[a] && animations[a].channels;
      if (!channels || !channels.length) {
        continue;
      }
      for (var c = 0; c < channels.length; c++) {
        var target = channels[c] && channels[c].target;
        if (target && target.node === nodeIndex && target.path === "weights") {
          return true;
        }
      }
    }
    return false;
  }

  // Node indices carrying a DIRECT rigid TRS animation channel (translation,
  // rotation, scale). Morph "weights" channels are excluded — they are
  // handled by the existing morph metadata path, and glTF 2.0 defines no
  // matrix animation channel. Ancestor propagation happens during the node
  // walk below, so a static child under an animated parent inherits the
  // flag without any per-primitive graph scan.
  function gltfDirectTRSNodes(gltf) {
    var animated = new Set();
    var animations = gltf && gltf.animations;
    if (!animations || !animations.length) {
      return animated;
    }
    for (var a = 0; a < animations.length; a++) {
      var channels = animations[a] && animations[a].channels;
      if (!channels || !channels.length) {
        continue;
      }
      for (var c = 0; c < channels.length; c++) {
        var target = channels[c] && channels[c].target;
        if (target && target.node != null && target.path !== "weights") {
          animated.add(target.node);
        }
      }
    }
    return animated;
  }

  // Materialize immutable primitive-local morph inputs for animated morphs:
  // base streams copied out of the (possibly GLB-backed) accessor views and
  // target deltas pre-expanded through the primitive's index map, so the
  // per-frame fold never re-reads accessors, never walks indices, and never
  // retains the GLB binary or the glTF graph. Channel rules mirror the
  // static fold exactly: deltas are VEC3 displacements, missing or short
  // accessors drop to absent channels, out-of-range delta indices expand to
  // zero, and defaults record the validated weights the static fold applied.
  function gltfBuildAnimatedMorphMetadata(gltf, primitive, binaryBuffer, indices, positions, normals, tangents, authoredWeights, nodeIndex, node) {
    var targets = primitive.targets || [];
    var vertexCount = Math.floor(positions.length / 3);
    var meta = {
      nodeIndex: nodeIndex,
      vertexCount: vertexCount,
      // Authored node TRS retained so a partially animated node rebuilds its
      // local matrix with the same per-component fallbacks
      // sceneAnimBuildNodeTransforms uses (anim component else authored).
      nodeTranslation: node && node.translation ? node.translation : null,
      nodeRotation: node && node.rotation ? node.rotation : null,
      nodeScale: node && node.scale ? node.scale : null,
      instanced: false,
      defaults: [],
      basePositions: new Float32Array(positions),
      baseNormals: normals ? new Float32Array(normals) : null,
      baseTangents: tangents ? new Float32Array(tangents) : null,
      baseUVs: null as Float32Array | null,
      indices: null as Uint32Array | null,
      targetPositions: [],
      targetNormals: [],
      targetTangents: [],
      // Target names (extras.targetNames), for per-model weights by name.
      targetNames: null as string[] | null,
    };
    function readTargetDeltas(accessorIndex) {
      if (accessorIndex == null || !gltf.accessors || !gltf.accessors[accessorIndex]) {
        return null;
      }
      var deltas = gltfReadAccessor(gltf, accessorIndex, binaryBuffer);
      if (!deltas || !deltas.length) {
        return null;
      }
      var srcVertices = Math.floor(deltas.length / 3);
      var out = new Float32Array(vertexCount * 3);
      for (var v = 0; v < vertexCount; v++) {
        var d = indices ? indices[v] : v;
        if (!(d >= 0 && d < srcVertices)) {
          continue;
        }
        out[v * 3] = deltas[d * 3];
        out[v * 3 + 1] = deltas[d * 3 + 1];
        out[v * 3 + 2] = deltas[d * 3 + 2];
      }
      return out;
    }
    for (var t = 0; t < targets.length; t++) {
      var source = targets[t];
      if (!source || typeof source !== "object") {
        meta.defaults.push(0);
        meta.targetPositions.push(null);
        meta.targetNormals.push(null);
        meta.targetTangents.push(null);
        continue;
      }
      // Validate exactly like the static fold: finite numbers only — no
      // Number() coercion of strings/booleans/empty values.
      var raw = Array.isArray(authoredWeights) ? authoredWeights[t] : null;
      meta.defaults.push(typeof raw === "number" && isFinite(raw) ? raw : 0);
      meta.targetPositions.push(readTargetDeltas(source.POSITION));
      meta.targetNormals.push(source.NORMAL != null ? readTargetDeltas(source.NORMAL) : null);
      meta.targetTangents.push(source.TANGENT != null ? readTargetDeltas(source.TANGENT) : null);
    }
    return meta;
  }

  // Matrix snapshot helpers: transform-only changes (live model move or
  // animated node TRS) must re-apply even when the sampled weights did not
  // change, so the apply tracks the last node/model matrices per entry.
  function gltfMatrixChanged(last, current) {
    if (!last && !current) {
      return false;
    }
    if (!last || !current) {
      return true;
    }
    for (var i = 0; i < 16; i++) {
      if (last[i] !== current[i]) {
        return true;
      }
    }
    return false;
  }

  function gltfCopyMat4(m) {
    var out = new Float32Array(16);
    if (m) {
      for (var i = 0; i < 16 && i < m.length; i++) {
        out[i] = m[i];
      }
    }
    return out;
  }
  // Convert TRIANGLE_STRIP (5) / TRIANGLE_FAN (6) topology into a flat
  // TRIANGLES-style index list mapping each output triangle corner back to its
  // ORIGINAL vertex, so the existing indexed-expansion pipeline (positions,
  // normals, UVs, tangents, joints, weights, and both static and animated morph
  // delta expansion) consumes one shared corner-to-vertex map. Index values are
  // copied as plain numbers, so index values above 65535 never truncate.
  // Strip winding: window k emits (k, k+1, k+2) on even k and (k+2, k+1, k) on
  // odd k, the canonical corner order that keeps attribute/morph corner maps
  // deterministic (cyclic rotations of the same cycle are geometrically
  // equivalent). Parity is the raw window index, so degenerate windows
  // (duplicate strip vertices) still consume their parity and never reset the
  // alternation. Fan winding: triangle k anchors on input vertex 0 as
  // (0, k, k+1) for k = 1..cornerCount-2, keeping every fan triangle on the
  // same front face. Fewer than three input corners yields zero triangles.
  // The document, accessors, and binary are never written; a fresh array is
  // always returned.
  function gltfTriangleListIndices(mode, indices, vertexCount) {
    var cornerCount = indices ? indices.length : vertexCount;
    var out = [];
    var w;
    if (mode === 5) {
      for (w = 0; w + 2 < cornerCount; w++) {
        if ((w & 1) === 0) {
          out.push(w, w + 1, w + 2);
        } else {
          out.push(w + 2, w + 1, w);
        }
      }
    } else {
      for (w = 1; w + 1 < cornerCount; w++) {
        out.push(0, w, w + 1);
      }
    }
    if (indices) {
      // Map corner numbers back to the original vertices they reference;
      // plain number reads never truncate index values above 65535.
      for (w = 0; w < out.length; w++) {
        out[w] = indices[out[w]];
      }
    }
    return out;
  }
  function gltfExtractMeshPrimitive(gltf, primitive, binaryBuffer, uvTransform, morphWeights, animatedMorph, nodeIndex, node, uvSet: any, uvSet1: any) {
    // One named-attribute read: absent names hand back null exactly like the
    // inline guards they replace.
    function attrValues(name) {
      return primitive.attributes[name] != null
        ? gltfReadAccessor(gltf, primitive.attributes[name], binaryBuffer)
        : null;
    }
    var positions = gltfReadAccessor(gltf, primitive.attributes.POSITION, binaryBuffer);

    var normals = attrValues("NORMAL");
    // A normalized accessor already handed back a fresh Float32Array, so this
    // never writes through a view over the shared GLB buffer.
    if (normals && gltf.accessors[primitive.attributes.NORMAL].normalized) {
      normals = gltfRenormalizeVec3(normals);
    }

    // The renderers sample every map with one UV stream, so the material's
    // dominant UV set (see gltfResolveUVSet) becomes that stream. A missing
    // set falls back to TEXCOORD_0 and then to generated planar UVs.
    var uvs = null;
    if (uvSet > 0) {
      uvs = attrValues("TEXCOORD_" + uvSet);
    }
    if (!uvs) {
      uvs = attrValues("TEXCOORD_0");
    }
    var uvs1 = uvSet1 > 0 || uvSet1 === 0 ? attrValues("TEXCOORD_" + uvSet1) : null;

    // glTF 2.0: when NORMAL is absent, normals are calculated (flat) and both
    // authored tangents and morph TANGENT displacement must be ignored — the
    // tangent basis is recomputed from the final folded surface below.
    var tangentsRaw = normals ? attrValues("TANGENT") : null;

    var joints = gltfToFloat32Array(attrValues("JOINTS_0"));

    var weights = gltfToFloat32Array(attrValues("WEIGHTS_0"));
    var colors = gltfNormalizeColorAttribute(gltfReadPrimitiveAttribute(gltf, primitive, ["COLOR_0"], binaryBuffer));

    var rawIndices = primitive.indices != null
      ? gltfReadAccessor(gltf, primitive.indices, binaryBuffer)
      : null;

    var primitiveMode = primitive.mode != null ? primitive.mode : 4;
    var hasAuthoredNormals = !!normals;
    var preservedIndices: Uint32Array | null = null;
    var expandIndices: any = rawIndices;
    if (primitiveMode === 5 || primitiveMode === 6) {
      expandIndices = gltfTriangleListIndices(
        primitiveMode, rawIndices, positions ? Math.floor(positions.length / 3) : 0);
    } else if (rawIndices && hasAuthoredNormals) {
      // Preserve indexed geometry (Uint32Array) when NORMAL is present instead
      // of unrolling into triangle soups. Only synthesize flat-normal splits
      // via gltfExpandIndexed when NORMAL is absent.
      preservedIndices = rawIndices instanceof Uint32Array ? rawIndices : new Uint32Array(rawIndices);
      expandIndices = null;
    }

    // Expand indexed geometry only when normals must be synthesized flat per face
    // or when strip/fan topology must expand corners.
    if (expandIndices) {
      var expanded = gltfExpandIndexed(
        positions,
        normals || positions, // placeholder; fallback normals come after folding
        uvs || gltfGenerateDefaultUVs(positions.length / 3),
        tangentsRaw,
        joints,
        weights,
        expandIndices,
        colors
      );
      positions = expanded.positions;
      if (normals) {
        normals = expanded.normals;
      }
      uvs = expanded.uvs;
      if (uvs1) {
        var expanded1 = new Float32Array(expandIndices.length * 2);
        for (var ci = 0; ci < expandIndices.length; ci++) {
          expanded1[ci * 2] = uvs1[expandIndices[ci] * 2];
          expanded1[ci * 2 + 1] = uvs1[expandIndices[ci] * 2 + 1];
        }
        uvs1 = expanded1;
      }
      tangentsRaw = expanded.tangents;
      joints = expanded.joints;
      weights = expanded.weights;
      colors = expanded.colors;
    } else if (!uvs) {
      uvs = gltfGenerateDefaultUVs(positions.length / 3);
    }

    var morphMeta = animatedMorph && primitive.targets && primitive.targets.length && positions
      ? gltfBuildAnimatedMorphMetadata(
          gltf, primitive, binaryBuffer, expandIndices,
          positions, normals, tangentsRaw, morphWeights, nodeIndex, node)
      : null;

    var morphedStreams = gltfFoldMorphTargets(
      gltf, primitive, binaryBuffer, expandIndices,
      positions, normals, tangentsRaw, morphWeights);
    if (morphedStreams) {
      positions = morphedStreams[0];
      normals = morphedStreams[1] || normals;
      tangentsRaw = morphedStreams[2] || tangentsRaw;
    }

    if (!normals) {
      normals = gltfGenerateFlatNormals(positions);
    }

    if (uvTransform) {
      uvs = gltfApplyTextureTransform(new Float32Array(uvs), uvTransform);
    }

    var tangents = tangentsRaw || gltfComputeTangents(positions, normals, uvs, preservedIndices);

    if (morphMeta) {
      morphMeta.baseUVs = new Float32Array(uvs);
      if (preservedIndices) morphMeta.indices = preservedIndices;
    }

    return {
      positions: positions,
      normals: normals,
      uvs: uvs,
      uvs1: uvs1,
      tangents: tangents,
      joints: joints,
      weights: weights,
      colors: colors,
      indices: preservedIndices,
      count: positions.length / 3,
      morphMeta: morphMeta,
    };
  }

  // ---------------------------------------------------------------------------
  // Animated morph weights — per-frame fold driven by the motion mixers
  // ---------------------------------------------------------------------------

  // Morph target names for one primitive: extras.targetNames on the mesh, or
  // on the primitive, the usual glTF convention; null when neither has them.
  function gltfMorphTargetNames(mesh: any, primitive: any) {
    var names = mesh && mesh.extras && mesh.extras.targetNames;
    if (!Array.isArray(names)) names = primitive && primitive.extras && primitive.extras.targetNames;
    return Array.isArray(names) ? names.slice() : null;
  }

  // A model's own weights ({name: weight}, Model.MorphWeights) as one value
  // per target of meta, NaN where the model names no weight. A key matches a
  // target name; without names a whole-number key picks a target by index.
  // Returns null when the model names no target of this primitive.
  function gltfMorphOverrideWeights(meta: any, weights: any) {
    if (!weights || typeof weights !== "object") return null;
    var names = meta.targetNames, out = null;
    for (var t = 0; t < meta.defaults.length; t++) {
      var key = names ? names[t] : String(t);
      if (typeof key !== "string" || !Object.prototype.hasOwnProperty.call(weights, key)) continue;
      var value = weights[key];
      if (typeof value !== "number" || !isFinite(value)) continue;
      if (!out) out = new Array(meta.defaults.length).fill(NaN);
      out[t] = value;
    }
    return out;
  }

  // Resolve the effective weight vector for one morph meta against the
  // decoded mixer pose. Finite numbers only (no coercion). An animated weight
  // wins, then the model's own weight (override, from
  // gltfMorphOverrideWeights), then the authored one. Returns null when the
  // effective vector already matches lastWeights.
  function gltfMorphEffectiveWeights(meta, animatedWeights, lastWeights, override?: number[] | null) {
    var defaults = meta.defaults;
    var count = defaults.length;
    if (!count) {
      return null;
    }
    var pose = animatedWeights && typeof animatedWeights.get === "function"
      ? animatedWeights.get(meta.nodeIndex)
      : null;
    var values = pose && pose.weights != null && typeof pose.weights.length === "number"
      ? pose.weights
      : null;
    var effective = new Array(count);
    var changed = !lastWeights || lastWeights.length !== count;
    for (var t = 0; t < count; t++) {
      var raw = values && t < values.length ? values[t] : NaN;
      if ((typeof raw !== "number" || !isFinite(raw)) && override) {
        raw = override[t];
      }
      if (typeof raw !== "number" || !isFinite(raw)) {
        raw = defaults[t];
      }
      effective[t] = raw;
      if (!changed && raw !== lastWeights[t]) {
        changed = true;
      }
    }
    return changed ? effective : null;
  }

  // Fold the weighted target deltas into FRESH primitive-local streams from
  // the immutable base — repeated applications can never accumulate.
  function gltfFoldAnimatedMorphStreams(meta, weights) {
    var positions = new Float32Array(meta.basePositions);
    var normals = meta.baseNormals ? new Float32Array(meta.baseNormals) : null;
    var tangents = meta.baseTangents ? new Float32Array(meta.baseTangents) : null;
    for (var t = 0; t < weights.length; t++) {
      var weight = weights[t];
      if (!isFinite(weight) || weight === 0) {
        continue;
      }
      var target = meta.targetPositions[t];
      if (target) {
        for (var i = 0; i < positions.length; i++) {
          positions[i] += weight * target[i];
        }
      }
      if (normals) {
        target = meta.targetNormals[t];
        if (target) {
          for (var n = 0; n < normals.length; n++) {
            normals[n] += weight * target[n];
          }
        }
      }
      if (tangents) {
        target = meta.targetTangents[t];
        if (target) {
          for (var v = 0; v < meta.vertexCount; v++) {
            tangents[v * 4] += weight * target[v * 3];
            tangents[v * 4 + 1] += weight * target[v * 3 + 1];
            tangents[v * 4 + 2] += weight * target[v * 3 + 2];
          }
        }
      }
    }
    if (!normals) {
      normals = gltfGenerateFlatNormals(positions);
    }
    if (!tangents) {
      tangents = gltfComputeTangents(positions, normals, meta.baseUVs || gltfGenerateDefaultUVs(meta.vertexCount), meta.indices);
    }
    return { positions: positions, normals: normals, tangents: tangents, indices: meta.indices || null };
  }

  // Transform folded primitive-local streams by one matrix, mirroring the
  // load-time/static model-transform path (sceneApplyStaticModel
  // ObjectTransform): positions through the full transform, normals through
  // the inverse-transpose 3x3 (correct under non-uniform scale), tangent
  // xyz as directions through the linear 3x3 with Gram-Schmidt correction.
  // Reflections reverse every expanded triangle and tangent handedness. Uses
  // only this chunk's glTF matrix helpers — no
  // sceneModelTransform*/sceneNormalizeDirection cross-chunk calls.
  function gltfTransformMorphedStreams(streams: any, worldTransform: any) {
    var outPositions = new Float32Array(streams.positions.length);
    var orientation = sceneAffineDeterminant(worldTransform, 0) < 0 ? -1 : 1;
    var indexed = !!(streams.indices && streams.indices.length);
    var flipCorners = !indexed && orientation < 0;
    var vertexCount = Math.floor(streams.positions.length / 3);
    for (var vertex = 0; vertex < vertexCount; vertex++) {
      var sourceVertex = flipCorners && vertex % 3 ? vertex + (vertex % 3 === 1 ? 1 : -1) : vertex;
      var p = sourceVertex * 3;
      var outP = vertex * 3;
      var point = gltfTransformPoint(worldTransform, streams.positions[p], streams.positions[p + 1], streams.positions[p + 2]);
      outPositions[outP] = point.x;
      outPositions[outP + 1] = point.y;
      outPositions[outP + 2] = point.z;
    }
    var normalMatrix = sceneAffineNormalMatrix(worldTransform);
    var outNormals = new Float32Array(streams.normals.length);
    for (vertex = 0; vertex < vertexCount; vertex++) {
      sourceVertex = flipCorners && vertex % 3 ? vertex + (vertex % 3 === 1 ? 1 : -1) : vertex;
      var n = sourceVertex * 3;
      var outN = vertex * 3;
      var normal = gltfTransformNormal(normalMatrix, streams.normals[n], streams.normals[n + 1], streams.normals[n + 2]);
      outNormals[outN] = normal.x;
      outNormals[outN + 1] = normal.y;
      outNormals[outN + 2] = normal.z;
    }
    var outUVs = streams.uvs ? new Float32Array(streams.uvs.length) : null;
    if (outUVs) for (vertex = 0; vertex < vertexCount; vertex++) {
      sourceVertex = flipCorners && vertex % 3 ? vertex + (vertex % 3 === 1 ? 1 : -1) : vertex;
      outUVs[vertex * 2] = streams.uvs[sourceVertex * 2];
      outUVs[vertex * 2 + 1] = streams.uvs[sourceVertex * 2 + 1];
    }
    var outUVs1 = streams.uvs1 ? new Float32Array(streams.uvs1.length) : null;
    if (outUVs1) for (vertex = 0; vertex < vertexCount; vertex++) {
      sourceVertex = flipCorners && vertex % 3 ? vertex + (vertex % 3 === 1 ? 1 : -1) : vertex;
      outUVs1[vertex * 2] = streams.uvs1[sourceVertex * 2];
      outUVs1[vertex * 2 + 1] = streams.uvs1[sourceVertex * 2 + 1];
    }
    var outColors = streams.colors ? new Float32Array(streams.colors.length) : null;
    if (outColors) for (vertex = 0; vertex < vertexCount; vertex++) {
      sourceVertex = flipCorners && vertex % 3 ? vertex + (vertex % 3 === 1 ? 1 : -1) : vertex;
      outColors[vertex * 4] = streams.colors[sourceVertex * 4];
      outColors[vertex * 4 + 1] = streams.colors[sourceVertex * 4 + 1];
      outColors[vertex * 4 + 2] = streams.colors[sourceVertex * 4 + 2];
      outColors[vertex * 4 + 3] = streams.colors[sourceVertex * 4 + 3];
    }
    var outTangents = new Float32Array(streams.tangents.length);
    for (vertex = 0; vertex < vertexCount; vertex++) {
      sourceVertex = flipCorners && vertex % 3 ? vertex + (vertex % 3 === 1 ? 1 : -1) : vertex;
      var t = sourceVertex * 4;
      var outT = vertex * 4;
      var tangent = gltfTransformDirection(worldTransform, streams.tangents[t], streams.tangents[t + 1], streams.tangents[t + 2]);
      var dot = tangent.x * outNormals[vertex * 3] + tangent.y * outNormals[vertex * 3 + 1] + tangent.z * outNormals[vertex * 3 + 2];
      tangent.x -= outNormals[vertex * 3] * dot;
      tangent.y -= outNormals[vertex * 3 + 1] * dot;
      tangent.z -= outNormals[vertex * 3 + 2] * dot;
      var tangentLen = Math.sqrt(tangent.x * tangent.x + tangent.y * tangent.y + tangent.z * tangent.z);
      if (tangentLen > 1e-8) {
        tangent.x /= tangentLen;
        tangent.y /= tangentLen;
        tangent.z /= tangentLen;
      }
      outTangents[outT] = tangent.x;
      outTangents[outT + 1] = tangent.y;
      outTangents[outT + 2] = tangent.z;
      var w = streams.tangents[t + 3];
      outTangents[outT + 3] = (typeof w === "number" && isFinite(w) ? w : 1) * orientation;
    }
    var outIndices: Uint32Array | null = null;
    if (indexed) {
      outIndices = new Uint32Array(streams.indices);
      if (orientation < 0) {
        for (var tri = 0; tri + 2 < outIndices.length; tri += 3) {
          var tmpIdx = outIndices[tri + 1];
          outIndices[tri + 1] = outIndices[tri + 2];
          outIndices[tri + 2] = tmpIdx;
        }
      }
    }
    return { positions: outPositions, normals: outNormals, uvs: outUVs, uvs1: outUVs1, colors: outColors, tangents: outTangents, indices: outIndices };
  }

  // Cache keys the bounds/snapshot layers attach to vertices objects.
  // Gear that wears a model's own material joins the body's vertex streams, so
  // a player is one skinned mesh and one draw. entry is a skinned morph entry;
  // pieces are normalized vertex sets bound to their joints. The body's streams
  // are kept in entry.body (the morph fold keeps writing the body part there)
  // and the live vertices hold the body followed by the pieces. An empty list
  // restores the body alone.
  var GLTF_MERGE_STREAMS: any[] = [["positions", 3, 0], ["normals", 3, 0], ["uvs", 2, 0], ["tangents", 4, 0], ["joints", 4, 0], ["weights", 4, 0]];
  function gltfMergeGear(entry, pieces) {
    var v = entry.vertices;
    if (!entry.body) {
      entry.body = { count: v.count, positions: v.positions, normals: v.normals, uvs: v.uvs, uvs1: v.uvs1, colors: v.colors, tangents: v.tangents, joints: v.joints, weights: v.weights, indices: v.indices };
    }
    entry.tail = pieces || [];
    gltfRebuildMerged(entry);
  }

  function gltfRebuildMerged(entry) {
    var v = entry.vertices, body = entry.body, parts: any[] = [body].concat(entry.tail || []);
    var total = 0, p, s;
    for (p = 0; p < parts.length; p++) total += parts[p].count;
    for (s = 0; s < GLTF_MERGE_STREAMS.length; s++) {
      var name = GLTF_MERGE_STREAMS[s][0], stride = GLTF_MERGE_STREAMS[s][1];
      if (parts.length === 1) { v[name] = body[name]; continue; }
      var out = new Float32Array(total * stride), at = 0;
      for (p = 0; p < parts.length; p++) {
        var src = parts[p][name], n = parts[p].count * stride;
        if (src && src.length >= n) out.set(n === src.length ? src : src.subarray(0, n), at);
        else if (name === "tangents") for (var t = 0; t < parts[p].count; t++) out.set([1, 0, 0, 1], at + t * 4);
        else if (name === "normals") for (var u = 0; u < parts[p].count; u++) out[at + u * 3 + 1] = 1;
        at += n;
      }
      v[name] = out;
    }
    if (body.uvs1) {
      if (parts.length === 1) v.uvs1 = body.uvs1;
      else {
        var uv1 = new Float32Array(total * 2), at1 = 0;
        for (p = 0; p < parts.length; p++) {
          var n1 = parts[p].count * 2;
          if (parts[p].uvs1 && parts[p].uvs1.length >= n1) uv1.set(parts[p].uvs1.subarray(0, n1), at1);
          at1 += n1;
        }
        v.uvs1 = uv1;
      }
    }
    var hasColors = !!body.colors;
    for (p = 0; p < parts.length; p++) if (parts[p].colors) hasColors = true;
    if (hasColors) {
      if (parts.length === 1) v.colors = body.colors;
      else {
        var col = new Float32Array(total * 4), atc = 0;
        for (p = 0; p < parts.length; p++) {
          var nc = parts[p].count * 4;
          if (parts[p].colors && parts[p].colors.length >= nc) col.set(parts[p].colors.subarray(0, nc), atc);
          else for (var ci = 0; ci < nc; ci++) col[atc + ci] = 1;
          atc += nc;
        }
        v.colors = col;
      }
    }
    var indexed = false;
    for (p = 0; p < parts.length; p++) if (parts[p].indices && parts[p].indices.length) indexed = true;
    if (!indexed || parts.length === 1) v.indices = body.indices;
    else {
      var length = 0;
      for (p = 0; p < parts.length; p++) length += parts[p].indices && parts[p].indices.length ? parts[p].indices.length : parts[p].count;
      var idx = new Uint32Array(length), ia = 0, base = 0;
      for (p = 0; p < parts.length; p++) {
        var pi = parts[p].indices;
        if (pi && pi.length) for (var k = 0; k < pi.length; k++) idx[ia++] = pi[k] + base;
        else for (var j = 0; j < parts[p].count; j++) idx[ia++] = base + j;
        base += parts[p].count;
      }
      v.indices = idx;
    }
    v.count = total;
    v.immutable && v.revision++;
    gltfDropVertexCaches(v);
  }

  var GLTF_MORPH_CACHE_KEYS = ["_skinnedLocalBounds", "_localBounds", "_bounds"];

  function gltfDropVertexCaches(vertices) {
    for (var i = 0; i < GLTF_MORPH_CACHE_KEYS.length; i++) {
      if (Object.prototype.hasOwnProperty.call(vertices, GLTF_MORPH_CACHE_KEYS[i])) {
        delete vertices[GLTF_MORPH_CACHE_KEYS[i]];
      }
    }
  }

  // Number coercion with fallback for live model fields riding node-anim
  // entries.
  function gltfAnimNumber(value, fallback) {
    var n = typeof value === "number" ? value : Number(value);
    return isFinite(n) ? n : fallback;
  }

  // Per-frame rigid node TRS playback, published as
  // window.__gosx_scene3d_gltf_api.applyNodeAnimPose. Entries are the
  // per-instance live records the mount layer builds (_nodeAnimLive): each
  // carries immutable pristine primitive-local inputs (retained at load,
  // never the baked world-transform outputs), the target node index, the
  // authored instance-local matrix for instanced copies, and the live
  // vertices/points/lines object it owns. nodeTransforms is the model-local
  // node map from sceneAnimBuildNodeTransforms(nodes, pose, null,
  // rootNodes); it always contains every node, so a stopped or reset mixer
  // yields the authored pose. The model/root transform is applied exactly
  // once (mesh entries via entry.modelMatrix refreshed from the record's
  // live root transform each tick; points/lines keep that same exact affine
  // as parentMatrix outside their node-local rebuilt positions). No cached asset
  // input is ever mutated: every changed frame writes fresh output arrays,
  // so point/line render caches receive genuinely new positions and
  // re-upload. Nothing is ever reconstructed by inverting a baked transform
  // — the compose is always animated node-world * authored instance-local *
  // primitive-local, plus the model transform once — so singular or
  // zero-scale authored transforms can never block a later valid pose.
  function gltfApplyNodeAnimPose(entries, nodeTransforms) {
    if (!Array.isArray(entries)) {
      return;
    }
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry) {
        continue;
      }
      var anim = nodeTransforms && typeof nodeTransforms.get === "function"
        ? nodeTransforms.get(entry.nodeIndex)
        : null;
      var instanceMatrix = entry.instanceMatrix || null;
      // Animated node world * authored instance-local. The entry.nodeMatrix
      // fallback is the authored world transform (already containing the
      // instance offset for instanced copies), so it is never multiplied a
      // second time.
      var nodeMatrix;
      if (anim) {
        nodeMatrix = instanceMatrix ? sceneMat4Multiply(anim, instanceMatrix) : anim;
      } else {
        nodeMatrix = entry.nodeMatrix || null;
      }
      if (entry.kind === "mesh" && entry.meta && entry.vertices) {
        var model = entry.modelMatrix || null;
        var nodeChanged = gltfMatrixChanged(entry.lastNodeMatrix, nodeMatrix);
        var modelChanged = gltfMatrixChanged(entry.lastModelMatrix, model);
        if (!nodeChanged && !modelChanged) {
          continue;
        }
        var meta = entry.meta;
        var base = {
          positions: meta.basePositions,
          normals: meta.baseNormals,
          uvs: meta.baseUVs,
          tangents: meta.baseTangents,
          indices: meta.baseIndices || null,
          colors: meta.baseColors || null,
        };
        var local = nodeMatrix ? gltfTransformMorphedStreams(base, nodeMatrix) : base;
        var finalStreams = model ? gltfTransformMorphedStreams(local, model) : local;
        entry.vertices.positions = finalStreams.positions;
        entry.vertices.normals = finalStreams.normals;
        entry.vertices.tangents = finalStreams.tangents;
        entry.vertices.uvs = finalStreams.uvs;
        if (finalStreams.indices) entry.vertices.indices = finalStreams.indices;
        if (finalStreams.colors) entry.vertices.colors = finalStreams.colors;
        if (entry.modelLocalVertices && entry.modelLocalVertices.positions) {
          entry.modelLocalVertices.positions = local.positions;
          entry.modelLocalVertices.normals = local.normals;
          entry.modelLocalVertices.tangents = local.tangents;
          entry.modelLocalVertices.uvs = local.uvs;
          if (local.indices) entry.modelLocalVertices.indices = local.indices;
          if (local.colors) entry.modelLocalVertices.colors = local.colors;
          entry.modelLocalVertices.count = meta.vertexCount;
        }
        gltfDropVertexCaches(entry.vertices);
        entry.lastNodeMatrix = nodeMatrix ? gltfCopyMat4(nodeMatrix) : null;
        entry.lastModelMatrix = model ? gltfCopyMat4(model) : null;
      } else if ((entry.kind === "points" || entry.kind === "lines") && entry.object) {
        var source = entry.basePositions || null;
        var target = entry.object;
        if (source && source.length >= 3 && nodeMatrix) {
          var outPositions = gltfTransformPositions(source, nodeMatrix);
          if (entry.kind === "points") {
            // Fresh array identity every rebuilt frame: the static point VBO
            // cache keys on the typed array, so this forces a real upload.
            target.positions = outPositions;
            target._cachedPos = outPositions;
          } else {
            target.points = gltfPositionsToLinePoints(outPositions);
          }
        }
        // Keep the exact model affine outside the animated node-local stream.
        var basePose = entry.modelBase || null;
        target.x = basePose ? gltfAnimNumber(basePose.x, 0) : 0;
        target.y = basePose ? gltfAnimNumber(basePose.y, 0) : 0;
        target.z = basePose ? gltfAnimNumber(basePose.z, 0) : 0;
        target.rotationX = basePose ? gltfAnimNumber(basePose.rotationX, 0) : 0;
        target.rotationY = basePose ? gltfAnimNumber(basePose.rotationY, 0) : 0;
        target.rotationZ = basePose ? gltfAnimNumber(basePose.rotationZ, 0) : 0;
        target.parentMatrix = entry.modelMatrix ? Array.from(entry.modelMatrix) : null;
      }
    }
  }

  // Skinned morph folds are about 2.5 ms of script each, so a frame folds at
  // most GLTF_FOLDS_PER_FRAME of them; the rest wait for the next pose.
  var GLTF_FOLDS_PER_FRAME = 4;
  var gltfFoldBudget = { frame: -1, used: 0 };
  function gltfFoldBudgetTake() {
    if (typeof performance === "undefined") return true;
    var frame = Math.floor(performance.now() / 12);
    if (frame !== gltfFoldBudget.frame) {
      gltfFoldBudget.frame = frame;
      gltfFoldBudget.used = 0;
    }
    return gltfFoldBudget.used++ < GLTF_FOLDS_PER_FRAME;
  }

  // Published per-frame entry point (window.__gosx_scene3d_gltf_api.
  // applyMorphPose). nodeTransforms (optional) is the model-local node map
  // from sceneAnimBuildNodeTransforms(nodes, pose, null, rootNodes): animated
  // node TRS WITHOUT the model/root transform, so the model transform below
  // is applied exactly once and skinning/instancing are unaffected.
  // modelWeights (optional) is the model's own {name: weight} record
  // (Model.MorphWeights). A new record object re-folds; the same object with
  // no animated weights costs one comparison per entry.
  function gltfApplyAnimatedMorphPose(entries, animatedWeights, nodeTransforms, modelWeights?: any) {
    if (!Array.isArray(entries)) {
      return;
    }
    var weightsOwner = modelWeights || null;
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry || !entry.meta || !entry.vertices) {
        continue;
      }
      var meta = entry.meta;
      if (entry.overrideFrom !== weightsOwner || entry.override === undefined) {
        entry.override = gltfMorphOverrideWeights(meta, weightsOwner);
        entry.overrideFrom = weightsOwner;
      } else if (entry.skinned && !animatedWeights) {
        continue;
      }
      var effective = gltfMorphEffectiveWeights(meta, animatedWeights, entry.lastWeights, entry.override);
      if (entry.skinned) {
        // Skinned instances stay primitive-local: node and model transforms
        // fold in at skin time through the joint matrices.
        if (!effective) {
          continue;
        }
        if (!gltfFoldBudgetTake()) {
          // Too many models fold in this frame (the first pose of 22 players is one
          // task of about 80 ms): this one folds on the next pose.
          entry.overrideFrom = undefined;
          continue;
        }
        var skinnedFold = gltfFoldAnimatedMorphStreams(meta, effective);
        if (entry.body) {
          // Gear is merged into the vertices: the fold is the body part.
          entry.body.positions = skinnedFold.positions;
          entry.body.normals = skinnedFold.normals;
          entry.body.tangents = skinnedFold.tangents;
          gltfRebuildMerged(entry);
        } else {
          entry.vertices.positions = skinnedFold.positions;
          entry.vertices.normals = skinnedFold.normals;
          entry.vertices.tangents = skinnedFold.tangents;
          // A skinned morph stream is a revisioned snapshot (revision starts
          // at 0): the planner and the upload re-read it only after a fold.
          entry.vertices.immutable && entry.vertices.revision++;
          gltfDropVertexCaches(entry.vertices);
        }
        entry.lastWeights = effective;
        entry.lastFolded = skinnedFold;
        continue;
      }
      // Node matrix: the animated model-local matrix when available, else
      // the authored asset matrix. Instanced primitives compose the animated
      // node world with their authored instance-local matrix; the baked
      // entry.nodeMatrix already contains that offset, never applied twice.
      var nodeMatrix = entry.nodeMatrix || null;
      var instanceMatrix = meta.instanceMatrix || null;
      var anim = null;
      if (nodeTransforms && typeof nodeTransforms.get === "function") {
        anim = nodeTransforms.get(meta.nodeIndex);
      } else if (!nodeTransforms && animatedWeights && typeof animatedWeights.get === "function") {
        // Bare-VM fallback (no mount): rebuild node-local TRS from the pose
        // with the same per-component fallbacks buildNodeTransforms uses.
        var pose = animatedWeights.get(meta.nodeIndex);
        if (pose && (pose.translation != null || pose.position != null || pose.rotation != null || pose.scale != null)) {
          anim = sceneTRSToMat4(
            (pose.translation || pose.position || meta.nodeTranslation || [0, 0, 0]),
            (pose.rotation || meta.nodeRotation || [0, 0, 0, 1]),
            (pose.scale || meta.nodeScale || [1, 1, 1])
          );
        }
      }
      if (anim && (!meta.instanced || instanceMatrix)) {
        nodeMatrix = instanceMatrix
          ? sceneMat4Multiply(anim, instanceMatrix)
          : anim;
      }
      var modelMatrix = entry.modelMatrix || null;
      var nodeChanged = gltfMatrixChanged(entry.lastNodeMatrix, nodeMatrix);
      var modelChanged = gltfMatrixChanged(entry.lastModelMatrix, modelMatrix);
      if (!effective && !nodeChanged && !modelChanged) {
        continue;
      }
      // Re-fold only when weights changed; transform-only changes reuse the
      // cached primitive-local fold.
      var folded = effective
        ? gltfFoldAnimatedMorphStreams(meta, effective)
        : (entry.lastFolded || gltfFoldAnimatedMorphStreams(meta, entry.lastWeights || meta.defaults));
      entry.lastFolded = folded;
      if (effective) {
        entry.lastWeights = effective;
      }
      // Node stage → model-local asset-space geometry (the _modelLocalVertices
      // contract: node transform INCLUDED). Model stage → world, once.
      var foldedStreams = { positions: folded.positions, normals: folded.normals, tangents: folded.tangents, uvs: meta.baseUVs };
      var local = nodeMatrix ? gltfTransformMorphedStreams(foldedStreams, nodeMatrix) : foldedStreams;
      var finalStreams = modelMatrix ? gltfTransformMorphedStreams(local, modelMatrix) : local;
      entry.vertices.positions = finalStreams.positions;
      entry.vertices.normals = finalStreams.normals;
      entry.vertices.tangents = finalStreams.tangents;
      entry.vertices.uvs = finalStreams.uvs;
      if (entry.modelLocalVertices && entry.modelLocalVertices.positions) {
        entry.modelLocalVertices.positions = local.positions;
        entry.modelLocalVertices.normals = local.normals;
        entry.modelLocalVertices.tangents = local.tangents;
        entry.modelLocalVertices.uvs = local.uvs;
        entry.modelLocalVertices.count = meta.vertexCount;
      }
      gltfDropVertexCaches(entry.vertices);
      entry.lastNodeMatrix = nodeMatrix ? gltfCopyMat4(nodeMatrix) : null;
      entry.lastModelMatrix = modelMatrix ? gltfCopyMat4(modelMatrix) : null;
    }
  }

  // ---------------------------------------------------------------------------
  // 4x4 matrix helpers — delegates to shared functions in 11-scene-math.ts
  // (SCENE_IDENTITY_MAT4, sceneMat4Multiply, sceneTRSToMat4)
  // ---------------------------------------------------------------------------

  // Build a 4x4 matrix from glTF node TRS or raw matrix.
  function gltfNodeTransform(node) {
    if (node.matrix) {
      return new Float32Array(node.matrix);
    }

    var t = node.translation || [0, 0, 0];
    var r = node.rotation    || [0, 0, 0, 1];
    var s = node.scale       || [1, 1, 1];

    return sceneTRSToMat4(t, r, s);
  }

  // Transform a vec3 position by a 4x4 matrix (w=1 homogeneous).
  function gltfTransformPoint(m, x, y, z) {
    return {
      x: m[0] * x + m[4] * y + m[8]  * z + m[12],
      y: m[1] * x + m[5] * y + m[9]  * z + m[13],
      z: m[2] * x + m[6] * y + m[10] * z + m[14],
    };
  }

  // Transform a vec3 direction by upper-left 3x3 of a 4x4 matrix.
  function gltfTransformDirection(m, x, y, z) {
    return {
      x: m[0] * x + m[4] * y + m[8]  * z,
      y: m[1] * x + m[5] * y + m[9]  * z,
      z: m[2] * x + m[6] * y + m[10] * z,
    };
  }

  function gltfTransformNormal(nm, x, y, z) {
    var rx = nm[0] * x + nm[3] * y + nm[6] * z;
    var ry = nm[1] * x + nm[4] * y + nm[7] * z;
    var rz = nm[2] * x + nm[5] * y + nm[8] * z;
    var len = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (len > 1e-8) { rx /= len; ry /= len; rz /= len; }
    return { x: rx, y: ry, z: rz };
  }

  // ---------------------------------------------------------------------------
  // PBR material extraction
  // ---------------------------------------------------------------------------

  function gltfLinearToSRGB(value) {
    value = Math.max(0, Math.min(1, value || 0));
    return value <= 0.0031308
      ? value * 12.92
      : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
  }

  function gltfBaseColorToHex(factor) {
    var r = Math.round(gltfLinearToSRGB(factor[0]) * 255);
    var g = Math.round(gltfLinearToSRGB(factor[1]) * 255);
    var b = Math.round(gltfLinearToSRGB(factor[2]) * 255);
    return "#" +
      (r < 16 ? "0" : "") + r.toString(16) +
      (g < 16 ? "0" : "") + g.toString(16) +
      (b < 16 ? "0" : "") + b.toString(16);
  }

  function gltfDefaultPBRMaterial() {
    return {
      kind: "standard",
      color: "#cccccc",
      // glTF's default material (used when a primitive carries no material
      // index) is metallicFactor 1.0, roughnessFactor 1.0 — see
      // gltfExtractMaterial below for the same spec defaults on an authored
      // material missing these factors.
      roughness: 1.0,
      metalness: 1.0,
      opacity: 1.0,
      emissive: 1.0,
      emissiveColor: [0, 0, 0],
      texture: "",
      normalMap: "",
      normalScale: 1.0,
      roughnessMap: "",
      metalnessMap: "",
      occlusionMap: "",
      occlusionStrength: 1.0,
      emissiveMap: "",
      alphaMode: "OPAQUE",
      doubleSided: false,
    };
  }

  function gltfTextureDescriptor(uri, role, colorSpace, channels) {
    uri = typeof uri === "string" ? uri.trim() : "";
    if (!uri) {
      return null;
    }
    return {
      uri: uri,
      role: role,
      colorSpace: colorSpace,
      channels: channels,
      view: "2d",
    };
  }

  function gltfMaterialTextureDescriptors(baseColor, normal, roughness, metalness, occlusion, emissive, specularIntensity, specularColor) {
    var descriptors = {};
    function add(name, descriptor) {
      if (descriptor) {
        descriptors[name] = descriptor;
      }
    }
    add("baseColor", gltfTextureDescriptor(baseColor, "base-color", "srgb", "rgba"));
    add("normal", gltfTextureDescriptor(normal, "normal", "linear", "rgb"));
    add("roughness", gltfTextureDescriptor(roughness, "roughness", "linear", "g"));
    add("metalness", gltfTextureDescriptor(metalness, "metalness", "linear", "b"));
    add("occlusion", gltfTextureDescriptor(occlusion, "ambient-occlusion", "linear", "r"));
    add("emissive", gltfTextureDescriptor(emissive, "emissive", "srgb", "rgb"));
    add("specularIntensity", gltfTextureDescriptor(specularIntensity, "specular-intensity", "linear", "a"));
    add("specularColor", gltfTextureDescriptor(specularColor, "specular-color", "srgb", "rgb"));
    return descriptors;
  }

  function gltfResolveTexture(gltf, textureInfo, binaryBuffer) {
    if (!textureInfo || textureInfo.index == null) {
      return "";
    }
    var textures = gltf.textures;
    if (!textures || textureInfo.index >= textures.length) {
      return "";
    }
    var texture = textures[textureInfo.index];
    if (!texture) {
      return "";
    }
    if (texture.source == null) {
      // KHR_texture_basisu moves the image reference into the extension and
      // points it at a KTX2 container. The loader has no Basis transcoder, so
      // report the missing map and keep the mesh. Other maps still load.
      if (gltfExtension(texture, "KHR_texture_basisu")) {
        console.warn("[gosx] glTF texture uses KHR_texture_basisu (KTX2); this loader cannot transcode it. Rendering without that map.");
      }
      return "";
    }
    var images = gltf.images;
    if (!images || texture.source >= images.length) {
      return "";
    }
    var image = images[texture.source];
    if (!image) {
      return "";
    }

    // External URI or data URI.
    if (image.uri) {
      return image.uri;
    }

    // Embedded image: create a blob URL from the buffer view.
    if (image.bufferView != null) {
      return gltfCreateBlobURLFromBufferView(gltf, image, binaryBuffer);
    }

    return "";
  }

  // One embedded image can feed several material slots and channel roles.
  // Keep its Blob snapshot and URL shared within this extraction. A fresh scene
  // extraction resets the map, so re-parsing mutable input cannot retain old
  // image bytes. Weak document ownership does not retain parsed GLBs.
  var gltfEmbeddedImageURLs = new WeakMap();
  // Texture loads start after extraction, from copies of the extracted
  // materials: model hydration copies each one with Object.assign, which
  // carries symbol-keyed properties. So every material of an extraction holds
  // one shared keeper, and the registry revokes the URLs only when the last
  // copy is gone. The extraction result itself is dropped right after
  // hydration; registering on it revoked URLs before their images loaded
  // (net::ERR_FILE_NOT_FOUND on /demos/beacon, 3 December 2026). JSON and
  // Object.keys skip symbol keys, so material hashes do not see the keeper.
  var GLTF_BLOB_URL_KEEPER = Symbol("gosx.gltf.blobURLKeeper");
  var gltfBlobURLKeepers = new WeakMap();
  var gltfEmbeddedBlobRegistry = typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry(function (urls: any) {
        if (typeof URL !== "undefined" && URL.revokeObjectURL) urls.forEach(function (u: any) { URL.revokeObjectURL(u); });
      })
    : null;

  function gltfCreateBlobURLFromBufferView(gltf, image, binaryBuffer) {
    var urls = gltfEmbeddedImageURLs.get(gltf);
    if (urls && urls.has(image)) return urls.get(image);
    var view = gltfResolveBufferView(gltf, binaryBuffer, image.bufferView, "image");
    var mimeType = image.mimeType || "application/octet-stream";
    var imageBytes = view.bytes.subarray(view.offset, view.offset + view.byteLength);
    var blob = new Blob([imageBytes], { type: mimeType });
    var uri = URL.createObjectURL(blob);
    if (urls) urls.set(image, uri);
    return uri;
  }

  // ---------------------------------------------------------------------------
  // KHR_texture_transform
  //
  // GoSX shaders sample UVs directly and carry no texture matrix uniform, so
  // the loader bakes the transform into the UV buffer instead. Baking is exact
  // for every map that shares one transform, which is what Blender, Substance,
  // and gltfpack emit. Read the transform from the base colour texture and
  // apply it to the whole primitive.
  // ---------------------------------------------------------------------------

  // Build the 2x3 UV matrix the KHR_texture_transform spec defines as
  // translation * rotation * scale. Returns null for an identity transform so
  // the caller can skip the buffer rewrite.
  function gltfTextureTransformMatrix(textureInfo) {
    var transform = gltfExtension(textureInfo, "KHR_texture_transform");
    if (!transform) {
      return null;
    }
    var offset = Array.isArray(transform.offset) ? transform.offset : [0, 0];
    var scale = Array.isArray(transform.scale) ? transform.scale : [1, 1];
    var rotation = Number(transform.rotation) || 0;
    var offsetU = Number(offset[0]) || 0;
    var offsetV = Number(offset[1]) || 0;
    var scaleU = isFinite(Number(scale[0])) ? Number(scale[0]) : 1;
    var scaleV = isFinite(Number(scale[1])) ? Number(scale[1]) : 1;
    if (offsetU === 0 && offsetV === 0 && rotation === 0 && scaleU === 1 && scaleV === 1) {
      return null;
    }
    var cos = Math.cos(rotation);
    var sin = Math.sin(rotation);
    return {
      m00: cos * scaleU,
      m01: sin * scaleV,
      m02: offsetU,
      m10: -sin * scaleU,
      m11: cos * scaleV,
      m12: offsetV,
    };
  }

  // Rewrite a UV buffer in place with the texture transform.
  function gltfApplyTextureTransform(uvs, matrix) {
    if (!matrix || !uvs || !uvs.length) {
      return uvs;
    }
    for (var i = 0; i + 1 < uvs.length; i += 2) {
      var u = uvs[i];
      var v = uvs[i + 1];
      uvs[i] = matrix.m00 * u + matrix.m01 * v + matrix.m02;
      uvs[i + 1] = matrix.m10 * u + matrix.m11 * v + matrix.m12;
    }
    return uvs;
  }

  // Texture slots whose texCoord selects a UV set. Each entry is a textureInfo.
  function gltfMaterialTextureInfos(mat: any) {
    var pbr = mat.pbrMetallicRoughness || {};
    var specular = gltfExtension(mat, "KHR_materials_specular") || {};
    var clearcoat = gltfExtension(mat, "KHR_materials_clearcoat") || {};
    var sheen = gltfExtension(mat, "KHR_materials_sheen") || {};
    var transmission = gltfExtension(mat, "KHR_materials_transmission") || {};
    var volume = gltfExtension(mat, "KHR_materials_volume") || {};
    var iridescence = gltfExtension(mat, "KHR_materials_iridescence") || {};
    var anisotropy = gltfExtension(mat, "KHR_materials_anisotropy") || {};
    var infos: any = {
      baseColor: pbr.baseColorTexture,
      metallicRoughness: pbr.metallicRoughnessTexture,
      normal: mat.normalTexture,
      occlusion: mat.occlusionTexture,
      emissive: mat.emissiveTexture,
      specular: specular.specularTexture,
      specularColor: specular.specularColorTexture,
      clearcoat: clearcoat.clearcoatTexture,
      clearcoatRoughness: clearcoat.clearcoatRoughnessTexture,
      clearcoatNormal: clearcoat.clearcoatNormalTexture,
      sheenColor: sheen.sheenColorTexture,
      sheenRoughness: sheen.sheenRoughnessTexture,
      transmission: transmission.transmissionTexture,
      thickness: volume.thicknessTexture,
      iridescence: iridescence.iridescenceTexture,
      iridescenceThickness: iridescence.iridescenceThicknessTexture,
      anisotropy: anisotropy.anisotropyTexture,
    };
    return infos;
  }

  function gltfTextureTransformData(textureInfo: any): any {
    var tf = gltfExtension(textureInfo, "KHR_texture_transform");
    if (!tf) return null;
    var offset = Array.isArray(tf.offset) ? [Number(tf.offset[0]) || 0, Number(tf.offset[1]) || 0] : [0, 0];
    var scale = Array.isArray(tf.scale) ? [
      isFinite(Number(tf.scale[0])) ? Number(tf.scale[0]) : 1,
      isFinite(Number(tf.scale[1])) ? Number(tf.scale[1]) : 1,
    ] : [1, 1];
    var rotation = Number(tf.rotation) || 0;
    var matrix = gltfTextureTransformMatrix(textureInfo);
    return {
      offset: offset,
      scale: scale,
      rotation: rotation,
      texCoord: tf.texCoord != null ? tf.texCoord : null,
      matrix: matrix,
    };
  }

  // Per-map texCoord (glTF: textureInfo.texCoord, default 0; with
  // KHR_texture_transform the extension's texCoord overrides it). Returns
  // { sets: {slot: index}, uvSet, mixed }. uvSet is the set the renderers
  // sample every map with: the base colour's set when it is textured, else the
  // most used set (lowest index on ties). mixed is true when textured maps
  // disagree; those maps sample uvSet, which is the documented limit.
  function gltfResolveUVSet(mat: any) {
    var infos = gltfMaterialTextureInfos(mat);
    var sets: any = {};
    var counts = [0, 0, 0, 0, 0, 0, 0, 0];
    var used = 0;
    for (var slot in infos) {
      var info = infos[slot];
      if (!info || info.index == null) {
        continue;
      }
      var transform = gltfExtension(info, "KHR_texture_transform");
      var set = transform && transform.texCoord != null ? transform.texCoord : info.texCoord;
      set = Math.floor(Number(set));
      if (!isFinite(set) || set < 0 || set > 7) {
        set = 0;
      }
      sets[slot] = set;
      counts[set] += 1;
      used += 1;
    }
    var chosen = 0;
    if (sets.baseColor != null) {
      chosen = sets.baseColor;
    } else {
      for (var k = 1; k < counts.length; k++) {
        if (counts[k] > counts[chosen]) {
          chosen = k;
        }
      }
    }
    // Occlusion and emissive may use a second set (an AO or light bake). The
    // renderers carry that set as a second UV stream.
    var secondary = -1;
    if (sets.occlusion != null && sets.occlusion !== chosen) secondary = sets.occlusion;
    else if (sets.emissive != null && sets.emissive !== chosen) secondary = sets.emissive;
    var unsupported = 0;
    for (var slot in sets) {
      if (sets[slot] !== chosen && !((slot === "occlusion" || slot === "emissive") && sets[slot] === secondary)) unsupported++;
    }
    return { sets: sets, uvSet: chosen, secondary: secondary, mixed: unsupported > 0 };
  }

  function gltfExtractMaterial(gltf, materialIndex, binaryBuffer) {
    if (materialIndex == null || !gltf.materials || materialIndex >= gltf.materials.length) {
      return gltfDefaultPBRMaterial();
    }
    var mat = gltf.materials[materialIndex];
    var pbr = mat.pbrMetallicRoughness || {};
    var baseColorFactor = pbr.baseColorFactor || [1, 1, 1, 1];

    // glTF metallicRoughnessTexture packs metalness in the B channel and
    // roughness in the G channel. The PBR shader already samples these
    // channels separately, so we assign the same texture to both maps.
    var baseColorURL = gltfResolveTexture(gltf, pbr.baseColorTexture, binaryBuffer);
    var normalURL = gltfResolveTexture(gltf, mat.normalTexture, binaryBuffer);
    var metallicRoughnessURL = gltfResolveTexture(gltf, pbr.metallicRoughnessTexture, binaryBuffer);
    var occlusionURL = gltfResolveTexture(gltf, mat.occlusionTexture, binaryBuffer);
    var emissiveURL = gltfResolveTexture(gltf, mat.emissiveTexture, binaryBuffer);
    var specular = gltfExtension(mat, "KHR_materials_specular");
    var specularIntensityURL = specular ? gltfResolveTexture(gltf, specular.specularTexture, binaryBuffer) : "";
    var volume = gltfExtension(mat, "KHR_materials_volume");
    var thicknessURL = volume ? gltfResolveTexture(gltf, volume.thicknessTexture, binaryBuffer) : "";
    var specularColorURL = specular ? gltfResolveTexture(gltf, specular.specularColorTexture, binaryBuffer) : "";
    var clearcoatExt = gltfExtension(mat, "KHR_materials_clearcoat");
    var clearcoatURL = clearcoatExt ? gltfResolveTexture(gltf, clearcoatExt.clearcoatTexture, binaryBuffer) : "";
    var clearcoatRoughnessURL = clearcoatExt ? gltfResolveTexture(gltf, clearcoatExt.clearcoatRoughnessTexture, binaryBuffer) : "";
    var clearcoatNormalURL = clearcoatExt ? gltfResolveTexture(gltf, clearcoatExt.clearcoatNormalTexture, binaryBuffer) : "";
    var sheenExt = gltfExtension(mat, "KHR_materials_sheen");
    var sheenColorURL = sheenExt ? gltfResolveTexture(gltf, sheenExt.sheenColorTexture, binaryBuffer) : "";
    var sheenRoughnessURL = sheenExt ? gltfResolveTexture(gltf, sheenExt.sheenRoughnessTexture, binaryBuffer) : "";
    var transmissionExt = gltfExtension(mat, "KHR_materials_transmission");
    var transmissionURL = transmissionExt ? gltfResolveTexture(gltf, transmissionExt.transmissionTexture, binaryBuffer) : "";
    var iridescenceExt = gltfExtension(mat, "KHR_materials_iridescence");
    var iridescenceURL = iridescenceExt ? gltfResolveTexture(gltf, iridescenceExt.iridescenceTexture, binaryBuffer) : "";
    var iridescenceThicknessURL = iridescenceExt ? gltfResolveTexture(gltf, iridescenceExt.iridescenceThicknessTexture, binaryBuffer) : "";
    var anisotropyExt = gltfExtension(mat, "KHR_materials_anisotropy");
    var anisotropyURL = anisotropyExt ? gltfResolveTexture(gltf, anisotropyExt.anisotropyTexture, binaryBuffer) : "";

    // emissiveFactor is a linear RGB colour, not a scalar — a red-only
    // emissive on a blue albedo must glow red, never albedo-blue. Keep it as
    // a vec3 (record.emissiveColor) and carry the KHR_materials_emissive_strength
    // multiplier separately as record.emissive, so the shader computes
    // emission = emissiveColor * emissive * emissiveTexture(if any) and never
    // substitutes albedo for a missing emissive map.
    var emissiveColor = gltfColor3Property(mat.emissiveFactor, [0, 0, 0]);
    var emissiveStrength = 1;
    var emissiveExtension = gltfExtension(mat, "KHR_materials_emissive_strength");
    if (emissiveExtension) {
      emissiveStrength = gltfExtensionFactor(emissiveExtension, "emissiveStrength", 1, 0, 1000);
    }

    // normalTexture.scale and occlusionTexture.strength are core glTF
    // fields (not extensions), each defaulting to 1.0 per spec and applying
    // only when the matching map is present.
    var normalScale = mat.normalTexture && typeof mat.normalTexture.scale === "number" && isFinite(mat.normalTexture.scale)
      ? mat.normalTexture.scale
      : 1.0;
    var occlusionStrength = mat.occlusionTexture && typeof mat.occlusionTexture.strength === "number" && isFinite(mat.occlusionTexture.strength)
      ? Math.max(0, Math.min(1, mat.occlusionTexture.strength))
      : 1.0;

    var effectiveAlphaMode = mat.alphaMode || "OPAQUE";
    // OPAQUE (explicit or omitted) ignores baseColor alpha; BLEND, MASK and
    // unknown modes pass the authored factor through without validation.
    var effectiveOpacity = effectiveAlphaMode === "OPAQUE" ? 1 : baseColorFactor[3];

    // MASK-only alpha cutoff: a finite authored numeric >= 0 (including 0
    // and values above 1) is preserved; anything else — numeric strings,
    // negatives, non-finite, null — takes the glTF 0.5 default. There is no
    // numeric-string coercion in glTF, and OPAQUE/BLEND/omitted materials
    // never receive a cutoff even when their source material carries one.
    var alphaCutoff = 0.5;
    if (effectiveAlphaMode === "MASK" && typeof mat.alphaCutoff === "number" && Number.isFinite(mat.alphaCutoff) && mat.alphaCutoff >= 0) {
      alphaCutoff = mat.alphaCutoff;
    }

    var textureDescriptors = gltfMaterialTextureDescriptors(
      baseColorURL,
      normalURL,
      metallicRoughnessURL,
      metallicRoughnessURL,
      occlusionURL,
      emissiveURL,
      specularIntensityURL,
      specularColorURL
    );
    if (thicknessURL) Reflect.set(textureDescriptors, "thickness", gltfTextureDescriptor(thicknessURL, "data", "linear", "g"));
    if (clearcoatURL) Reflect.set(textureDescriptors, "clearcoat", gltfTextureDescriptor(clearcoatURL, "data", "linear", "r"));
    if (clearcoatRoughnessURL) Reflect.set(textureDescriptors, "clearcoatRoughness", gltfTextureDescriptor(clearcoatRoughnessURL, "data", "linear", "g"));
    if (clearcoatNormalURL) Reflect.set(textureDescriptors, "clearcoatNormal", gltfTextureDescriptor(clearcoatNormalURL, "normal", "linear", "rgb"));
    if (sheenColorURL) Reflect.set(textureDescriptors, "sheenColor", gltfTextureDescriptor(sheenColorURL, "albedo", "srgb", "rgb"));
    if (sheenRoughnessURL) Reflect.set(textureDescriptors, "sheenRoughness", gltfTextureDescriptor(sheenRoughnessURL, "data", "linear", "a"));
    if (transmissionURL) Reflect.set(textureDescriptors, "transmission", gltfTextureDescriptor(transmissionURL, "data", "linear", "r"));
    if (iridescenceURL) Reflect.set(textureDescriptors, "iridescence", gltfTextureDescriptor(iridescenceURL, "data", "linear", "r"));
    if (iridescenceThicknessURL) Reflect.set(textureDescriptors, "iridescenceThickness", gltfTextureDescriptor(iridescenceThicknessURL, "data", "linear", "g"));
    if (anisotropyURL) Reflect.set(textureDescriptors, "anisotropy", gltfTextureDescriptor(anisotropyURL, "data", "linear", "rg"));
    // glTF samplers default to REPEAT on both axes, including transformed UVs.
    var textureInfos = {
      thickness: volume && volume.thicknessTexture,
      baseColor: pbr.baseColorTexture, normal: mat.normalTexture,
      roughness: pbr.metallicRoughnessTexture, metalness: pbr.metallicRoughnessTexture,
      occlusion: mat.occlusionTexture, emissive: mat.emissiveTexture,
      specularIntensity: specular && specular.specularTexture,
      specularColor: specular && specular.specularColorTexture,
      clearcoat: clearcoatExt && clearcoatExt.clearcoatTexture,
      clearcoatRoughness: clearcoatExt && clearcoatExt.clearcoatRoughnessTexture,
      clearcoatNormal: clearcoatExt && clearcoatExt.clearcoatNormalTexture,
      sheenColor: sheenExt && sheenExt.sheenColorTexture,
      sheenRoughness: sheenExt && sheenExt.sheenRoughnessTexture,
      transmission: transmissionExt && transmissionExt.transmissionTexture,
      iridescence: iridescenceExt && iridescenceExt.iridescenceTexture,
      iridescenceThickness: iridescenceExt && iridescenceExt.iridescenceThicknessTexture,
      anisotropy: anisotropyExt && anisotropyExt.anisotropyTexture,
    };
    var perMapTransforms: any = {};
    for (var textureSlot of Object.keys(textureDescriptors)) {
      var textureInfo = Reflect.get(textureInfos, textureSlot);
      var texture = textureInfo && gltf.textures && gltf.textures[textureInfo.index];
      var sampler = texture && gltf.samplers && gltf.samplers[texture.sampler] || {};
      var descriptor = Reflect.get(textureDescriptors, textureSlot);
      descriptor.wrapS = [33071, 33648, 10497].indexOf(sampler.wrapS) >= 0 ? sampler.wrapS : 10497;
      descriptor.wrapT = [33071, 33648, 10497].indexOf(sampler.wrapT) >= 0 ? sampler.wrapT : 10497;
      var slotTF = gltfTextureTransformData(textureInfo);
      if (slotTF) {
        descriptor.uvTransform = slotTF;
        perMapTransforms[textureSlot] = slotTF;
      }
    }
    var record = {
      kind: "standard",
      color: gltfBaseColorToHex(baseColorFactor),
      // Both factors default to 1.0 per the glTF spec (pbrMetallicRoughness
      // omits either when the author wants the fully rough, fully metallic
      // default look — NOT the JS-truthy 0.0 this used to fall back to,
      // which silently turned every metal-less-authored asset into plastic).
      roughness: pbr.roughnessFactor != null ? pbr.roughnessFactor : 1.0,
      metalness: pbr.metallicFactor != null ? pbr.metallicFactor : 1.0,
      opacity: effectiveOpacity,
      emissive: emissiveStrength,
      emissiveColor: emissiveColor,
      texture: baseColorURL,
      normalMap: normalURL,
      normalScale: normalScale,
      roughnessMap: metallicRoughnessURL,
      metalnessMap: metallicRoughnessURL,
      occlusionMap: occlusionURL,
      occlusionStrength: occlusionStrength,
      emissiveMap: emissiveURL,
      alphaMode: effectiveAlphaMode,
      doubleSided: mat.doubleSided || false,
    };
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ if (effectiveAlphaMode === "MASK") {
      record.alphaCutoff = alphaCutoff;
    }
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ if (Object.keys(textureDescriptors).length) {
      record.textureDescriptors = textureDescriptors;
    }

    // KHR_materials_clearcoat -> clearcoat factor, roughness, and textures.
    var clearcoat = gltfExtension(mat, "KHR_materials_clearcoat");
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ if (clearcoat) {
      record.clearcoat = gltfExtensionFactor(clearcoat, "clearcoatFactor", 0, 0, 1);
      var recCC: any = record;
      recCC.clearcoatRoughness = gltfExtensionFactor(clearcoat, "clearcoatRoughnessFactor", 0, 0, 1);
      if (clearcoatURL) recCC.clearcoatMap = clearcoatURL;
      if (clearcoatRoughnessURL) recCC.clearcoatRoughnessMap = clearcoatRoughnessURL;
      if (clearcoatNormalURL) recCC.clearcoatNormalMap = clearcoatNormalURL;
      if (clearcoatExt && clearcoatExt.clearcoatNormalTexture && typeof clearcoatExt.clearcoatNormalTexture.scale === "number" && isFinite(clearcoatExt.clearcoatNormalTexture.scale)) {
        recCC.clearcoatNormalScale = clearcoatExt.clearcoatNormalTexture.scale;
      } else if (clearcoatNormalURL) {
        recCC.clearcoatNormalScale = 1.0;
      }
    }

    // KHR_materials_sheen: preserve peak scalar `sheen` plus full color/roughness/maps.
    var sheen = gltfExtension(mat, "KHR_materials_sheen");
    if (sheen) {
      /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ var sheenColor = sheen.sheenColorFactor;
      record.sheen = Array.isArray(sheenColor) && sheenColor.length >= 3
        ? Math.max(0, Math.min(1, Math.max(
            Number(sheenColor[0]) || 0,
            Number(sheenColor[1]) || 0,
            Number(sheenColor[2]) || 0)))
        : 0;
      var recSh: any = record;
      recSh.sheenColor = gltfColor3Property(sheenColor, [0, 0, 0]);
      recSh.sheenRoughness = gltfExtensionFactor(sheen, "sheenRoughnessFactor", 0, 0, 1);
      if (sheenColorURL) recSh.sheenColorMap = sheenColorURL;
      if (sheenRoughnessURL) recSh.sheenRoughnessMap = sheenRoughnessURL;
    }

    // KHR_materials_transmission -> factor + transmissionMap.
    var transmission = gltfExtension(mat, "KHR_materials_transmission");
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ if (transmission) {
      record.transmission = gltfExtensionFactor(transmission, "transmissionFactor", 0, 0, 1);
      if (transmissionURL) (record as any).transmissionMap = transmissionURL;
    }

    // KHR_materials_volume: thicknessFactor times linear texture green.
    if (volume) {
      Object.assign(record, {
        thickness: Math.max(0, Number.isFinite(volume.thicknessFactor) ? volume.thicknessFactor : 0),
        thicknessMap: thicknessURL,
        attenuationDistance: Math.max(0, Number.isFinite(volume.attenuationDistance) ? volume.attenuationDistance : 0),
        attenuationColor: Array.isArray(volume.attenuationColor) ? volume.attenuationColor.slice(0, 3) : [1, 1, 1],
      });
    }

    // KHR_materials_iridescence -> factor, IOR, thickness range, and maps.
    var iridescence = gltfExtension(mat, "KHR_materials_iridescence");
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ if (iridescence) {
      record.iridescence = gltfExtensionFactor(iridescence, "iridescenceFactor", 0, 0, 1);
      var recIr: any = record;
      var irAny: any = iridescence;
      recIr.iridescenceIOR = typeof irAny.iridescenceIor === "number" && isFinite(irAny.iridescenceIor) && irAny.iridescenceIor > 0 ? irAny.iridescenceIor : 1.3;
      recIr.iridescenceThicknessMin = typeof irAny.iridescenceThicknessMinimum === "number" && isFinite(irAny.iridescenceThicknessMinimum) && irAny.iridescenceThicknessMinimum >= 0 ? irAny.iridescenceThicknessMinimum : 100;
      recIr.iridescenceThicknessMax = typeof irAny.iridescenceThicknessMaximum === "number" && isFinite(irAny.iridescenceThicknessMaximum) && irAny.iridescenceThicknessMaximum >= 0 ? irAny.iridescenceThicknessMaximum : 400;
      if (iridescenceURL) recIr.iridescenceMap = iridescenceURL;
      if (iridescenceThicknessURL) recIr.iridescenceThicknessMap = iridescenceThicknessURL;
    }

    // KHR_materials_anisotropy: keep projected signed `anisotropy` plus strength, rotation, and map.
    var anisotropy = gltfExtension(mat, "KHR_materials_anisotropy");
    if (anisotropy) {
      var strength = gltfExtensionFactor(anisotropy, "anisotropyStrength", 0, 0, 1);
      /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ var rotation = Number(anisotropy.anisotropyRotation) || 0;
      record.anisotropy = Math.max(-1, Math.min(1, strength * Math.cos(2 * rotation)));
      var recAn: any = record;
      recAn.anisotropyStrength = strength;
      recAn.anisotropyRotation = rotation;
      if (anisotropyURL) recAn.anisotropyMap = anisotropyURL;
    }

    // KHR_materials_dispersion -> dispersion scalar (>= 0).
    var dispersionExt: any = gltfExtension(mat, "KHR_materials_dispersion");
    if (dispersionExt) {
      var dispVal = typeof dispersionExt.dispersion === "number" && isFinite(dispersionExt.dispersion) && dispersionExt.dispersion >= 0 ? dispersionExt.dispersion : 0;
      (record as any).dispersion = dispVal;
    }

    // KHR_materials_specular -> StandardMaterial.specularIntensity and
    // .specularColor. The intensity is the [0, 1] specular strength and the
    // colour is the linear-space F0 tint; both import straight through with
    // the spec defaults when missing or malformed. The texture inputs resolve
    // through the shared descriptor path above — intensity samples the alpha
    // channel in linear space, the colour is sRGB RGB — but the extension
    // is on GLTF_SUPPORTED_EXTENSIONS because the loader maps it.
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ if (specular) {
      /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ record.specularIntensity = gltfExtensionStrictFactor(specular, "specularFactor", 1, 0, 1);
      record.specularColor = gltfExtensionColor3(specular, "specularColorFactor") || [1, 1, 1];
    }

    // KHR_materials_ior records the index of refraction. Spec contract:
    // finite ior >= 1 is valid with no upper clamp, an explicit 0 is the
    // glTF compatibility mode that pins the dielectric Fresnel to 1, and
    // everything else — missing, null, non-finite, negative or 0<ior<1 —
    // defaults safely to 1.5 (F0 0.04). The PBR shaders turn this into the
    // normal-incidence dielectric Fresnel and blend it with metallic albedo.
    // Kept self-contained: the standalone loader must not depend on the
    // scene material helpers.
    var ior = gltfExtension(mat, "KHR_materials_ior");
    if (ior) {
      var iorValue = typeof ior.ior === "number" ? ior.ior : NaN;
      /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ if (iorValue === 0) {
        record.ior = 0;
      /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ } else if (Number.isFinite(iorValue) && iorValue >= 1) {
        record.ior = iorValue;
      /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ } else {
        record.ior = 1.5;
      }
    }

    // KHR_materials_unlit switches to the flat shading path. Both the WebGL and
    // the WebGPU renderers read material.unlit already.
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ if (gltfExtension(mat, "KHR_materials_unlit")) {
      record.unlit = true;
    }

    // KHR_texture_transform on the base colour texture. Record the matrix so
    // gltfExtractMeshNode can bake it into the UV buffer.
    var uvMatrix = gltfTextureTransformMatrix(pbr.baseColorTexture);
    // A normal map may tile at its own scale (a detail map) while base colour
    // spans the mesh. Baking covers one transform, so carry a pure scale on
    // the normal texture to the shaders as normalUVScale.
    var normalTransform = !uvMatrix && gltfExtension(mat.normalTexture, "KHR_texture_transform");
    /* @ts-expect-error TS2551 -- this object literal grows fields after construction */ if (normalTransform && Array.isArray(normalTransform.scale)) {
      record.normalUVScale = [0, 1].map(function(axis) {
        var value = normalTransform.scale[axis];
        return typeof value === "number" && Number.isFinite(value) ? value : 1;
      });
    }
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ if (uvMatrix) {
      record.uvTransform = uvMatrix;
    }

    var uvInfo = gltfResolveUVSet(mat);
    var recordUV: any = record;
    recordUV.uvSet = uvInfo.uvSet;
    recordUV.texCoords = uvInfo.sets;
    if (Object.keys(perMapTransforms).length) {
      recordUV.textureTransforms = perMapTransforms;
    }
    if (uvInfo.secondary >= 0) {
      recordUV.uvSet1 = uvInfo.secondary;
      recordUV.occlusionTexCoord = uvInfo.sets.occlusion === uvInfo.secondary ? 1 : 0;
      recordUV.emissiveTexCoord = uvInfo.sets.emissive === uvInfo.secondary ? 1 : 0;
    }
    if (uvInfo.mixed && !mat.__gosxUVWarned) {
      Object.defineProperty(mat, "__gosxUVWarned", { value: true, enumerable: false });
      console.warn("[gosx] glTF material " + JSON.stringify(mat.name || String(materialIndex)) + " reads maps from different UV sets (" + JSON.stringify(uvInfo.sets) + "); maps other than occlusion and emissive sample TEXCOORD_" + uvInfo.uvSet + ". Give them one set.");
    }

    return record;
  }

  // ---------------------------------------------------------------------------
  // Mesh node extraction — produces objects for the scene asset
  // ---------------------------------------------------------------------------

  // Synthesized primitive id: an authored mesh name wins over the positional
  // "mesh-<index>" form, and idSuffix marks instanced copies.
  function gltfPrimitiveID(mesh, meshIndex, channel, p, suffix) {
    return (mesh.name || ("mesh-" + meshIndex)) + "-" + channel + "-" + p + suffix;
  }

  // Shared alpha-pass gate: BLEND or sub-unit opacity renders in the alpha
  // pass, except MASK. MASK belongs to opaque/depth-writing routing and
  // carries the authored alphaCutoff into the color renderers' coverage
  // discard. Cutout-shadow rendering remains a separate capability. One
  // predicate backs the points/lines blendMode strings and the mesh
  // renderPass so the three sites cannot drift apart.
  function gltfIsAlphaMaterial(material) {
    if (material.alphaMode === "MASK") {
      return false;
    }
    return material.alphaMode === "BLEND" || material.opacity < 0.999;
  }

  // Once-per-load reachability scan: which meshes are referenced by more than
  // one node in the selected scene. Reused meshes need per-node synthesized-id
  // disambiguation; single-use meshes keep their legacy ids untouched.
  function gltfCountMeshUses(gltf, nodeIndex, counts, visited) {
    if (visited[nodeIndex]) {
      return;
    }
    visited[nodeIndex] = true;
    var node = gltf.nodes && gltf.nodes[nodeIndex];
    if (!node) {
      return;
    }
    if (node.mesh != null) {
      counts[node.mesh] = (counts[node.mesh] || 0) + 1;
    }
    var children = node.children || [];
    for (var i = 0; i < children.length; i++) {
      gltfCountMeshUses(gltf, children[i], counts, visited);
    }
  }

  function gltfSharedMeshMap(gltf, scene) {
    var counts = {};
    var visited = {};
    if (scene && scene.nodes) {
      for (var i = 0; i < scene.nodes.length; i++) {
        gltfCountMeshUses(gltf, scene.nodes[i], counts, visited);
      }
    }
    var shared = {};
    for (var meshIndex in counts) {
      if (counts[meshIndex] > 1) {
        shared[meshIndex] = true;
      }
    }
    return shared;
  }

  // Node-identity suffix appended only when the node's mesh is reused by
  // multiple reachable nodes; empty otherwise.
  function gltfNodeSuffix(sharedMeshes, nodeIndex) {
    return sharedMeshes ? "-n" + nodeIndex : "";
  }

  // Read POSITION, transform it by the node matrix, and report vertex count.
  // Returns null when the attribute or its values are too short to draw.
  function gltfTransformedPositions(gltf, primitive, binaryBuffer, worldTransform, minValues) {
    var record = gltfReadPrimitiveAttribute(gltf, primitive, ["POSITION"], binaryBuffer);
    if (!record || !record.values || record.values.length < minValues) {
      return null;
    }
    var transformed = gltfTransformPositions(record.values, worldTransform);
    return { positions: transformed, count: Math.floor(transformed.length / 3) };
  }

  function gltfIndexedPointOrder(gltf: unknown, primitive: { indices?: number | null }, binaryBuffer: unknown, vertexCount: number): number[] | null {
    if (primitive.indices == null) {
      return null;
    }
    var indices = gltfReadAccessor(gltf, primitive.indices, binaryBuffer);
    var order: number[] = [];
    for (var i = 0; i < indices.length; i++) {
      var idx = Math.floor(indices[i]);
      if (idx >= 0 && idx < vertexCount) {
        order.push(idx);
      }
    }
    return order;
  }

  function gltfGatherPointStream(values: ArrayLike<number>, order: ArrayLike<number>, componentCount: number): Float32Array<ArrayBuffer> {
    var gathered = new Float32Array(order.length * componentCount);
    for (var i = 0; i < order.length; i++) {
      var src = order[i] * componentCount;
      for (var c = 0; c < componentCount; c++) {
        gathered[i * componentCount + c] = values[src + c];
      }
    }
    return gathered;
  }

  function gltfExtractMeshNode(gltf, meshIndex, binaryBuffer, worldTransform, result, skinIndex, node, idSuffix, nodeIndex, instanceMatrix, animateTRSFlag, instanceBatch?: any) {
    var mesh = gltf.meshes[meshIndex];
    if (!mesh) {
      return;
    }
    var suffix = idSuffix || "";
    var animateMorph = gltfRetainMorphs || (nodeIndex != null && gltfNodeHasWeightAnimation(gltf, nodeIndex));
    var animateTRS = animateTRSFlag === true;

    var skin = skinIndex != null && result.skins ? result.skins[skinIndex] : null;
    var isSkinned = !!skin;

    for (var p = 0; p < mesh.primitives.length; p++) {
      var primitive = mesh.primitives[p];
      gltfRejectCompressedPrimitive(primitive);
      var mode = primitive.mode != null ? primitive.mode : 4;
      var material = gltfExtractMaterial(gltf, primitive.material, binaryBuffer);
      var blobKeeper = gltfBlobURLKeepers.get(gltf);
      if (blobKeeper && material && typeof material === "object") Reflect.set(material, GLTF_BLOB_URL_KEEPER, blobKeeper);
      var extras = gltfCollectScene3DExtras(node, mesh, primitive);

      if (mode === 0) {
        var pointStream = gltfTransformedPositions(gltf, primitive, binaryBuffer, worldTransform, 3);
        if (!pointStream) {
          continue;
        }
        var pointPositions = pointStream.positions;
        var pointCount = pointStream.count;
        var pointOrder = gltfIndexedPointOrder(gltf, primitive, binaryBuffer, pointCount);
        var pointColors = gltfPointColorBuffer(gltf, primitive, binaryBuffer, pointCount);
        var pointSizes = gltfPointSizeBuffer(gltf, primitive, binaryBuffer, pointCount);
        if (pointOrder) {
          pointPositions = gltfGatherPointStream(pointPositions, pointOrder, 3);
          if (pointColors) {
            pointColors = gltfGatherPointStream(pointColors, pointOrder, 4);
          }
          if (pointSizes) {
            pointSizes = gltfGatherPointStream(pointSizes, pointOrder, 1);
          }
          pointCount = pointOrder.length;
        }
        var pointID = gltfPrimitiveID(mesh, meshIndex, "points", p, suffix);
        var pointEntry = {
          id: pointID,
          count: pointCount,
          positions: pointPositions,
          sizes: pointSizes || [],
          colors: pointColors || [],
          color: material.color || "#ffffff",
          size: 1,
          opacity: material.opacity != null ? material.opacity : 1,
          blendMode: gltfIsAlphaMaterial(material) ? "alpha" : "",
          depthWrite: material.alphaMode !== "BLEND",
          attenuation: false,
        /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ };
        pointEntry._cachedPos = pointPositions;
        /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ if (pointSizes) {
          pointEntry._cachedSizes = pointSizes;
        }
        /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ if (pointColors) {
          pointEntry._cachedColors = pointColors;
        }
        if (animateTRS) {
          // Retain pristine primitive-local positions so rigid playback can
          // re-transform every frame; the baked stream above remains the
          // authored-pose initial value.
          var pointLocal = gltfReadPrimitiveAttribute(gltf, primitive, ["POSITION"], binaryBuffer);
          /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ if (pointLocal && pointLocal.values && pointLocal.values.length >= 3) {
            pointEntry._nodeAnim = {
              nodeIndex: nodeIndex,
              instanceMatrix: instanceMatrix ? gltfCopyMat4(instanceMatrix) : null,
              nodeMatrix: gltfCopyMat4(worldTransform),
              basePositions: pointOrder ? gltfGatherPointStream(pointLocal.values, pointOrder, 3) : new Float32Array(pointLocal.values),
            };
          }
        }
        gltfApplyScene3DExtras(pointEntry, extras, GLTF_POINT_EXTRA_KEYS);
        result.points.push(pointEntry);
        continue;
      }

      if (mode === 1 || mode === 2 || mode === 3) {
        var lineStream = gltfTransformedPositions(gltf, primitive, binaryBuffer, worldTransform, 6);
        if (!lineStream) {
          continue;
        }
        var linePositions = lineStream.positions;
        var lineCount = lineStream.count;
        var lineIndices = primitive.indices != null
          ? gltfReadAccessor(gltf, primitive.indices, binaryBuffer)
          : null;
        var lineID = gltfPrimitiveID(mesh, meshIndex, "lines", p, suffix);
        var lineObject = {
          id: lineID,
          kind: "lines",
          points: gltfPositionsToLinePoints(linePositions),
          lineSegments: gltfLineSegments(mode, lineCount, lineIndices),
          material: material,
          color: material.color || "#cccccc",
          opacity: material.opacity != null ? material.opacity : 1,
          blendMode: gltfIsAlphaMaterial(material) ? "alpha" : "",
        };
        if (animateTRS) {
          // Same pristine-local retention for line/strip/loop primitives;
          // lineSegments index into the per-frame rebuilt points array and
          // stay valid because the vertex count never changes.
          var lineLocal = gltfReadPrimitiveAttribute(gltf, primitive, ["POSITION"], binaryBuffer);
          /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ if (lineLocal && lineLocal.values && lineLocal.values.length >= 6) {
            lineObject._nodeAnim = {
              nodeIndex: nodeIndex,
              instanceMatrix: instanceMatrix ? gltfCopyMat4(instanceMatrix) : null,
              nodeMatrix: gltfCopyMat4(worldTransform),
              basePositions: new Float32Array(lineLocal.values),
            };
          }
        }
        gltfApplyScene3DExtras(lineObject, extras, GLTF_OBJECT_EXTRA_KEYS);
        result.objects.push(lineObject);
        result.materials.push(material);
        continue;
      }

      // Handle TRIANGLES (4), TRIANGLE_STRIP (5), and TRIANGLE_FAN (6) for
      // mesh objects; strip/fan are flattened to triangles during extraction.
      if (mode !== 4 && mode !== 5 && mode !== 6) {
        continue;
      }

      // Resolve authored morph weights BEFORE primitive extraction: a node
      // instantiating this mesh overrides the mesh's own defaults wholesale
      // (glTF 2.0); entries beyond the authored list stay at zero and missing
      // entries read as zero. The fold itself happens inside extraction, on
      // primitive-local streams, before any transform or skinning. The weight
      // list is consumed there immediately — no morph metadata ever rides on
      // the extracted object.
      var authoredWeights = node && Array.isArray(node.weights)
        ? node.weights
        /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ : mesh.weights;
      var geometry = gltfExtractMeshPrimitive(gltf, primitive, binaryBuffer, material.uvTransform, authoredWeights, animateMorph, nodeIndex, node, material.uvSet, material.uvSet1);
      if (!geometry.uvs1) {
        // The material names a second UV set but this primitive carries none.
        delete (material as any).occlusionTexCoord;
        delete (material as any).emissiveTexCoord;
      }
      var vertCount = geometry.count;
      var primitiveSkinned = isSkinned && geometry.joints && geometry.weights;

      var objectPositions;
      var objectNormals;
      var objectTangents;
      // Pristine primitive-local streams for rigid playback. The transform
      // below replaces geometry.uvs/colors/indices with reflection-corrected
      // copies; retaining the originals here keeps playback from applying
      // that correction a second time.
      var animBaseUVs = geometry.uvs;
      var animBaseColors = geometry.colors;
      var animBaseIndices = geometry.indices;

      if (primitiveSkinned) {
        objectPositions = new Float32Array(geometry.positions);
        objectNormals = new Float32Array(geometry.normals);
        objectTangents = new Float32Array(geometry.tangents);
      } else {
        var transformed = gltfTransformMorphedStreams(geometry, worldTransform);
        objectPositions = transformed.positions;
        objectNormals = transformed.normals;
        objectTangents = transformed.tangents;
        geometry.uvs = transformed.uvs;
        geometry.uvs1 = transformed.uvs1;
        geometry.colors = transformed.colors;
        if (transformed.indices) geometry.indices = transformed.indices;
      }

      // Determine render pass from material alpha mode.
      var renderPass = gltfIsAlphaMaterial(material) ? "alpha" : "opaque";

      var objectID = gltfPrimitiveID(mesh, meshIndex, "prim", p, suffix);

      var vertices: any = {
        positions: objectPositions,
        normals: objectNormals,
        uvs: geometry.uvs,
        tangents: objectTangents,
        count: vertCount,
      };
      if (geometry.uvs1) {
        vertices.uvs1 = geometry.uvs1;
      }
      if (geometry.colors) {
        vertices.colors = geometry.colors;
      }
      if (geometry.indices) {
        vertices.indices = geometry.indices;
      }

      var object: any = {
        id: objectID,
        kind: "gltf-mesh",
        // glTF triangle primitives are solid even without a base-color map.
        // The generic Scene3D object fallback is historically wireframe;
        // letting it decide here changes untextured PBR assets into cages.
        // Authored GoSX extras below can still explicitly opt into wireframe.
        wireframe: false,
        vertices: vertices,
        material: material,
        transform: worldTransform,
        renderPass: renderPass, blendMode: renderPass, depthWrite: renderPass === "opaque",
        doubleSided: material.doubleSided,
      };
      if (instanceBatch) {
        object.instanced = true;
        object.isInstanced = true;
        object.instanceCount = instanceBatch.count;
        object.transforms = instanceBatch.matrices;
        object.instanceMatrices = instanceBatch.matrices;
        if (instanceBatch.colors) object.instanceColors = instanceBatch.colors;
        if (Array.isArray(result.instancedMeshes)) {
          result.instancedMeshes.push({
            id: objectID,
            meshIndex: meshIndex,
            primitiveIndex: p,
            nodeIndex: nodeIndex,
            nodeName: node && node.name ? node.name : "",
            instanceCount: instanceBatch.count,
            transforms: instanceBatch.matrices,
            instanceMatrices: instanceBatch.matrices,
            instanceColors: instanceBatch.colors || null,
            vertices: vertices,
            material: material,
            renderPass: renderPass,
            doubleSided: material.doubleSided,
          });
        }
      }

      if (primitiveSkinned) {
        vertices.joints = geometry.joints;
        vertices.weights = geometry.weights;
        object.skinIndex = skinIndex;
        object.skin = skin;
      }

      if (geometry.morphMeta) {
        geometry.morphMeta.targetNames = gltfMorphTargetNames(mesh, primitive);
        geometry.morphMeta.instanced = suffix.indexOf("-inst-") === 0;
        if (geometry.morphMeta.instanced && instanceMatrix) {
          (geometry.morphMeta as any).instanceMatrix = gltfCopyMat4(instanceMatrix);
        }
        object._morphAnim = geometry.morphMeta;
      } else if (!primitiveSkinned && animateTRS) {
        object._nodeAnim = {
          nodeIndex: nodeIndex,
          instanced: suffix.indexOf("-inst-") === 0,
          instanceMatrix: instanceMatrix ? gltfCopyMat4(instanceMatrix) : null,
          nodeMatrix: gltfCopyMat4(worldTransform),
          vertexCount: vertCount,
          basePositions: new Float32Array(geometry.positions),
          baseNormals: new Float32Array(geometry.normals),
          baseTangents: new Float32Array(geometry.tangents),
          baseUVs: new Float32Array(animBaseUVs),
          baseIndices: animBaseIndices ? new Uint32Array(animBaseIndices) : null,
          baseColors: animBaseColors ? new Float32Array(animBaseColors) : null,
        };
      }

      gltfApplyScene3DExtras(object, extras, GLTF_OBJECT_EXTRA_KEYS);
      result.objects.push(object);

      result.materials.push(material);
    }
  }

  // ---------------------------------------------------------------------------
  // Node hierarchy traversal
  // ---------------------------------------------------------------------------

  // EXT_mesh_gpu_instancing lists per-instance transforms in accessors on the
  // node. Return one 4x4 matrix per instance, in the node's own space. A loader
  // that ignores the extension draws one instance instead of every instance, so
  // reading it is a correctness fix, not an optimization.
  function gltfInstanceData(gltf: any, node: any, binaryBuffer: any) {
    var instancing = gltfExtension(node, "EXT_mesh_gpu_instancing");
    var attributes = instancing && instancing.attributes;
    if (!attributes) return null;
    function stream(name: string) {
      return attributes[name] != null ? gltfReadAccessor(gltf, attributes[name], binaryBuffer) : null;
    }
    var t = stream("TRANSLATION"), r = stream("ROTATION"), s = stream("SCALE");
    var count = Math.max(t ? Math.floor(t.length / 3) : 0, r ? Math.floor(r.length / 4) : 0, s ? Math.floor(s.length / 3) : 0);
    if (!count) return null;
    var matrices = [];
    for (var i = 0; i < count; i++) {
      matrices.push(sceneTRSToMat4(
        t ? [t[i * 3], t[i * 3 + 1], t[i * 3 + 2]] : [0, 0, 0],
        r ? [r[i * 4], r[i * 4 + 1], r[i * 4 + 2], r[i * 4 + 3]] : [0, 0, 0, 1],
        s ? [s[i * 3], s[i * 3 + 1], s[i * 3 + 2]] : [1, 1, 1]
      ));
    }
    var colAttrName = attributes._COLOR_0 != null ? "_COLOR_0" : attributes.COLOR_0 != null ? "COLOR_0" : null;
    var colors = colAttrName ? gltfNormalizeColorAttribute({ accessor: gltf.accessors[attributes[colAttrName]], values: stream(colAttrName) }) : null;
    return { matrices: matrices, colors: colors, count: count };
  }

  function gltfMeshPrimitivesAllTriangles(gltf: any, meshIndex: number): boolean {
    var mesh = gltf.meshes && gltf.meshes[meshIndex];
    if (!mesh || !Array.isArray(mesh.primitives) || !mesh.primitives.length) return false;
    for (var p = 0; p < mesh.primitives.length; p++) {
      var mode = mesh.primitives[p].mode != null ? mesh.primitives[p].mode : 4;
      if (mode !== 4 && mode !== 5 && mode !== 6) return false;
    }
    return true;
  }

  function gltfInstanceTransforms(gltf, node, binaryBuffer) {
    var data = gltfInstanceData(gltf, node, binaryBuffer);
    return data ? data.matrices : null;
  }

  // KHR_lights_punctual: the document declares lights under
  // extensions.KHR_lights_punctual.lights; a node references one through
  // extensions.KHR_lights_punctual.light. A glTF light shines down its node's
  // -Z axis. The scene light takes world position and direction from the node
  // world matrix. Intensity converts from lux or candela (see below).
  function gltfLightHex(color: any) {
    var rgb = Array.isArray(color) && color.length >= 3 ? color : [1, 1, 1];
    var out = "#";
    for (var i = 0; i < 3; i++) {
      var v = Number(rgb[i]);
      var byte = Math.round(Math.max(0, Math.min(1, isFinite(v) ? v : 1)) * 255);
      out += (byte < 16 ? "0" : "") + byte.toString(16);
    }
    return out;
  }

  function gltfExtractNodeLight(gltf: any, node: any, nodeIndex: any, worldTransform: any, result: any) {
    var ref = gltfExtension(node, "KHR_lights_punctual");
    var doc = gltfExtension(gltf, "KHR_lights_punctual");
    if (!ref || !doc || !Array.isArray(doc.lights) || ref.light == null) {
      return;
    }
    var def = doc.lights[ref.light];
    if (!def || typeof def !== "object") {
      return;
    }
    var type = def.type;
    if (type !== "directional" && type !== "point" && type !== "spot") {
      return;
    }
    var dir = gltfTransformDirection(worldTransform, 0, 0, -1);
    var len = Math.sqrt(dir.x * dir.x + dir.y * dir.y + dir.z * dir.z) || 1;
    var pos = gltfTransformPoint(worldTransform, 0, 0, 0);
    // glTF intensity is photometric: lux (lm/m2) for directional, candela
    // (lm/sr) for point and spot. Dividing by 683 lm/W gives W/m2 and W/sr, and
    // a point light of I W/sr lights a surface 1 m away like a sun of I W/m2.
    // The scene intensity scale is that W/m2 value. The default intensity is 1
    // in glTF, so an unset intensity stays at 1/683 of a unit, as authored.
    // extras.gosxIntensityScale multiplies the result for lights that read dark.
    var rawIntensity = def.intensity != null && isFinite(Number(def.intensity)) ? Number(def.intensity) : 1;
    var scale = Number(def.extras && def.extras.gosxIntensityScale);
    if (!(scale > 0) || !isFinite(scale)) scale = 1;
    var intensity = rawIntensity / 683 * scale;
    var light: any = {
      id: "gltf-light-" + (def.name || ref.light) + "-n" + nodeIndex,
      kind: type,
      color: gltfLightHex(def.color),
      intensity: intensity,
    };
    if (type === "directional" || type === "spot") {
      light.directionX = dir.x / len;
      light.directionY = dir.y / len;
      light.directionZ = dir.z / len;
    }
    if (type !== "directional") {
      light.x = pos.x;
      light.y = pos.y;
      light.z = pos.z;
      // glTF range 0/absent means unbounded; the scene reads 0 the same way.
      light.range = def.range != null && isFinite(Number(def.range)) && Number(def.range) > 0 ? Number(def.range) : 0;
      light.decay = 2;
    }
    if (type === "spot") {
      var spot = def.spot || {};
      var outer = spot.outerConeAngle != null && isFinite(Number(spot.outerConeAngle)) ? Number(spot.outerConeAngle) : Math.PI / 4;
      var inner = spot.innerConeAngle != null && isFinite(Number(spot.innerConeAngle)) ? Number(spot.innerConeAngle) : 0;
      outer = Math.max(0.001, Math.min(Math.PI / 2, outer));
      inner = Math.max(0, Math.min(outer, inner));
      light.angle = outer;
      // The scene cone fades from cos(angle * (1 - penumbra)) to cos(angle).
      light.penumbra = 1 - inner / outer;
    }
    result.lights.push(light);
  }

  function gltfWalkNode(gltf, nodeIndex, binaryBuffer, parentTransform, result, animatedTRS, inheritedAnimated, sharedMeshes) {
    var node = gltf.nodes[nodeIndex];
    if (!node) {
      return;
    }

    // A node is rigid-animated when it carries a direct TRS channel or any
    // ancestor does; the flag rides the walk so a static child under an
    // animated parent retains pristine inputs without a per-primitive scan.
    var animated = inheritedAnimated === true
      || Boolean(animatedTRS && animatedTRS.has(nodeIndex));
    var localTransform = gltfNodeTransform(node);
    var worldTransform = sceneMat4Multiply(parentTransform, localTransform);

    if (node.mesh != null) {
      var skin = node.skin != null ? node.skin : null;
      var nodeSuffix = gltfNodeSuffix(sharedMeshes && sharedMeshes[node.mesh], nodeIndex);
      var instData = gltfInstanceData(gltf, node, binaryBuffer);
      if (instData) {
        var animateMorphNode = gltfRetainMorphs || gltfNodeHasWeightAnimation(gltf, nodeIndex);
        if (skin == null && !animated && !animateMorphNode && gltfMeshPrimitivesAllTriangles(gltf, node.mesh)) {
          var packed = new Float32Array(instData.count * 16);
          for (var n = 0; n < instData.count; n++) {
            packed.set(sceneMat4Multiply(worldTransform, instData.matrices[n]), n * 16);
          }
          gltfExtractMeshNode(
            gltf,
            node.mesh,
            binaryBuffer,
            new Float32Array(SCENE_IDENTITY_MAT4),
            result,
            null,
            node,
            nodeSuffix,
            nodeIndex,
            null,
            false,
            { matrices: packed, colors: instData.colors, count: instData.count }
          );
        } else {
          for (var n = 0; n < instData.matrices.length; n++) {
            gltfExtractMeshNode(
              gltf,
              node.mesh,
              binaryBuffer,
              sceneMat4Multiply(worldTransform, instData.matrices[n]),
              result,
              skin,
              node,
              "-inst-" + n + nodeSuffix,
              nodeIndex,
              instData.matrices[n],
              animated
            );
          }
        }
      } else {
        gltfExtractMeshNode(gltf, node.mesh, binaryBuffer, worldTransform, result, skin, node, nodeSuffix, nodeIndex, null, animated);
      }
    }

    gltfExtractNodeLight(gltf, node, nodeIndex, worldTransform, result);

    var children = node.children || [];
    for (var i = 0; i < children.length; i++) {
      gltfWalkNode(gltf, children[i], binaryBuffer, worldTransform, result, animatedTRS, animated, sharedMeshes);
    }
  }

  // ---------------------------------------------------------------------------
  // Animation extraction
  // ---------------------------------------------------------------------------

  function gltfExtractAnimations(gltf, binaryBuffer) {
    if (!gltf.animations || !gltf.animations.length) {
      return [];
    }
    var animations = [];
    for (var a = 0; a < gltf.animations.length; a++) {
      var anim = gltf.animations[a];
      var channels = [];
      var maxTime = 0;

      for (var c = 0; c < anim.channels.length; c++) {
        var ch = anim.channels[c];
        var sampler = anim.samplers[ch.sampler];
        var times = gltfReadAccessor(gltf, sampler.input, binaryBuffer);
        var values = gltfReadAccessor(gltf, sampler.output, binaryBuffer);

        if (times.length > 0) {
          var lastTime = times[times.length - 1];
          if (lastTime > maxTime) {
            maxTime = lastTime;
          }
        }

        // Component count per keyframe. Translation and scale carry 3, rotation
        // carries 4, and a morph "weights" channel carries one value per morph
        // target. The mixer reads this instead of guessing from the property
        // name, so a weights channel interpolates at its true width.
        var componentCount = times.length > 0 ? Math.max(1, Math.floor(values.length / (times.length * (sampler.interpolation === "CUBICSPLINE" ? 3 : 1)))) : 3;

        channels.push({
          targetID: ch.target.node,
          targetNode: ch.target.node,
          property: ch.target.path,
          componentCount: componentCount,
          interpolation: sampler.interpolation || "LINEAR",
          times: times instanceof Float32Array ? times : new Float32Array(times),
          values: values instanceof Float32Array ? values : new Float32Array(values),
        });
      }

      animations.push({
        name: anim.name || "",
        channels: channels,
        duration: maxTime,
      });
    }
    return animations;
  }

  // ---------------------------------------------------------------------------
  // Skin extraction (stored for downstream skeletal animation)
  // ---------------------------------------------------------------------------

  var GLTF_MAX_SKIN_JOINTS = 256;

  function gltfExtractSkin(gltf, skinIndex, binaryBuffer) {
    if (skinIndex == null || !gltf.skins || skinIndex >= gltf.skins.length) {
      return null;
    }
    var skin = gltf.skins[skinIndex];
    var joints = Array.isArray(skin.joints) ? skin.joints.slice() : [];
    if (joints.length > GLTF_MAX_SKIN_JOINTS) {
      throw new Error("[gosx] glTF skin " + JSON.stringify(skin.name || String(skinIndex)) + " has " + joints.length + " joints; the maximum supported is " + GLTF_MAX_SKIN_JOINTS + ". Split the rig or reduce the bone count in the export.");
    }
    var ibm = skin.inverseBindMatrices != null
      ? new Float32Array(gltfReadAccessor(gltf, skin.inverseBindMatrices, binaryBuffer))
      : null;
    if (!ibm || ibm.length < joints.length * 16) {
      ibm = new Float32Array(joints.length * 16);
      for (var i = 0; i < joints.length; i++) {
        ibm[i * 16] = 1;
        ibm[i * 16 + 5] = 1;
        ibm[i * 16 + 10] = 1;
        ibm[i * 16 + 15] = 1;
      }
    }
    return {
      index: skinIndex,
      name: skin.name || "",
      joints: joints,
      inverseBindMatrices: ibm,
      skeleton: skin.skeleton != null ? skin.skeleton : null,
    };
  }

  // ---------------------------------------------------------------------------
  // Full scene extraction
  // ---------------------------------------------------------------------------

  // Extensions this loader reads. KHR_materials_* map onto StandardMaterial
  // fields the PBR shaders already consume. KHR_texture_transform bakes into
  // the UV buffer. Everything absent from this list is ignored, and the
  // compression extensions raise a named error at the point of use. A file
  // that requires an extension absent from this list fails to load.
  var GLTF_SUPPORTED_EXTENSIONS = [
    // A quantized accessor is an ordinary accessor with a narrow component
    // type. gltfReadAccessor already reads every legal type and honours the
    // normalized flag, and the node transform carries the dequantization, so
    // the loader needs no decoder for this one.
    "KHR_mesh_quantization",
    "EXT_mesh_gpu_instancing",
    "KHR_materials_emissive_strength",
    "KHR_materials_ior",
    "KHR_materials_volume",
    "KHR_materials_clearcoat",
    "KHR_materials_sheen",
    "KHR_materials_transmission",
    "KHR_materials_iridescence",
    "KHR_materials_anisotropy",
    "KHR_materials_dispersion",
    "KHR_materials_unlit",
    "KHR_materials_specular",
    "KHR_texture_transform",
    "KHR_lights_punctual",
    "GOSX_texture_variants",
    "EXT_meshopt_compression",
  ];

  // An extension the loader neither lists nor rejects at the point of use.
  // Draco is refused by name when a primitive uses it, so the file check
  // leaves it to that message.
  function gltfExtensionIsUnsupported(name) {
    return GLTF_SUPPORTED_EXTENSIONS.indexOf(name) === -1 && name !== "KHR_draco_mesh_compression";
  }

  // A required extension the loader lacks fails the load, naming its JSON path
  // and the extension: the asset would otherwise show wrong. An extension that
  // is only used (the asset has a fallback) loads, with one warning.
  function gltfCheckExtensions(gltf) {
    var required = gltf && Array.isArray(gltf.extensionsRequired) ? gltf.extensionsRequired : [];
    var failures = [];
    for (var i = 0; i < required.length; i++) {
      if (gltfExtensionIsUnsupported(required[i])) {
        failures.push("extensionsRequired[" + i + "] " + JSON.stringify(required[i]));
      }
    }
    if (failures.length) {
      throw new Error(
        "glTF requires an extension this loader does not support: " + failures.join(", ") + ". " +
        "Re-export the asset without it, or remove it from extensionsRequired if the asset is acceptable without it."
      );
    }
    var used = gltf && Array.isArray(gltf.extensionsUsed) ? gltf.extensionsUsed : [];
    var ignored = used.filter(function (name) {
      return required.indexOf(name) === -1 && gltfExtensionIsUnsupported(name);
    });
    if (ignored.length) {
      console.warn("[gosx] glTF uses extensions this loader ignores: " + ignored.join(", "));
    }
  }

  // True while an extraction keeps every morph target for per-model weights
  // (see gltfExtractScene). Extraction is synchronous, so a module flag set
  // for one call stands in for a parameter threaded through every helper.
  var gltfRetainMorphs = false;

  // retainMorphs keeps each primitive's morph targets after load, as animated
  // morphs do, so a model can fold its own weights per instance at run time
  // (Model.MorphWeights). Without it static targets fold once and are dropped.
  function gltfExtractScene(gltf: any, binaryBuffer: any, retainMorphs?: boolean) {
    var previous = gltfRetainMorphs;
    gltfRetainMorphs = retainMorphs === true;
    try {
      return gltfExtractSceneOnce(gltf, binaryBuffer);
    } finally {
      gltfRetainMorphs = previous;
    }
  }

  function gltfExtractSceneOnce(gltf: any, binaryBuffer: any) {
    var embedded = new Map();
    var blobKeeper = {};
    gltfEmbeddedImageURLs.set(gltf, embedded);
    gltfBlobURLKeepers.set(gltf, blobKeeper);
    try {
      gltfCheckExtensions(gltf);
      var result = {
        objects: [],
        instancedMeshes: [],
        points: [],
        materials: [],
        lights: [],
        labels: [],
        sprites: [],
        animations: [],
        skins: [],
        nodes: Array.isArray(gltf.nodes) ? gltf.nodes : [],
      };

      var sceneIndex = gltf.scene != null ? gltf.scene : 0;
      var scene = gltf.scenes && gltf.scenes[sceneIndex];
      if (!scene || !scene.nodes) {
        return result;
      }

      // Extract skins.
      if (gltf.skins) {
        for (var s = 0; s < gltf.skins.length; s++) {
          var skin = gltfExtractSkin(gltf, s, binaryBuffer);
          result.skins[s] = skin;
        }
      }

      var identity = new Float32Array(SCENE_IDENTITY_MAT4);
      var animatedTRS = gltfDirectTRSNodes(gltf);
      var sharedMeshes = gltfSharedMeshMap(gltf, scene);
      for (var i = 0; i < scene.nodes.length; i++) {
        gltfWalkNode(gltf, scene.nodes[i], binaryBuffer, identity, result, animatedTRS, false, sharedMeshes);
      }

      // Extract animations.
      result.animations = gltfExtractAnimations(gltf, binaryBuffer);
      if (embedded.size && gltfEmbeddedBlobRegistry) gltfEmbeddedBlobRegistry.register(blobKeeper, embedded);
    } catch (error) {
      embedded.forEach(function(url: any) {
        try { URL.revokeObjectURL(url); } catch (_e) {}
      });
      embedded.clear();
      gltfEmbeddedImageURLs.delete(gltf);
      gltfBlobURLKeepers.delete(gltf);
      throw error;
    }
    return result;
  }

  // ---------------------------------------------------------------------------
  // Point overlay: split scene loading
  // ---------------------------------------------------------------------------
  //
  // A scene whose point colors change on a schedule but whose geometry does not
  // would otherwise re-ship the full GLB on every rotation. The split serves
  // the stable attributes (POSITION, _POINT_SIZE) once from an immutable,
  // content-addressed base file, and rotates only a small overlay GLB carrying
  // the attributes that actually change.
  //
  // The overlay names its base in the glTF root extras:
  //
  //   { "extras": { "gosx": { "baseSrc": "/galaxy/geo-<hash>.glb" } } }
  //
  // The model src points at the overlay. The loader fetches it, follows
  // baseSrc (resolved against the overlay URL), extracts the base scene, and
  // patches each point entry whose mesh name and primitive index match an
  // overlay mesh. The base URL changes whenever the geometry content changes,
  // so a base/overlay mismatch cannot arise from caching; the count guard
  // below defends against a server that writes the two files from different
  // layer sets.
  //
  // The page can hide the serial overlay-then-base fetch by preloading the
  // base URL, which it knows at render time.

  function gltfPointOverlayBaseSrc(gltf) {
    var extras = gltf && gltf.extras;
    var group = extras && (extras.gosx || extras.scene3d);
    var src = group && group.baseSrc;
    return typeof src === "string" && src.trim() ? src.trim() : "";
  }

  // Collect patchable point attributes from an overlay document, keyed by the
  // entry id the base extraction will produce for the same mesh name and
  // primitive index. Only mode-0 (points) primitives participate; an overlay
  // mesh may carry COLOR_0, POSITION, or both, and needs no other attributes.
  function gltfCollectPointOverlay(gltf, binaryBuffer) {
    var out = {};
    var sceneIndex = gltf.scene != null ? gltf.scene : 0;
    var scene = gltf.scenes && gltf.scenes[sceneIndex];
    if (!scene || !scene.nodes) {
      return out;
    }
    var identity = new Float32Array(SCENE_IDENTITY_MAT4);
    var sharedMeshes = gltfSharedMeshMap(gltf, scene);
    for (var i = 0; i < scene.nodes.length; i++) {
      gltfCollectPointOverlayNode(gltf, scene.nodes[i], binaryBuffer, identity, out, sharedMeshes);
    }
    return out;
  }

  // Count of one overlay attribute's accessor record, zero when the record is
  // absent or carries no count.
  function gltfOverlayAttributeCount(gltf, primitive, name) {
    var accessor = gltf.accessors && primitive.attributes[name] != null
      ? gltf.accessors[primitive.attributes[name]]
      : null;
    return (accessor && accessor.count) || 0;
  }

  function gltfCollectPointOverlayNode(gltf, nodeIndex, binaryBuffer, parentTransform, out, sharedMeshes) {
    var node = gltf.nodes && gltf.nodes[nodeIndex];
    if (!node) {
      return;
    }
    var worldTransform = sceneMat4Multiply(parentTransform, gltfNodeTransform(node));
    if (node.mesh != null) {
      var mesh = gltf.meshes && gltf.meshes[node.mesh];
      var primitives = mesh && mesh.primitives ? mesh.primitives : [];
      for (var p = 0; p < primitives.length; p++) {
        var primitive = primitives[p];
        var mode = primitive.mode != null ? primitive.mode : 4;
        if (mode !== 0 || !primitive.attributes) {
          continue;
        }
        var positions = null;
        var count = 0;
        if (primitive.attributes.POSITION != null) {
          var positionRecord = gltfReadPrimitiveAttribute(gltf, primitive, ["POSITION"], binaryBuffer);
          if (positionRecord && positionRecord.values && positionRecord.values.length >= 3) {
            positions = gltfTransformPositions(positionRecord.values, worldTransform);
            count = Math.floor(positions.length / 3);
          }
        }
        if (!count && primitive.attributes.COLOR_0 != null) {
          count = gltfOverlayAttributeCount(gltf, primitive, "COLOR_0");
        }
        if (!count && primitive.attributes._POINT_SIZE != null) {
          count = gltfOverlayAttributeCount(gltf, primitive, "_POINT_SIZE");
        }
        if (!count) {
          continue;
        }
        var colors = gltfPointColorBuffer(gltf, primitive, binaryBuffer, count);
        var sizes = gltfPointSizeBuffer(gltf, primitive, binaryBuffer, count);
        if (!colors && !positions && !sizes) {
          continue;
        }
        // Key by the id the base extraction will give the matching entry. An
        // authored extras id (node, mesh, or primitive level) overrides the
        // synthesized meshName-points-p id, exactly as gltfApplyScene3DExtras
        // does during base extraction, so the overlay must resolve it the
        // same way or every authored layer misses its patch.
        var extras = gltfCollectScene3DExtras(node, mesh, primitive);
        /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ var nodeSuffix = gltfNodeSuffix(sharedMeshes && sharedMeshes[node.mesh], nodeIndex);
        /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ var key = extras && typeof extras.id === "string" && extras.id
          ? extras.id
          : gltfPrimitiveID(mesh, node.mesh, "points", p, nodeSuffix);
        out[key] = { count: count, colors: colors, positions: positions, sizes: sizes };
      }
    }
    var children = node.children || [];
    for (var c = 0; c < children.length; c++) {
      gltfCollectPointOverlayNode(gltf, children[c], binaryBuffer, worldTransform, out, sharedMeshes);
    }
  }

  // Field pairs: overlay attribute name and its retained cache twin.
  var GLTF_POINT_PATCH_FIELDS = [
    ["colors", "_cachedColors"], ["positions", "_cachedPos"], ["sizes", "_cachedSizes"],
  ];

  // Patch base point entries in place. A count mismatch means the base and
  // overlay were built from different layer sets; the entry keeps its base
  // attributes so the scene stays renderable, and the skew is reported once
  // per entry rather than corrupting the buffers.
  function gltfApplyPointOverlay(scene, overlay) {
    var points = scene && scene.points;
    if (!points || !points.length) {
      return scene;
    }
    for (var i = 0; i < points.length; i++) {
      var entry = points[i];
      var patch = overlay[entry.id];
      if (!patch) {
        continue;
      }
      if (patch.count !== entry.count) {
        console.warn("[gosx] glb overlay skipped " + entry.id + ": overlay has " + patch.count + " points, base has " + entry.count);
        continue;
      }
      for (var f = 0; f < GLTF_POINT_PATCH_FIELDS.length; f++) {
        var field = GLTF_POINT_PATCH_FIELDS[f];
        var value = patch[field[0]];
        if (!value) {
          continue;
        }
        entry[field[0]] = value;
        entry[field[1]] = value;
      }
    }
    return scene;
  }

  // ---------------------------------------------------------------------------
  // External buffer fetching for .gltf (non-binary) files
  // ---------------------------------------------------------------------------

  // One model-side GET policy: same-origin credentials and one error shape.
  // kind names the asset role in the thrown message so each error stays
  // byte-identical to the inline copies it replaces.
  async function gltfFetchModelResource(url, kind) {
    var response = await fetch(url, { credentials: "same-origin" });
    if (!response.ok) {
      throw new Error("Failed to fetch " + kind + ": " + url + " (HTTP " + response.status + ")");
    }
    return response;
  }

  async function gltfFetchExternalBuffers(gltf, baseURL, embeddedBuffer) {
    var declarations = gltf && gltf.buffers;
    if (declarations != null && !Array.isArray(declarations)) {
      throw new Error("glTF buffers are invalid");
    }
    if (!Array.isArray(declarations) || !declarations.length) {
      return embeddedBuffer == null ? null : embeddedBuffer;
    }
    var buffers = [];
    for (var i = 0; i < declarations.length; i++) {
      var declaration = declarations[i];
      if (!declaration || typeof declaration !== "object") {
        throw new Error("glTF buffer " + i + " is unavailable");
      }
      var uri = typeof declaration.uri === "string" ? declaration.uri.trim() : "";
      var embedded = !uri && i === 0 && embeddedBuffer != null;
      var data;
      if (embedded) {
        data = embeddedBuffer;
      } else if (uri) {
        var resolved = /^data:/i.test(uri) ? uri : new URL(uri, baseURL).toString();
        var response = await gltfFetchModelResource(resolved, "glTF buffer " + i);
        data = await response.arrayBuffer();
      } else if (declaration.extensions?.EXT_meshopt_compression?.fallback === true) {
        // The decoder replaces every view that reads the uncompressed fallback.
        buffers.push(null);
        continue;
      } else {
        throw new Error("glTF buffer " + i + " has no URI or embedded data");
      }
      var declaredLength = gltfBufferByteLength(i, declaration.byteLength, data.byteLength);
      if (embedded && data.byteLength > declaredLength + 3) {
        throw new Error("glTF buffer 0 embedded BIN has more than 3 padding bytes");
      }
      buffers.push(data);
    }
    return buffers.length === 1 ? buffers[0] : buffers;
  }

  function gltfAbsoluteURL(url) {
    var raw = typeof url === "string" ? url.trim() : "";
    if (!raw) {
      return "";
    }
    try {
      return new URL(raw, window.location.href).toString();
    } catch (_error) {
      return raw;
    }
  }

  // ---------------------------------------------------------------------------
  // Texture variant selection
  // ---------------------------------------------------------------------------
  //
  // The asset pipeline writes several encodings of one texture and lists the
  // built ones in the manifest under textureVariants. The device reports which
  // block families it has, and this code swaps each image URI for the best
  // variant that device can upload. A BC7 base colour map costs a quarter of the
  // GPU memory of rgba8unorm and a BC4 mask costs an eighth.
  //
  // Three rules keep the swap safe:
  //
  //   - the manifest lists BUILT files only, so a selected URI always exists.
  //     assetpipe.BuildVariantManifest skips a planned variant and
  //     TestSelectVariantRefusesPlannedVariants proves the refusal;
  //   - legacy selection uses capability-proven blocks only. Explicit low and
  //     standard profiles may choose a bounded portable KTX2 variant when the
  //     active backend lacks BC, but never silently use full authored bytes;
  //   - the swap runs only when a renderer registered a KTX2 upload path. A
  //     renderer that loads every image URI through an image element cannot
  //     decode a .ktx2 file, and swapping would trade a working texture for a
  //     broken one.
  //
  // The ranking mirrors SelectFromManifest in assetpipe/variantmanifest.go:
  // higher tier first, then the smaller file, then the lower URI.

  var GLTF_VARIANT_QUALITY_RANK = { ultra: 5, high: 4, standard: 3, medium: 3, low: 2 };

  // Canonical form for every device/quality token read from the manifest or a
  // renderer context: trimmed, lowercased text with a non-string reading as "".
  function gltfLowerToken(value) {
    return String(value || "").trim().toLowerCase();
  }

  function gltfVariantQualityRank(quality) {
    var rank = GLTF_VARIANT_QUALITY_RANK[gltfLowerToken(quality)];
    return rank || 1;
  }

  function gltfTextureVariantTable() {
    var manifest = typeof loadManifest === "function" ? loadManifest() : null;
    var table = manifest && manifest.textureVariants;
    return table && typeof table === "object" ? table : null;
  }

  // gltfTextureVariantTokens reads the explicit mount-scoped renderer snapshot.
  // No context means no evidence, which means no swap. In particular, never
  // infer the selected renderer from page globals: concurrent mounts may use
  // different backends and extension sets.
  function gltfTextureVariantTokens(context) {
    if (!context || context.uploadReady !== true || !Array.isArray(context.tokens) || !context.tokens.length) {
      return null;
    }
    var set = {};
    for (var i = 0; i < context.tokens.length; i++) {
      set[gltfLowerToken(context.tokens[i])] = true;
    }
    return set;
  }

  function gltfTextureVariantContext(value) {
    if (!value || typeof value !== "object") {
      return null;
    }
    return {
      backend: gltfLowerToken(value.backend),
      uploadReady: value.uploadReady === true,
      tokens: Array.isArray(value.tokens) ? value.tokens.slice() : [],
      profile: gltfLowerToken(value.profile),
    };
  }

  // gltfVariantTableKeys lists the spellings a manifest may use for one image.
  // The table is keyed by SOURCE asset path, which is a build-relative path, and
  // the resolved URI is absolute. Both spellings are tried, with and without the
  // leading slash.
  function gltfVariantTableKeys(resolved, authored) {
    var keys = [];
    function push(value) {
      if (typeof value === "string" && value && keys.indexOf(value) < 0) keys.push(value);
    }
    push(authored);
    var pathname = "";
    try {
      pathname = new URL(resolved).pathname;
    } catch (_error) {
      pathname = "";
    }
    push(pathname);
    if (pathname.charAt(0) === "/") push(pathname.slice(1));
    push(resolved);
    return keys;
  }

  // An explicit low/standard profile may use portable KTX2, while the legacy
  // selection keeps its block-only rule. The renderer must prove each format.
  function gltfVariantEligible(variant: any, tokens: Record<string, boolean>, profile: string, usage: any) {
    if (!variant || typeof variant.uri !== "string" || !variant.uri) {
      return false;
    }
    var required = Array.isArray(variant.requiredCapabilities) ? variant.requiredCapabilities : [];
    var block = false;
    var container = false, format = false;
    var bc5 = gltfLowerToken(variant.format).indexOf("bc5") === 0;
    var variantFormat = gltfLowerToken(variant.format);
    for (var i = 0; i < required.length; i++) {
      var token = gltfLowerToken(required[i]);
      if (token === "container:ktx2") container = true;
      if (token.indexOf("texture-format:") === 0) format = true;
      if (token.indexOf("texture-format:bc5") === 0) bc5 = true;
      if (!variantFormat && token.indexOf("texture-format:") === 0) variantFormat = token.slice(15);
      // Tier is selected by the mount profile, not by a page-global device hint.
      if (token.indexOf("budget:") === 0 && profile) continue;
      if (!tokens[token]) {
        return false;
      }
      if (token.indexOf("device-feature:texture-compression-") === 0) {
        block = true;
      }
    }
    var tier = gltfVariantQualityRank(variant.quality);
    var ceiling = profile === "low" ? 2 : profile === "standard" ? 3 : 4;
    if (profile && (!container || !format)) return false;
    if (tier > ceiling || !block && ceiling >= 4) return false;
    if (usage && usage.ambiguous) return false;
    // Transparent base colour needs a built four-channel encoding. BC1 and
    // three-channel portable variants can discard authored blend/mask alpha.
    if (usage && usage.requiresAlpha &&
        (gltfLowerToken(variant.channels) !== "4" && gltfLowerToken(variant.channels) !== "rgba" ||
         !(/^(bc3-|bc7-|rgba8unorm)/).test(variantFormat))) return false;
    // Current WebGL/WebGPU material shaders read normal.rgb directly. BC5 has
    // only RG; selecting it would require reconstructing tangent-space Z.
    if (bc5 && usage && usage.role === "normal") return false;
    if (profile && usage && (!variant.role || !variant.colorSpace)) return false;
    if (usage && variant.colorSpace && usage.colorSpace &&
        gltfLowerToken(variant.colorSpace) !== usage.colorSpace) return false;
    if (usage && variant.role && usage.role &&
        gltfLowerToken(variant.role) !== usage.role) return false;
    return true;
  }

  // gltfVariantOutranks is the comparison SelectFromManifest sorts with.
  function gltfVariantOutranks(candidate, best) {
    var left = gltfVariantQualityRank(candidate.quality);
    var right = gltfVariantQualityRank(best.quality);
    if (left !== right) {
      return left > right;
    }
    var leftBytes = Number(candidate.bytes) || 0;
    var rightBytes = Number(best.bytes) || 0;
    if (leftBytes !== rightBytes) {
      return leftBytes < rightBytes;
    }
    return String(candidate.uri) < String(best.uri);
  }

  function gltfSelectTextureVariant(variants: any[], tokens: Record<string, boolean>, profile: string, usage: any) {
    if (!Array.isArray(variants)) {
      return null;
    }
    var best = null;
    for (var i = 0; i < variants.length; i++) {
      var variant = variants[i];
      if (!gltfVariantEligible(variant, tokens, profile, usage)) {
        continue;
      }
      if (best === null || gltfVariantOutranks(variant, best)) {
        best = variant;
      }
    }
    return best;
  }

  function gltfImageUsages(gltf: any) {
    var usages: Record<number, { role: string; colorSpace: string; ambiguous: boolean; requiresAlpha: boolean }> = {};
    var textures = Array.isArray(gltf.textures) ? gltf.textures : [];
    function add(info: any, role: string, colorSpace: string, requiresAlpha?: boolean) {
      var texture = info && textures[info.index];
      if (!texture || texture.source == null) return;
      var index = texture.source;
      var previous = usages[index];
      if (!previous) usages[index] = { role: role, colorSpace: colorSpace, ambiguous: false, requiresAlpha: !!requiresAlpha };
      else if (previous.colorSpace === "linear" && colorSpace === "linear" &&
          (previous.role === "packed" && role === "mask" || previous.role === "mask" && role === "packed")) {
        // glTF often binds one ORM image as both packed metallic/roughness
        // data and occlusion. Packed BC7 retains all sampled channels.
        previous.role = "packed";
      } else if (previous.colorSpace === "srgb" && colorSpace === "srgb" &&
          (previous.role === "base-color" && role === "emissive" || previous.role === "emissive" && role === "base-color")) {
        // One sRGB image may drive both albedo and emission. Base colour owns
        // the variant role because it may also need its authored alpha.
        previous.role = "base-color";
      } else if (previous.role !== role || previous.colorSpace !== colorSpace) previous.ambiguous = true;
      if (previous) previous.requiresAlpha = previous.requiresAlpha || !!requiresAlpha;
    }
    function markExtensionImages(value: any) {
      if (!value || typeof value !== "object") return;
      if (Number.isInteger(value.index) && textures[value.index] && textures[value.index].source != null) {
        var index = textures[value.index].source;
        if (!usages[index]) usages[index] = { role: "", colorSpace: "", ambiguous: true, requiresAlpha: false };
        else usages[index].ambiguous = true;
      }
      for (var key in value) if (Object.prototype.hasOwnProperty.call(value, key)) markExtensionImages(value[key]);
    }
    for (var material of Array.isArray(gltf.materials) ? gltf.materials : []) {
      var pbr = material.pbrMetallicRoughness || {};
      add(pbr.baseColorTexture, "base-color", "srgb", !!material.alphaMode && material.alphaMode !== "OPAQUE");
      add(pbr.metallicRoughnessTexture, "packed", "linear");
      add(material.normalTexture, "normal", "linear");
      add(material.occlusionTexture, "mask", "linear");
      add(material.emissiveTexture, "emissive", "srgb");
      markExtensionImages(material.extensions);
    }
    return usages;
  }

  // The fragment is a stable manifest identity, never a request for GLB bytes.
  // It also covers data: images, whose literal URI is not a useful build key.
  function gltfEmbeddedImageKey(baseURL: string, index: number) {
    return new URL(baseURL).pathname + "#image=" + index;
  }

  // GOSX_texture_variants lives on an image and lists the KTX2 files the asset
  // build wrote for it: {"variants": [{uri, quality, bytes, format, channels,
  // role, colorSpace, requiredCapabilities}]}. Each entry has the shape of a
  // page-manifest texture variant, so one eligibility rule covers both. URIs
  // resolve against the GLB.
  function gltfEmbeddedImageVariants(image: any) {
    var ext = gltfExtension(image, "GOSX_texture_variants");
    return ext && Array.isArray(ext.variants) ? ext.variants : null;
  }

  function gltfResolveExternalImageURIs(gltf, baseURL, variantContext) {
    if (!gltf || !gltf.images || !gltf.images.length) {
      return;
    }
    // Read the table and the renderer-scoped evidence once per document. Either
    // missing means every image keeps its authored URI.
    var context = gltfTextureVariantContext(variantContext);
    var tokens = gltfTextureVariantTokens(context);
    var table = tokens ? gltfTextureVariantTable() : null;
    var profile = context && context.profile;
    if (profile === "auto") {
      profile = tokens && Object.prototype.hasOwnProperty.call(tokens, "budget:low") ? "low" :
        tokens && Object.prototype.hasOwnProperty.call(tokens, "budget:high") ? "high" : "standard";
    }
    // Empty preserves the former block-only selection. Explicit bounded
    // profiles must not claim readiness with an authored full-size fallback.
    var strict = profile === "low" || profile === "standard";
    var usages = gltfImageUsages(gltf);
    for (var i = 0; i < gltf.images.length; i += 1) {
      var image = gltf.images[i];
      if (!image) {
        continue;
      }
      var authored = typeof image.uri === "string" ? image.uri : "";
      var embedded = !authored || image.uri.indexOf("data:") === 0;
      if (!embedded) {
        try {
          image.uri = new URL(image.uri, baseURL).toString();
        } catch (_error) {
          continue;
        }
      }
      var keys = embedded ? [gltfEmbeddedImageKey(baseURL, i)] : gltfVariantTableKeys(image.uri, authored);
      var selected = false;
      // Variants written into the GLB by `gosx assets build` come first: they
      // travel with the model, so no page manifest has to list them. The page
      // table is the fallback for assets built without the extension. An image
      // with no eligible variant keeps its authored bytes.
      var embeddedVariants = gltfEmbeddedImageVariants(image);
      var candidateSets = [];
      if (tokens && embeddedVariants) {
        candidateSets.push(embeddedVariants);
      }
      for (var k = 0; table && tokens && k < keys.length; k++) {
        candidateSets.push(table[keys[k]]);
      }
      for (var c = 0; c < candidateSets.length; c++) {
        var winner = gltfSelectTextureVariant(candidateSets[c], tokens, profile, usages[i]);
        if (!winner) {
          continue;
        }
        try {
          image.uri = new URL(winner.uri, baseURL).toString();
          selected = true;
        } catch (_variantError) {
          // A malformed manifest URI is a preparation error for bounded tiers.
        }
        break;
      }
      if (strict && usages[i] && !selected) throw new Error("glTF texture has no compatible " + profile + " variant: " + keys[0]);
    }
  }

  // ---------------------------------------------------------------------------
  // Main entry point
  // ---------------------------------------------------------------------------

  function sceneGLTFAssetFormat(url) {
    var raw = typeof url === "string" ? url.trim() : "";
    if (!raw) {
      return "";
    }
    var pathname = raw;
    try {
      pathname = new URL(raw, window.location.href).pathname;
    } catch (_error) {
      pathname = raw.split(/[?#]/, 1)[0];
    }
    var normalized = pathname.toLowerCase();
    if (normalized.endsWith(".glb")) {
      return "glb";
    }
    if (normalized.endsWith(".gltf")) {
      return "gltf";
    }
    return "";
  }

  async function sceneLoadGLTFModel(url, variantContext, retainMorphs?: boolean) {
    var isGLB = sceneGLTFAssetFormat(url) === "glb";
    var assetURL = gltfAbsoluteURL(url);
    var response;
    // Start backend settlement alongside network I/O. A mounted caller passes
    // its deferred renderer scope; direct/preload callers pass nothing and stay
    // deliberately neutral.
    var variantContextPromise = variantContext == null
      ? Promise.resolve(null)
      : Promise.resolve(variantContext).then(gltfTextureVariantContext, function() { return null; });

    if (isGLB) {
      response = await gltfFetchModelResource(url, "GLB");
      var arrayBuffer = await response.arrayBuffer();
      var workerAPI = typeof window !== "undefined" ? (window as any).__gosx_scene3d_gltf_worker : null;
      var parsed: any = workerAPI && typeof workerAPI.decodeGLB === "function"
        ? await workerAPI.decodeGLB(arrayBuffer, { keepInput: true })
        : sceneParseGLB(arrayBuffer);
      if (parsed && Array.isArray(parsed.meshoptDecoded) && parsed.json && Array.isArray(parsed.json.bufferViews)) {
        for (var mi = 0; mi < parsed.meshoptDecoded.length && mi < parsed.json.bufferViews.length; mi++) {
          if (parsed.meshoptDecoded[mi] && parsed.json.bufferViews[mi]) {
            gltfMeshoptViews.set(parsed.json.bufferViews[mi], parsed.meshoptDecoded[mi]);
          }
        }
      }
      var parsedBufferPromise = gltfFetchExternalBuffers(parsed.json, assetURL, parsed.binaryBuffer);
      parsedBufferPromise.catch(function() {});
      var baseSrc = gltfPointOverlayBaseSrc(parsed.json);
      if (baseSrc) {
        var baseURL = new URL(baseSrc, assetURL).toString();
        var baseResponse = await gltfFetchModelResource(baseURL, "GLB base");
        var baseParsed = sceneParseGLB(await baseResponse.arrayBuffer());
        var baseBufferPromise = gltfFetchExternalBuffers(baseParsed.json, baseURL, baseParsed.binaryBuffer);
        baseBufferPromise.catch(function() {});
        gltfResolveExternalImageURIs(baseParsed.json, baseURL, await variantContextPromise);
        var baseBuffers = await baseBufferPromise;
        var parsedBuffers = await parsedBufferPromise;
        var baseScene = gltfExtractScene(baseParsed.json, baseBuffers, retainMorphs);
        gltfApplyPointOverlay(baseScene, gltfCollectPointOverlay(parsed.json, parsedBuffers));
        // A layer that exists only in this rotation — a phenomenon absent from
        // the reference geometry — ships as a full mesh in the overlay. Those
        // extract standalone here; append the ones the base does not already
        // carry so presence drift adds content instead of dropping it.
        // Attribute-only overlay meshes have no POSITION and never extract.
        var overlayScene = gltfExtractScene(parsed.json, parsedBuffers, retainMorphs);
        if (overlayScene.points && overlayScene.points.length) {
          var basePointIDs = {};
          for (var bi = 0; bi < baseScene.points.length; bi++) {
            basePointIDs[baseScene.points[bi].id] = true;
          }
          for (var oi = 0; oi < overlayScene.points.length; oi++) {
            if (!basePointIDs[overlayScene.points[oi].id]) {
              baseScene.points.push(overlayScene.points[oi]);
            }
          }
        }
        return baseScene;
      }
      gltfResolveExternalImageURIs(parsed.json, assetURL, await variantContextPromise);
      return gltfExtractScene(parsed.json, await parsedBufferPromise, retainMorphs);
    }

    // .gltf JSON file.
    response = await gltfFetchModelResource(url, "glTF");
    var json = await response.json();
    // External buffers do not depend on image variant selection, so fetch them
    /* @ts-expect-error TS2554 -- this call omits trailing arguments the JS caller has always been able to omit */ // while the renderer context is still settling.
    var bufferPromise = gltfFetchExternalBuffers(json, assetURL);
    // Mark an early network failure handled immediately. The original Promise
    // remains rejected, so the later await still throws the same error after
    // renderer-context settlement without opening an unhandledrejection window.
    bufferPromise.catch(function() {});
    gltfResolveExternalImageURIs(json, assetURL, await variantContextPromise);
    var bufferData = await bufferPromise;
    return gltfExtractScene(json, bufferData, retainMorphs);
  }

  // ---------------------------------------------------------------------------
  // Convert extracted glTF scene to the model asset format expected by
  // parseSceneModelAsset / hydrateSceneStateModels in 20-scene-mount.js
  // ---------------------------------------------------------------------------

  function gltfSceneToModelAsset(scene, src) {
    // Collection names share their model-asset spellings, so one sweep copies
    // every present list and substitutes an empty one where absent.
    var collections = [
      "objects", "instancedMeshes", "points", "labels", "sprites", "lights",
      "materials", "animations", "skins", "nodes",
    ];
    var asset = { src: src || "" };
    for (var i = 0; i < collections.length; i++) {
      asset[collections[i]] = scene[collections[i]] || [];
    }
    return asset;
  }

  // Publish the GLTF API onto window so ensureGLTFFeatureLoaded() in
  // 20-scene-mount.js finds it without trying to lazy-load the split
  // sub-feature chunk. Required for the legacy monolithic bootstrap.js
  // bundle that inlines 19-scene-gltf.js — without this publish, the
  // lazy-loader races to fetch bootstrap-feature-scene3d-gltf.js (which
  // in test environments and in pages that serve only bootstrap.js
  // doesn't exist), and every declarative model load times out. The
  // split bootstrap-feature-scene3d-gltf.js bundle also has its own
  // publish in 26f-feature-scene3d-gltf-suffix.js; both writing the
  // same value to the same global is a harmless double-set.
  if (typeof window !== "undefined") {
    window.__gosx_scene3d_gltf_api = {
      sceneLoadGLTFModel: sceneLoadGLTFModel,
      gltfSceneToModelAsset: gltfSceneToModelAsset,
      applyMorphPose: gltfApplyAnimatedMorphPose,
      mergeGear: gltfMergeGear,
      applyNodeAnimPose: gltfApplyNodeAnimPose,
    };
    window.__gosx_scene3d_gltf_loaded = true;
  }
