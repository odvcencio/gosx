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

  var GLTF_MAX_DECODED_ACCESSOR_BYTES = 256 * 1024 * 1024;
  var GLTF_MAX_AGGREGATE_DECODED_BYTES = 512 * 1024 * 1024;
  var GLTF_MAX_INSTANCES = 1048576;

  const gltfBasisKey = Symbol.for("gosx.scene3d.gltf.basis.v1");

  // The worker serializes this self-contained factory. Keep DOM work,
  // fetches, node transforms and renderer ownership outside the decoder.
  function gltfDecoder(win: any, limits: () => { accessor: number; aggregate: number; instances: number }) {
    function sceneDecodeUTF8Bytes(bytes: any) {
      return new TextDecoder().decode(bytes);
    }

    function sceneParseGLB(arrayBuffer: any) {
      const size = arrayBuffer?.byteLength;
      const view = new DataView(arrayBuffer);
      const word = (offset: number) => view.getUint32(offset, true);
      if (size < 20 || word(0) !== 0x46546C67 || word(4) !== 2 || word(8) !== size) throw new Error("Invalid GLB header");
      let json, binaryBuffer = null;
      for (let offset = 12, i = 0; offset < size; i++) {
        if (offset + 8 > size) throw new Error("GLB chunk header truncated");
        const length = word(offset), type = word(offset + 4);
        offset += 8;
        if (length % 4 || offset + length > size || (type === 0x4E4F534A) !== (i === 0) ||
            type === 0x004E4942 && i !== 1) throw new Error("Invalid GLB chunk " + i);
        if (!i) json = JSON.parse(sceneDecodeUTF8Bytes(new Uint8Array(arrayBuffer, offset, length)));
        else if (type === 0x004E4942) binaryBuffer = arrayBuffer.slice(offset, offset + length);
        offset += length;
      }
      return { json, binaryBuffer };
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
      __proto__: null as any,
      5120: [1, Int8Array, "getInt8", 127, true],
      5121: [1, Uint8Array, "getUint8", 255],
      5122: [2, Int16Array, "getInt16", 32767, true],
      5123: [2, Uint16Array, "getUint16", 65535],
      5125: [4, Uint32Array, "getUint32", 4294967295],
    };
    var GLTF_FLOAT32_FORMAT = [4, Float32Array, "getFloat32"];

    function gltfChargeDecodedBytes(label: string, bytes: number) {
      const max = limits().accessor;
      if (!gltfNonnegativeInteger(bytes) || bytes > max) {
        invalid(label, "decoded size exceeds budget " + max);
      }
    }

    // Elements per accessor record by glTF type name; anything unlisted reads
    // as one scalar component.
    var GLTF_TYPE_COUNTS = {
      __proto__: null as any,
      SCALAR: 1,
      VEC2: 2,
      VEC3: 3,
      VEC4: 4,
      MAT2: 4,
      MAT3: 9,
      MAT4: 16,
    };

    function gltfAccessorTypeCount(type: any) {
      return (GLTF_TYPE_COUNTS as any)[type] || 1;
    }

    // Bytes a read of one accessor actually allocates: interleaved reads copy
    // into Float32Array (4 bytes per component, whatever the source width),
    // normalized reads allocate a second Float32Array, and sparse reads copy
    // the base result again before patching it. Charging source widths here
    // undercounts every one of those paths (a 12-byte normalized accessor
    // allocates 48 bytes), so budgets charge the planned output widths with
    // the sparse indices/values on top. A non-finite result stays non-finite
    // so the caller's budget check rejects it.
    function gltfPlannedAccessorBytes(doc: any, a: any, repeat = false): number {
      if (!gltfNonnegativeInteger(a?.count)) return Infinity;
      const components = gltfAccessorTypeCount(a.type);
      const width = (GLTF_COMPONENT_FORMATS as any)[a.componentType]?.[0] ?? 4;
      const stride = doc.bufferViews?.[a.bufferView]?.byteStride;
      const interleaved = stride != null && stride !== components * width;
      const sparse = a.sparse;
      const elements = a.count * components;
      // The first read accounts for the source. Re-reading packed data
      // only creates a view, so charge just materialized copies thereafter.
      let bytes = interleaved ? elements * 4 : repeat && a.bufferView != null ? 0 : elements * width;
      if (a.normalized) bytes += elements * 4;
      if (sparse?.count) {
        const indexSize = (GLTF_COMPONENT_FORMATS as any)[sparse.indices?.componentType]?.[0] ?? 4;
        bytes += elements * width + sparse.count * (components * width + indexSize);
      }
      return bytes;
    }

    function gltfTypedArrayView(buffer: any, byteOffset: any, componentType: any, count: any) {
      var format = (GLTF_COMPONENT_FORMATS as any)[componentType] || GLTF_FLOAT32_FORMAT;
      return new format[1](buffer, byteOffset, count);
    }

    function gltfNormalizeAccessorValues(values: any, componentType: any) {
      var normalized = new Float32Array(values.length);
      var quantization = (GLTF_COMPONENT_FORMATS as any)[componentType];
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
    function gltfExtension(record: any, name: any) {
      var value = record?.extensions?.[name];
      return value && typeof value === "object" ? value : null;
    }

    // EXT_meshopt_compression stores a bufferView's bytes compressed in another
    // buffer range. The decoder ships beside this loader (asset-meshopt.ts) and
    // returns the plain bytes, which the rest of the loader reads as an ordinary
    // bufferView. The result is cached per bufferView record, so an accessor pair
    // sharing a view decodes it once.
    var gltfMeshoptViews: WeakMap<any, any> = new WeakMap();

    const meshoptName = "EXT_meshopt_compression";
    function gltfMeshoptSpec(doc: any, view: any, i: number, source?: any) {
      const ext = view.extensions[meshoptName];
      const path = "bufferViews[" + i + "].extensions." + meshoptName;
      const codec = win.__gosx_scene3d_asset_ext?.meshopt;
      if (!codec) invalid(path, "decoder not loaded");
      try {
        codec.validate(ext.count, ext.byteStride, ext.mode, ext.filter);
      } catch (e: any) { invalid(path, e.message); }
      const bytes = ext.count * ext.byteStride;
      if (view.byteStride != null && view.byteStride !== ext.byteStride) invalid(path, "byteStride differs from parent");
      if (view.byteLength != null && view.byteLength !== bytes) invalid(path, "decoded size differs from parent byteLength");
      const index = ext.buffer ?? 0, offset = ext.byteOffset ?? 0;
      const limit = gltfResolveBuffer(doc, source, index, path, true).byteLength;
      if (!gltfNonnegativeInteger(offset) || !gltfNonnegativeInteger(ext.byteLength) ||
          ext.byteLength > limit - offset) invalid(path, "byteRange exceeds declared buffer");
      return bytes;
    }

    function gltfDecodeMeshoptBufferView(doc: any, source: any, view: any, i: number, owner: string) {
      const ext = gltfExtension(view, meshoptName);
      if (!ext) return null;
      const size = gltfMeshoptSpec(doc, view, i, source);
      let decoded = gltfMeshoptViews.get(view);
      const path = "bufferViews[" + i + "].extensions." + meshoptName;
      if (!decoded) {
        const bytes = gltfResolveBuffer(doc, source, ext.buffer ?? 0, owner).bytes;
        const start = ext.byteOffset ?? 0;
        try {
          decoded = win.__gosx_scene3d_asset_ext.meshopt.decode(ext.count, ext.byteStride,
            bytes.subarray(start, start + ext.byteLength), ext.mode, ext.filter);
        } catch (e: any) { invalid(path, e.message); }
        gltfMeshoptViews.set(view, decoded);
      }
      if (decoded.byteLength !== size) invalid(path, "incorrect decoded size");
      return decoded;
    }

    const gltfStaticPrimitiveCache = new WeakMap<object, any>();
    function gltfSeedStaticGeometry(parsed: any) {
      const doc = parsed.json;
      parsed.meshoptDecoded?.forEach((bytes: any, i: number) => {
        if (!bytes) return;
        const view = doc.bufferViews[i];
        if (bytes.byteLength !== gltfMeshoptSpec(doc, view, i, parsed.binaryBuffer))
          invalid("bufferViews[" + i + "]", "incorrect decoded size");
        gltfMeshoptViews.set(view, bytes);
      });
      for (const entry of parsed.staticGeometry || []) {
        gltfStaticPrimitiveCache.set(doc.meshes[entry.mesh].primitives[entry.primitive], entry);
      }
    }

    function gltfRejectCompressedPrimitive(primitive: any) {
      if (gltfExtension(primitive, "KHR_draco_mesh_compression")) {
        throw new Error(
          "Configure a Draco decoder for KHR_draco_mesh_compression and use the asynchronous loader. Re-export the asset without Draco compression to load it without the codec."
        );
      }
    }

    function gltfNonnegativeInteger(value: any) {
      return Number.isInteger(value) && value >= 0;
    }

    function gltfResolveBuffer(gltf: any, source: any, index: any, owner: any, check = false) {
      const declarations = gltf.buffers;
      const declaration = declarations?.[index];
      // GLB preflight precedes external fetches. Check declared ranges
      // now and physical lengths once the buffers arrive.
      const external = check && declaration?.uri && !Array.isArray(source);
      const buffer = Array.isArray(source) ? source[index] : index === 0 ? source : null;
      if (!gltfNonnegativeInteger(index) || declarations != null &&
          (!Array.isArray(declarations) || !declaration || typeof declaration !== "object") ||
          !external && !(buffer instanceof ArrayBuffer)) invalid(owner, "references unavailable buffer " + index);
      return {
        bytes: check ? null : new Uint8Array(buffer),
        byteLength: gltfBufferByteLength(index, declaration?.byteLength, external ? Infinity : buffer.byteLength),
      };
    }

    function gltfBufferByteLength(index: number, declaredLength: number | null | undefined, available: number): number {
      if (declaredLength == null) return available;
      if (!gltfNonnegativeInteger(declaredLength)) {
        invalid("buffer " + index, "has invalid byteLength " + declaredLength);
      }
      if (available < declaredLength) {
        invalid("buffer " + index, "is shorter than declared byteLength " + declaredLength);
      }
      return declaredLength;
    }

    function gltfResolveBufferView(gltf: any, source: any, index: any, owner: any, check = false) {
      const bufferView = gltf.bufferViews?.[index];
      if (!gltfNonnegativeInteger(index) || !Array.isArray(gltf.bufferViews) || !bufferView || typeof bufferView !== "object")
        invalid(owner, "references unavailable bufferView " + index);
      const path = check ? "bufferViews[" + index + "]" : "bufferView " + index;
      if (gltfExtension(bufferView, meshoptName)) {
        const bytes = check ? null : gltfDecodeMeshoptBufferView(gltf, source, bufferView, index, owner);
        const size = bytes?.byteLength ?? gltfMeshoptSpec(gltf, bufferView, index, source);
        return { record: bufferView, bytes, offset: 0, byteLength: size };
      }
      const stride = bufferView.byteStride;
      if (stride != null && (!Number.isInteger(stride) || stride < 4 || stride > 252 || stride % 4))
        invalid(path, "has invalid byteStride " + stride);
      const bufferIndex = bufferView.buffer ?? 0;
      const resolved = gltfResolveBuffer(gltf, source, bufferIndex, check ? path : owner + " " + path, check);
      const offset = bufferView.byteOffset ?? 0;
      if (!gltfNonnegativeInteger(offset)) {
        invalid(path, "has invalid byteOffset " + offset);
      }
      const length = bufferView.byteLength ?? resolved.byteLength - offset;
      if (!gltfNonnegativeInteger(length) || length > resolved.byteLength - offset) {
        invalid(path, "exceeds buffer " + bufferIndex + " bounds");
      }
      return {
        record: bufferView,
        bytes: resolved.bytes,
        offset: offset,
        byteLength: length,
      };
    }

    function gltfReadAccessorBase(gltf: any, accessor: any, label: any, source: any, check: boolean) {
      var componentCount = gltfAccessorTypeCount(accessor.type);
      var componentFormat = (GLTF_COMPONENT_FORMATS as any)[accessor.componentType] || GLTF_FLOAT32_FORMAT;
      var componentSize = componentFormat[0];
      var count = accessor.count;
      if (!gltfNonnegativeInteger(count)) {
        invalid(label, "has invalid count " + count);
      }
      var totalElements = count * componentCount;
      if (accessor.bufferView == null) {
        if ((accessor.byteOffset ?? 0) !== 0) invalid(label, "byteOffset without bufferView");
        if (check) return;
        return new componentFormat[1](totalElements);
      }
      var view = gltfResolveBufferView(gltf, source, accessor.bufferView, label, check);
      const accessorOffset = accessor.byteOffset ?? 0;
      if (!gltfNonnegativeInteger(accessorOffset)) {
        invalid(label, "has invalid byteOffset " + accessorOffset);
      }
      var elementBytes = componentCount * componentSize;
      var stride = view.record.byteStride ?? elementBytes;
      if (stride < elementBytes || stride % componentSize) {
        invalid("bufferViews[" + accessor.bufferView + "]", "has invalid byteStride " + stride);
      }
      var required = count ? (count - 1) * stride + elementBytes : 0;
      if (required > view.byteLength - accessorOffset) {
        invalid(label, "exceeds bufferView " + accessor.bufferView + " bounds");
      }
      var byteOffset = view.offset + accessorOffset;
      if (accessorOffset % componentSize || byteOffset % componentSize) {
        invalid(label, "has an unaligned byteOffset " + byteOffset);
      }
      if (check) return;
      if (stride === elementBytes) {
        return gltfTypedArrayView(
          view.bytes.buffer, view.bytes.byteOffset + byteOffset,
          accessor.componentType, totalElements);
      }
      // Interleaved: copy element-by-element.
      var result = new Float32Array(totalElements);
      var src = new DataView(view.bytes.buffer, view.bytes.byteOffset, view.bytes.byteLength);
      for (var i = 0; i < count; i++) {
        var elemOffset = byteOffset + i * stride;
        for (var c = 0; c < componentCount; c++) {
          var co = elemOffset + c * componentSize;
          // One reader per componentType, little-endian throughout; single-byte
          // readers ignore the endianness argument and unknown types read
          // through the getFloat32 fallback recorded above.
          result[i * componentCount + c] = (src as any)[componentFormat[2]](co, true);
        }
      }
      return result;
    }

    function gltfReadAccessor(gltf: any, accessorIndex: any, binaryBuffer: any, check = false) {
      if (!gltf || !Array.isArray(gltf.accessors) || !gltf.accessors[accessorIndex]) {
        throw new Error("glTF accessor " + accessorIndex + " is unavailable");
      }
      var accessor = gltf.accessors[accessorIndex];
      const label = check ? "accessors[" + accessorIndex + "]" : "accessor " + accessorIndex;
      if (!check && gltfNonnegativeInteger(accessor.count)) gltfChargeDecodedBytes(label, gltfPlannedAccessorBytes(gltf, accessor));
      var result = gltfReadAccessorBase(gltf, accessor, label, binaryBuffer, check);
      var sparse = accessor.sparse;
      if (sparse && typeof sparse === "object") {
        var sparseCount = sparse.count;
        if (!gltfNonnegativeInteger(sparseCount) || sparseCount > accessor.count) {
          invalid(label, "has invalid sparse count " + sparseCount);
        }
        if (sparseCount) {
          var indices = sparse.indices;
          var values = sparse.values;
          if (indices?.bufferView == null || values?.bufferView == null) {
            invalid(label, "has incomplete sparse data");
          }
          if (![5121, 5123, 5125].includes(indices.componentType)) {
            invalid(label, "has invalid sparse index componentType " + indices.componentType);
          }
          // Sparse indices and values are both tightly packed.
          const packed = (part: any, componentType: number, type: string, kind: string) => {
            const { bufferView, byteOffset } = part;
            if (gltf.bufferViews?.[bufferView]?.byteStride != null) invalid(label, "sparse data cannot have byteStride");
            return gltfReadAccessorBase(gltf, { bufferView, byteOffset, componentType, count: sparseCount, type },
              label + " sparse " + kind, binaryBuffer, check);
          };
          const sparseIndices = packed(indices, indices.componentType, "SCALAR", "indices");
          const sparseValues = packed(values, accessor.componentType, accessor.type, "values");
          if (check) return;
          var componentCount = gltfAccessorTypeCount(accessor.type);
          var componentFormat = (GLTF_COMPONENT_FORMATS as any)[accessor.componentType] || GLTF_FLOAT32_FORMAT;
          var sparseResult = new componentFormat[1](result);
          for (var s = 0; s < sparseCount; s++) {
            var destination = sparseIndices[s];
            // Sparse indices are packed unsigned integers.
            if (destination >= accessor.count) {
              invalid(label, "sparse index out of range");
            }
            if (s && destination <= sparseIndices[s - 1]) {
              invalid(label, "sparse indices are not strictly increasing");
            }
            for (var c = 0; c < componentCount; c++) {
              sparseResult[destination * componentCount + c] = sparseValues[s * componentCount + c];
            }
          }
          result = sparseResult;
        }
      }
      return !check && accessor.normalized ? gltfNormalizeAccessorValues(result, accessor.componentType) : result;
    }

    // ---------------------------------------------------------------------------
    // Flat normal generation (when NORMAL attribute is absent)
    // ---------------------------------------------------------------------------

    function gltfGenerateFlatNormals(positions: any) {
      var normals = new Float32Array(positions.length);
      var triCount = Math.floor(positions.length / 9);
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

    function gltfGenerateDefaultUVs(vertexCount: any) {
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

      const corners = indices?.length || vertexCount;
      for (let i = 0; i + 2 < corners; i += 3) {
        const a = indices ? indices[i] : i;
        const b = indices ? indices[i + 1] : i + 1;
        const c = indices ? indices[i + 2] : i + 2;
        const du1 = uvs[b * 2] - uvs[a * 2], dv1 = uvs[b * 2 + 1] - uvs[a * 2 + 1];
        const du2 = uvs[c * 2] - uvs[a * 2], dv2 = uvs[c * 2 + 1] - uvs[a * 2 + 1];
        const denom = du1 * dv2 - du2 * dv1;
        const r = Math.abs(denom) > 1e-10 ? 1 / denom : 0;

        // Accumulate one component at a time without allocating a corner
        // list per triangle. Preserve the order of Float32 additions.
        for (let k = 0; k < 3; k++) {
          const x = a * 3 + k, y = b * 3 + k, z = c * 3 + k;
          const e1 = positions[y] - positions[x], e2 = positions[z] - positions[x];
          const s = (dv2 * e1 - dv1 * e2) * r, t = (du1 * e2 - du2 * e1) * r;
          tan1[x] += s; tan1[y] += s; tan1[z] += s;
          tan2[x] += t; tan2[y] += t; tan2[z] += t;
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

    // Gather one optional vertex stream in point or triangle corner order.
    function gltfGatherStream(values: any, order: ArrayLike<number>, width: number) {
      if (!values) return null;
      const result = new Float32Array(order.length * width);
      for (let i = 0; i < order.length; i++) {
        for (let c = 0; c < width; c++) result[i * width + c] = values[order[i] * width + c];
      }
      return result;
    }

    function gltfNormalizeColorAttribute(attr: any, points = false): Float32Array | null {
      if (!attr || !attr.values || !attr.accessor) return null;
      var vals = attr.values;
      var acc = attr.accessor;
      var comp = acc.type === "VEC3" ? 3 : acc.type === "VEC4" ? 4 : 0;
      if (!comp) return null;
      var count = Math.floor(vals.length / comp);
      if (count <= 0) return null;
      var out = new Float32Array(count * 4);
      const type = acc.componentType;
      const divisor = type === 5121 ? 255 : type === 5123 ? 65535 : points && type === 5125 ? 4294967295 : 1;
      const scale = acc.normalized ? 1 : 1 / divisor;
      for (let i = 0; i < count; i++) {
        for (let c = 0; c < comp; c++) {
          const value = vals[i * comp + c];
          // Point colors preserve unit values even in unnormalized integer streams.
          out[i * 4 + c] = points
            ? Math.max(0, Math.min(1, value > 1 ? value / divisor : value || 0))
            : value * scale;
        }
        if (comp === 3) out[i * 4 + 3] = 1;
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
    function gltfFoldMorphTargets(gltf: any, primitive: any, binaryBuffer: any, indices: any, positions: any, normals: any, tangents: any, weights: any) {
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
      var copied: any[] = [];
      function foldChannel(channel: any, accessorIndex: any, stride: any) {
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

    function gltfReadPrimitiveAttribute(gltf: any, primitive: any, names: any, binaryBuffer: any) {
      const attrs = primitive?.attributes;
      for (const name of names) {
        if (!attrs || !Object.hasOwn(attrs, name)) continue;
        const id = attrs[name], accessor = gltf.accessors?.[id];
        return accessor ? { accessor, values: gltfReadAccessor(gltf, id, binaryBuffer) } : null;
      }
      return null;
    }

    function gltfRenormalizeVec3(values: any) {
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
    function gltfToFloat32Array(values: any) {
      return values && !(values instanceof Float32Array)
        ? new Float32Array(values)
        : values;
    }

    // True when any glTF animation channel drives the morph weights of this
    // node. Raw glTF graph field: channel.target.path per glTF 2.0. Animated
    // morphs are the only reason to retain per-primitive morph metadata past
    // load time; static morph assets keep the load-time fold and allocate
    // nothing extra.
    function gltfNodeHasWeightAnimation(gltf: any, nodeIndex: any) {
      return gltf.animations?.some((a: any) => a.channels?.some((c: any) =>
        c?.target?.node === nodeIndex && c.target.path === "weights"));
    }

    function gltfDirectTRSNodes(gltf: any) {
      const animated = new Set();
      for (const animation of gltf.animations || []) {
        for (const channel of animation?.channels || []) {
          const target = channel?.target;
          if (target?.node != null && target.path !== "weights") animated.add(target.node);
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
    function gltfBuildAnimatedMorphMetadata(gltf: any, primitive: any, binaryBuffer: any, indices: any, positions: any, normals: any, tangents: any, authoredWeights: any, nodeIndex: any, node: any) {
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
        defaults: [] as any,
        basePositions: new Float32Array(positions),
        baseNormals: normals ? new Float32Array(normals) : null,
        baseTangents: tangents ? new Float32Array(tangents) : null,
        baseUVs: null as Float32Array | null,
        indices: null as Uint32Array | null,
        targetPositions: [] as any,
        targetNormals: [] as any,
        targetTangents: [] as any,
        // Target names (extras.targetNames), for per-model weights by name.
        targetNames: null as string[] | null,
      };
      function readTargetDeltas(accessorIndex: any) {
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
        meta.defaults.push(Number.isFinite(raw) ? raw : 0);
        meta.targetPositions.push(readTargetDeltas(source.POSITION));
        meta.targetNormals.push(source.NORMAL != null ? readTargetDeltas(source.NORMAL) : null);
        meta.targetTangents.push(source.TANGENT != null ? readTargetDeltas(source.TANGENT) : null);
      }
      return meta;
    }

    // Convert TRIANGLE_STRIP (5) / TRIANGLE_FAN (6) topology into a flat
    // TRIANGLES-style index list mapping each output triangle corner back to its
    // ORIGINAL vertex, so the existing indexed-expansion pipeline (positions,
    // normals, UVs, tangents, joints, weights, and both static and animated morph
    // delta expansion) consumes one shared corner-to-vertex map. Index values are
    // stored at full unsigned width to preserve index values above 65535.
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
    function gltfTriangleListIndices(mode: any, indices: any, vertexCount: any) {
      const triangles = Math.max(0, (indices?.length ?? vertexCount) - 2);
      const out = new Uint32Array(triangles * 3);
      for (let i = 0; i < triangles; i++) {
        const first = mode === 6 ? 0 : i;
        const reverse = mode === 5 && i % 2;
        out[3 * i] = reverse ? i + 2 : first;
        out[3 * i + 1] = i + 1;
        out[3 * i + 2] = reverse ? first : i + 2;
      }
      if (indices) for (let i = 0; i < out.length; i++) out[i] = indices[out[i]];
      return out;
    }

    function gltfExtractMeshPrimitive(gltf: any, primitive: any, binaryBuffer: any, uvTransform: any, morphWeights: any, animatedMorph: any, nodeIndex: any, node: any, uvSet: any, uvSet1: any) {
      // Node transforms replace fields on the wrapper, never the underlying
      // primitive-local streams. A shallow wrapper is sufficient for every use.
      const cached = gltfStaticPrimitiveCache.get(primitive);
      if (cached) return { ...cached };
      // One named-attribute read: absent names hand back null exactly like the
      // inline guards they replace.
      function attrValues(name: any) {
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

      var rawIndices = gltfReadIndices(gltf, primitive, binaryBuffer, positions.length / 3);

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
        // via gltfGatherStream when NORMAL is absent.
        preservedIndices = rawIndices instanceof Uint32Array ? rawIndices : new Uint32Array(rawIndices);
        expandIndices = null;
      }

      // Expand indexed geometry only when normals must be synthesized flat per face
      // or when strip/fan topology must expand corners.
      if (expandIndices) {
        positions = gltfGatherStream(positions, expandIndices, 3);
        normals = gltfGatherStream(normals, expandIndices, 3);
        uvs = gltfGatherStream(uvs, expandIndices, 2);
        uvs1 = gltfGatherStream(uvs1, expandIndices, 2);
        tangentsRaw = gltfGatherStream(tangentsRaw, expandIndices, 4);
        joints = gltfGatherStream(joints, expandIndices, 4);
        weights = gltfGatherStream(weights, expandIndices, 4);
        colors = gltfGatherStream(colors, expandIndices, 4);
      }
      if (!uvs) uvs = gltfGenerateDefaultUVs(positions.length / 3);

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
    function gltfTextureTransformMatrix(textureInfo: any) {
      const tf = gltfTextureTransformData(textureInfo);
      if (!tf) return null;
      const { offset: [offsetU, offsetV], scale: [scaleU, scaleV], rotation } = tf;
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
    function gltfApplyTextureTransform(uvs: any, matrix: any) {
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
      const infos: any = {
        baseColor: pbr.baseColorTexture,
        metallicRoughness: pbr.metallicRoughnessTexture,
        normal: mat.normalTexture,
        occlusion: mat.occlusionTexture,
        emissive: mat.emissiveTexture,
      };
      for (const [extension, ...slots] of [
        ["KHR_materials_specular", "specular", "specularColor"], ["KHR_materials_diffuse_transmission", "diffuseTransmission", "diffuseTransmissionColor"],
        ["KHR_materials_clearcoat", "clearcoat", "clearcoatRoughness", "clearcoatNormal"],
        ["KHR_materials_sheen", "sheenColor", "sheenRoughness"],
        ["KHR_materials_transmission", "transmission"], ["KHR_materials_volume", "thickness"],
        ["KHR_materials_iridescence", "iridescence", "iridescenceThickness"], ["KHR_materials_anisotropy", "anisotropy"],
      ]) {
        const maps = gltfExtension(mat, extension);
        if (maps) for (const slot of slots) infos[slot] = maps[slot + "Texture"];
      }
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

      return {
        offset: offset,
        scale: scale,
        rotation: rotation,
        texCoord: tf.texCoord != null ? tf.texCoord : null,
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

    function gltfValidateInstanceAttributes(gltf: any, node: any, index: number, read?: (a: any, path: string, runs: number) => void): number {
      if (node.extensions?.EXT_mesh_gpu_instancing === undefined) return 0;
      const base = "nodes[" + index + "].extensions.EXT_mesh_gpu_instancing.attributes";
      const attrs = node.extensions.EXT_mesh_gpu_instancing?.attributes;
      if (!attrs || typeof attrs !== "object" || Array.isArray(attrs)) invalid(base, "expected object");
      let count;
      for (const name of Object.keys(attrs)) {
        const path = base + "." + name;
        const id = attrs[name], a = gltfNonnegativeInteger(id) && gltf.accessors?.[id];
        if (!a?.count || count != null && a.count !== count) invalid(path, "invalid count");
        if (a.count > limits().instances) invalid(path, "instance count exceeds maximum " + limits().instances);
        count = a.count;
        const rotation = name === "ROTATION", color = name === "_COLOR_0" || name === "COLOR_0";
        const type = rotation ? "VEC4" : "VEC3";
        if (!rotation && !color && name !== "TRANSLATION" && name !== "SCALE") {
          if (!name.startsWith("_")) invalid(path, "unknown attribute");
          continue;
        }
        if (a.type !== type && !(color && a.type === "VEC4")) invalid(path, "expected " + type);
        // Match gltfInstanceData: custom attributes only set the count and _COLOR_0 wins.
        if (name !== "COLOR_0" || attrs._COLOR_0 == null) read?.(a, path, 1);
        const c = a.componentType;
        if (c === 5126 && !a.normalized || rotation && (c === 5120 || c === 5122) && a.normalized === true ||
            color && (c === 5121 || c === 5123) && (a.normalized === undefined || typeof a.normalized === "boolean")) continue;
        invalid(path, "invalid componentType or normalization");
      }
      if (!count) invalid(base, "missing attributes");
      return count;
    }

    function invalid(path: string, message: string): never {
      throw new Error("glTF " + path + " " + message);
    }

    // Validate the forest separately from membership in any one scene. Walking
    // from parentless nodes avoids treating an earlier child as another root.
    function gltfValidateNodeCycles(doc: any) {
      const nodes = doc.nodes ?? [], scenes = doc.scenes ?? [];
      const parent = new Map<number, string>();
      if (!Array.isArray(nodes) || !Array.isArray(scenes)) invalid("nodes/scenes", "expected arrays");
      function refs(list: any, path: string, seen: Map<number, string>) {
        if (list == null) return;
        if (!Array.isArray(list)) invalid(path, "expected array");
        list.forEach((id, i) => {
          const at = path + "[" + i + "]";
          if (!gltfNonnegativeInteger(id) || !nodes[id]) invalid(at, "invalid node reference " + id);
          if (seen.has(id)) invalid(at, "duplicate node reference " + id);
          seen.set(id, at);
        });
      }
      const transforms = Object.entries({ matrix: 16, translation: 3, rotation: 4, scale: 3 });
      nodes.forEach((node, i) => {
        const path = "nodes[" + i + "]";
        if (!node || typeof node !== "object") invalid(path, "expected object");
        for (const [name, length] of transforms) {
          const values = node[name];
          if (values === undefined) continue;
          if (!Array.isArray(values) || values.length !== length || !values.every(Number.isFinite))
            invalid(path + "." + name, "expected " + length + " finite numbers");
        }
        refs(node.children, path + ".children", parent);
      });
      const stack: any[] = [];
      nodes.forEach((_, i) => { if (!parent.has(i)) stack.push([i, 1]); });
      const animated = gltfDirectTRSNodes(doc);
      while (stack.length) {
        const [i, depth] = stack.pop();
        if (depth > 1024) invalid(parent.get(i)!, "depth exceeds 1024");
        if (parent.has(i)) parent.set(i, "");
        for (const child of nodes[i].children || []) {
          if (animated.has(i)) animated.add(child);
          stack.push([child, depth + 1]);
        }
      }
      // Every non-root has exactly one parent. Unreached edges imply a cycle.
      nodes.forEach((_, i) => {
        const path = parent.get(i);
        if (path) invalid(path, "node cycle");
      });
      scenes.forEach((scene, i) => {
        const members = new Map<number, string>();
        refs(scene?.nodes, "scenes[" + i + "].nodes", members);
        members.forEach((path, id) => { if (parent.has(id)) invalid(path, "root has a parent"); });
      });
      return animated;
    }

    function gltfCanBatch(doc: any, node: any, animated: boolean, morph: boolean) {
      return node.skin == null && !animated && !morph &&
        doc.meshes?.[node.mesh]?.primitives.every((p: any) => [4, 5, 6].includes(p.mode ?? 4));
    }

    // Index shape is checked during preflight. Validate values before any
    // corner expansion, including when authored normals preserve the indices.
    function gltfReadIndices(doc: any, prim: any, source: any, count: number) {
      if (prim.indices == null) return null;
      const indices = gltfReadAccessor(doc, prim.indices, source);
      for (let i = 0; i < indices.length; i++) {
        if (indices[i] >= count) {
          const m = doc.meshes.findIndex((mesh: any) => mesh.primitives.includes(prim));
          invalid("meshes[" + m + "].primitives[" + doc.meshes[m].primitives.indexOf(prim) +
            "].indices accessors[" + prim.indices + "][" + i + "]", "index out of range");
        }
      }
      return indices;
    }

    const pointSizeNames = ["_POINT_SIZE", "_POINTSIZE", "_SIZE", "POINT_SIZE", "POINTSIZE", "SIZE", "PSIZE"];

    // Estimate primitive-local work separately from node output. Packed
    // accessor views alias their sources. Generated and gathered streams do not.
    function gltfPrimitiveCost(doc: any, prim: any, path: string, patches: number, read: (accessor: any, extra: number) => void) {
      const attrs = prim.attributes, mode = prim.mode ?? 4;
      const positions = attrs?.POSITION != null;
      if (!positions && mode >= 4 && mode <= 6) invalid(path + ".attributes.POSITION", "required");
      if (!positions && (mode !== 0 || !attrs)) return null;
      const accessors = doc.accessors || [];
      const n = accessors[attrs.POSITION ?? attrs.COLOR_0 ?? attrs._POINT_SIZE]?.count;
      if (n == null && !positions) return null;
      const size = mode === 0 && pointSizeNames.find(name => Object.hasOwn(attrs, name));
      if (!positions || mode !== 0) patches = 0;
      for (const name of Object.keys(attrs)) {
        const id = attrs[name], a = gltfNonnegativeInteger(id) && accessors[id];
        const type = name === "POSITION" || name === "NORMAL" ? "VEC3" :
          name.startsWith("TEXCOORD_") ? "VEC2" : ["TANGENT", "JOINTS_0", "WEIGHTS_0"].includes(name) ? "VEC4" : "";
        if (!a || a.count !== n || type && a.type !== type || name === "COLOR_0" && a.type !== "VEC3" && a.type !== "VEC4")
          invalid(path + ".attributes." + name + " accessors[" + id + "]", "invalid type or count");
        // Full overlays also read patch streams once per node.
        read(a, name === "POSITION" || name === "COLOR_0" || name === size ? patches : 0);
      }
      const indexed = prim.indices != null, index = accessors[prim.indices];
      if (indexed && (!gltfNonnegativeInteger(prim.indices) || index?.type !== "SCALAR" ||
          ![5121, 5123, 5125].includes(index.componentType) || index.normalized))
        invalid(path + ".indices accessors[" + prim.indices + "]", "expected unsigned SCALAR");
      if (indexed) read(index, patches);
      const corners = indexed ? index.count : n;
      // Short strips and fans contribute no triangles by contract, but still cost an object.
      if (!n || !corners || mode === 1 && corners % 2 || mode === 4 && corners % 3 ||
          (mode === 2 || mode === 3) && corners < 2)
        invalid(path, "invalid count");
      const colors = attrs.COLOR_0 == null ? 0 : 16;
      if (!mode) {
        const width = (positions ? 12 : 0) + colors + (size ? 4 : 0);
        const output = (n + (indexed ? corners : 0)) * width;
        return { patch: patches * output, bytes: output, retained: positions ? corners * 12 : 0 };
      }
      if (mode < 4) return { bytes: n * 36 + corners * (mode === 1 ? 16 : 24), retained: n * 12 };
      const strip = mode === 5 || mode === 6;
      const expand = strip || indexed && attrs.NORMAL == null;
      const count = strip ? Math.max(0, corners - 2) * 3 : expand ? corners : n;
      const skin = (Number(attrs.JOINTS_0 != null) + Number(attrs.WEIGHTS_0 != null)) * 16;
      const tangent = attrs.NORMAL != null && attrs.TANGENT != null;
      const uv = Object.keys(attrs).filter(k => k.startsWith("TEXCOORD_")).length;
      const extraUV = uv > 1 ? 8 : 0;
      const indices = indexed && !expand ? corners * 4 : 0;
      const output = count * (48 + colors + extraUV) + indices;
      let local = n * (colors + skin) + indices;
      if (expand) local += count * (20 + (attrs.NORMAL != null ? 12 : 0) + colors + extraUV + skin + (tangent ? 16 : 0) + (strip ? 4 : 0));
      if (!expand && !uv) local += n * 8;
      if (!tangent) local += count * 40; // tangents plus two accumulators
      if (attrs.NORMAL == null) local += count * 12;
      if (doc.materials?.[prim.material]?.pbrMetallicRoughness?.baseColorTexture?.extensions?.KHR_texture_transform) local += count * 8;
      if (prim.targets?.length) local += count * (88 + 36 * prim.targets.length);
      return { bytes: local + output, retained: output };
    }

    function gltfPointOverlayBaseSrc(gltf: any) {
      const extras = gltf?.extras;
      const src = (extras?.gosx || extras?.scene3d)?.baseSrc;
      return typeof src === "string" ? src.trim() : "";
    }

    function gltfValidateDocument(doc: any, retain = false, binary?: any, overlay = false) {
      let total = 0;
      // Bound object construction separately from typed arrays, even for tiny primitives.
      let { instances: remainingObjects, aggregate: max } = limits();
      function charge(bytes: number, path: string) {
        if (!gltfNonnegativeInteger(bytes) || !((total += bytes) <= max))
          invalid(path, "aggregate decoded size exceeds budget " + max);
      }
      const views = doc.bufferViews || [];
      for (const [i, a] of (doc.accessors || []).entries()) {
        const path = "accessors[" + i + "]";
        const bytes = gltfPlannedAccessorBytes(doc, a);
        gltfChargeDecodedBytes(path, bytes);
        charge(bytes, path);
      }
      for (const [i, view] of views.entries()) {
        const path = "bufferViews[" + i + "]";
        const range = gltfResolveBufferView(doc, binary, i, path, true);
        if (gltfExtension(view, meshoptName)) charge(range.byteLength, path);
      }
      // The accessor table paid for one read. Charge materialized copies
      // across consumers, including primitives that share an accessor.
      const reads = new Set();
      function read(a: any, path: string, runs: number) {
        if (!runs) return;
        const repeats = reads.has(a) ? runs : runs - 1;
        if (repeats) charge(repeats * gltfPlannedAccessorBytes(doc, a, true), path);
        reads.add(a);
      }
      const animated = gltfValidateNodeCycles(doc);
      // One traversal supplies both the budget and per-node ID disambiguation.
      // Only fallback instances repeat the extraction performed by a node.
      const uses = new Map<number, { nodes: number; runs: number; moving: number; morph: number; matrices: number; morphInstances: number }>();
      const active = new Set<number>(doc.scenes?.[doc.scene ?? 0]?.nodes);
      for (const i of active) for (const child of doc.nodes[i].children || []) active.add(child);
      for (const [i, node] of (doc.nodes || []).entries()) {
        if (node.mesh != null && (!gltfNonnegativeInteger(node.mesh) || !doc.meshes?.[node.mesh]))
          invalid("nodes[" + i + "].mesh", "invalid mesh index " + node.mesh);
        const used = active.has(i) && node.mesh != null;
        const instances = gltfValidateInstanceAttributes(doc, node, i, used ? read : undefined);
        if (!used) continue;
        if (instances) {
          const attrs = node.extensions.EXT_mesh_gpu_instancing.attributes;
          charge(instances * (attrs._COLOR_0 != null || attrs.COLOR_0 != null ? 144 : 128), "nodes[" + i + "] instances");
        }
        const morph = retain || gltfNodeHasWeightAnimation(doc, i);
        const moving = animated.has(i);
        const batch = instances && gltfCanBatch(doc, node, moving, morph);
        const use = uses.get(node.mesh) || { nodes: 0, runs: 0, moving: 0, morph: 0, matrices: 0, morphInstances: 0 };
        const runs = batch ? 1 : instances || 1;
        use.nodes++;
        use.runs += runs;
        if (morph) use.morph += runs;
        if (moving) {
          use.moving += runs;
          // Each animated primitive copies its world matrix and any instance matrix.
          use.matrices += runs + instances;
        } else if (morph) {
          // Retained morphs also copy the instance matrix when TRS is static.
          use.morphInstances += instances;
        }
        uses.set(node.mesh, use);
      }
      for (const [m, mesh] of (doc.meshes || []).entries()) {
        const use = uses.get(m);
        for (const [p, prim] of (mesh.primitives || []).entries()) {
          const path = "meshes[" + m + "].primitives[" + p + "]";
          if (prim.targets !== undefined) {
            if (!Array.isArray(prim.targets)) invalid(path + ".targets", "expected array");
            for (const [t, target] of prim.targets.entries()) {
              const at = path + ".targets[" + t + "]";
              if (!target || typeof target !== "object" || Array.isArray(target) || !Object.keys(target).length)
                invalid(at, "expected target attributes");
              for (const name of Object.keys(target)) {
                const id = target[name], a = gltfNonnegativeInteger(id) && doc.accessors?.[id];
                if (!a || a.count !== doc.accessors?.[prim.attributes?.POSITION]?.count ||
                    ["POSITION", "NORMAL", "TANGENT"].includes(name) && a.type !== "VEC3")
                  invalid(at + "." + name, "invalid morph accessor " + id);
                // Static folding and retained animation metadata read separate streams.
                if (use) read(a, at + "." + name, use.runs + use.morph);
              }
            }
          }
          const cost = gltfPrimitiveCost(doc, prim, path, overlay && use ? use.nodes : 0, (a, extra) => read(a, path, (use?.runs ?? 0) + extra));
          if (!cost || !use) continue;
          if ((remainingObjects -= use.runs) < 0) invalid(path, "object limit exceeded");
          const morphMatrices = prim.targets?.length && (prim.mode ?? 4) >= 4 ? use.morphInstances : 0;
          charge(cost.bytes * use.runs + cost.retained * use.moving + 64 * (use.matrices + morphMatrices) + (cost.patch ?? 0), path);
        }
      }
      // Packed floats alias the source, but conversions and skin copies
      // own their storage even when several channels use one sampler.
      function stream(id: number, path: string, copy = false) {
        const a = doc.accessors?.[id];
        if (!a) invalid(path, "invalid accessor " + id);
        const bytes = a.count * gltfAccessorTypeCount(a.type) * 4;
        read(a, path, 1);
        if (copy || a.componentType !== 5126 && !a.normalized) charge(bytes, path);
        return bytes;
      }
      for (const [i, anim] of (doc.animations || []).entries()) {
        for (const [j, channel] of (anim.channels || []).entries()) {
          const sampler = anim.samplers?.[channel.sampler];
          const path = "animations[" + i + "].channels[" + j + "]";
          stream(sampler?.input, path);
          stream(sampler?.output, path);
        }
      }
      for (const [i, skin] of (doc.skins || []).entries()) {
        const path = "skins[" + i + "].inverseBindMatrices";
        const bytes = skin.inverseBindMatrices == null ? 0 : stream(skin.inverseBindMatrices, path, true);
        const required = (skin.joints?.length || 0) * 64;
        if (bytes < required) charge(required, path);
      }
      // Walk the exact same ranges as extraction, including sparse streams,
      // without invoking the codec or materializing any accessor.
      for (let i = 0; i < doc.accessors?.length; i++) gltfReadAccessor(doc, i, binary, true);
      return uses;
    }

    function decode(job: any) {
      const { json, binaryBuffer } = job.document || sceneParseGLB(job.arrayBuffer);
      const overlay = (job.overlay ?? !job.document) && !!gltfPointOverlayBaseSrc(json);
      const uses = gltfValidateDocument(json, job.retainMorphs, binaryBuffer, overlay);
      const views = json.bufferViews || [];
      if (job.deferExternal && json.buffers?.some((b: any) => b?.uri))
        return { json, binaryBuffer, meshoptDecoded: [], staticGeometry: [] };
      const available = (view: any) => job.document || binaryBuffer && (view.buffer ?? 0) === 0 && !json.buffers?.[0]?.uri;
      const meshoptDecoded = job.decodeMeshopt === false ? [] : views.map((view: any, i: number) => {
        const ext = gltfExtension(view, meshoptName);
        return ext && available(ext) ? gltfDecodeMeshoptBufferView(json, binaryBuffer, view, i, "GLB") : null;
      });
      const staticGeometry = [];
      if (job.extractStatic) {
        for (const m of uses.keys()) {
          const primitives = json.meshes[m].primitives || [];
          for (const [p, prim] of primitives.entries()) {
            if ((prim.mode ?? 4) !== 4 || prim.targets?.length || gltfExtension(prim, "KHR_draco_mesh_compression")) continue;
            const ids = Object.values(prim.attributes);
            if (prim.indices != null) ids.push(prim.indices);
            if (!ids.every((id: any) => {
              const a = json.accessors[id], view = views[a.bufferView];
              return view && !a.sparse && (gltfExtension(view, meshoptName) ? meshoptDecoded[a.bufferView] : available(view));
            })) continue;
            const mat = json.materials?.[prim.material] || {};
            const uv = gltfResolveUVSet(mat);
            const geometry = gltfExtractMeshPrimitive(json, prim, binaryBuffer,
              gltfTextureTransformMatrix(mat.pbrMetallicRoughness?.baseColorTexture),
              null, false, null, null, uv.uvSet, uv.secondary);
            staticGeometry.push({ mesh: m, primitive: p, ...geometry });
          }
        }
      }
      return { json, binaryBuffer, meshoptDecoded, staticGeometry };
    }

    return {
      decode,
      helpers: [
        gltfReadAccessor, gltfAccessorTypeCount, gltfTypedArrayView, gltfNormalizeAccessorValues,
        sceneParseGLB, gltfResolveBufferView, gltfBufferByteLength, gltfDecodeMeshoptBufferView, gltfMeshoptViews,
        gltfSeedStaticGeometry, gltfExtractMeshPrimitive, gltfReadIndices, gltfReadPrimitiveAttribute, gltfGatherStream,
        gltfRenormalizeVec3, gltfNormalizeColorAttribute, gltfGenerateFlatNormals, gltfComputeTangents, gltfGenerateDefaultUVs,
        gltfFoldMorphTargets, gltfNodeHasWeightAnimation, gltfDirectTRSNodes,
        gltfExtension, gltfValidateDocument, gltfPointOverlayBaseSrc, pointSizeNames, gltfCanBatch, gltfRejectCompressedPrimitive,
        gltfTextureTransformMatrix, gltfApplyTextureTransform, gltfMaterialTextureInfos, gltfTextureTransformData, gltfResolveUVSet,
      ],
    } as const;
  }

  function gltfDecodeLimits() {
    return { accessor: GLTF_MAX_DECODED_ACCESSOR_BYTES, aggregate: GLTF_MAX_AGGREGATE_DECODED_BYTES, instances: GLTF_MAX_INSTANCES };
  }

  var {
    decode: gltfDecodeJob,
    helpers: [
      gltfReadAccessor, gltfAccessorTypeCount, gltfTypedArrayView, gltfNormalizeAccessorValues,
      sceneParseGLB, gltfResolveBufferView, gltfBufferByteLength, gltfDecodeMeshoptBufferView, gltfMeshoptViews,
      gltfSeedStaticGeometry, gltfExtractMeshPrimitive, gltfReadIndices, gltfReadPrimitiveAttribute, gltfGatherStream,
      gltfRenormalizeVec3, gltfNormalizeColorAttribute, gltfGenerateFlatNormals, gltfComputeTangents, gltfGenerateDefaultUVs,
      gltfFoldMorphTargets, gltfNodeHasWeightAnimation, gltfDirectTRSNodes,
      gltfExtension, gltfValidateDocument, gltfPointOverlayBaseSrc, pointSizeNames, gltfCanBatch, gltfRejectCompressedPrimitive,
      gltfTextureTransformMatrix, gltfApplyTextureTransform, gltfMaterialTextureInfos, gltfTextureTransformData, gltfResolveUVSet,
    ],
  } = gltfDecoder(typeof window === "undefined" ? globalThis : window, gltfDecodeLimits);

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

  // ---------------------------------------------------------------------------
  // Mesh primitive extraction
  // ---------------------------------------------------------------------------

  // Renormalize a VEC3 stream in place. KHR_mesh_quantization stores a normal
  // as a normalized BYTE or SHORT, so the decoded vector is up to half a
  // lattice step short of unit length. The world-transform path renormalizes
  // already, but the skinned path keeps the model-space vector, so do it here.
  // Matrix snapshot helpers: transform-only changes (live model move or
  // animated node TRS) must re-apply even when the sampled weights did not
  // change, so the apply tracks the last node/model matrices per entry.
  function gltfMatrixChanged(last: any, current: any) {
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

  function gltfCopyMat4(m: any) {
    var out = new Float32Array(16);
    if (m) {
      for (var i = 0; i < 16 && i < m.length; i++) {
        out[i] = m[i];
      }
    }
    return out;
  }
  // ---------------------------------------------------------------------------
  // Animated morph weights — per-frame fold driven by the motion mixers
  // ---------------------------------------------------------------------------

  // Morph target names for one primitive: extras.targetNames on the mesh, or
  // on the primitive, the usual glTF convention; null when neither has them.
  function gltfMorphTargetNames(mesh: any, primitive: any) {
    var names = mesh?.extras?.targetNames;
    if (!Array.isArray(names)) names = primitive?.extras?.targetNames;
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
      if (!Number.isFinite(value)) continue;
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
  function gltfMorphEffectiveWeights(meta: any, animatedWeights: any, lastWeights: any, override?: number[] | null) {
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
      if ((!Number.isFinite(raw)) && override) {
        raw = override[t];
      }
      if (!Number.isFinite(raw)) {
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
  function gltfFoldAnimatedMorphStreams(meta: any, weights: any, destinations?: any) {
    var positions = destinations ? destinations.positions : new Float32Array(meta.basePositions);
    if (destinations) positions.set(meta.basePositions);
    var normals = meta.baseNormals ? (destinations ? destinations.normals : new Float32Array(meta.baseNormals)) : null;
    if (normals && destinations) normals.set(meta.baseNormals);
    var tangents = meta.baseTangents ? (destinations ? destinations.tangents : new Float32Array(meta.baseTangents)) : null;
    if (tangents && destinations) tangents.set(meta.baseTangents);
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
    var normalMatrix = sceneAffineNormalMatrix(worldTransform);
    var outNormals = new Float32Array(streams.normals.length);
    const outUVs = streams.uvs ? new Float32Array(streams.uvs) : null;
    const outUVs1 = streams.uvs1 ? new Float32Array(streams.uvs1) : null;
    const outColors = streams.colors ? new Float32Array(streams.colors) : null;
    if (flipCorners) {
      for (const [source, target, width] of [[streams.uvs, outUVs, 2], [streams.uvs1, outUVs1, 2], [streams.colors, outColors, 4]] as any) {
        if (!source || !target) continue;
        for (let i = width; i + 2 * width <= target.length; i += 3 * width) {
          for (let c = i; c < i + width; c++) {
            target[c] = source[c + width];
            target[c + width] = source[c];
          }
        }
      }
    }
    var outTangents = new Float32Array(streams.tangents.length);
    // A reflection permutes all three vertex streams identically.
    for (let vertex = 0; vertex < vertexCount; vertex++) {
      const sourceVertex = flipCorners && vertex % 3 ? vertex + (vertex % 3 === 1 ? 1 : -1) : vertex;
      const p = sourceVertex * 3, dst = vertex * 3;
      const point = gltfTransformPoint(worldTransform, streams.positions[p], streams.positions[p + 1], streams.positions[p + 2]);
      outPositions[dst] = point.x;
      outPositions[dst + 1] = point.y;
      outPositions[dst + 2] = point.z;
      const normal = gltfTransformNormal(normalMatrix, streams.normals[p], streams.normals[p + 1], streams.normals[p + 2]);
      outNormals[dst] = normal.x;
      outNormals[dst + 1] = normal.y;
      outNormals[dst + 2] = normal.z;
      var t = sourceVertex * 4;
      var outT = vertex * 4;
      var tangent = gltfTransformDirection(worldTransform, streams.tangents[t], streams.tangents[t + 1], streams.tangents[t + 2]);
      var dot = tangent.x * outNormals[dst] + tangent.y * outNormals[dst + 1] + tangent.z * outNormals[dst + 2];
      tangent.x -= outNormals[dst] * dot;
      tangent.y -= outNormals[dst + 1] * dot;
      tangent.z -= outNormals[dst + 2] * dot;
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
      outTangents[outT + 3] = (Number.isFinite(w) ? w : 1) * orientation;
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
  const GLTF_MERGE_STREAMS = [["positions", 3], ["normals", 3], ["uvs", 2], ["tangents", 4], ["joints", 4], ["weights", 4], ["uvs1", 2], ["colors", 4]] as const;
  const GLTF_MERGED_STATIC_LIMIT = 1024 * 1024;
  const gltfMergedStaticIds = new WeakMap<object, number>();
  let gltfMergedStaticNextId = 1;
  function gltfMergedStaticId(value: any) {
    if (!value || (typeof value !== "object" && typeof value !== "function")) return 0;
    let id = gltfMergedStaticIds.get(value);
    if (!id) gltfMergedStaticIds.set(value, id = gltfMergedStaticNextId++);
    return id;
  }
  function gltfMergedStaticKey(v: any, parts: any[]) {
    if (v?.immutable !== true || !Number.isFinite(v.revision) || parts.length < 2) return null;
    const key: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (!part || typeof part !== "object" || !Number.isSafeInteger(part.count) || part.count < 0) return null;
      if (i > 0 && (part.immutable !== true || !Number.isFinite(part.revision))) return null;
      key.push(gltfMergedStaticId(part), part.count);
      if (i > 0) key.push(part.revision);
      for (const [name, stride] of [["uvs", 2], ["uvs1", 2], ["joints", 4], ["weights", 4], ["colors", 4]] as const) {
        const stream = part[name], needed = part.count * stride;
        if (!Number.isSafeInteger(needed) || (stream != null && (!(stream instanceof Float32Array) || !Number.isSafeInteger(stream.length) || stream.length < needed))) return null;
        key.push(gltfMergedStaticId(stream));
      }
      const indices = part.indices;
      if (indices != null && (!(indices instanceof Uint16Array || indices instanceof Uint32Array) || !Number.isSafeInteger(indices.length))) return null;
      key.push(gltfMergedStaticId(indices));
    }
    return JSON.stringify(key);
  }
  function gltfCaptureMergedStatic(v: any, parts: any[]) {
    const streams: any = {};
    let total = 0, length = 0, hasIndices = false, bytes = 0;
    for (const part of parts) {
      total += part.count;
      if (!Number.isSafeInteger(total)) return null;
      if (part.indices?.length) { length += part.indices.length; hasIndices = true; }
      else length += part.count;
      if (!Number.isSafeInteger(length)) return null;
    }
    for (const [name, stride] of [["uvs", 2], ["uvs1", 2], ["joints", 4], ["weights", 4], ["colors", 4]] as const) {
      const absent = name === "uvs1" && !parts[0].uvs1 || name === "colors" && !parts.some(part => part.colors);
      const stream = v[name];
      if (absent) {
        if (stream != null) return null;
        streams[name] = undefined;
        continue;
      }
      if (!(stream instanceof Float32Array) || stream.length !== total * stride) return null;
      streams[name] = stream;
      bytes += stream.byteLength;
    }
    const indices = v.indices;
    if (hasIndices) {
      if (!(indices instanceof Uint32Array) || indices.length !== length) return null;
    } else if (indices !== parts[0].indices) return null;
    streams.indices = indices;
    if (ArrayBuffer.isView(indices)) bytes += indices.byteLength;
    return Number.isSafeInteger(bytes) && bytes <= GLTF_MERGED_STATIC_LIMIT ? { streams, bytes } : null;
  }
  function gltfDetachMergedMorphBody(entry: any) {
    var v = entry.vertices, body = entry.body, detached: any = {};
    if (!body) return detached;
    for (const name of ["positions", "normals", "tangents"]) {
      var stream = body[name], merged = v?.[name];
      if (stream && merged && stream.buffer === merged.buffer && stream.byteLength < merged.byteLength) {
        detached[name] = merged.buffer;
      }
    }
    return detached;
  }

  function gltfMergeGear(entry: any, pieces: any, modelWeights?: any) {
    var v = entry.vertices;
    if (!entry.body) {
      entry.body = { count: v.count, positions: v.positions, normals: v.normals, uvs: v.uvs, uvs1: v.uvs1, colors: v.colors, tangents: v.tangents, joints: v.joints, weights: v.weights, indices: v.indices };
    }
    var body = entry.body, oldParts: any[] = [body].concat(entry.tail || []), nextTail = pieces || [], nextParts: any[] = [body].concat(nextTail);
    var oldKey = entry.mergedStaticKey, nextKey = gltfMergedStaticKey(v, nextParts);
    var outgoing = oldKey && oldKey === gltfMergedStaticKey(v, oldParts) ? gltfCaptureMergedStatic(v, oldParts) : null;
    // Keep spare merge snapshots weak so inactive model streams can be collected.
    var cache = typeof WeakRef !== "undefined" ? entry.mergedStaticCache?.deref() : null;
    var prior = typeof WeakRef !== "undefined" ? entry.mergedStaticPrior?.deref() : null;
    var validCache = cache?.key && Number.isSafeInteger(cache.bytes) && cache.bytes <= GLTF_MERGED_STATIC_LIMIT ? cache : null;
    var validPrior = prior?.key && Number.isSafeInteger(prior.bytes) && prior.bytes <= GLTF_MERGED_STATIC_LIMIT ? prior : null;
    var reused = nextKey && validCache?.key === nextKey ? validCache : nextKey && validPrior?.key === nextKey ? validPrior : null;
    var reuse = reused?.streams || null;
    var keepPrior = outgoing && validCache && validCache !== reused && validCache !== validPrior && outgoing.bytes + validCache.bytes <= GLTF_MERGED_STATIC_LIMIT ? validCache : null;
    entry.mergedStaticCache = typeof WeakRef !== "undefined" && nextKey && oldKey && outgoing ? new WeakRef({ key: oldKey, streams: outgoing.streams, bytes: outgoing.bytes }) : null;
    entry.mergedStaticPrior = typeof WeakRef !== "undefined" && keepPrior ? new WeakRef(keepPrior) : null;
    var detached = gltfDetachMergedMorphBody(entry);
    entry.tail = nextTail;
    gltfRebuildMerged(entry, reuse);
    entry.mergedStaticKey = nextKey;
    var last = entry.lastFolded, rebasedLast: any = null;
    for (const [name, stride] of [["positions", 3], ["normals", 3], ["tangents", 4]] as any) {
      var oldBuffer = detached[name], stream = body[name];
      if (!oldBuffer || !stream) continue;
      if (entry.tail.length && v[name]) {
        body[name] = v[name].subarray(0, body.count * stride);
      } else if (!entry.tail.length) {
        body[name] = new Float32Array(stream);
        v[name] = body[name];
      }
      var folded = last?.[name];
      if (folded && folded.buffer === oldBuffer && folded.byteLength < oldBuffer.byteLength) {
        if (!rebasedLast) rebasedLast = Object.assign({}, last);
        rebasedLast[name] = body[name];
      }
    }
    if (rebasedLast) entry.lastFolded = rebasedLast;
    gltfFoldMergedGearMorphOverride(entry, modelWeights);
  }

  function gltfFoldMergedGearMorphOverride(entry: any, modelWeights: any) {
    if (modelWeights == null || !entry.skinned || !Array.isArray(entry.tail) || !entry.tail.length) return;
    var v = entry.vertices, body = entry.body, meta = entry.meta;
    var count = body?.count;
    if (!v?.immutable || !Number.isInteger(count) || count <= 0 || meta?.vertexCount !== count || v.count <= count) return;
    if (!(meta.basePositions instanceof Float32Array) || meta.basePositions.length !== count * 3
      || !(meta.baseNormals instanceof Float32Array) || meta.baseNormals.length !== count * 3
      || !(meta.baseTangents instanceof Float32Array) || meta.baseTangents.length !== count * 4) return;
    if (!(v.positions instanceof Float32Array) || v.positions.length !== v.count * 3
      || !(v.normals instanceof Float32Array) || v.normals.length !== v.count * 3
      || !(v.tangents instanceof Float32Array) || v.tangents.length !== v.count * 4) return;
    var override = gltfMorphOverrideWeights(meta, modelWeights);
    var effective = gltfMorphEffectiveWeights(meta, null, entry.lastWeights, override);
    if (!effective || !gltfFoldBudgetTake()) return;
    var n = count;
    var folded = gltfFoldAnimatedMorphStreams(meta, effective, {
      positions: v.positions.subarray(0, n * 3),
      normals: v.normals.subarray(0, n * 3),
      tangents: v.tangents.subarray(0, n * 4),
    });
    body.positions = folded.positions;
    body.normals = folded.normals;
    body.tangents = folded.tangents;
    entry.lastFolded = folded;
    entry.lastWeights = effective;
    entry.override = override;
    entry.overrideFrom = modelWeights || null;
  }

  function gltfBuildMergedStream(parts: any[], total: number, name: string, stride: number) {
    const out = new Float32Array(total * stride);
    let at = 0;
    for (const part of parts) {
      const src = part[name], n = part.count * stride;
      if (src && src.length >= n) out.set(n === src.length ? src : src.subarray(0, n), at);
      else if (name === "colors") out.fill(1, at, at + n);
      else if (name === "tangents") for (let i = at; i < at + n; i += 4) out[i] = out[i + 3] = 1;
      else if (name === "normals") for (let i = at + 1; i < at + n; i += 3) out[i] = 1;
      at += n;
    }
    return out;
  }

  function gltfRebuildMerged(entry: any, staticReuse?: any) {
    var v = entry.vertices, body = entry.body, parts: any[] = [body].concat(entry.tail || []);
    let total = 0, length = 0;
    for (const part of parts) {
      total += part.count;
      length += part.indices?.length || part.count;
    }
    for (const [name, stride] of GLTF_MERGE_STREAMS) {
      if (name === "positions" || name === "normals" || name === "tangents") {
        if (parts.length === 1) { v[name] = body[name]; continue; }
        v[name] = gltfBuildMergedStream(parts, total, name, stride);
        continue;
      }
      if (staticReuse) {
        v[name] = staticReuse[name];
        continue;
      }
      if (name === "uvs1" && !body.uvs1 || name === "colors" && !parts.some(part => part.colors)) { v[name] = undefined; continue; }
      if (parts.length === 1) { v[name] = body[name]; continue; }
      v[name] = gltfBuildMergedStream(parts, total, name, stride);
    }
    if (staticReuse) v.indices = staticReuse.indices;
    else if (parts.length === 1 || !parts.some(part => part.indices?.length)) v.indices = body.indices;
    else {
      const idx = new Uint32Array(length);
      let at = 0, base = 0;
      for (const part of parts) {
        const indices = part.indices;
        for (let i = 0; i < (indices?.length || part.count); i++) idx[at++] = base + (indices?.length ? indices[i] : i);
        base += part.count;
      }
      v.indices = idx;
    }
    v.count = total;
    v.immutable && v.revision++;
    gltfDropVertexCaches(v);
  }

  // A morph fold changes only the body's position, normal and tangent streams.
  // Reuse the merged static streams while their shape still matches the current
  // gear; gear/layout changes enter through gltfMergeGear and take the full path.
  function gltfRebuildMergedMorph(entry: any) {
    var v = entry.vertices, body = entry.body, parts: any[] = [body].concat(entry.tail || []);
    let total = 0, length = 0;
    for (const part of parts) {
      total += part.count;
      length += part.indices?.length || part.count;
    }
    var compatible = parts.length > 1 && v.count === total;
    for (const [name, stride] of GLTF_MERGE_STREAMS) {
      if (name === "positions" || name === "normals" || name === "tangents") continue;
      if (name === "uvs1" && !body.uvs1 || name === "colors" && !parts.some(part => part.colors)) continue;
      if (parts.length > 1 && (!v[name] || v[name].length !== total * stride)) compatible = false;
    }
    if (parts.length === 1 || !parts.some(part => part.indices?.length)) {
      if (v.indices !== body.indices) compatible = false;
    } else if (!v.indices || v.indices.length !== length) compatible = false;
    if (!compatible) {
      gltfRebuildMerged(entry);
      return;
    }
    for (const [name, stride] of GLTF_MERGE_STREAMS) {
      if (name === "positions" || name === "normals" || name === "tangents") {
        v[name] = gltfBuildMergedStream(parts, total, name, stride);
      }
    }
    v.count = total;
    v.immutable && v.revision++;
    gltfDropVertexCaches(v);
  }

  function gltfFoldMergedMorph(entry: any, meta: any, weights: any) {
    var v = entry.vertices, body = entry.body, parts: any[] = [body].concat(entry.tail || []);
    let total = body.count, length = 0;
    if (parts.length < 2 || !Number.isInteger(body.count) || body.count < 0) return null;
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i];
      if (!Number.isInteger(part.count) || part.count < 0) return null;
      total += part.count;
    }
    for (const part of parts) length += part.indices?.length || part.count;
    var compatible = v.count === total;
    for (const [name, stride] of GLTF_MERGE_STREAMS) {
      if (name === "positions" || name === "normals" || name === "tangents") continue;
      if (name === "uvs1" && !body.uvs1 || name === "colors" && !parts.some(part => part.colors)) continue;
      if (!v[name] || v[name].length !== total * stride) compatible = false;
    }
    if (!parts.some(part => part.indices?.length)) {
      if (v.indices !== body.indices) compatible = false;
    } else if (!v.indices || v.indices.length !== length) compatible = false;
    const positionLength = body.count * 3, tangentLength = body.count * 4;
    if (!(meta.basePositions instanceof Float32Array) || meta.basePositions.length !== positionLength
      || !(meta.baseNormals instanceof Float32Array) || meta.baseNormals.length !== positionLength
      || !(meta.baseTangents instanceof Float32Array) || meta.baseTangents.length !== tangentLength
      || !(body.positions instanceof Float32Array) || body.positions.length !== positionLength
      || !(body.normals instanceof Float32Array) || body.normals.length !== positionLength
      || !(body.tangents instanceof Float32Array) || body.tangents.length !== tangentLength) compatible = false;
    if (!compatible) return null;

    var merged: any = {};
    for (const [name, stride] of [["positions", 3], ["normals", 3], ["tangents", 4]] as any) {
      const out = new Float32Array(total * stride), tailStart = body.count * stride;
      let at = tailStart;
      for (let i = 1; i < parts.length; i++) {
        const part = parts[i], n = part.count * stride, src = part[name];
        if (src && src.length >= n) out.set(n === src.length ? src : src.subarray(0, n), at);
        else if (name === "tangents") for (let j = at; j < at + n; j += 4) out[j] = out[j + 3] = 1;
        else if (name === "normals") for (let j = at + 1; j < at + n; j += 3) out[j] = 1;
        at += n;
      }
      merged[name] = out;
    }
    var folded = gltfFoldAnimatedMorphStreams(meta, weights, {
      positions: merged.positions.subarray(0, positionLength),
      normals: merged.normals.subarray(0, positionLength),
      tangents: merged.tangents.subarray(0, tangentLength),
    });
    body.positions = folded.positions;
    body.normals = folded.normals;
    body.tangents = folded.tangents;
    v.positions = merged.positions;
    v.normals = merged.normals;
    v.tangents = merged.tangents;
    v.count = total;
    v.immutable && v.revision++;
    gltfDropVertexCaches(v);
    return folded;
  }

  var GLTF_MORPH_CACHE_KEYS = ["_skinnedLocalBounds", "_localBounds", "_bounds"];
  var GLTF_ANIM_STREAM_KEYS = ["positions", "normals", "tangents", "uvs", "indices", "colors"] as const;

  function gltfDropVertexCaches(vertices: any) {
    for (var i = 0; i < GLTF_MORPH_CACHE_KEYS.length; i++) {
      if (Object.prototype.hasOwnProperty.call(vertices, GLTF_MORPH_CACHE_KEYS[i])) {
        delete vertices[GLTF_MORPH_CACHE_KEYS[i]];
      }
    }
  }

  // Number coercion with fallback for live model fields riding node-anim
  // entries.
  function gltfAnimNumber(value: any, fallback: any) {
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
  function gltfApplyNodeAnimPose(entries: any, nodeTransforms: any) {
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
        var needLocal = Boolean(entry.modelLocalVertices?.positions);
        var local = (nodeMatrix && (!model || needLocal)) ? gltfTransformMorphedStreams(base, nodeMatrix) : base;
        var finalStreams = (model && nodeMatrix && !needLocal)
          ? gltfTransformMorphedStreams(base, sceneMat4Multiply(model, nodeMatrix))
          : (model ? gltfTransformMorphedStreams(local, model) : local);
        for (const key of GLTF_ANIM_STREAM_KEYS) {
          if (finalStreams[key]) entry.vertices[key] = finalStreams[key];
          if (local[key] && needLocal) entry.modelLocalVertices[key] = local[key];
        }
        if (needLocal) entry.modelLocalVertices.count = meta.vertexCount;
        gltfDropVertexCaches(entry.vertices);
        entry.lastNodeMatrix = nodeMatrix ? gltfCopyMat4(nodeMatrix) : null;
        entry.lastModelMatrix = model ? gltfCopyMat4(model) : null;
      } else if ((entry.kind === "points" || entry.kind === "lines") && entry.object &&
          (gltfMatrixChanged(entry.lastNodeMatrix, nodeMatrix) || gltfMatrixChanged(entry.lastModelMatrix, entry.modelMatrix || null))) {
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
        for (const key of ["x", "y", "z", "rotationX", "rotationY", "rotationZ"])
          target[key] = gltfAnimNumber(entry.modelBase?.[key], 0);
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
  function gltfApplyAnimatedMorphPose(entries: any, animatedWeights: any, nodeTransforms: any, modelWeights?: any) {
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
        var skinnedFold: any;
        if (entry.body) {
          // The common merged-gear path folds directly into fresh merged streams.
          skinnedFold = gltfFoldMergedMorph(entry, meta, effective);
          if (!skinnedFold) {
            skinnedFold = gltfFoldAnimatedMorphStreams(meta, effective);
            entry.body.positions = skinnedFold.positions;
            entry.body.normals = skinnedFold.normals;
            entry.body.tangents = skinnedFold.tangents;
            gltfRebuildMergedMorph(entry);
          }
        } else {
          skinnedFold = gltfFoldAnimatedMorphStreams(meta, effective);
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
      var foldedStreams = { positions: folded.positions, normals: folded.normals, tangents: folded.tangents, indices: entry.vertices.indices, uvs: meta.baseUVs, uvs1: meta.baseUVs1, colors: meta.baseColors };
      var local = nodeMatrix ? gltfTransformMorphedStreams(foldedStreams, nodeMatrix) : foldedStreams;
      var finalStreams = modelMatrix ? gltfTransformMorphedStreams(local, modelMatrix) : local;
      for (const key of ["positions", "normals", "tangents", "indices", "uvs", "uvs1", "colors"] as const) {
        entry.vertices[key] = finalStreams[key];
        if (entry.modelLocalVertices?.positions) entry.modelLocalVertices[key] = local[key];
      }
      if (entry.modelLocalVertices?.positions) entry.modelLocalVertices.count = meta.vertexCount;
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
  function gltfNodeTransform(node: any) {
    if (node.matrix) {
      return new Float32Array(node.matrix);
    }

    var t = node.translation || [0, 0, 0];
    var r = node.rotation    || [0, 0, 0, 1];
    var s = node.scale       || [1, 1, 1];

    return sceneTRSToMat4(t, r, s);
  }

  // Transform a vec3 position by a 4x4 matrix (w=1 homogeneous).
  function gltfTransformPoint(m: any, x: any, y: any, z: any) {
    return {
      x: m[0] * x + m[4] * y + m[8]  * z + m[12],
      y: m[1] * x + m[5] * y + m[9]  * z + m[13],
      z: m[2] * x + m[6] * y + m[10] * z + m[14],
    };
  }

  // Transform a vec3 direction by upper-left 3x3 of a 4x4 matrix.
  function gltfTransformDirection(m: any, x: any, y: any, z: any) {
    return {
      x: m[0] * x + m[4] * y + m[8]  * z,
      y: m[1] * x + m[5] * y + m[9]  * z,
      z: m[2] * x + m[6] * y + m[10] * z,
    };
  }

  function gltfTransformNormal(nm: any, x: any, y: any, z: any) {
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

  function gltfLinearToSRGB(value: any) {
    value = Math.max(0, Math.min(1, value || 0));
    return value <= 0.0031308
      ? value * 12.92
      : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
  }

  function gltfBaseColorToHex(factor: any) {
    let hex = "#";
    for (let i = 0; i < 3; i++)
      hex += Math.round(gltfLinearToSRGB(factor[i]) * 255).toString(16).padStart(2, "0");
    return hex;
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

  // Descriptor slot, channels, role and optional source slot. UV selection
  // and sampling both use gltfMaterialTextureInfos, including extension maps.
  const GLTF_TEXTURE_SLOTS = [
    ["baseColor", "rgba", "base-color"], ["normal", "rgb", "normal"],
    ["roughness", "g", "roughness", "metallicRoughness"], ["metalness", "b", "metalness", "metallicRoughness"],
    ["occlusion", "r", "ambient-occlusion"], ["emissive", "rgb", "emissive"],
    ["diffuseTransmission", "a", "diffuse-transmission"], ["diffuseTransmissionColor", "rgb", "diffuse-transmission-color"],
    ["specularIntensity", "a", "specular-intensity", "specular"], ["specularColor", "rgb", "specular-color"],
    ["thickness", "g"], ["clearcoat", "r"], ["clearcoatRoughness", "g"],
    ["clearcoatNormal", "rgb", "normal"], ["sheenColor", "rgb", "albedo"],
    ["sheenRoughness", "a"], ["transmission", "r"], ["iridescence", "r"],
    ["iridescenceThickness", "g"], ["anisotropy", "rg"],
  ];

  function gltfImageIsPortableRaster(image: any) {
    const mime = String(image?.mimeType || "").toLowerCase();
    const uri = String(image?.uri || "").split(/[?#]/, 1)[0].toLowerCase();
    return mime === "image/png" || mime === "image/jpeg" ||
      /^data:image\/(?:png|jpeg);/i.test(String(image?.uri || "")) || /\.(?:png|jpe?g)$/.test(uri);
  }

  function gltfResolveTextureSource(gltf: any, textureInfo: any, binaryBuffer: any) {
    var texture = gltf.textures?.[textureInfo?.index];
    if (!texture) return { uri: "", basisSource: null, basisImage: null };
    const basisExtension = gltfExtension(texture, "KHR_texture_basisu");
    const image = texture.source == null ? null : gltf.images?.[texture.source];
    const basisImage = Number.isInteger(basisExtension?.source) ? gltf.images?.[basisExtension.source] : null;
    const basisSource: BasisSource | null = basisImage?.[gltfBasisKey] ?? image?.[gltfBasisKey] ?? null;
    let fallback = image;
    if (basisExtension && fallback && !gltfImageIsPortableRaster(fallback)) fallback = null;
    if ((!fallback || fallback === basisImage) && basisImage && gltfImageIsPortableRaster(basisImage)) fallback = basisImage;
    if (!fallback && !basisSource && basisExtension) {
      console.warn("[gosx] glTF texture uses KHR_texture_basisu without a prepared source, skipping map.");
    }
    if (!fallback) return { uri: "", basisSource, basisImage };
    if (fallback.uri) return { uri: fallback.uri, basisSource, basisImage };
    if (fallback.bufferView != null && (fallback !== basisImage || gltfImageIsPortableRaster(fallback))) {
      return { uri: gltfCreateBlobURLFromBufferView(gltf, fallback, binaryBuffer), basisSource, basisImage };
    }
    return { uri: "", basisSource, basisImage };
  }

  function gltfResolveTexture(gltf: any, textureInfo: any, binaryBuffer: any) {
    return gltfResolveTextureSource(gltf, textureInfo, binaryBuffer).uri;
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

  function gltfCreateBlobURLFromBufferView(gltf: any, image: any, binaryBuffer: any) {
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

  type GLTFMaterial = ReturnType<typeof gltfDefaultPBRMaterial> & Record<string, unknown>;
  function gltfExtractMaterial(gltf: any, materialIndex: any, binaryBuffer: any): GLTFMaterial {
    if (materialIndex == null || !gltf.materials || materialIndex >= gltf.materials.length) {
      return gltfDefaultPBRMaterial();
    }
    var mat = gltf.materials[materialIndex];
    var pbr = mat.pbrMetallicRoughness || {};
    var baseColorFactor = pbr.baseColorFactor || [1, 1, 1, 1];

    const specular = gltfExtension(mat, "KHR_materials_specular");
    const volume = gltfExtension(mat, "KHR_materials_volume");
    var emissiveColor = gltfColor3Property(mat.emissiveFactor, [0, 0, 0]);
    var emissiveExtension = gltfExtension(mat, "KHR_materials_emissive_strength");
    const emissiveStrength = gltfExtensionFactor(emissiveExtension, "emissiveStrength", 1, 0, 1000);
    var normalScale = Number.isFinite(mat.normalTexture?.scale) ? mat.normalTexture.scale : 1.0;
    var occlusionStrength = Number.isFinite(mat.occlusionTexture?.strength)
      ? Math.max(0, Math.min(1, mat.occlusionTexture.strength)) : 1.0;
    var effectiveAlphaMode = mat.alphaMode || "OPAQUE";
    var effectiveOpacity = effectiveAlphaMode === "OPAQUE" ? 1 : baseColorFactor[3];
    var alphaCutoff = 0.5;
    if (effectiveAlphaMode === "MASK" && Number.isFinite(mat.alphaCutoff) && mat.alphaCutoff >= 0) alphaCutoff = mat.alphaCutoff;

    const textureInfos = gltfMaterialTextureInfos(mat);
    const textureDescriptors: any = {}, perMapTransforms: any = {}, urls: any = {};
    for (const [slot, channels, role = "data", source = slot] of GLTF_TEXTURE_SLOTS) {
      const info = textureInfos[source];
      if (!info) continue;
      const resolved = gltfResolveTextureSource(gltf, info, binaryBuffer);
      const uri = urls[slot] = resolved.uri;
      if (!uri && !resolved.basisSource) continue;
      const sampler = gltf.samplers?.[gltf.textures[info.index].sampler];
      const colorSpace = ["baseColor", "emissive", "specularColor", "sheenColor", "diffuseTransmissionColor"].includes(slot) ? "srgb" : "linear";
      const descriptor: any = textureDescriptors[slot] = { uri, role, colorSpace, channels, view: "2d" };
      if (resolved.basisSource) {
        // Symbol properties survive runtime object copies but remain absent
        // from JSON material hashes and serialized scene payloads.
        Object.defineProperty(descriptor, gltfBasisKey, { value: resolved.basisSource, enumerable: false });
        if (!uri) {
          // Keep fallback creation lazy: capable native consumers can use the
          // compressed source without allocating a PNG first. The resolver is
          // intentionally non-enumerable for the same hash/transport reason.
          Object.defineProperty(descriptor, "fallbackURI", {
            enumerable: false,
            value: async () => {
              const png = await resolved.basisSource.fallbackPNG();
              const fallback = URL.createObjectURL(new Blob([png], { type: "image/png" }));
              const keeper = gltfBlobURLKeepers.get(gltf);
              if (keeper) {
                const embedded = gltfEmbeddedImageURLs.get(gltf);
                if (embedded) embedded.set(resolved.basisImage || resolved.basisSource, fallback);
              }
              return fallback;
            },
          });
        }
      }
      for (const axis of ["wrapS", "wrapT"]) {
        const value = sampler?.[axis];
        descriptor[axis] = value === 33071 || value === 33648 ? value : 10497;
      }
      const transform = gltfTextureTransformData(info);
      if (transform) {
        transform.matrix = gltfTextureTransformMatrix(info);
        perMapTransforms[slot] = descriptor.uvTransform = transform;
      }
    }
    const record: GLTFMaterial = {
      kind: "standard", color: gltfBaseColorToHex(baseColorFactor),
      roughness: pbr.roughnessFactor ?? 1, metalness: pbr.metallicFactor ?? 1,
      opacity: effectiveOpacity, emissive: emissiveStrength, emissiveColor,
      texture: urls.baseColor || "", normalMap: urls.normal || "", normalScale,
      roughnessMap: urls.roughness || "", metalnessMap: urls.metalness || "",
      occlusionMap: urls.occlusion || "", occlusionStrength, emissiveMap: urls.emissive || "",
      specularIntensityMap: urls.specularIntensity || "", specularColorMap: urls.specularColor || "",
      alphaMode: effectiveAlphaMode, doubleSided: mat.doubleSided || false,
    };
    for (const slot of ["clearcoat", "clearcoatRoughness", "clearcoatNormal", "sheenColor",
        "sheenRoughness", "transmission", "diffuseTransmission", "diffuseTransmissionColor", "iridescence", "iridescenceThickness", "anisotropy"]) {
      if (urls[slot]) record[slot + "Map"] = urls[slot];
    }
    if (effectiveAlphaMode === "MASK") record.alphaCutoff = alphaCutoff;
    if (Object.keys(textureDescriptors).length) record.textureDescriptors = textureDescriptors;

    var clearcoat = gltfExtension(mat, "KHR_materials_clearcoat");
    if (clearcoat) {
      record.clearcoat = gltfExtensionFactor(clearcoat, "clearcoatFactor", 0, 0, 1);
      record.clearcoatRoughness = gltfExtensionFactor(clearcoat, "clearcoatRoughnessFactor", 0, 0, 1);
      if (Number.isFinite(clearcoat.clearcoatNormalTexture?.scale)) record.clearcoatNormalScale = clearcoat.clearcoatNormalTexture.scale;
      else if (urls.clearcoatNormal) record.clearcoatNormalScale = 1.0;
    }
    var sheen = gltfExtension(mat, "KHR_materials_sheen");
    if (sheen) {
      var sheenColor = sheen.sheenColorFactor;
      record.sheen = Array.isArray(sheenColor) && sheenColor.length >= 3
        ? Math.max(0, Math.min(1, Math.max(Number(sheenColor[0]) || 0, Number(sheenColor[1]) || 0, Number(sheenColor[2]) || 0))) : 0;
      record.sheenColor = gltfColor3Property(sheenColor, [0, 0, 0]);
      record.sheenRoughness = gltfExtensionFactor(sheen, "sheenRoughnessFactor", 0, 0, 1);
    }
    const diffuse = gltfExtension(mat, "KHR_materials_diffuse_transmission");
    if (diffuse) {
      record.diffuseTransmission = gltfExtensionFactor(diffuse, "diffuseTransmissionFactor", 0, 0, 1);
      const tint = gltfExtensionColor3(diffuse, "diffuseTransmissionColorFactor");
      record.diffuseTransmissionColor = tint ? tint.map(c => Math.min(1, c)) : [1, 1, 1];
    }
    var transmission = gltfExtension(mat, "KHR_materials_transmission");
    if (transmission) record.transmission = gltfExtensionFactor(transmission, "transmissionFactor", 0, 0, 1);
    if (volume) Object.assign(record, {
      thickness: Math.max(0, Number.isFinite(volume.thicknessFactor) ? volume.thicknessFactor : 0),
      thicknessMap: urls.thickness,
      attenuationDistance: Math.max(0, Number.isFinite(volume.attenuationDistance) ? volume.attenuationDistance : 0),
      attenuationColor: Array.isArray(volume.attenuationColor) ? volume.attenuationColor.slice(0, 3) : [1, 1, 1],
    });
    var iridescence = gltfExtension(mat, "KHR_materials_iridescence");
    if (iridescence) {
      record.iridescence = gltfExtensionFactor(iridescence, "iridescenceFactor", 0, 0, 1);
      const { iridescenceIor: ior, iridescenceThicknessMinimum: min, iridescenceThicknessMaximum: max } = iridescence;
      record.iridescenceIOR = Number.isFinite(ior) && ior > 0 ? ior : 1.3;
      record.iridescenceThicknessMin = Number.isFinite(min) && min >= 0 ? min : 100;
      record.iridescenceThicknessMax = Number.isFinite(max) && max >= 0 ? max : 400;
    }
    var anisotropy = gltfExtension(mat, "KHR_materials_anisotropy");
    if (anisotropy) {
      var strength = gltfExtensionFactor(anisotropy, "anisotropyStrength", 0, 0, 1);
      var rotation = Number(anisotropy.anisotropyRotation) || 0;
      record.anisotropy = Math.max(-1, Math.min(1, strength * Math.cos(2 * rotation)));
      record.anisotropyStrength = strength;
      record.anisotropyRotation = rotation;
    }
    var dispersionExt: any = gltfExtension(mat, "KHR_materials_dispersion");
    if (dispersionExt) (record as any).dispersion = Number.isFinite(dispersionExt.dispersion) && dispersionExt.dispersion >= 0 ? dispersionExt.dispersion : 0;
    if (specular) {
      record.specularIntensity = gltfExtensionStrictFactor(specular, "specularFactor", 1, 0, 1);
      record.specularColor = gltfExtensionColor3(specular, "specularColorFactor") || [1, 1, 1];
    }
    var ior = gltfExtension(mat, "KHR_materials_ior");
    if (ior) {
      const value = ior.ior;
      record.ior = value === 0 || Number.isFinite(value) && value >= 1 ? value : 1.5;
    }
    if (gltfExtension(mat, "KHR_materials_unlit")) record.unlit = true;
    var uvMatrix = gltfTextureTransformMatrix(pbr.baseColorTexture);
    var normalTransform = !uvMatrix && gltfExtension(mat.normalTexture, "KHR_texture_transform");
    if (normalTransform && Array.isArray(normalTransform.scale)) {
      record.normalUVScale = [0, 1].map(function(axis) {
        var value = normalTransform.scale[axis];
        return Number.isFinite(value) ? value : 1;
      });
    }
    if (uvMatrix) record.uvTransform = uvMatrix;
    var uvInfo = gltfResolveUVSet(mat);
    record.uvSet = uvInfo.uvSet;
    record.texCoords = uvInfo.sets;
    if (Object.keys(perMapTransforms).length) record.textureTransforms = perMapTransforms;
    if (uvInfo.secondary >= 0) {
      record.uvSet1 = uvInfo.secondary;
      record.occlusionTexCoord = uvInfo.sets.occlusion === uvInfo.secondary ? 1 : 0;
      record.emissiveTexCoord = uvInfo.sets.emissive === uvInfo.secondary ? 1 : 0;
    }
    if (uvInfo.mixed && !mat.__gosxUVWarned) {
      Object.defineProperty(mat, "__gosxUVWarned", { value: true, enumerable: false });
      console.warn("[gosx] glTF material " + JSON.stringify(mat.name || String(materialIndex)) + " reads maps from different UV sets (" + JSON.stringify(uvInfo.sets) + "); primary TEXCOORD_" + uvInfo.uvSet + ".");
    }
    return record;
  }

  // ---------------------------------------------------------------------------
  // Mesh node extraction — produces objects for the scene asset
  // ---------------------------------------------------------------------------

  // Synthesized primitive id: an authored mesh name wins over the positional
  // "mesh-<index>" form, and idSuffix marks instanced copies.
  function gltfPrimitiveID(mesh: any, meshIndex: any, channel: any, p: any, suffix: any) {
    return (mesh.name || ("mesh-" + meshIndex)) + "-" + channel + "-" + p + suffix;
  }

  // Shared alpha-pass gate: BLEND or sub-unit opacity renders in the alpha
  // pass, except MASK. MASK belongs to opaque/depth-writing routing and
  // carries the authored alphaCutoff into the color renderers' coverage
  // discard. Cutout-shadow rendering remains a separate capability. One
  // predicate backs the points/lines blendMode strings and the mesh
  // renderPass so the three sites cannot drift apart.
  function gltfIsAlphaMaterial(material: any) {
    if (material.alphaMode === "MASK") {
      return false;
    }
    return material.alphaMode === "BLEND" || material.opacity < 0.999;
  }

  // Node-identity suffix appended only when the node's mesh is reused by
  // multiple reachable nodes; empty otherwise.
  function gltfNodeSuffix(sharedMeshes: any, nodeIndex: any) {
    return sharedMeshes ? "-n" + nodeIndex : "";
  }

  function gltfAnimationMatrices(nodeIndex: number, instance: any, world: any) {
    return {
      nodeIndex,
      instanceMatrix: instance ? gltfCopyMat4(instance) : null,
      nodeMatrix: gltfCopyMat4(world),
    };
  }

  function gltfExtractMeshNode(gltf: any, meshIndex: any, binaryBuffer: any, worldTransform: any, result: any, skinIndex: any, node: any, idSuffix: any, nodeIndex: any, instanceMatrix: any, animateTRSFlag: any, instanceBatch?: any) {
    var mesh = gltf.meshes[meshIndex];
    if (!mesh) return;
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

      if (mode === 0 || mode === 1 || mode === 2 || mode === 3) {
        const points = mode === 0;
        const id = primitive.attributes?.POSITION;
        if (id == null) continue; // Attribute-only overlay.
        const local = gltfReadAccessor(gltf, id, binaryBuffer);
        const count = local.length / 3;
        if (count < (points ? 1 : 2)) continue;
        const positions = gltfTransformPositions(local, worldTransform);
        const order = gltfReadIndices(gltf, primitive, binaryBuffer, count);
        const entry: any = {
          id: gltfPrimitiveID(mesh, meshIndex, points ? "points" : "lines", p, suffix),
          color: material.color || (points ? "#ffffff" : "#cccccc"),
          opacity: material.opacity ?? 1,
          blendMode: gltfIsAlphaMaterial(material) ? "alpha" : "",
        };
        // The transform leaves the local stream pristine. Retain it in draw
        // order for points. Line segments still address the original order.
        if (animateTRS) entry._nodeAnim = {
          ...gltfAnimationMatrices(nodeIndex, instanceMatrix, worldTransform),
          basePositions: points && order ? gltfGatherStream(local, order, 3) : new Float32Array(local),
        };
        if (points) {
          entry.size = 1;
          entry.depthWrite = material.alphaMode !== "BLEND";
          entry.attenuation = false;
          entry.sizes = [];
          entry.colors = [];
          gltfReadPointStreams(entry, gltf, primitive, binaryBuffer, count, positions, order);
          result.points.push(gltfApplyScene3DExtras(entry, extras, GLTF_POINT_EXTRA_KEYS));
        } else {
          entry.kind = "lines";
          entry.points = gltfPositionsToLinePoints(positions);
          entry.lineSegments = gltfLineSegments(mode, count, order);
          entry.material = material;
          result.objects.push(gltfApplyScene3DExtras(entry, extras, GLTF_OBJECT_EXTRA_KEYS));
          result.materials.push(material);
        }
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
        : mesh.weights;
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
          instanced: suffix.indexOf("-inst-") === 0,
          ...gltfAnimationMatrices(nodeIndex, instanceMatrix, worldTransform),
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
    const instancing = node.extensions?.EXT_mesh_gpu_instancing;
    if (!instancing) return null;
    // Preflight established a common positive count, even for custom-only attributes.
    const attrs = instancing.attributes;
    const count = gltf.accessors[attrs[Object.keys(attrs)[0]]].count;
    const stream = (...names: string[]) => gltfReadPrimitiveAttribute(gltf, instancing, names, binaryBuffer);
    const t = stream("TRANSLATION")?.values, r = stream("ROTATION")?.values, s = stream("SCALE")?.values;
    const matrices = [];
    for (let i = 0; i < count; i++) {
      matrices.push(gltfNodeTransform({
        translation: t?.subarray(i * 3, i * 3 + 3),
        rotation: r?.subarray(i * 4, i * 4 + 4),
        scale: s?.subarray(i * 3, i * 3 + 3),
      }));
    }
    return { matrices, colors: gltfNormalizeColorAttribute(stream("_COLOR_0", "COLOR_0")), count };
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
      out += byte.toString(16).padStart(2, "0");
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

  function gltfWalkNode(gltf: any, nodeIndex: any, binaryBuffer: any, parentTransform: any, result: any, animatedTRS: any, inheritedAnimated: any, sharedMeshes: any) {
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
      var nodeSuffix = gltfNodeSuffix(sharedMeshes.get(node.mesh)?.nodes > 1, nodeIndex);
      var instData = gltfInstanceData(gltf, node, binaryBuffer);
      if (instData) {
        var animateMorphNode = gltfRetainMorphs || gltfNodeHasWeightAnimation(gltf, nodeIndex);
        if (gltfCanBatch(gltf, node, animated, animateMorphNode)) {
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

  function gltfExtractAnimations(gltf: any, binaryBuffer: any) {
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

  function gltfExtractSkin(gltf: any, skinIndex: any, binaryBuffer: any) {
    if (skinIndex == null || !gltf.skins || skinIndex >= gltf.skins.length) {
      return null;
    }
    var skin = gltf.skins[skinIndex];
    var joints = Array.isArray(skin.joints) ? skin.joints.slice() : [];
    if (joints.length > GLTF_MAX_SKIN_JOINTS) {
      throw new Error("[gosx] glTF skin " + JSON.stringify(skin.name || String(skinIndex)) + " has " + joints.length + " joints; the maximum supported is " + GLTF_MAX_SKIN_JOINTS + ".");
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
    "KHR_draco_mesh_compression",
    "KHR_texture_basisu",
    "EXT_mesh_gpu_instancing",
    "KHR_materials_emissive_strength",
    "KHR_materials_ior",
    "KHR_materials_volume",
    "KHR_materials_clearcoat",
    "KHR_materials_sheen",
    "KHR_materials_transmission",
    "KHR_materials_diffuse_transmission",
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

  function gltfExtensionIsUnsupported(name: any) {
    return GLTF_SUPPORTED_EXTENSIONS.indexOf(name) === -1;
  }

  // A required extension the loader lacks fails the load, naming its JSON path
  // and the extension: the asset would otherwise show wrong. An extension that
  // is only used (the asset has a fallback) loads, with one warning.
  function gltfCheckExtensions(gltf: any) {
    var required = gltf && Array.isArray(gltf.extensionsRequired) ? gltf.extensionsRequired : [];
    var failures = [];
    for (var i = 0; i < required.length; i++) {
      if (gltfExtensionIsUnsupported(required[i])) {
        failures.push("extensionsRequired[" + i + "] " + JSON.stringify(required[i]));
      }
    }
    if (failures.length) {
      throw new Error(
        "glTF requires an extension this loader does not support: " + failures.join(", ")
      );
    }
    var used = gltf && Array.isArray(gltf.extensionsUsed) ? gltf.extensionsUsed : [];
    var ignored = used.filter(function (name: any) {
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
      var sharedMeshes = gltfValidateDocument(gltf, gltfRetainMorphs, binaryBuffer);
      var result = {
        objects: [] as any,
        instancedMeshes: [] as any,
        points: [] as any,
        materials: [] as any,
        lights: [] as any,
        labels: [] as any,
        sprites: [] as any,
        animations: [] as any,
        skins: [] as any,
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

  // Collect patchable point attributes from an overlay document, keyed by the
  // entry id the base extraction will produce for the same mesh name and
  // primitive index. Only mode-0 (points) primitives participate; an overlay
  // mesh may carry COLOR_0, POSITION, or both, and needs no other attributes.
  function gltfCollectPointOverlay(gltf: any, binaryBuffer: any, retain = gltfRetainMorphs) {
    const uses = gltfValidateDocument(gltf, retain, binaryBuffer, true);
    const out: Record<string, any> = {};
    function visit(index: number, parent: any) {
      const node = gltf.nodes[index];
      const world = sceneMat4Multiply(parent, gltfNodeTransform(node));
      const mesh = gltf.meshes?.[node.mesh];
      for (const [p, primitive] of (mesh?.primitives || []).entries()) {
        const attrs = primitive.attributes;
        if (primitive.mode !== 0 || !attrs) continue;
        const count = gltf.accessors?.[attrs.POSITION ?? attrs.COLOR_0 ?? attrs._POINT_SIZE]?.count;
        if (!count) continue;
        const positions = attrs.POSITION == null ? null :
          gltfTransformPositions(gltfReadAccessor(gltf, attrs.POSITION, binaryBuffer), world);
        // Match the authored override or the same synthesized ID as the base.
        const { id } = gltfCollectScene3DExtras(node, mesh, primitive);
        const suffix = gltfNodeSuffix(uses.get(node.mesh)!.nodes > 1, index);
        const key = typeof id === "string" && id || gltfPrimitiveID(mesh, node.mesh, "points", p, suffix);
        const order = gltfReadIndices(gltf, primitive, binaryBuffer, count);
        out[key] = gltfReadPointStreams({}, gltf, primitive, binaryBuffer, count, positions, order);
      }
      for (const child of node.children || []) visit(child, world);
    }
    for (const root of gltf.scenes?.[gltf.scene ?? 0]?.nodes || []) visit(root, SCENE_IDENTITY_MAT4);
    return out;
  }

  function gltfReadPointStreams(entry: any, gltf: any, primitive: any, binaryBuffer: any, count: number, positions: any, order: any) {
    const colors = gltfNormalizeColorAttribute(gltfReadPrimitiveAttribute(gltf, primitive, ["COLOR_0"], binaryBuffer), true);
    const sizes = gltfPointSizeBuffer(gltf, primitive, binaryBuffer, count);
    entry.count = order?.length ?? count;
    gltfSetPointStreams(entry, { positions, colors, sizes }, order);
    return entry;
  }

  // Point extraction and overlay updates must keep the cache aliases in sync.
  const GLTF_POINT_PATCH_FIELDS = [
    ["colors", "_cachedColors", 4], ["positions", "_cachedPos", 3], ["sizes", "_cachedSizes", 1],
  ] as const;

  function gltfSetPointStreams(entry: any, streams: any, order?: any) {
    for (const [field, cache, width] of GLTF_POINT_PATCH_FIELDS) {
      const values = streams[field];
      if (values) entry[field] = entry[cache] = order ? gltfGatherStream(values, order, width) : values;
    }
  }

  // Patch base point entries in place. A count mismatch means the base and
  // overlay were built from different layer sets; the entry keeps its base
  // attributes so the scene stays renderable, and the skew is reported once
  // per entry rather than corrupting the buffers.
  function gltfApplyPointOverlay(scene: any, overlay: any) {
    for (const entry of scene?.points || []) {
      const patch = overlay[entry.id];
      if (!patch) continue;
      if (patch.count !== entry.count) {
        console.warn("[gosx] glb overlay skipped " + entry.id + ": overlay has " + patch.count + " points, base has " + entry.count);
        continue;
      }
      gltfSetPointStreams(entry, patch);
    }
    return scene;
  }

  // ---------------------------------------------------------------------------
  // External buffer fetching for .gltf (non-binary) files
  // ---------------------------------------------------------------------------

  // One model-side GET policy: same-origin credentials and one error shape.
  // kind names the asset role in the thrown message so each error stays
  // byte-identical to the inline copies it replaces.
  function gltfAbortError() {
    if (typeof DOMException !== "undefined") {
      try {
        return new DOMException("glTF load canceled", "AbortError");
      } catch (_error) {}
    }
    var err: any = new Error("glTF load canceled");
    err.name = "AbortError";
    return err;
  }
  function gltfThrowIfAborted(signal: any) {
    if (signal && signal.aborted) throw gltfAbortError();
  }
  async function gltfFetchModelResource(url: any, kind: any, signal?: any) {
    gltfThrowIfAborted(signal);
    var response = await fetch(url, signal ? { credentials: "same-origin", signal: signal } : { credentials: "same-origin" });
    if (!response.ok) {
      throw new Error("Failed to fetch " + kind + ": " + url + " (HTTP " + response.status + ")");
    }
    return response;
  }

  async function gltfFetchExternalBuffers(gltf: any, baseURL: any, embeddedBuffer: any, signal?: any) {
    var declarations = gltf && gltf.buffers;
    if (declarations != null && !Array.isArray(declarations)) {
      throw new Error("glTF buffers are invalid");
    }
    if (!Array.isArray(declarations) || !declarations.length) {
      return embeddedBuffer == null ? null : embeddedBuffer;
    }
    var pending = new Array(declarations.length);
    for (var i = 0; i < declarations.length; i++) {
      var declaration = declarations[i];
      if (!declaration || typeof declaration !== "object") {
        throw new Error("glTF buffer " + i + " is unavailable");
      }
      var uri = typeof declaration.uri === "string" ? declaration.uri.trim() : "";
      if (!uri && i === 0 && embeddedBuffer != null) {
        pending[i] = embeddedBuffer;
      } else if (uri) {
        pending[i] = gltfFetchModelResource(/^data:/i.test(uri) ? uri : new URL(uri, baseURL).toString(), "glTF buffer " + i, signal).then((r: any) => r.arrayBuffer());
      } else if (declaration.extensions?.EXT_meshopt_compression?.fallback === true) {
        pending[i] = null;
      } else {
        throw new Error("glTF buffer " + i + " has no URI or embedded data");
      }
    }
    var buffers = await Promise.all(pending);
    for (var i = 0; i < buffers.length; i++) {
      var data = buffers[i];
      if (data == null) continue;
      var declaredLength = gltfBufferByteLength(i, declarations[i].byteLength, data.byteLength);
      if (i === 0 && data === embeddedBuffer && data.byteLength > declaredLength + 3) {
        throw new Error("glTF buffer 0 embedded BIN has more than 3 padding bytes");
      }
    }
    return buffers.length === 1 ? buffers[0] : buffers;
  }

  function gltfAbsoluteURL(url: any) {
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
  function gltfLowerToken(value: any) {
    return String(value || "").trim().toLowerCase();
  }

  function gltfVariantQualityRank(quality: any) {
    var rank = (GLTF_VARIANT_QUALITY_RANK as any)[gltfLowerToken(quality)];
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
  function gltfTextureVariantTokens(context: any) {
    if (!context || context.uploadReady !== true || !Array.isArray(context.tokens) || !context.tokens.length) {
      return null;
    }
    var set: Record<string, any> = {};
    for (var i = 0; i < context.tokens.length; i++) {
      set[gltfLowerToken(context.tokens[i])] = true;
    }
    return set;
  }

  function gltfTextureVariantContext(value: any) {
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
  function gltfVariantTableKeys(resolved: any, authored: any) {
    var keys: any[] = [];
    function push(value: any) {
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
  function gltfVariantOutranks(candidate: any, best: any) {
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
      const diffuse = gltfExtension(material, "KHR_materials_diffuse_transmission");
      if (diffuse) {
        add(diffuse.diffuseTransmissionTexture, "mask", "linear", true);
        add(diffuse.diffuseTransmissionColorTexture, "base-color", "srgb");
      }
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

  function gltfResolveExternalImageURIs(gltf: any, baseURL: any, variantContext: any) {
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

  function sceneGLTFAssetFormat(url: any) {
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

  async function gltfAwaitVariant(ready: Promise<any>, signal: any) {
    if (!signal) return ready;
    gltfThrowIfAborted(signal);
    let cancel: () => void;
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(gltfAbortError());
      signal.addEventListener("abort", cancel, { once: true });
    });
    try {
      return await Promise.race([ready, aborted]);
    } finally {
      signal.removeEventListener("abort", cancel!);
    }
  }

  async function sceneLoadGLTFModel(url: any, variantContext: any, retainMorphs?: boolean, options?: any) {
    const loadSignal = options?.signal, loadScope = options?.scope;
    var isGLB = sceneGLTFAssetFormat(url) === "glb";
    var assetURL = gltfAbsoluteURL(url);
    // Start backend settlement alongside network I/O. A mounted caller passes
    // its deferred renderer scope; direct/preload callers pass nothing and stay
    // deliberately neutral.
    var variantContextPromise = variantContext == null
      ? Promise.resolve(null)
      : Promise.resolve(variantContext).then(gltfTextureVariantContext, function(): any { return null; });

    const workerAPI = typeof window !== "undefined" && (window as any).__gosx_scene3d_gltf_worker;
    async function loadDocument(src: string, base: string, kind: string, inline = false): Promise<any> {
      const response = await gltfFetchModelResource(src, kind, loadSignal);
      const opts = { retainMorphs, overlay: kind === "GLB", extractStatic: true, signal: loadSignal, scope: loadScope, inline };
      let parsed;
      try {
        if (kind === "glTF") {
          parsed = { json: await response.json(), binaryBuffer: null };
        } else {
          const buffer = await response.arrayBuffer();
          gltfThrowIfAborted(loadSignal);
          parsed = workerAPI?.decodeGLB
            ? await workerAPI.decodeGLB(buffer, { ...opts, deferExternal: !!workerAPI.decodeDocument })
            : sceneParseGLB(buffer);
        }
        // Defer early buffer errors until settlement without delaying successful decodes.
        const buffers = await gltfFetchExternalBuffers(parsed.json, base, parsed.binaryBuffer, loadSignal)
          .catch(async error => {
            await gltfAwaitVariant(variantContextPromise, loadSignal);
            throw error;
          });
        gltfThrowIfAborted(loadSignal);
        if (workerAPI?.decodeDocument && (kind === "glTF" || parsed.json.buffers?.some((b: any) => b.uri))) {
          parsed = await workerAPI.decodeDocument(parsed.json, buffers, opts);
        } else parsed.binaryBuffer = buffers;
      } catch (error: any) {
        gltfThrowIfAborted(loadSignal);
        // Recover all transferred sources, including the BIN of a mixed GLB.
        if (!inline && error?.transport && error.transferred && error.detached) return loadDocument(src, base, kind, true);
        throw error;
      }
      gltfThrowIfAborted(loadSignal);
      gltfSeedStaticGeometry(parsed);
      if (typeof gltfPrepareCodecs === "function") {
        const codecs = options?.codecs ?? (globalThis as any).__gosx_scene3d_gltf_codecs;
        await gltfPrepareCodecs(parsed, base, codecs, loadSignal);
      }
      return parsed;
    }

    const parsed = await loadDocument(url, assetURL, isGLB ? "GLB" : "glTF");
    const baseSrc = isGLB && gltfPointOverlayBaseSrc(parsed.json);
    const baseURL = baseSrc ? new URL(baseSrc, assetURL).toString() : assetURL;
    const baseParsed = baseSrc ? await loadDocument(baseURL, baseURL, "GLB base") : parsed;
    const variant = await gltfAwaitVariant(variantContextPromise, loadSignal);
    gltfThrowIfAborted(loadSignal);
    gltfResolveExternalImageURIs(baseParsed.json, baseURL, variant);
    const baseBuffers = baseParsed.binaryBuffer, parsedBuffers = parsed.binaryBuffer;
    if (baseSrc) {
      var baseScene = gltfExtractScene(baseParsed.json, baseBuffers, retainMorphs);
      gltfApplyPointOverlay(baseScene, gltfCollectPointOverlay(parsed.json, parsedBuffers, retainMorphs));
      // A layer that exists only in this rotation — a phenomenon absent from
      // the reference geometry — ships as a full mesh in the overlay. Those
      // extract standalone here; append the ones the base does not already
      // carry so presence drift adds content instead of dropping it.
      // Attribute-only overlay meshes have no POSITION and never extract.
      var overlayScene = gltfExtractScene(parsed.json, parsedBuffers, retainMorphs);
      const ids = new Set(baseScene.points.map((point: any) => point.id));
      for (const point of overlayScene.points) if (!ids.has(point.id)) baseScene.points.push(point);
      return baseScene;
    }
    return gltfExtractScene(parsed.json, parsedBuffers, retainMorphs);
  }

  // ---------------------------------------------------------------------------
  // Convert extracted glTF scene to the model asset format expected by
  // parseSceneModelAsset / hydrateSceneStateModels in 20-scene-mount.js
  // ---------------------------------------------------------------------------

  function gltfSceneToModelAsset(scene: any, src: any) {
    // Collection names share their model-asset spellings, so one sweep copies
    // every present list and substitutes an empty one where absent.
    var collections = [
      "objects", "instancedMeshes", "points", "labels", "sprites", "lights",
      "materials", "animations", "skins", "nodes",
    ];
    var asset = { src: src || "" };
    for (var i = 0; i < collections.length; i++) {
      (asset as any)[collections[i]] = scene[collections[i]] || [];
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
