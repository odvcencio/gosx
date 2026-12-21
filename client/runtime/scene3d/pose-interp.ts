// pose-interp.ts — page-side interpolation of timed pose frames.
// @ts-check
//
// A simulation that runs off the main thread (a Web Worker engine) cannot
// write poses inside the renderer's frame. It sends one GSP2 pose frame per
// simulation tick instead, with options.at (the simulation time the poses
// hold, in ms) and options.step (the tick length, in ms); see
// scene.DispatchTimedPoseFrame. This module keeps the newest frames per
// mount and installs the mount's frame hook (frame-owner.ts). Before every
// frame the mount draws, the hook applies the poses interpolated at
//
//   renderAt = frameTime - offset - delay
//
// where offset is the smallest (arrival - at) seen over the last 60 frames,
// which maps simulation time onto the page clock without trusting any one
// late message, and delay is one step plus 2 ms (options.delay overrides
// it). Position and scale blend linearly, rotation follows the shortest
// path via normalized quaternion slerp, and clip time blends linearly while
// the clip stays the same. Instances pair by position inside a batch with
// the same ID.
//
// Steady state allocates nothing per drawn frame: the blended batches are
// reused. Decoding a frame on arrival allocates, once per tick.
(function() {
  if (typeof window === "undefined" || window.__gosx_scene3d_pose_interpolation || window.__gosx_scene3d_pose_interp_api) return;
  var LINEAR = ["x", "y", "z", "scaleX", "scaleY", "scaleZ"];
  var ANGLES = ["rotationX", "rotationY", "rotationZ"];
  var KEEP = 8, WINDOW = 60;

  type Quaternion = [number, number, number, number];

  function normalizedQuaternion(q: number[]): Quaternion {
    var x = q[0], y = q[1], z = q[2], w = q[3];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z) || !Number.isFinite(w)) return [0, 0, 0, 1];
    var length = Math.sqrt(x * x + y * y + z * z + w * w);
    if (!(length > 0) || !Number.isFinite(length)) return [0, 0, 0, 1];
    return [x / length, y / length, z / length, w / length];
  }

  // Public helper: input/output quaternions are [x, y, z, w]. Invalid values
  // fall back to identity, and t is kept within the interpolation interval.
  function quaternionSlerp(a: number[], b: number[], t: number): Quaternion {
    var qa = normalizedQuaternion(a), qb = normalizedQuaternion(b);
    var alpha = Number.isFinite(t) ? Math.max(0, Math.min(1, t)) : 0;
    var dot = qa[0] * qb[0] + qa[1] * qb[1] + qa[2] * qb[2] + qa[3] * qb[3];
    if (dot < 0) {
      dot = -dot;
      qb = [-qb[0], -qb[1], -qb[2], -qb[3]];
    }
    if (dot > 0.9995) {
      return normalizedQuaternion([
        qa[0] + (qb[0] - qa[0]) * alpha,
        qa[1] + (qb[1] - qa[1]) * alpha,
        qa[2] + (qb[2] - qa[2]) * alpha,
        qa[3] + (qb[3] - qa[3]) * alpha,
      ]);
    }
    var theta = Math.acos(Math.max(-1, Math.min(1, dot)));
    var sinTheta = Math.sin(theta);
    var wa = Math.sin((1 - alpha) * theta) / sinTheta;
    var wb = Math.sin(alpha * theta) / sinTheta;
    return normalizedQuaternion([
      qa[0] * wa + qb[0] * wb,
      qa[1] * wa + qb[1] * wb,
      qa[2] * wa + qb[2] * wb,
      qa[3] * wa + qb[3] * wb,
    ]);
  }

  // Euler order XYZ, matching the pose's rotationX/Y/Z fields.
  function eulerToQuaternion(x: number, y: number, z: number): Quaternion {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return [0, 0, 0, 1];
    var c1 = Math.cos(x / 2), c2 = Math.cos(y / 2), c3 = Math.cos(z / 2);
    var s1 = Math.sin(x / 2), s2 = Math.sin(y / 2), s3 = Math.sin(z / 2);
    return normalizedQuaternion([
      s1 * c2 * c3 + c1 * s2 * s3,
      c1 * s2 * c3 - s1 * c2 * s3,
      c1 * c2 * s3 + s1 * s2 * c3,
      c1 * c2 * c3 - s1 * s2 * s3,
    ]);
  }

  function wrapAngle(angle: number): number { return Math.atan2(Math.sin(angle), Math.cos(angle)); }

  function quaternionToEuler(q: Quaternion, reference: [number, number, number]): [number, number, number] {
    var x = q[0], y = q[1], z = q[2], w = q[3];
    var euler: [number, number, number] = [
      Math.atan2(2 * (x * w - y * z), 1 - 2 * (x * x + y * y)),
      Math.asin(Math.max(-1, Math.min(1, 2 * (x * z + y * w)))),
      Math.atan2(2 * (w * z - x * y), 1 - 2 * (y * y + z * z)),
    ];
    if (!Number.isFinite(reference[0]) || !Number.isFinite(reference[1]) || !Number.isFinite(reference[2])) return euler;
    var alternate: [number, number, number] = [euler[0] + Math.PI, Math.PI - euler[1], euler[2] + Math.PI];
    var canonicalDistance = 0, alternateDistance = 0;
    for (var i = 0; i < 3; i++) {
      euler[i] = reference[i] + wrapAngle(euler[i] - reference[i]);
      alternate[i] = reference[i] + wrapAngle(alternate[i] - reference[i]);
      canonicalDistance += (euler[i] - reference[i]) * (euler[i] - reference[i]);
      alternateDistance += (alternate[i] - reference[i]) * (alternate[i] - reference[i]);
    }
    var chosen = alternateDistance < canonicalDistance ? alternate : euler;
    return [wrapAngle(chosen[0]), wrapAngle(chosen[1]), wrapAngle(chosen[2])];
  }

  function nowMS() {
    return typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
  }

  function copyInstance(o: any, q: any) {
    for (var k = 0; k < LINEAR.length; k++) o[LINEAR[k]] = q[LINEAR[k]];
    for (var m = 0; m < ANGLES.length; m++) o[ANGLES[m]] = q[ANGLES[m]];
    o.animation = q.animation;
    o.animationTime = q.animationTime;
    o.animationLoop = q.animationLoop;
  }

  // blend writes a + (b - a) * t into out, reusing out's objects. A batch or
  // instance that does not pair up takes b's values.
  function blend(a: any[], b: any[], t: number, out: any[]) {
    out.length = b.length;
    for (var i = 0; i < b.length; i++) {
      var bb = b[i], ba = a && a[i];
      var ob = out[i];
      if (!ob || ob.id !== bb.id) ob = out[i] = { id: bb.id, instances: [] };
      ob.instances.length = bb.instances.length;
      var paired = ba && ba.id === bb.id && ba.instances.length === bb.instances.length;
      for (var j = 0; j < bb.instances.length; j++) {
        var q = bb.instances[j];
        var o = ob.instances[j] || (ob.instances[j] = {});
        o.id = q.id;
        var p = paired ? ba.instances[j] : null;
        if (!p || p.id !== q.id) { copyInstance(o, q); continue; }
        for (var k = 0; k < LINEAR.length; k++) o[LINEAR[k]] = p[LINEAR[k]] + (q[LINEAR[k]] - p[LINEAR[k]]) * t;
        var reference: [number, number, number] = [
          p.rotationX + wrapAngle(q.rotationX - p.rotationX) * t,
          p.rotationY + wrapAngle(q.rotationY - p.rotationY) * t,
          p.rotationZ + wrapAngle(q.rotationZ - p.rotationZ) * t,
        ];
        var rotation = quaternionToEuler(quaternionSlerp(
          eulerToQuaternion(p.rotationX, p.rotationY, p.rotationZ),
          eulerToQuaternion(q.rotationX, q.rotationY, q.rotationZ), t), reference);
        o.rotationX = rotation[0];
        o.rotationY = rotation[1];
        o.rotationZ = rotation[2];
        o.animation = q.animation;
        o.animationLoop = q.animationLoop;
        o.animationTime = p.animation === q.animation && q.animationTime >= p.animationTime
          ? p.animationTime + (q.animationTime - p.animationTime) * t
          : q.animationTime;
      }
    }
    return out;
  }

  // create returns the interpolator for one command runtime. deps.record
  // resolves a target to { handle } once the mount takes commands, and
  // deps.decode decodes a GSP2 frame.
  function create(deps: { record: (target: any, options: any) => any; decode: (frame: any) => any[] }) {
    var states = new WeakMap<object, any>();

    function stats(state: any) {
      return state.handle.__gosxTimedPoseStats || (state.handle.__gosxTimedPoseStats = {
        frames: 0, applied: 0, holds: 0, rewinds: 0, errors: 0, lastError: "", alpha: 0, offsetMS: 0, delayMS: 0, behindMS: 0,
      });
    }

    function hook(state: any) {
      return function(frameMS: number, _deltaMS: number, released: boolean) {
        if (released) {
          state.unhook = null;
          states.delete(state.handle);
          return 0;
        }
        var frames = state.frames, n = frames.length;
        if (!n) return 0;
        var s = stats(state);
        var renderAt = frameMS - state.offset - state.delay;
        var a = frames[0], b = frames[0], t = 1;
        if (renderAt >= frames[n - 1].at) {
          a = b = frames[n - 1];
          if (n > 1) s.holds++;
        } else if (renderAt > frames[0].at) {
          for (var i = 1; i < n; i++) {
            if (frames[i].at >= renderAt) { a = frames[i - 1]; b = frames[i]; break; }
          }
          t = b.at > a.at ? (renderAt - a.at) / (b.at - a.at) : 1;
        }
        s.behindMS = frames[n - 1].at - renderAt;
        try {
          var result = state.handle.applyPoseFrame(a === b ? b.batches : blend(a.batches, b.batches, t, state.out));
          if (result && result.applied === false) return t;
          s.applied++;
        } catch (error) {
          s.errors++;
          s.lastError = String(error && (error as any).message || error);
        }
        s.alpha = t;
        return t;
      };
    }

    // push records one timed frame. It returns null when the mount cannot
    // take frames yet, so the caller queues it the ordinary way.
    function push(target: any, frame: any, options: any) {
      var at = Number(options.at), step = Number(options.step);
      if (!(at >= 0) || !(step > 0) || !Number.isFinite(at) || !Number.isFinite(step)) {
        throw new TypeError("Scene3D timed pose frame needs a finite at >= 0 and step > 0");
      }
      var rec = deps.record(target, options);
      if (!rec || typeof rec.handle.applyPoseFrame !== "function") return null;
      var batches = deps.decode(frame);
      var handle = rec.handle;
      var state = states.get(handle);
      if (!state) {
        state = { handle: handle, frames: [], lags: [], lagAt: 0, offset: 0, delay: step + 2, out: [], unhook: null };
        states.set(handle, state);
      }
      var s = stats(state);
      var frames = state.frames;
      // A frame at or before the newest one (a simulation that restored an
      // older state and ran again) replaces the frames from its time on.
      if (frames.length && at <= frames[frames.length - 1].at) {
        while (frames.length && frames[frames.length - 1].at >= at) frames.pop();
        s.rewinds++;
      }
      frames.push({ at: at, batches: batches });
      if (frames.length > KEEP) frames.shift();
      var lag = nowMS() - at;
      if (state.lags.length < WINDOW) state.lags.push(lag);
      else { state.lags[state.lagAt] = lag; state.lagAt = (state.lagAt + 1) % WINDOW; }
      state.offset = Math.min.apply(null, state.lags);
      state.delay = Number(options.delay) > 0 ? Number(options.delay) : step + 2;
      s.frames++;
      s.offsetMS = state.offset;
      s.delayMS = state.delay;
      if (!state.unhook) {
        if (typeof handle.setFrameHook !== "function") {
          // An older mount without a frame hook: draw each frame as it comes.
          handle.applyPoseFrame(batches);
          s.applied++;
          return { applied: true, binary: true, timed: false };
        }
        state.unhook = handle.setFrameHook(hook(state));
      }
      return { applied: true, binary: true, timed: true };
    }

    return { push: push, blend: blend };
  }

  window.__gosx_scene3d_pose_interp_api = window.__gosx_scene3d_pose_interpolation = {
    create: create, blend: blend, quaternionSlerp: quaternionSlerp,
  };
})();
