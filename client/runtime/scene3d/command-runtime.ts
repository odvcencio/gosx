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
  var poseFields = poseTransformFields.concat(["animation", "animationTime", "animationLoop"]);
  var prefixFields = (prefix: string) => poseTransformFields.map(f => prefix + f[0].toUpperCase() + f.slice(1));
  var motionPrevFields = prefixFields("prev");
  var motionNextFields = prefixFields("next");
  var utf8FatalDecoder: any;
  var utf8 = () => utf8FatalDecoder ||= new TextDecoder("utf-8", { fatal: true });
  var poseQueues = new Map();
  const commandQueues = new WeakMap<object, Promise<any>>();
  var isFn = (v: any) => typeof v === "function";
  var errT = (m: string): never => { throw new TypeError(m); };
  var errR = (m: string): never => { throw new RangeError(m); };
  var abortErr = () => new DOMException("Scene3D canceled", "AbortError");
  var magic = (b: Uint8Array, v: number) => b[0] === 71 && b[1] === 83 && b[2] === 80 && b[3] === v;
  var addUnique = (s: Set<any>, v: string, w: string) => { if (s.has(v)) errT("duplicate " + w); s.add(v); };
  var toBytes = (input: any, kind: string): Uint8Array => {
    var b = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
    return b instanceof Uint8Array ? b : errT(kind + " must be ArrayBuffer/Uint8Array");
  };
  var readFields = (fields: string[], obj: any, fn: () => number) => {
    for (var q = 0; q < 9; q++) obj[fields[q]] = fn();
  };

  function key(t, o) {
    return (typeof o?.engineID === "string" && o.engineID.trim()) || (typeof t === "string" ? t.trim() : typeof t?.id === "string" && t.id.trim() || "");
  }

  function ready(handle) {
    return Boolean(handle && handle.__gosxScene3DCommandReady === true && isFn(handle.applyCommands));
  }

  // GSP2, GSP3 and GSP5 share strict framing, IDs and scalar validation. Format
  // fields remain separate, and nothing reaches the renderer until decoding ends.
  // GSP5 is the partial motion frame: a motion frame whose instances are named
  // by slot (their position in the mounted batch) instead of by ID, and which
  // lists only the instances that changed.
  function decodeInstanceFrame(input: any, motion: boolean) {
    var kind = "Scene3D " + (motion ? "motion" : "pose");
    var bytes = toBytes(input, kind);
    var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var decoder = utf8();
    var offset = 0;
    function need(size: number) {
      if (size > view.byteLength - offset) errR("truncated data");
    }
    function u16() { need(2); var value = view.getUint16(offset, true); offset += 2; return value; }
    function id() {
      var length = u16();
      if (!length) errT("empty ID");
      need(length);
      var value = decoder.decode(bytes.subarray(offset, offset + length));
      offset += length;
      return value;
    }
    function number() {
      need(4);
      var value = view.getFloat32(offset, true);
      offset += 4;
      if (!Number.isFinite(value)) errT("non-finite value");
      return value;
    }
    need(6);
    var version = view.getUint8(3);
    var partial = motion && version === 53;
    if (!(magic(bytes, motion ? 51 : 50) || partial)) {
      errT("unsupported " + kind + " version");
    }
    offset = 4;
    var clipCount = u16();
    var clips = [""];
    var clipIDs = new Set();
    for (var c = 0; c < clipCount; c++) {
      var clip = id();
      addUnique(clipIDs, clip, "clip");
      clips.push(clip);
    }
    var count = u16();
    var batches = [];
    var batchIDs = new Set();
    for (var i = 0; i < count; i++) {
      var batchID = id();
      addUnique(batchIDs, batchID, kind + " batch ID");
      var batchSize = partial ? u16() : 0;
      var instanceCount = u16();
      if (partial && instanceCount > batchSize) errR("more instances than batch");
      var instances = [];
      var instanceIDs = new Set();
      var lastSlot = -1;
      for (var j = 0; j < instanceCount; j++) {
        var instance: any;
        if (partial) {
          var slot = u16();
          if (slot <= lastSlot) errR("slots must ascend strictly");
          if (slot >= batchSize) errR("slot outside its batch");
          lastSlot = slot;
          instance = { slot: slot };
        } else {
          var instanceID = id();
          addUnique(instanceIDs, instanceID, kind + " instance ID");
          instance = { id: instanceID };
        }
        if (motion) {
          readFields(motionPrevFields, instance, number);
          instance.tPrev = number();
          readFields(motionNextFields, instance, number);
          instance.tNext = number();
          if (!(instance.tNext > instance.tPrev)) errR("requires tNext after tPrev");
        } else {
          readFields(poseTransformFields, instance, number);
          instance.animationTime = number();
          if (instance.animationTime < 0) errT("negative anim time");
        }
        var clipIndex = u16();
        if (clipIndex >= clips.length) errR("unknown clip");
        instance.animation = clips[clipIndex];
        if (motion) instance.clipStartTime = number();
        need(1);
        var loop = view.getUint8(offset++);
        if (loop > 1) errT("invalid loop");
        instance.animationLoop = loop === 1;
        if (motion) instance.playbackRate = number();
        instances.push(instance);
      }
      batches.push(partial ? { id: batchID, partial: true, size: batchSize, instances: instances } : { id: batchID, instances: instances });
    }
    if (offset !== view.byteLength) errR("trailing data");
    return batches;
  }

  function decodePoseFrame(input) { return decodeInstanceFrame(input, false); }

  function record(target, options, ring?) {
    var ok = (h: any) => ready(h) || ring && isFn(h?.applyRingCommand);
    if (ok(target)) return { handle: target, mount: null };
    if (target && ok(target.__gosxScene3DHandle)) return { handle: target.__gosxScene3DHandle, mount: target };
    var id = key(target, options || {});
    /* @ts-expect-error TS2339 -- this object literal grows fields after construction; TypeScript does not apply evolving-object inference to .ts files (only to checkJs .js files) */ var mount = id && document && isFn(document.getElementById) ? document.getElementById(id) : null;
    if (mount && ok(mount.__gosxScene3DHandle)) return { handle: mount.__gosxScene3DHandle, mount: mount };
    var engine = id && isFn(window.__gosx?.engines?.get) ? window.__gosx.engines.get(id) : null;
    return engine && ok(engine.handle) ? { handle: engine.handle, mount: engine.mount || mount || null } : null;
  }

  function setAttr(mount, name, value) {
    if (mount && isFn(mount.setAttribute)) mount.setAttribute("data-gosx-scene3d-command-" + name, String(value));
  }

  function aborted(opts: any) {
    if (opts?.signal?.aborted) throw abortErr();
  }

  function apply(rec, commands, rev, opts) {
    // Asset fetch latency must not reorder mutations. A failed transaction
    // rejects its caller while leaving the mounted scene and queue healthy.
    const previous = commandQueues.get(rec.handle);
    const run = async () => {
      aborted(opts);
      const assets = window.__gosx_scene3d_assets;
      const referenced = commands.some((c: any) => c?.data?.props?.verticesURL && !c.data.props.vertices);
      if (!assets && referenced) throw new Error("resolver is unavailable");
      const resolved = assets && referenced ? await assets.resolveCommands(commands) : commands;
      aborted(opts);
      if (rec.mount && !ready(rec.mount.__gosxScene3DHandle)) throw new Error("mount disposed");
      if (rec.mount && rec.mount.__gosxScene3DHandle !== rec.handle) throw new Error("mount replaced");
      setAttr(rec.mount, "revision", rev);
      await rec.handle.applyCommands(resolved);
      setAttr(rec.mount, "applied-revision", rev);
      return { revision: rev, applied: true };
    };
    const operation = previous ? previous.catch(() => {}).then(run) : run();
    commandQueues.set(rec.handle, operation);
    const done = () => { if (commandQueues.get(rec.handle) === operation) commandQueues.delete(rec.handle); };
    operation.then(done, done);
    return operation;
  }

  // Commands, frames and presentation share readiness and cancellation. A mount
  // can exist and still be unable to take the operation (its models are
  // hydrating): apply calls retry(why) to try again, until the call's deadline.
  function waitForCommandMount(target: any, opts: any, format: string, apply: (rec: any, resolve: (value: any) => void, reject: (error: unknown) => void, retry: (why: string) => void) => unknown) {
    var id = key(target, opts);
    var deadline = opts.timeoutMS === 0 ? Infinity : Date.now() + Math.max(0, Math.floor(Number(opts.timeoutMS) || 10000));
    return new Promise<any>(function(resolve, reject) {
      let timer: any = null, settled = false;
      const finish = (handler: any, value: any) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        opts.signal?.removeEventListener("abort", cancel);
        handler(value);
      };
      const notReady = (why?: string) => new Error("Scene3D " + format + " target did not become ready" + (id ? ": " + id : "") + (why ? " (" + why + ")" : ""));
      const cancel = () => finish(reject, abortErr());
      const retry = (why: string) => {
        if (settled) return;
        if (Date.now() >= deadline) return finish(reject, notReady(why));
        timer = setTimeout(poll, 16);
      };
      opts.signal?.addEventListener("abort", cancel, { once: true });
      function poll() {
        if (opts.signal?.aborted) return cancel();
        var rec = record(target, opts);
        const mount = typeof target === "object" && target ? target : (id ? document.getElementById(id) : null);
        if (mount?.getAttribute?.("data-gosx-scene3d-renderer") === "unsupported" || mount?.querySelector?.("[data-gosx-engine-unsupported]")) {
          return finish(reject, new Error("renderer unavailable"));
        }
        if (rec) {
          try { return apply(rec, value => finish(resolve, value), error => finish(reject, error), retry); }
          catch (error) { return finish(reject, error); }
        }
        if (!id) return finish(reject, new Error("Scene3D " + format + " target is not ready and has no stable id"));
        if (Date.now() >= deadline) return finish(reject, notReady());
        timer = setTimeout(poll, 16);
      }
      poll();
    });
  }

  function getCamera(target: any) {
    const rec = record(target, {});
    return rec && isFn(rec.handle.getCamera) ? rec.handle.getCamera() : null;
  }

  // oceanWater makes (once) and returns the Float64Array a host reads the drawn water's frame from (Scene3D.OceanWater); sink, when given, is
  // added to the mount's sinks and called with it after every drawn frame; with stop it is removed again. recordOceanWater (mount-backend.ts) fills it. A handle given without its mount has none.
  function oceanWater(target: any, sink?: any, stop?: boolean) {
    const mount: any = record(target, {})?.mount;
    if (!mount) return null;
    if (!mount.__gosxOceanWater) mount.__gosxOceanWater = new Float64Array(340);
    if (sink) { const sinks = mount.__gosxOceanWaterSinks || (mount.__gosxOceanWaterSinks = new Set()); if (stop) { sinks.delete(sink); if (!sinks.size) mount.__gosxOceanWater[10] = 0; } else sinks.add(sink); } // the last sink gone: no host is left to ask
    return mount.__gosxOceanWater;
  }

  function whenReady(target: any, opts: any = {}) {
    return waitForCommandMount(target, { timeoutMS: 0, ...opts }, "readiness", (_rec, resolve) => resolve(true));
  }

  function mountSetter(format: string, method: string) {
    return (target: any, value: any, opts: any = {}) => waitForCommandMount(target, opts, format, (rec, resolve, reject) => {
      aborted(opts);
      if (!isFn(rec.handle[method])) return reject(new Error(format + " unavailable"));
      rec.handle[method](value);
      resolve(true);
    });
  }
  var setCamera = mountSetter("camera", "setCamera");
  var setOrbit = mountSetter("orbit", "setOrbit");
  var setAnimationClock = mountSetter("animation clock", "setAnimationClock");

  function dispatchCommands(target, commands, options) {
    if (!Array.isArray(commands)) return Promise.reject(new TypeError("commands must be array"));
    var opts = options || {};
    var rev = ++revision;
    return waitForCommandMount(target, opts, "command", function(rec, resolve, reject) {
      return apply(rec, commands, rev, opts).then(resolve, reject);
    });
  }

  function live(target: any, eventName: any, data: any, options: any) {
    if (typeof eventName !== "string" || !eventName.trim()) return Promise.reject(new TypeError("live event name required"));
    var opts = options || {};
    return waitForCommandMount(target, opts, "live event", function(rec, resolve, reject) {
      aborted(opts);
      if (!isFn(rec.handle.applyLive)) return reject(new Error("live events unavailable"));
      return Promise.resolve(rec.handle.applyLive(eventName, data)).then(resolve, reject);
    });
  }

  // One adapter per handle, shared by optional presentation features. Lower
  // orders run first, regardless of the order in which chunks were loaded.
  const commandHooks = new WeakMap<object, any>();
  function addCommandHook(mount: any, handle: any, name: string, order: number,
    beforeCommands: (commands: any[]) => void, dispose: () => void, alive: () => boolean) {
    let rec = commandHooks.get(handle);
    if (!rec) {
      const apply = handle.applyCommands, teardown = handle.dispose;
      rec = { hooks: new Map(), ordered: [], observer: null };
      const close = () => {
        if (!commandHooks.delete(handle)) return;
        rec.observer?.disconnect();
        if (handle.applyCommands === rec.commands) handle.applyCommands = apply;
        if (handle.dispose === rec.dispose) handle.dispose = teardown;
        const hooks = rec.ordered;
        rec.hooks.clear(); rec.ordered = [];
        let failure;
        for (const hook of hooks) {
          try { hook.dispose(); } catch (error) { failure ??= error; }
        }
        if (failure) throw failure;
      };
      rec.commands = handle.applyCommands = function(commands: any[]) {
        for (const hook of rec.ordered) hook.beforeCommands(commands);
        return apply.call(handle, commands);
      };
      rec.dispose = handle.dispose = function() { try { close(); } finally { teardown?.apply(handle, arguments); } };
      rec.apply = (commands: any[]) => apply.call(handle, commands);
      if (typeof MutationObserver !== 'undefined') {
        rec.observer = new MutationObserver(() => { if (!alive() || !mount.isConnected) close(); });
        rec.observer.observe(mount, { attributes: true, attributeFilter: ['data-gosx-scene3d-command-ready'] });
        if (mount.parentNode) rec.observer.observe(mount.parentNode, { childList: true });
      }
      commandHooks.set(handle, rec);
    }
    rec.hooks.set(name, { order, beforeCommands, dispose });
    rec.ordered = [...rec.hooks.values()].sort((a: any, b: any) => a.order - b.order);
    return rec.apply;
  }
  (window.__gosx_scene3d_api ||= {}).addCommandHook = addCommandHook;

  async function playPresentation(target: any, plan: any, opts: any, kind: string, method: string, datasetKey: string) {
    opts ||= {};
    const rec = record(target, opts) || await waitForCommandMount(target, opts, kind, (rec, resolve) => resolve(rec));
    if (!rec.mount && isFn(rec.handle[method])) return Promise.resolve().then(() => rec.handle[method](plan));
    const mount = rec.mount || Array.from(document.querySelectorAll('[data-gosx-scene3d-command-ready]')).find((el: any) => el.__gosxScene3DHandle === rec.handle);
    if (!mount) throw new Error(kind + " mount unavailable");
    const api = await (window.__gosx_scene3d_api ||= {}).loadPresentation(kind, datasetKey);
    if (api.load) await api.load();
    return api.attach(plan, mount, rec.handle, () => mount.__gosxScene3DHandle === rec.handle);
  }

  var pres = (k: string, m: string, d: string) => (t: any, p: any, o: any) => playPresentation(t, p, o, k, m, d);
  var playTimeline = pres("timeline", "playTimeline", "gosxScene3dTimelineUrl");
  var burstParticles = pres("particle-burst", "burstParticles", "gosxScene3dParticleBurstUrl");

  var tag = (m: boolean) => m ? "motion" : "pose";
  var noId = (kind: string) => Promise.reject(new Error("Scene3D " + kind + " frame target has no stable id"));
  var noSupport = (kind: string) => new Error(kind + " frames unsupported");

  function dispatchPoseFrame(target, frame, options) {
    var opts = options || {};
    // Timed frames (options.at, options.step) are interpolated by pose-interp.ts
    // once the mount takes commands; until then they queue like any frame.
    if (opts.at != null && timedPoses) {
      try {
        var timed = timedPoses.push(target, frame, opts);
        if (timed) return Promise.resolve(timed);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    return enqueueFrame(poseQueues, false, target, frame, opts);
  }

  function enqueueFrame(queues: Map<any, any>, motion: boolean, target: any, frame: any, opts: any) {
    var queueKey = key(target, opts) || target;
    if (!queueKey) return noId(tag(motion));
    return new Promise(function(resolve, reject) {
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
    if (Array.isArray(older)) for (var i = older.length - 1; i >= 0; i--) if (older[i]?.kind === 11) { oldMembership = older[i]; break; }
    if (oldMembership && !(Array.isArray(newer) && newer.some((c: any) => c?.kind === 11))) {
      return { ...opts, beforeCommands: [oldMembership, ...(Array.isArray(newer) ? newer : [])] };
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
    if (!Array.isArray(opts.fallbackCommands)) throw error;
    return dispatchCommands(target, opts.fallbackCommands, opts).then((result: any) => (
      { applied: true, binary: false, fallbackReason: String(error?.message || error), commandResult: result }
    ));
  }

  function newStats(kind?: number) {
    var s: any = { accepted: 0, errors: 0, lastError: "", rejected: Object.create(null) };
    if (kind) s.superseded = 0;
    if (kind && kind > 1) s.plannerCallsSkipped = s.fallback = 0;
    return s;
  }

  function ensureStats(holder: any, prop: string, pose?: number) {
    return (holder[prop] ||= newStats(pose));
  }

  function frameReject(stats: any, kind: string, reason: string, extra?: string) {
    stats.rejected[reason] = (stats.rejected[reason] || 0) + 1;
    throw new Error("Scene3D " + kind + " frame rejected: " + reason + (extra || ""));
  }

  function frameStats(target: any, opts: any, motion: boolean) {
    const queue = (motion ? motionQueues : poseQueues).get(key(target, opts) || target);
    const rec = record(target, opts), property = "__gosx" + (motion ? "Motion" : "Pose") + "FrameStats";
    if (rec && rec.handle[property]) return rec.handle[property];
    const stats = queue?.stats || newStats(motion ? 1 : 2);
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
      var hasBefore = Array.isArray(job.opts.beforeCommands);
      if (!motion) queue.waitingForCommands = hasBefore;
      var runNow = () => {
        if (!motion) {
          queue.waitingForCommands = false;
          if (queue.progressed > job.sequence) return { applied: false, binary: true, superseded: true };
          return dispatchFrameNow(job.target, job.frame, job.opts, false);
        }
        return dispatchFrameNow(job.target, job.frame, job.opts, true, job.decoded);
      };
      operation = hasBefore ? dispatchCommands(job.target, job.opts.beforeCommands, job.opts).then(runNow) : runNow();
    } catch (error) {
      operation = Promise.reject(error);
    }
    Promise.resolve(operation).then(function(result: any) {
      if (result?.applied && result?.binary === false) {
        var st = frameStats(job.target, job.opts, motion);
        st.fallback = (st.fallback || 0) + 1;
      }
      job.resolve(result);
      runFrameQueue(queues, queueKey, queue, motion);
    }, function(error: any) {
      emitFrameError(frameStats(job.target, job.opts, motion), job.target, job.opts, "gosx:scene3d:" + tag(motion) + "-frame-error", error);
      if (!motion) queue.waitingForCommands = false;
      job.reject(error);
      runFrameQueue(queues, queueKey, queue, motion);
    });
  }

  function dispatchFrameNow(target: any, frame: any, opts: any, motion: boolean, decoded?: any): Promise<any> {
    var kind = tag(motion);
    var fallback = (error: any) => motion && opts.fallbackPoseFrame
      ? dispatchFrameNow(target, opts.fallbackPoseFrame, opts, false)
      : fallbackToJSON(target, opts, error);
    var batches: any;
    try { batches = decoded || decodeInstanceFrame(frame, motion); } catch (error) { return Promise.resolve().then(() => fallback(error)); }
    return waitForCommandMount(target, opts, kind + " frame", function(rec, resolve, reject, retry) {
      frameStats(target, opts, motion);
      var fn = rec.handle[motion ? "applyMotionFrame" : "applyPoseFrame"];
      if (!isFn(fn)) return reject(noSupport(kind));
      return Promise.resolve().then(() => fn.call(rec.handle, batches))
        .then((result: any) => motion && result?.pending === true ? retry("still hydrating") : resolve(result), reject);
    }).catch(fallback);
  }

  // Binary frames only replace local pose fields. Keep two private wrapper
  // slots per committed identity so validation never mutates the wrapper or
  // matrix currently installed on any primitive. Shared declaration metadata
  // is still normalized once per selected batch on every frame; authored
  // material changes must retain their ordinary hydration rejection path.
  function sceneTryRetainedBinaryInstancePoses(state: any, batches: any[], records: any, bindings: SceneRetainedPoseBindings): boolean | null {
    const {scopeKey: sceneRigidMembershipScopeKey, templates: sceneInstancedGLBHydrationTemplates, expand: sceneInstancedGLBMeshToModels,
      clone: sceneCloneHydrationModel, matrix: sceneModelTransformMatrix, eligible: sceneRigidInstanceHydrationEligible,
      prepare: scenePrepareRigidInstancePatch, commit: sceneCommitRigidInstancePatch, number: sceneNumber, local: localPose} = bindings;
    const mounted: any[] = Array.isArray(state.instancedGLBMeshes) ? state.instancedGLBMeshes : [];
    const memberships = records.rigidInstancesByID;
    if (!(memberships instanceof Map)) return null;
    const scope = sceneRigidMembershipScopeKey(state);
    let held: any = state._retainedBinaryPoseCache;
    if (!held || held.records !== records || held.mounted !== mounted || held.scope !== scope) {
      held = { records, mounted, scope, batches: new WeakMap() };
      state._retainedBinaryPoseCache = held;
    }
    const patches: { entry: any; patch: any }[] = [];
    const keys = new Set<string>();
    const seenBatches = new Set<string>();
    for (const batch of batches) {
      if (!batch || typeof batch.id !== "string" || seenBatches.has(batch.id) || !Array.isArray(batch.instances)) return false;
      seenBatches.add(batch.id);
      const batchIndex = mounted.findIndex(function(candidate: any) { return candidate.id === batch.id; });
      const current = mounted[batchIndex];
      const drop = () => (held.batches.delete(current), null);
      if (!current || !Array.isArray(current.instances) || current.instances.length !== batch.instances.length) return false;
      if (!current.instances.length) return drop();
      // Parented/paletted declarations keep the established path. In
      // particular, a group/ParentNode's world affine matrix is never cached
      // here; the existing per-frame hierarchy owns its live composition.
      if (current.parentNode || current.palette && current.palette.length) return drop();
      for (let index = 0; index < current.instances.length; index++) {
        if (!batch.instances[index] || current.instances[index].id !== batch.instances[index].id) return false;
        if (current.instances[index].parentMatrix) return drop();
      }
      const seedBatch = { ...current, instances: [current.instances[0]] };
      const seed = sceneInstancedGLBMeshToModels(seedBatch, batchIndex)[0];
      const template = seed && sceneInstancedGLBHydrationTemplates.get(seed);
      if (!template || seed.fit) return drop();
      const stale = (m: any) => !m || m.template !== template || m.scope !== scope || m.staged !== records.rigidInstances.get(m.key);
      let entries: any[] = held.batches.get(current);
      if (!entries) {
        entries = [];
        for (const instance of current.instances) {
          const membership = memberships.get(current.id + "/" + instance.id);
          if (stale(membership)) return false;
          const original = membership.staged.rigidInstanceModel;
          if (!original || original.fit || sceneInstancedGLBHydrationTemplates.get(original) !== template) return false;
          // Parent/tint metadata is outside the hydration key. Let ordinary
          // staging clear a previous declaration before cloning local slots.
          if (!localPose(original)) return null;
          entries.push({ membership, staged: membership.staged, key: membership.key, template, next: 0, models: [sceneCloneHydrationModel(original), sceneCloneHydrationModel(original)] });
        }
        held.batches.set(current, entries);
      }
      if (entries.length !== current.instances.length) return drop();
      for (let index = 0; index < entries.length; index++) {
        const entry = entries[index], membership = entry.membership, instance = current.instances[index];
        if (memberships.get(current.id + "/" + instance.id) !== membership || membership.staged !== entry.staged || membership.key !== entry.key || template !== entry.template || stale(membership)) {
          // A valid rehydration may reuse its containers. Drop old wrappers and
          // let ordinary atomic staging validate the new committed identities.
          return drop();
        }
        if (keys.has(membership.key)) return false;
        keys.add(membership.key);
        const model = entry.models[entry.next];
        for (let ti = 0; ti < 9; ti++) { const tf = poseTransformFields[ti]; model[tf] = sceneNumber(instance[tf], ti > 5 ? 1 : 0); }
        const pose = model._crowdPose || (model._crowdPose = {});
        pose.animation = instance.animation || ""; pose.animationTime = instance.animationTime || 0; pose.animationLoop = instance.animationLoop === true;
        const matrix = sceneModelTransformMatrix(model);
        if (!sceneRigidInstanceHydrationEligible(model, matrix)) return false;
        const patch = scenePrepareRigidInstancePatch(state, membership.staged, model, matrix);
        if (!patch) return false;
        patches.push({ entry, patch });
      }
    }
    // All ownership, pose rows, and affine eligibility checks finish first.
    for (const { entry, patch } of patches) {
      sceneCommitRigidInstancePatch(patch);
      for (const object of patch.staged.objects) delete object._crowdMotion;
      patch.staged._poseRevision = patch.poseRevision + 1;
      entry.next = 1 - entry.next;
    }
    return true;
  }


  function assertBatchOrder(current: any, batch: any, reject: (r: string) => void) {
    if (!current || !Array.isArray(batch.instances) || current.instances.length !== batch.instances.length) reject("membership-changed");
    for (var index = 0; index < batch.instances.length; index++) {
      if (current.instances[index].id !== batch.instances[index].id) reject("membership-order-changed");
    }
  }

  function applyMountedPoseFrame(state, batches, updateRigidPoses, scheduleRender, handle) {
    var stats = ensureStats(handle, "__gosxPoseFrameStats", 2);
    var reject = (reason: string) => frameReject(stats, "pose", reason);
    if (!Array.isArray(batches)) reject("invalid-frame");
    var pending = Boolean(state._modelHydrationPromise || state._modelHydrationUncommitted);
    if (!state._hydratedModelRecords) {
      if (pending) return { applied: false, binary: true, pending: true };
      reject("renderer-not-ready");
    }
    var mounted = Array.isArray(state.instancedGLBMeshes) ? state.instancedGLBMeshes : [];
    var targets = [];
    var selected = pending ? [] : batches;
    for (var batch of batches) {
      var current = mounted.find(function(candidate) { return candidate.id === batch.id; });
      if (!Array.isArray(batch.instances)) reject("membership-changed");
      if (pending) {
        // The next queued declaration can add or reorder members while this
        // transaction loads. Advance only identities in its current snapshot;
        // their committed template, scope and wrapper are checked by the renderer.
        if (!current) continue;
        var instances = [];
        var poses = [];
        var currentByID = new Map();
        for (var instance of current.instances) currentByID.set(instance.id, instance);
        for (var pose of batch.instances) {
          var instance = currentByID.get(pose.id);
          if (!instance) continue;
          instances.push(instance);
          poses.push(pose);
        }
        if (poses.length) {
          targets.push({ instances: instances });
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
        for (var i = 0; i < batches[b].instances.length; i++) {
          var inst = targets[b].instances[i], p = batches[b].instances[i];
          for (var f of poseFields) write ? (previous[off++] = inst[f], inst[f] = p[f]) : (inst[f] = previous[off++]);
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
  function createClipDecoder() {
    var textDecoder = utf8();
    var scratch = new DataView(new ArrayBuffer(4));
    var strings: any[] = [];
    var names: string[] = [];
    var models: any[] = [];
    var pools: any[][] = [];
    var bytes: Uint8Array = new Uint8Array(0);
    var offset = 0;
    function need(size: number) {
      if (size > bytes.length - offset) errR("truncated data");
    }
    function u16() { need(2); var value = bytes[offset] | (bytes[offset + 1] << 8); offset += 2; return value; }
    function text() {
      var length = u16();
      if (!length) errT("empty ID");
      need(length);
      for (var i = 0; i < strings.length; i++) {
        var known = strings[i].bytes;
        if (known.length !== length) continue;
        var j = 0;
        while (j < length && known[j] === bytes[offset + j]) j++;
        if (j === length) { offset += length; return strings[i].text; }
      }
      var value = textDecoder.decode(bytes.subarray(offset, offset + length));
      if (strings.length < 512) strings.push({ bytes: bytes.slice(offset, offset + length), text: value });
      offset += length;
      return value;
    }
    return function decode(input: any) {
      bytes = toBytes(input, "Scene3D clip");
      offset = 0;
      need(6);
      if (!magic(bytes, 52)) errT("unsupported clip version");
      offset = 4;
      var nameCount = u16();
      for (var n = 0; n < nameCount; n++) names[n] = text();
      var count = u16();
      for (var i = 0; i < count; i++) {
        var model = models[i] || (models[i] = { id: "", layers: [] });
        var pool = pools[i] || (pools[i] = []);
        var modelID = text();
        for (var d = 0; d < i; d++) if (models[d].id === modelID) errT("duplicate clip");
        model.id = modelID;
        need(1);
        var layerCount = bytes[offset++];
        if (layerCount > 4) errR("too many layers");
        for (var j = 0; j < layerCount; j++) {
          // One bounds check per 11-byte layer. The floats are read inline: a
          // helper that returns a double would box it into a heap number.
          need(11);
          var ref = bytes[offset] | (bytes[offset + 1] << 8);
          var layer = pool[j] || (pool[j] = { name: "", index: 0, time: 0, weight: 0, loop: false });
          if (ref & 0x8000) { layer.index = ref & 0x7fff; layer.name = ""; }
          else if (ref < nameCount) { layer.index = 0; layer.name = names[ref]; }
          else errR("unknown clip");
          for (var k = 0; k < 4; k++) scratch.setUint8(k, bytes[offset + 2 + k]);
          layer.time = scratch.getFloat32(0, true);
          for (var w = 0; w < 4; w++) scratch.setUint8(w, bytes[offset + 6 + w]);
          layer.weight = scratch.getFloat32(0, true);
          if (!Number.isFinite(layer.time) || !Number.isFinite(layer.weight)) errT("non-finite value");
          if (layer.time < 0 || layer.weight < 0) errR("negative value");
          var flags = bytes[offset + 10];
          if (flags > 1) errT("invalid flags");
          layer.loop = flags === 1;
          offset += 11;
          model.layers[j] = layer;
        }
        model.layers.length = layerCount;
      }
      models.length = count;
      if (offset !== bytes.length) errR("trailing data");
      return models;
    };
  }

  // decodeClipFrame decodes into fresh storage that the caller owns.
  function decodeClipFrame(input: any) { return createClipDecoder()(input); }

  function dispatchClipFrame(target: any, frame: any, options: any) {
    var opts = options || {};
    if (!key(target, opts) && !target) return noId("clip");
    var fail = (error: any) => {
      var rec = record(target, opts);
      emitFrameError(rec ? ensureStats(rec.handle, "__gosxClipFrameStats") : newStats(), target, opts, "gosx:scene3d:clip-frame-error", error);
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
    var models;
    try { models = decodeClipFrame(frame); } catch (error) { return Promise.reject(error); }
    return waitForCommandMount(target, opts, "clip frame", function(rec, resolve, reject) {
      if (!isFn(rec.handle.applyClipFrame)) return reject(noSupport("clip"));
      try { resolve(rec.handle.applyClipFrame(models)); } catch (error) { reject(error); }
    }).catch((error) => { throw fail(error); });
  }

  var CLIP_FRAME_RESULTS = [{ applied: true, binary: true, pending: false }, { applied: true, binary: true, pending: true }];

  // patchModel, when the mount passes it, is the mount's live transform patch
  // (state, record, {x, y, z, rotationY}). The animation graph chunk uses it
  // to move a model to the root a frame carries.
  function applyMountedClipFrame(state: any, models: any, animationApi: any, applyPose: any, scheduleRender: any, handle: any, patchModel?: any) {
    var stats = ensureStats(handle, "__gosxClipFrameStats");
    // The animation chunk loads with the first skinned model. Without it no
    // model can be sampled yet, which is the same as a renderer that is not ready.
    var result = animationApi && animationApi.applyClipFrame ? animationApi.applyClipFrame(state, models, applyPose, patchModel) : { applied: false, reason: "renderer-not-ready" };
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

  function decodeMotionFrame(input) { return decodeInstanceFrame(input, true); }

  // A GSP5 frame carries only the instances that changed. Superseding one
  // with a newer frame would lose the older frame's movers, so the motion
  // queue merges partial frames and never drops one for a full frame.
  // @ts-ignore TS7006 -- untyped, matching this file's convention.
  function isPartialMotionFrame(frame) {
    var bytes = frame instanceof ArrayBuffer ? new Uint8Array(frame, 0, Math.min(4, frame.byteLength)) : frame;
    return bytes instanceof Uint8Array && bytes.length >= 4 && magic(bytes, 53);
  }

  // mergePartialMotionBatches folds the changes of a newer partial frame over
  // an older one: per batch and slot the newer entry wins. A batch whose size
  // changed between the two frames is replaced whole by the newer entry, since
  // its older slots refer to a membership that no longer exists.
  // @ts-ignore TS7006 -- untyped, matching this file's convention.
  function mergePartialMotionBatches(older, newer) {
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

  // @ts-ignore TS7006 -- untyped, matching this file's convention. the expect-error form would report this directive unused under tsconfig.scene3d.json (noImplicitAny off there); @ts-ignore is silent either way.
  function dispatchMotionFrame(target, frame, options) {
    return enqueueFrame(motionQueues, true, target, frame, options || {});
  }

  // applyMountedMotionFrame validates EVERY batch/instance ID and order
  // against state.instancedGLBMeshes before writing anything (mirroring
  // applyMountedPoseFrame's membership checks), then hands the whole decoded
  // frame to updateRigidMotion (sceneUpdateRigidInstanceMotion in
  // mount-webgl.ts) to resolve and write. Unlike applyMountedPoseFrame, no
  // scalar pose field is copied onto the instance objects here first: a
  // GPU-motion instance's authoritative state lives in
  // object._crowdMotion.record, not in instance.x/y/z/animation*, so there
  // is nothing to roll back -- updateRigidMotion validates every target
  // BEFORE writing any of them (see its doc comment), so a rejected frame
  // changes nothing.
  // @ts-ignore TS7006 -- untyped, matching this file's convention. the expect-error form would report this directive unused under tsconfig.scene3d.json (noImplicitAny off there); @ts-ignore is silent either way.
  function applyMountedMotionFrame(state, batches, updateRigidMotion, scheduleRender, handle) {
    var stats = ensureStats(handle, "__gosxMotionFrameStats");
    stats.superseded ??= 0;
    var reject = (reason: string) => frameReject(stats, "motion", reason);
    if (!Array.isArray(batches)) reject("invalid-frame");
    if (state._modelHydrationPromise || !state._hydratedModelRecords) {
      // The crowd's models are loading or about to be replaced; the motion
      // records need the committed objects. dispatchMotionFrame tries again. A
      // hydration that failed will not commit, so a frame does not wait for it.
      if (state._modelHydrationPromise || (state._modelHydrationUncommitted && !state._modelHydrationFailed)) return MOTION_FRAME_PENDING;
      reject("renderer-not-ready");
    }
    var mounted = Array.isArray(state.instancedGLBMeshes) ? state.instancedGLBMeshes : [];
    for (var batch of batches) {
      // @ts-ignore TS7006 -- untyped, matching this file's convention. the expect-error form would report this directive unused under tsconfig.scene3d.json (noImplicitAny off there); @ts-ignore is silent either way.
      var current = mounted.find(function(candidate) { return candidate.id === batch.id; });
      if (batch && batch.partial === true) {
        // A partial batch names agents by slot. Its size must equal the
        // mounted instance count; a frame built before a membership change
        // would otherwise move the wrong agents. Slots become the mounted IDs
        // so the writer below handles partial and full frames alike.
        if (!current || !Array.isArray(batch.instances) || current.instances.length !== batch.size) reject("membership-changed");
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

  var gu = (v: DataView, i: number) => v.getUint32(i, true);

  function decodeCommandRing(s: any, fn: any, a?: number, c?: number): number {
    var ab = s?.buffer || s, o = (a ?? s?.byteOffset) >>> 0, l = (c ?? s?.byteLength) >>> 0;
    if (!ab || l < 64 || o + l > ab.byteLength) return -1;
    var dv = new DataView(ab, o, l), cap = gu(dv, 8), st = gu(dv, 12), m = cap * 2,
      sab = ab instanceof (typeof SharedArrayBuffer < "u" ? SharedArrayBuffer : Array) && !(o & 3) ? new Uint32Array(ab as any, o, 6) : null,
      L = (x: number) => sab ? Atomics.load(sab, x) : gu(dv, x * 4),
      h = L(4), tl = L(5), v = (h - tl + m) % m, j = 0, q: number;
    if (!isFn(fn) || gu(dv, 0) !== 0x52585347 || gu(dv, 4) !== 1 || !cap || st < 4 || 64 + cap * st * 4 > l || h >= m || tl >= m || v > cap) return -1;
    for (; j < v && (q = 64 + (tl % cap) * st * 4, tl = (tl + 1) % m, j++, fn(gu(dv, q), gu(dv, q + 4), gu(dv, q + 8), gu(dv, q + 12), dv, q + 16, st - 4) !== false););
    return sab ? Atomics.store(sab, 5, tl) : dv.setUint32(20, tl, true), j;
  }

  function applyCommandRing(target: any, source: any, opts?: any): any {
    var h: any = record(target, opts, 1)?.handle,
      fn = opts?.onRecord || h?.applyRingCommand,
      n = isFn(fn) ? decodeCommandRing(source, fn.bind(h), opts?.byteOffset, opts?.byteLength) : -1,
      fb = n < 0 && (opts?.fallbackCommands || Array.isArray(source) && source);
    return fb ? dispatchCommands(target, fb, opts) : n;
  }

  function applyCommandScripts(root) {
    if (!isFn(root?.querySelectorAll) || !window.__gosx?.engines) return;
    for (var t of root.querySelectorAll(selector)) {
      var commands;
      try {
        commands = JSON.parse(t.textContent || "[]");
      } catch (err) {
        console.warn("[gosx] scene command payload parse failed:", err);
        continue;
      }
      if (Array.isArray(commands) && commands.length) {
        window.__gosx.engines.forEach(function(rec: any) {
          if (rec?.component === "GoSXScene3D" && isFn(rec.handle?.applyCommands)) rec.handle.applyCommands(commands);
        });
      }
    }
  }

  var timedPoses = window.__gosx_scene3d_pose_interpolation
    ? window.__gosx_scene3d_pose_interpolation.create({ record: record, decode: decodePoseFrame })
    : null;

  window.__gosx_scene3d_command_bridge = {
    dispatchCommands: dispatchCommands,
    live: live,
    getCamera, oceanWater, setCamera, setOrbit, whenReady, setAnimationClock,
    playTimeline: playTimeline,
    burstParticles: burstParticles,
    dispatchPoseFrame: dispatchPoseFrame,
    decodePoseFrame: decodePoseFrame,
    applyMountedPoseFrame: applyMountedPoseFrame,
    tryRetainedBinaryInstancePoses: sceneTryRetainedBinaryInstancePoses,
    dispatchClipFrame: dispatchClipFrame,
    decodeClipFrame: decodeClipFrame,
    createClipDecoder: createClipDecoder,
    applyMountedClipFrame: applyMountedClipFrame,
    dispatchMotionFrame: dispatchMotionFrame,
    decodeMotionFrame: decodeMotionFrame,
    applyMountedMotionFrame: applyMountedMotionFrame,
    decodeCommandRing: decodeCommandRing,
    applyCommandRing: applyCommandRing,
    applyCommandScripts: applyCommandScripts,
  };
})();
