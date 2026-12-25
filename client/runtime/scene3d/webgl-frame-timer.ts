  // GPU frame timing for the WebGL2 renderer.
  function sceneWebGLTimerSampleIsNew(ns: any, frameSeq: any, latest: any) {
    return Number.isFinite(ns) && ns > 0 && (!latest || frameSeq > latest.frameSeq);
  }
  function sceneWebGLNow() { return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now(); }
  // One elapsed query covers the complete frame, including composite callbacks.
  // Results are read only after availability; this path never waits on the GPU.
//
  function createSceneWebGLFrameTimer(gl: any) {
    const clock = () => performance.now();
    let extension: any = null, status = "unavailable", frameSeq = 0, latest: any = null, pendingSample: any = null, activeSlot: any = null;
    const slots: any[] = [];
    const clear = () => { for (const s of slots) if (s.query) gl.deleteQuery(s.query); slots.length = 0; latest = pendingSample = activeSlot = null; };
    const fail = () => { clear(); status = "failed"; extension = null; };
    const guard = (fn: () => any, fb: any = undefined) => { try { return fn(); } catch (_) { fail(); return fb; } };
    guard(() => {
      extension = gl.getExtension("EXT_disjoint_timer_query_webgl2");
      if (extension && typeof gl.createQuery === "function") {
        for (let i = 0; i < 3; i++) {
          const query = gl.createQuery();
          if (!query) throw 0;
          slots.push({ query, pending: false, frameSeq: 0 });
        }
        status = "pending";
      } else extension = null;
    });
    function poll() {
      if (!extension || activeSlot) return;
      guard(() => {
        if (gl.isContextLost?.()) { fail(); return; }
        if (gl.getParameter(extension.GPU_DISJOINT_EXT)) {
          latest = pendingSample = null; status = "disjoint";
          for (const s of slots) { gl.deleteQuery(s.query); if (!(s.query = gl.createQuery())) throw 0; s.pending = false; }
          return;
        }
        for (const s of slots) {
          if (!s.pending || !gl.getQueryParameter(s.query, gl.QUERY_RESULT_AVAILABLE)) continue;
          const ns = Number(gl.getQueryParameter(s.query, gl.QUERY_RESULT));
          s.pending = false;
          if (sceneWebGLTimerSampleIsNew(ns, s.frameSeq, latest)) latest = pendingSample = { source: "webgl-timer", scope: "frame", gpuMS: ns / 1e6, frameSeq: s.frameSeq, atMS: clock() }, status = "measured";
        }
      });
    }
    return {
      begin() {
        frameSeq++; poll();
        if (!extension || activeSlot || (typeof gl.getQuery === "function" && gl.getQuery(extension.TIME_ELAPSED_EXT, gl.CURRENT_QUERY))) return null;
        const slot = slots.find(s => !s.pending);
        return slot ? guard(() => { gl.beginQuery(extension.TIME_ELAPSED_EXT, slot.query); slot.frameSeq = frameSeq; return activeSlot = slot; }, null) : null;
      },
      end(slot: any) { if (slot && activeSlot === slot && extension) guard(() => { gl.endQuery(extension.TIME_ELAPSED_EXT); slot.pending = true; activeSlot = null; }); },
      poll,
      sample() { poll(); const s = pendingSample; pendingSample = null; return s; },
      snapshot() {
        poll();
        const state = latest && clock() - latest.atMS > 1000 ? "stale" : status;
        return Object.assign({ status: state, source: "webgl-timer", scope: "frame", gpuMS: null, frameSeq: 0, atMS: 0 }, state === "measured" ? latest : {});
      },
      timingStatus() { return { available: !!extension, active: !!extension, pending: !!activeSlot || slots.some(s => s.pending), failed: status === "failed", source: "webgl-timer" }; },
      dispose() { clear(); extension = null; status = "disposed"; },
    };
  }
