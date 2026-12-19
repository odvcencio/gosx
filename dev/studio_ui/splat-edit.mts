function fail(message) { throw new TypeError(message); }

function validateMesh(mesh) {
  if (!mesh || mesh.mode !== 'points') fail('point-only geometry required');
  if (!(mesh.positions instanceof Float32Array) || mesh.positions.length % 3) fail('invalid positions');
  if (!mesh.positions.length) fail('geometry contains no vertices');
  for (const value of mesh.positions) if (!Number.isFinite(value)) fail('nonfinite position');
  if (mesh.colors != null && (!(mesh.colors instanceof Float32Array) || mesh.colors.length !== mesh.positions.length)) fail('invalid colors');
  if (mesh.colors) for (const value of mesh.colors) if (!Number.isFinite(value)) fail('nonfinite color');
}
function boundsOf(positions) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) for (let c = 0; c < 3; c++) {
    min[c] = Math.min(min[c], positions[i + c]); max[c] = Math.max(max[c], positions[i + c]);
  }
  return { min, max };
}
function rgb(value) {
  if (typeof value !== 'string' || !/^#[\da-f]{6}$/i.test(value)) fail('color must be #rrggbb');
  return [1, 3, 5].map(i => parseInt(value.slice(i, i + 2), 16) / 255);
}

export function selectSplats(mesh, bounds) {
  validateMesh(mesh);
  if (!bounds || !Array.isArray(bounds.min) || !Array.isArray(bounds.max) || bounds.min.length !== 3 || bounds.max.length !== 3 || [...bounds.min, ...bounds.max].some(v => !Number.isFinite(v))) fail('invalid bounds');
  const selected = [];
  for (let i = 0; i < mesh.positions.length / 3; i++) {
    if ([0, 1, 2].every(c => mesh.positions[i * 3 + c] >= bounds.min[c] && mesh.positions[i * 3 + c] <= bounds.max[c])) selected.push(i);
  }
  return new Uint32Array(selected);
}

export function editSplats(mesh, indices, changes = {}) {
  validateMesh(mesh);
  if (!indices || typeof indices[Symbol.iterator] !== 'function') fail('invalid indices');
  const positions = mesh.positions.slice();
  const colors = mesh.colors ? mesh.colors.slice() : new Float32Array(positions.length).fill(1);
  const color = changes.color === undefined ? null : rgb(changes.color);
  if (changes.exposure !== undefined && !Number.isFinite(changes.exposure)) fail('invalid exposure');
  if (changes.offset !== undefined && (!Array.isArray(changes.offset) || changes.offset.length !== 3 || changes.offset.some(v => !Number.isFinite(v)))) fail('invalid offset');
  const valid = new Set();
  for (const index of indices) if (Number.isInteger(index) && index >= 0 && index < positions.length / 3) valid.add(index);
  for (const index of valid) {
    if (changes.hide === true) { positions[index * 3] = NaN; continue; }
    if (changes.offset) for (let c = 0; c < 3; c++) positions[index * 3 + c] = Math.fround(positions[index * 3 + c] + changes.offset[c]);
    if (color) colors.set(color, index * 3);
    if (changes.exposure !== undefined) for (let c = 0; c < 3; c++) colors[index * 3 + c] *= 2 ** changes.exposure;
  }
  const keptPositions = [], keptColors = [];
  for (let i = 0; i < positions.length; i += 3) if (Number.isFinite(positions[i])) {
    keptPositions.push(...positions.slice(i, i + 3));
    for (let c = 0; c < 3; c++) keptColors.push(Math.max(0, Math.min(1, colors[i + c])));
  }
  if (!keptPositions.length) fail('geometry contains no vertices');
  const outPositions = new Float32Array(keptPositions), outColors = new Float32Array(keptColors);
  return { positions: outPositions, colors: outColors, mode: 'points', bounds: boundsOf(outPositions) };
}

export function encodePLY(mesh) {
  validateMesh(mesh);
  const count = mesh.positions.length / 3;
  const colors = mesh.colors || new Float32Array(mesh.positions.length).fill(1);
  const header = new TextEncoder().encode(`ply\nformat binary_little_endian 1.0\nelement vertex ${count}\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n`);
  const out = new Uint8Array(header.length + count * 15);
  out.set(header);
  const view = new DataView(out.buffer);
  for (let i = 0; i < count; i++) {
    const offset = header.length + i * 15;
    for (let c = 0; c < 3; c++) view.setFloat32(offset + c * 4, mesh.positions[i * 3 + c], true);
    for (let c = 0; c < 3; c++) view.setUint8(offset + 12 + c, Math.round(Math.max(0, Math.min(1, colors[i * 3 + c])) * 255));
  }
  return out;
}
