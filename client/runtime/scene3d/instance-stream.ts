// instance-stream.ts — Scene3D binary instance-transform fast path.
// @ts-check
//
// The opt-in counterpart to command-runtime.ts. A page-owned game loop that
// wants to update a registered InstancedMesh batch's per-instance transforms
// every frame without paying for a MountCommandBatch JSON round trip calls
// window.__gosx_scene3d_instance_stream_bridge.dispatchInstanceStream(target,
// bytes) with the raw bytes scene.InstanceStreamFrame.Encode produced. This
// chunk (bootstrap-feature-scene3d-instance-stream.js) is fetched lazily on
// the FIRST such call, by instance-stream-bridge.ts -- part of the base
// scene3d bundle every page pays for -- not by the caller; see that file's
// doc comment for the load, queue, and error-event contract.
//
// This file owns everything the fast path needs once loaded, so mount.ts
// (the base bundle every Scene3D page pays for) carries only a tiny
// forwarding method:
//
//   1. The wire decoder (decodeInstanceStreamFrame).
//   2. applyInstanceStreamFrame, published as
//      window.__gosx_scene3d_instance_stream_apply, which mount.ts's
//      handle.applyInstanceStream calls once this chunk has loaded. It
//      writes straight into a registered InstancedMesh batch's sceneState
//      entry -- bypassing SceneIR diffing and the JSON command pipeline
//      entirely -- then asks for the next scheduled render the same way
//      applyCommands does.
//   3. The same target-resolution/dispatch convenience command-runtime.ts
//      provides for applyCommands: resolve a mount or engine id to its
//      ready handle, retrying until a timeout, then call
//      handle.applyInstanceStream(bytes).
//
// Transform frames keep the mounted count. Transform+color frames replace
// the active count, local matrices and normalized RGBA together, retaining the
// batch's geometry/material/parent. InstanceStreamSkinnedPose
// stays reserved permanently, by design, not just for now: an
// InstancedGLBMesh crowd's clip/time/loop state already has an owner, the
// PoseFrame/GSP2 channel (scene/pose_frame.go, command-runtime.ts's
// dispatchPoseFrame/applyMountedPoseFrame). Wiring a second apply target for
// the same job here would give callers two incompatible ways to stream the
// same skinned-pose data; use PoseFrame for that instead. A frame carrying
// the reserved kind fails named (console.error plus a
// gosx:scene3d:instance-stream-error event) instead of being silently
// dropped.
(function() {
  if (typeof window === "undefined" || window.__gosx_scene3d_instance_stream_bridge) return;

  var MAGIC0 = 0x47, MAGIC1 = 0x53, MAGIC2 = 0x58, MAGIC3 = 0x49; // "GSXI"
  var HEADER_BYTES = 24;
  var STRIDE_BY_KIND: Record<string, any> = { 0: 16, 1: 20, 2: 18, 3: 5 };
  // Kind 3 (quantized TRS) carries a 24-byte cell (origin xyz, step xyz, float32 LE)
  // before its payload of 5 uint32 words per instance. See scene/instance_stream_quant.go.
  var QUANTIZED_KIND = 3, QUANTIZED_CELL_BYTES = 24;
  var utf8Decoder = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : null;

  function align4(n: any) {
    var rem = n % 4;
    return rem === 0 ? n : n + (4 - rem);
  }

  // readUint64LE combines two little-endian uint32 reads instead of using
  // DataView.getBigUint64, so this codec runs unchanged on an engine without
  // BigInt-typed DataView accessors. A per-frame revision counter never
  // approaches Number.MAX_SAFE_INTEGER (2^53), so the combination is exact.
  function readUint64LE(dv: any, offset: number) {
    var lo = dv.getUint32(offset, true);
    var hi = dv.getUint32(offset + 4, true);
    return hi * 4294967296 + lo;
  }

  function decodeID(view: any, start: any, end: any) {
    if (utf8Decoder) {
      return utf8Decoder.decode(view.subarray(start, end));
    }
    var out = "";
    for (var i = start; i < end; i++) out += String.fromCharCode(view[i]);
    return out;
  }

  // decodeInstanceStreamFrame parses the bytes scene.InstanceStreamFrame.Encode
  // (scene/instance_stream.go) produced. It returns null for anything it does
  // not recognize -- too short, bad magic, unsupported version or kind, or a
  // length that disagrees with the header -- rather than throwing, so a
  // malformed or truncated frame (a dropped WebSocket chunk, a caller bug)
  // reaches applyInstanceStreamFrame's named-failure path instead of
  // crashing the render loop.
  function decodeInstanceStreamFrame(bytes: any) {
    if (!bytes) return null;
    var view;
    if (bytes instanceof Uint8Array) {
      view = bytes;
    } else if (bytes.buffer instanceof ArrayBuffer) {
      view = new Uint8Array(bytes.buffer, bytes.byteOffset || 0, bytes.byteLength);
    } else if (bytes instanceof ArrayBuffer) {
      view = new Uint8Array(bytes);
    } else {
      return null;
    }
    if (view.byteLength < HEADER_BYTES) return null;
    if (view[0] !== MAGIC0 || view[1] !== MAGIC1 || view[2] !== MAGIC2 || view[3] !== MAGIC3) return null;
    var dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
    if (dv.getUint8(4) !== 1) return null; // version
    var kind = dv.getUint8(5);
    var stride = STRIDE_BY_KIND[kind];
    if (!stride) return null;
    var revisionLo = dv.getUint32(8, true), revisionHi = dv.getUint32(12, true);
    var revision = revisionHi * 4294967296 + revisionLo;
    var count = dv.getUint32(16, true);
    var idLen = dv.getUint16(20, true);
    var idEnd = HEADER_BYTES + idLen;
    if (idEnd > view.byteLength) return null;
    var batchId = decodeID(view, HEADER_BYTES, idEnd);
    var payloadOffset = HEADER_BYTES + align4(idLen);
    var floatCount = count * stride;
    if (kind === QUANTIZED_KIND) return decodeQuantizedFrame(view, dv, batchId, revisionLo, revisionHi, count, payloadOffset);
    if (payloadOffset + floatCount * 4 !== view.byteLength) return null;
    var data;
    try {
      // Zero-copy view into the source buffer. Valid only until the caller
      // reuses or frees that buffer, so a consumer MUST copy out (see
      // applyInstanceStreamFrame's TypedArray.set into its own retained
      // buffer below) before returning to the event loop.
      data = new Float32Array(view.buffer, view.byteOffset + payloadOffset, floatCount);
    } catch (_err) {
      // view.byteOffset + payloadOffset was not 4-byte aligned (an odd
      // subarray a caller handed in). Fall back to an explicit float-by-float
      // read instead of failing the frame outright.
      data = new Float32Array(floatCount);
      for (var i = 0; i < floatCount; i++) data[i] = dv.getFloat32(payloadOffset + i * 4, true);
    }
    return { batchId: batchId, revision: revision, revisionLo: revisionLo, revisionHi: revisionHi, kind: kind, stride: stride, count: count, data: data };
  }

  // decodeQuantizedFrame reads an InstanceStreamQuantizedTRS frame: a cell and
  // count*5 words. Like the float kinds, words is a zero-copy view when the
  // source is 4-byte aligned and a copy otherwise.
  function decodeQuantizedFrame(view: any, dv: any, batchId: any, revisionLo: number, revisionHi: number, count: number, cellOffset: number) {
    var wordCount = count * 5;
    var payloadOffset = cellOffset + QUANTIZED_CELL_BYTES;
    if (payloadOffset + wordCount * 4 !== view.byteLength) return null;
    var origin = [dv.getFloat32(cellOffset, true), dv.getFloat32(cellOffset + 4, true), dv.getFloat32(cellOffset + 8, true)];
    var step = [dv.getFloat32(cellOffset + 12, true), dv.getFloat32(cellOffset + 16, true), dv.getFloat32(cellOffset + 20, true)];
    var words;
    try {
      words = new Uint32Array(view.buffer, view.byteOffset + payloadOffset, wordCount);
    } catch (_err) {
      words = new Uint32Array(wordCount);
      for (var i = 0; i < wordCount; i++) words[i] = dv.getUint32(payloadOffset + i * 4, true);
    }
    return { batchId: batchId, revision: revisionHi * 4294967296 + revisionLo, revisionLo: revisionLo, revisionHi: revisionHi, kind: QUANTIZED_KIND, stride: 5, count: count, cell: { origin: origin, step: step }, words: words, data: words };
  }

  // --- quantized TRS (kind 3) -------------------------------------------
  //
  // The batch keeps the packed words and the cell as its source of truth
  // (entry._quantizedTRS). The GPU-driven instancing host reads them directly
  // and expands them in WGSL. Everything else (WebGL2, classic WebGPU draws,
  // picking, shadows of non-owned batches, group parents) reads
  // entry.transforms and entry.colors, which here are lazy accessors that
  // expand the words to column-major matrices on the CPU once per frame
  // revision. That is the documented fallback to Kind 0 expansion.
  var cpuExpansions = 0;

  function half(h: number) {
    var e = (h >> 10) & 0x1f, m = h & 0x3ff, sign = (h & 0x8000) ? -1 : 1;
    if (e === 0) return sign * m * 5.960464477539063e-8;
    if (e === 31) return sign * Infinity;
    return sign * (1 + m / 1024) * Math.pow(2, e - 15);
  }

  // expandQuantized fills matrices (16 floats) and colors (4 floats) for every
  // instance. The math mirrors the WGSL decode in indirect-instancing.ts and
  // the Go reference in scene.InstanceStreamFrame.QuantizedTRS.
  function expandQuantized(q: any) {
    var n = q.count, w = q.words, o = q.origin, st = q.step;
    var m = new Float32Array(n * 16), c = new Float32Array(n * 4);
    var K = 0.7071067811865476, S = 2 / 1023 * K;
    var a = [0, 0, 0, 0];
    for (var i = 0; i < n; i++) {
      var b = i * 5, w0 = w[b], w1 = w[b + 1], w2 = w[b + 2], w3 = w[b + 3], w4 = w[b + 4];
      var px = Math.fround(Math.fround((w0 & 0xffff) * st[0]) + o[0]);
      var py = Math.fround(Math.fround((w0 >>> 16) * st[1]) + o[1]);
      var pz = Math.fround(Math.fround((w1 & 0xffff) * st[2]) + o[2]);
      var sx = half(w1 >>> 16), sy = half(w2 & 0xffff), sz = half(w2 >>> 16);
      var idx = w3 & 3, sum = 0, slot = 0;
      for (var k = 0; k < 4; k++) {
        if (k === idx) continue;
        var v = ((w3 >>> (2 + slot * 10)) & 1023) * S - K;
        a[k] = v; sum += v * v; slot++;
      }
      a[idx] = Math.sqrt(Math.max(0, 1 - sum));
      var x = a[0], y = a[1], z = a[2], ww = a[3];
      var xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = ww * x, wy = ww * y, wz = ww * z;
      var t = i * 16;
      m[t] = (1 - 2 * (yy + zz)) * sx; m[t + 1] = 2 * (xy + wz) * sx; m[t + 2] = 2 * (xz - wy) * sx; m[t + 3] = 0;
      m[t + 4] = 2 * (xy - wz) * sy; m[t + 5] = (1 - 2 * (xx + zz)) * sy; m[t + 6] = 2 * (yz + wx) * sy; m[t + 7] = 0;
      m[t + 8] = 2 * (xz + wy) * sz; m[t + 9] = 2 * (yz - wx) * sz; m[t + 10] = (1 - 2 * (xx + yy)) * sz; m[t + 11] = 0;
      m[t + 12] = px; m[t + 13] = py; m[t + 14] = pz; m[t + 15] = 1;
      var u = i * 4;
      c[u] = (w4 & 255) / 255; c[u + 1] = ((w4 >>> 8) & 255) / 255; c[u + 2] = ((w4 >>> 16) & 255) / 255; c[u + 3] = (w4 >>> 24) / 255;
    }
    cpuExpansions++;
    (window as any).__gosx_scene3d_quantized_cpu_expansions = cpuExpansions;
    return { revision: q.revision, matrices: m, colors: c };
  }

  function quantizedExpanded(q: any) {
    if (!q.expanded || q.expanded.revision !== q.revision || q.expanded.matrices.length !== q.count * 16) q.expanded = expandQuantized(q);
    return q.expanded;
  }

  // attachQuantizedAccessors gives an entry that holds entry._quantizedTRS the
  // lazy transforms and colors accessors. They are not enumerable, so the
  // planner's Object.assign copy does not expand anything; the planner calls
  // this again on the copy. A later plain assignment (a group parent composing
  // transforms) replaces the accessor with a data property.
  function attachQuantizedAccessors(entry: any) {
    function replace(name: string, get: any) {
      Object.defineProperty(entry, name, {
        configurable: true, enumerable: false,
        get: get,
        set: function(this: any, value: any) { Object.defineProperty(this, name, { value: value, writable: true, configurable: true, enumerable: true }); },
      });
    }
    replace("transforms", function(this: any) { var q = this._quantizedTRS; return q ? quantizedExpanded(q).matrices : null; });
    replace("colors", function(this: any) { var q = this._quantizedTRS; return q ? quantizedExpanded(q).colors : null; });
  }

  window.__gosx_scene3d_quantized_attach = attachQuantizedAccessors;

  function applyQuantizedTRS(entry: any, frame: any, revisions: any, scheduleRender: any, mount: any) {
    var cell = frame.cell;
    for (var axis = 0; axis < 3; axis++) {
      if (!Number.isFinite(cell.origin[axis]) || !Number.isFinite(cell.step[axis]) || !(cell.step[axis] > 0)) {
        return reportFailure(mount, "invalid quantized instance cell", frame.batchId);
      }
    }
    var words = frame.words;
    // Half-precision infinities and NaNs in a scale field would put a
    // non-finite matrix on the GPU. Reject the whole frame before publishing.
    var maxBits = 0, mirrored = 0, farX = 0, farY = 0, farZ = 0;
    for (var n = 0; n < frame.count; n++) {
      var b = n * 5, w0 = words[b], w1 = words[b + 1], w2 = words[b + 2];
      farX = Math.max(farX, w0 & 0xffff); farY = Math.max(farY, w0 >>> 16); farZ = Math.max(farZ, w1 & 0xffff);
      var sx = (w1 >>> 16) & 0x7fff, sy = w2 & 0x7fff, sz = (w2 >>> 16) & 0x7fff;
      if (sx >= 0x7c00 || sy >= 0x7c00 || sz >= 0x7c00) {
        return reportFailure(mount, "non-finite quantized instance scale", frame.batchId);
      }
      // An odd number of negative scales mirrors the instance.
      mirrored |= (w1 ^ w2 ^ (w2 << 16)) >>> 31;
      if (sx > maxBits) maxBits = sx;
      if (sy > maxBits) maxBits = sy;
      if (sz > maxBits) maxBits = sz;
    }
    var q = entry._quantizedTRS;
    if (!q || !q.store || q.store.length < frame.count * 5) {
      var capacity = Math.max(frame.count, q && q.store ? q.store.length / 5 * 2 : 0);
      q = { store: new Uint32Array(capacity * 5), words: null, count: 0, origin: new Float32Array(3), step: new Float32Array(3), revision: 0, expanded: null };
    }
    q.words = q.store.subarray(0, frame.count * 5);
    q.words.set(words);
    q.count = frame.count;
    q.origin[0] = cell.origin[0]; q.origin[1] = cell.origin[1]; q.origin[2] = cell.origin[2];
    q.step[0] = cell.step[0]; q.step[1] = cell.step[1]; q.step[2] = cell.step[2];
    q.revision = entry._instanceStreamChangeCounter = (entry._instanceStreamChangeCounter || 0) + 1;
    q.expanded = null;
    // The least and the greatest place in the cell, and maxScale bounds every
    // axis scale: enough for shadow bounds without expanding the stream. The
    // cell's own size won't do. It is 65,535 units along an axis on which all
    // instances have the same place, such as the height of a group on a floor.
    q.maxScale = half(maxBits);
    q.mirrored = mirrored === 1;
    // No instances have no box, or the shadow maps would reach to the cell.
    q.bounds = frame.count ? {
      minX: q.origin[0], minY: q.origin[1], minZ: q.origin[2],
      maxX: q.origin[0] + farX * q.step[0], maxY: q.origin[1] + farY * q.step[1], maxZ: q.origin[2] + farZ * q.step[2],
    } : null;
    entry._quantizedTRS = q;
    entry._cachedTransforms = null;
    entry._cachedInstanceColors = null;
    entry._instanceStreamBuffer = null;
    entry._instanceStreamColorStorage = null;
    attachQuantizedAccessors(entry);
    entry.count = frame.count;
    entry._instanceStreamRevision = q.revision;
    revisions.set(entry, [frame.revisionHi, frame.revisionLo]);
    scheduleRender("instance-stream");
    return { applied: true, revision: frame.revision };
  }

  // --- apply (called through mount.ts's handle.applyInstanceStream) ---

  function reportFailure(mount: any, reason: string, batchId: any) {
    console.error("[gosx] scene3d instance-stream: " + reason + (batchId ? " (batch " + batchId + ")" : ""));
    if (mount && typeof mount.dispatchEvent === "function") {
      var detail = { reason: reason, batchId: batchId || "" };
      var event = typeof CustomEvent === "function"
        ? new CustomEvent("gosx:scene3d:instance-stream-error", { detail: detail, bubbles: true })
        : { type: "gosx:scene3d:instance-stream-error", detail: detail };
      mount.dispatchEvent(event);
    }
    return { applied: false, reason: reason };
  }

  // targetCollection names which sceneState collection a wire Kind updates.
  // Skinned poses retain their single owner on the GSP2 channel.
  function targetCollection(sceneState: any, kind: any) {
    return kind === 0 || kind === 1 || kind === 3 ? sceneState.instancedMeshes || [] : null;
  }

  // InstanceChange revisions are per attribute. Ranges are sorted half-open
  // instance-index pairs, never byte offsets. Published snapshots and their
  // ranges are frozen so every renderer can consume them independently.
  function publishInstanceChange(entry: any, property: string, ranges: any, full: boolean) {
    var previous = entry[property];
    var baseRevision = previous && Number.isFinite(previous.revision) ? previous.revision : 0;
    var copied = full ? [] : ranges.slice();
    if (typeof Object.freeze === "function") {
      for (var i = 0; i < copied.length; i++) Object.freeze(copied[i]);
      Object.freeze(copied);
    }
    var change = { baseRevision: baseRevision, revision: baseRevision + 1, ranges: copied, full: full };
    if (typeof Object.freeze === "function") Object.freeze(change);
    entry[property] = change;
    return change;
  }

  function appendChangedInstance(ranges: any, index: number) {
    var last = ranges.length - 1;
    if (last >= 0 && ranges[last][1] === index) ranges[last][1] = index + 1;
    else ranges.push([index, index + 1]);
  }

  function instanceRangesToPairs(ranges: any) {
    var pairs = [];
    for (var i = 0; i < ranges.length; i++) pairs.push(ranges[i][0], ranges[i][1]);
    return pairs;
  }

  // applyInstanceStreamFrame writes bytes into the mounted InstancedMesh
  // batch they name. sceneState and scheduleRender are the mount's own
  // closure state, passed in by mount.ts's forwarding handle method so this
  // file needs no access to renderer internals to do its job.
  //
  // The per-batch revision counter used to live in a module-scope Map
  // (revisionsByBatchID), shared by every Scene3D mount this chunk's IIFE
  // ever sees on the page. Two independent mounts that happen to register a
  // batch under the same id -- plausible, since a batch id is author-chosen
  // per component instance, not page-unique -- then shared one revision
  // counter: a frame for mount B could be rejected as "stale" because mount
  // A had already advanced past that revision, or vice versa. The counter
  // now lives on sceneState itself, so it is scoped to the one mount that
  // owns it, exactly like every other piece of per-mount state this
  // function reads and writes.
  function applyInstanceStreamFrame(sceneState: any, bytes: any, scheduleRender: any, mount: any) {
    var frame = decodeInstanceStreamFrame(bytes);
    if (!frame) return reportFailure(mount, "malformed or unrecognized instance-stream frame", "");
    var collection = targetCollection(sceneState, frame.kind);
    if (!collection) return reportFailure(mount, "unsupported instance-stream kind " + frame.kind, frame.batchId);
    var entry = null;
    for (var i = 0; i < collection.length; i++) {
      if (collection[i] && collection[i].id === frame.batchId) { entry = collection[i]; break; }
    }
    if (!entry) return reportFailure(mount, "unknown instance-stream batch id", frame.batchId);
    // Entry identity owns a declaration lifetime; reusing an ID after a full
    // declaration never inherits an old stream revision or retains old entries.
    var revisions = sceneState._instanceStreamRevisions;
    if (!(revisions instanceof WeakMap)) sceneState._instanceStreamRevisions = revisions = new WeakMap();
    var lastRevision = revisions.get(entry) || [0, 0];
    if (!Number.isFinite(frame.revisionLo) || !Number.isFinite(frame.revisionHi) || (frame.revisionHi === 0 && frame.revisionLo === 0) ||
        frame.revisionHi < lastRevision[0] || (frame.revisionHi === lastRevision[0] && frame.revisionLo <= lastRevision[1])) return { applied: false, reason: "stale-revision" };
    if (frame.kind === 0 && frame.count !== entry.count) {
      return reportFailure(mount, "instance-stream count " + frame.count + " does not match mounted batch count " + entry.count, frame.batchId);
    }
    if (frame.kind !== 3 && entry._quantizedTRS) entry._quantizedTRS = null;
    if (frame.kind === 1) return applyTransformColors(entry, frame, revisions, scheduleRender, mount);
    if (frame.kind === 3) return applyQuantizedTRS(entry, frame, revisions, scheduleRender, mount);
    var floatsNeeded = frame.count * 16;
    var dst = entry._instanceStreamBuffer, src = frame.data;
    var suppliedLo = entry._dirtyStart, suppliedHi = entry._dirtyEnd;
    var suppliedRange = Number.isInteger(suppliedLo) && Number.isInteger(suppliedHi) && suppliedLo >= 0 && suppliedHi > suppliedLo && suppliedHi <= frame.count;
    // Dirty bounds are producer hints only. Snapshot and clear them here so
    // renderers consume the revisioned metadata below, never another renderer's state.
    entry._dirtyStart = entry._dirtyEnd = 0;
    var ranges: number[][] = [], full = false, changed = false;
    if (!(dst instanceof Float32Array) || dst.length !== floatsNeeded) {
      dst = entry._instanceStreamBuffer = new Float32Array(floatsNeeded);
      entry.transforms = dst;
      dst.set(src.subarray(0, floatsNeeded));
      full = changed = true;
    } else if (suppliedRange) {
      full = suppliedHi - suppliedLo > frame.count * 0.5;
      if (full) dst.set(src);
      else {
        dst.set(src.subarray(suppliedLo * 16, suppliedHi * 16), suppliedLo * 16);
        ranges.push([suppliedLo, suppliedHi]);
      }
      changed = true;
    } else {
      // Exact legacy detection batches equal matrices into contiguous copies.
      // Once more than half the instances or 32 spans are dirty, stop scanning
      // early and use one dense copy; animated crowds therefore never require a
      // full-array comparison pass to discover a dense update.
      var changedInstances = 0;
      for (var inst = 0; inst < frame.count; inst++) {
        var b = inst * 16, diff = false;
        for (var k = 0; k < 16; k++) if (dst[b + k] !== src[b + k]) { diff = true; break; }
        if (!diff) continue;
        changed = true;
        changedInstances++;
        appendChangedInstance(ranges, inst);
        if (changedInstances / frame.count > 0.5 || ranges.length > 32) {
          full = true;
          break;
        }
      }
      if (full) dst.set(src);
      else {
        for (var span = 0; span < ranges.length; span++) {
          var lo = ranges[span][0], hi = ranges[span][1];
          dst.set(src.subarray(lo * 16, hi * 16), lo * 16);
        }
      }
    }
    entry._instanceStreamBuffer = dst;
    entry.transforms = entry._cachedTransforms = dst;
    revisions.set(entry, [frame.revisionHi, frame.revisionLo]);
    if (changed) {
      publishInstanceChange(entry, "_gosxTransformChange", instanceRangesToPairs(ranges), full);
      entry._instanceStreamRevision = (entry._instanceStreamChangeCounter = (entry._instanceStreamChangeCounter || 0) + 1);
    }
    scheduleRender("instance-stream");
    return { applied: true, revision: frame.revision };
  }

  function applyTransformColors(entry: any, frame: any, revisions: any, scheduleRender: any, mount: any) {
    // Validate the complete payload before touching retained storage. The
    // producer owns frame.data and may overwrite it as soon as apply returns.
    for (var i = 0; i < frame.data.length; i++) {
      if (!Number.isFinite(frame.data[i])) return reportFailure(mount, "non-finite instance transform or color", frame.batchId);
    }
    var storage = entry._instanceStreamColorStorage;
    if (!storage || storage.capacity < frame.count) {
      var capacity = Math.max(frame.count, storage ? storage.capacity * 2 : 0);
      storage = { capacity: capacity, transforms: new Float32Array(capacity * 16), colors: new Float32Array(capacity * 4), count: -1 };
    }
    var newShape = storage.count !== frame.count;
    // Allocate both active views before publishing any part of this update.
    if (newShape) {
      storage.transformView = storage.transforms.subarray(0, frame.count * 16);
      storage.colorView = storage.colors.subarray(0, frame.count * 4);
    }
    var transformRanges: number[][] = [], colorRanges: number[][] = [];
    var transformFull = newShape, colorFull = newShape;
    var transformChanged = newShape, colorChanged = newShape;
    var tChangedInstances = 0, cChangedInstances = 0;
    for (var n = 0; n < frame.count; n++) {
      var source = n * 20, matrix = n * 16, color = n * 4;
      var tDiff = false, cDiff = false;
      if (!transformFull) for (var c = 0; c < 16; c++) if (storage.transforms[matrix + c] !== frame.data[source + c]) { tDiff = true; break; }
      if (!colorFull) for (var k = 0; k < 4; k++) if (storage.colors[color + k] !== frame.data[source + 16 + k]) { cDiff = true; break; }
      if (tDiff) {
        transformChanged = true; tChangedInstances++; appendChangedInstance(transformRanges, n);
        if (tChangedInstances / frame.count > 0.5 || transformRanges.length > 32) transformFull = true;
      }
      if (cDiff) {
        colorChanged = true; cChangedInstances++; appendChangedInstance(colorRanges, n);
        if (cChangedInstances / frame.count > 0.5 || colorRanges.length > 32) colorFull = true;
      }
      for (var tc = 0; tc < 16; tc++) storage.transforms[matrix + tc] = frame.data[source + tc];
      for (var cc = 0; cc < 4; cc++) storage.colors[color + cc] = frame.data[source + 16 + cc];
    }
    storage.count = frame.count;
    entry._instanceStreamColorStorage = storage;
    entry.transforms = entry._cachedTransforms = storage.transformView;
    entry.colors = entry._cachedInstanceColors = storage.colorView;
    entry._instanceStreamBuffer = storage.transformView;
    entry.count = frame.count;
    // Keep legacy producer hints out of the published output metadata.
    entry._dirtyStart = entry._dirtyEnd = 0;
    if (transformChanged) publishInstanceChange(entry, "_gosxTransformChange", instanceRangesToPairs(transformRanges), transformFull);
    if (colorChanged) publishInstanceChange(entry, "_gosxColorChange", instanceRangesToPairs(colorRanges), colorFull);
    if (transformChanged || colorChanged) {
      entry._instanceStreamRevision = (entry._instanceStreamChangeCounter = (entry._instanceStreamChangeCounter || 0) + 1);
    }
    revisions.set(entry, [frame.revisionHi, frame.revisionLo]);
    scheduleRender("instance-stream");
    return { applied: true, revision: frame.revision };
  }

  window.__gosx_scene3d_instance_stream_apply = applyInstanceStreamFrame;

  // --- dispatch convenience (mirrors command-runtime.ts's record/key/ready) ---

  function key(target: any, options: any) {
    if (options && typeof options.engineID === "string" && options.engineID.trim()) return options.engineID.trim();
    if (typeof target === "string" && target.trim()) return target.trim();
    if (target && typeof target.id === "string" && target.id.trim()) return target.id.trim();
    return "";
  }

  function ready(handle: any) {
    return Boolean(handle && handle.__gosxScene3DCommandReady === true && typeof handle.applyInstanceStream === "function");
  }

  function record(target: any, options: any) {
    if (ready(target)) return target;
    if (target && ready(target.__gosxScene3DHandle)) return target.__gosxScene3DHandle;
    var id = key(target, options || {});
    var mount = id && document && typeof document.getElementById === "function" ? document.getElementById(id) : null;
    if (mount && ready(mount.__gosxScene3DHandle)) return mount.__gosxScene3DHandle;
    var engine = id && window.__gosx && window.__gosx.engines && typeof window.__gosx.engines.get === "function" ? window.__gosx.engines.get(id) : null;
    return engine && ready(engine.handle) ? engine.handle : null;
  }

  // dispatchInstanceStream polls for a ready mount the same way
  // command-runtime.ts's dispatchCommands does, then hands the raw bytes to
  // handle.applyInstanceStream. Each call resolves synchronously once the
  // mount is ready, so a hot per-frame caller that keeps its own ready-handle
  // reference (resolve once, reuse across frames) can also call
  // applyInstanceStream directly and skip this helper's polling entirely.
  function dispatchInstanceStream(target: any, bytes: any, options: any) {
    var opts = options || {};
    var id = key(target, opts);
    var deadline = Date.now() + Math.max(0, Math.floor(Number(opts.timeoutMS) || 10000));
    function poll(resolve: any, reject: any) {
      var handle = record(target, opts);
      if (handle) return resolve(handle.applyInstanceStream(bytes));
      if (!id) return reject(new Error("Scene3D instance-stream target is not ready and has no stable id"));
      if (Date.now() >= deadline) return reject(new Error("Scene3D instance-stream target did not become ready: " + id));
      setTimeout(function() { poll(resolve, reject); }, 16);
    }
    return new Promise(poll);
  }

  window.__gosx_scene3d_instance_stream_bridge = {
    decode: decodeInstanceStreamFrame,
    dispatchInstanceStream: dispatchInstanceStream,
  };
})();
