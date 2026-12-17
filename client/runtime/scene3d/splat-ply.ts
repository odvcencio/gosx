export interface ParsedSplatCloud {
  count: number;
  positions: Float32Array;
  scales: Float32Array;
  quats: Float32Array;
  colors: Float32Array;
  opacities: Float32Array;
  shRest: Float32Array | null;
  shBands: number;
  center: [number, number, number];
  radius: number;
}

export interface ParseSplatOptions {
  upAxis?: 'y' | '-y' | 'z' | '-z';
}

type PlyProperty = { name: string; type: string };

const TYPE_READERS: Record<string, (view: DataView, offset: number) => number> = {
  char: (v, o) => v.getInt8(o), int8: (v, o) => v.getInt8(o),
  uchar: (v, o) => v.getUint8(o), uint8: (v, o) => v.getUint8(o),
  short: (v, o) => v.getInt16(o, true), int16: (v, o) => v.getInt16(o, true),
  ushort: (v, o) => v.getUint16(o, true), uint16: (v, o) => v.getUint16(o, true),
  int: (v, o) => v.getInt32(o, true), int32: (v, o) => v.getInt32(o, true),
  uint: (v, o) => v.getUint32(o, true), uint32: (v, o) => v.getUint32(o, true),
  float: (v, o) => v.getFloat32(o, true), float32: (v, o) => v.getFloat32(o, true),
  double: (v, o) => v.getFloat64(o, true), float64: (v, o) => v.getFloat64(o, true),
};
const TYPE_BYTES: Record<string, number> = {
  char: 1, int8: 1, uchar: 1, uint8: 1, short: 2, int16: 2, ushort: 2, uint16: 2,
  int: 4, int32: 4, uint: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8,
};

function axisTransform(axis: NonNullable<ParseSplatOptions['upAxis']>): { q: [number, number, number, number]; map: (x: number, y: number, z: number) => [number, number, number] } {
  if (axis === 'z') return { q: [Math.SQRT1_2, -Math.SQRT1_2, 0, 0], map: (x, y, z) => [x, z, -y] };
  if (axis === '-z') return { q: [Math.SQRT1_2, Math.SQRT1_2, 0, 0], map: (x, y, z) => [x, -z, y] };
  if (axis === '-y') return { q: [0, 1, 0, 0], map: (x, y, z) => [x, -y, -z] };
  return { q: [1, 0, 0, 0], map: (x, y, z) => [x, y, z] };
}

/** Parses Gaussian Splatting PLY vertices from ASCII or little-endian binary PLY. */
export function parseSplatPLY(buf: ArrayBuffer, opts: ParseSplatOptions = {}): ParsedSplatCloud {
  const bytes = new Uint8Array(buf);
  const decoder = new TextDecoder();
  const headerEnd = (() => {
    const marker = [101, 110, 100, 95, 104, 101, 97, 100, 101, 114]; // end_header
    for (let i = 0; i <= bytes.length - marker.length; i++) {
      let match = true;
      for (let j = 0; j < marker.length; j++) if (bytes[i + j] !== marker[j]) { match = false; break; }
      if (match) return i + marker.length;
    }
    throw new Error('PLY header is missing end_header');
  })();
  let dataOffset = headerEnd;
  if (bytes[dataOffset] === 13 && bytes[dataOffset + 1] === 10) dataOffset += 2;
  else if (bytes[dataOffset] === 10 || bytes[dataOffset] === 13) dataOffset++;
  const header = decoder.decode(bytes.subarray(0, headerEnd));
  const lines = header.split(/\r?\n/);
  let format = '';
  let vertexCount = -1;
  let inVertex = false;
  const properties: PlyProperty[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    const parts = line.split(/\s+/);
    if (parts[0] === 'format') format = parts[1] || '';
    else if (parts[0] === 'element') {
      inVertex = parts[1] === 'vertex';
      if (inVertex) vertexCount = Number(parts[2]);
    } else if (parts[0] === 'property' && inVertex) {
      if (parts[1] === 'list') throw new Error('List-valued PLY vertex properties are unsupported');
      properties.push({ type: parts[1], name: parts[2] });
    }
  }
  if (vertexCount < 0 || !Number.isSafeInteger(vertexCount)) throw new Error('PLY has no valid vertex element');
  if (format !== 'ascii' && format !== 'binary_little_endian') throw new Error(`Unsupported PLY format: ${format || 'unknown'}`);
  for (const property of properties) {
    if (!TYPE_READERS[property.type]) throw new Error(`Unsupported PLY property type: ${property.type}`);
  }
  const propertyIndex = new Map(properties.map((property, index) => [property.name, index]));
  const propertyByteOffsets = new Uint32Array(properties.length);
  let rowBytes = 0;
  for (let col = 0; col < properties.length; col++) {
    propertyByteOffsets[col] = rowBytes;
    rowBytes += TYPE_BYTES[properties[col]!.type];
  }
  const columns = {
    x: propertyIndex.get('x'), y: propertyIndex.get('y'), z: propertyIndex.get('z'),
    scale0: propertyIndex.get('scale_0'), scale1: propertyIndex.get('scale_1'), scale2: propertyIndex.get('scale_2'),
    rot0: propertyIndex.get('rot_0'), rot1: propertyIndex.get('rot_1'), rot2: propertyIndex.get('rot_2'), rot3: propertyIndex.get('rot_3'),
    dc0: propertyIndex.get('f_dc_0'), dc1: propertyIndex.get('f_dc_1'), dc2: propertyIndex.get('f_dc_2'),
    opacity: propertyIndex.get('opacity'),
  };
  const restIndices = properties.map((p) => /^f_rest_(\d+)$/.exec(p.name)).filter((m): m is RegExpExecArray => !!m).map((m) => Number(m[1])).sort((a, b) => a - b);
  const restColumns = restIndices.map((index) => propertyIndex.get(`f_rest_${index}`)!);
  const positions = new Float32Array(vertexCount * 3);
  const scales = new Float32Array(vertexCount * 3);
  const quats = new Float32Array(vertexCount * 4);
  const colors = new Float32Array(vertexCount * 3);
  const opacities = new Float32Array(vertexCount);
  const shRest = restIndices.length ? new Float32Array(vertexCount * restIndices.length) : null;
  const axis = axisTransform(opts.upAxis || 'y');
  const upAxis = opts.upAxis || 'y';
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  let tokens: string[] | null = null;
  let view: DataView | null = null;
  if (format === 'ascii') {
    tokens = decoder.decode(bytes.subarray(dataOffset)).trim().split(/\s+/);
    if (tokens.length < vertexCount * properties.length) throw new Error('PLY vertex data is truncated');
  } else {
    view = new DataView(buf);
    if (dataOffset + rowBytes * vertexCount > bytes.length) throw new Error('PLY vertex data is truncated');
  }
  const valueReaders = properties.map((property, col) => {
    const readBinary = TYPE_READERS[property.type]!;
    const byteOffset = propertyByteOffsets[col]!;
    return (row: number): number => {
      if (tokens) {
        const value = Number(tokens[row * properties.length + col]);
        return Number.isFinite(value) ? value : 0;
      }
      return readBinary(view!, dataOffset + row * rowBytes + byteOffset);
    };
  });
  const read = (col: number | undefined, fallback: number, row: number): number => col === undefined ? fallback : valueReaders[col]!(row);
  for (let i = 0; i < vertexCount; i++) {
    let x = read(columns.x, 0, i), y = read(columns.y, 0, i), z = read(columns.z, 0, i);
    if (upAxis === 'z') { const oldY = y; y = z; z = -oldY; }
    else if (upAxis === '-z') { const oldY = y; y = -z; z = oldY; }
    else if (upAxis === '-y') { y = -y; z = -z; }
    positions[i * 3] = x; positions[i * 3 + 1] = y; positions[i * 3 + 2] = z;
    if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) {
      minX = Math.min(minX, x); minY = Math.min(minY, y); minZ = Math.min(minZ, z);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); maxZ = Math.max(maxZ, z);
    }
    const sx = Math.exp(read(columns.scale0, 0, i));
    const sy = Math.exp(read(columns.scale1, 0, i));
    const sz = Math.exp(read(columns.scale2, 0, i));
    scales[i * 3] = sx; scales[i * 3 + 1] = sy; scales[i * 3 + 2] = sz;
    let qw = read(columns.rot0, 1, i), qx = read(columns.rot1, 0, i), qy = read(columns.rot2, 0, i), qz = read(columns.rot3, 0, i);
    const length = Math.hypot(qw, qx, qy, qz) || 1;
    qw /= length; qx /= length; qy /= length; qz /= length;
    const [aw, ax, ay, az] = axis.q;
    quats[i * 4] = aw * qw - ax * qx - ay * qy - az * qz;
    quats[i * 4 + 1] = aw * qx + ax * qw + ay * qz - az * qy;
    quats[i * 4 + 2] = aw * qy - ax * qz + ay * qw + az * qx;
    quats[i * 4 + 3] = aw * qz + ax * qy - ay * qx + az * qw;
    colors[i * 3] = 0.5 + 0.28209479177387814 * read(columns.dc0, 0, i);
    colors[i * 3 + 1] = 0.5 + 0.28209479177387814 * read(columns.dc1, 0, i);
    colors[i * 3 + 2] = 0.5 + 0.28209479177387814 * read(columns.dc2, 0, i);
    const opacityLogit = read(columns.opacity, 0, i);
    opacities[i] = 1 / (1 + Math.exp(-opacityLogit));
    if (shRest) for (let j = 0; j < restColumns.length; j++) shRest[i * restColumns.length + j] = read(restColumns[j], 0, i);
  }
  let center: [number, number, number] = [0, 0, 0], radius = 0;
  if (vertexCount && Number.isFinite(minX)) {
    center = [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2];
    for (let i = 0; i < vertexCount; i++) radius = Math.max(radius, Math.hypot(positions[i * 3] - center[0], positions[i * 3 + 1] - center[1], positions[i * 3 + 2] - center[2]));
  }
  const shBands = shRest ? Math.floor(Math.sqrt(shRest.length / vertexCount / 3)) : 0;
  return { count: vertexCount, positions, scales, quats, colors, opacities, shRest, shBands, center, radius };
}

/** Async parsing entry point; yields to the host before the CPU parser in headless/workerless runtimes. */
export async function parseSplatPLYAsync(bytesOrStream: ArrayBuffer | Uint8Array | ReadableStream<Uint8Array>, opts: ParseSplatOptions = {}): Promise<ParsedSplatCloud> {
  let bytes: ArrayBuffer;
  if (bytesOrStream instanceof ArrayBuffer) bytes = bytesOrStream;
  else if (typeof ReadableStream !== 'undefined' && bytesOrStream instanceof ReadableStream) {
    const reader = bytesOrStream.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) { chunks.push(value); length += value.byteLength; }
      }
    } finally { reader.releaseLock(); }
    const merged = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
    bytes = merged.buffer;
  } else {
    const view = bytesOrStream as Uint8Array;
    bytes = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  return parseSplatPLY(bytes, opts);
}

/** Sorts far-to-near using column-major view matrices; camera-space distance is used. */
export function sortSplatsBackToFront(positions: Float32Array, count: number, viewMat: Float32Array | number[]): Uint32Array {
  const indices = Array.from({ length: count }, (_, index) => index);
  const distance = (i: number): number => {
    const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
    const vx = viewMat[0] * x + viewMat[4] * y + viewMat[8] * z + viewMat[12];
    const vy = viewMat[1] * x + viewMat[5] * y + viewMat[9] * z + viewMat[13];
    const vz = viewMat[2] * x + viewMat[6] * y + viewMat[10] * z + viewMat[14];
    return vx * vx + vy * vy + vz * vz;
  };
  const distances = new Float32Array(count);
  for (let i = 0; i < count; i++) distances[i] = distance(i);
  indices.sort((a, b) => distances[b]! - distances[a]! || a - b);
  return Uint32Array.from(indices);
}
