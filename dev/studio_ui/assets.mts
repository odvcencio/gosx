const TYPES = new Map([
  ['.glb', 'glb'], ['.png', 'texture'], ['.jpg', 'texture'],
  ['.jpeg', 'texture'], ['.webp', 'texture'], ['.ply', 'splat'],
  ['.splat', 'splat'], ['.gltf', 'gltf'], ['.mp3', 'audio'],
  ['.wav', 'audio'], ['.ogg', 'audio'], ['.m4a', 'audio'],
]);

export function assetType(filename) {
  const name = String(filename ?? '').toLowerCase();
  const dot = name.lastIndexOf('.');
  return TYPES.get(dot < 0 ? '' : name.slice(dot)) ?? 'unknown';
}

function invalid(message) { throw new TypeError(message); }
function bytesOf(input) {
  if (!(input instanceof Uint8Array)) invalid('bytes must be a Uint8Array');
  return input;
}
function ascii(bytes, start, length) {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

function inspectGlb(bytes) {
  if (bytes.length < 20) invalid('truncated GLB');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (ascii(bytes, 0, 4) !== 'glTF' || view.getUint32(4, true) !== 2) invalid('invalid GLB header');
  const total = view.getUint32(8, true);
  const chunkLength = view.getUint32(12, true);
  if (total !== bytes.length || chunkLength < 2 || 20 + chunkLength > total || view.getUint32(16, true) !== 0x4e4f534a) invalid('invalid GLB JSON chunk bounds');
  let doc;
  try { doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + chunkLength)).replace(/[\u0000\u0020]+$/g, '')); }
  catch { invalid('invalid GLB JSON'); }
  if (!doc || !doc.asset || doc.asset.version !== '2.0') invalid('GLB asset.version must be 2.0');
  const count = key => Array.isArray(doc[key]) ? doc[key].length : 0;
  return { kind: 'glb', version: doc.asset.version, scenes: count('scenes'), nodes: count('nodes'), meshes: count('meshes'), materials: count('materials'), animations: count('animations') };
}

function inspectPly(bytes) {
  const maxHeader = Math.min(bytes.length, 65536);
  const text = ascii(bytes, 0, maxHeader);
  const end = text.indexOf('end_header');
  if (end < 0) invalid('PLY header is missing end_header');
  const endAfter = end + 'end_header'.length;
  if (endAfter >= text.length || text[endAfter] !== '\n' && text[endAfter] !== '\r') invalid('invalid PLY header terminator');
  const header = text.slice(0, endAfter).split(/\r?\n/);
  if (header[0] !== 'ply') invalid('invalid PLY magic');
  const format = header.find(line => line.startsWith('format '));
  if (!format || !/^format (ascii|binary_little_endian) 1\.0$/.test(format)) invalid('unsupported PLY format');
  const vertex = header.find(line => /^element vertex\s+\d+$/.test(line));
  if (!vertex) invalid('PLY vertex count missing');
  const vertices = Number(vertex.trim().split(/\s+/)[2]);
  if (!Number.isSafeInteger(vertices) || vertices < 0 || vertices > 100_000_000) invalid('invalid PLY vertex count');
  const offset = endAfter + (text[endAfter] === '\r' && text[endAfter + 1] === '\n' ? 2 : 1);
  if (offset > bytes.length) invalid('truncated PLY header');
  return { kind: 'splat', format: format.split(' ')[1], vertices };
}

function inspectBinarySplat(bytes) {
  if (!bytes.length || bytes.length % 32 !== 0) invalid('invalid SPLAT record structure');
  const vertices = bytes.length / 32;
  if (!Number.isSafeInteger(vertices) || vertices > 100_000_000) invalid('invalid SPLAT vertex count');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < vertices; i++) for (let c = 0; c < 3; c++) {
    if (!Number.isFinite(view.getFloat32(i * 32 + c * 4, true))) invalid('nonfinite SPLAT position');
  }
  return { kind: 'splat', format: 'binary_little_endian', vertices };
}

function inspectTexture(bytes, kind) {
  if (kind !== 'texture') invalid('unsupported asset type');
  if (bytes.length >= 8 && ascii(bytes, 0, 8) === '\x89PNG\r\n\x1a\n') return { kind, format: 'png' };
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { kind, format: 'jpeg' };
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return { kind, format: 'webp' };
  invalid('invalid or unsupported texture signature');
}

export function inspectDrop(input, name) {
  const bytes = bytesOf(input);
  const filename = String(name ?? '');
  const extensionKind = assetType(filename);
  if (extensionKind === 'unknown' || extensionKind === 'gltf' || extensionKind === 'audio' || extensionKind === 'splat' && !['.ply', '.splat'].includes(filename.toLowerCase().slice(filename.lastIndexOf('.')))) invalid('unsupported asset type');
  let metadata;
  if (extensionKind === 'glb') metadata = inspectGlb(bytes);
  else if (extensionKind === 'splat') metadata = filename.toLowerCase().endsWith('.ply') ? inspectPly(bytes) : inspectBinarySplat(bytes);
  else {
    metadata = inspectTexture(bytes, extensionKind);
    const ext = filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
    if (metadata.format !== (ext === 'jpg' ? 'jpeg' : ext)) invalid('texture extension does not match signature');
  }
  return { ...metadata, name: filename, bytes: bytes.byteLength };
}

export class LocalAssets {
  constructor(byteBudget = 128 * 1024 * 1024) {
    if (!Number.isSafeInteger(byteBudget) || byteBudget < 0) throw new RangeError('invalid byte budget');
    this.byteBudget = byteBudget;
    this.assets = [];
    this.files = new Map();
    this.pendingBytes = 0;
    this.disposed = false;
  }

  async add(file) {
    if (this.disposed) throw new Error('asset collection is disposed');
    const size = Number(file?.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > this.byteBudget || this.pendingBytes + this.assets.reduce((n, a) => n + a.bytes, 0) + size > this.byteBudget) throw new RangeError('asset byte budget exceeded');
    this.pendingBytes += size;
    try {
      const data = new Uint8Array(await file.arrayBuffer());
      if (this.disposed) throw new Error('asset collection is disposed');
      if (data.byteLength !== size) throw new TypeError('file size changed while reading');
      const metadata = inspectDrop(data, file.name);
      const url = URL.createObjectURL(file);
      const record = { ...metadata, url };
      this.files.set(url, file);
      this.assets.unshift(record);
      return { ...record };
    } finally {
      this.pendingBytes -= size;
    }
  }

  list() { return this.assets.map(asset => ({ ...asset })); }

  file(url) { return this.files.get(url); }

  remove(url) {
    const index = this.assets.findIndex(asset => asset.url === url);
    if (index < 0) return false;
    const [asset] = this.assets.splice(index, 1);
    this.files.delete(asset.url);
    URL.revokeObjectURL(asset.url);
    return true;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const asset of this.assets) URL.revokeObjectURL(asset.url);
    this.files.clear();
    this.assets.length = 0;
  }
}
