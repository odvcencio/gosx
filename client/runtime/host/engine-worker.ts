// @ts-check
// GoSX engine worker host. One file, two halves:
//
//   Page half   Loads as the "engine-worker" runtime feature
//               (bootstrap-feature-engine-worker.js) on a page that has an
//               engine with thread "worker". It starts a dedicated Worker from
//               this same file, relays the engine's calls to the page runtime
//               (signals, Scene3D, navigation, events) and applies binary
//               frames the worker sends.
//
//   Worker half Runs when this file is the Worker script. It loads the
//               standard-Go wasm_exec.js and the engine's Go module, builds the
//               engine context the Go code expects, and gives Go a port to the
//               page (self.__gosx.worker) plus worker-safe stand-ins for the
//               page APIs Go calls (self.__gosx.scene3d, self.__gosx.netplay).
//
//   Native      The page half can also talk to an engine that runs natively in a
//               GoSX desktop host (desktop/enginehost) instead of in a Worker. A
//               small channel object (createNativeWorker) speaks the same message
//               protocol over window.gosxDesktop, so the rest of the page half,
//               and every island that reads the engine's signals or calls it,
//               cannot tell the two apart. The page tries it first when the
//               desktop bridge is present, and starts the Worker when the host
//               has no native engine for the component.
//
// Applications write no JavaScript: Go opts in with engine.Config{Runtime:
// engine.RuntimeGoWASM, Thread: engine.ThreadWorker}. See docs/engine-worker.md
// for the message protocol.
(function() {
  "use strict";

  var PROTOCOL = 1;
  var DEFAULT_FRAME_HZ = 60;
  var SHUTDOWN_GRACE_MS = 250;
  var utf8Decoder = new TextDecoder();
  var RING_MAGIC = 0x52585347; // "GSXR" LE
  var RING_VERSION = 1;
  var RING_HDR_WORDS = 16;

  // Zero-copy binary command ring reader over ArrayBuffer / SharedArrayBuffer /
  // WASM linear memory views. Caches Uint32Array + Float32Array views per buffer
  // slice and advances u32[5] (tail) in place with zero JSON or per-record allocs.
  function createCommandRingReader() {
    var cachedBuf: any = null, cachedOff: any = -1, cachedLen: any = -1, u32: any = null, f32: any = null, isSAB: any = false;
    function attach(buf: any, byteOffset?: any, byteLength?: any) {
      var view = ArrayBuffer.isView(buf);
      var ab = view ? buf.buffer : buf;
      var off = byteOffset == null ? (view ? buf.byteOffset : 0) : (byteOffset >>> 0);
      var len = byteLength == null ? (view ? buf.byteLength : (ab && ab.byteLength) || 0) : (byteLength >>> 0);
      if (!ab || (off & 3) !== 0 || len < 64 || off + len > ab.byteLength) return false;
      if (ab !== cachedBuf || off !== cachedOff || len !== cachedLen) {
        var words = len >>> 2;
        u32 = new Uint32Array(ab, off, words);
        f32 = new Float32Array(ab, off, words);
        cachedBuf = ab; cachedOff = off; cachedLen = len;
        isSAB = typeof SharedArrayBuffer === "function" && ab instanceof SharedArrayBuffer;
      }
      return true;
    }
    return {
      header: function(buf: any, byteOffset?: any, byteLength?: any) {
        if (!attach(buf, byteOffset, byteLength)) return null;
        var useAtomics = isSAB && typeof Atomics === "object";
        return {
          magic: u32[0] >>> 0, version: u32[1] >>> 0, capacityRecords: u32[2] >>> 0, recordWords: u32[3] >>> 0,
          head: (useAtomics ? Atomics.load(u32, 4) : u32[4]) >>> 0,
          tail: (useAtomics ? Atomics.load(u32, 5) : u32[5]) >>> 0,
          dropped: u32[6] >>> 0, flags: u32[7] >>> 0,
        };
      },
      drain: function(buf: any, visitor: any, byteOffset?: any, byteLength?: any) {
        if (typeof visitor !== "function" || !attach(buf, byteOffset, byteLength)) return -1;
        if ((u32[0] >>> 0) !== RING_MAGIC || (u32[1] >>> 0) !== RING_VERSION) return -1;
        var cap = u32[2] >>> 0, stride = u32[3] >>> 0;
        if (cap === 0 || stride < 4 || u32.length < RING_HDR_WORDS + cap * stride) return -1;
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
          var slot = RING_HDR_WORDS + idx * stride;
          var keepGoing = visitor(u32[slot] >>> 0, u32[slot + 1] >>> 0, u32[slot + 2] >>> 0, u32[slot + 3] >>> 0, f32, slot + 4, u32, stride - 4);
          tail = tail + 1;
          if (tail >= cap2) tail = 0;
          consumed++;
          if (keepGoing === false) break;
        }
        if (useAtomics) Atomics.store(u32, 5, tail);
        else u32[5] = tail;
        return consumed;
      },
    };
  }

  if (typeof window === "undefined") {
    if (typeof self !== "undefined" && typeof self.postMessage === "function") workerMain(self);
    return;
  }
  pageMain();

  // ==========================================================================
  // Page half
  // ==========================================================================

  function pageMain() {
    var scriptURL = "";
    try { scriptURL = ((document.currentScript as any)?.src) || ""; } catch (_: any) { scriptURL = ""; }

    var registerFeature: any = (window as any).__gosx_register_bootstrap_feature;
    if (typeof registerFeature !== "function") {
      // The feature can execute before the runtime bundle; the runtime adopts
      // window.__gosx_bootstrap_features when it boots.
      var shared: any = (window as any).__gosx_bootstrap_features;
      if (!shared) {
        shared = Object.create(null);
        Object.defineProperty(window, "__gosx_bootstrap_features", { value: shared, configurable: true, writable: true });
      }
      registerFeature = function(name: any, factory: any) { (shared as any)[name] = factory; };
    }

    registerFeature("engine-worker", function() {
      var host: any = (window as any).__gosx;
      if (!host) return {};
      var api = createPageHost(scriptURL);
      (window as any).__gosx.engineWorker = api;
      return { disposePage: api.disposePage };
    });
  }

  function createPageHost(scriptURL: any) {
    /** @type {Map<string, any>} */
    var records: Map<string, any> = new Map();
    var visibilityBound = false;

    function documentHidden() {
      try { return document.hidden === true; } catch (_: any) { return false; }
    }

    function nowStamp() {
      // Epoch-based high resolution time, comparable across page and worker.
      return (performance.timeOrigin || 0) + performance.now();
    }

    function absolute(path: any) {
      try { return new URL(String(path), document.baseURI || location.href).href; } catch (_: any) { return String(path); }
    }

    function runtimeAssets() {
      try {
        var state: any = (window as any).__gosx && (window as any).__gosx.document && (window as any).__gosx.document.get && ((window as any).__gosx.document as any).get();
        return (state && state.assets && state.assets.runtime) || {};
      } catch (_: any) { return {}; }
    }

    function workerScriptURL() {
      if (typeof (window as any).__gosx_engine_worker_url === "string" && (window as any).__gosx_engine_worker_url) return absolute((window as any).__gosx_engine_worker_url);
      var assets = runtimeAssets();
      return absolute(scriptURL || assets.bootstrapFeatureEngineWorkerPath || "/gosx/bootstrap-feature-engine-worker.js");
    }

    function wasmExecURL() {
      if (typeof (window as any).__gosx_engine_worker_wasm_exec_url === "string" && (window as any).__gosx_engine_worker_wasm_exec_url) return absolute((window as any).__gosx_engine_worker_wasm_exec_url);
      var assets = runtimeAssets();
      return absolute(assets.standardGoWasmExecPath || "/gosx/standard-go-wasm_exec.js");
    }

    function bootTimeoutMS() {
      var configured = Number((window as any).__gosx_go_wasm_factory_timeout_ms);
      if (isFinite(configured) && configured > 0) return Math.min(60000, Math.max(1, Math.floor(configured)));
      return 10000;
    }

    function unsupportedReason(entry: any) {
      if (entry && entry.forceWorkerFallback === true) return { code: "worker-forced-fallback", message: "the page forces the main-thread fallback" };
      if ((window as any).__gosx_engine_worker_disable === true) return { code: "worker-disabled", message: "engine workers are disabled for this page" };
      if (typeof window.Worker !== "function") return { code: "worker-unsupported", message: "this browser has no Web Worker" };
      if (entry && entry.toolchain === "tinygo") return { code: "worker-toolchain-unsupported", message: "TinyGo engines cannot run in a worker yet" };
      return null;
    }

    function workerError(code: any, message: any, cause?: any) {
      var error: any = new Error(message);
      error.name = "GoSXEngineWorkerError";
      error.code = code;
      if (cause) error.cause = cause;
      return error;
    }

    function report(entry: any, severity: any, code: any, message: any, error?: any) {
      try {
        if (typeof (window as any).__gosx_emit === "function") {
          (window as any).__gosx_emit(severity === "error" ? "error" : "warn", "engine", message, {
            component: String(entry.component || ""), engineID: String(entry.id || ""), code: code,
            error: (error as any) && (error as any).message ? String((error as any).message) : "",
          });
        }
        if ((window as any).__gosx && typeof (window as any).__gosx.reportIssue === "function") {
          (window as any).__gosx.reportIssue({
            scope: "engine", type: "worker", severity: severity, code: code,
            component: entry.component, source: entry.id, ref: entry.programRef || entry.component,
            message: message, error: error, fallback: severity === "error" ? "server" : "main-thread",
          } as Record<string, any>);
        }
      } catch (_: any) { /* reporting must not break the mount path */ }
    }

    // ---- page signals -------------------------------------------------------
    //
    // The host writes shared signals (status, call results) the same way a
    // main-thread engine does, but it has no engine context before the mount,
    // so it goes through the page-level setter.

    function writeSignal(name: any, value?: any) {
      var json = JSON.stringify(value == null ? null : value);
      try {
        if (typeof (window as any).__gosx_set_shared_signal === "function") {
          var result: any = (window as any).__gosx_set_shared_signal(name, json);
          if (typeof result === "string" && result !== "" && typeof (window as any).__gosx_notify_shared_signal === "function") (window as any).__gosx_notify_shared_signal(name, json);
        } else if (typeof (window as any).__gosx_notify_shared_signal === "function") {
          (window as any).__gosx_notify_shared_signal(name, json);
        }
      } catch (_: any) { /* a signal write must not break the engine path */ }
    }

    // $gosx.engine.<id> carries {State, Thread, Reason}. Keys are Go field names.
    function setStatus(entry: any, state: any, thread?: any, reason?: any) {
      writeSignal("$gosx.engine." + entry.id, { State: state, Thread: thread || "", Reason: reason || "" });
    }

    function dispatchDocumentEvent(name: any, detail?: any) {
      try { document.dispatchEvent(new CustomEvent("gosx:engine:" + name, { detail: detail })); } catch (_: any) {}
    }

    // ---- native engine channel -----------------------------------------------
    //
    // A desktop host that registered a native engine (desktop/enginehost) answers
    // on the typed desktop bridge. The capability check is the bridge itself:
    // window.gosxDesktop with call and on. The channel below stands in for a
    // Worker: postMessage sends page-to-engine messages with gosxDesktop.call,
    // and the host's gosx.engine.msg events arrive as worker messages. The
    // message protocol is the Worker's, so nothing after boot knows the engine
    // is native.

    var NATIVE_ATTACH = "gosx.engine.attach";
    var NATIVE_POST = "gosx.engine.post";
    var NATIVE_EVENT = "gosx.engine.msg";
    var NATIVE_PROTOCOL = 2;
    // Messages that mean something to a native engine. Input, app messages and
    // netplay belong to a worker's page APIs and are not forwarded.
    var NATIVE_FORWARD: Record<string, number> = { mount: 1, dispose: 1, visibility: 1, signal: 1, ack: 1, fault: 1 };

    function nativeBridge() {
      if ((window as any).__gosx_engine_native_disable === true) return null;
      var api: any = (window as any).gosxDesktop;
      if (!api || typeof api.call !== "function" || typeof api.on !== "function") return null;
      return api;
    }

    function createNativeWorker(api: any, entry: any) {
      var channel: any = { onmessage: null, onerror: null, onmessageerror: null };
      var off: any = null, attached: any = false, ended: any = false, session: any = "";
      function deliver(msg: any) {
        if (ended || typeof channel.onmessage !== "function") return;
        channel.onmessage({ data: msg });
      }
      function send(msg: any, onFail?: any) {
        var pending: any;
        try { pending = api.call(NATIVE_POST, { id: entry.id, session: session, msg: msg }); } catch (error: any) { if (onFail) onFail(error); return; }
        if (pending && typeof pending.then === "function") pending.then(null, function(error: any) { if (onFail) onFail(error); });
      }
      function attach(init: any) {
        try {
          off = api.on(NATIVE_EVENT, function(payload: any) {
            if (attached && payload && payload.id === entry.id && payload.session === session && payload.msg) deliver(payload.msg);
          });
        } catch (error: any) {
          deliver({ t: "fatal", code: "native-attach-failed", message: String((error as any) && (error as any).message || error) });
          return;
        }
        var request: any = { id: entry.id, component: entry.component, props: init.props || {}, hidden: init.hidden === true };
        var pending: any;
        try { pending = api.call(NATIVE_ATTACH, request); } catch (error: any) { pending = Promise.reject(error); }
        Promise.resolve(pending).then(function(answer: any) {
          if (!answer || answer.v !== NATIVE_PROTOCOL || typeof answer.session !== "string" || !answer.session) {
            deliver({ t: "fatal", code: "worker-protocol", message: "native engine host does not support scoped attachment protocol " + NATIVE_PROTOCOL });
            return;
          }
          session = answer.session;
          attached = true;
          // The RPC may finish after navigation has already cancelled this record.
          // Its session token prevents this cleanup from disposing a replacement.
          if (ended) { send({ t: "dispose" }); return; }
          deliver({ t: "booted", v: PROTOCOL });
        }, function(error: any) {
          var disabled: any = (error as any) && (error as any).code === "engine.native_disabled";
          var missing: any = (error as any) && ((error as any).code === "engine.not_registered" || (error as any).code === "bridge.not_found");
          deliver({ t: "fatal", code: disabled ? "native-disabled" : missing ? "native-not-registered" : "native-attach-failed", message: String((error as any) && (error as any).message || error) });
        });
      }
      channel.postMessage = function(msg: any) {
        if (ended || !msg || typeof msg.t !== "string") return;
        if (msg.t === "init") { attach(msg); return; }
        if (!attached || !NATIVE_FORWARD[msg.t]) return;
        if (msg.t === "mount") send(msg, function(error: any) { deliver({ t: "fatal", code: "native-mount-failed", message: String((error as any) && (error as any).message || error) }); });
        else if (msg.t === "dispose") { disposeSent = true; send(msg, function() { deliver({ t: "disposed" }); }); }
        else send(msg);
      };
      var disposeSent: any = false;
      channel.terminate = function() {
        if (ended) return;
        // A page that drops the engine without Dispose still lets the host shut it down.
        if (attached && !disposeSent) send({ t: "dispose" });
        ended = true;
        if (off) { try { (off as any)(); } catch (_: any) {} off = null; }
      };
      return channel;
    }

    // ---- boot -------------------------------------------------------------

    /**
     * Resolve the factory for a worker-thread engine. When the worker cannot
     * start, run the engine on the main thread through `fallback` and report
     * why.
     * @param {any} entry
     * @param {any} pending
     * @param {() => Promise<{factory: any, moduleRecord: any}>} fallback
     */
    async function resolve(entry: any, pending: any, fallback?: any) {
      if (pending && pending.closed) throw workerError("worker-terminated", "engine boot was cancelled");
      var record: any = null;
      // A native engine in the desktop host needs no Worker, no wasm and no
      // browser toolchain, so it is tried before the checks for those. A page
      // that forces the fallback still skips it.
      var bridgeApi: any = entry && entry.forceWorkerFallback === true ? null : nativeBridge();
      if (bridgeApi && typeof bridgeApi.hasMethod === "function" && typeof bridgeApi.refreshMethods === "function" &&
          (!bridgeApi.hasMethod(NATIVE_ATTACH) || !bridgeApi.hasMethod(NATIVE_POST))) {
        try {
          var methods: any = await (bridgeApi as any).refreshMethods();
          if (!Array.isArray(methods) || !methods.includes(NATIVE_ATTACH) || !methods.includes(NATIVE_POST)) bridgeApi = null;
        } catch (_: any) {
          // Older or temporarily unavailable hosts retain the legacy direct attach path.
        }
      }
      if (pending && pending.closed) throw workerError("worker-terminated", "engine boot was cancelled");
      if (bridgeApi) {
        try {
          record = await boot(entry, pending, bridgeApi);
        } catch (error: any) {
          if (error && (error as any).code === "worker-terminated") throw error;
          // A host without a native engine for this component is the ordinary case
          // for an app that ships both; the worker path below takes over quietly.
          if (!error || ((error as any).code !== "native-not-registered" && (error as any).code !== "native-disabled")) {
            report(entry, "warn", ((error as any) && (error as any).code) || "native-boot-failed", "native engine unavailable; trying the worker: " + ((error as any) && (error as any).message || error), error);
          }
        }
      }
      var reason: any = record ? null : unsupportedReason(entry);
      if (!reason && !record) {
        try {
          record = await boot(entry, pending, null);
        } catch (error: any) {
          if (error && (error as any).code === "worker-terminated") throw error;
          reason = { code: ((error as any) && (error as any).code) || "worker-boot-failed", message: ((error as any) && (error as any).message) || String(error), error: error } as Record<string, any>;
        }
      }
      if (reason && entry.workerMode === "required") return refuse(entry, reason);
      if (reason) return degrade(entry, reason, fallback);
      return { factory: function(ctx: any) { return mountRecord(record, ctx); }, moduleRecord: null };
    }

    // A worker-required engine never runs on the main thread: report why and
    // hand the runtime an engine that does nothing.
    function refuse(entry: any, reason: any) {
      report(entry, "error", reason.code, "engine worker unavailable and " + entry.id + " requires one: " + reason.message, reason.error);
      dispatchDocumentEvent("worker-unsupported", { engineID: entry.id, component: entry.component, code: reason.code, message: reason.message });
      setStatus(entry, "unsupported", "", reason.code);
      return {
        moduleRecord: null,
        factory: function(ctx: any) {
          ctx.threadMode = "";
          ctx.threadFallbackReason = reason.code;
          return { dispose: function() { setStatus(entry, "disposed", "", reason.code); } };
        },
      };
    }

    async function degrade(entry: any, reason: any, fallback?: any) {
      report(entry, "warn", reason.code, "engine worker unavailable; running " + entry.id + " on the main thread: " + reason.message, reason.error);
      dispatchDocumentEvent("thread-fallback", { engineID: entry.id, component: entry.component, code: reason.code, message: reason.message });
      var resolved: any = await fallback();
      var inner: any = resolved.factory;
      return {
        moduleRecord: resolved.moduleRecord,
        factory: typeof inner !== "function" ? inner : function(ctx: any) {
          ctx.threadMode = "main";
          ctx.threadFallbackReason = reason.code;
          // "running" only once the engine has mounted; a failed mount is "crashed".
          var finish: any = function(h: any) {
            setStatus(entry, "running", "main", reason.code);
            var original: any = h && h.dispose;
            return Object.assign({}, h, { dispose: function() { setStatus(entry, "disposed", "main", reason.code); if (typeof original === "function") original.call(h); } });
          };
          var failed: any = function(error: any) { setStatus(entry, "crashed", "main", reason.code); throw error; };
          var handle: any;
          try { handle = inner(ctx); } catch (error: any) { failed(error); }
          return handle && typeof handle.then === "function" ? handle.then(finish, failed) : finish(handle);
        },
      };
    }

    function boot(entry: any, pending: any, nativeApi?: any) {
      return new Promise<any>(function(resolveBoot: any, rejectBoot: any) {
        var worker: Worker | any;
        try {
          worker = nativeApi ? createNativeWorker(nativeApi, entry) : new Worker(workerScriptURL(), { name: "gosx-engine-" + entry.id });
        } catch (error: any) {
          rejectBoot(workerError("worker-create-failed", "could not create the engine worker: " + ((error as any) && (error as any).message), error));
          return;
        }
        var rec: any = {
          entry: entry, worker: worker as Worker | any, thread: nativeApi ? "native" : "worker", state: "booting", ctx: null, disposed: false,
          subs: new Map(), calls: new Map(), vessel: new Map(), crashedStatus: false, listeners: new Map(), appHandlers: new Map(), ringHandlers: new Set(), ringReader: null, nets: new Map(), netModes: {}, mountWaiter: null,
          stats: { messagesIn: 0, framesIn: 0, frameBytes: 0, ringRecords: 0, signalBatches: 0, signalBytes: 0, appMessages: 0, inputSent: 0, vesselRejected: 0 },
          terminate: function() { terminate(rec); },
        };
        setStatus(entry, "booting", rec.thread, "");
        var timer = setTimeout(function() {
          if (rec.state !== "booting") return;
          rec.bootDone(workerError("worker-boot-timeout", "timed out waiting for the engine worker to start"));
        }, bootTimeoutMS());
        rec.bootDone = function(error: any) {
          if (rec.bootSettled) return;
          rec.bootSettled = true;
          clearTimeout(timer);
          if (error) { rec.bootFailed = true; terminate(rec); rejectBoot(error); } else { rec.state = "ready"; resolveBoot(rec); }
        };
        worker.onmessage = function(event: any) { onWorkerMessage(rec, event.data); };
        worker.onerror = function(event: any) {
          if (event && typeof event.preventDefault === "function") event.preventDefault();
          var message: any = ((event as any) && (event as any).message) || "engine worker script failed";
          if (rec.state === "booting") rec.bootDone(workerError("worker-script-error", message));
          else onWorkerCrash(rec, workerError("worker-crashed", message));
        };
        worker.onmessageerror = function() {
          if (rec.state !== "booting") report(entry, "error", "worker-message-error", "engine worker sent a message the page could not decode");
        };
        // A disposed pending engine must not leak the worker.
        if (pending) pending.workerRecord = rec;
        records.set(entry.id, rec);
        bindVisibility();
        try {
          worker.postMessage({
            t: "init", v: PROTOCOL, id: entry.id, component: entry.component, kind: entry.kind,
            programRef: absolute(entry.programRef), wasmExec: nativeApi ? "" : wasmExecURL(), runtimeMode: entry.runtime || "go-wasm",
            props: entry.props || {}, capabilities: entry.capabilities || [], requiredCapabilities: entry.requiredCapabilities || [],
            hidden: documentHidden(), clock: { epochMs: nowStamp() }, rtc: typeof window.RTCPeerConnection === "function",
            frameHz: Number(entry.props && entry.props.workerFrameHz) > 0 ? Number(entry.props.workerFrameHz) : DEFAULT_FRAME_HZ,
          });
        } catch (error: any) {
          rec.bootDone(workerError("worker-init-failed", "could not start the engine worker: " + ((error as any) && (error as any).message), error));
        }
      });
    }

    function terminate(rec: any) {
      if (rec.terminated) return;
      rec.terminated = true;
      rec.disposed = true;
      // Stop the call watchdogs. After a crash the subscriptions stay, so a call
      // written later still gets "worker-crashed"; otherwise release them.
      closeCalls(rec, rec.crashedStatus);
      // A boot failure continues as a fallback or "unsupported", which write
      // their own status. Every other path ends with a final status here.
      if (!rec.bootFailed && !rec.finalStatus) { rec.finalStatus = true; setStatus(rec.entry, "disposed", rec.thread, ""); }
      if (rec.state === "booting" && !rec.bootSettled && rec.bootDone) {
        rec.bootDone(workerError("worker-terminated", "engine boot was cancelled"));
      }
      for (var off of rec.subs.values()) { try { off(); } catch (_) {} }
      rec.subs.clear();
      for (var off2 of rec.listeners.values()) { try { off2(); } catch (_) {} }
      rec.listeners.clear();
      if (rec.ringHandlers) rec.ringHandlers.clear();
      var netApi: any = (window as any).__gosx && (window as any).__gosx.netplay;
      if (netApi) for (var netID of rec.nets.values()) { try { netApi.close(netID); } catch (_) {} }
      rec.nets.clear();
      try { rec.worker.onmessage = rec.worker.onerror = rec.worker.onmessageerror = null; rec.worker.terminate(); } catch (_) {}
      if (records.get(rec.entry.id) === rec) records.delete(rec.entry.id);
      if (rec.mountWaiter) { var w: any = rec.mountWaiter; rec.mountWaiter = null; w.bad(workerError("worker-terminated", "engine worker was terminated")); }
      if (rec.onTerminate) { try { rec.onTerminate(); } catch (_) {} }
    }

    function onWorkerCrash(rec: any, error: any) {
      if (rec.terminated) return;
      rec.crashedStatus = true;
      rec.finalStatus = true;
      setStatus(rec.entry, "crashed", rec.thread, error.code);
      failCalls(rec, "worker-crashed");
      report(rec.entry, "error", error.code, "engine worker crashed: " + error.message, error);
      dispatchDocumentEvent("worker-error", { engineID: rec.entry.id, component: rec.entry.component, code: error.code, message: error.message });
      terminate(rec);
    }

    // The page ended the engine: stop the watchdogs, say so, free the worker.
    function endRecord(rec: any) {
      if (rec.terminated) return;
      closeCalls(rec);
      rec.finalStatus = true;
      setStatus(rec.entry, "disposed", rec.thread, "");
      terminate(rec);
    }

    // ---- calls --------------------------------------------------------------
    //
    // A worker engine that serves calls (wasm.ServeCalls) declares the channel.
    // The page then watches "$<channel>" and, if no reply reaches
    // "$<channel>.result" within the timeout, writes the error result itself, so
    // an island is never left waiting on a worker that hung or died. Keys are
    // Go field names: ID, Name, Error, Value, Recent.
    //
    // The call signal holds one call or a mailbox, an array of calls. A single
    // call is the newest write, so two writes in one island handler deliver only
    // the second. A mailbox keeps every call the writer lists, and the page
    // watches each of them.

    function parseObject(encoded: any) {
      try { var v: any = JSON.parse(encoded); return v && typeof v === "object" ? v : null; } catch (_) { return null; }
    }

    // The calls in the value of a call signal, lowest ID first. An entry without
    // a usable ID cannot be answered and is left out.
    function parseCalls(encoded: any) {
      var value: any;
      try { value = JSON.parse(encoded); } catch (_) { return []; }
      var list: any = Array.isArray(value) ? value : [value];
      return list.filter(function(call: any) { return call && typeof call === "object" && (Number(call.ID) || 0) > 0; })
        .sort(function(a: any, b: any) { return Number(a.ID) - Number(b.ID); });
    }

    function declareCalls(rec: any, msg: any) {
      if (!current(rec) || typeof msg.channel !== "string") return;
      var timeout: any = msg.timeout > 0 ? msg.timeout : 10000;
      var recent: any = msg.recent > 0 ? msg.recent : 8;
      var zero: any = parseObject(msg.zero) || {};
      var known: any = rec.calls.get(msg.channel);
      if (known) { known.timeout = timeout; known.recent = recent; known.zero = zero; return; }
      var st: any = { channel: msg.channel, resultSignal: msg.channel + ".result", timeout: timeout, recent: recent, zero: zero, pending: new Map(), maxCall: 0, seen: 0, last: null, offs: [] };
      rec.calls.set(msg.channel, st);
      // Shared signals outlive an engine, so a remounted engine finds the last
      // call and its result. The result's current value (delivered once, at
      // once) marks every call up to its ID as answered.
      var seeding: any = true;
      st.offs.push(rec.ctx.subscribeSignalJSON(st.resultSignal, function(encoded: any) {
        var result: any = parseObject(encoded);
        if (!result) return;
        st.last = result;
        var id: any = Number(result.ID) || 0;
        if (seeding && id > st.maxCall) st.maxCall = id;
        st.seen = Math.max(st.seen, id, Number(result.Seen) || 0);
        for (var entry of Array.from(st.pending) as any[]) {
          if (entry[0] <= id) { clearTimeout(entry[1].timer); st.pending.delete(entry[0]); }
        }
        trimMailbox(rec, st, id);
        raiseSeen(rec, st, result);
      }, { immediate: true }));
      seeding = false;
      // The first delivery is the call signal's current value: a call written
      // before the worker declared the channel starts its clock now.
      st.offs.push(rec.ctx.subscribeSignalJSON(st.channel, function(encoded: any) {
        for (var call of parseCalls(encoded)) {
          var id: any = Number(call.ID);
          if (id <= st.maxCall) continue;
          st.maxCall = id;
          watchCall(rec, st, id, typeof call.Name === "string" ? call.Name : "");
        }
      }));
    }

    function watchCall(rec: any, st: any, id: any, name: any) {
      if (rec.crashedStatus) { failCall(st, id, name, "worker-crashed"); return; }
      var timer: any = setTimeout(function() {
        if (rec.calls.get(st.channel) !== st) return;
        st.pending.delete(id);
        failCall(st, id, name, "timeout");
      }, st.timeout);
      st.pending.set(id, { name: name, timer: timer });
    }

    // A mailbox lists the calls that have no reply. Once a result covers a call
    // (its ID is at or below the result's), drop the call from the list. An entry
    // with no usable ID can never be answered, so it goes too. The page store is
    // the one place that reads and rewrites the signal in a single step, so no
    // island write can slip in between. A signal that holds one call is not a
    // mailbox and is left alone.
    function trimMailbox(rec: any, st: any, through: any) {
      var list: any;
      try { list = rec.ctx.getSignal(st.channel); } catch (_) { return; }
      if (!Array.isArray(list)) return;
      var kept: any = list.filter(function(call: any) { return call && (Number(call.ID) || 0) > through; });
      if (kept.length !== list.length) writeSignal(st.channel, kept);
    }

    // Result.Seen is the highest call ID that the page watched or the engine
    // accepted. A writer numbers its next call above it, because both ignore an
    // ID at or below the highest they have seen. It never goes down.
    function highSeen(st: any) { return Math.max(st.maxCall, st.seen); }

    // st.seen is the highest Seen, or ID, that a result on the channel has
    // carried. The worker counts the calls it has read, and it may trail the
    // page: it can be busy in one call while the page watches, and times out,
    // newer ones. A reply it writes then carries a lower Seen than the timeout
    // the page wrote before it. Write that result again with the highest Seen
    // published. A call the page still watches is in the mailbox, and a writer
    // counts from there, so a reply that trails only such a call is left alone.
    // The write waits for a microtask because the store is still telling its
    // other subscribers about the first write, and they must see the second one
    // last. A result with no Seen comes from an engine that does not count; it is
    // left alone too.
    function raiseSeen(rec: any, st: any, result: any) {
      if (typeof result.Seen !== "number" || result.Seen >= st.seen) return;
      Promise.resolve().then(function() {
        if (rec.calls.get(st.channel) !== st) return;
        var latest: any = st.last;
        if (!latest || typeof latest.Seen !== "number" || latest.Seen >= st.seen) return;
        writeSignal(st.resultSignal, Object.assign({}, latest, { Seen: st.seen }));
      });
    }

    function failCall(st: any, id: any, name: any, code: any) {
      var result: any = Object.assign({}, st.zero, { ID: id, Name: name, Error: code, Seen: Math.max(id, highSeen(st)) });
      st.seen = Math.max(st.seen, result.Seen);
      var recent: any[] = st.last && Array.isArray(st.last.Recent) ? st.last.Recent.slice() : [];
      recent.push({ ID: id, Error: code });
      result.Recent = recent.slice(-st.recent);
      st.last = result;
      writeSignal(st.resultSignal, result);
    }

    function failCalls(rec: any, code?: any) {
      for (var st of rec.calls.values()) {
        for (var entry of Array.from(st.pending) as any[]) {
          clearTimeout(entry[1].timer);
          st.pending.delete(entry[0]);
          failCall(st, entry[0], entry[1].name, code);
        }
      }
    }

    function closeCalls(rec: any, keepSubscriptions?: any) {
      for (var st of rec.calls.values()) {
        for (var entry of st.pending.values()) clearTimeout(entry.timer);
        st.pending.clear();
        if (!keepSubscriptions) for (var off of st.offs) { try { off(); } catch (_) {} }
      }
      if (!keepSubscriptions) rec.calls.clear();
    }

    // ---- mount ------------------------------------------------------------

    function mountRecord(rec: any, ctx: any) {
      if (rec.terminated) throw workerError("worker-terminated", "engine worker was terminated before mount");
      rec.ctx = ctx;
      ctx.threadMode = rec.thread;
      return new Promise(function(ok: any, bad: any) {
        rec.mountWaiter = { ok: ok, bad: bad };
        rec.worker.postMessage({ t: "mount" });
      }).then(function() {
        setStatus(rec.entry, "running", rec.thread, "");
        startInput(rec);
        return { dispose: function() { if (rec.terminated) closeCalls(rec); else disposeRecord(rec); } };
      }, function(error: any) {
        terminate(rec);
        throw error;
      });
    }

    function disposeRecord(rec: any) {
      if (rec.terminated || rec.disposing) return;
      rec.disposing = true;
      rec.disposed = true;
      try { rec.worker.postMessage({ t: "dispose" }); } catch (_) {}
      rec.shutdownTimer = setTimeout(function() { endRecord(rec); }, SHUTDOWN_GRACE_MS);
    }

    // ---- input forwarding ---------------------------------------------------
    //
    // An engine that declares the keyboard, pointer or gamepad capability gets
    // the page's input as timestamped messages. The page samples (events and
    // gamepad polling need the main thread, and navigator.getGamepads does not
    // exist in a worker); the worker decides what to do with it. Timestamps
    // are epoch milliseconds, so the worker can place an event on its own
    // clock (__gosx.worker.toLocalTime) and measure the delay.

    var PAD_POLL_MS: any = 8;
    var PAD_EPSILON: any = 0.001;

    function wants(rec: any, capability: any) {
      var lists: any = [rec.entry.capabilities, rec.entry.requiredCapabilities];
      for (var i = 0; i < lists.length; i++) {
        if (Array.isArray(lists[i]) && lists[i].indexOf(capability) >= 0) return true;
      }
      return false;
    }

    function eventStamp(event: any) {
      return (performance.timeOrigin || 0) + (event && typeof event.timeStamp === "number" && event.timeStamp > 0 ? event.timeStamp : performance.now());
    }

    function editable(target: any) {
      if (!target || !target.tagName) return false;
      var tag: any = String(target.tagName).toUpperCase();
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable === true;
    }

    function sendInput(rec: any, ev: any) {
      if (rec.terminated || rec.disposed) return;
      rec.stats.inputSent++;
      try { rec.worker.postMessage({ t: "input", ev: ev }); } catch (_) {}
    }

    function startInput(rec: any) {
      var stops: any[] = [];
      function listen(target: any, type: any, fn: any) {
        target.addEventListener(type, fn);
        stops.push(function() { target.removeEventListener(type, fn); });
      }
      if (wants(rec, "keyboard")) {
        var onKey: any = function(e: any) {
          if (e.repeat || editable(e.target)) return;
          sendInput(rec, { k: "key", code: String(e.code || ""), key: String(e.key || ""), down: e.type === "keydown", ts: eventStamp(e) });
        };
        listen(document, "keydown", onKey);
        listen(document, "keyup", onKey);
      }
      if (wants(rec, "pointer")) {
        var onPointer: any = function(e: any) {
          sendInput(rec, { k: "pointer", type: e.type.slice(7), x: e.clientX, y: e.clientY, mask: e.buttons | 0, pid: e.pointerId | 0, ts: eventStamp(e) });
        };
        listen(document, "pointermove", onPointer);
        listen(document, "pointerdown", onPointer);
        listen(document, "pointerup", onPointer);
      }
      var releaseAll: any = function() { sendInput(rec, { k: "blur", ts: nowStamp() }); };
      if (wants(rec, "keyboard") || wants(rec, "pointer") || wants(rec, "gamepad")) {
        listen(window, "blur", releaseAll);
      }
      if (wants(rec, "gamepad") && window.navigator && typeof window.navigator.getGamepads === "function") {
        stops.push(startGamepadPoll(rec, releaseAll, listen));
      }
      rec.stopInput = function() { for (var i: any = 0; i < stops.length; i++) { try { stops[i](); } catch (_) {} } stops = []; };
      var previous: any = rec.onTerminate;
      rec.onTerminate = function() { rec.stopInput(); if (previous) previous(); };
    }

    // Gamepads exist only while the page is visible and focused; poll then,
    // and send a pad only when something changed.
    function startGamepadPoll(rec: any, releaseAll: any, listen: any) {
      var last: any = new Map();
      var timer: any = 0;
      function snapshot(pad: any) {
        return { buttons: Array.prototype.map.call(pad.buttons || [], function(b: any) { return b && typeof b === "object" ? b.value : Number(b) || 0; }), axes: Array.prototype.slice.call(pad.axes || []) };
      }
      function changed(a: any, b: any) {
        if (!b || a.buttons.length !== b.buttons.length || a.axes.length !== b.axes.length) return true;
        for (var i = 0; i < a.buttons.length; i++) if (Math.abs(a.buttons[i] - b.buttons[i]) > PAD_EPSILON) return true;
        for (var j = 0; j < a.axes.length; j++) if (Math.abs(a.axes[j] - b.axes[j]) > PAD_EPSILON) return true;
        return false;
      }
      function poll() {
        var pads: any;
        try { pads = window.navigator.getGamepads() || []; } catch (_) { return; }
        var seen: any = new Set();
        for (var i = 0; i < pads.length; i++) {
          var pad: any = pads[i];
          if (!pad || pad.connected === false) continue;
          seen.add(pad.index);
          var snap: any = snapshot(pad);
          if (!changed(snap, last.get(pad.index))) continue;
          last.set(pad.index, snap);
          var stamp: any = typeof pad.timestamp === "number" && pad.timestamp > 0 ? (performance.timeOrigin || 0) + pad.timestamp : nowStamp();
          sendInput(rec, { k: "pad", index: pad.index, id: String(pad.id || ""), mapping: String(pad.mapping || ""), connected: true, buttons: snap.buttons, axes: snap.axes, ts: stamp });
        }
        for (var gone of Array.from(last.keys()) as any[]) {
          if (seen.has(gone)) continue;
          last.delete(gone);
          sendInput(rec, { k: "pad", index: gone, connected: false, ts: nowStamp() });
        }
      }
      function start() { if (!timer) timer = setInterval(poll, PAD_POLL_MS); }
      function stop() { if (timer) { clearInterval(timer); timer = 0; } }
      function onVisibility() {
        if (documentHidden()) { stop(); last.clear(); releaseAll(); } else start();
      }
      listen(document, "visibilitychange", onVisibility);
      if (!documentHidden()) start();
      return stop;
    }

    // ---- worker -> page ---------------------------------------------------

    function reply(rec: any, rid: any, ok: any, value?: any, error?: any) {
      if (rec.terminated) return;
      try { rec.worker.postMessage({ t: "reply", rid: rid, ok: ok, value: value, error: error }); } catch (_) {}
    }

    function current(rec: any) {
      if (rec.terminated || rec.disposed) return false;
      var ctx: any = rec.ctx;
      if (!ctx) return false;
      return typeof ctx.isCurrent !== "function" || ctx.isCurrent();
    }

    function resolveMount(target: any) {
      if (typeof target === "string") return document.getElementById(target);
      return target || null;
    }

    function onWorkerMessage(rec: any, msg: any) {
      if (rec.terminated || !msg || typeof msg.t !== "string") return;
      rec.stats.messagesIn++;
      var handler = pageHandlers[msg.t];
      if (typeof handler === "function") handler(rec, msg);
    }

    var pageHandlers: Record<string, any> = {
      booted: function(rec: any, msg: any) {
        if (rec.state !== "booting") return;
        if (msg.v !== PROTOCOL) { rec.bootDone(workerError("worker-protocol", "engine worker speaks protocol " + msg.v + ", the page speaks " + PROTOCOL)); return; }
        rec.bootDone(null);
      },
      fatal: function(rec: any, msg: any) {
        var error = workerError(msg.code || "worker-failed", msg.message || "engine worker failed"), w = rec.mountWaiter;
        if (rec.state === "booting") rec.bootDone(error);
        else if (w) {
          rec.finalStatus = true;
          setStatus(rec.entry, "crashed", rec.thread, (error as any)?.code);
          failCalls(rec, "worker-crashed");
          rec.mountWaiter = null; w.bad(error);
        }
        else onWorkerCrash(rec, error);
      },
      mounted: function(rec: any) {
        var w = rec.mountWaiter; if (w) { rec.mountWaiter = null; w.ok(); }
      },
      disposed: function(rec: any) {
        clearTimeout(rec.shutdownTimer);
        endRecord(rec);
      },
      log: function(rec: any, msg: any) {
        var fn: any = console[msg.level === "error" ? "error" : msg.level === "warn" ? "warn" : "log"] || console.log;
        fn.call(console, "[gosx worker " + rec.entry.id + "]", msg.text);
      },

      // Shared signals. The worker sends a JSON batch as a transferred
      // ArrayBuffer; the page applies it through the same context method a
      // main-thread engine uses.
      signals: function(rec: any, msg: any) {
        // A worker sends the batch as a transferred buffer; a native host sends text.
        var isText = typeof msg.text === "string";
        if (!current(rec) || !(isText || msg.buf instanceof ArrayBuffer)) return;
        rec.stats.signalBatches++;
        rec.stats.signalBytes += isText ? msg.text.length : msg.buf.byteLength;
        var applied = true;
        try {
          var text = isText ? msg.text : utf8Decoder.decode(msg.buf);
          rec.ctx.setSignalsJSON(text, msg.changedOnly === true);
        } catch (error) {
          applied = false;
          try { rec.worker.postMessage({ t: "fault", where: "signals", message: String((error as any)?.message || error) }); } catch (_) {}
        }
        if (typeof msg.seq === "number") { try { rec.worker.postMessage({ t: "ack", seq: msg.seq, ok: applied }); } catch (_) {} }
      },
      calls: function(rec: any, msg: any) { declareCalls(rec, msg); },
      "vessel.cutaway": function(rec: any, msg: any) {
        if (!current(rec)) return;
        var fn: any = (window as any).__gosx_scene3d_vessel_cutaway;
        var ok = false;
        try { ok = typeof fn === "function" && fn(String(msg.target), String(msg.nodeID), String(msg.json)) === true; } catch (error) { frameFault(rec, { kind: "vessel-cutaway", target: msg.target }, error); }
        vesselResult(rec, "cutaway", msg.target, msg.nodeID, ok);
      },
      "signal.set": function(rec: any, msg: any) {
        if (!current(rec)) return;
        try { rec.ctx.setSignal(msg.name, JSON.parse(msg.json)); } catch (error) {
          try { rec.worker.postMessage({ t: "fault", where: "signal.set", message: String((error as any)?.message || error) }); } catch (_) {}
        }
      },
      subscribe: function(rec: any, msg: any) {
        if (!current(rec) || rec.subs.has(msg.sid)) return;
        var primed = false;
        var off = rec.ctx.subscribeSignalJSON(msg.name, function(encoded: any, name: any) {
          if (!primed) return;
          try { rec.worker.postMessage({ t: "signal", sid: msg.sid, name: name || msg.name, json: encoded }); } catch (_) {}
        }, { immediate: false });
        rec.subs.set(msg.sid, off);
        primed = true;
        // Prime the worker's mirror so a synchronous read after subscribe works.
        var value = rec.ctx.getSignal(msg.name);
        if (value !== undefined) {
          try { rec.worker.postMessage({ t: "signal", sid: msg.sid, name: msg.name, json: JSON.stringify(value), initial: true }); } catch (_) {}
        }
      },
      unsubscribe: function(rec: any, msg: any) {
        var off = rec.subs.get(msg.sid);
        if (off) { rec.subs.delete(msg.sid); try { off(); } catch (_) {} }
      },

      // Scene3D.OceanWater in a worker: once the worker has asked for a mount, the page sends it the drawn water's frame after every frame it
      // draws ("ocean.water" below holds the latest). The unsubscribe is kept in rec.subs, so a stopped engine releases it.
      "ocean.watch": function(rec: any, msg: any) {
        var target = String(msg.target), key = "water|" + target, scene: any = (window.__gosx as any).scene3d;
        if (!current(rec) || rec.subs.has(key)) return;
        var sink = function(w: any) { if (current(rec)) try { rec.worker.postMessage({ t: "ocean.water", target: target, v: w[10] > 0 ? w : w.slice(0, 10) }); } catch (_) {} };
        var cancel = new AbortController();
        var off = function() { cancel.abort(); scene.oceanWater(target, sink, true); };
        rec.subs.set(key, off);
        scene.whenReady(target, { signal: cancel.signal }).then(function() {
          if (rec.subs.get(key) !== off) return;
          var w = scene.oceanWater(target, sink);
          if (w && w[0] > 0) sink(w); // it drew before the worker asked
        }, function() { if (rec.subs.get(key) === off) rec.subs.delete(key); });
      },

      // Scene3D.OceanProbe in a worker: the host asks for readings at points; the page keeps the count and points ("ocean.points") and answers in
      // the frames it sends ("ocean.water").
      "ocean.points": function(rec: any, msg: any) {
        var w = current(rec) && (window.__gosx as any).scene3d.oceanWater(String(msg.target));
        if (w && msg.p && msg.p.length <= 128) { w[10] = +msg.n || 0; w[338] = +msg.q || 0; w.set(msg.p, 18); }
      },

      // Calls that return a result use a request id.
      scene3d: function(rec: any, msg: any) {
        if (!current(rec)) { reply(rec, msg.rid, false, null, "engine context is disposed"); return; }
        Promise.resolve().then(function() {
          var args = Array.isArray(msg.args) ? msg.args : [];
          return rec.ctx.scene3D.apply(rec.ctx, [msg.method, resolveMount(msg.target)].concat(args));
        }).then(function(value: any) { reply(rec, msg.rid, true, value === undefined ? null : value, null); },
          function(error: any) { reply(rec, msg.rid, false, null, String((error as any)?.message || error)); });
      },
      navigate: function(rec: any, msg: any) {
        if (!current(rec)) { reply(rec, msg.rid, false, null, "engine context is disposed"); return; }
        Promise.resolve().then(function() { return rec.ctx.navigate(msg.target, msg.options); })
          .then(function(value: any) { reply(rec, msg.rid, true, value === undefined ? null : value, null); },
            function(error: any) { reply(rec, msg.rid, false, null, String((error as any)?.message || error)); });
      },
      emit: function(rec: any, msg: any) {
        if (current(rec) && typeof rec.ctx.emit === "function") rec.ctx.emit(msg.name, msg.detail);
      },

      // Binary frames: the same page entry points a main-thread engine calls.
      frame: function(rec: any, msg: any) {
        if (!current(rec) || !(msg.buf instanceof ArrayBuffer)) return;
        rec.stats.framesIn++;
        rec.stats.frameBytes += msg.buf.byteLength;
        var scene: any = window.__gosx && (window.__gosx as any).scene3d;
        var bytes = new Uint8Array(msg.buf);
        var options = msg.options && typeof msg.options === "object" ? msg.options : undefined;
        if (options && options.fallbackPoseFrame instanceof ArrayBuffer) options.fallbackPoseFrame = new Uint8Array(options.fallbackPoseFrame);
        var result: any;
        try {
          if (msg.kind === "vessel-pose") {
            // The entry point the main-thread Go call uses. A mount that is not
            // showing an external-pose vessel yet answers false; poses arrive
            // every tick, so that is counted, not raised.
            var pose: any = (window as any).__gosx_scene3d_vessel_pose;
            vesselResult(rec, "pose", msg.target, "", typeof pose === "function" && pose(String(msg.target), bytes) === true);
            return;
          }
          if (msg.kind === "command-ring") {
            handleCommandRing(rec, msg);
            return;
          }
          if (msg.kind === "instance" || msg.kind === "data-texture") {
            var mount = resolveMount(msg.target);
            var handle: any = mount && (mount as any).__gosxScene3DHandle;
            var applyName = msg.kind === "instance" ? "applyInstanceStream" : "applyDataTexture";
            if (!handle || typeof handle[applyName] !== "function") throw new Error("Scene3D " + msg.kind + " target is not ready");
            result = handle[applyName](bytes);
          } else {
            var method = FRAME_METHODS[msg.kind];
            if (!method || !scene || typeof scene[method] !== "function") throw new Error("Scene3D " + msg.kind + " frame dispatch is unavailable");
            result = scene[method](msg.target, bytes, options);
          }
        } catch (error) {
          frameFault(rec, msg, error);
          return;
        }
        if (result && typeof result.catch === "function") result.catch(function(error: any) { frameFault(rec, msg, error); });
      },

      // Scene3D mount access for Go code that has no document: events on the
      // mount element, and a short list of renderer calls. Event names stay in
      // the gosx:scene3d: namespace.
      "mount.op": function(rec: any, msg: any) {
        if (!current(rec)) return;
        var mount = resolveMount(msg.target);
        if (!mount) { mountFault(rec, msg, "mount #" + msg.target + " not found"); return; }
        try {
          var detail = typeof msg.json === "string" ? JSON.parse(msg.json) : undefined;
          if (msg.op === "dispatchEvent" && SCENE_EVENT.test(msg.name)) {
            mount.dispatchEvent(new CustomEvent(msg.name, { detail: detail }));
          } else if (msg.op === "call" && MOUNT_CALLS.indexOf(msg.name) >= 0 && (mount as any).__gosxScene3DHandle) {
            (mount as any).__gosxScene3DHandle[msg.name](detail);
          } else {
            mountFault(rec, msg, "mount operation " + msg.op + " " + msg.name + " is not allowed");
          }
        } catch (error) { mountFault(rec, msg, String((error as any)?.message || error)); }
      },
      "mount.listen": function(rec: any, msg: any) {
        if (!current(rec) || !SCENE_EVENT.test(msg.name)) return;
        var mount = resolveMount(msg.target);
        if (!mount || typeof mount.addEventListener !== "function") { mountFault(rec, msg, "mount #" + msg.target + " not found"); return; }
        var listener = function(event: any) {
          if (event.target !== mount || rec.terminated) return;
          var json: any;
          try { json = JSON.stringify(event.detail); } catch (_) { return; }
          try { rec.worker.postMessage({ t: "mount.event", lid: msg.lid, json: json }); } catch (_) {}
        };
        mount.addEventListener(msg.name, listener);
        rec.listeners.set(msg.lid, function() { mount.removeEventListener(msg.name, listener); });
      },
      "mount.unlisten": function(rec: any, msg: any) {
        var off = rec.listeners.get(msg.lid);
        if (off) { rec.listeners.delete(msg.lid); try { off(); } catch (_) {} }
      },

      // Netplay: the page owns the RTCPeerConnection (it does not exist in a
      // worker). Where the browser can transfer an RTCDataChannel to a worker,
      // the worker owns the datagrams (net.channel); otherwise the page relays
      // them (net.send, net.data). Signaling always goes through the worker's
      // Go code, over the hub, exactly as on the main thread.
      "net.open": function(rec: any, msg: any) {
        var api: any = window.__gosx && (window.__gosx as any).netplay;
        var post = function(m: any, transfer?: any) { if (!rec.terminated) try { rec.worker.postMessage(m, transfer || []); } catch (_) {} };
        if (!current(rec) || !api || typeof api.open !== "function") { post({ t: "net.state", nid: msg.nid, state: "failed" }); return; }
        var adopted = false;
        var cfg: any = {
          session: msg.session, iceServers: msg.iceServers,
          onSignal: function(event: any, json: any) { post({ t: "net.signal", nid: msg.nid, event: event, json: json }); },
          onState: function(state: any) { post({ t: "net.state", nid: msg.nid, state: state }); },
          onDatagram: function(bytes: any) { post({ t: "net.data", nid: msg.nid, buf: bytes.buffer }, [bytes.buffer]); },
        };
        // Setting window.__gosx_engine_worker_net_transfer to false keeps the channel on
        // the page and relays datagrams; use it to compare routes or to work
        // around a browser that mishandles a transferred channel.
        if (msg.canAdopt === true && (window as any).__gosx_engine_worker_net_transfer !== false) {
          cfg.adopt = function(dc: any) {
            try { rec.worker.postMessage({ t: "net.channel", nid: msg.nid, dc: dc }, [dc]); adopted = true; return true; } catch (_) { return false; }
          };
        }
        var id = api.open(cfg);
        if (!(id > 0)) { post({ t: "net.state", nid: msg.nid, state: "failed" }); return; }
        rec.nets.set(msg.nid, id);
        rec.netModes[msg.nid] = adopted ? "transfer" : "relay";
        post({ t: "net.mode", nid: msg.nid, mode: rec.netModes[msg.nid] });
      },
      "net.signal.in": function(rec: any, msg: any) {
        var api: any = window.__gosx && (window.__gosx as any).netplay, id = rec.nets.get(msg.nid);
        if (api && id) api.signal(id, msg.event, msg.json);
      },
      "net.send": function(rec: any, msg: any) {
        var api: any = window.__gosx && (window.__gosx as any).netplay, id = rec.nets.get(msg.nid);
        if (api && id && msg.buf instanceof ArrayBuffer) api.send(id, new Uint8Array(msg.buf), msg.buf.byteLength);
      },
      "net.worker-state": function(rec: any, msg: any) {
        var api: any = window.__gosx && (window.__gosx as any).netplay, id = rec.nets.get(msg.nid);
        if (api && id && typeof api.adopted === "function") api.adopted(id, msg.state);
      },
      "net.close": function(rec: any, msg: any) {
        var api: any = window.__gosx && (window.__gosx as any).netplay, id = rec.nets.get(msg.nid);
        rec.nets.delete(msg.nid);
        if (api && id) api.close(id);
      },

      // Zero-copy binary command ring over ArrayBuffer / SharedArrayBuffer / linear memory.
      ring: function(rec: any, msg: any) { handleCommandRing(rec, msg); },

      // Messages the application defines between its page code and its engine.
      app: function(rec: any, msg: any) {
        rec.stats.appMessages++;
        var data = msg.buf instanceof ArrayBuffer ? msg.buf : undefined;
        var json: any;
        if (typeof msg.json === "string") { try { json = JSON.parse(msg.json); } catch (_) { json = undefined; } }
        var handlers = rec.appHandlers.get(msg.name);
        if (handlers) for (var fn of (Array.from(handlers) as any[])) { try { fn(json, data); } catch (error) { console.error("[gosx] engine worker handler error:", error); } }
        dispatchDocumentEvent("message", { engineID: rec.entry.id, component: rec.entry.component, name: msg.name, json: json, data: data });
      },
    };

    var FRAME_METHODS: Record<string, any> = { pose: "dispatchPoseFrame", motion: "dispatchMotionFrame", clip: "dispatchClipFrame" };
    var SCENE_EVENT = /^gosx:scene3d:[a-z0-9-]+$/;
    var MOUNT_CALLS: any[] = ["updateSceneProps"];

    // The worker's vessel calls return at once, so the page tells the worker
    // whenever the answer for a target changes (and on the first call). Go then
    // sees the same error as on the main thread, one round trip late.
    function vesselResult(rec: any, kind: any, target: any, nodeID: any, ok: any) {
      if (!ok) rec.stats.vesselRejected++;
      var key = kind + "|" + target + "|" + nodeID;
      if (rec.vessel.get(key) === ok) return;
      rec.vessel.set(key, ok);
      try { rec.worker.postMessage({ t: "vessel.result", kind: kind, target: String(target), nodeID: String(nodeID || ""), ok: ok }); } catch (_) {}
    }

    function mountFault(rec: any, msg: any, text: any) {
      try { rec.worker.postMessage({ t: "fault", where: "mount." + msg.op, message: text }); } catch (_) {}
    }

    function frameFault(rec: any, msg: any, error: any) {
      console.error("[gosx] engine worker " + msg.kind + " frame rejected:", error);
      dispatchDocumentEvent("worker-frame-error", { engineID: rec.entry.id, kind: msg.kind, target: msg.target, message: String((error as any)?.message || error) });
    }

    function dispatchRingRecord(rec: any, handle: any, target: any, op: any, entityID: any, arg0: any, arg1: any, f32: any, payloadOff: any, u32: any, payloadWords: any) {
      if (handle && typeof handle.applyRingCommand === "function") {
        handle.applyRingCommand(op, entityID, arg0, arg1, f32, payloadOff, u32, payloadWords);
      }
      var globalFn: any = (window as any).__gosx_scene3d_command_ring;
      if (typeof globalFn === "function") {
        globalFn(target, op, entityID, arg0, arg1, f32, payloadOff, u32, payloadWords);
      }
      if (rec.ringHandlers && rec.ringHandlers.size > 0) {
        for (var fn of (Array.from(rec.ringHandlers) as any[])) {
          fn(op, entityID, arg0, arg1, f32, payloadOff, u32, payloadWords);
        }
      }
    }

    function handleCommandRing(rec: any, msg: any) {
      if (!current(rec) || !msg || !msg.buf) return;
      var mount = msg.target ? resolveMount(msg.target) : null;
      var handle: any = mount && (mount as any).__gosxScene3DHandle;
      if (handle && typeof handle.applyCommandRing === "function") {
        var bytes = ArrayBuffer.isView(msg.buf)
          ? new Uint8Array(msg.buf.buffer, msg.buf.byteOffset, msg.buf.byteLength)
          : new Uint8Array(msg.buf, msg.byteOffset || 0, msg.byteLength != null ? msg.byteLength : msg.buf.byteLength);
        rec.stats.framesIn++;
        rec.stats.frameBytes += bytes.byteLength;
        var res = handle.applyCommandRing(bytes);
        if (res && typeof res.catch === "function") res.catch(function(error: any) { frameFault(rec, { kind: "command-ring", target: msg.target }, error); });
        return;
      }
      if (!rec.ringReader) rec.ringReader = createCommandRingReader();
      var len = msg.byteLength != null ? msg.byteLength : (msg.buf.byteLength || 0);
      var count = rec.ringReader.drain(msg.buf, function(op: any, entityID: any, arg0: any, arg1: any, f32: any, payloadOff: any, u32: any, payloadWords: any) {
        dispatchRingRecord(rec, handle, msg.target, op, entityID, arg0, arg1, f32, payloadOff, u32, payloadWords);
      }, msg.byteOffset, msg.byteLength);
      if (count < 0) {
        frameFault(rec, { kind: "command-ring", target: msg.target }, new Error("invalid Scene3D command ring"));
        return;
      }
      rec.stats.framesIn++;
      rec.stats.frameBytes += len;
      rec.stats.ringRecords += count;
    }

    // ---- page -> worker ---------------------------------------------------

    function bindVisibility() {
      if (visibilityBound || typeof document.addEventListener !== "function") return;
      visibilityBound = true;
      document.addEventListener("visibilitychange", function() {
        var msg = { t: "visibility", hidden: documentHidden(), at: nowStamp() };
        for (var rec of (Array.from(records.values()) as any[])) { try { rec.worker.postMessage(msg); } catch (_) {} }
      });
    }

    function get(id: any) {
      var rec: any = records.get(id);
      if (!rec) return null;
      return {
        id: id,
        // "worker" or "native": where the engine runs.
        thread: rec.thread,
        stats: function() { return Object.assign({}, rec.stats); },
        // Send an application message to the engine. `data` is JSON-encoded;
        // `bytes` (ArrayBuffer or typed array) is transferred.
        post: function(name: any, data: any, bytes: any) {
          if (rec.terminated) return false;
          var msg: Record<string, any> = { t: "app", name: String(name), json: data === undefined ? undefined : JSON.stringify(data) };
          var transfer: any[] = [];
          if (bytes) {
            var buf = bytes instanceof ArrayBuffer ? bytes : (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer);
            msg.buf = buf; transfer.push(buf);
          }
          rec.worker.postMessage(msg, transfer);
          return true;
        },
        onMessage: function(name: any, fn: any) {
          var set = rec.appHandlers.get(name) || new Set();
          set.add(fn); rec.appHandlers.set(name, set);
          return function() { set.delete(fn); };
        },
        onRingCommand: function(fn: any) {
          rec.ringHandlers.add(fn);
          return function() { rec.ringHandlers.delete(fn); };
        },
        // How each netplay connection moves datagrams: "transfer" (the worker owns
        // the RTCDataChannel) or "relay" (the page forwards them), by connection id.
        netModes: function() { return Object.assign({}, rec.netModes); },
        terminate: function() { terminate(rec); },
        worker: rec.worker,
      };
    }

    // The runtime calls this when the page changes. Engines that the next page
    // reuses keep their worker; the others shut down through Go's Dispose.
    function disposePage(reuseIDs: any) {
      for (var rec of (Array.from(records.values()) as any[])) {
        if (reuseIDs instanceof Set && reuseIDs.has(rec.entry.id)) continue;
        if (rec.ctx) disposeRecord(rec); else endRecord(rec);
      }
    }

    return {
      version: 1,
      protocol: PROTOCOL,
      supported: function() { return unsupportedReason(null) === null || nativeBridge() !== null; },
      nativeSupported: function() { return nativeBridge() !== null; },
      resolve: resolve,
      get: get,
      ids: function() { return Array.from(records.keys()); },
      createRingReader: createCommandRingReader,
      disposePage: disposePage,
    };
  }

  // ==========================================================================
  // Worker half
  // ==========================================================================

  function workerMain(scope: any) {
    var encoder: any = new TextEncoder();
    var init: any = null;
    var factory: any = null;
    var handle: any = null;
    var goExit: any = null;
    var nextRID: any = 1;
    var pendingReplies: any = new Map();
    var mirror: any = new Map();           // shared signal values the page pushed
    var signalHandlers: any = new Map();   // sid -> {name, fn}
    var nextSID: any = 1;
    var appHandlers: any = new Set();
    var visibilityHandlers: any = new Set();
    var inputHandlers: any = new Set();
    var inputByteHandlers: any = new Set();
    var mountListeners: any = new Map();   // lid -> callback(json)
    var nextLID: any = 1;
    var hidden: any = false;
    var nextViewSeq: any = 1;
    var viewAcks: any = new Map();         // seq -> {token, fn}
    var vesselOK: any = new Map();         // "kind|target|nodeID" -> the page's last answer
    var waters: any = new Map();           // mount id -> the Float64Array(340) water record the page keeps filling (Scene3D.OceanWater)

    function post(msg: any, transfer?: any) { scope.postMessage(msg, transfer || []); }

    function logToPage(level: any, text: any) { try { post({ t: "log", level: level, text: String(text) }); } catch (_: any) {} }

    function fatal(code: any, error?: any) {
      post({ t: "fatal", code: code, message: String(error && error.message || error), stack: String(error && error.stack || "") });
    }

    // ---- binary input records -------------------------------------------
    //
    // One record per forwarded event, so Go (game/host.ForwardedInput) reads
    // it with one copy instead of parsing JSON. Little endian. Layout, shared
    // with game/host/forwarded.go:
    //   0 u8 version 1 | 1 u8 kind (1 key, 2 pointer, 3 pad, 4 blur)
    //   2 u8 flags (1 down, 2 connected) | 3 u8 reserved
    //   4 i32 mask | 8 i32 pointer id | 12 i32 pad index
    //   16 f64 x | 24 f64 y | 32 f64 ts | 40 f64 at | 48 f64 recv
    //   56 u16 buttons | 58 u16 axes
    //   60 u16 x5 byte lengths: code, key, pad id, mapping, pointer type
    //   70 u16 reserved | 72 f64 buttons, f64 axes, then the UTF-8 strings
    var INPUT_KINDS: Record<string, number> = { key: 1, pointer: 2, pad: 3, blur: 4 };
    var inputRecordBuf: any = new ArrayBuffer(512);
    var inputRecordView: any = new DataView(inputRecordBuf);
    var inputRecordBytes: any = new Uint8Array(inputRecordBuf);

    function encodeInputRecord(ev: any) {
      var kind: any = INPUT_KINDS[ev.k];
      if (!kind) return null;
      var buttons: any[] = Array.isArray(ev.buttons) ? ev.buttons : [];
      var axes: any[] = Array.isArray(ev.axes) ? ev.axes : [];
      var texts: any[] = [ev.code, ev.key, ev.id, ev.mapping, ev.type].map(function(v: any) { return v == null ? "" : String(v); });
      var need: any = 72 + 8 * (buttons.length + axes.length);
      for (var t: any = 0; t < texts.length; t++) need += 3 * texts[t].length;
      if (need > inputRecordBuf.byteLength) {
        inputRecordBuf = new ArrayBuffer(Math.max(need, 2 * inputRecordBuf.byteLength));
        inputRecordView = new DataView(inputRecordBuf);
        inputRecordBytes = new Uint8Array(inputRecordBuf);
      }
      var v: any = inputRecordView;
      v.setUint8(0, 1); v.setUint8(1, kind);
      v.setUint8(2, (ev.down ? 1 : 0) | (ev.connected ? 2 : 0)); v.setUint8(3, 0);
      v.setInt32(4, ev.mask | 0, true); v.setInt32(8, ev.pid | 0, true); v.setInt32(12, ev.index | 0, true);
      v.setFloat64(16, Number(ev.x) || 0, true); v.setFloat64(24, Number(ev.y) || 0, true);
      v.setFloat64(32, Number(ev.ts) || 0, true); v.setFloat64(40, Number(ev.at) || 0, true); v.setFloat64(48, Number(ev.recv) || 0, true);
      v.setUint16(56, buttons.length, true); v.setUint16(58, axes.length, true); v.setUint16(70, 0, true);
      var at: any = 72;
      for (var b: any = 0; b < buttons.length; b++, at += 8) v.setFloat64(at, Number(buttons[b]) || 0, true);
      for (var a: any = 0; a < axes.length; a++, at += 8) v.setFloat64(at, Number(axes[a]) || 0, true);
      for (var i: any = 0; i < texts.length; i++) {
        var written: any = texts[i] ? encoder.encodeInto(texts[i], inputRecordBytes.subarray(at)).written : 0;
        v.setUint16(60 + 2 * i, written, true);
        at += written;
      }
      return inputRecordBytes.subarray(0, at);
    }

    // ---- requests to the page ---------------------------------------------

    function request(msg: any, ..._rest: any[]) {
      return new Promise<any>(function(ok: any, bad: any) {
        var rid: any = nextRID++;
        pendingReplies.set(rid, { ok: ok, bad: bad });
        msg.rid = rid;
        try { post(msg); } catch (error: any) { pendingReplies.delete(rid); bad(error); }
      });
    }

    // Take ownership of a typed array's buffer for transfer, copying when the
    // array is a view of a larger buffer.
    function ownedBuffer(bytes: any) {
      if (bytes instanceof ArrayBuffer) return bytes;
      if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) return bytes.buffer;
      return bytes.slice().buffer;
    }

    function postFrame(kind: any, target: any, bytes: any, options?: any) {
      var buf: any = ownedBuffer(bytes);
      var transfer: any[] = [buf];
      var sent: any;
      if (options && typeof options === "object") {
        sent = Object.assign({}, options);
        var fb: any = sent.fallbackPoseFrame;
        if (fb && typeof fb === "object" && !(fb instanceof ArrayBuffer) && fb.buffer) sent.fallbackPoseFrame = ownedBuffer(fb);
        if (sent.fallbackPoseFrame instanceof ArrayBuffer && transfer.indexOf(sent.fallbackPoseFrame) < 0) transfer.push(sent.fallbackPoseFrame);
      }
      post({ t: "frame", kind: kind, target: String(target), buf: buf, options: sent }, transfer);
    }

    // ---- page APIs Go calls, made worker-safe -----------------------------

    var frameClock: any = createFrameClock(scope);

    var workerAPI: any = {
      version: 1,
      get hidden() { return hidden; },
      requestFrame: frameClock.request,
      cancelFrame: frameClock.cancel,
      setFrameRate: frameClock.setRate,
      frameRate: frameClock.rate,
      frameStats: frameClock.stats,
      now: function() { return scope.performance.now(); },
      // Page-clock time for an epoch stamp the page attached to a message.
      // Both realms measure epoch time as timeOrigin + now(), so the two clocks
      // differ only by their time origins.
      toLocalTime: function(epochMs: any) { return epochMs - (scope.performance.timeOrigin || 0); },
      post: function(name: any, json: any) { post({ t: "app", name: String(name), json: json === undefined ? undefined : String(json) }); },
      postBytes: function(name: any, bytes: any) { var buf: any = ownedBuffer(bytes); post({ t: "app", name: String(name), buf: buf }, [buf]); },
      onMessage: function(fn: any) { appHandlers.add(fn); return function() { appHandlers.delete(fn); }; },
      onVisibility: function(fn: any) { visibilityHandlers.add(fn); return function() { visibilityHandlers.delete(fn); }; },
      // Page input as JSON strings: {k:"key"|"pointer"|"pad"|"blur", ..., at, recv}.
      // "at" is when the event happened and "recv" when the worker got it, both
      // in this worker's performance.now() milliseconds.
      onInput: function(fn: any) { inputHandlers.add(fn); return function() { inputHandlers.delete(fn); }; },
      // Page input as binary records, one Uint8Array per event (layout in
      // encodeInputRecord). The view is reused: copy it before returning.
      onInputBytes: function(fn: any) { inputByteHandlers.add(fn); return function() { inputByteHandlers.delete(fn); }; },
      request: request,
      postFrame: postFrame,
      createRingReader: createCommandRingReader,
      postRing: function(target: any, bytes: any, byteOffset: any, byteLength: any) {
        if (!bytes) return;
        var view: any = ArrayBuffer.isView(bytes);
        var backing: any = view ? bytes.buffer : bytes;
        var off: any = byteOffset == null ? (view ? bytes.byteOffset : 0) : (byteOffset >>> 0);
        var len: any = byteLength == null ? (view ? bytes.byteLength : backing.byteLength) : (byteLength >>> 0);
        if (typeof SharedArrayBuffer === "function" && backing instanceof SharedArrayBuffer) {
          post({ t: "ring", target: String(target || ""), buf: backing, byteOffset: off, byteLength: len });
          return;
        }
        var buf: any = (off === 0 && len === backing.byteLength && backing instanceof ArrayBuffer)
          ? backing
          : new Uint8Array(backing, off, len).slice().buffer;
        post({ t: "ring", target: String(target || ""), buf: buf, byteOffset: 0, byteLength: buf.byteLength }, [buf]);
      },
      // Scene3D mount access without a document (see the page handlers).
      mountOp: function(target: any, op: any, name: any, json: any) {
        post({ t: "mount.op", target: String(target), op: String(op), name: String(name), json: json === undefined ? undefined : String(json) });
      },
      mountListen: function(target: any, name: any, callback: any) {
        var lid: any = nextLID++;
        mountListeners.set(lid, callback);
        post({ t: "mount.listen", lid: lid, target: String(target), name: String(name) });
        return function() {
          if (!mountListeners.delete(lid)) return;
          try { post({ t: "mount.unlisten", lid: lid }); } catch (_: any) {}
        };
      },
    };

    var scene3d: Record<string, any> = {};
    ["dispatchPoseFrame:pose", "dispatchMotionFrame:motion", "dispatchClipFrame:clip"].forEach(function(pair: any) {
      var parts: any = pair.split(":");
      scene3d[parts[0]] = function(target: any, bytes: any, options: any) {
        postFrame(parts[1], target, bytes, options);
        return Promise.resolve({ queued: true });
      };
    });
    // Vessel pose and cutaway: scene.DispatchVesselPose and DispatchVesselCutaway
    // look these globals up. In a worker they forward to the page's controller.
    // They return what the page last said about that target (false until it
    // has answered once), so Go gets the main thread's error while the vessel is
    // not ready: "no external-pose vessel yet".
    scope.__gosx_scene3d_vessel_pose = function(target: any, bytes: any) {
      postFrame("vessel-pose", target, bytes);
      return vesselOK.get("pose|" + target + "|") === true;
    };
    scope.__gosx_scene3d_vessel_cutaway = function(target: any, nodeID: any, json: any) {
      post({ t: "vessel.cutaway", target: String(target), nodeID: String(nodeID), json: String(json) });
      return vesselOK.get("cutaway|" + target + "|" + nodeID) === true;
    };
    scene3d.applyInstanceStream = function(target: any, bytes: any, kind: any) {
      postFrame(kind || "instance", target, bytes);
      return { applied: true, queued: true };
    };
    scene3d.applyDataTexture = function(target: any, bytes: any) { return scene3d.applyInstanceStream(target, bytes, "data-texture"); };
    scene3d.applyCommandRing = function(target: any, bytes: any, byteOffset: any, byteLength: any) {
      workerAPI.postRing(target, bytes, byteOffset, byteLength);
      return { applied: true, queued: true };
    };

    var netplayShim: any = createNetplayShim(scope, post, function() { return init; });
    var gosx: any = scope.__gosx = scope.__gosx || {};
    gosx.netplay = netplayShim.api;
    gosx.worker = workerAPI;
    gosx.scene3d = Object.assign(gosx.scene3d || {}, scene3d);
    scope.__gosx_worker_extensions = scope.__gosx_worker_extensions || [];

    // ---- engine context ---------------------------------------------------

    function stripAbortOption(args: any) {
      var last: any = args[args.length - 1];
      if (last && typeof last === "object" && Object.keys(last).length === 1 && "signal" in last) return args.slice(0, -1);
      return args;
    }

    function buildContext() {
      var ctx: any = {
        id: init.id, kind: init.kind, component: init.component, mount: null, props: init.props || {},
        capabilities: init.capabilities || [], requiredCapabilities: init.requiredCapabilities || [],
        programRef: init.programRef, runtimeMode: init.runtimeMode, threadMode: "worker",
        isCurrent: function() { return !ctx._disposed; },
        getSignal: function(name: any) { return mirror.get(name); },
        setSignal: function(name: any, value: any) { post({ t: "signal.set", name: String(name), json: JSON.stringify(value) }); mirror.set(name, value); },
        setSignals: function(values: any) { return ctx.setSignalsJSON(JSON.stringify(values), false); },
        setSignalsJSON: function(encoded: any, changedOnly: any) {
          var bytes: any = encoder.encode(String(encoded));
          post({ t: "signals", changedOnly: changedOnly === true, buf: bytes.buffer }, [bytes.buffer]);
          return undefined;
        },
        // A paced view batch (wasm.View): like setSignalsJSON, but the page
        // acknowledges it, and then onApplied(token) runs.
        sendView: function(encoded: any, changedOnly: any, token: any, onApplied: any) {
          var bytes: any = encoder.encode(String(encoded));
          var seq: any = nextViewSeq++;
          viewAcks.set(seq, { token: token, fn: onApplied });
          post({ t: "signals", changedOnly: changedOnly === true, buf: bytes.buffer, seq: seq }, [bytes.buffer]);
          return undefined;
        },
        // Tell the page this engine serves calls on a channel (wasm.ServeCalls),
        // so its watchdog can fail a call the worker never answers.
        declareCalls: function(channel: any, timeoutMS: any, recent: any, zeroResult: any) {
          post({ t: "calls", channel: String(channel), timeout: Number(timeoutMS) || 0, recent: Number(recent) || 0, zero: String(zeroResult || "{}") });
        },
        subscribeSignal: function(name: any, handler: any, options: any) {
          return ctx.subscribeSignalJSON(name, function(encoded: any, signalName: any) { handler(JSON.parse(encoded), signalName); }, options);
        },
        subscribeSignalJSON: function(name: any, handler: any, options: any) {
          var sid: any = nextSID++;
          // {immediate: true} also delivers the current value once (Go passes
          // the option explicitly; the default stays "changes only").
          signalHandlers.set(sid, { name: String(name), fn: handler, immediate: !!(options && options.immediate === true) });
          post({ t: "subscribe", sid: sid, name: String(name) });
          return function() {
            if (!signalHandlers.delete(sid)) return;
            try { post({ t: "unsubscribe", sid: sid }); } catch (_: any) {}
          };
        },
        navigate: function(target: any, options: any) { return request({ t: "navigate", target: String(target), options: options || null }); },
        scene3D: function(method: any, target: any) {
          var args: any[] = stripAbortOption(Array.prototype.slice.call(arguments, 2));
          if (method === "getCamera") return null; // reads are main-thread only; use SetCamera
          if (typeof target !== "string") throw new TypeError("a worker Scene3D needs the mount id as a string; use ScenebyID");
          if (method === "oceanWater") {
            // Answered here, not by the page, because a read must be synchronous; the page keeps this array current once it hears "ocean.watch".
            var water: any = waters.get(target);
            if (!water) {
              waters.set(target, water = new Float64Array(340)); post({ t: "ocean.watch", target: target });
              water.send = function() { post({ t: "ocean.points", target: target, n: water[10], q: water[338], p: water.slice(18, 146) }); }; // after the host wrote its points
            }
            return water;
          }
          return request({ t: "scene3d", method: String(method), target: target, args: args });
        },
        emit: function(name: any, detail: any) { post({ t: "emit", name: String(name), detail: detail === undefined ? null : detail }); },
        _disposed: false,
      };
      return ctx;
    }

    // ---- boot ---------------------------------------------------------------

    async function boot(message: any) {
      init = message;
      hidden = message.hidden === true;
      frameClock.setRate(message.frameHz || DEFAULT_FRAME_HZ);
      var token: any = randomToken();
      var registrationOpen: any = true;
      var components: any = new Set();
      var registered: Promise<void> = new Promise<void>(function(resolveReg: any) {
        scope.__gosx_register_go_wasm_engine_factory = function(given: any, name: any, fn: any) {
          var component: any = String(name || "").trim();
          if (!registrationOpen || given !== token || !component || typeof fn !== "function" || components.has(component)) return false;
          components.add(component);
          // A Go module may register several components. Acknowledge every
          // module-local registration, but mount only the requested factory.
          if (component === init.component) { factory = fn; resolveReg(); }
          return true;
        };
      });
      scope.importScripts(message.wasmExec);
      var StandardGo: any = scope.__gosx_standard_go_wasm_ctor;
      if (typeof StandardGo !== "function") throw codedError("worker-wasm-exec-missing", "wasm_exec.js did not publish the standard Go runtime");
      var go: any = new StandardGo();
      go.env = go.env && typeof go.env === "object" ? go.env : {};
      go.env.GOSX_GO_WASM_REGISTRATION_TOKEN = token;
      var response: any = await scope.fetch(message.programRef);
      if (!response.ok) throw codedError("worker-fetch-status", "engine module fetch failed with status " + response.status);
      var instance: any = await instantiate(response, go.importObject);
      var run: any;
      try { run = go.run(instance); } finally { registrationOpen = false; }
      goExit = run && typeof run.then === "function"
        ? run.then(function() { return codedError("worker-module-exited", "the engine module exited"); }, function(e: any) { return codedError("worker-run-failed", e && e.message || String(e)); })
        : new Promise<void>(function(_resolve: any) {});
      var early: any = await Promise.race([registered.then(function() { return null; }), goExit]);
      if (early) throw early;
      goExit.then(function(error: any) { if (!ctxDisposing) fatal(error.code, error); });
      post({ t: "booted", v: PROTOCOL });
    }

    var ctxDisposing: any = false;

    function codedError(code: any, message: any) { var e = new Error(message); (e as any).code = code; return e; }

    async function instantiate(response: any, importObject: any) {
      if (typeof scope.WebAssembly.instantiateStreaming === "function") {
        try { return (await scope.WebAssembly.instantiateStreaming(response.clone(), importObject)).instance; } catch (_) { /* wrong MIME type: use bytes */ }
      }
      return (await scope.WebAssembly.instantiate(await response.arrayBuffer(), importObject)).instance;
    }

    function randomToken() {
      var words: any = new Uint32Array(4);
      scope.crypto.getRandomValues(words);
      return Array.from(words, function(w: any) { return w.toString(16).padStart(8, "0"); }).join("");
    }

    var ctxObject: any = null;

    async function mount() {
      ctxObject = buildContext();
      var extensions: any = (scope as any).__gosx_worker_extensions;
      for (var ext of extensions) { try { ext(ctxObject, workerAPI); } catch (error) { (logToPage as any)("error", error); } }
      var result: any = factory(ctxObject);
      if (result && typeof result.then === "function") result = await result;
      handle = result || {};
      post({ t: "mounted" });
    }

    function disposeEngine() {
      ctxDisposing = true;
      viewAcks.clear(); // late acknowledgements must not reach released Go callbacks
      if (ctxObject) ctxObject._disposed = true;
      try { if (handle && typeof handle.dispose === "function") handle.dispose(); } catch (error) { (logToPage as any)("error", error); }
      frameClock.stop();
      post({ t: "disposed" });
    }

    // ---- page -> worker -----------------------------------------------------

    var handlers: Record<string, any> = {
      init: function(msg: any) {
        boot(msg).catch(function(error: any) { fatal(error && error.code || "worker-boot-failed", error); });
      },
      mount: function() {
        mount().catch(function(error: any) { fatal(error && error.code || "worker-mount-failed", error); });
      },
      dispose: disposeEngine,
      "ocean.water": function(msg: any) {
        // The page owns the water frame (0 to 9) and the probe's answer (11 to 17 and 146 on); the worker owns the count and points it asked with.
        var w: any = waters.get(String(msg.target)), v: any = msg.v;
        if (!w || !v || v.length < 10 || v.length > w.length) return;
        w.set(v.subarray(0, 10));
        if (v.length > 146) { w.set(v.subarray(11, 18), 11); w.set(v.subarray(146, 338), 146); w[339] = v[339]; }
      },
      "vessel.result": function(msg: any) { vesselOK.set(String(msg.kind) + "|" + String(msg.target) + "|" + String(msg.nodeID || ""), msg.ok === true); },
      ack: function(msg: any) {
        var waiter: any = viewAcks.get(msg.seq);
        if (!waiter) return;
        viewAcks.delete(msg.seq);
        try { waiter.fn(waiter.token, msg.ok !== false); } catch (_) { /* the Go callback was released */ }
      },
      reply: function(msg: any) {
        var waiter: any = pendingReplies.get(msg.rid);
        if (!waiter) return;
        pendingReplies.delete(msg.rid);
        if (msg.ok) waiter.ok(msg.value); else waiter.bad(new Error(msg.error || "request failed"));
      },
      visibility: function(msg: any) {
        hidden = msg.hidden === true;
        for (var fn of Array.from(visibilityHandlers) as any[]) { try { (fn as any)(hidden); } catch (error) { (logToPage as any)("error", error); } }
      },
      signal: function(msg: any) {
        var entry: any = signalHandlers.get(msg.sid);
        var name: any = String(msg.name);
        try { mirror.set(name, JSON.parse(msg.json)); } catch (_) { return; }
        if (!entry || (msg.initial && !entry.immediate)) return;
        try { (entry.fn as any)(msg.json, name); } catch (error) { (logToPage as any)("error", error); }
      },
      app: function(msg: any) {
        var bytes: any = msg.buf instanceof ArrayBuffer ? new Uint8Array(msg.buf) : undefined;
        for (var fn of Array.from(appHandlers) as any[]) { try { (fn as any)(String(msg.name), msg.json, bytes); } catch (error) { (logToPage as any)("error", error); } }
      },
      input: function(msg: any) {
        var ev: any = msg.ev;
        if (!ev || typeof ev !== "object") return;
        ev.at = workerAPI.toLocalTime(ev.ts);
        ev.recv = scope.performance.now();
        if (inputByteHandlers.size > 0) {
          var record: any = encodeInputRecord(ev);
          if (record) inputByteHandlers.forEach(function(fn: any) { try { (fn as any)(record); } catch (error) { (logToPage as any)("error", error); } });
        }
        if (inputHandlers.size === 0) return;
        var json: any = JSON.stringify(ev);
        for (var fn of Array.from(inputHandlers) as any[]) { try { (fn as any)(json); } catch (error) { (logToPage as any)("error", error); } }
      },
      "net.signal": function(msg: any) { netplayShim.onSignal(msg); },
      "net.state": function(msg: any) { netplayShim.onState(msg); },
      "net.mode": function(msg: any) { netplayShim.onMode(msg); },
      "net.channel": function(msg: any) { netplayShim.onChannel(msg); },
      "net.data": function(msg: any) { netplayShim.onData(msg); },
      "mount.event": function(msg: any) {
        var callback: any = mountListeners.get(msg.lid);
        if (callback) { try { (callback as any)(msg.json); } catch (error) { (logToPage as any)("error", error); } }
      },
      fault: function(msg: any) { (logToPage as any)("error", "page rejected " + msg.where + ": " + msg.message); },
    };

    scope.onmessage = function(event: any) {
      var msg: any = event.data;
      if (!msg || typeof msg.t !== "string") return;
      var handler: any = handlers[msg.t];
      if (typeof handler === "function") handler(msg);
      else if ((scope as any).__gosx_worker_handlers && typeof (scope as any).__gosx_worker_handlers[msg.t] === "function") (scope as any).__gosx_worker_handlers[msg.t](msg);
    };
  }

  // The worker's stand-in for the page's netplay binding (netplay.ts), with
  // the same polled API Go's netplay/client already uses. RTCPeerConnection does
  // not exist in a worker, so the page owns it and this shim asks the page
  // to open and signal it. Datagrams then take one of two routes:
  //   transfer  the page hands the RTCDataChannel to this worker at creation;
  //             datagrams go straight between the worker and the network and
  //             never touch the page's main thread.
  //   relay     the browser refused the transfer (or has no RTCDataChannel in
  //             workers); the page forwards datagrams over the port.
  function createNetplayShim(scope: any, post: any, getInit: any) {
    var MAX_PACKET: any = 1200, QUEUE_SLOTS: any = 128, MAX_BUFFERED: any = 16 * 1024, MAX_CONNECTIONS: any = 8;
    var conns: any = new Map();
    var nextNID: any = 1;

    function supported() {
      var init: any = getInit();
      return !!(init && init.rtc === true);
    }

    function notify(c: any, next: any) {
      if (c.state === next || c.state === "closed" || c.state === "failed") return;
      c.state = next;
      try { if (c.cfg.onState) c.cfg.onState(next); } catch (_) {}
    }

    function pushIncoming(c: any, bytes: any) {
      if (!bytes || bytes.length === 0 || bytes.length > MAX_PACKET || c.count === QUEUE_SLOTS) { c.receiveDropped++; return; }
      var slot: any = (c.head + c.count) % QUEUE_SLOTS;
      c.queue.set(bytes, slot * MAX_PACKET);
      c.lens[slot] = bytes.length;
      c.count++;
      c.received++;
    }

    function open(cfg: any) {
      if (!cfg || typeof cfg.onSignal !== "function") return 0;
      var fail: any = function() { try { if (cfg.onState) cfg.onState("failed"); } catch (_) {} return 0; };
      if (!supported() || conns.size >= MAX_CONNECTIONS) return fail();
      var nid: any = nextNID++;
      var c: any = {
        nid: nid, cfg: cfg, state: "connecting", mode: "pending", dc: null,
        queue: new Uint8Array(QUEUE_SLOTS * MAX_PACKET), lens: new Int32Array(QUEUE_SLOTS), head: 0, count: 0,
        received: 0, receiveDropped: 0, sent: 0, sendDropped: 0,
      };
      conns.set(nid, c);
      post({
        t: "net.open", nid: nid, session: String(cfg.session || ""), iceServers: Array.isArray(cfg.iceServers) ? cfg.iceServers : [],
        canAdopt: typeof scope.RTCDataChannel === "function",
      });
      return nid;
    }

    function release(c: any) {
      if (c.dc) {
        try { c.dc.onopen = c.dc.onmessage = c.dc.onclose = c.dc.onerror = null; c.dc.close(); } catch (_) {}
        c.dc = null;
      }
    }

    return {
      onSignal: function(msg: any) {
        var c: any = conns.get(msg.nid);
        if (c && c.state !== "closed" && c.state !== "failed") { try { c.cfg.onSignal(msg.event, msg.json); } catch (_) {} }
      },
      onState: function(msg: any) {
        var c: any = conns.get(msg.nid);
        if (!c) return;
        // The page reports a failed connection as "failed" until it has seen
        // the channel open. When this worker saw it open, that is a closure.
        if (msg.state === "failed" && c.state === "open") { notify(c, "closed"); release(c); return; }
        if (msg.state === "failed") { notify(c, "failed"); release(c); return; }
        if (msg.state === "closed") { notify(c, "closed"); release(c); return; }
        if (msg.state === "open" && c.mode === "relay") notify(c, "open");
      },
      onMode: function(msg: any) {
        var c: any = conns.get(msg.nid);
        if (c && c.mode === "pending") c.mode = msg.mode === "transfer" ? "transfer" : "relay";
      },
      onChannel: function(msg: any) {
        var c: any = conns.get(msg.nid);
        var dc: any = msg.dc;
        if (!c || !dc || c.state === "closed" || c.state === "failed") { try { if (dc) dc.close(); } catch (_) {} return; }
        c.mode = "transfer";
        c.dc = dc;
        dc.binaryType = "arraybuffer";
        dc.onmessage = function(ev: any) {
          var d: any = ev.data;
          pushIncoming(c, d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null);
        };
        dc.onopen = function() { notify(c, "open"); post({ t: "net.worker-state", nid: c.nid, state: "open" }); };
        dc.onclose = function() {
          var wasConnecting: any = c.state === "connecting";
          if (wasConnecting) notify(c, "failed"); else notify(c, "closed");
          post({ t: "net.worker-state", nid: c.nid, state: "closed" });
        };
        if (dc.readyState === "open") dc.onopen();
      },
      onData: function(msg: any) {
        var c: any = conns.get(msg.nid);
        if (!c || !(msg.buf instanceof ArrayBuffer)) return;
        if (c.state === "connecting") notify(c, "open");   // relay: data implies an open channel
        pushIncoming(c, new Uint8Array(msg.buf));
      },
      api: {
        version: 1,
        mode: function(id: any) { var c: any = conns.get(id); return c ? c.mode : "closed"; },
        supported: supported,
        open: open,
        signal: function(id: any, event: any, json: any) {
          var c: any = conns.get(id);
          if (!c || c.state === "closed" || c.state === "failed") return;
          post({ t: "net.signal.in", nid: id, event: String(event), json: String(json) });
        },
        send: function(id: any, bytes: any, n: any) {
          var c: any = conns.get(id);
          if (!c || c.state !== "open" || !bytes) return false;
          if (!(n > 0) || n > MAX_PACKET || n > bytes.length) { c.sendDropped++; return false; }
          if (c.mode === "transfer" && c.dc) {
            if (c.dc.bufferedAmount > MAX_BUFFERED) { c.sendDropped++; return false; }
            try { c.dc.send(bytes.subarray(0, n)); c.sent++; return true; } catch (_) { c.sendDropped++; return false; }
          }
          var copy: any = bytes.slice(0, n);
          post({ t: "net.send", nid: id, buf: copy.buffer }, [copy.buffer]);
          c.sent++;
          return true;
        },
        recv: function(id: any, dst: any) {
          var c: any = conns.get(id);
          if (!c || c.count === 0 || !dst) return -1;
          var n: any = Math.min(c.lens[c.head], dst.length);
          dst.set(c.queue.subarray(c.head * MAX_PACKET, c.head * MAX_PACKET + n));
          c.head = (c.head + 1) % QUEUE_SLOTS;
          c.count--;
          return n;
        },
        state: function(id: any) { var c: any = conns.get(id); return c ? c.state : "closed"; },
        stats: function(id: any) {
          var c: any = conns.get(id);
          return c ? { received: c.received, receiveDropped: c.receiveDropped, sent: c.sent, sendDropped: c.sendDropped, queued: c.count, mode: c.mode } : null;
        },
        close: function(id: any) {
          var c: any = conns.get(id);
          if (!c) return;
          if (c.state !== "failed") c.state = "closed";
          release(c);
          conns.delete(id);
          post({ t: "net.close", nid: id });
        },
      },
    };
  }

  // A fixed-rate frame clock built on timers. requestAnimationFrame may be
  // missing in a worker, and where it exists it follows the page's display,
  // so the simulation does not use it. Callbacks fire on a fixed grid of
  // 1000/hz ms slots; a late timer skips ahead to the next slot, never
  // bursting to catch up.
  function createFrameClock(scope: any) {
    var hz: any = DEFAULT_FRAME_HZ;
    var callbacks: any = new Map();
    var nextHandle: any = 1;
    var timer: any = 0;
    var base: any = 0;
    var firedCount: any = 0;
    var lateMax: any = 0;
    var gapMax: any = 0;
    var gapSum: any = 0;
    var lastFire: any = 0;
    var skipped: any = 0;
    var stopped: any = false;

    function period() { return 1000 / hz; }

    function arm() {
      if (timer || stopped || callbacks.size === 0) return;
      var now: any = scope.performance.now();
      if (!base) base = now;
      // A timer can fire a fraction of a millisecond before its slot. Count
      // from the later of "now" and the slot just served, or the early fire
      // would land in the same slot again and double the frame rate.
      var reference: any = Math.max(now, armedFor);
      var slot: any = Math.floor((reference - base) / period() + 1e-9) + 1;
      var due: any = base + slot * period();
      timer = scope.setTimeout(fire, Math.max(0, due - now));
      armedFor = due;
    }
    var armedFor: any = 0;

    function fire() {
      timer = 0;
      var now: any = scope.performance.now();
      var late: any = now - armedFor;
      if (late > lateMax) lateMax = late;
      if (late > period()) skipped += Math.floor(late / period());
      if (lastFire) { var gap: any = now - lastFire; gapSum += gap; if (gap > gapMax) gapMax = gap; }
      lastFire = now;
      firedCount++;
      var batch: any = Array.from(callbacks.values());
      callbacks.clear();
      for (var cb of batch) {
        try { cb(now); } catch (error) { try { scope.console.error("[gosx] frame callback error:", error); } catch (_) {} }
      }
      arm();
    }

    return {
      request: function(cb: any) {
        var handle: any = nextHandle++;
        callbacks.set(handle, cb);
        stopped = false;
        arm();
        return handle;
      },
      cancel: function(handle: any) { callbacks.delete(handle); },
      setRate: function(next: any) {
        next = Number(next);
        if (!(next >= 1 && next <= 1000)) return false;
        hz = next;
        base = 0;
        armedFor = 0;
        if (timer) { scope.clearTimeout(timer); timer = 0; arm(); }
        return true;
      },
      rate: function() { return hz; },
      stats: function() {
        return { hz: hz, frames: firedCount, lateMaxMs: lateMax, gapMaxMs: gapMax, gapAvgMs: firedCount > 1 ? gapSum / (firedCount - 1) : 0, skippedSlots: skipped };
      },
      stop: function() { stopped = true; callbacks.clear(); if (timer) { scope.clearTimeout(timer); timer = 0; } },
    };
  }
})();
