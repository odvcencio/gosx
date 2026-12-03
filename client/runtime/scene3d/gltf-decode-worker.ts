// Off-main-thread Blob Web Worker for GLB/glTF container parsing and Meshopt
// bufferView decompression with Transferable ArrayBuffers and automatic inline
// fallback when Worker/Blob/URL.createObjectURL are unavailable or fail.
// Designed for inclusion in bootstrap-feature-scene3d-gltf.js.
(function () {
  var win: any = typeof window !== "undefined" ? window : globalThis;

  function workerSource(): string {
    return [
      "'use strict';",
      "var BLOCK_BYTES = 8192;",
      "var BLOCK_MAX_VERTICES = 256;",
      "var GROUP = 16;",
      "function fail(m) { throw new Error('meshopt: ' + m); }",
      "function decodeGroup(src, pos, mode, out, outPos) {",
      "  var i;",
      "  if (mode === 0) { for (i = 0; i < GROUP; i++) out[outPos + i] = 0; return pos; }",
      "  if (mode === 3) { if (pos + GROUP > src.length) fail('truncated vertex data'); for (i = 0; i < GROUP; i++) out[outPos + i] = src[pos + i]; return pos + GROUP; }",
      "  var bits = mode === 1 ? 2 : 4, packed = (GROUP * bits) >> 3, sentinel = (1 << bits) - 1, escape = pos + packed;",
      "  if (escape > src.length) fail('truncated vertex data');",
      "  for (i = 0; i < GROUP; i++) {",
      "    var byte = src[pos + ((i * bits) >> 3)], shift = 8 - bits - ((i * bits) & 7), value = (byte >> shift) & sentinel;",
      "    if (value === sentinel) { if (escape >= src.length) fail('truncated vertex data'); value = src[escape++]; }",
      "    out[outPos + i] = value;",
      "  }",
      "  return escape;",
      "}",
      "function decodeVertexBuffer(count, stride, src) {",
      "  if (stride <= 0 || stride > 256 || stride % 4) fail('vertex stride ' + stride + ' invalid');",
      "  if (src.length < 1 || (src[0] & 0xf0) !== 0xa0) fail('bad vertex buffer header');",
      "  var version = src[0] & 0x0f; if (version > 1) fail('vertex codec version ' + version + ' is not supported');",
      "  var channelsSize = version === 1 ? (stride >> 2) : 0;",
      "  var tail = version === 0 ? Math.max(stride, 32) : Math.max(stride + channelsSize, 24);",
      "  if (src.length < 1 + tail) fail('vertex buffer is too short');",
      "  var out = new Uint8Array(count * stride);",
      "  var last = version === 1 ? src.slice(src.length - channelsSize - stride, src.length - channelsSize) : src.slice(src.length - stride);",
      "  var channels = version === 1 ? src.subarray(src.length - channelsSize) : null;",
      "  var block = Math.min(BLOCK_MAX_VERTICES, ((BLOCK_BYTES / stride) | 0) & ~(GROUP - 1));",
      "  var end = src.length - tail, pos = 1;",
      "  var cols = [new Uint8Array(BLOCK_MAX_VERTICES), new Uint8Array(BLOCK_MAX_VERTICES), new Uint8Array(BLOCK_MAX_VERTICES), new Uint8Array(BLOCK_MAX_VERTICES)];",
      "  for (var start = 0; start < count; start += block) {",
      "    var n = Math.min(block, count - start), aligned = (n + GROUP - 1) & ~(GROUP - 1), groups = aligned / GROUP, headerSize = (groups + 3) >> 2;",
      "    for (var c = 0; c < (stride >> 2); c++) {",
      "      var kBase = c * 4, ch = channels ? channels[c] : 0, chMode = ch & 0x0f;",
      "      for (var j = 0; j < 4; j++) {",
      "        if (pos + headerSize > end) fail('truncated vertex data');",
      "        var header = pos; pos += headerSize;",
      "        for (var g = 0; g < groups; g++) pos = decodeGroup(src, pos, (src[header + (g >> 2)] >> ((g & 3) * 2)) & 3, cols[j], g * GROUP);",
      "      }",
      "      if (chMode === 0) {",
      "        for (var j = 0; j < 4; j++) { var prev = last[kBase + j]; for (var v = 0; v < n; v++) { var z = cols[j][v]; prev = (prev + ((z >> 1) ^ -(z & 1))) & 0xff; out[(start + v) * stride + kBase + j] = prev; } last[kBase + j] = prev; }",
      "      } else if (chMode === 1) {",
      "        for (var h = 0; h < 2; h++) { var j0 = h * 2, p16 = last[kBase + j0] | (last[kBase + j0 + 1] << 8); for (var v = 0; v < n; v++) { var z16 = cols[j0][v] | (cols[j0 + 1][v] << 8); p16 = (p16 + ((z16 >>> 1) ^ -(z16 & 1))) & 0xffff; out[(start + v) * stride + kBase + j0] = p16 & 0xff; out[(start + v) * stride + kBase + j0 + 1] = (p16 >> 8) & 0xff; } last[kBase + j0] = p16 & 0xff; last[kBase + j0 + 1] = (p16 >> 8) & 0xff; }",
      "      } else if (chMode === 2) {",
      "        var rot = (ch >>> 4) & 31, p32 = (last[kBase] | (last[kBase + 1] << 8) | (last[kBase + 2] << 16) | (last[kBase + 3] << 24)) >>> 0;",
      "        for (var v = 0; v < n; v++) { var z32 = (cols[0][v] | (cols[1][v] << 8) | (cols[2][v] << 16) | (cols[3][v] << 24)) >>> 0, d = rot ? (((z32 << rot) | (z32 >>> (32 - rot))) >>> 0) : z32; p32 = (p32 ^ d) >>> 0; var ob = (start + v) * stride + kBase; out[ob] = p32 & 0xff; out[ob + 1] = (p32 >>> 8) & 0xff; out[ob + 2] = (p32 >>> 16) & 0xff; out[ob + 3] = (p32 >>> 24) & 0xff; }",
      "        last[kBase] = p32 & 0xff; last[kBase + 1] = (p32 >>> 8) & 0xff; last[kBase + 2] = (p32 >>> 16) & 0xff; last[kBase + 3] = (p32 >>> 24) & 0xff;",
      "      } else {",
      "        for (var j = 0; j < 4; j++) { for (var v = 0; v < n; v++) out[(start + v) * stride + kBase + j] = cols[j][v]; if (n > 0) last[kBase + j] = cols[j][n - 1]; }",
      "      }",
      "    }",
      "  }",
      "  return out;",
      "}",
      "function readVByte(src, state) {",
      "  var value = 0;",
      "  for (var shift = 0; shift < 35; shift += 7) {",
      "    if (state.pos >= src.length) fail('truncated index data');",
      "    var byte = src[state.pos++]; value |= (byte & 0x7f) << shift; if (byte < 0x80) return value >>> 0;",
      "  }",
      "  fail('index varint is too long');",
      "}",
      "function writeIndex(out, at, size, value) { out[at * size] = value & 0xff; out[at * size + 1] = (value >> 8) & 0xff; if (size === 4) { out[at * size + 2] = (value >> 16) & 0xff; out[at * size + 3] = (value >>> 24) & 0xff; } }",
      "function decodeIndexBuffer(count, size, src) {",
      "  if (size !== 2 && size !== 4) fail('index size invalid');",
      "  if (count % 3) fail('triangle index count invalid');",
      "  if (src.length < 1 + count / 3 + 16 || (src[0] & 0xf0) !== 0xe0 || (src[0] & 0x0f) > 1) fail('bad index buffer');",
      "  var out = new Uint8Array(count * size), edgeA = new Uint32Array(16), edgeB = new Uint32Array(16), fifo = new Uint32Array(16);",
      "  var edgeOffset = 0, fifoOffset = 0, next = 0, last = 0, code = 1, state = { pos: 1 + count / 3 }, aux = src.length - 16;",
      "  function pushEdge(a, b) { edgeA[edgeOffset] = a; edgeB[edgeOffset] = b; edgeOffset = (edgeOffset + 1) & 15; }",
      "  function pushVertex(v, adv) { fifo[fifoOffset] = v; if (adv) fifoOffset = (fifoOffset + 1) & 15; }",
      "  function freeIndex() { var v = readVByte(src, state); last = (last + ((v >>> 1) ^ -(v & 1))) >>> 0; return last; }",
      "  for (var i = 0; i < count; i += 3) {",
      "    var tri = src[code++], a, b, c;",
      "    if (tri < 0xf0) { var fe = tri >> 4, slot = (edgeOffset - 1 - fe) & 15; a = edgeA[slot]; b = edgeB[slot]; var fec = tri & 15; if (fec === 0) { c = next++; pushVertex(c, true); } else if (fec <= 12) { c = fifo[(fifoOffset - 1 - fec) & 15]; } else if (fec === 13) { c = last = (last - 1) >>> 0; pushVertex(c, true); } else if (fec === 14) { c = last = (last + 1) >>> 0; pushVertex(c, true); } else { c = freeIndex(); pushVertex(c, true); } pushEdge(c, b); pushEdge(a, c); }",
      "    else if (tri < 0xfe) { var table = src[aux + (tri & 15)], feb = table >> 4, fc = table & 15; a = next++; b = feb === 0 ? next++ : fifo[(fifoOffset - feb) & 15]; c = fc === 0 ? next++ : fifo[(fifoOffset - fc) & 15]; pushVertex(a, true); if (feb === 0) pushVertex(b, true); if (fc === 0) pushVertex(c, true); pushEdge(b, a); pushEdge(c, b); pushEdge(a, c); }",
      "    else { var packed = src[state.pos++], f0 = tri === 0xfe ? 0 : 15, f1 = packed >> 4, f2 = packed & 15; a = f0 === 0 ? next++ : freeIndex(); b = f1 === 0 ? next++ : f1 === 15 ? freeIndex() : fifo[(fifoOffset - f1) & 15]; c = f2 === 0 ? next++ : f2 === 15 ? freeIndex() : fifo[(fifoOffset - f2) & 15]; pushVertex(a, true); pushVertex(b, f1 === 0 || f1 === 15); pushVertex(c, f2 === 0 || f2 === 15); pushEdge(b, a); pushEdge(c, b); pushEdge(a, c); }",
      "    writeIndex(out, i, size, a); writeIndex(out, i + 1, size, b); writeIndex(out, i + 2, size, c);",
      "  }",
      "  return out;",
      "}",
      "function decodeIndexSequence(count, size, src) {",
      "  if (size !== 2 && size !== 4) fail('index size invalid');",
      "  if (src.length < 1 || (src[0] & 0xf0) !== 0xd0) fail('bad index sequence');",
      "  var version = src[0] & 0x0f; if (version > 1) fail('bad index sequence version');",
      "  var out = new Uint8Array(count * size), last = [0, 0], state = { pos: 1 };",
      "  for (var i = 0; i < count; i++) {",
      "    var v = readVByte(src, state);",
      "    if (version === 0) { var d0 = ((v >>> 1) ^ -(v & 1)) | 0; last[0] = (last[0] + d0) >>> 0; writeIndex(out, i, size, last[0]); }",
      "    else { var c = v & 1, vv = v >>> 1, d1 = ((vv >>> 1) ^ -(vv & 1)) | 0; last[c] = (last[c] + d1) >>> 0; writeIndex(out, i, size, last[c]); }",
      "  }",
      "  return out;",
      "}",
      "function filterOctahedral(data, count, stride) {",
      "  var wide = stride === 8, view = new DataView(data.buffer, data.byteOffset, data.byteLength), max = wide ? 32767 : 127;",
      "  for (var i = 0; i < count; i++) {",
      "    var o = i * stride, x = wide ? view.getInt16(o, true) : view.getInt8(o), y = wide ? view.getInt16(o + 2, true) : view.getInt8(o + 1);",
      "    var z = (wide ? view.getInt16(o + 4, true) : view.getInt8(o + 2)) - Math.abs(x) - Math.abs(y), t = z >= 0 ? 0 : z;",
      "    x += x >= 0 ? t : -t; y += y >= 0 ? t : -t; var s = max / Math.sqrt(x * x + y * y + z * z);",
      "    var xf = Math.trunc(x * s + (x >= 0 ? 0.5 : -0.5)), yf = Math.trunc(y * s + (y >= 0 ? 0.5 : -0.5)), zf = Math.trunc(z * s + (z >= 0 ? 0.5 : -0.5));",
      "    if (wide) { view.setInt16(o, xf, true); view.setInt16(o + 2, yf, true); view.setInt16(o + 4, zf, true); }",
      "    else { view.setInt8(o, xf); view.setInt8(o + 1, yf); view.setInt8(o + 2, zf); }",
      "  }",
      "}",
      "function filterQuat(data, count, stride) {",
      "  var view = new DataView(data.buffer, data.byteOffset, data.byteLength);",
      "  for (var i = 0; i < count; i++) {",
      "    var o = i * 8, x = view.getInt16(o, true), y = view.getInt16(o + 2, true), z = view.getInt16(o + 4, true), w = view.getInt16(o + 6, true);",
      "    var qc = w & 3, range = Math.abs(w | 3) || 32767, inv = Math.SQRT1_2 / range, xf = x * inv, yf = y * inv, zf = z * inv;",
      "    var wf = Math.sqrt(Math.max(0, 1 - xf * xf - yf * yf - zf * zf)), r = [0, 0, 0, 0];",
      "    r[qc] = Math.trunc(wf * 32767 + 0.5); r[(qc + 1) & 3] = Math.trunc(xf * 32767 + (xf >= 0 ? 0.5 : -0.5));",
      "    r[(qc + 2) & 3] = Math.trunc(yf * 32767 + (yf >= 0 ? 0.5 : -0.5)); r[(qc + 3) & 3] = Math.trunc(zf * 32767 + (zf >= 0 ? 0.5 : -0.5));",
      "    view.setInt16(o, r[0], true); view.setInt16(o + 2, r[1], true); view.setInt16(o + 4, r[2], true); view.setInt16(o + 6, r[3], true);",
      "  }",
      "}",
      "function filterExponential(data, count, stride) {",
      "  var view = new DataView(data.buffer, data.byteOffset, data.byteLength), words = (count * stride) >> 2;",
      "  for (var i = 0; i < words; i++) { var v = view.getInt32(i * 4, true); view.setFloat32(i * 4, (v << 8 >> 8) * Math.pow(2, v >> 24), true); }",
      "}",
      "function decodeMeshopt(count, stride, source, mode, filter) {",
      "  var out = mode === 'ATTRIBUTES' ? decodeVertexBuffer(count, stride, source) : mode === 'TRIANGLES' ? decodeIndexBuffer(count, stride, source) : decodeIndexSequence(count, stride, source);",
      "  if (filter === 'OCTAHEDRAL') filterOctahedral(out, count, stride);",
      "  else if (filter === 'QUATERNION') filterQuat(out, count, stride);",
      "  else if (filter === 'EXPONENTIAL') filterExponential(out, count, stride);",
      "  return out;",
      "}",
      "function parseGLB(ab) {",
      "  var view = new DataView(ab), len = ab.byteLength;",
      "  if (len < 12 || view.getUint32(0, true) !== 0x46546C67 || view.getUint32(4, true) !== 2) throw new Error('Invalid GLB header');",
      "  var off = 12, json = null, bin = null;",
      "  while (off + 8 <= len) {",
      "    var cLen = view.getUint32(off, true), cType = view.getUint32(off + 4, true); off += 8;",
      "    if (off + cLen > len) throw new Error('GLB chunk truncated');",
      "    if (cType === 0x4E4F534A && json === null) json = JSON.parse(new TextDecoder('utf-8').decode(new Uint8Array(ab, off, cLen)));",
      "    else if (cType === 0x004E4942 && bin === null) bin = ab.slice(off, off + cLen);",
      "    off += cLen;",
      "  }",
      "  if (!json) throw new Error('GLB missing JSON chunk');",
      "  return { json: json, binaryBuffer: bin };",
      "}",
      "function decodeGLBMeshopt(json, binBuffer) {",
      "  var out = [], bvs = json && json.bufferViews; if (!Array.isArray(bvs) || !binBuffer) return out;",
      "  var binBytes = new Uint8Array(binBuffer);",
      "  for (var i = 0; i < bvs.length; i++) {",
      "    var bv = bvs[i], ext = bv && bv.extensions && bv.extensions.EXT_meshopt_compression;",
      "    if (!ext || (ext.buffer != null && ext.buffer !== 0)) { out.push(null); continue; }",
      "    var off = ext.byteOffset || 0, len = ext.byteLength || 0;",
      "    if (off + len > binBytes.length) { out.push(null); continue; }",
      "    out.push(decodeMeshopt(ext.count, ext.byteStride, binBytes.subarray(off, off + len), ext.mode, ext.filter || 'NONE'));",
      "  }",
      "  return out;",
      "}",
      "self.onmessage = function (ev) {",
      "  var msg = ev.data, id = msg.id;",
      "  try {",
      "    var transfers = [];",
      "    if (msg.kind === 'glb') {",
      "      var parsed = parseGLB(msg.arrayBuffer);",
      "      var meshoptDecoded = msg.decodeMeshopt ? decodeGLBMeshopt(parsed.json, parsed.binaryBuffer) : [];",
      "      if (parsed.binaryBuffer) transfers.push(parsed.binaryBuffer);",
      "      var mBufs = [];",
      "      for (var i = 0; i < meshoptDecoded.length; i++) {",
      "        var u8 = meshoptDecoded[i];",
      "        if (u8) { mBufs.push(u8.buffer); transfers.push(u8.buffer); } else { mBufs.push(null); }",
      "      }",
      "      self.postMessage({ id: id, ok: true, json: parsed.json, binaryBuffer: parsed.binaryBuffer, meshoptBuffers: mBufs }, transfers);",
      "      return;",
      "    }",
      "    if (msg.kind === 'meshopt') {",
      "      var res = [];",
      "      for (var t = 0; t < msg.tasks.length; t++) {",
      "        var task = msg.tasks[t], u8 = decodeMeshopt(task.count, task.byteStride, new Uint8Array(task.buffer), task.mode, task.filter || 'NONE');",
      "        res.push(u8.buffer); transfers.push(u8.buffer);",
      "      }",
      "      self.postMessage({ id: id, ok: true, meshoptBuffers: res }, transfers);",
      "      return;",
      "    }",
      "    throw new Error('Unknown worker task ' + msg.kind);",
      "  } catch (err) {",
      "    self.postMessage({ id: id, ok: false, error: err && err.message ? err.message : String(err) });",
      "  }",
      "};",
    ].join("\n");
  }

  var workerInstance: any = null;
  var workerURL: string = "";
  var workerFailed = false;
  var nextId = 1;
  var pending: Map<number, { resolve: (v: any) => void; reject: (e: any) => void }> = new Map();

  function workerCapable(): boolean {
    return !workerFailed &&
      typeof win.Worker === "function" &&
      typeof win.Blob === "function" &&
      typeof win.URL !== "undefined" &&
      typeof win.URL.createObjectURL === "function";
  }

  function ensureWorker(): any {
    if (workerInstance) return workerInstance;
    if (!workerCapable()) return null;
    try {
      var blob = new win.Blob([workerSource()], { type: "application/javascript" });
      workerURL = win.URL.createObjectURL(blob);
      var w = new win.Worker(workerURL);
      w.onmessage = function (ev: any) {
        var msg = ev && ev.data;
        if (!msg) return;
        var entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.ok) entry.resolve(msg);
        else entry.reject(new Error(msg.error || "glTF worker failed"));
      };
      w.onerror = function (err: any) {
        workerFailed = true;
        var entries = Array.from(pending.values());
        pending.clear();
        dispose();
        for (var i = 0; i < entries.length; i++) entries[i].reject(err || new Error("glTF worker error"));
      };
      workerInstance = w;
      return w;
    } catch (_e) {
      workerFailed = true;
      dispose();
      return null;
    }
  }

  function inlineParseGLB(ab: ArrayBuffer): { json: any; binaryBuffer: ArrayBuffer | null } {
    var view = new DataView(ab);
    var len = ab.byteLength;
    if (len < 12 || view.getUint32(0, true) !== 0x46546C67 || view.getUint32(4, true) !== 2) {
      throw new Error("Invalid GLB header");
    }
    var off = 12;
    var json: any = null;
    var bin: ArrayBuffer | null = null;
    while (off + 8 <= len) {
      var cLen = view.getUint32(off, true);
      var cType = view.getUint32(off + 4, true);
      off += 8;
      if (off + cLen > len) throw new Error("GLB chunk truncated");
      if (cType === 0x4E4F534A && json === null) {
        var bytes = new Uint8Array(ab, off, cLen);
        var text = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8").decode(bytes) : String.fromCharCode.apply(null, Array.from(bytes));
        json = JSON.parse(text);
      } else if (cType === 0x004E4942 && bin === null) {
        bin = ab.slice(off, off + cLen);
      }
      off += cLen;
    }
    if (!json) throw new Error("GLB missing JSON chunk");
    return { json: json, binaryBuffer: bin };
  }

  function inlineMeshoptDecode(count: number, byteStride: number, source: Uint8Array, mode: string, filter: string): Uint8Array {
    var api = win.__gosx_scene3d_asset_ext && win.__gosx_scene3d_asset_ext.meshopt;
    if (!api) throw new Error("meshopt decoder unavailable");
    return api.decode(count, byteStride, source, mode, filter || "NONE");
  }

  function inlineDecodeGLB(ab: ArrayBuffer, decodeMeshopt: boolean): any {
    var parsed = inlineParseGLB(ab);
    var decoded: Array<Uint8Array | null> = [];
    if (decodeMeshopt && parsed.binaryBuffer && Array.isArray(parsed.json.bufferViews)) {
      var binBytes = new Uint8Array(parsed.binaryBuffer);
      for (var i = 0; i < parsed.json.bufferViews.length; i++) {
        var bv = parsed.json.bufferViews[i];
        var ext = bv && bv.extensions && bv.extensions.EXT_meshopt_compression;
        if (!ext || (ext.buffer != null && ext.buffer !== 0)) { decoded.push(null); continue; }
        var off = ext.byteOffset || 0;
        var len = ext.byteLength || 0;
        decoded.push(inlineMeshoptDecode(ext.count, ext.byteStride, binBytes.subarray(off, off + len), ext.mode, ext.filter || "NONE"));
      }
    }
    return { json: parsed.json, binaryBuffer: parsed.binaryBuffer, meshoptDecoded: decoded, usedWorker: false };
  }

  function dispose(): void {
    if (workerInstance) {
      try { workerInstance.terminate(); } catch (_e) {}
      workerInstance = null;
    }
    if (workerURL && typeof win.URL !== "undefined" && typeof win.URL.revokeObjectURL === "function") {
      try { win.URL.revokeObjectURL(workerURL); } catch (_e) {}
      workerURL = "";
    }
  }

  win.__gosx_scene3d_gltf_worker = {
    isAvailable: function (): boolean {
      return workerCapable();
    },

    decodeGLB: async function (arrayBuffer: ArrayBuffer, options?: { inline?: boolean; keepInput?: boolean; decodeMeshopt?: boolean }): Promise<any> {
      var opts = options || {};
      var decodeMeshopt = opts.decodeMeshopt !== false;
      if (opts.inline || !workerCapable()) {
        return inlineDecodeGLB(arrayBuffer, decodeMeshopt);
      }
      var worker = ensureWorker();
      if (!worker) {
        return inlineDecodeGLB(arrayBuffer, decodeMeshopt);
      }
      var xfer = opts.keepInput ? arrayBuffer.slice(0) : arrayBuffer;
      var id = nextId++;
      try {
        var msg: any = await new Promise(function (resolve, reject) {
          pending.set(id, { resolve: resolve, reject: reject });
          worker.postMessage({ id: id, kind: "glb", arrayBuffer: xfer, decodeMeshopt: decodeMeshopt }, [xfer]);
        });
        var decoded = Array.isArray(msg.meshoptBuffers)
          ? msg.meshoptBuffers.map(function (b: ArrayBuffer | null) { return b ? new Uint8Array(b) : null; })
          : [];
        return { json: msg.json, binaryBuffer: msg.binaryBuffer || null, meshoptDecoded: decoded, usedWorker: true };
      } catch (_workerErr) {
        return inlineDecodeGLB(opts.keepInput ? arrayBuffer : xfer, decodeMeshopt);
      }
    },

    decodeMeshoptBatch: async function (tasks: Array<{ count: number; byteStride: number; bytes: Uint8Array; mode: string; filter?: string }>, options?: { inline?: boolean }): Promise<{ decoded: Uint8Array[]; usedWorker: boolean }> {
      var opts = options || {};
      var runInline = function (): { decoded: Uint8Array[]; usedWorker: boolean } {
        return {
          decoded: tasks.map(function (t) { return inlineMeshoptDecode(t.count, t.byteStride, t.bytes, t.mode, t.filter || "NONE"); }),
          usedWorker: false,
        };
      };
      if (opts.inline || !workerCapable() || !tasks.length) return runInline();
      var worker = ensureWorker();
      if (!worker) return runInline();
      var id = nextId++;
      var payloadTasks: any[] = [];
      var transfers: ArrayBuffer[] = [];
      for (var i = 0; i < tasks.length; i++) {
        var t = tasks[i];
        var slice = t.bytes.slice().buffer;
        payloadTasks.push({ count: t.count, byteStride: t.byteStride, buffer: slice, mode: t.mode, filter: t.filter || "NONE" });
        transfers.push(slice);
      }
      try {
        var msg: any = await new Promise(function (resolve, reject) {
          pending.set(id, { resolve: resolve, reject: reject });
          worker.postMessage({ id: id, kind: "meshopt", tasks: payloadTasks }, transfers);
        });
        return {
          decoded: msg.meshoptBuffers.map(function (b: ArrayBuffer) { return new Uint8Array(b); }),
          usedWorker: true,
        };
      } catch (_workerErr) {
        return runInline();
      }
    },

    dispose: dispose,
  };
})();
