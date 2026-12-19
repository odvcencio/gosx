// Synchronous KHR_draco_mesh_compression primitive decoder. This fragment is
// concatenated into gltf.ts and deliberately receives its initialized module.
function gltfDecodeDracoPrimitive(
  module: any,
  bytes: Uint8Array,
  ids: Record<string, number>,
  attributes: Record<string, number>,
  indices: number | undefined,
  accessors: any[],
): { accessor: number; data: Uint8Array }[] {
  const fail = (message: string): never => { throw new Error("Draco primitive: " + message); };
  if (!module || typeof module.Decoder !== "function" || !bytes.byteLength) fail("invalid module or compressed data");
  if (!ids || !attributes || !Array.isArray(accessors) || !Object.hasOwn(ids, "POSITION")) fail("missing attribute metadata");
  const components: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
  const formats: Record<number, [number, number]> = {
    5120: [1, module.DT_INT8], 5121: [1, module.DT_UINT8],
    5122: [2, module.DT_INT16], 5123: [2, module.DT_UINT16],
    5125: [4, module.DT_UINT32], 5126: [4, module.DT_FLOAT32],
  };
  const limit = 256 * 1024 * 1024;
  const vertices = accessors[attributes.POSITION!]?.count;
  if (!Number.isSafeInteger(vertices) || vertices < 1) fail("invalid vertex count");
  const seen = new Set<number>();
  let total = 0;
  // A primitive may also have regular attributes outside the compressed stream.
  const fields = Object.keys(ids).map(name => {
    const id = ids[name]!, index = attributes[name]!, attr = accessors[index];
    const width = components[attr?.type], format = formats[attr?.componentType];
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff || !Number.isInteger(index) || index < 0 ||
        seen.has(index) || attr?.count !== vertices || !width || !format) return fail("invalid mapping for " + name);
    seen.add(index);
    const size = vertices * width * format[0];
    total += size;
    if (!Number.isSafeInteger(total) || total > limit) fail("decoded attributes exceed 256 MiB");
    return { id, index, width, size, type: format[1] };
  });
  let indexCount = 0, indexType = 0;
  if (indices !== undefined) {
    const acc = accessors[indices];
    if (!Number.isInteger(indices) || indices < 0 || seen.has(indices) || acc?.type !== "SCALAR" ||
        !Number.isSafeInteger(acc.count) || acc.count < 3 || acc.count % 3 !== 0 ||
        ![5121, 5123, 5125].includes(acc.componentType)) fail("invalid index accessor");
    indexCount = acc.count;
    indexType = acc.componentType;
    if (total + indexCount * 4 > limit) fail("decoded geometry exceeds 256 MiB");
  }
  const decoder = new module.Decoder();
  let mesh: any;
  const out: {accessor:number; data:Uint8Array}[] = [];
  // The heap may grow on any decoder call. Read its current buffer and copy
  // only while the allocation is live.
  function read(size: number, fill: (ptr: number) => boolean): Uint8Array {
    const ptr = module._malloc(size);
    if (!ptr) return fail("decoder allocation failed");
    try {
      if (!fill(ptr)) return fail("could not read geometry");
      return new Uint8Array(module.HEAPF32.buffer, ptr, size).slice();
    } finally { module._free(ptr); }
  }
  try {
    const input = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (decoder.GetEncodedGeometryType(input) !== module.TRIANGULAR_MESH) fail("expected a triangle mesh");
    mesh = new module.Mesh();
    const status = decoder.DecodeArrayToMesh(input, input.byteLength, mesh);
    if (!status.ok() || !mesh.ptr) fail(status.error_msg() || "invalid mesh");
    if (mesh.num_points() !== vertices || mesh.num_faces() * 3 !== (indexCount || vertices)) fail("mesh counts differ from accessors");
    for (const field of fields) {
      const attr = decoder.GetAttributeByUniqueId(mesh, field.id);
      if (!attr?.ptr || attr.num_components() !== field.width) fail("missing or mismatched attribute " + field.id);
      const data = read(field.size, ptr => decoder.GetAttributeDataArrayForAllPoints(mesh, attr, field.type, field.size, ptr));
      out.push({accessor: field.index, data});
    }
    const count = indexCount || vertices;
    const raw = read(count * 4, ptr => decoder.GetTrianglesUInt32Array(mesh, count * 4, ptr));
    const tri = new Uint32Array(raw.buffer, raw.byteOffset, count);
    const max = indexType === 5121 ? 255 : indexType === 5123 ? 65535 : 0xffffffff;
    for (let i=0; i<count; i++) {
      const v = tri[i]!;
      if (v >= vertices || v > max || (indices === undefined && v !== i)) fail("index cannot be represented by accessor");
    }
    if (indices !== undefined) {
      const data = indexType === 5125 ? raw : indexType === 5123 ? new Uint8Array(new Uint16Array(tri).buffer) : new Uint8Array(tri);
      out.push({accessor:indices, data});
    }
    return out;
  } finally {
    if (mesh) module.destroy(mesh);
    module.destroy(decoder);
  }
}
