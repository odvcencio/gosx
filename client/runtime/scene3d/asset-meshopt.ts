// EXT_meshopt_compression decoder, shipped in the glTF chunk.
//
// window.__gosx_scene3d_asset_ext.meshopt.decode(count, stride, source, mode, filter)
// returns the decoded bytes of one bufferView: count elements of stride bytes.
//   mode    "ATTRIBUTES" (vertex codec, versions 0 and 1), "TRIANGLES" (index
//           buffer codec, versions 0 and 1), or "INDICES" (index sequence
//           codec, versions 0 and 1)
//   filter  "NONE", "OCTAHEDRAL", "QUATERNION", or "EXPONENTIAL"
//
// The formats are those of meshoptimizer, which the extension specifies. The
// tests decode gltfpack output and compare it with the same asset written
// without compression.
(function () {
  var win: any = window;
  var ext: any = win.__gosx_scene3d_asset_ext || (win.__gosx_scene3d_asset_ext = {});

  // The codec is one self-contained factory. The worker host (gltf-decode-
  // worker.ts) serializes this factory's source into the Blob worker, so the
  // inline and worker decoders can never drift apart: every fix and every
  // validation rule here applies to both.
  function meshoptCodecFactory() {
  var BLOCK_BYTES = 8192;
  var BLOCK_MAX_VERTICES = 256;
  var GROUP = 16;

  function fail(message: string): never {
    throw new Error("meshopt: " + message);
  }

  function validateDecode(count: number, stride: number, mode: string, filter = "NONE") {
    if (!Number.isSafeInteger(count) || count < 0) fail("invalid count " + count);
    if (!Number.isInteger(stride) || stride < 1) fail("invalid byteStride " + stride);
    if (count * stride > 256 * 1024 * 1024) fail("decoded size exceeds per-view budget");
    if (mode === "ATTRIBUTES") {
      if (stride > 256 || stride % 4) fail("vertex stride must be a multiple of 4 up to 256");
    } else {
      if (mode !== "TRIANGLES" && mode !== "INDICES") fail("unknown mode " + mode);
      if (stride !== 2 && stride !== 4) fail("index byteStride must be 2 or 4");
      if (mode === "TRIANGLES" && count % 3) fail("triangle index count must be a multiple of 3");
      if (filter !== "NONE") fail("filter " + filter + " is only valid with ATTRIBUTES mode");
    }
    if (filter === "OCTAHEDRAL" && (stride === 4 || stride === 8) ||
        filter === "QUATERNION" && stride === 8 || filter === "EXPONENTIAL" || filter === "NONE") return;
    fail("invalid filter " + filter + " for stride " + stride);
  }
  // One byte group: 16 values in 0, 1, 2, 4 or 8 bit form. A packed value equal to
  // the form's maximum is an escape; the real byte follows the packed bits.
  function decodeGroup(src: Uint8Array, pos: number, modeBits: number, out: Uint8Array, outPos: number): number {
    var i: number;
    if (modeBits === 0) {
      for (i = 0; i < GROUP; i++) out[outPos + i] = 0;
      return pos;
    }
    if (modeBits === 8) {
      if (pos + GROUP > src.length) fail("truncated vertex data");
      for (i = 0; i < GROUP; i++) out[outPos + i] = src[pos + i];
      return pos + GROUP;
    }
    var bits = modeBits;
    var packed = (GROUP * bits) >> 3;
    var sentinel = (1 << bits) - 1;
    var escape = pos + packed;
    if (escape > src.length) fail("truncated vertex data");
    for (i = 0; i < GROUP; i++) {
      var value: number;
      if (bits === 1) {
        value = (src[pos + (i >> 3)] >> (i & 7)) & 1;
      } else {
        var byte = src[pos + ((i * bits) >> 3)];
        var shift = 8 - bits - ((i * bits) & 7);
        value = (byte >> shift) & sentinel;
      }
      if (value === sentinel) {
        if (escape >= src.length) fail("truncated vertex data");
        value = src[escape++];
      }
      out[outPos + i] = value;
    }
    return escape;
  }

  function decodeVertexBuffer(count: number, stride: number, src: Uint8Array): Uint8Array {
    if (src.length < 1) fail("vertex buffer is too short");
    if ((src[0] & 0xf0) !== 0xa0) fail("bad vertex buffer header");
    var version = src[0] & 0x0f;
    if (version > 1) fail("vertex codec version " + version + " is not supported");
    var channelsSize = version === 1 ? (stride >> 2) : 0;
    var tail = version === 0 ? Math.max(stride, 32) : Math.max(stride + channelsSize, 24);
    if (src.length < 1 + tail) fail("vertex buffer is too short");
    var out = new Uint8Array(count * stride);
    var last = version === 1
      ? src.slice(src.length - channelsSize - stride, src.length - channelsSize)
      : src.slice(src.length - stride);
    var channels = version === 1 ? src.subarray(src.length - channelsSize) : null;
    var block = Math.min(BLOCK_MAX_VERTICES, ((BLOCK_BYTES / stride) | 0) & ~(GROUP - 1));
    var end = src.length - tail;
    var pos = 1;
    var cols = [new Uint8Array(BLOCK_MAX_VERTICES), new Uint8Array(BLOCK_MAX_VERTICES), new Uint8Array(BLOCK_MAX_VERTICES), new Uint8Array(BLOCK_MAX_VERTICES)];
    for (var start = 0; start < count; start += block) {
      var n = Math.min(block, count - start);
      var aligned = (n + GROUP - 1) & ~(GROUP - 1);
      var groups = aligned / GROUP;
      var headerSize = (groups + 3) >> 2;
      var controlPos = pos;
      if (version === 1) {
        if (pos + (stride >> 2) > end) fail("truncated vertex data");
        pos += stride >> 2;
      }
      var MODE_BITS_V0 = [0, 2, 4, 8], MODE_BITS_C0 = [0, 1, 2, 4], MODE_BITS_C1 = [1, 2, 4, 8];
      for (var c = 0; c < (stride >> 2); c++) {
        var kBase = c * 4;
        var ch = channels ? channels[c] : 0;
        var chMode = ch & 0x0f;
        for (var j = 0; j < 4; j++) {
          var byteIndex = kBase + j;
          var controlMode = version === 1 ? (src[controlPos + (byteIndex >> 2)] >> ((byteIndex & 3) * 2)) & 3 : 0;
          if (version === 1 && controlMode === 2) {
            cols[j].fill(0);
          } else if (version === 1 && controlMode === 3) {
            if (pos + n > end) fail("truncated vertex data");
            cols[j].set(src.subarray(pos, pos + n));
            pos += n;
          } else {
            if (pos + headerSize > end) fail("truncated vertex data");
            var header = pos;
            pos += headerSize;
            for (var g = 0; g < groups; g++) {
              var groupMode = (src[header + (g >> 2)] >> ((g & 3) * 2)) & 3;
              var modeBits = (version === 0 ? MODE_BITS_V0 : controlMode === 0 ? MODE_BITS_C0 : MODE_BITS_C1)[groupMode]!;
              pos = decodeGroup(src, pos, modeBits, cols[j], g * GROUP);
            }
          }
        }
        if (chMode === 0) {
          for (var j = 0; j < 4; j++) {
            var previous = last[kBase + j];
            for (var v = 0; v < n; v++) {
              var z = cols[j][v];
              previous = (previous + ((z >> 1) ^ -(z & 1))) & 0xff;
              out[(start + v) * stride + kBase + j] = previous;
            }
            last[kBase + j] = previous;
          }
        } else if (chMode === 1) {
          for (var h = 0; h < 2; h++) {
            var j0 = h * 2;
            var prev16 = last[kBase + j0] | (last[kBase + j0 + 1] << 8);
            for (var v = 0; v < n; v++) {
              var z16 = cols[j0][v] | (cols[j0 + 1][v] << 8);
              prev16 = (prev16 + ((z16 >>> 1) ^ -(z16 & 1))) & 0xffff;
              out[(start + v) * stride + kBase + j0] = prev16 & 0xff;
              out[(start + v) * stride + kBase + j0 + 1] = (prev16 >> 8) & 0xff;
            }
            last[kBase + j0] = prev16 & 0xff;
            last[kBase + j0 + 1] = (prev16 >> 8) & 0xff;
          }
        } else if (chMode === 2) {
          var rot = (ch >>> 4) & 31;
          var prev32 = (last[kBase] | (last[kBase + 1] << 8) | (last[kBase + 2] << 16) | (last[kBase + 3] << 24)) >>> 0;
          for (var v = 0; v < n; v++) {
            var z32 = (cols[0][v] | (cols[1][v] << 8) | (cols[2][v] << 16) | (cols[3][v] << 24)) >>> 0;
            var delta = rot ? (((z32 << rot) | (z32 >>> (32 - rot))) >>> 0) : z32;
            prev32 = (prev32 ^ delta) >>> 0;
            var oBase = (start + v) * stride + kBase;
            out[oBase] = prev32 & 0xff;
            out[oBase + 1] = (prev32 >>> 8) & 0xff;
            out[oBase + 2] = (prev32 >>> 16) & 0xff;
            out[oBase + 3] = (prev32 >>> 24) & 0xff;
          }
          last[kBase] = prev32 & 0xff;
          last[kBase + 1] = (prev32 >>> 8) & 0xff;
          last[kBase + 2] = (prev32 >>> 16) & 0xff;
          last[kBase + 3] = (prev32 >>> 24) & 0xff;
        } else {
          for (var j = 0; j < 4; j++) {
            for (var v = 0; v < n; v++) out[(start + v) * stride + kBase + j] = cols[j][v];
            if (n > 0) last[kBase + j] = cols[j][n - 1];
          }
        }
      }
    }
    if (pos > end) fail("vertex data overruns its buffer");
    return out;
  }

  function readVByte(src: Uint8Array, state: { pos: number }): number {
    var value = 0;
    for (var shift = 0; shift < 35; shift += 7) {
      if (state.pos >= src.length) fail("truncated index data");
      var byte = src[state.pos++];
      value |= (byte & 0x7f) << shift;
      if (byte < 0x80) return value >>> 0;
    }
    return fail("index varint is too long");
  }

  function writeIndex(out: Uint8Array, at: number, size: number, value: number) {
    out[at * size] = value & 0xff;
    out[at * size + 1] = (value >> 8) & 0xff;
    if (size === 4) {
      out[at * size + 2] = (value >> 16) & 0xff;
      out[at * size + 3] = (value >>> 24) & 0xff;
    }
  }

  function decodeIndexBuffer(count: number, size: number, src: Uint8Array): Uint8Array {
    if (src.length < 1 + count / 3 + 16) fail("index buffer is too short");
    if ((src[0] & 0xf0) !== 0xe0 || (src[0] & 0x0f) > 1) fail("bad index buffer header");
    var out = new Uint8Array(count * size);
    var edgeA = new Uint32Array(16), edgeB = new Uint32Array(16), fifo = new Uint32Array(16);
    var edgeOffset = 0, fifoOffset = 0, next = 0, last = 0;
    var code = 1;
    var state = { pos: 1 + count / 3 };
    var aux = src.length - 16;
    var payload = src.subarray(0, aux);

    function pushEdge(a: number, b: number) {
      edgeA[edgeOffset] = a; edgeB[edgeOffset] = b; edgeOffset = (edgeOffset + 1) & 15;
    }
    function pushVertex(v: number, advance: boolean) {
      fifo[fifoOffset] = v; if (advance) fifoOffset = (fifoOffset + 1) & 15;
    }
    function freeIndex(): number {
      var v = readVByte(payload, state);
      last = (last + ((v >>> 1) ^ -(v & 1))) >>> 0;
      return last;
    }

    for (var i = 0; i < count; i += 3) {
      var tri = src[code++];
      var a: number, b: number, c: number;
      if (tri < 0xf0) {
        var fe = tri >> 4;
        var slot = (edgeOffset - 1 - fe) & 15;
        a = edgeA[slot]; b = edgeB[slot];
        var fec = tri & 15;
        // 0 is the next new vertex, 1 to 12 name a recent vertex, 13 and 14 are
        // the last explicit index minus or plus one, and 15 reads an explicit
        // index.
        if (fec === 0) { c = next++; pushVertex(c, true); }
        else if (fec <= 12) { c = fifo[(fifoOffset - 1 - fec) & 15]; }
        else if (fec === 13) { c = last = (last - 1) >>> 0; pushVertex(c, true); }
        else if (fec === 14) { c = last = (last + 1) >>> 0; pushVertex(c, true); }
        else { c = freeIndex(); pushVertex(c, true); }
        pushEdge(c, b);
        pushEdge(a, c);
      } else if (tri < 0xfe) {
        var table = src[aux + (tri & 15)];
        var feb = table >> 4, fc = table & 15;
        a = next++;
        if (feb === 0) b = next++; else b = fifo[(fifoOffset - feb) & 15];
        if (fc === 0) c = next++; else c = fifo[(fifoOffset - fc) & 15];
        pushVertex(a, true);
        if (feb === 0) pushVertex(b, true);
        if (fc === 0) pushVertex(c, true);
        pushEdge(b, a); pushEdge(c, b); pushEdge(a, c);
      } else {
        if (state.pos >= aux) fail("truncated index payload");
        var packed = src[state.pos++];
        if (packed === 0) next = 0;
        var f0 = tri === 0xfe ? 0 : 15;
        var f1 = packed >> 4, f2 = packed & 15;
        a = f0 === 0 ? next++ : 0;
        b = f1 === 0 ? next++ : f1 === 15 ? 0 : fifo[(fifoOffset - f1) & 15];
        c = f2 === 0 ? next++ : f2 === 15 ? 0 : fifo[(fifoOffset - f2) & 15];
        if (f0 === 15) a = freeIndex();
        if (f1 === 15) b = freeIndex();
        if (f2 === 15) c = freeIndex();
        pushVertex(a, true);
        pushVertex(b, f1 === 0 || f1 === 15);
        pushVertex(c, f2 === 0 || f2 === 15);
        pushEdge(b, a); pushEdge(c, b); pushEdge(a, c);
      }
      writeIndex(out, i, size, a);
      writeIndex(out, i + 1, size, b);
      writeIndex(out, i + 2, size, c);
    }
    if (state.pos !== aux) fail("unexpected trailing index payload");
    return out;
  }

  function decodeIndexSequence(count: number, size: number, src: Uint8Array): Uint8Array {
    if (src.length < 1) fail("index sequence is too short");
    if ((src[0] & 0xf0) !== 0xd0) fail("bad index sequence header");
    var version = src[0] & 0x0f;
    if (version > 1) fail("index sequence version " + version + " is not supported");
    var out = new Uint8Array(count * size);
    var last = [0, 0];
    var state = { pos: 1 };
    for (var i = 0; i < count; i++) {
      var v = readVByte(src, state);
      var c = v & 1;
      var vv = v >>> 1;
      var d = ((vv >>> 1) ^ -(vv & 1)) | 0;
      last[c] = (last[c] + d) >>> 0;
      writeIndex(out, i, size, last[c]);
    }
    return out;
  }

  function filterOctahedral(data: Uint8Array, count: number, stride: number) {
    var wide = stride === 8;
    var view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    var max = wide ? 32767 : 127;
    for (var i = 0; i < count; i++) {
      var o = i * stride;
      var x = wide ? view.getInt16(o, true) : view.getInt8(o);
      var y = wide ? view.getInt16(o + 2, true) : view.getInt8(o + 1);
      var z = (wide ? view.getInt16(o + 4, true) : view.getInt8(o + 2)) - Math.abs(x) - Math.abs(y);
      var t = z >= 0 ? 0 : z;
      x += x >= 0 ? t : -t;
      y += y >= 0 ? t : -t;
      var s = max / Math.sqrt(x * x + y * y + z * z);
      var xf = Math.trunc(x * s + (x >= 0 ? 0.5 : -0.5));
      var yf = Math.trunc(y * s + (y >= 0 ? 0.5 : -0.5));
      var zf = Math.trunc(z * s + (z >= 0 ? 0.5 : -0.5));
      if (wide) { view.setInt16(o, xf, true); view.setInt16(o + 2, yf, true); view.setInt16(o + 4, zf, true); }
      else { view.setInt8(o, xf); view.setInt8(o + 1, yf); view.setInt8(o + 2, zf); }
    }
  }

  function filterExponential(data: Uint8Array, count: number, stride: number) {
    var view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    var words = (count * stride) >> 2;
    for (var i = 0; i < words; i++) {
      var v = view.getInt32(i * 4, true);
      view.setFloat32(i * 4, (v << 8 >> 8) * Math.pow(2, v >> 24), true);
    }
  }

  function filterQuat(data: Uint8Array, count: number, stride: number) {
    var view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (var i = 0; i < count; i++) {
      var o = i * 8;
      var x = view.getInt16(o, true);
      var y = view.getInt16(o + 2, true);
      var z = view.getInt16(o + 4, true);
      var w = view.getInt16(o + 6, true);
      var qc = w & 3;
      var range = Math.abs(w | 3) || 32767;
      var inv = Math.SQRT1_2 / range;
      var xf = x * inv;
      var yf = y * inv;
      var zf = z * inv;
      var wf = Math.sqrt(Math.max(0, 1 - xf * xf - yf * yf - zf * zf));
      var out = [0, 0, 0, 0];
      out[qc] = Math.trunc(wf * 32767 + 0.5);
      out[(qc + 1) & 3] = Math.trunc(xf * 32767 + (xf >= 0 ? 0.5 : -0.5));
      out[(qc + 2) & 3] = Math.trunc(yf * 32767 + (yf >= 0 ? 0.5 : -0.5));
      out[(qc + 3) & 3] = Math.trunc(zf * 32767 + (zf >= 0 ? 0.5 : -0.5));
      view.setInt16(o, out[0], true);
      view.setInt16(o + 2, out[1], true);
      view.setInt16(o + 4, out[2], true);
      view.setInt16(o + 6, out[3], true);
    }
  }

  function decodeMeshopt(count: number, stride: number, source: Uint8Array, mode: string, filter: string): Uint8Array {
    validateDecode(count, stride, mode, filter);
    var out: Uint8Array;
    if (mode === "ATTRIBUTES") out = decodeVertexBuffer(count, stride, source);
    else if (mode === "TRIANGLES") out = decodeIndexBuffer(count, stride, source);
    else out = decodeIndexSequence(count, stride, source);
    if (filter === "OCTAHEDRAL") filterOctahedral(out, count, stride);
    else if (filter === "QUATERNION") filterQuat(out, count, stride);
    else if (filter === "EXPONENTIAL") filterExponential(out, count, stride);
    return out;
  }
  return { decode: decodeMeshopt, validate: validateDecode };
  }
  var meshoptApi: any = meshoptCodecFactory();
  meshoptApi.factory = meshoptCodecFactory;
  ext.meshopt = meshoptApi;
})();
