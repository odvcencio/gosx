// instance-stream-bridge.ts — lazy loader for the opt-in binary
// instance-transform fast path (bootstrap-feature-scene3d-instance-stream.js).
// @ts-check
//
// This file ships in the BASE scene3d bundle (bootstrap-feature-scene3d.js),
// the same as command-bridge.ts, which it mirrors: every Scene3D page pays a
// tiny fixed cost for this loader, but the actual instance-stream chunk
// (instance-stream.ts, ~1KB gzip) is fetched only the first time a caller
// actually streams a frame through handle.applyInstanceStream. A page that
// never calls it never fetches the chunk.
//
// Before this file existed, mount.ts's handle.applyInstanceStream read
// window.__gosx_scene3d_instance_stream_apply directly: present only if an
// author (or a Go/WASM engine) had ALREADY inserted a plain, hand-written
// <script src="/gosx/bootstrap-feature-scene3d-instance-stream.js"> tag
// themselves. That tag got no CSP nonce (so it was rejected outright on a
// nonce-based CSP), no versioned/hashed URL (so it got the year-long
// immutable Cache-Control server/runtime_assets.go applies to a versioned
// request, forever, from an unversioned path an app rebuild could silently
// change under it), and a first frame that arrived before the tag executed
// was dropped with no signal (the caller got {applied:false} and had no way
// to know whether that meant "stale revision" or "the chunk isn't here").
// This loader fixes all three: it reads the versioned URL island.go embeds,
// applies the same nonce/crossorigin/referrer policy every other lazy
// sub-feature chunk gets, and never silently drops a frame — see
// applyInstanceStreamFrame below.
(function() {
  if (typeof window === "undefined" || window.__gosxScene3DInstanceStreamBridgeLoader) return;
  window.__gosxScene3DInstanceStreamBridgeLoader = true;

  var loadPromise: any = null;

  // pendingFrames coalesces a frame that arrives while the chunk's one-time
  // load is still in flight, keyed by mount identity and then by the
  // frame's batch id (pendingBatchInfo). A page-owned game loop streaming
  // instance transforms every frame (60 fps, tens of KB each) during a
  // load that stalls for even a second or two used to queue every frame it
  // sent — tens of megabytes — because each queued call kept its own full
  // byte copy alive until the shared load settled. A later call for the
  // SAME (mount, batch) instead OVERWRITES the bucket slot below; nothing
  // else ever holds a direct reference to the byte copy it replaces (every
  // pending call's own .then() closure captures only the small, shared
  // key/mount/bucket, and re-reads the CURRENT bucket entry when the load
  // settles — see applyInstanceStreamFrame), so the replaced copy is
  // immediately eligible for garbage collection, not held alive for the
  // rest of the stall. The pending set this bounds is sized by the number
  // of distinct (mount, batch) pairs currently streaming, not by how many
  // frames arrived during the stall.
  var pendingFrames = new Map();

  // View caller bytes once for both the header scan and the deferred copy.
  // An already-loaded codec still receives the original buffer directly.
  function asUint8Array(bytes: any) {
    try {
      if (bytes instanceof Uint8Array) return bytes;
      if (bytes && bytes.buffer instanceof ArrayBuffer && typeof bytes.byteOffset === "number") {
        return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      }
      if (typeof ArrayBuffer !== "undefined" && bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
    } catch (_e) {}
    return null;
  }

  // GSXI_HEADER_BYTES and the magic/idLen field offsets mirror
  // decodeInstanceStreamFrame in instance-stream.ts -- see that file for
  // the authoritative wire format doc and the real decoder/validator. This
  // is deliberately NOT a decoder: it reads only far enough into the
  // header (the magic, then the length-prefixed batch id right after it)
  // to build a coalescing key BEFORE the chunk that owns real validation
  // has loaded. A frame this cannot even parse that far still gets a key
  // (the shared "unparsed" sentinel below), so repeated malformed frames
  // coalesce too, instead of growing the pending set once per call the
  // way the real decoder's eventual rejection would not.
  var GSXI_HEADER_BYTES = 24;
  var utf8Decoder = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : null;

  function decodeBatchIDBytes(view: any, start: any, end: any) {
    if (utf8Decoder) return utf8Decoder.decode(view.subarray(start, end));
    var out = "";
    for (var i = start; i < end; i++) out += String.fromCharCode(view[i]);
    return out;
  }

  // Return the plain batch ID for coalescing and load-failure reports.
  // Null marks malformed bytes; an empty or literal "unparsed" batch ID
  // remains distinct once the caller adds the valid-ID namespace.
  function pendingBatchID(view: any) {
    if (view && view.byteLength >= GSXI_HEADER_BYTES &&
        view[0] === 0x47 && view[1] === 0x53 && view[2] === 0x58 && view[3] === 0x49) {
      try {
        // The complete header is present, so read its little-endian length
        // without allocating a second view over the same bytes.
        var idLen = view[20] | (view[21] << 8);
        var idEnd = GSXI_HEADER_BYTES + idLen;
        if (idEnd <= view.byteLength) {
          var batchId = decodeBatchIDBytes(view, GSXI_HEADER_BYTES, idEnd);
          return batchId;
        }
      } catch (_e) {}
    }
    return null;
  }

  // reportChunkLoadFailure is the load-time counterpart to instance-stream.ts's
  // own reportFailure: a frame that could not be applied because the CHUNK
  // itself never loaded must fail exactly as visibly as one the chunk
  // rejected after loading (malformed bytes, unknown batch, ...) — a
  // console.error plus a gosx:scene3d:instance-stream-error CustomEvent on
  // the mount, never a silent drop. Called once per still-pending (mount,
  // batch) when the load fails, never once per dropped/superseded frame —
  // see applyInstanceStreamFrame.
  function reportChunkLoadFailure(mount: any, batchId: any) {
    var reason = "instance-stream chunk failed to load";
    try {
      console.error("[gosx] scene3d instance-stream: " + reason + (batchId ? " (batch " + batchId + ")" : ""));
    } catch (_e) {}
    if (mount && typeof mount.dispatchEvent === "function") {
      var detail = { reason: reason, batchId: batchId || "" };
      var event = typeof CustomEvent === "function"
        ? new CustomEvent("gosx:scene3d:instance-stream-error", { detail: detail, bubbles: true })
        : { type: "gosx:scene3d:instance-stream-error", detail: detail };
      mount.dispatchEvent(event);
    }
    return { applied: false, reason: reason };
  }

  // loadInstanceStreamBridge fetches the chunk at most once per page,
  // exactly like command-bridge.ts's loadCommandBridge: every caller during
  // the in-flight load shares the SAME promise, so N mounts that each call
  // applyInstanceStream before the chunk arrives cause exactly one <script>
  // fetch, not N. A caller after the chunk already loaded resolves
  // immediately, synchronously-in-effect (a resolved promise's .then still
  // runs as a microtask, matching every other call's contract).
  function loadInstanceStreamBridge() {
    if (window.__gosx_scene3d_instance_stream_apply) return Promise.resolve(window.__gosx_scene3d_instance_stream_apply);
    if (loadPromise) return loadPromise;
    loadPromise = window.__gosx.host.scripts.load({
      src: resolveSceneSubFeatureURL("gosxScene3dInstanceStreamUrl", "/gosx/bootstrap-feature-scene3d-instance-stream.js"),
      async: true, removeOnError: false,
      parent: document.head || document.documentElement || document.body,
      nonce: typeof gosxApplyCurrentScriptNonce === "function" ? gosxApplyCurrentScriptNonce : undefined,
      ready() {
        var fn = window.__gosx_scene3d_instance_stream_apply;
        if (typeof fn !== "function") {
          loadPromise = null;
          throw new Error("instance-stream chunk loaded but did not publish its apply function");
        }
        return fn;
      },
      failure(error: any) { loadPromise = null; return error; },
    });
    return loadPromise;
  }

  // The queued path gives a caller's buffer an independent copy before
  // this loader defers applying it to a later microtask. decodeInstanceStreamFrame's own doc comment already documents
  // the zero-copy contract applyInstanceStreamFrame's caller relies on: the
  // source buffer is only guaranteed valid until that SYNCHRONOUS call
  // returns, because a per-frame encoder is free to reuse or free it right
  // after. The fast (already-loaded) path below still calls apply()
  // synchronously and needs no copy; only a frame queued behind the
  // one-time chunk load needs its own copy, since the encoder's buffer may
  // already be gone by the time the queued .then() runs.
  // Explicit residency for typed Go-WASM producers. This loads the shared
  // codec without creating an invisible instance or queueing a dummy frame.
  // The same promise and CSP-aware script loader serve every caller.
  var namespace = window.__gosx || (window.__gosx = {});
  var host = namespace.host || (namespace.host = {});
  var sceneHost = host.scene3d || (host.scene3d = {});
  sceneHost.preloadInstanceStream = loadInstanceStreamBridge;

  // applyInstanceStreamFrame is mount.ts's handle.applyInstanceStream body.
  // It lazy-loads the chunk on first use. A frame that arrives while that
  // one-time load is in flight is coalesced into pendingFrames, keyed by
  // (mount, batch id). Each queued call keeps its own entry/token: a later
  // transform frame replaces an earlier transform frame for the same batch,
  // but the latest transform-plus-color frame is retained ahead of a later
  // transform-only frame, because the latter depends on the count and colors
  // the former establishes. When the load settles, the first reaction drains
  // the bucket, applies the retained frames in submission order, and stores
  // each result on its own entry; every call then resolves with its own
  // result, or as superseded if its entry was replaced. A load failure
  // reports through reportChunkLoadFailure exactly once per still-pending
  // batch, the same way a decode or apply failure already does.
  window.__gosx_scene3d_apply_instance_stream_frame = function(sceneState: any, bytes: any, scheduleRender: any, mount: any) {
    var apply = window.__gosx_scene3d_instance_stream_apply;
    if (typeof apply === "function") return apply(sceneState, bytes, scheduleRender, mount);

    var view = asUint8Array(bytes);
    var batchId = pendingBatchID(view);
    var key = batchId === null ? "unparsed" : "id:" + batchId;
    var kind = batchId === null ? -1 : view![5];
    var entry: any = { sceneState: sceneState, collection: sceneState.instancedMeshes, bytes: view ? view.slice() : bytes, scheduleRender: scheduleRender, kind: kind, result: null };
    var bucket = pendingFrames.get(mount);
    if (!bucket) {
      bucket = new Map();
      pendingFrames.set(mount, bucket);
    }
    var queued = bucket.get(key);
    if (!queued) {
      queued = { frames: [] };
      bucket.set(key, queued);
    }
    if (kind === 0) {
      queued.frames = queued.frames.filter(function(frame: any) { return frame.kind === 1; });
      queued.frames.push(entry);
    } else {
      queued.frames = [entry];
    }

    function settleBucket(loadedApply: any, failed: boolean) {
      var current = bucket.get(key);
      if (!current) return;
      bucket.delete(key);
      if (bucket.size === 0) pendingFrames.delete(mount);
      if (failed || typeof loadedApply !== "function") {
        var failure = reportChunkLoadFailure(mount, batchId);
        for (var i = 0; i < current.frames.length; i++) current.frames[i].result = failure;
        return;
      }
      for (var j = 0; j < current.frames.length; j++) {
        var frame = current.frames[j];
        // A declaration may have retired/recreated this ID while loading.
        if (frame.collection !== frame.sceneState.instancedMeshes) {
          frame.result = { applied: false, reason: "instance declaration changed while loading" };
        } else {
          frame.result = loadedApply(frame.sceneState, frame.bytes, frame.scheduleRender, mount);
        }
      }
    }

    return loadInstanceStreamBridge().then(function(loadedApply: any) {
      settleBucket(loadedApply || window.__gosx_scene3d_instance_stream_apply, false);
      if (entry.result) return entry.result;
      return { applied: false, reason: "superseded by a newer frame for the same batch" };
    }, function(_err: any) {
      settleBucket(null, true);
      if (entry.result) return entry.result;
      return { applied: false, reason: "superseded by a newer frame for the same batch" };
    });
  };
})();
