import { inspectDrop } from './assets.mjs';

const fail = message => { throw new TypeError(message); };
const finite = value => { if (!Number.isFinite(value)) fail('nonfinite geometry value'); return value; };
function result(points, colors, indices, mode, total) {
  if (!points.length) fail('geometry contains no vertices');
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < points.length; i += 3) for (let c = 0; c < 3; c++) { min[c] = Math.min(min[c], points[i+c]); max[c] = Math.max(max[c], points[i+c]); }
  return { positions: points instanceof Float32Array ? points : new Float32Array(points), colors: colors instanceof Float32Array ? colors : colors ? new Float32Array(colors) : null, indices: indices ? new Uint32Array(indices) : null, mode, bounds: { min, max }, total };
}
function pick(count, budget) { return Math.max(1, Math.ceil(count / budget)); }
const plyTypes = {
  char: [1, 'getInt8'], int8: [1, 'getInt8'], uchar: [1, 'getUint8'], uint8: [1, 'getUint8'],
  short: [2, 'getInt16'], int16: [2, 'getInt16'], ushort: [2, 'getUint16'], uint16: [2, 'getUint16'],
  int: [4, 'getInt32'], int32: [4, 'getInt32'], uint: [4, 'getUint32'], uint32: [4, 'getUint32'],
  float: [4, 'getFloat32'], float32: [4, 'getFloat32'], double: [8, 'getFloat64'], float64: [8, 'getFloat64'],
};
function ply(bytes, budget) {
  const { format, vertices: count } = inspectDrop(bytes, 'geometry.ply');
  const decoder = new TextDecoder('latin1'), text = decoder.decode(bytes.subarray(0, 65536));
  const header = /^end_header[ \t]*\r?\n/m.exec(text);
  if (!header) fail('missing PLY header');
  let rowOffset = header.index + header[0].length;
  const fields = new Map(); let stride = 0, vertex = false;
  for (const line of text.slice(0, header.index).split(/\r?\n/)) {
    const [section, type, name] = line.trim().split(/\s+/);
    if (section === 'element') { if (vertex) break; if (type !== 'vertex' && Number(name) > 0) fail('expected vertices first'); vertex = type === 'vertex'; }
    else if (vertex && section === 'property') {
      if (!Object.hasOwn(plyTypes, type) || !name || fields.has(name)) fail('invalid PLY property');
      const [size, reader] = plyTypes[type]; fields.set(name, { reader, offset: stride, index: fields.size, type }); stride += size;
    }
  }
  const rgb = fields.has('red') ? ['red', 'green', 'blue'] : fields.has('f_dc_0') ? ['f_dc_0', 'f_dc_1', 'f_dc_2'] : [];
  const wanted = ['x', 'y', 'z', ...rgb].map(name => fields.get(name));
  if (wanted.some(f => !f)) fail('missing PLY position or color');
  if (!Number.isSafeInteger(count) || count < 1) fail('invalid vertex count');
  const binary = format === 'binary_little_endian';
  if (!binary && format !== 'ascii') fail('unsupported PLY format');
  if (binary && count * stride > bytes.length - rowOffset) fail('truncated PLY data');
  const step = pick(count, budget), points = new Float32Array(Math.ceil(count / step) * 3);
  const colors = rgb.length ? new Float32Array(points.length) : null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let row = 0, k = 0; row < count; row += binary ? step : 1) {
    let values;
    if (!binary) {
      let end = bytes.indexOf(10, rowOffset); if (end < 0) end = bytes.length;
      if (rowOffset >= end || end - rowOffset > 65536) fail('invalid PLY row');
      if (row % step === 0) { values = decoder.decode(bytes.subarray(rowOffset, end)).trim().split(/\s+/); if (values.length !== fields.size) fail('invalid PLY property count'); }
      rowOffset = end + 1; if (!values) continue;
    }
    for (let i = 0; i < wanted.length; i++) {
      const field = wanted[i], value = finite(binary ? view[field.reader](rowOffset + row * stride + field.offset, true) : Number(values[field.index]));
      if (i < 3) points[k + i] = finite(Math.fround(value));
      else { const channel = rgb[i - 3].startsWith('f_dc_') ? 0.5 + 0.2820947918 * value : field.reader === 'getUint8' ? value / 255 : field.reader === 'getUint16' ? value / 65535 : value; colors[k + i - 3] = Math.max(0, Math.min(1, channel)); }
    }
    k += 3;
  }
  return result(points, colors, null, 'points', count);
}
function splat(bytes, budget) {
  inspectDrop(bytes, 'geometry.splat');
  const count = bytes.length / 32, step = pick(count, budget), sampled = Math.ceil(count / step);
  const points = new Float32Array(sampled * 3), colors = new Float32Array(sampled * 3);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let row = 0, k = 0; row < count; row += step, k++) {
    const offset = row * 32;
    for (let c = 0; c < 3; c++) points[k * 3 + c] = finite(view.getFloat32(offset + c * 4, true));
    colors[k * 3] = view.getUint8(offset + 24) / 255;
    colors[k * 3 + 1] = view.getUint8(offset + 25) / 255;
    colors[k * 3 + 2] = view.getUint8(offset + 26) / 255;
  }
  return result(points, colors, null, 'points', count);
}
function glb(bytes) {
  inspectDrop(bytes, 'geometry.glb');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 28 || view.getUint32(4, true) !== 2 || view.getUint32(8, true) !== bytes.length) fail('invalid GLB v2 header');
  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a || jsonLength % 4 || 20 + jsonLength + 8 > bytes.length) fail('invalid GLB JSON chunk');
  let doc; try { doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)).trim()); } catch { fail('invalid GLB JSON'); }
  if (!doc?.asset || doc.asset.version !== '2.0') fail('GLB asset.version must be 2.0');
  const binHeader = 20 + jsonLength, binLength = view.getUint32(binHeader, true);
  if (view.getUint32(binHeader + 4, true) !== 0x004e4942 || binLength % 4 || binHeader + 8 + binLength !== bytes.length) fail('invalid GLB binary chunk');
  const binStart = binHeader + 8, views = doc.bufferViews || [], accessors = doc.accessors || [], buffers = doc.buffers || [];
  if (!buffers.length || buffers[0].byteLength > binLength || buffers[0].byteLength < 0) fail('invalid GLB buffers');
  for (const mesh of doc.meshes || []) for (const primitive of mesh.primitives || []) {
    if (primitive.mode !== undefined && primitive.mode !== 4) fail('unsupported GLB primitive mode');
    if (primitive.extensions?.KHR_draco_mesh_compression || primitive.extensions?.EXT_meshopt_compression) fail('unsupported GLB compression');
    const accessorIndex = primitive.attributes?.POSITION, accessor = accessors[accessorIndex];
    if (!accessor || accessor.type !== 'VEC3' || accessor.componentType !== 5126) continue;
    const bufferView = views[accessor.bufferView]; if (!bufferView || bufferView.buffer !== 0) fail('unsupported GLB POSITION buffer');
    const viewOffset = bufferView.byteOffset || 0, accessorOffset = accessor.byteOffset || 0, stride = bufferView.byteStride || 12;
    const elementBytes = accessor.count ? (accessor.count - 1) * stride + 12 : 0;
    if (!Number.isSafeInteger(accessor.count) || accessor.count < 1 || viewOffset % 4 || accessorOffset % 4 || stride < 12 || stride % 4 || accessorOffset + elementBytes > bufferView.byteLength || viewOffset + bufferView.byteLength > buffers[0].byteLength) fail('invalid GLB POSITION bounds');
    const offset = binStart + viewOffset + accessorOffset, points = [];
    for (let i = 0; i < accessor.count; i++) for (let c = 0; c < 3; c++) points.push(finite(view.getFloat32(offset + i * stride + c * 4, true)));
    let indices = null;
    if (primitive.indices !== undefined) {
      const indexAccessor = accessors[primitive.indices], indexView = indexAccessor && views[indexAccessor.bufferView];
      if (!indexAccessor || !indexView || indexView.buffer !== 0 || indexAccessor.type !== 'SCALAR' || ![5121, 5123, 5125].includes(indexAccessor.componentType)) fail('invalid GLB indices');
      const size = indexAccessor.componentType === 5121 ? 1 : indexAccessor.componentType === 5123 ? 2 : 4;
      const indexViewOffset = indexView.byteOffset || 0, indexAccessorOffset = indexAccessor.byteOffset || 0, indexBytes = indexAccessor.count * size;
      if (!Number.isSafeInteger(indexAccessor.count) || indexAccessor.count < 1 || indexViewOffset % size || indexAccessorOffset % size || indexAccessorOffset + indexBytes > indexView.byteLength || indexViewOffset + indexView.byteLength > buffers[0].byteLength) fail('invalid GLB index bounds');
      const indexOffset = binStart + indexViewOffset + indexAccessorOffset; indices = [];
      for (let i = 0; i < indexAccessor.count; i++) { const value = size === 1 ? view.getUint8(indexOffset + i) : size === 2 ? view.getUint16(indexOffset + i * 2, true) : view.getUint32(indexOffset + i * 4, true); if (value >= accessor.count) fail('GLB index out of range'); indices.push(value); }
    }
    let color = null; const factor = doc.materials?.[primitive.material]?.pbrMetallicRoughness?.baseColorFactor;
    if (Array.isArray(factor) && factor.length >= 3) color = Array.from({ length: accessor.count }, () => factor.slice(0, 3)).flat();
    return result(points, color, indices, 'triangles', accessor.count);
  }
  fail('no supported GLB triangle POSITION primitive');
}
export function readGeometry(input, name, vertexBudget = 80000) {
  if (!(input instanceof Uint8Array)) fail('bytes must be a Uint8Array');
  if (!Number.isSafeInteger(vertexBudget) || vertexBudget < 1) throw new RangeError('invalid vertex budget');
  const ext = String(name ?? '').toLowerCase().split('.').pop();
  if (ext === 'splat') return splat(input, vertexBudget);
  if (ext === 'ply') return ply(input, vertexBudget);
  if (ext === 'glb') { const out = glb(input); if (out.total <= vertexBudget) return out; const step = pick(out.total, vertexBudget), p = [], c = []; for (let i = 0; i < out.total; i += step) { p.push(...out.positions.slice(i * 3, i * 3 + 3)); if (out.colors) c.push(...out.colors.slice(i * 3, i * 3 + 3)); } return result(p, out.colors ? c : null, null, 'points', out.total); }
  fail('unsupported geometry import');
}
