// command-runtime.ts — Scene3D command application host.
// @ts-check

/**
 * @typedef {object} GoSXScene3DCommandRecord
 * @property {object} handle
 * @property {Element|null} mount
 */

(function() {
  if (typeof window === "undefined" || window.__gosx_scene3d_command_bridge) return;
  var revision = 0;
  var selector = 'script[type="application/json"][data-gosx-scene-commands]';
  var poseTransformFields = "x y z rotationX rotationY rotationZ scaleX scaleY scaleZ".split(" ");
  var poseFields = [...poseTransformFields, "animation", "animationTime", "animationLoop"];
  var prefixFields = (prefix: string) => poseTransformFields.map(f => prefix + f[0].toUpperCase() + f.slice(1));
  var motionPrevFields = prefixFields("prev");
  var motionNextFields = prefixFields("next");
  var utf8FatalDecoder: any;
  var utf8 = () => utf8FatalDecoder ||= new TextDecoder("utf-8", { fatal: true });
  var clipStringCache = new Array(1024), batchStringCache = new Array(1024), instanceStringCache = new Array(1024);
  var poseQueues = new Map();
  var commandQueues = new WeakMap<object, Promise<any>>();
  var isFn = (v: any) => typeof v === "function";
  var isArr = Array.isArray;
  var mountedBatches = (state: any) => isArr(state.instancedGLBMeshes) ? state.instancedGLBMeshes : [];
  var S3 = "Scene3D ";
  var noIdSfx = " has no stable id";
  var evtPfx = "gosx:scene3d:";
  var errT = (m: string): never => { throw new TypeError(m); };
  var errR = (m: string): never => { throw new RangeError(m); };
  var abortErr = () => new DOMException("Scene3D canceled", "AbortError");
  var magic = (b: Uint8Array, v: number) => b[0] === 71 && b[1] === 83 && b[2] === 80 && b[3] === v;
  var addUnique = (s: Set<any>, v: string, w: string) => { if (s.has(v)) errT("duplicate " + w); s.add(v); };
  var toBytes = (input: any, kind: string): Uint8Array => {
    var b = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
    return b instanceof Uint8Array ? b : errT(kind + " must be ArrayBuffer/Uint8Array");
  };
  var readFields = (fields: string[], obj: any, fn: (i: number) => number) => {
    for (var q = 0; q < 9; q++) obj[fields[q]] = fn(q);
  };

  var strTrim = (v: any) => typeof v === "string" ? v.trim() : "";

  var key = (t: any, o: any) => strTrim(o?.engineID) || strTrim(typeof t === "string" ? t : t?.id);

  var ready = (handle: any) => Boolean(handle && handle.__gosxScene3DCommandReady === true && isFn(handle.applyCommands));

  // GSP2, GSP3 and GSP5 share strict framing, IDs and scalar validation. Format
  // fields remain separate, and nothing reaches the renderer until decoding ends.
  // GSP5 is the partial motion frame: a motion frame whose instances are named
  // by slot (their position in the mounted batch) instead of by ID, and which
  // lists only the instances that changed.
  var gf = (v: DataView, i: number) => v.getFloat32(i, true),
    gu = (v: DataView, i: number) => v.getUint32(i, true),
    frameDV: DataView | null = null,
    getDV = (b: Uint8Array) => frameDV?.buffer === b.buffer ? frameDV : (frameDV = new DataView(b.buffer));

  // One synchronous reader for every binary frame. Module-level state avoids
  // a fresh set of closures per decoder/frame; decoding never re-enters.
  var rb: Uint8Array, ro = 0, rdv: DataView;
  var rNeed = (n: number) => { if (n > rb.length - ro) errR("truncated data"); };
  var rU16 = () => (rNeed(2), rb[ro++] | (rb[ro++] << 8));
  var rOpen = (input: any, kind: string) => { rb = toBytes(input, kind); rdv = getDV(rb); frameDV = null; ro = 0; rNeed(6); };
  var rStr = (cache: any, slot?: number) => {
    var length = rU16();
    if (!length) errT("invalid ID");
    rNeed(length);
    if (cache) {
      if (slot === undefined) {
        for (var i = 0; i < cache.length; i++) {
          var interned = cache[i];
          if (interned.bytes.length !== length) continue;
          var k = 0;
          while (k < length && interned.bytes[k] === rb[ro + k]) k++;
          if (k === length) { ro += length; return interned.text; }
        }
      } else if (length <= 128) {
        var known = cache[slot];
        if (known && known.bytes.length === length) {
          var j = 0;
          while (j < length && known.bytes[j] === rb[ro + j]) j++;
          if (j === length) { ro += length; return known.text; }
        }
      }
    }
    var value = utf8().decode(rb.subarray(ro, ro + length));
    if (cache && (slot === undefined ? cache.length < 512 : length <= 128)) {
      var copy = new Uint8Array(length);
      copy.set(rb.subarray(ro, ro + length));
      if (slot === undefined) cache.push({ bytes: copy, text: value });
      else cache[slot] = { bytes: copy, text: value };
    }
    ro += length;
    return value;
  };
  var rNum = () => {
    rNeed(4);
    var value = gf(rdv, rb.byteOffset + ro);
    ro += 4;
    if (!Number.isFinite(value)) errT("non-finite value");
    return value;
  };

  var decodeInstanceFrame = (input: any, motion: boolean) => {
    var kind = S3 + (motion ? "motion" : "pose");
    rOpen(input, kind);
    var bytes = rb;
    var version = bytes[3];
    var partial = motion && version === 53;
    if (!(magic(bytes, motion ? 51 : 50) || partial)) {
      errT("unsupported " + kind + " version");
    }
    ro = 4;
    var clipCount = rU16();
    var clips = [""];
    for (var c = 0; c < clipCount; c++) {
      var clip = rStr(clipStringCache, c & 1023);
      if (clips.indexOf(clip, 1) > 0) errT("duplicate");
      clips.push(clip);
    }
    var count = rU16();
    var batches = [];
    var batchIDs = new Set();
    var instanceOrdinal = 0;
    for (var i = 0; i < count; i++) {
      var batchID = rStr(batchStringCache, i & 1023);
      addUnique(batchIDs, batchID, kind + " batch ID");
      var batchSize = partial ? rU16() : 0;
      var instanceCount = rU16();
      if (partial && instanceCount > batchSize) errR("more instances than batch");
      var instances = [];
      var instanceIDs = new Set();
      var lastSlot = -1;
      for (var j = 0; j < instanceCount; j++) {
        var instance: any;
        if (partial) {
          var slot = rU16();
          if (slot <= lastSlot) errR("slots must ascend strictly");
          if (slot >= batchSize) errR("slot outside its batch");
          lastSlot = slot;
          instance = { slot: slot };
        } else {
          var instanceID = rStr(instanceStringCache, instanceOrdinal++ & 1023);
          addUnique(instanceIDs, instanceID, kind + " instance ID");
          if (motion) instance = { id: instanceID };
          else {
            instance = {
              id: instanceID,
              x: rNum(), y: rNum(), z: rNum(),
              rotationX: rNum(), rotationY: rNum(), rotationZ: rNum(),
              scaleX: rNum(), scaleY: rNum(), scaleZ: rNum(),
              animationTime: rNum(), animation: "", animationLoop: false
            };
            if (instance.animationTime < 0) errT("negative value");
          }
        }
        if (motion) {
          readFields(motionPrevFields, instance, rNum);
          instance.tPrev = rNum();
          readFields(motionNextFields, instance, rNum);
          instance.tNext = rNum();
          if (!(instance.tNext > instance.tPrev)) errR("requires tNext after tPrev");
        }
        var clipIndex = rU16();
        if (clipIndex >= clips.length) errR("unknown clip");
        instance.animation = clips[clipIndex];
        if (motion) instance.clipStartTime = rNum();
        rNeed(1);
        var loop = rb[ro++];
        if (loop > 1) errT("invalid loop");
        instance.animationLoop = loop === 1;
        if (motion) instance.playbackRate = rNum();
        instances.push(instance);
      }
      var batchEntry: any = { id: batchID, instances };
      if (partial) batchEntry.partial = true, batchEntry.size = batchSize;
      batches.push(batchEntry);
    }
    if (ro !== bytes.length) errR("trailing data");
    frameDV = null;
    return batches;
  }

  var decodePoseFrame = (input: any) => decodeInstanceFrame(input, false);

  var record = (target: any, options: any, ring?: any) => {
    var ok = (h: any) => ready(h) || ring && isFn(h?.applyRingCommand);
    if (ok(target)) return { handle: target, mount: null };
    if (target && ok(target.__gosxScene3DHandle)) return { handle: target.__gosxScene3DHandle, mount: target };
    var id = key(target, options || {});
    var mount = id && document && isFn(document.getElementById) ? document.getElementById(id) : null;
    if (mount && ok(mount.__gosxScene3DHandle)) return { handle: mount.__gosxScene3DHandle, mount: mount };
    var engine = id && isFn(window.__gosx?.engines?.get) ? window.__gosx.engines.get(id) : null;
    return engine && ok(engine.handle) ? { handle: engine.handle, mount: engine.mount || mount || null } : null;
  };

  var cmdAttr = "data-gosx-scene3d-command-";
  var setAttr = (mount: any, name: string, value: any) => {
    if (mount && isFn(mount.setAttribute)) mount.setAttribute(cmdAttr + name, String(value));
  };

  var aborted = (opts: any) => {
    if (opts?.signal?.aborted) throw abortErr();
  };

  var chainCmd = (h: object, run: () => any) => {
    var prev = commandQueues.get(h), op = prev ? prev.catch(() => {}).then(run) : run(),
      done = () => { if (commandQueues.get(h) === op) commandQueues.delete(h); };
    return commandQueues.set(h, op), op.then(done, done), op;
  };

  var apply = (rec: any, commands: any[], rev: number, opts: any) => {
    // Asset fetch latency must not reorder mutations. A failed transaction
    // rejects its caller while leaving the mounted scene and queue healthy.
    return chainCmd(rec.handle, async () => {
      aborted(opts);
      var assets = window.__gosx_scene3d_assets;
      var referenced = commands.some((c: any) => c?.data?.props?.verticesURL && !c.data.props.vertices);
      if (!assets && referenced) throw new Error("resolver is unavailable");
      var resolved = assets && referenced ? await assets.resolveCommands(commands) : commands;
      aborted(opts);
      if (rec.mount && (rec.mount.__gosxScene3DHandle !== rec.handle || !ready(rec.handle))) throw new Error("mount disposed");
      setAttr(rec.mount, "revision", rev);
      await rec.handle.applyCommands(resolved);
      setAttr(rec.mount, "applied-revision", rev);
      return { revision: rev, applied: true };
    });
  }

  // Commands, frames and presentation share readiness and cancellation. A mount
  // can exist and still be unable to take the operation (its models are
  // hydrating): apply calls retry(why) to try again, until the call's deadline.
  function waitForCommandMount(target: any, opts: any, format: string, apply: (rec: any, resolve: (value: any) => void, reject: (error: unknown) => void, retry: (why: string) => void) => unknown) {
    var id = key(target, opts);
    var deadline = opts.timeoutMS === 0 ? Infinity : Date.now() + Math.max(0, Math.floor(Number(opts.timeoutMS) || 10000));
    return new Promise<any>((resolve, reject) => {
      var timer: any = null, settled = false;
      var finish = (handler: any, value: any) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", cancel);
        handler(value);
      };
      var pfx = S3 + format + " target ";
      var notReady = (why?: string) => new Error(pfx + "did not become ready" + (id ? ": " + id : "") + (why ? " (" + why + ")" : ""));
      var cancel = () => finish(reject, abortErr());
      var retry = (why: string) => {
        if (settled) return;
        if (Date.now() >= deadline) return finish(reject, notReady(why));
        timer = setTimeout(poll, 16);
      };
      opts.signal?.addEventListener("abort", cancel, { once: true });
      function poll() {
        if (opts.signal?.aborted) return cancel();
        var rec = record(target, opts);
        var mount = typeof target === "object" && target ? target : (id ? document.getElementById(id) : null);
        if (mount?.getAttribute?.("data-gosx-scene3d-renderer") === "unsupported" || mount?.querySelector?.("[data-gosx-engine-unsupported]")) {
          return finish(reject, new Error("renderer unavailable"));
        }
        if (rec) {
          try { return apply(rec, value => finish(resolve, value), error => finish(reject, error), retry); }
          catch (error) { return finish(reject, error); }
        }
        if (!id) return finish(reject, new Error(pfx + "is not ready and" + noIdSfx));
        return retry("");
      }
      poll();
    });
  }

  var getCamera = (target: any) => {
    var rec = record(target, {});
    return rec && isFn(rec.handle.getCamera) ? rec.handle.getCamera() : null;
  };

  // oceanWater makes (once) and returns the Float64Array a host reads the drawn water's frame from (Scene3D.OceanWater); sink, when given, is
  // added to the mount's sinks and called with it after every drawn frame; with stop it is removed again. recordOceanWater (mount-backend.ts) fills it. A handle given without its mount has none.
  var oceanWater = (target: any, sink?: any, stop?: boolean) => {
    var mount: any = record(target, {})?.mount;
    if (!mount) return null;
    if (!mount.__gosxOceanWater) mount.__gosxOceanWater = new Float64Array(340);
    if (sink) { var sinks = mount.__gosxOceanWaterSinks || (mount.__gosxOceanWaterSinks = new Set()); if (stop) { sinks.delete(sink); if (!sinks.size) mount.__gosxOceanWater[10] = 0; } else sinks.add(sink); } // the last sink gone: no host is left to ask
    return mount.__gosxOceanWater;
  };

  var whenReady = (target: any, opts: any = {}) =>
    waitForCommandMount(target, { timeoutMS: 0, ...opts }, "readiness", (_rec, resolve) => resolve(true));

  var mountSetter = (format: string, method: string) => (target: any, value: any, opts: any = {}) =>
    waitForCommandMount(target, opts, format, (rec: any, resolve: any, reject: any) => {
      aborted(opts);
      if (!isFn(rec.handle[method])) return reject(new Error(format + " unavailable"));
      rec.handle[method](value);
      resolve(true);
    });
  var setCamera = mountSetter("camera", "setCamera");
  var setOrbit = mountSetter("orbit", "setOrbit");
  var setAnimationClock = mountSetter("animation clock", "setAnimationClock");

  var dispatchCommands = (target: any, commands: any, options?: any) => {
    if (!isArr(commands)) return Promise.reject(new TypeError("invalid commands"));
    var opts = options || {};
    var rev = ++revision;
    return waitForCommandMount(target, opts, "command", (rec, resolve, reject) =>
      apply(rec, commands, rev, opts).then(resolve, reject));
  };

  var live = (target: any, eventName: any, data: any, options?: any) => {
    if (!strTrim(eventName)) return Promise.reject(new TypeError("live event required"));
    var opts = options || {};
    return waitForCommandMount(target, opts, "live event", (rec: any, resolve: any, reject: any) => {
      aborted(opts);
      if (!isFn(rec.handle.applyLive)) return reject(new Error("live unavailable"));
      Promise.resolve(rec.handle.applyLive(eventName, data)).then(resolve, reject);
    });
  };

  // One adapter per handle, shared by optional presentation features. Lower
  // orders run first, regardless of the order in which chunks were loaded.
  var commandHooks = new WeakMap<object, any>();
  var addCommandHook = (mount: any, handle: any, name: string, order: number,
    beforeCommands: (commands: any[]) => void, dispose: () => void, alive: () => boolean) => {
    var rec = commandHooks.get(handle);
    if (!rec) {
      var apply = handle.applyCommands, teardown = handle.dispose;
      rec = { hooks: new Map(), ordered: [], observer: null };
      var close = () => {
        if (!commandHooks.delete(handle)) return;
        rec.observer?.disconnect();
        if (handle.applyCommands === rec.commands) handle.applyCommands = apply;
        if (handle.dispose === rec.dispose) handle.dispose = teardown;
        var hooks = rec.ordered, failure;
        rec.ordered = [];
        for (var hook of hooks) {
          try { hook.dispose(); } catch (error) { failure ??= error; }
        }
        if (failure) throw failure;
      };
      rec.commands = handle.applyCommands = (commands: any[]) => {
        for (var hook of rec.ordered) hook.beforeCommands(commands);
        return apply.call(handle, commands);
      };
      rec.dispose = handle.dispose = (...a: any[]) => { try { close(); } finally { teardown?.apply(handle, a); } };
      rec.apply = (commands: any[]) => apply.call(handle, commands);
      if (typeof MutationObserver !== 'undefined') {
        rec.observer = new MutationObserver(() => { if (!alive() || !mount.isConnected) close(); });
        rec.observer.observe(mount, { attributes: true, attributeFilter: [cmdAttr + 'ready'] });
        if (mount.parentNode) rec.observer.observe(mount.parentNode, { childList: true });
      }
      commandHooks.set(handle, rec);
    }
    rec.hooks.set(name, { order, beforeCommands, dispose });
    rec.ordered = [...rec.hooks.values()].sort((a: any, b: any) => a.order - b.order);
    return rec.apply;
  };
  (window.__gosx_scene3d_api ||= {}).addCommandHook = addCommandHook;

  var playPresentation = async (target: any, plan: any, opts: any, kind: string, method: string, datasetKey: string) => {
    opts ||= {};
    var rec = record(target, opts) || await waitForCommandMount(target, opts, kind, (rec, resolve) => resolve(rec));
    if (!rec.mount && isFn(rec.handle[method])) return Promise.resolve().then(() => rec.handle[method](plan));
    var mount = rec.mount || Array.from(document.querySelectorAll('[' + cmdAttr + 'ready]')).find((el: any) => el.__gosxScene3DHandle === rec.handle);
    if (!mount) throw new Error(kind + " no mount");
    var api = await (window.__gosx_scene3d_api ||= {}).loadPresentation(kind, datasetKey);
    if (api.load) await api.load();
    return api.attach(plan, mount, rec.handle, () => mount.__gosxScene3DHandle === rec.handle);
  };

  var pres = (k: string, m: string, d: string) => (t: any, p: any, o: any) => playPresentation(t, p, o, k, m, d);
  var playTimeline = pres("timeline", "playTimeline", "gosxScene3dTimelineUrl");
  var burstParticles = pres("particle-burst", "burstParticles", "gosxScene3dParticleBurstUrl");

  var tag = (m: boolean) => m ? "motion" : "pose";
  var noId = (kind: string) => Promise.reject(new Error(S3 + kind + " frame target" + noIdSfx));
  var noSupport = (kind: string) => new Error(kind + " frames unsupported");

  // Timed poses live in the optional pose-interp chunk: a preloaded chunk is
  // used synchronously; otherwise one shared load is awaited (registration
  // order on the shared promise) and load failures reject, never fall back.
  var timedPoses: any, timedPoseLoad: Promise<any> | undefined;
  var initTimed = (api: any) => timedPoses ||= api.create({ record, decode: decodePoseFrame });

  var dispatchPoseFrame = (target: any, frame: any, options?: any): Promise<any> => {
    var opts = options || {};
    if (opts.at == null) return enqueueFrame(poseQueues, false, target, frame, opts);
    try {
      if (!timedPoses) {
        if (timedPoseLoad || !window.__gosx_scene3d_pose_interpolation) {
          timedPoseLoad ||= window.__gosx_load_pose_interp().then(initTimed).finally(() => { timedPoseLoad = undefined; });
          return timedPoseLoad!.then(() => dispatchPoseFrame(target, frame, opts));
        }
        initTimed(window.__gosx_scene3d_pose_interpolation);
      }
      return Promise.resolve(timedPoses.push(target, frame, opts) || enqueueFrame(poseQueues, false, target, frame, opts));
    } catch (error) {
      return Promise.reject(error);
    }
  };

  function enqueueFrame(queues: Map<any, any>, motion: boolean, target: any, frame: any, opts: any) {
    var queueKey = key(target, opts) || target;
    if (!queueKey) return noId(tag(motion));
    return new Promise((resolve, reject) => {
      var queue = queues.get(queueKey);
      if (!queue) queues.set(queueKey, queue = { running: false, pending: null, ahead: [], stats: null, sequence: 0, progressed: 0, waitingForCommands: false });
      var partial = motion && isPartialMotionFrame(frame), decoded: any = null;
      if (motion && queue.pending && (partial || queue.pending.partial)) {
        var folded: any = null;
        if (partial && queue.pending.partial) {
          try { folded = mergePartialMotionBatches(queue.pending.decoded || decodeMotionFrame(queue.pending.frame), decodeMotionFrame(frame)); } catch { folded = null; }
        }
        if (folded) decoded = folded;
        else { queue.ahead.push(queue.pending); queue.pending = null; }
      }
      if (queue.pending) {
        opts = carryBeforeMembership(queue.pending.opts.beforeCommands, opts);
        frameStats(queue.pending.target, queue.pending.opts, motion).superseded++;
        queue.pending.resolve({ applied: false, binary: false, superseded: true });
      }
      queue.pending = motion
        ? { target, frame, opts, resolve, reject, partial, decoded }
        : { target, frame, opts, resolve, reject, sequence: ++queue.sequence };
      if (!motion && queue.waitingForCommands) {
        var rec = record(target, opts);
        if (rec && isFn(rec.handle.applyPendingPoseFrame)) {
          try {
            var progress = rec.handle.applyPendingPoseFrame(decodePoseFrame(frame));
            if (progress?.applied === true && progress.binary === true) queue.progressed = queue.pending.sequence;
          } catch {}
        }
      }
      if (!queue.running) runFrameQueue(queues, queueKey, queue, motion);
    });
  }

  function carryBeforeMembership(older: any, opts: any) {
    var newer = opts.beforeCommands, oldMembership: any = null;
    if (isArr(older)) for (var i = older.length - 1; i >= 0; i--) if (older[i]?.kind === 11) { oldMembership = older[i]; break; }
    if (oldMembership && !(isArr(newer) && newer.some((c: any) => c?.kind === 11))) {
      return { ...opts, beforeCommands: [oldMembership, ...(isArr(newer) ? newer : [])] };
    }
    return opts;
  }

  function emitFrameError(stats: any, target: any, opts: any, eventName: string, error: any) {
    stats.errors++;
    stats.lastError = String(error?.message || error);
    var rec = record(target, opts), eventTarget = rec?.mount || window;
    if (typeof CustomEvent === "function" && isFn(eventTarget?.dispatchEvent)) {
      try { eventTarget.dispatchEvent(new CustomEvent(eventName, { detail: { reason: stats.lastError } })); } catch {}
    }
  }

  function fallbackToJSON(target: any, opts: any, error: any) {
    if (!isArr(opts.fallbackCommands)) throw error;
    return dispatchCommands(target, opts.fallbackCommands, opts).then((result: any) => (
      { applied: true, binary: false, fallbackReason: String(error?.message || error), commandResult: result }
    ));
  }

  var newStats = (kind?: number) => {
    var s: any = { accepted: 0, errors: 0, lastError: "", rejected: Object.create(null) };
    if (kind) s.superseded = 0;
    if (kind! > 1) s.plannerCallsSkipped = s.fallback = 0;
    return s;
  };

  var ensureStats = (holder: any, prop: string, pose?: number) => (holder[prop] ||= newStats(pose));

  var frameReject = (stats: any, kind: string, reason: string, extra?: string) => {
    stats.rejected[reason] = (stats.rejected[reason] || 0) + 1;
    throw new Error(S3 + kind + " frame rejected: " + reason + (extra || ""));
  };

  function frameStats(target: any, opts: any, motion: boolean) {
    var queue = (motion ? motionQueues : poseQueues).get(key(target, opts) || target);
    var rec = record(target, opts), property = "__gosx" + (motion ? "Motion" : "Pose") + "FrameStats";
    if (rec && rec.handle[property]) return rec.handle[property];
    var stats = queue?.stats || newStats(motion ? 1 : 2);
    if (queue) queue.stats = stats;
    if (rec) rec.handle[property] = stats;
    return stats;
  }

  function runFrameQueue(queues: Map<any, any>, queueKey: any, queue: any, motion: boolean) {
    var job = queue.ahead?.length ? queue.ahead.shift() : queue.pending;
    if (!job) { queue.running = false; queues.delete(queueKey); return; }
    if (job === queue.pending) queue.pending = null;
    queue.running = true;
    var operation: any;
    try {
      var hasBefore = isArr(job.opts.beforeCommands);
      if (!motion) queue.waitingForCommands = hasBefore;
      var runNow = () => !motion && (queue.waitingForCommands = false, queue.progressed > job.sequence)
        ? { applied: false, binary: true, superseded: true }
        : dispatchFrameNow(job.target, job.frame, job.opts, motion, job.decoded);
      operation = hasBefore ? dispatchCommands(job.target, job.opts.beforeCommands, job.opts).then(runNow) : runNow();
    } catch (error) {
      operation = Promise.reject(error);
    }
    var next = () => runFrameQueue(queues, queueKey, queue, motion);
    Promise.resolve(operation).then((result: any) => {
      if (result?.applied && result?.binary === false) {
        var st = frameStats(job.target, job.opts, motion);
        st.fallback = (st.fallback || 0) + 1;
      }
      job.resolve(result);
      next();
    }, (error: any) => {
      emitFrameError(frameStats(job.target, job.opts, motion), job.target, job.opts, evtPfx + tag(motion) + "-frame-error", error);
      if (!motion) queue.waitingForCommands = false;
      job.reject(error);
      next();
    });
  }

  function dispatchFrameNow(target: any, frame: any, opts: any, motion: boolean, decoded?: any): Promise<any> {
    var kind = tag(motion);
    var fallback = (error: any) => motion && opts.fallbackPoseFrame
      ? dispatchFrameNow(target, opts.fallbackPoseFrame, opts, false)
      : fallbackToJSON(target, opts, error);
    var batches: any;
    try { batches = decoded || decodeInstanceFrame(frame, motion); } catch (error) { return Promise.resolve().then(() => fallback(error)); }
    return waitForCommandMount(target, opts, kind + " frame", (rec, resolve, reject, retry) => {
      frameStats(target, opts, motion);
      var fn = rec.handle[motion ? "applyMotionFrame" : "applyPoseFrame"];
      if (!isFn(fn)) return reject(noSupport(kind));
      return Promise.resolve().then(() => fn.call(rec.handle, batches))
        .then((result: any) => motion && result?.pending === true ? retry("still hydrating") : resolve(result), reject);
    }).catch(fallback);
  }

  // Binary frames only replace local pose fields. Keep two private wrapper
  // slots per committed identity so validation never mutates the wrapper or
  // matrix currently installed on any primitive. The GLB expander reads
  // public declaration fields. Skip normalization only while those fields
  // are identical scalars. Nested material inputs can mutate in place and
  // always go through the full expander. Never snapshot live instance data.
  function scalarDeclaration(batch: any) {
    var values = Object.create(null);
    for (var key of Object.keys(batch)) {
      if (key === "instances" || key.startsWith("_")) continue;
      var value = batch[key];
      if (value !== null && typeof value === "object") return null;
      values[key] = value;
    }
    return values;
  }

  function sameScalarDeclaration(batch: any, values: any) {
    if (!values) return false;
    var count = 0;
    for (var key of Object.keys(batch)) {
      if (key === "instances" || key.startsWith("_")) continue;
      if (!(key in values) || !Object.is(values[key], batch[key])) return false;
      count++;
    }
    return count === Object.keys(values).length;
  }

  // A command may replace the declaration array while keeping every
  // hydrated actor. A private pair follows the committed membership across
  // those array changes. Weak keys retire with the owning actor.
  var poseWorkspaces = new WeakMap<object, any>();

  var sceneTryRetainedBinaryInstancePoses = (state: any, batches: any[], records: any, bindings: SceneRetainedPoseBindings): boolean | null => {
    var {scopeKey: sceneRigidMembershipScopeKey, templates: sceneInstancedGLBHydrationTemplates, expand: sceneInstancedGLBMeshToModels,
      clone: sceneCloneHydrationModel, matrix: sceneModelTransformMatrix, eligible: sceneRigidInstanceHydrationEligible,
      prepare: scenePrepareRigidInstancePatch, commit: sceneCommitRigidInstancePatch, number: sceneNumber, local: localPose} = bindings;
    var mounted: any[] = mountedBatches(state);
    var memberships = records.rigidInstancesByID;
    if (!(memberships instanceof Map)) return null;
    var scope = sceneRigidMembershipScopeKey(state);
    var held: any = state._retainedBinaryPoseCache;
    if (!held || held.records !== records || held.mounted !== mounted || held.scope !== scope) {
      held = { records, mounted, scope, batches: new WeakMap(), declarations: new WeakMap() };
      state._retainedBinaryPoseCache = held;
    }
    var patches: any[] = [];
    var keys = new Set<string>();
    var seenBatches = new Set<string>();
    for (var batch of batches) {
      if (!batch || typeof batch.id !== "string" || seenBatches.has(batch.id) || !isArr(batch.instances)) return false;
      seenBatches.add(batch.id);
      var batchIndex = mounted.findIndex((c: any) => c.id === batch.id);
      var current = mounted[batchIndex];
      var ci = current?.instances;
      var drop = (): any => (held.batches.delete(current), held.declarations.delete(current), null);
      if (!current || !isArr(ci) || ci.length !== batch.instances.length) return false;
      if (!ci.length) return drop();
      if (current.parentNode || current.palette?.length) return drop();
      for (var index = 0; index < ci.length; index++) {
        if (!batch.instances[index] || ci[index].id !== batch.instances[index].id) return false;
        if (ci[index].parentMatrix) return drop();
      }
      var saved = held.declarations.get(current);
      var template = saved?.index === batchIndex && sameScalarDeclaration(current, saved.values) ? saved.template : null;
      if (!template) {
        var seed = sceneInstancedGLBMeshToModels({ ...current, instances: [ci[0]] }, batchIndex)[0];
        template = seed && sceneInstancedGLBHydrationTemplates.get(seed);
        if (!template || seed.fit) return drop();
        if (saved && saved.template !== template) held.batches.delete(current);
        // Keep the template even when the input is nested. It guards the
        // existing wrappers, but a null snapshot never skips normalization.
        held.declarations.set(current, { template, index: batchIndex, values: scalarDeclaration(current) });
      }
      var stale = (m: any) => !m || m.template !== template || m.scope !== scope || m.staged !== records.rigidInstances.get(m.key);
      var entries: any[] = held.batches.get(current);
      if (!entries) {
        entries = [];
        for (var instance of ci) {
          var fullID = current.id + "/" + instance.id;
          var membership = memberships.get(fullID);
          if (stale(membership)) return false;
          var original = membership.staged.rigidInstanceModel;
          if (!original || original.fit || sceneInstancedGLBHydrationTemplates.get(original) !== template) return false;
          if (!localPose(original)) return null;
          var workspace = poseWorkspaces.get(membership);
          if (!workspace || workspace.staged !== membership.staged ||
              workspace.fullID !== fullID || workspace.batchID !== current.id ||
              workspace.instanceID !== instance.id || workspace.models[1 - workspace.next] !== original) {
            workspace = { membership, fullID, batchID: current.id, instanceID: instance.id,
              patch: {}, staged: membership.staged, next: 0,
              models: [sceneCloneHydrationModel(original), sceneCloneHydrationModel(original)] };
            poseWorkspaces.set(membership, workspace);
          }
          entries.push(workspace);
        }
        held.batches.set(current, entries);
      }
      if (entries.length !== ci.length) return drop();
      for (var index = 0; index < entries.length; index++) {
        var entry = entries[index], membership = entry.membership, instance = ci[index];
        if (current.id !== entry.batchID || instance.id !== entry.instanceID ||
            memberships.get(entry.fullID) !== membership || membership.staged !== entry.staged || stale(membership)) {
          return drop();
        }
        if (keys.has(membership.key)) return false;
        keys.add(membership.key);
        var model = entry.models[entry.next];
        // Keep the retained model stores monomorphic in the hot per-instance loop.
        model.x = sceneNumber(instance.x, 0); model.y = sceneNumber(instance.y, 0); model.z = sceneNumber(instance.z, 0);
        model.rotationX = sceneNumber(instance.rotationX, 0); model.rotationY = sceneNumber(instance.rotationY, 0); model.rotationZ = sceneNumber(instance.rotationZ, 0);
        model.scaleX = sceneNumber(instance.scaleX, 1); model.scaleY = sceneNumber(instance.scaleY, 1); model.scaleZ = sceneNumber(instance.scaleZ, 1);
        var pose = model._crowdPose || (model._crowdPose = {});
        pose.animation = instance.animation || ""; pose.animationTime = instance.animationTime || 0; pose.animationLoop = instance.animationLoop === true;
        var matrix = sceneModelTransformMatrix(model);
        if (!sceneRigidInstanceHydrationEligible(model, matrix)) return false;
        var patch = scenePrepareRigidInstancePatch(state, membership.staged, model, matrix, entry.patch);
        if (!patch) return false;
        entry.patch = patch;
        patches.push(entry);
      }
    }
    for (var entry of patches) {
      var patch = entry.patch;
      sceneCommitRigidInstancePatch(patch);
      for (var object of patch.staged.objects) if (object._crowdMotion) delete object._crowdMotion;
      patch.staged._poseRevision = patch.poseRevision + 1;
      entry.next = 1 - entry.next;
    }
    return true;
  };


  var assertBatchOrder = (current: any, batch: any, reject: (r: string) => void) => {
    if (!current || !isArr(batch.instances) || current.instances.length !== batch.instances.length) reject("membership-changed");
    for (var index = 0; index < batch.instances.length; index++) {
      if (current.instances[index].id !== batch.instances[index].id) reject("membership-order-changed");
    }
  };

  var applyMountedPoseFrame = (state: any, batches: any, updateRigidPoses: any, scheduleRender: any, handle: any) => {
    var stats = ensureStats(handle, "__gosxPoseFrameStats", 2);
    var reject = (reason: string) => frameReject(stats, "pose", reason);
    if (!isArr(batches)) reject("invalid-frame");
    var pending = Boolean(state._modelHydrationPromise || state._modelHydrationUncommitted);
    if (!state._hydratedModelRecords) {
      if (pending) return MOTION_FRAME_PENDING;
      reject("renderer-not-ready");
    }
    var mounted = mountedBatches(state);
    var targets: any[] = [];
    var selected = pending ? [] : batches;
    for (var batch of batches) {
      var current = mounted.find((c: any) => c.id === batch.id);
      if (!isArr(batch.instances)) reject("membership-changed");
      if (pending) {
        if (!current) continue;
        var instances = [], poses = [], byId = new Map();
        for (var committed of current.instances) { var cid = committed.id; if (!byId.has(cid)) byId.set(cid, committed); }
        for (var pose of batch.instances) {
          var instance = byId.get(pose.id);
          if (!instance) continue;
          instances.push(instance);
          poses.push(pose);
        }
        if (poses.length) {
          targets.push({ instances });
          selected.push({ id: batch.id, instances: poses });
        }
      } else {
        assertBatchOrder(current, batch, reject);
        targets.push(current);
      }
    }
    batches = selected;
    // Reuse one flat rollback buffer across frames. No per-instance maps,
    // patch objects, or snapshot arrays are created on the accepted path.
    var previous = handle.__gosxPosePrevious || (handle.__gosxPosePrevious = []);
    var swap = (write: boolean) => {
      for (var off = 0, b = 0; b < batches.length; b++) {
        for (var i = 0, bi = batches[b].instances, ti = targets[b].instances; i < bi.length; i++) {
          var inst = ti[i], p = bi[i];
          // Save into the reusable rollback buffer. Fixed property writes
          // keep the accepted path out of the generic keyed store loop.
          if (!write) {
            for (var f of poseFields) inst[f] = previous[off++];
            continue;
          }
          previous[off++] = inst.x; previous[off++] = inst.y; previous[off++] = inst.z;
          previous[off++] = inst.rotationX; previous[off++] = inst.rotationY; previous[off++] = inst.rotationZ;
          previous[off++] = inst.scaleX; previous[off++] = inst.scaleY; previous[off++] = inst.scaleZ;
          previous[off++] = inst.animation; previous[off++] = inst.animationTime; previous[off++] = inst.animationLoop;
          inst.x = p.x; inst.y = p.y; inst.z = p.z;
          inst.rotationX = p.rotationX; inst.rotationY = p.rotationY; inst.rotationZ = p.rotationZ;
          inst.scaleX = p.scaleX; inst.scaleY = p.scaleY; inst.scaleZ = p.scaleZ;
          inst.animation = p.animation; inst.animationTime = p.animationTime; inst.animationLoop = p.animationLoop;
        }
      }
      return off;
    };
    previous.length = swap(true);
    try {
      if (updateRigidPoses(state, null, batches)) {
        stats.accepted++;
        stats.plannerCallsSkipped++;
        scheduleRender("pose-frame");
        return { applied: true, binary: true };
      }
    } catch {}
    swap(false);
    reject("retained-pose-unavailable");
  }

  // Sampled clip frames (GSP4) pose skinned models from exact clip times. A
  // frame is complete state for the models it names, so there is no queue and
  // no supersession: frames apply in dispatch order and the last one wins.
  //
  // createClipDecoder returns a decode(input) function that validates the whole
  // frame before anything reaches a model. Its result (the models array, each
  // model and each layer object) is REUSED by the next call to the same
  // decoder, so a caller must consume it before decoding again. Strings are
  // interned by byte content, so steady-state decoding allocates nothing.
  var createClipDecoder = () => {
    var strings: any[] = [];
    var names: string[] = [];
    var models: any[] = [];
    var pools: any[][] = [];
    return (input: any) => {
      rOpen(input, "Scene3D clip");
      var bytes = rb;
      if (!magic(rb, 52)) errT("unsupported version");
      ro = 4;
      var nameCount = rU16();
      for (var n = 0; n < nameCount; n++) names[n] = rStr(strings);
      var count = rU16();
      for (var i = 0; i < count; i++) {
        var model = models[i] || (models[i] = { id: "", layers: [] });
        var pool = pools[i] || (pools[i] = []);
        var modelID = rStr(strings);
        for (var d = 0; d < i; d++) if (models[d].id === modelID) errT("duplicate");
        model.id = modelID;
        rNeed(1);
        var layerCount = rb[ro++];
        if (layerCount > 4) errR("too many layers");
        for (var j = 0; j < layerCount; j++) {
          // One bounds check per 11-byte layer. The floats are read inline: a
          // helper that returns a double would box it into a heap number.
          rNeed(11);
          var ref = rb[ro] | (rb[ro + 1] << 8);
          ro += 2;
          var layer = pool[j] || (pool[j] = { name: "", index: 0, time: 0, weight: 0, loop: false });
          if (ref & 0x8000) { layer.index = ref & 0x7fff; layer.name = ""; }
          else if (ref < nameCount) { layer.index = 0; layer.name = names[ref]; }
          else errR("unknown clip");
          layer.time = gf(rdv, rb.byteOffset + ro); ro += 4;
          layer.weight = gf(rdv, rb.byteOffset + ro); ro += 4;
          if (!Number.isFinite(layer.time) || !Number.isFinite(layer.weight)) errT("non-finite value");
          if (layer.time < 0 || layer.weight < 0) errR("negative value");
          if (rb[ro] > 1) errT("invalid flags");
          layer.loop = rb[ro] === 1;
          ro++;
          model.layers[j] = layer;
        }
        model.layers.length = layerCount;
      }
      models.length = count;
      if (ro !== bytes.length) errR("trailing data");
      return models;
    };
  };

  // decodeClipFrame decodes into fresh storage that the caller owns.
  var decodeClipFrame = (input: any) => createClipDecoder()(input);

  var dispatchClipFrame = (target: any, frame: any, options?: any) => {
    var opts = options || {};
    if (!key(target, opts) && !target) return noId("clip");
    var fail = (error: any) => {
      var rec = record(target, opts);
      emitFrameError(rec ? ensureStats(rec.handle, "__gosxClipFrameStats") : newStats(), target, opts, evtPfx + "clip-frame-error", error);
      return error;
    };
    var rec = record(target, opts);
    if (rec && isFn(rec.handle.applyClipFrame)) {
      try {
        return Promise.resolve(rec.handle.applyClipFrame((rec.handle.__gosxClipDecoder ||= createClipDecoder())(frame)));
      } catch (error) {
        return Promise.reject(fail(error));
      }
    }
    var models: any;
    try { models = decodeClipFrame(frame); } catch (error) { return Promise.reject(error); }
    return waitForCommandMount(target, opts, "clip frame", (rec, resolve, reject) => {
      if (!isFn(rec.handle.applyClipFrame)) return reject(noSupport("clip"));
      try { resolve(rec.handle.applyClipFrame(models)); } catch (error) { reject(error); }
    }).catch((error) => { throw fail(error); });
  }

  var CLIP_FRAME_RESULTS = [{ applied: true, binary: true, pending: false }, { applied: true, binary: true, pending: true }];

  // patchModel, when the mount passes it, is the mount's live transform patch
  // (state, record, {x, y, z, rotationY}). The animation graph chunk uses it
  // to move a model to the root a frame carries.
  var applyMountedClipFrame = (state: any, models: any, animationApi: any, applyPose: any, scheduleRender: any, handle: any, patchModel?: any) => {
    var stats = ensureStats(handle, "__gosxClipFrameStats");
    // The animation chunk loads with the first skinned model. Without it no
    // model can be sampled yet, which is the same as a renderer that is not ready.
    var result = animationApi?.applyClipFrame ? animationApi.applyClipFrame(state, models, applyPose, patchModel) : { applied: false, reason: "renderer-not-ready" };
    if (!result || result.applied !== true) {
      var reason = String(result && result.reason || "invalid-frame");
      frameReject(stats, "clip", reason, result?.id ? " (" + result.id + ")" : "");
    }
    stats.accepted++;
    if (!result.pending) scheduleRender("clip-frame");
    return CLIP_FRAME_RESULTS[result.pending ? 1 : 0];
  }

  // GPU-driven crowd motion retains its own queues and mount validation.
  var motionQueues = new Map();
  var MOTION_FRAME_PENDING = { applied: false, binary: true, pending: true };

  function decodeMotionFrame(input: any) { return decodeInstanceFrame(input, true); }

  // A GSP5 frame carries only the instances that changed. Superseding one
  // with a newer frame would lose the older frame's movers, so the motion
  // queue merges partial frames and never drops one for a full frame.
  //
  function isPartialMotionFrame(frame: any) {
    var bytes = frame instanceof ArrayBuffer ? new Uint8Array(frame, 0, Math.min(4, frame.byteLength)) : frame;
    return bytes instanceof Uint8Array && bytes.length >= 4 && magic(bytes, 53);
  }

  // mergePartialMotionBatches folds the changes of a newer partial frame over
  // an older one: per batch and slot the newer entry wins. A batch whose size
  // changed between the two frames is replaced whole by the newer entry, since
  // its older slots refer to a membership that no longer exists.
  //
  function mergePartialMotionBatches(older: any, newer: any) {
    var merged = new Map();
    for (var group of [older, newer]) {
      for (var batch of group) {
        var entry = merged.get(batch.id);
        if (!entry || entry.size !== batch.size) {
          entry = { id: batch.id, partial: true, size: batch.size, slots: new Map() };
          merged.set(batch.id, entry);
        }
        for (var instance of batch.instances) entry.slots.set(instance.slot, instance);
      }
    }
    return [...merged.values()].map(e => ({
      id: e.id, partial: true, size: e.size,
      instances: [...e.slots.entries()].sort((a: any, b: any) => a[0] - b[0]).map((s: any) => s[1])
    }));
  }

  var dispatchMotionFrame = (target: any, frame: any, options?: any) =>
    enqueueFrame(motionQueues, true, target, frame, options || {});

  var applyMountedMotionFrame = (state: any, batches: any, updateRigidMotion: any, scheduleRender: any, handle: any) => {
    var stats = ensureStats(handle, "__gosxMotionFrameStats", 1);
    var reject = (reason: string) => frameReject(stats, "motion", reason);
    if (!isArr(batches)) reject("invalid-frame");
    if (state._modelHydrationPromise || !state._hydratedModelRecords) {
      if (state._modelHydrationPromise || state._modelHydrationUncommitted && !state._modelHydrationFailed) return MOTION_FRAME_PENDING;
      reject("renderer-not-ready");
    }
    var mounted = mountedBatches(state);
    for (var batch of batches) {
      var current = mounted.find((c: any) => c.id === batch.id);
      if (batch && batch.partial === true) {
        // A partial batch names agents by slot. Its size must equal the
        // mounted instance count; a frame built before a membership change
        // would otherwise move the wrong agents. Slots become the mounted IDs
        // so the writer below handles partial and full frames alike.
        if (!current || !isArr(batch.instances) || current.instances.length !== batch.size) reject("membership-changed");
        for (var slotted of batch.instances) slotted.id = current.instances[slotted.slot].id || ("instance-" + slotted.slot);
        continue;
      }
      assertBatchOrder(current, batch, reject);
    }
    try {
      if (updateRigidMotion(state, batches)) {
        stats.accepted++;
        scheduleRender("motion-frame");
        return { applied: true, binary: true };
      }
    } catch {}
    reject("retained-motion-unavailable");
  }

  var decodeCommandRing = (s: any, fn: any, a?: number, c?: number): number => {
    var ab = s?.buffer || s, o = (a ?? s?.byteOffset) >>> 0, l = (c ?? s?.byteLength) >>> 0;
    if (!ab || l < 64 || o + l > ab.byteLength) return -1;
    var dv = new DataView(ab, o, l), cap = gu(dv, 8), st = gu(dv, 12), m = cap * 2,
      sab = typeof SharedArrayBuffer < "u" && ab instanceof SharedArrayBuffer && !(o & 3) ? new Uint32Array(ab, o, 6) : null,
      L = (x: number) => sab ? Atomics.load(sab, x) : gu(dv, x * 4),
      h = L(4), tl = L(5), v = (h - tl + m) % m, j = 0, q: number;
    if (!isFn(fn) || gu(dv, 0) !== 0x52585347 || gu(dv, 4) !== 1 || !cap || st < 4 || 64 + cap * st * 4 > l || h >= m || tl >= m || v > cap) return -1;
    try {
      for (; j < v && fn(gu(dv, q = 64 + tl % cap * st * 4), gu(dv, q + 4), gu(dv, q + 8), gu(dv, q + 12), dv, q + 16, st - 4) !== false; j++, tl = (tl + 1) % m);
    } finally {
      sab ? Atomics.store(sab, 5, tl) : dv.setUint32(20, tl, true);
    }
    return j;
  };

  var applyCommandRing = (t: any, s: any, o?: any): any => {
    var h: any = record(t, o, 1)?.handle, fn = o?.onRecord || h?.applyRingCommand, cmds: any[] | null = null, n: number;
    if (!isFn(fn) && isFn(h?.applyCommands)) {
      cmds = [];
      fn = (op: number, id: number, a0: number, a1: number, dv: DataView, po: number, wc: number) => {
        var d: any = {}, k = 0, r: number[] = [], trs = op === 1 && a0 === 1 && wc >= 9,
          m = trs ? 0 : op === 1 && !a0 && wc >= 16 ? 16 : op === 3 ? Math.min(a1, wc) : -1;
        if (m < 0 && op !== 2) return false;
        if (trs) readFields(poseTransformFields, d, (i) => gf(dv, po + i * 4));
        else {
          for (; k < m; k++) r[k] = gf(dv, po + k * 4);
          d = op === 1 ? { parentMatrix: r } : op === 2 ? { visible: Boolean(a0 & 1) } : { slot: a0, values: r };
        }
        cmds!.push({ kind: op === 1 ? 2 : 3, objectId: String(id), data: d });
      };
    }
    n = isFn(fn) ? decodeCommandRing(s, fn.bind(h), o?.byteOffset, o?.byteLength) : -1;
    if (n < 0) return (s = o?.fallbackCommands || isArr(s) && s) ? dispatchCommands(t, s, o) : -1;
    o = () => (cmds?.length && h.applyCommands(cmds), n);
    var res = commandQueues.get(h) ? chainCmd(h, o) : o();
    // The ring is already decoded and its consumer tail advanced above,
    // synchronously. Expose that consumption on a queued (promise) result so
    // a synchronous caller can sync its tail now and observe completion later.
    if (res && (typeof res === "object" || typeof res === "function")) { res.binary = true; res.count = n; }
    return res;
  };

  var applyCommandScripts = (root: any) => {
    if (!isFn(root?.querySelectorAll) || !window.__gosx?.engines) return;
    for (var t of root.querySelectorAll(selector)) {
      var commands: any;
      try {
        commands = JSON.parse(t.textContent || "[]");
      } catch (err) {
        console.warn("[gosx] scene command payload parse failed:", err);
        continue;
      }
      if (isArr(commands) && commands.length) {
        window.__gosx.engines.forEach((rec: any) => {
          if (rec?.component === "GoSXScene3D" && isFn(rec.handle?.applyCommands)) rec.handle.applyCommands(commands);
        });
      }
    }
  }


  window.__gosx_scene3d_command_bridge = {
    dispatchCommands, live, getCamera, oceanWater, setCamera, setOrbit, whenReady,
    setAnimationClock, playTimeline, burstParticles, dispatchPoseFrame, decodePoseFrame,
    applyMountedPoseFrame, tryRetainedBinaryInstancePoses: sceneTryRetainedBinaryInstancePoses,
    dispatchClipFrame, decodeClipFrame, createClipDecoder, applyMountedClipFrame,
    dispatchMotionFrame, decodeMotionFrame, applyMountedMotionFrame, decodeCommandRing,
    applyCommandRing, applyCommandScripts,
  };
})();
