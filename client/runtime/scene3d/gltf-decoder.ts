  // Decodes glTF buffers, accessors and mesh primitives, on the page or in a worker.
  // @ts-check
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
        const bytes = gltfResolveBuffer(doc, source, ext.buffer ?? 0, owner).bytes!;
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
        baseUVs1: null as Float32Array | null,
        baseColors: null as Float32Array | null,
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
        morphMeta.baseUVs1 = uvs1;
        morphMeta.baseColors = colors;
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
