// @ts-check
// GoSX browser host: zero-JSON binary SharedSignal GSXR codec and ring-frame bus.
//
// Bridges high-frequency Hub/Go state updates directly to DOM shared-signal
// subscribers and GPU Float32Array/uniform sinks without JSON.stringify or
// JSON.parse. Matches client/bridge/gsxr.go byte-for-byte:
//   - Version 1: Fixed-stride SPSC GSXR ring buffer (64-byte header, 80-byte default slots)
//   - Version 2: Variable-length GSXR signal batch frame (24-byte header + typed entries)
(function () {
  "use strict";

  var root: any = typeof window !== "undefined" ? window : globalThis;
  var gosxNamespace: any = root.__gosx || (root.__gosx = {});
  var gosxHostNamespace: any = gosxNamespace.host || (gosxNamespace.host = {});
  if (gosxNamespace.gsxr && gosxNamespace.gsxr.version === 2) return;

  var GSXR_MAGIC = 0x52585347; // "GSXR" little-endian
  var GSXR_RING_VERSION = 1;
  var GSXR_FRAME_VERSION = 2;
  var RING_HEADER_WORDS = 16;
  var FRAME_HEADER_BYTES = 24;
  var DEFAULT_RING_RECORD_WORDS = 20;

  var TARGET_DOM = 1 << 0;
  var TARGET_GPU = 1 << 1;
  var TARGET_ALL = TARGET_DOM | TARGET_GPU;

  var KIND_NULL = 0;
  var KIND_FALSE = 1;
  var KIND_TRUE = 2;
  var KIND_INT64 = 3;
  var KIND_FLOAT32 = 4;
  var KIND_FLOAT64 = 5;
  var KIND_STRING = 6;
  var KIND_FLOAT32_VEC = 7;
  var KIND_ARRAY = 8;
  var KIND_MAP = 9;

  var OP_SET_BOOL = 10;
  var OP_SET_INT64 = 11;
  var OP_SET_FLOAT32 = 12;
  var OP_SET_FLOAT64 = 13;
  var OP_SET_VEC32 = 14;
  var OP_SET_STRING = 15;
  var OP_SET_NULL = 16;

  var MAX_DEPTH = 128;
  var utf8Encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
  var utf8Decoder = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8", { ignoreBOM: true }) : null;

  function encodeUTF8(str: any) {
    if (utf8Encoder) return utf8Encoder.encode(str);
    var out = new Uint8Array(str.length);
    for (var i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
    return out;
  }

  function decodeUTF8(view: any, start: any, end: any) {
    if (start >= end) return "";
    if (utf8Decoder) {
      var sub = view.subarray(start, end);
      if (typeof SharedArrayBuffer === "function" && sub.buffer instanceof SharedArrayBuffer) {
        sub = new Uint8Array(sub);
      }
      return utf8Decoder.decode(sub);
    }
    var out = "";
    for (var i = start; i < end; i++) out += String.fromCharCode(view[i]);
    return out;
  }

  function toUint8View(bytes: any, byteOffset?: any, byteLength?: any) {
    if (!bytes) return null;
    if (bytes instanceof Uint8Array && byteOffset == null && byteLength == null) {
      return bytes;
    }
    if (ArrayBuffer.isView(bytes)) {
      var off = byteOffset == null ? bytes.byteOffset : (byteOffset >>> 0);
      var len = byteLength == null ? bytes.byteLength : (byteLength >>> 0);
      if (off + len > bytes.buffer.byteLength) return null;
      return new Uint8Array(bytes.buffer, off, len);
    }
    if (bytes instanceof ArrayBuffer || (typeof SharedArrayBuffer === "function" && bytes instanceof SharedArrayBuffer)) {
      var abOff = byteOffset == null ? 0 : (byteOffset >>> 0);
      var abLen = byteLength == null ? bytes.byteLength - abOff : (byteLength >>> 0);
      if (abOff + abLen > bytes.byteLength) return null;
      return new Uint8Array(bytes, abOff, abLen);
    }
    return null;
  }

  function createSignalTable() {
    var byName: any = new Map();
    var byID: any = new Map();
    var nextID = 1;
    return {
      register: function (name: any) {
        var key = String(name || "").trim();
        if (!key) return 0;
        if (byName.has(key)) return byName.get(key);
        while (nextID === 0 || byID.has(nextID)) nextID = (nextID + 1) >>> 0;
        var id = nextID;
        nextID = (nextID + 1) >>> 0;
        byName.set(key, id);
        byID.set(id, key);
        return id;
      },
      registerID: function (id: any, name: any) {
        var numID = id >>> 0;
        var key = String(name || "").trim();
        if (!numID || !key) return false;
        var existingID = byName.get(key);
        var existingName = byID.get(numID);
        if ((existingID !== undefined && existingID !== numID) ||
            (existingName !== undefined && existingName !== key)) {
          return false;
        }
        byName.set(key, numID);
        byID.set(numID, key);
        if (numID >= nextID) nextID = (numID + 1) >>> 0;
        return true;
      },
      id: function (name: any) {
        return byName.get(String(name || "")) || 0;
      },
      name: function (id: any) {
        return byID.get(id >>> 0) || "";
      },
    };
  }

  var defaultTable = createSignalTable();
  var gpuSinks: any = new Map(); // string name or number id -> Set<Float32Array | Function>

  function ensureSharedSignalStore() {
    var current = gosxNamespace.sharedSignals;
    if (current && current.values instanceof Map && current.subscribers instanceof Map) {
      return current;
    }
    var store: any = {
      values: new Map(),
      subscribers: new Map(),
      nextID: 0,
    };
    gosxNamespace.sharedSignals = store;
    return store;
  }

  function publishDOMSignal(name: any, value: any) {
    var signalName = String(name || "").trim();
    if (!signalName) return false;
    var store = ensureSharedSignalStore();
    store.values.set(signalName, value);
    var listeners = store.subscribers.get(signalName);
    if (!listeners || listeners.size === 0) return true;
    var snapshot: any[] = Array.from(listeners.values());
    for (var i = 0; i < snapshot.length; i++) {
      try {
        (snapshot[i] as any)(value, signalName);
      } catch (err) {
        if (typeof console !== "undefined" && console.error) {
          console.error("[gosx:gsxr] DOM signal subscriber failed:", err);
        }
      }
    }
    return true;
  }

  function writeToGPUSink(sink: any, value: any, name: any, id: any) {
    if (typeof sink === "function") {
      sink(value, name, id);
      return true;
    }
    if (sink instanceof Float32Array) {
      if (typeof value === "number" || typeof value === "boolean") {
        if (sink.length > 0) sink[0] = value ? Number(value) : 0;
        return true;
      }
      if (value instanceof Float32Array || Array.isArray(value)) {
        var count = Math.min(sink.length, value.length);
        for (var i = 0; i < count; i++) sink[i] = Number(value[i]) || 0;
        return true;
      }
    }
    return false;
  }

  function publishGPUSignal(name: any, id: any, value: any) {
    var delivered = false;
    if (name && gpuSinks.has(name)) {
      var byName: any[] = Array.from(gpuSinks.get(name));
      for (var i = 0; i < byName.length; i++) {
        if (writeToGPUSink(byName[i], value, name, id)) delivered = true;
      }
    }
    if (id && gpuSinks.has(id)) {
      var byID: any[] = Array.from(gpuSinks.get(id));
      for (var j = 0; j < byID.length; j++) {
        if (writeToGPUSink(byID[j], value, name, id)) delivered = true;
      }
    }
    return delivered;
  }

  function bindGPUSink(signalNameOrId: any, sink: any) {
    if (!signalNameOrId || (typeof sink !== "function" && !(sink instanceof Float32Array))) {
      return function () {};
    }
    var key = typeof signalNameOrId === "number" ? (signalNameOrId >>> 0) : String(signalNameOrId).trim();
    if (!key) return function () {};
    var set = gpuSinks.get(key);
    if (!set) {
      set = new Set();
      gpuSinks.set(key, set);
    }
    set.add(sink);
    return function () {
      var current = gpuSinks.get(key);
      if (!current) return;
      current.delete(sink);
      if (current.size === 0) gpuSinks.delete(key);
    };
  }

  var skipMask = 0;

  function deliverSignalUpdate(name: any, id: any, targets: any, value: any, table: any) {
    var resolvedName = name;
    if (!resolvedName && id) {
      resolvedName = (table && table.name(id)) || defaultTable.name(id) || "";
    }
    var mask = (targets ? (targets & 0xff) : TARGET_ALL) & ~skipMask;
    if ((mask & TARGET_DOM) !== 0 && resolvedName) {
      publishDOMSignal(resolvedName, value);
    }
    if ((mask & TARGET_GPU) !== 0) {
      publishGPUSignal(resolvedName, id >>> 0, value);
    }
  }

  // Dynamic growable binary writer with zero JSON allocations.
  function createWriter(initialCap: any) {
    var buf = new Uint8Array(initialCap || 256);
    var dv = new DataView(buf.buffer);
    var len = 0;
    function ensure(extra: any) {
      var needed = len + extra;
      if (needed <= buf.length) return;
      var nextCap = buf.length * 2;
      while (nextCap < needed) nextCap *= 2;
      var next = new Uint8Array(nextCap);
      next.set(buf.subarray(0, len));
      buf = next;
      dv = new DataView(buf.buffer);
    }
    return {
      u8: function (v: any) { ensure(1); buf[len++] = v & 0xff; },
      u16: function (v: any) { ensure(2); dv.setUint16(len, v & 0xffff, true); len += 2; },
      u32: function (v: any) { ensure(4); dv.setUint32(len, v >>> 0, true); len += 4; },
      i64: function (v: any) {
        ensure(8);
        if (typeof v === "bigint") {
          var lo = Number(v & BigInt(0xffffffff));
          var hi = Number((v >> BigInt(32)) & BigInt(0xffffffff));
          dv.setUint32(len, lo >>> 0, true);
          dv.setInt32(len + 4, hi | 0, true);
        } else {
          var num = Math.trunc(Number(v));
          var loN = num >>> 0;
          var hiN = Math.floor((num - loN) / 4294967296);
          dv.setUint32(len, loN, true);
          dv.setInt32(len + 4, hiN | 0, true);
        }
        len += 8;
      },
      f32: function (v: any) { ensure(4); dv.setFloat32(len, Number(v), true); len += 4; },
      f64: function (v: any) { ensure(8); dv.setFloat64(len, Number(v), true); len += 8; },
      bytes: function (arr: any) {
        if (!arr || !arr.length) return;
        ensure(arr.length);
        buf.set(arr, len);
        len += arr.length;
      },
      reserve: function (n: any) { ensure(n); var off = len; len += n; return off; },
      patchU32: function (off: any, v: any) { dv.setUint32(off, v >>> 0, true); },
      length: function () { return len; },
      finish: function () { return buf.slice(0, len); },
    };
  }

  function writeBinaryValue(w: any, val: any, forceVec32: any, depth: any) {
    if (depth > MAX_DEPTH) throw new Error("[gosx:gsxr] max nesting depth exceeded");
    if (forceVec32 || val instanceof Float32Array) {
      var vecLen = val.length >>> 0;
      if (vecLen > 0xffff) throw new Error("[gosx:gsxr] float32 vec exceeds 65535");
      w.u8(KIND_FLOAT32_VEC);
      w.u16(vecLen);
      for (var vi = 0; vi < vecLen; vi++) {
        var fv = Number(val[vi]);
        if (!Number.isFinite(fv)) throw new Error("[gosx:gsxr] non-finite float32");
        w.f32(fv);
      }
      return;
    }
    if (val === null || val === undefined) {
      w.u8(KIND_NULL);
      return;
    }
    var t = typeof val;
    if (t === "boolean") {
      w.u8(val ? KIND_TRUE : KIND_FALSE);
      return;
    }
    if (t === "bigint") {
      w.u8(KIND_INT64);
      w.i64(val);
      return;
    }
    if (t === "number") {
      if (!Number.isFinite(val)) throw new Error("[gosx:gsxr] non-finite number");
      if (Number.isInteger(val) && !Object.is(val, -0) && val >= -9007199254740991 && val <= 9007199254740991) {
        w.u8(KIND_INT64);
        w.i64(val);
      } else {
        w.u8(KIND_FLOAT64);
        w.f64(val);
      }
      return;
    }
    if (t === "string") {
      var strBytes = encodeUTF8(val);
      w.u8(KIND_STRING);
      w.u32(strBytes.length);
      w.bytes(strBytes);
      return;
    }
    if (Array.isArray(val)) {
      w.u8(KIND_ARRAY);
      w.u32(val.length);
      for (var ai = 0; ai < val.length; ai++) {
        writeBinaryValue(w, val[ai], false, depth + 1);
      }
      return;
    }
    if (t === "object") {
      var keys = Object.keys(val).sort();
      w.u8(KIND_MAP);
      w.u32(keys.length);
      for (var ki = 0; ki < keys.length; ki++) {
        var key = keys[ki];
        var keyBytes = encodeUTF8(key);
        w.u32(keyBytes.length);
        w.bytes(keyBytes);
        writeBinaryValue(w, val[key], false, depth + 1);
      }
      return;
    }
    w.u8(KIND_NULL);
  }

  function readBinaryValue(view: any, dv: any, pos: any, end: any, depth: any) {
    if (depth > MAX_DEPTH || pos >= end) return null;
    var kind = view[pos++];
    switch (kind) {
      case KIND_NULL:
        return { value: null, next: pos, isVec32: false };
      case KIND_FALSE:
        return { value: false, next: pos, isVec32: false };
      case KIND_TRUE:
        return { value: true, next: pos, isVec32: false };
      case KIND_INT64: {
        if (pos + 8 > end) return null;
        var lo = dv.getUint32(pos, true);
        var hi = dv.getInt32(pos + 4, true);
        pos += 8;
        var num: any = hi * 4294967296 + lo;
        if (!Number.isSafeInteger(num) && typeof BigInt === "function") {
          num = (BigInt(hi) << BigInt(32)) | BigInt(lo);
        }
        return { value: num, next: pos, isVec32: false };
      }
      case KIND_FLOAT32: {
        if (pos + 4 > end) return null;
        var f32 = dv.getFloat32(pos, true);
        if (!Number.isFinite(f32)) return null;
        return { value: f32, next: pos + 4, isVec32: false };
      }
      case KIND_FLOAT64: {
        if (pos + 8 > end) return null;
        var f64 = dv.getFloat64(pos, true);
        if (!Number.isFinite(f64)) return null;
        return { value: f64, next: pos + 8, isVec32: false };
      }
      case KIND_STRING: {
        if (pos + 4 > end) return null;
        var strLen = dv.getUint32(pos, true);
        pos += 4;
        if (pos + strLen > end) return null;
        var s = decodeUTF8(view, pos, pos + strLen);
        return { value: s, next: pos + strLen, isVec32: false };
      }
      case KIND_FLOAT32_VEC: {
        if (pos + 2 > end) return null;
        var vecCount = dv.getUint16(pos, true);
        pos += 2;
        if (pos + vecCount * 4 > end) return null;
        var f32Arr = new Float32Array(vecCount);
        for (var vi = 0; vi < vecCount; vi++) {
          var vf = dv.getFloat32(pos, true);
          if (!Number.isFinite(vf)) return null;
          f32Arr[vi] = vf;
          pos += 4;
        }
        return { value: f32Arr, next: pos, isVec32: true };
      }
      case KIND_ARRAY: {
        if (pos + 4 > end) return null;
        var arrCount = dv.getUint32(pos, true);
        pos += 4;
        if (arrCount > end - pos) return null;
        var items: any[] = new Array(arrCount);
        for (var ai = 0; ai < arrCount; ai++) {
          var elem = readBinaryValue(view, dv, pos, end, depth + 1);
          if (!elem) return null;
          items[ai] = elem.value;
          pos = elem.next;
        }
        return { value: items, next: pos, isVec32: false };
      }
      case KIND_MAP: {
        if (pos + 4 > end) return null;
        var mapCount = dv.getUint32(pos, true);
        pos += 4;
        if (mapCount * 5 > end - pos) return null;
        var obj: any = {};
        for (var mi = 0; mi < mapCount; mi++) {
          if (pos + 4 > end) return null;
          var keyLen = dv.getUint32(pos, true);
          pos += 4;
          if (pos + keyLen > end) return null;
          var key = decodeUTF8(view, pos, pos + keyLen);
          pos += keyLen;
          var mapped = readBinaryValue(view, dv, pos, end, depth + 1);
          if (!mapped) return null;
          Object.defineProperty(obj, key, { value: mapped.value, enumerable: true, writable: true, configurable: true });
          pos = mapped.next;
        }
        return { value: obj, next: pos, isVec32: false };
      }
      default:
        return null;
    }
  }

  function encodeFrame(entriesOrMap: any, options?: any) {
    var opts = options || {};
    var seq = (opts.sequence || 0) >>> 0;
    var flags = (opts.flags || 0) >>> 0;
    var entries: any;
    if (Array.isArray(entriesOrMap)) {
      entries = entriesOrMap;
    } else if (entriesOrMap && typeof entriesOrMap === "object") {
      entries = Object.keys(entriesOrMap).sort().map(function (name: any) {
        return { name: name, value: entriesOrMap[name], targets: TARGET_ALL };
      });
    } else {
      entries = [];
    }

    var w = createWriter(FRAME_HEADER_BYTES + entries.length * 32);
    w.reserve(FRAME_HEADER_BYTES);
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i] || {};
      var name = String(entry.name || "");
      var nameBytes = name ? encodeUTF8(name) : null;
      var nameLen = nameBytes ? nameBytes.length : 0;
      if (nameLen > 0xffff) throw new Error("[gosx:gsxr] signal name too long");
      var sigID = (entry.id || entry.signalID || 0) >>> 0;
      if (!sigID && !nameLen) throw new Error("[gosx:gsxr] signal name or id required");
      var targets = entry.targets ? (entry.targets & 0xff) : TARGET_ALL;
      w.u32(sigID);
      w.u16(nameLen);
      w.u8(targets);
      w.u8(0);
      if (nameLen > 0) w.bytes(nameBytes);
      if (entry.float32Vec) {
        writeBinaryValue(w, entry.float32Vec, true, 0);
      } else {
        writeBinaryValue(w, entry.value, false, 0);
      }
    }
    var payloadBytes = w.length() - FRAME_HEADER_BYTES;
    w.patchU32(0, GSXR_MAGIC);
    w.patchU32(4, GSXR_FRAME_VERSION);
    w.patchU32(8, seq);
    w.patchU32(12, flags);
    w.patchU32(16, entries.length);
    w.patchU32(20, payloadBytes);
    return w.finish();
  }

  function decodeFrame(bytes: any, table?: any) {
    var view = toUint8View(bytes);
    if (!view || view.byteLength < FRAME_HEADER_BYTES) return null;
    var dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
    var magic = dv.getUint32(0, true);
    var version = dv.getUint32(4, true);
    if (magic !== GSXR_MAGIC || version !== GSXR_FRAME_VERSION) return null;
    var sequence = dv.getUint32(8, true);
    var flags = dv.getUint32(12, true);
    var count = dv.getUint32(16, true);
    var payloadBytes = dv.getUint32(20, true);
    if (FRAME_HEADER_BYTES + payloadBytes !== view.byteLength) return null;
    if (count * 9 > payloadBytes) return null;

    var entries: any[] = new Array(count);
    var pos = FRAME_HEADER_BYTES;
    var end = view.byteLength;
    for (var i = 0; i < count; i++) {
      if (pos + 8 > end) return null;
      var sigID = dv.getUint32(pos, true);
      var nameLen = dv.getUint16(pos + 4, true);
      var targets = view[pos + 6];
      pos += 8;
      if (pos + nameLen > end) return null;
      var name = "";
      if (nameLen > 0) {
        name = decodeUTF8(view, pos, pos + nameLen);
        pos += nameLen;
      } else if (sigID !== 0) {
        name = (table && table.name(sigID)) || defaultTable.name(sigID) || "";
      }
      var decoded = readBinaryValue(view, dv, pos, end, 0);
      if (!decoded) return null;
      pos = decoded.next;
      entries[i] = {
        id: sigID,
        name: name,
        targets: targets,
        value: decoded.value,
        isFloat32Vec: decoded.isVec32,
      };
    }
    if (pos !== end) return null;
    return {
      magic: magic,
      version: version,
      sequence: sequence,
      flags: flags,
      entries: entries,
    };
  }

  function createRingReader(table: any) {
    var cachedBuf: any = null, cachedOff: any = -1, cachedLen: any = -1;
    var u32: any = null, f32: any = null, u8: any = null, dv: any = null, isSAB: any = false;
    var vecScratch: any[] = [];
    function attach(buf: any, byteOffset?: any, byteLength?: any) {
      var view = ArrayBuffer.isView(buf);
      var ab = view ? buf.buffer : buf;
      var off = byteOffset == null ? (view ? buf.byteOffset : 0) : (byteOffset >>> 0);
      var len = byteLength == null ? (view ? buf.byteLength : ((ab && ab.byteLength) || 0)) : (byteLength >>> 0);
      if (!ab || (off & 3) !== 0 || len < 64 || off + len > ab.byteLength) return false;
      if (ab !== cachedBuf || off !== cachedOff || len !== cachedLen) {
        var words = len >>> 2;
        u32 = new Uint32Array(ab, off, words);
        f32 = new Float32Array(ab, off, words);
        u8 = new Uint8Array(ab, off, len);
        dv = new DataView(ab, off, len);
        cachedBuf = ab;
        cachedOff = off;
        cachedLen = len;
        isSAB = typeof SharedArrayBuffer === "function" && ab instanceof SharedArrayBuffer;
      }
      return true;
    }
    function decodeSlot(slotWordOffset: any, strideWords: any) {
      var op = u32[slotWordOffset] >>> 0;
      var sigID = u32[slotWordOffset + 1] >>> 0;
      var meta = u32[slotWordOffset + 2] >>> 0;
      var revision = u32[slotWordOffset + 3] >>> 0;
      var targets = meta & 0xff;
      var count = (meta >>> 8) & 0xff;
      var batchSeq = (meta >>> 16) & 0xffff;
      var payloadWord = slotWordOffset + 4;
      var payloadByte = payloadWord * 4;
      var value: any = null;
      switch (op) {
        case OP_SET_BOOL:
          value = (u32[payloadWord] >>> 0) !== 0;
          break;
        case OP_SET_INT64: {
          var lo = dv.getUint32(payloadByte, true);
          var hi = dv.getInt32(payloadByte + 4, true);
          var num: any = hi * 4294967296 + lo;
          if (!Number.isSafeInteger(num) && typeof BigInt === "function") {
            num = (BigInt(hi) << BigInt(32)) | BigInt(lo);
          }
          value = num;
          break;
        }
        case OP_SET_FLOAT32:
          value = f32[payloadWord];
          break;
        case OP_SET_FLOAT64:
          value = dv.getFloat64(payloadByte, true);
          break;
        case OP_SET_VEC32: {
          var maxFloats = strideWords - 4;
          var n = count > maxFloats ? maxFloats : count;
          var arr = vecScratch[n];
          if (!arr) {
            arr = new Float32Array(n);
            vecScratch[n] = arr;
          }
          for (var vi = 0; vi < n; vi++) arr[vi] = f32[payloadWord + vi];
          value = arr;
          break;
        }
        case OP_SET_STRING: {
          var maxBytes = (strideWords - 4) * 4;
          var sn = count > maxBytes ? maxBytes : count;
          value = decodeUTF8(u8, payloadByte, payloadByte + sn);
          break;
        }
        case OP_SET_NULL:
        default:
          value = null;
          break;
      }
      return {
        op: op,
        id: sigID,
        targets: targets,
        count: count,
        batchSeq: batchSeq,
        revision: revision,
        value: value,
      };
    }
    return {
      header: function (buf: any, byteOffset?: any, byteLength?: any) {
        if (!attach(buf, byteOffset, byteLength)) return null;
        var useAtomics = isSAB && typeof Atomics === "object";
        return {
          magic: u32[0] >>> 0,
          version: u32[1] >>> 0,
          capacityRecords: u32[2] >>> 0,
          recordWords: u32[3] >>> 0,
          head: (useAtomics ? Atomics.load(u32, 4) : u32[4]) >>> 0,
          tail: (useAtomics ? Atomics.load(u32, 5) : u32[5]) >>> 0,
          dropped: u32[6] >>> 0,
          flags: u32[7] >>> 0,
        };
      },
      drain: function (buf: any, visitor: any, byteOffset?: any, byteLength?: any) {
        if (typeof visitor !== "function" || !attach(buf, byteOffset, byteLength)) return -1;
        if ((u32[0] >>> 0) !== GSXR_MAGIC || (u32[1] >>> 0) !== GSXR_RING_VERSION) return -1;
        var cap = u32[2] >>> 0, stride = u32[3] >>> 0;
        if (cap === 0 || stride < 8 || u32.length < RING_HEADER_WORDS + cap * stride) return -1;
        var cap2 = cap * 2;
        var useAtomics = isSAB && typeof Atomics === "object";
        var head = (useAtomics ? Atomics.load(u32, 4) : u32[4]) >>> 0;
        var tail = (useAtomics ? Atomics.load(u32, 5) : u32[5]) >>> 0;
        if (head >= cap2 || tail >= cap2) return -1;
        var pending = head >= tail ? head - tail : cap2 - tail + head;
        if (pending > cap) return -1;
        if (pending === 0) return 0;
        var consumed = 0;
        for (var i = 0; i < pending; i++) {
          var idx = tail >= cap ? tail - cap : tail;
          var slot = RING_HEADER_WORDS + idx * stride;
          var rec = decodeSlot(slot, stride);
          var keepGoing = visitor(rec);
          tail = tail + 1;
          if (tail >= cap2) tail = 0;
          consumed++;
          if (keepGoing === false) break;
        }
        if (useAtomics) Atomics.store(u32, 5, tail);
        else u32[5] = tail;
        return consumed;
      },
      drainToSignals: function (this: any, buf: any, options?: any) {
        var opts = options || {};
        var tbl = opts.table || table || defaultTable;
        return this.drain(buf, function (rec: any) {
          var val = rec.value instanceof Float32Array && (rec.targets & TARGET_DOM) !== 0
            ? new Float32Array(rec.value)
            : rec.value;
          deliverSignalUpdate("", rec.id, rec.targets, val, tbl);
          return true;
        }, opts.byteOffset, opts.byteLength);
      },
    };
  }

  function createRingWriter(buf: any, capacityRecords?: any, recordWords?: any) {
    var view = toUint8View(buf);
    if (!view || (view.byteOffset & 3) !== 0 || view.byteLength < 64) {
      throw new Error("[gosx:gsxr] ring buffer must be 4-byte aligned and >= 64 bytes");
    }
    var u32 = new Uint32Array(view.buffer, view.byteOffset, view.byteLength >>> 2);
    var f32 = new Float32Array(view.buffer, view.byteOffset, view.byteLength >>> 2);
    var dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
    var isSAB = typeof SharedArrayBuffer === "function" && view.buffer instanceof SharedArrayBuffer;
    var useAtomics = isSAB && typeof Atomics === "object";
    var rev = 0;

    var cap = capacityRecords >>> 0;
    var stride = (recordWords || DEFAULT_RING_RECORD_WORDS) >>> 0;
    if (cap > 0) {
      var neededWords = RING_HEADER_WORDS + cap * stride;
      if (u32.length < neededWords || stride < 8) {
        throw new Error("[gosx:gsxr] ring buffer too small for configured capacity");
      }
      u32.fill(0, 0, RING_HEADER_WORDS);
      u32[0] = GSXR_MAGIC;
      u32[1] = GSXR_RING_VERSION;
      u32[2] = cap;
      u32[3] = stride;
    } else {
      if ((u32[0] >>> 0) !== GSXR_MAGIC || (u32[1] >>> 0) !== GSXR_RING_VERSION) {
        throw new Error("[gosx:gsxr] invalid ring header");
      }
      cap = u32[2] >>> 0;
      stride = u32[3] >>> 0;
    }
    var cap2 = cap * 2;

    function acquireSlot() {
      var head = (useAtomics ? Atomics.load(u32, 4) : u32[4]) >>> 0;
      var tail = (useAtomics ? Atomics.load(u32, 5) : u32[5]) >>> 0;
      var used = head >= tail ? head - tail : cap2 - tail + head;
      if (used >= cap) {
        u32[6] = (u32[6] + 1) >>> 0;
        return -1;
      }
      var idx = head >= cap ? head - cap : head;
      return RING_HEADER_WORDS + idx * stride;
    }

    function commitSlot() {
      var head = ((useAtomics ? Atomics.load(u32, 4) : u32[4]) >>> 0) + 1;
      if (head >= cap2) head = 0;
      if (useAtomics) Atomics.store(u32, 4, head);
      else u32[4] = head;
    }

    function writeSlotHeader(slot: any, op: any, sigID: any, targets: any, count: any) {
      rev = (rev + 1) >>> 0;
      var t = targets ? (targets & 0xff) : TARGET_ALL;
      u32[slot] = op >>> 0;
      u32[slot + 1] = sigID >>> 0;
      u32[slot + 2] = (t | ((count & 0xff) << 8)) >>> 0;
      u32[slot + 3] = rev;
      u32.fill(0, slot + 4, slot + stride);
    }

    return {
      pushBool: function (sigID: any, val: any, targets?: any) {
        var slot = acquireSlot();
        if (slot < 0 || !sigID) return false;
        writeSlotHeader(slot, OP_SET_BOOL, sigID, targets, 1);
        u32[slot + 4] = val ? 1 : 0;
        commitSlot();
        return true;
      },
      pushInt64: function (sigID: any, val: any, targets?: any) {
        var slot = acquireSlot();
        if (slot < 0 || !sigID) return false;
        writeSlotHeader(slot, OP_SET_INT64, sigID, targets, 1);
        var byteOff = (slot + 4) * 4;
        if (typeof val === "bigint") {
          dv.setUint32(byteOff, Number(val & BigInt(0xffffffff)) >>> 0, true);
          dv.setInt32(byteOff + 4, Number((val >> BigInt(32)) & BigInt(0xffffffff)) | 0, true);
        } else {
          var num = Math.trunc(Number(val));
          var lo = num >>> 0;
          var hi = Math.floor((num - lo) / 4294967296);
          dv.setUint32(byteOff, lo, true);
          dv.setInt32(byteOff + 4, hi | 0, true);
        }
        commitSlot();
        return true;
      },
      pushFloat32: function (sigID: any, val: any, targets?: any) {
        if (!Number.isFinite(val)) return false;
        var slot = acquireSlot();
        if (slot < 0 || !sigID) return false;
        writeSlotHeader(slot, OP_SET_FLOAT32, sigID, targets, 1);
        f32[slot + 4] = val;
        commitSlot();
        return true;
      },
      pushFloat64: function (sigID: any, val: any, targets?: any) {
        if (!Number.isFinite(val)) return false;
        var slot = acquireSlot();
        if (slot < 0 || !sigID) return false;
        writeSlotHeader(slot, OP_SET_FLOAT64, sigID, targets, 1);
        dv.setFloat64((slot + 4) * 4, val, true);
        commitSlot();
        return true;
      },
      pushVec32: function (sigID: any, vec: any, targets?: any) {
        if (!vec || !vec.length || vec.length > stride - 4 || vec.length > 16 || !sigID) return false;
        var slot = acquireSlot();
        if (slot < 0) return false;
        writeSlotHeader(slot, OP_SET_VEC32, sigID, targets, vec.length);
        for (var i = 0; i < vec.length; i++) f32[slot + 4 + i] = Number(vec[i]) || 0;
        commitSlot();
        return true;
      },
      pushString: function (sigID: any, text: any, targets?: any) {
        var bytes = encodeUTF8(String(text || ""));
        var maxBytes = (stride - 4) * 4;
        if (bytes.length > maxBytes || bytes.length > 255 || !sigID) return false;
        var slot = acquireSlot();
        if (slot < 0) return false;
        writeSlotHeader(slot, OP_SET_STRING, sigID, targets, bytes.length);
        view!.set(bytes, (slot + 4) * 4);
        commitSlot();
        return true;
      },
    };
  }

  var sharedRingReader = createRingReader(defaultTable);

  function applyFrame(bytes: any, options?: any) {
    var opts = options || {};
    var tbl = opts.table || defaultTable;
    var frame = decodeFrame(bytes, tbl);
    if (!frame) return -1;
    for (var i = 0; i < frame.entries.length; i++) {
      var e = frame.entries[i];
      deliverSignalUpdate(e.name, e.id, e.targets, e.value, tbl);
    }
    return frame.entries.length;
  }

  function applyBytes(bytes: any, options?: any) {
    var view = toUint8View(bytes);
    if (!view || view.byteLength < 8) return -1;
    var dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
    if (dv.getUint32(0, true) !== GSXR_MAGIC) return -1;
    var version = dv.getUint32(4, true);
    var previousSkipMask = skipMask;
    skipMask = ((options && options.skipTargets) || 0) & 0xff;
    try {
      if (version === GSXR_RING_VERSION) return sharedRingReader.drainToSignals(view, options);
      if (version === GSXR_FRAME_VERSION) return applyFrame(view, options);
    } finally {
      skipMask = previousSkipMask;
    }
    return -1;
  }

  var gsxrAPI = {
    version: GSXR_FRAME_VERSION,
    MAGIC: GSXR_MAGIC,
    RING_VERSION: GSXR_RING_VERSION,
    FRAME_VERSION: GSXR_FRAME_VERSION,
    TARGET_DOM: TARGET_DOM,
    TARGET_GPU: TARGET_GPU,
    TARGET_ALL: TARGET_ALL,
    KIND_NULL: KIND_NULL,
    KIND_FALSE: KIND_FALSE,
    KIND_TRUE: KIND_TRUE,
    KIND_INT64: KIND_INT64,
    KIND_FLOAT32: KIND_FLOAT32,
    KIND_FLOAT64: KIND_FLOAT64,
    KIND_STRING: KIND_STRING,
    KIND_FLOAT32_VEC: KIND_FLOAT32_VEC,
    KIND_ARRAY: KIND_ARRAY,
    KIND_MAP: KIND_MAP,
    OP_SET_BOOL: OP_SET_BOOL,
    OP_SET_INT64: OP_SET_INT64,
    OP_SET_FLOAT32: OP_SET_FLOAT32,
    OP_SET_FLOAT64: OP_SET_FLOAT64,
    OP_SET_VEC32: OP_SET_VEC32,
    OP_SET_STRING: OP_SET_STRING,
    OP_SET_NULL: OP_SET_NULL,
    table: defaultTable,
    createSignalTable: createSignalTable,
    encodeFrame: encodeFrame,
    decodeFrame: decodeFrame,
    createRingReader: createRingReader,
    createRingWriter: createRingWriter,
    applyFrame: applyFrame,
    applyBytes: applyBytes,
    bindGPUSink: bindGPUSink,
    publishDOMSignal: publishDOMSignal,
  };

  gosxNamespace.gsxr = gsxrAPI;
  gosxHostNamespace.gsxr = gsxrAPI;
})();
