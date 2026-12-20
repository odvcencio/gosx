  // animation-graph.ts — evaluates animation graph frames (GSA1) from Go's
  // motion/animgraph package.
  //
  // Go owns the graph logic: states, transitions, blend weights, clip times,
  // events and curves. Each frame names, per model and per layer, the clips to
  // sample with their times and weights, plus IK and look-at inputs. This file
  // samples those clips, blends each layer inside its bone mask (override or
  // additive), strips root motion, solves IK (ik.ts), and writes joint
  // matrices. It ships in its own lazy chunk, so no budgeted renderer chunk
  // grows: it reaches the mount through the existing clip-frame path
  // (handle.applyClipFrame -> animationApi.applyClipFrame), which it wraps.
  //
  // Hot-path rules: typed arrays only, no closures or Map lookups per channel,
  // nothing allocated per frame once a model is bound.

  const AG_MAX_LAYERS = 16, AG_MAX_SAMPLES = 16, AG_MAX_IK = 8, AG_MAX_LOOK = 4, AG_MAX_OVERRIDES = 64;
  const AG_FEEDBACK_FLOATS = 3 + 9 * AG_MAX_IK + 6 * AG_MAX_LOOK + 4 + 1 + 3 * AG_MAX_IK;
  // Joint-detail fades (level of detail) last this long, in seconds.
  const AG_DETAIL_FADE = 0.25;
  const AG_MARKER = "__gosxAnimationGraph";

  // ---------------------------------------------------------------------------
  // Matrix helpers (column-major, flat arrays with offsets)
  // ---------------------------------------------------------------------------

  function agTRS(out: Float32Array, o: number, t: Float64Array, ti: number, r: Float64Array, ri: number, s: Float64Array, si: number) {
    const x = r[ri], y = r[ri + 1], z = r[ri + 2], w = r[ri + 3];
    const x2 = x + x, y2 = y + y, z2 = z + z;
    const xx = x * x2, xy = x * y2, xz = x * z2, yy = y * y2, yz = y * z2, zz = z * z2;
    const wx = w * x2, wy = w * y2, wz = w * z2;
    const sx = s[si], sy = s[si + 1], sz = s[si + 2];
    out[o] = (1 - (yy + zz)) * sx; out[o + 1] = (xy + wz) * sx; out[o + 2] = (xz - wy) * sx; out[o + 3] = 0;
    out[o + 4] = (xy - wz) * sy; out[o + 5] = (1 - (xx + zz)) * sy; out[o + 6] = (yz + wx) * sy; out[o + 7] = 0;
    out[o + 8] = (xz + wy) * sz; out[o + 9] = (yz - wx) * sz; out[o + 10] = (1 - (xx + yy)) * sz; out[o + 11] = 0;
    out[o + 12] = t[ti]; out[o + 13] = t[ti + 1]; out[o + 14] = t[ti + 2]; out[o + 15] = 1;
  }

  function agMul(out: Float32Array, o: number, a: ArrayLike<number>, ao: number, b: ArrayLike<number>, bo: number) {
    for (let c = 0; c < 4; c++) {
      const b0 = b[bo + c * 4], b1 = b[bo + c * 4 + 1], b2 = b[bo + c * 4 + 2], b3 = b[bo + c * 4 + 3];
      out[o + c * 4] = a[ao] * b0 + a[ao + 4] * b1 + a[ao + 8] * b2 + a[ao + 12] * b3;
      out[o + c * 4 + 1] = a[ao + 1] * b0 + a[ao + 5] * b1 + a[ao + 9] * b2 + a[ao + 13] * b3;
      out[o + c * 4 + 2] = a[ao + 2] * b0 + a[ao + 6] * b1 + a[ao + 10] * b2 + a[ao + 14] * b3;
      out[o + c * 4 + 3] = a[ao + 3] * b0 + a[ao + 7] * b1 + a[ao + 11] * b2 + a[ao + 15] * b3;
    }
  }

  const AG_IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

  // ---------------------------------------------------------------------------
  // Quaternion blending on Float64Array offsets
  // ---------------------------------------------------------------------------

  // Normalized lerp along the shortest arc: out = normalize(a + (b' - a) t),
  // where b' is b or -b, whichever is nearer a. Pose blending uses nlerp: it is
  // cheaper than slerp, and for the small per-frame blend angles of animation
  // layers the difference is far below a pixel.
  function agNlerp(out: Float64Array, o: number, a: Float64Array, ao: number, b: Float64Array, bo: number, t: number) {
    const ax = a[ao], ay = a[ao + 1], az = a[ao + 2], aw = a[ao + 3];
    let bx = b[bo], by = b[bo + 1], bz = b[bo + 2], bw = b[bo + 3];
    if (ax * bx + ay * by + az * bz + aw * bw < 0) { bx = -bx; by = -by; bz = -bz; bw = -bw; }
    const x = ax + (bx - ax) * t, y = ay + (by - ay) * t, z = az + (bz - az) * t, w = aw + (bw - aw) * t;
    const len = Math.sqrt(x * x + y * y + z * z + w * w);
    if (len < 1e-12) { out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 1; return; }
    out[o] = x / len; out[o + 1] = y / len; out[o + 2] = z / len; out[o + 3] = w / len;
  }

  // out = a * b (Hamilton product).
  function agQuatMul(out: Float64Array, o: number, a: Float64Array, ao: number, b: Float64Array, bo: number) {
    const ax = a[ao], ay = a[ao + 1], az = a[ao + 2], aw = a[ao + 3];
    const bx = b[bo], by = b[bo + 1], bz = b[bo + 2], bw = b[bo + 3];
    out[o] = aw * bx + ax * bw + ay * bz - az * by;
    out[o + 1] = aw * by - ax * bz + ay * bw + az * bx;
    out[o + 2] = aw * bz + ax * by - ay * bx + az * bw;
    out[o + 3] = aw * bw - ax * bx - ay * by - az * bz;
  }

  // out = conj(a) * b, the rotation that takes a to b.
  function agQuatDelta(out: Float64Array, o: number, a: Float64Array, ao: number, b: Float64Array, bo: number) {
    const ax = -a[ao], ay = -a[ao + 1], az = -a[ao + 2], aw = a[ao + 3];
    const bx = b[bo], by = b[bo + 1], bz = b[bo + 2], bw = b[bo + 3];
    out[o] = aw * bx + ax * bw + ay * bz - az * by;
    out[o + 1] = aw * by - ax * bz + ay * bw + az * bx;
    out[o + 2] = aw * bz + ax * by - ay * bx + az * bw;
    out[o + 3] = aw * bw - ax * bx - ay * by - az * bz;
  }

  // ---------------------------------------------------------------------------
  // Clip binding and channel evaluation
  // ---------------------------------------------------------------------------

  // A bound channel: node index, property code (0 translation, 1 rotation,
  // 2 scale, 3 morph weights), interpolation code (0 linear, 1 step, 2 cubic
  // spline), key arrays, a search hint, and the channel value at time zero
  // for additive layers.
  function agBindChannel(channel: any, nodeCount: number) {
    const node = channel.targetID != null ? channel.targetID : channel.targetNode;
    const code = channel.property === "translation" ? 0 : channel.property === "rotation" ? 1 : channel.property === "scale" ? 2 : channel.property === "weights" ? 3 : -1;
    if (code < 0 || !Number.isInteger(node) || node < 0 || node >= nodeCount || !channel.times || !channel.values || channel.times.length === 0) return null;
    const interp = channel.interpolation === "STEP" ? 1 : channel.interpolation === "CUBICSPLINE" ? 2 : 0;
    const width = code === 1 ? 4 : code === 3
      ? (Number.isInteger(channel.componentCount) && channel.componentCount > 0 ? channel.componentCount : Math.max(1, Math.floor(channel.values.length / (channel.times.length * (interp === 2 ? 3 : 1)))))
      : 3;
    const keyStride = interp === 2 ? width * 3 : width;
    if (channel.values.length < channel.times.length * keyStride) return null;
    const ref = new Float64Array(code === 3 ? width : 4);
    const bound = { node, code, interp, width, times: channel.times, values: channel.values, hint: 0, ref };
    agEvalChannel(bound, channel.times[0], ref);
    return bound;
  }

  // Bind a clip list. Names resolve exactly, and a name without "|" also
  // matches the part after "|" of a Blender "Armature|Action" export name.
  function agBindClips(clips: any[], nodeCount: number, into: any) {
    const bindChannels = (input: any) => {
      const channels: any[] = [];
      if (!Array.isArray(input)) return channels;
      for (let c = 0; c < input.length; c++) {
        const bound = agBindChannel(input[c], nodeCount);
        if (bound) channels.push(bound);
      }
      return channels;
    };
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      if (!clip) continue;
      const name = typeof clip.name === "string" ? clip.name : "";
      const duration = Number(clip.duration) > 0 ? Number(clip.duration) : 0;
      let binding: any;
      if (clip._gosxLazySampledChannels === true) {
        binding = { name, duration };
        Object.defineProperty(binding, "channels", {
          enumerable: true,
          configurable: true,
          get() {
            const channels = bindChannels(clip.channels);
            Object.defineProperty(binding, "channels", { value: channels, writable: true, enumerable: true, configurable: true });
            return channels;
          },
        });
      } else {
        const input = clip.channels;
        if (!Array.isArray(input)) continue;
        binding = { name, duration, channels: bindChannels(input) };
      }
      const index = into.list.length;
      into.list.push(binding);
      if (name && !into.byName.has(name)) into.byName.set(name, index);
      const bar = name.lastIndexOf("|");
      if (bar >= 0 && !into.byName.has(name.slice(bar + 1))) into.byName.set(name.slice(bar + 1), index);
    }
    return into;
  }

  // Index i with times[i] <= time < times[i + 1], from the previous index when
  // time moved a little; otherwise binary search.
  function agSeek(ch: any, time: number) {
    const times = ch.times, last = times.length - 1;
    let i = ch.hint;
    if (i >= last) i = 0;
    if (times[i] <= time && time < times[i + 1]) return i;
    if (i + 2 <= last && times[i + 1] <= time && time < times[i + 2]) { ch.hint = i + 1; return i + 1; }
    let lo = 0, hi = last - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (times[mid] <= time) lo = mid; else hi = mid - 1;
    }
    ch.hint = lo;
    return lo;
  }

  // Evaluate a bound channel at time into out[0..width). Same rules as the
  // sampled clip path: clamp outside the keys, slerp for linear rotations,
  // glTF 2.0 Appendix C Hermite for cubic splines (rotations normalized).
  function agEvalChannel(ch: any, time: number, out: Float64Array) {
    const times = ch.times, values = ch.values, width = ch.width;
    const cubic = ch.interp === 2, stride = cubic ? width * 3 : width, off = cubic ? width : 0;
    const last = times.length - 1;
    const first = last < 1 || time <= times[0], end = time >= times[last];
    const i = first ? 0 : end ? last : agSeek(ch, time);
    const s0 = i * stride + off;
    if (first || end || ch.interp === 1) {
      // Clamped and STEP keys bypass interpolation. Normalize rotations here
      // too, before a full-weight layer copies them into the local pose.
      for (let k = 0; k < width; k++) out[k] = values[s0 + k];
      if (ch.code === 1) agNormalizeQuat(out, 0);
      return;
    }
    const t0 = times[i], t1 = times[i + 1], dt = t1 - t0;
    const u = dt > 0 ? (time - t0) / dt : 0;
    const s1 = s0 + stride;
    if (cubic) {
      const u2 = u * u, u3 = u2 * u;
      const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
      const m0 = i * stride + 2 * width, m1 = (i + 1) * stride;
      for (let k = 0; k < width; k++) {
        out[k] = h00 * values[s0 + k] + h10 * values[m0 + k] * dt + h01 * values[s1 + k] + h11 * values[m1 + k] * dt;
      }
      if (ch.code === 1) agNormalizeQuat(out, 0);
      return;
    }
    if (ch.code === 1) {
      agSlerpKeys(out, values, s0, s1, u);
      return;
    }
    for (let k = 0; k < width; k++) out[k] = values[s0 + k] + (values[s1 + k] - values[s0 + k]) * u;
  }

  function agNormalizeQuat(q: Float64Array, o: number) {
    const len = Math.sqrt(q[o] * q[o] + q[o + 1] * q[o + 1] + q[o + 2] * q[o + 2] + q[o + 3] * q[o + 3]);
    if (len < 1e-12) { q[o] = 0; q[o + 1] = 0; q[o + 2] = 0; q[o + 3] = 1; return; }
    q[o] /= len; q[o + 1] /= len; q[o + 2] /= len; q[o + 3] /= len;
  }

  // Interpolate two rotation keys. glTF asks for slerp; for keys whose
  // quaternions have dot >= 0.95 (under about 36 degrees of rotation apart,
  // which covers keys baked at 24-60 fps) normalized lerp differs from slerp
  // by under 0.05 degrees and skips acos and two sines, so slerp runs only
  // for wider gaps.
  function agSlerpKeys(out: Float64Array, v: ArrayLike<number>, a: number, b: number, t: number) {
    const ax = v[a], ay = v[a + 1], az = v[a + 2], aw = v[a + 3];
    let bx = v[b], by = v[b + 1], bz = v[b + 2], bw = v[b + 3];
    let dot = ax * bx + ay * by + az * bz + aw * bw;
    if (dot < 0) { dot = -dot; bx = -bx; by = -by; bz = -bz; bw = -bw; }
    let w0 = 1 - t, w1 = t;
    if (dot < 0.95) {
      const theta = Math.acos(dot), sin = Math.sin(theta);
      w0 = Math.sin((1 - t) * theta) / sin;
      w1 = Math.sin(t * theta) / sin;
      out[0] = ax * w0 + bx * w1; out[1] = ay * w0 + by * w1; out[2] = az * w0 + bz * w1; out[3] = aw * w0 + bw * w1;
      return;
    }
    const x = ax * w0 + bx * w1, y = ay * w0 + by * w1, z = az * w0 + bz * w1, w = aw * w0 + bw * w1;
    const inv = 1 / Math.sqrt(x * x + y * y + z * z + w * w);
    out[0] = x * inv; out[1] = y * inv; out[2] = z * inv; out[3] = w * inv;
  }

  function agSampleTime(time: number, duration: number, loop: boolean) {
    if (!(time > 0)) return 0;
    if (!(duration > 0)) return 0;
    return loop ? time % duration : Math.min(time, duration);
  }

  // ---------------------------------------------------------------------------
  // Rig registry (static per graph, defined once per page by Go)
  // ---------------------------------------------------------------------------

  const agRigs = new Map<number, any>();

  function agDefineRig(hash: any, json: any) {
    if (!Number.isInteger(hash) || hash <= 0 || hash > 0xffffffff || typeof json !== "string") return false;
    try {
      const rig = JSON.parse(json);
      if (!rig || typeof rig !== "object" || rig.v !== 1) return false;
      rig.hash = hash;
      agRigs.set(hash, rig);
      return true;
    } catch (_error) {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // Frame decoder
  // ---------------------------------------------------------------------------

  // Slot arrays grow only as used and retain their bounded high-water allocations.
  function agLayerAt(m: any, i: number) {
    return m.layers[i] || (m.layers[i] = { weight: 0, count: 0, samples: [] as any[] });
  }

  function agSampleAt(layer: any, i: number) {
    return layer.samples[i] || (layer.samples[i] = { name: "", time: 0, weight: 0, loop: false, clip: -1 });
  }

  function agIKAt(m: any, i: number) {
    return m.ik[i] || (m.ik[i] = { chain: 0, flags: 0, weight: 0, target: new Float64Array(3), pole: new Float64Array(3), height: 0, normal: new Float64Array(3), other: 0, otherID: "", bone: 0, offset: new Float64Array(3), aim: new Float64Array(4), capsuleFrom: 0, capsuleTo: 0, capsuleFraction: 0, capsuleRadius: 0 });
  }

  function agLookAt(m: any, i: number) {
    return m.look[i] || (m.look[i] = { chain: 0, weight: 0, target: new Float64Array(3) });
  }

  function agOverrideAt(m: any, i: number) {
    return m.overrides[i] || (m.overrides[i] = { bone: "", node: -1, clipList: null, flags: 0, weight: 0, t: new Float64Array(3), r: new Float64Array(4) });
  }

  // createDecoder returns decode(bytes) -> frame. The frame object and every
  // nested object are reused by the next call. Strings are interned by bytes,
  // so steady-state decoding allocates nothing. The whole frame validates
  // before the caller sees it.
  function agCreateDecoder() {
    const textDecoder = typeof TextDecoder === "function" ? new TextDecoder("utf-8", { fatal: true }) : null;
    const f32 = new Float32Array(1), u8v = new Uint8Array(f32.buffer);
    const strings: any[] = [];
    const names: string[] = [];
    const frame: any = { models: [] as any[], count: 0 };
    let bytes: Uint8Array = new Uint8Array(0), at = 0;
    function need(n: number) { if (n > bytes.length - at) throw new RangeError("truncated animation graph frame"); }
    function u8() { need(1); return bytes[at++]; }
    function u16() { need(2); const v = bytes[at] | (bytes[at + 1] << 8); at += 2; return v; }
    function u32() { need(4); const v = (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16)) + bytes[at + 3] * 16777216; at += 4; return v; }
    function f() {
      need(4);
      u8v[0] = bytes[at]; u8v[1] = bytes[at + 1]; u8v[2] = bytes[at + 2]; u8v[3] = bytes[at + 3];
      at += 4;
      const v = f32[0];
      if (!Number.isFinite(v)) throw new TypeError("non-finite animation graph frame value");
      return v;
    }
    function text() {
      const n = u16();
      if (!n) throw new TypeError("empty animation graph frame string");
      need(n);
      for (let i = 0; i < strings.length; i++) {
        const known = strings[i].bytes;
        if (known.length !== n) continue;
        let j = 0;
        while (j < n && known[j] === bytes[at + j]) j++;
        if (j === n) { at += n; return strings[i].text; }
      }
      const slice = bytes.subarray(at, at + n);
      const value = textDecoder ? textDecoder.decode(slice) : String.fromCharCode.apply(null, Array.from(slice));
      if (strings.length < 1024) strings.push({ bytes: slice.slice(), text: value });
      at += n;
      return value;
    }
    function model(i: number) {
      let m = frame.models[i];
      if (!m) {
        m = { id: "", rigHash: 0, dt: 0, detail: 0, hasRoot: false, hold: false, root: new Float64Array(4), springEpoch: 0, layerCount: 0, layers: [] as any[], ikCount: 0, ik: [] as any[], lookCount: 0, look: [] as any[], morphCount: 0, morphs: [] as any[], overrideCount: 0, overrides: [] as any[] };
        frame.models[i] = m;
      }
      return m;
    }
    return function decode(input: any) {
      // Views from another realm (a worker or test sandbox) fail instanceof,
      // so accept any ArrayBuffer view and re-view its bytes.
      if (input instanceof Uint8Array) bytes = input;
      else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      else if (input && Object.prototype.toString.call(input) === "[object ArrayBuffer]") bytes = new Uint8Array(input);
      else throw new TypeError("animation graph frame must be an ArrayBuffer or Uint8Array");
      at = 0;
      need(8);
      if (bytes[0] !== 71 || bytes[1] !== 83 || bytes[2] !== 65 || bytes[3] !== 50) throw new TypeError("unsupported animation graph frame version");
      at = 4;
      const nameCount = u16();
      if (nameCount > 0x8000) throw new RangeError("too many animation graph clip names");
      for (let n = 0; n < nameCount; n++) names[n] = text();
      const count = u16();
      const modelIDs = new Set<string>();
      for (let i = 0; i < count; i++) {
        const m = model(i);
        m.id = text();
        if (modelIDs.has(m.id)) throw new TypeError("duplicate animation graph model ID");
        modelIDs.add(m.id);
        m.rigHash = u32();
        m.dt = f();
        if (m.dt < 0) throw new RangeError("negative animation graph frame dt");
        const modelFlags = u8();
        // Bits 0-1: joint detail; bit 2: root placement; bit 3: placement only;
        // bit 4 (16): bone overrides follow; bit 5 (32): morph weights follow;
        // bit 6 (64): u32 springEpoch follows. Bit 7 is invalid.
        if ((modelFlags & ~127) !== 0) throw new RangeError("invalid animation graph model flags");
        m.detail = modelFlags & 3;
        m.hasRoot = (modelFlags & 4) !== 0;
        m.hold = (modelFlags & 8) !== 0;
        const hasOverrides = (modelFlags & 16) !== 0;
        const hasMorphs = (modelFlags & 32) !== 0;
        const hasSpringEpoch = (modelFlags & 64) !== 0;
        if (m.hasRoot) { m.root[0] = f(); m.root[1] = f(); m.root[2] = f(); m.root[3] = f(); }
        m.springEpoch = hasSpringEpoch ? u32() : 0;
        if (m.hold) {
          if (!m.hasRoot) throw new RangeError("placement-only animation graph model has no root");
          if (hasMorphs || hasOverrides) throw new RangeError("invalid animation graph model flags");
          m.layerCount = 0; m.ikCount = 0; m.lookCount = 0; m.morphCount = 0; m.overrideCount = 0;
          continue;
        }
        m.layerCount = u8();
        if (m.layerCount > AG_MAX_LAYERS) throw new RangeError("too many animation graph layers");
        for (let l = 0; l < m.layerCount; l++) {
          const layer = agLayerAt(m, l);
          layer.weight = f();
          layer.count = u8();
          if (layer.count > AG_MAX_SAMPLES) throw new RangeError("too many animation graph samples");
          for (let s = 0; s < layer.count; s++) {
            const sample = agSampleAt(layer, s);
            const ref = u16();
            if (ref >= nameCount) throw new RangeError("unknown animation graph clip name");
            sample.name = names[ref];
            sample.time = f();
            sample.weight = f();
            const flags = u8();
            if (sample.time < 0 || sample.weight < 0 || flags > 1) throw new RangeError("invalid animation graph sample");
            sample.loop = flags === 1;
          }
          if (layer.weight < 0) throw new RangeError("negative animation graph layer weight");
        }
        m.ikCount = u8();
        if (m.ikCount > AG_MAX_IK) throw new RangeError("too many animation graph IK entries");
        for (let k = 0; k < m.ikCount; k++) {
          const ik = agIKAt(m, k);
          ik.chain = u8(); ik.flags = u8(); ik.weight = f();
          if (ik.chain >= AG_MAX_IK || ik.flags > 127 || ik.weight < 0 || ((ik.flags & 64) && (ik.flags & 13) !== 8) || ((ik.flags & 32) && ((ik.flags & 4) || !((ik.flags & 9) === 1 || (ik.flags & 9) === 8)))) throw new RangeError("invalid animation graph IK entry");
          if (ik.flags & 1) { ik.target[0] = f(); ik.target[1] = f(); ik.target[2] = f(); }
          if (ik.flags & 2) { ik.pole[0] = f(); ik.pole[1] = f(); ik.pole[2] = f(); }
          if (ik.flags & 4) { ik.height = f(); ik.normal[0] = f(); ik.normal[1] = f(); ik.normal[2] = f(); }
          if (ik.flags & 8) {
            // A bone of another model in this frame: checked against the
            // model count once the whole frame is read.
            ik.other = u16(); ik.bone = u8();
            ik.offset[0] = f(); ik.offset[1] = f(); ik.offset[2] = f();
            if (ik.bone >= RIG_BONES.length) throw new RangeError("unknown animation graph target bone");
          }
          if (ik.flags & 16) { ik.aim[0] = f(); ik.aim[1] = f(); ik.aim[2] = f(); ik.aim[3] = f(); }
          if (ik.flags & 64) {
            ik.capsuleFrom = u8(); ik.capsuleTo = u8(); ik.capsuleFraction = f(); ik.capsuleRadius = f();
            if (ik.capsuleFrom >= RIG_BONES.length || ik.capsuleTo >= RIG_BONES.length || ik.capsuleFraction < 0 || ik.capsuleFraction > 1 || ik.capsuleRadius <= 0) throw new RangeError("invalid animation graph IK capsule");
          }
        }
        m.lookCount = u8();
        if (m.lookCount > AG_MAX_LOOK) throw new RangeError("too many animation graph look-at entries");
        for (let k = 0; k < m.lookCount; k++) {
          const look = agLookAt(m, k);
          look.chain = u8(); look.weight = f();
          look.target[0] = f(); look.target[1] = f(); look.target[2] = f();
          if (look.chain >= AG_MAX_LOOK || look.weight < 0) throw new RangeError("invalid animation graph look-at entry");
        }
        if (hasMorphs) {
          m.morphCount = u16();
          for (let k = 0; k < m.morphCount; k++) {
            let entry = m.morphs[k];
            if (!entry) entry = m.morphs[k] = { nodeName: "", count: 0, weights: new Float32Array(0) };
            const nodeRef = u16();
            if (nodeRef === 0xffff) {
              entry.nodeName = "";
            } else {
              if (nodeRef >= nameCount) throw new RangeError("unknown animation graph morph node name");
              entry.nodeName = names[nodeRef];
            }
            const wCount = u16();
            if (entry.weights.length < wCount) entry.weights = new Float32Array(wCount);
            entry.count = wCount;
            for (let w = 0; w < wCount; w++) entry.weights[w] = f();
          }
        } else {
          m.morphCount = 0;
        }
        if (hasOverrides) {
          m.overrideCount = u8();
          if (m.overrideCount > AG_MAX_OVERRIDES) throw new RangeError("too many animation graph bone overrides");
          for (let k = 0; k < m.overrideCount; k++) {
            const ov = agOverrideAt(m, k);
            const boneRef = u16();
            if (boneRef >= nameCount) throw new RangeError("unknown animation graph override bone name");
            ov.bone = names[boneRef];
            ov.flags = u8();
            ov.weight = f();
            if (ov.flags > 7 || ov.weight < 0) throw new RangeError("invalid animation graph bone override");
            if (ov.flags & 1) { ov.t[0] = f(); ov.t[1] = f(); ov.t[2] = f(); }
            if (ov.flags & 2) { ov.r[0] = f(); ov.r[1] = f(); ov.r[2] = f(); ov.r[3] = f(); }
          }
        } else {
          m.overrideCount = 0;
        }
      }
      if (at !== bytes.length) throw new RangeError("trailing animation graph frame data");
      for (let i = 0; i < count; i++) {
        const m = frame.models[i];
        for (let k = 0; k < m.ikCount; k++) {
          if ((m.ik[k].flags & 8) && (m.ik[k].other >= count || m.ik[k].other === i)) throw new RangeError("invalid animation graph target model");
        }
      }
      frame.count = count;
      return frame;
    };
  }

  // Held frame data per model ID, on the mount's scene state. A holder
  // outlives model records, so a re-hydrated record poses from the last frame.
  function agHolder(state: any, id: string) {
    const holders = state._animGraphHolders || (state._animGraphHolders = new Map());
    let holder = holders.get(id);
    if (!holder) {
      holder = { id, serial: 0, data: null as any, state, feedback: new Float64Array(AG_FEEDBACK_FLOATS), feedbackCount: 0, midCount: 0, root: new Float64Array(4), hasRoot: false, springEpoch: 0, springResetCount: 0 };
      holders.set(id, holder);
    }
    return holder;
  }

  // frame, when given, resolves bone targets' model indexes to model IDs.
  function agCopyModel(dst: any, src: any, frame?: any) {
    if (!dst) {
      dst = { rigHash: 0, dt: 0, detail: 0, springEpoch: 0, layerCount: 0, layers: [] as any[], ikCount: 0, ik: [] as any[], lookCount: 0, look: [] as any[], morphCount: 0, morphs: [] as any[], overrideCount: 0, overrides: [] as any[] };
    }
    dst.rigHash = src.rigHash; dst.dt = src.dt; dst.detail = src.detail || 0; dst.springEpoch = src.springEpoch || 0;
    dst.layerCount = src.layerCount;
    for (let l = 0; l < src.layerCount; l++) {
      const a = src.layers[l], b = agLayerAt(dst, l);
      b.weight = a.weight; b.count = a.count;
      for (let s = 0; s < a.count; s++) {
        const x = a.samples[s], y = agSampleAt(b, s);
        if (y.name !== x.name) { y.name = x.name; y.clip = -1; }
        y.time = x.time; y.weight = x.weight; y.loop = x.loop;
      }
    }
    dst.ikCount = src.ikCount;
    for (let k = 0; k < src.ikCount; k++) {
      const a = src.ik[k], b = agIKAt(dst, k);
      b.chain = a.chain; b.flags = a.flags; b.weight = a.weight; b.height = a.height;
      b.target.set(a.target); b.pole.set(a.pole); b.normal.set(a.normal);
      b.otherID = (a.flags & 8) && frame ? frame.models[a.other].id : "";
      b.bone = a.bone || 0;
      if (a.offset) b.offset.set(a.offset);
      b.aim.set(a.aim);
      b.capsuleFrom = a.capsuleFrom; b.capsuleTo = a.capsuleTo; b.capsuleFraction = a.capsuleFraction; b.capsuleRadius = a.capsuleRadius;
    }
    dst.lookCount = src.lookCount;
    for (let k = 0; k < src.lookCount; k++) {
      const a = src.look[k], b = agLookAt(dst, k);
      b.chain = a.chain; b.weight = a.weight; b.target.set(a.target);
    }
    dst.morphCount = src.morphCount || 0;
    for (let k = 0; k < dst.morphCount; k++) {
      const a = src.morphs[k];
      let b = dst.morphs[k];
      if (!b) b = dst.morphs[k] = { nodeName: "", count: 0, weights: new Float32Array(a.count) };
      b.nodeName = a.nodeName;
      b.count = a.count;
      if (b.weights.length < a.count) b.weights = new Float32Array(a.count);
      b.weights.set(a.weights.subarray(0, a.count));
    }
    dst.overrideCount = src.overrideCount || 0;
    for (let k = 0; k < dst.overrideCount; k++) {
      const a = src.overrides[k], b = agOverrideAt(dst, k);
      if (b.bone !== a.bone) { b.bone = a.bone; b.node = -1; b.clipList = null; }
      b.flags = a.flags; b.weight = a.weight;
      if (a.flags & 1) b.t.set(a.t);
      if (a.flags & 2) b.r.set(a.r);
    }
    return dst;
  }

  // ---------------------------------------------------------------------------
  // Per-model evaluator
  // ---------------------------------------------------------------------------

  // Root nodes for root-motion stripping: glTF scene roots and the topmost
  // joint of each skin (the same rule as the sampled clip path).
  function agRootNodes(nodes: any[], parent: Int32Array, skins: any[], roots: number[]) {
    const out = new Uint8Array(nodes.length);
    for (let i = 0; i < roots.length; i++) if (roots[i] >= 0 && roots[i] < nodes.length) out[roots[i]] = 1;
    for (let s = 0; s < skins.length; s++) {
      const joints = skins[s] && skins[s].joints;
      if (!joints) continue;
      const set = new Set<number>(joints);
      for (let j = 0; j < joints.length; j++) if (!set.has(parent[joints[j]])) out[joints[j]] = 1;
    }
    return out;
  }

  // agCreateModel sizes every buffer the evaluator writes, once per record.
  function agCreateModel(record: any, clips: any[]) {
    const nodes: any[] = Array.isArray(record.nodes) ? record.nodes : [];
    const n = nodes.length;
    const parent = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) {
      const kids = nodes[i] && nodes[i].children;
      if (kids) for (let k = 0; k < kids.length; k++) if (kids[k] >= 0 && kids[k] < n) parent[kids[k]] = i;
    }
    let roots: number[] = Array.isArray(record.rootNodes) && record.rootNodes.length ? record.rootNodes.slice() : [];
    if (!roots.length) for (let i = 0; i < n; i++) if (parent[i] < 0) roots.push(i);
    const order: number[] = [], ends: number[] = [];
    const reached = new Uint8Array(n);
    const pos = new Int32Array(n).fill(-1);
    function walk(index: number) {
      if (index < 0 || index >= n || reached[index] || !nodes[index]) return;
      reached[index] = 1;
      const at = order.length;
      order.push(index); ends.push(0);
      pos[index] = at;
      const kids = nodes[index].children || [];
      for (let k = 0; k < kids.length; k++) walk(kids[k]);
      ends[at] = order.length;
    }
    for (let r = 0; r < roots.length; r++) walk(roots[r]);
    const nodeByName = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      const name = nodes[i] && typeof nodes[i].name === "string" ? nodes[i].name : "";
      if (name && !nodeByName.has(name)) nodeByName.set(name, i);
    }
    const morphTargetNodes: number[] = [];
    const mtEntries: any[] = Array.isArray(record.morphTargets) ? record.morphTargets : [];
    for (let i = 0; i < mtEntries.length; i++) {
      const ni = mtEntries[i] && mtEntries[i].meta && Number.isInteger(mtEntries[i].meta.nodeIndex) ? mtEntries[i].meta.nodeIndex : -1;
      if (ni >= 0 && ni < n && morphTargetNodes.indexOf(ni) < 0) morphTargetNodes.push(ni);
    }
    const m: any = {
      record, nodes, n,
      order: Int32Array.from(order), end: Int32Array.from(ends), pos, parent, reached,
      authT: new Float64Array(n * 3), authR: new Float64Array(n * 4), authS: new Float64Array(n * 3),
      matrix: new Float32Array(n * 16), hasMatrix: new Uint8Array(n),
      t: new Float64Array(n * 3), r: new Float64Array(n * 4), s: new Float64Array(n * 3), flags: new Uint8Array(n),
      lt: new Float64Array(n * 3), lr: new Float64Array(n * 4), ls: new Float64Array(n * 3), lflags: new Uint8Array(n), lw: new Float64Array(n * 3),
      world: new Float32Array(n * 16), localScratch: new Float32Array(16), root: null as any,
      v: new Float64Array(4), q: new Float64Array(4),
      nodeByName,
      morphTargetNodes,
      morphOut: new Array(n).fill(null),
      morphScratch: new Array(n).fill(null),
      morphLayerW: new Float64Array(n),
      morphLayerHas: new Uint8Array(n),
      morphTouched: new Uint8Array(n),
      morphMap: new Map<number, any>(),
      morphEntries: new Array(n).fill(null),
      hadMorphAnim: false,
      clips: agBindClips(clips || [], n, { list: [] as any[], byName: new Map<string, number>() }),
      rootSet: null as any,
      skins: [] as any[],
      rig: null as any, rigHash: -1,
      entries: [] as any[],
      evalMicros: 0,
      nodeClass: new Uint8Array(n), detailW: Float64Array.of(1, 1, 1), detailSerial: -1, rootInv: new Float32Array(16),
      springSerial: -1,
      posed: false, posedSerial: -1, posedRig: -1,
    };
    for (let i = 0; i < n; i++) {
      const node = nodes[i] || {};
      const tr = node.translation || [0, 0, 0], ro = node.rotation || [0, 0, 0, 1], sc = node.scale || [1, 1, 1];
      for (let a = 0; a < 3; a++) { m.authT[i * 3 + a] = tr[a]; m.authS[i * 3 + a] = sc[a]; }
      for (let b = 0; b < 4; b++) m.authR[i * 4 + b] = ro[b];
      if (node.matrix && node.matrix.length === 16) { m.matrix.set(node.matrix, i * 16); m.hasMatrix[i] = 1; }
      m.world.set(AG_IDENTITY, i * 16);
    }
    const skins: any[] = Array.isArray(record.skins) ? record.skins : [];
    m.rootSet = agRootNodes(nodes, parent, skins, roots);
    // Build shared contiguous palettes when the total fits the renderer's
    // 256-joint palette limit. Oversized models retain per-skin buffers.
    let totalJoints = 0;
    for (let s = 0; s < skins.length; s++) {
      const joints = skins[s] && skins[s].joints;
      if (Array.isArray(joints)) totalJoints += joints.length;
    }
    const sharePalettes = totalJoints <= 256;
    const palette = sharePalettes ? new Float32Array(totalJoints * 16) : null;
    const modelPalette = sharePalettes ? new Float32Array(totalJoints * 16) : null;
    let paletteOffset = 0;
    for (let s = 0; s < skins.length; s++) {
      const skin = skins[s];
      const joints: any[] = skin && Array.isArray(skin.joints) ? skin.joints : [];
      const floatOffset = paletteOffset * 16;
      paletteOffset += joints.length;
      let buffer = skin && skin._jointMatricesBuffer;
      if (joints.length) {
        if (sharePalettes) buffer = palette!.subarray(floatOffset, floatOffset + joints.length * 16);
        else if (!buffer || buffer.length !== joints.length * 16 || buffer.buffer === palette?.buffer) buffer = skin._jointMatricesBuffer = new Float32Array(joints.length * 16);
      }
      const ibmSrc = skin && skin.inverseBindMatrices && typeof skin.inverseBindMatrices.length === "number" ? skin.inverseBindMatrices : null;
      const ibm = new Float32Array(joints.length * 16);
      for (let j = 0; j < joints.length; j++) ibm.set(ibmSrc && j * 16 + 16 <= ibmSrc.length ? ibmSrc.subarray(j * 16, j * 16 + 16) : AG_IDENTITY, j * 16);
      const model = sharePalettes ? modelPalette!.subarray(floatOffset, floatOffset + joints.length * 16) : new Float32Array(joints.length * 16);
      m.skins.push({ skin, joints: Int32Array.from(joints.map((v: any) => (Number.isInteger(v) && v >= 0 && v < n ? v : -1))), ibm, buffer, model });
    }
    return m;
  }

  // Bind (or rebind) the model's rig: masks, layer modes, IK and look-at
  // bones. The humanoid bone map comes from animation-rig.ts.
  // A frame can name a rig before defineAnimationRig delivers it; the model
  // then poses without one and binds it on the first frame after it arrives.
  function agBindRig(m: any, hash: number) {
    if (m.rigHash === hash && (m.rig || !hash)) return m.rig;
    const rig = hash ? agRigs.get(hash) : null;
    if (hash && !rig) { m.rigHash = -1; m.rig = null; return null; }
    m.rigHash = hash;
    m.rig = rig ? agResolveRig(m, rig) : null;
    return m.rig;
  }

  function agResolveSamples(m: any, data: any) {
    for (let l = 0; l < data.layerCount; l++) {
      const layer = data.layers[l];
      for (let s = 0; s < layer.count; s++) {
        const sample = layer.samples[s];
        if (sample.clip < 0 || sample.clipList !== m.clips.list) {
          const index = m.clips.byName.get(sample.name);
          sample.clip = index === undefined ? -2 : index;
          sample.clipList = m.clips.list;
        }
      }
    }
  }

  function agEnsureMorphSlot(bufs: any[], node: number, width: number) {
    let arr = bufs[node];
    if (!arr || arr.length < width) {
      arr = new Float64Array(width);
      bufs[node] = arr;
    }
    return arr;
  }

  function agSetMorphWeights(m: any, node: number, weights: ArrayLike<number>, count: number) {
    if (node < 0 || node >= m.n || count <= 0) return;
    const out = agEnsureMorphSlot(m.morphOut, node, count);
    for (let k = 0; k < count; k++) out[k] = weights[k];
    m.morphTouched[node] = 1;
    let entry = m.morphEntries[node];
    if (!entry) entry = m.morphEntries[node] = { weights: out };
    else entry.weights = out;
    if (out.length !== count) entry.weights = out.subarray(0, count);
    m.morphMap.set(node, entry);
  }

  // Blend one sampled channel value (m.v) into the layer scratch with the
  // sample weight w, by running weight: the first sample copies, later
  // samples move toward their value by w / (accumulated + w).
  function agLayerAccumulate(m: any, ch: any, w: number, additive: boolean, refPose: any) {
    const node = ch.node, code = ch.code;
    if (code === 3) {
      const width = ch.width;
      const v = m.v;
      const dst = agEnsureMorphSlot(m.morphScratch, node, width);
      const ref = additive ? (refPose && refPose.weights && refPose.weights[node] ? refPose.weights[node] : ch.ref) : null;
      if (!m.morphLayerHas[node]) {
        m.morphLayerHas[node] = 1;
        m.morphLayerW[node] = w;
        for (let k = 0; k < width; k++) dst[k] = additive && k < ref.length ? v[k] - ref[k] : v[k];
        return;
      }
      const tw = w / (m.morphLayerW[node] + w);
      m.morphLayerW[node] += w;
      for (let k = 0; k < width; k++) {
        const val = additive && k < ref.length ? v[k] - ref[k] : v[k];
        dst[k] += (val - dst[k]) * tw;
      }
      return;
    }
    const bit = 1 << code, wi = node * 3 + code;
    const v = m.v;
    if (additive) {
      // Convert to an offset from the reference pose before blending.
      if (code === 1) {
        const ref = refPose ? refPose.r : ch.ref, ro = refPose ? node * 4 : 0;
        agQuatDelta(m.q, 0, ref, ro, v, 0);
        v[0] = m.q[0]; v[1] = m.q[1]; v[2] = m.q[2]; v[3] = m.q[3];
      } else if (code === 0) {
        const ref = refPose ? refPose.t : ch.ref, ro = refPose ? node * 3 : 0;
        v[0] -= ref[ro]; v[1] -= ref[ro + 1]; v[2] -= ref[ro + 2];
      } else {
        const ref = refPose ? refPose.s : ch.ref, ro = refPose ? node * 3 : 0;
        for (let k = 0; k < 3; k++) v[k] = ref[ro + k] !== 0 ? v[k] / ref[ro + k] : 1;
      }
    }
    if (!(m.lflags[node] & bit)) {
      m.lflags[node] |= bit;
      m.lw[wi] = w;
      if (code === 1) { m.lr[node * 4] = v[0]; m.lr[node * 4 + 1] = v[1]; m.lr[node * 4 + 2] = v[2]; m.lr[node * 4 + 3] = v[3]; }
      else { const dst = code === 0 ? m.lt : m.ls; dst[node * 3] = v[0]; dst[node * 3 + 1] = v[1]; dst[node * 3 + 2] = v[2]; }
      return;
    }
    const tw = w / (m.lw[wi] + w);
    m.lw[wi] += w;
    if (code === 1) agNlerp(m.lr, node * 4, m.lr, node * 4, v, 0, tw);
    else {
      const dst = code === 0 ? m.lt : m.ls, o = node * 3;
      dst[o] += (v[0] - dst[o]) * tw; dst[o + 1] += (v[1] - dst[o + 1]) * tw; dst[o + 2] += (v[2] - dst[o + 2]) * tw;
    }
  }

  // Combine the layer scratch into the pose with weight lw times the mask.
  function agLayerApply(m: any, lw: number, mask: Float32Array | null, additive: boolean) {
    const n = m.n;
    for (let node = 0; node < n; node++) {
      const f = m.lflags[node];
      if (!f) continue;
      const w = mask ? lw * mask[node] : lw;
      if (!(w > 0)) continue;
      if (additive) {
        if (f & 1) { const o = node * 3; m.t[o] += m.lt[o] * w; m.t[o + 1] += m.lt[o + 1] * w; m.t[o + 2] += m.lt[o + 2] * w; }
        if (f & 2) {
          const q = m.q, o = node * 4;
          if (w >= 1) { q[0] = m.lr[o]; q[1] = m.lr[o + 1]; q[2] = m.lr[o + 2]; q[3] = m.lr[o + 3]; }
          else { q[0] = 0; q[1] = 0; q[2] = 0; q[3] = 1; agNlerp(q, 0, q, 0, m.lr, o, w); }
          agQuatMul(m.r, o, m.r, o, q, 0);
          agNormalizeQuat(m.r, o);
        }
        if (f & 4) { const o = node * 3; for (let k = 0; k < 3; k++) m.s[o + k] *= 1 + (m.ls[o + k] - 1) * w; }
      } else if (w >= 1) {
        if (f & 1) { const o = node * 3; m.t[o] = m.lt[o]; m.t[o + 1] = m.lt[o + 1]; m.t[o + 2] = m.lt[o + 2]; }
        if (f & 2) { const o = node * 4; m.r[o] = m.lr[o]; m.r[o + 1] = m.lr[o + 1]; m.r[o + 2] = m.lr[o + 2]; m.r[o + 3] = m.lr[o + 3]; }
        if (f & 4) { const o = node * 3; m.s[o] = m.ls[o]; m.s[o + 1] = m.ls[o + 1]; m.s[o + 2] = m.ls[o + 2]; }
      } else {
        if (f & 1) { const o = node * 3; for (let k = 0; k < 3; k++) m.t[o + k] += (m.lt[o + k] - m.t[o + k]) * w; }
        if (f & 2) agNlerp(m.r, node * 4, m.r, node * 4, m.lr, node * 4, w);
        if (f & 4) { const o = node * 3; for (let k = 0; k < 3; k++) m.s[o + k] += (m.ls[o + k] - m.s[o + k]) * w; }
      }
      m.flags[node] |= f;
    }
  }

  // Recompute world matrices for preorder positions [from, to).
  function agWorldRange(m: any, from: number, to: number, root: any) {
    const order = m.order, world = m.world, parent = m.parent, local = m.localScratch;
    for (let k = from; k < to; k++) {
      const node = order[k], o = node * 16;
      const p = parent[node];
      if (m.flags[node] === 0 && m.hasMatrix[node]) {
        const f = m.record.jointScales ? m.record.jointScales[node] : 1;
        for (let e = 0; e < 16; e++) local[e] = m.matrix[o + e] * (f !== 1 && e < 11 && (e & 3) !== 3 ? f : 1);
      } else {
        agTRS(local, 0, m.t, node * 3, m.r, node * 4, m.s, node * 3);
      }
      if (p >= 0 && m.reached[p]) agMul(world, o, world, p * 16, local, 0);
      else if (root) agMul(world, o, root, 0, local, 0);
      else for (let e = 0; e < 16; e++) world[o + e] = local[e];
    }
  }

  // agEvaluate poses model m from held frame data. It is a pure function of
  // the data, the clips, the rig and record.rootTransform, except for the IK
  // smoothing and joint-detail fades, which advance only when holder.serial
  // changes. Without a new frame (the model moved, or level of detail skipped
  // this frame) it keeps the last local pose and only re-skins, unless force
  // is set.
  function agEvaluate(m: any, holder: any, force?: boolean) {
    const start = typeof performance !== "undefined" ? performance.now() : 0;
    const data = holder.data;
    const root = m.record.rootTransform || null;
    m.root = root;
    const own = m.record.jointScales || null;
    if (!force && m.posed && m.posedSerial === holder.serial && m.posedRig === data.rigHash && m.posedScales === own) {
      // Same pose, new placement: joint = root * (model-space joint), one
      // multiply per joint. World matrices and feedback keep the last full
      // evaluation.
      if (!agReskinCurrent(m, root)) agReskin(m, root);
      m.evalMicros = typeof performance !== "undefined" ? (performance.now() - start) * 1000 : 0;
      return;
    }
    const n = m.n;
    m.t.set(m.authT); m.r.set(m.authR); m.s.set(m.authS);
    m.flags.fill(0);
    m.morphTouched.fill(0);
    m.morphMap.clear();
    const rig = agBindRig(m, data.rigHash);
    agResolveSamples(m, data);
    agDetailWeights(m, holder, data);
    const classOf = m.nodeClass, classW = m.detailW;
    const layers = Math.min(data.layerCount, AG_MAX_LAYERS);
    const goMorphs = (data.morphCount || 0) > 0;
    for (let l = 0; l < layers; l++) {
      const layer = data.layers[l];
      if (!(layer.weight > 0) || layer.count === 0) continue;
      const cfg = rig && rig.layers[l];
      const mask = cfg ? cfg.mask : null;
      const additive = Boolean(cfg && cfg.additive);
      const refPose = additive && cfg.refClip >= 0 ? agRefPose(m, cfg) : null;
      m.lflags.fill(0);
      m.morphLayerHas.fill(0);
      for (let s = 0; s < layer.count; s++) {
        const sample = layer.samples[s];
        if (sample.clip < 0 || !(sample.weight > 0)) continue;
        const clip = m.clips.list[sample.clip];
        const time = agSampleTime(sample.time, clip.duration, sample.loop);
        const channels = clip.channels;
        for (let c = 0; c < channels.length; c++) {
          const ch = channels[c];
          if (mask && mask[ch.node] === 0) continue;
          if (ch.code === 3) {
            if (goMorphs) continue;
            if (m.v.length < ch.width) m.v = new Float64Array(ch.width);
            agEvalChannel(ch, time, m.v);
            agLayerAccumulate(m, ch, sample.weight, additive, refPose);
            continue;
          }
          // Joints a level of detail has faded out are not sampled at all.
          if (!(classW[classOf[ch.node]] > 0)) continue;
          agEvalChannel(ch, time, m.v);
          agLayerAccumulate(m, ch, sample.weight, additive, refPose);
        }
      }
      const lw = Math.min(1, layer.weight);
      agLayerApply(m, lw, mask, additive);
      if (!goMorphs) {
        for (let node = 0; node < n; node++) {
          if (!m.morphLayerHas[node]) continue;
          const w = mask ? lw * mask[node] : lw;
          if (!(w > 0)) continue;
          const src = m.morphScratch[node];
          const dst = agEnsureMorphSlot(m.morphOut, node, src.length);
          if (!m.morphTouched[node]) {
            m.morphTouched[node] = 1;
            for (let k = 0; k < src.length; k++) dst[k] = src[k] * w;
          } else if (additive) {
            for (let k = 0; k < src.length; k++) dst[k] += src[k] * w;
          } else {
            for (let k = 0; k < src.length; k++) dst[k] += (src[k] - dst[k]) * w;
          }
          let entry = m.morphEntries[node];
          const view = dst.length === src.length ? dst : dst.subarray(0, src.length);
          if (!entry) entry = m.morphEntries[node] = { weights: view };
          else entry.weights = view;
          m.morphMap.set(node, entry);
        }
      }
    }
    if (goMorphs) {
      for (let k = 0; k < data.morphCount; k++) {
        const gm = data.morphs[k];
        if (!gm || gm.count <= 0) continue;
        if (gm.nodeName) {
          const target = m.nodeByName.get(gm.nodeName);
          if (target !== undefined) agSetMorphWeights(m, target, gm.weights, gm.count);
        } else if (m.morphTargetNodes.length > 0) {
          for (let ti = 0; ti < m.morphTargetNodes.length; ti++) {
            agSetMorphWeights(m, m.morphTargetNodes[ti], gm.weights, gm.count);
          }
        } else if (n > 0) {
          agSetMorphWeights(m, 0, gm.weights, gm.count);
        }
      }
    }
    if (classW[1] < 1 || classW[2] < 1) agBlendDetail(m);
    if (!(m.record.model && m.record.model.rootMotion === true)) {
      for (let node = 0; node < n; node++) {
        if ((m.flags[node] & 1) && m.rootSet[node]) {
          m.t[node * 3] = m.authT[node * 3];
          m.t[node * 3 + 2] = m.authT[node * 3 + 2];
        }
      }
    }
    if (rig && rig.boneScale.length) {
      for (let i = 0; i < rig.boneScale.length; i += 2) {
        const node = rig.boneScale[i], f = rig.boneScale[i + 1], o = node * 3;
        m.s[o] *= f; m.s[o + 1] *= f; m.s[o + 2] *= f;
        m.flags[node] |= 4;
      }
    }
    // The model's own joint scales (scene.Model.JointScales), on top of the
    // rig's: in the scale IK sees, except on a joint with an authored matrix,
    // whose frame agWorldRange scales instead.
    for (let node = 0; own && node < n; node++) {
      const f = own[node], o = node * 3;
      if (f === 1 || (m.hasMatrix[node] && !m.flags[node])) continue;
      m.s[o] *= f; m.s[o + 1] *= f; m.s[o + 2] *= f;
      m.flags[node] |= 4;
    }
    m.posedScales = own;
    m.settled = agSettled(m, rig, data);
    agWorldRange(m, 0, m.order.length, root);
    agSolveIK(m, holder, rig);
    agApplyOverrides(m, holder, rig, root);
    if (data.overrideCount > 0) agSolveLateIK(m, holder, rig);
    agSolveSprings(m, holder, rig);
    // Read final transforms after overrides/springs so IK/look-at feedback is not stale.
    agReadSolvedPose(m, rig);
    agSkin(m, root);
    m.posed = true;
    m.posedSerial = holder.serial;
    m.posedRig = data.rigHash;
    agRememberRoot(m, root);
    m.evalMicros = typeof performance !== "undefined" ? (performance.now() - start) * 1000 : 0;
    agWriteFeedback(m, holder, rig, data.overrideCount > 0);
  }

  // A model is settled when its pose carries no state from frame to frame: the
  // rig has no IK chains, look-at chains or springs (they smooth or integrate
  // per frame), and the joint-detail fades have reached their targets. A
  // settled model's pose is a pure function of its frame data, so an identical
  // frame cannot change it.
  function agSettled(m: any, rig: any, data: any) {
    if (data.rigHash && !rig) return false; // the rig has not arrived; bind it on the next frame
    if (rig && (rig.ik.length > 0 || rig.lookAt.length > 0 || (Array.isArray(rig.springs) && rig.springs.length > 0))) return false;
    const w = m.detailW;
    return w[1] === (data.detail >= 1 ? 0 : 1) && w[2] === (data.detail >= 2 ? 0 : 1);
  }

  // agSameFrame reports whether decoded model entry src would pose exactly as
  // the held data does: same rig, detail level, layers, samples and morph
  // weights. dt and the IK and look-at entries only feed per-frame state,
  // which a settled model does not have.
  function agSameFrame(data: any, src: any) {
    if (data.rigHash !== src.rigHash || data.detail !== (src.detail || 0) || data.layerCount !== src.layerCount) return false;
    if (data.morphCount !== (src.morphCount || 0)) return false;
    if ((data.overrideCount || 0) !== (src.overrideCount || 0)) return false;
    for (let k = 0; k < (src.overrideCount || 0); k++) {
      if (JSON.stringify(data.overrides[k]) !== JSON.stringify(src.overrides[k])) return false;
    }
    for (let l = 0; l < src.layerCount; l++) {
      const a = src.layers[l], b = data.layers[l];
      if (a.weight !== b.weight || a.count !== b.count) return false;
      for (let s = 0; s < a.count; s++) {
        const x = a.samples[s], y = b.samples[s];
        if (x.time !== y.time || x.weight !== y.weight || x.loop !== y.loop || x.name !== y.name) return false;
      }
    }
    for (let k = 0; k < data.morphCount; k++) {
      const a = src.morphs[k], b = data.morphs[k];
      if (a.nodeName !== b.nodeName || a.count !== b.count) return false;
      for (let i = 0; i < a.count; i++) if (a.weights[i] !== b.weights[i]) return false;
    }
    return true;
  }

  // agRememberRoot keeps a copy of the placement the joint matrices were last
  // written for, so agReskinCurrent can tell when nothing moved.
  function agRememberRoot(m: any, root: any) {
    if (!root) { m.reskinRoot = null; return; }
    if (!m.reskinRootCopy) m.reskinRootCopy = new Float64Array(16);
    for (let i = 0; i < 16; i++) m.reskinRootCopy[i] = root[i];
    m.reskinRoot = m.reskinRootCopy;
  }

  // agReskinCurrent is true when a re-skin would rewrite the joint matrices
  // with the values they already hold: the placement is the one last skinned
  // and each skin still presents this model's own buffer.
  function agReskinCurrent(m: any, root: any) {
    if (m.reskinRoot === undefined) return false;
    if (root) {
      const was = m.reskinRoot;
      if (!was) return false;
      for (let i = 0; i < 16; i++) if (was[i] !== root[i]) return false;
    } else if (m.reskinRoot) {
      return false;
    }
    for (let s = 0; s < m.skins.length; s++) {
      const ent = m.skins[s];
      if (ent.skin && ent.skin.jointMatrices !== ent.buffer) return false;
    }
    return true;
  }

  // agSkin writes joint matrices (world * inverse bind) and keeps a
  // model-space copy (root^-1 * joint) for agReskin.
  function agSkin(m: any, root: any) {
    const inv = root ? agInvertAffine(m.rootInv, root) : null;
    for (let s = 0; s < m.skins.length; s++) {
      const ent = m.skins[s];
      for (let j = 0; j < ent.joints.length; j++) {
        const jn = ent.joints[j];
        agMul(ent.buffer, j * 16, jn >= 0 && m.reached[jn] ? m.world : AG_IDENTITY, jn >= 0 && m.reached[jn] ? jn * 16 : 0, ent.ibm, j * 16);
        if (inv) agMul(ent.model, j * 16, inv, 0, ent.buffer, j * 16);
      }
      if (!inv) ent.model.set(ent.buffer);
      if (ent.skin) { ent.skin.jointMatrices = ent.buffer; ent.skin._jointMatricesOwner = null; }
    }
  }

  function agReskin(m: any, root: any) {
    for (let s = 0; s < m.skins.length; s++) {
      const ent = m.skins[s];
      if (root) for (let j = 0; j < ent.joints.length; j++) agMul(ent.buffer, j * 16, root, 0, ent.model, j * 16);
      else ent.buffer.set(ent.model);
      if (ent.skin) { ent.skin.jointMatrices = ent.buffer; ent.skin._jointMatricesOwner = null; }
    }
    agRememberRoot(m, root);
  }

  // Inverse of an affine 4x4 (rotation, scale, translation), column-major.
  function agInvertAffine(out: Float32Array, a: ArrayLike<number>) {
    const a00 = a[0], a01 = a[1], a02 = a[2], a10 = a[4], a11 = a[5], a12 = a[6], a20 = a[8], a21 = a[9], a22 = a[10];
    const b01 = a22 * a11 - a12 * a21, b11 = -a22 * a10 + a12 * a20, b21 = a21 * a10 - a11 * a20;
    const det = a00 * b01 + a01 * b11 + a02 * b21;
    if (Math.abs(det) < 1e-20) { out.set(AG_IDENTITY); return out; }
    const id = 1 / det;
    out[0] = b01 * id; out[1] = (-a22 * a01 + a02 * a21) * id; out[2] = (a12 * a01 - a02 * a11) * id; out[3] = 0;
    out[4] = b11 * id; out[5] = (a22 * a00 - a02 * a20) * id; out[6] = (-a12 * a00 + a02 * a10) * id; out[7] = 0;
    out[8] = b21 * id; out[9] = (-a21 * a00 + a01 * a20) * id; out[10] = (a11 * a00 - a01 * a10) * id; out[11] = 0;
    const tx = a[12], ty = a[13], tz = a[14];
    out[12] = -(out[0] * tx + out[4] * ty + out[8] * tz);
    out[13] = -(out[1] * tx + out[5] * ty + out[9] * tz);
    out[14] = -(out[2] * tx + out[6] * ty + out[10] * tz);
    out[15] = 1;
    return out;
  }

  // Level of detail: class 1 joints (fingers, eyes, jaw) animate at detail
  // 0; class 2 joints (toes, unmapped leaf bones) at detail 0 and 1. Each
  // class weight eases toward on or off over AG_DETAIL_FADE seconds of frame
  // time, so a joint never snaps to its rest pose.
  function agDetailWeights(m: any, holder: any, data: any) {
    const w = m.detailW;
    const fresh = m.detailSerial !== holder.serial;
    const first = m.detailSerial < 0;
    m.detailSerial = holder.serial;
    for (let c = 1; c <= 2; c++) {
      const target = data.detail >= c ? 0 : 1;
      if (first) w[c] = target;
      else if (fresh) {
        const step = data.dt / AG_DETAIL_FADE;
        w[c] = w[c] < target ? Math.min(target, w[c] + step) : Math.max(target, w[c] - step);
      }
    }
  }

  // Pull partly faded detail joints toward their rest pose.
  function agBlendDetail(m: any) {
    const classOf = m.nodeClass, w = m.detailW;
    for (let node = 0; node < m.n; node++) {
      const c = classOf[node];
      if (c === 0 || !m.flags[node]) continue;
      const k = w[c];
      if (k >= 1) continue;
      const o3 = node * 3, o4 = node * 4;
      for (let a = 0; a < 3; a++) {
        m.t[o3 + a] = m.authT[o3 + a] + (m.t[o3 + a] - m.authT[o3 + a]) * k;
        m.s[o3 + a] = m.authS[o3 + a] + (m.s[o3 + a] - m.authS[o3 + a]) * k;
      }
      agNlerp(m.r, o4, m.authR, o4, m.r, o4, k);
    }
  }

  // A layer's reference pose for additive blending when the layer names a
  // reference clip: that clip sampled at refTime, authored pose elsewhere.
  function agRefPose(m: any, cfg: any) {
    if (cfg.refPose && cfg.refPoseClips === m.clips.list) return cfg.refPose;
    const ref: any = { t: Float64Array.from(m.authT), r: Float64Array.from(m.authR), s: Float64Array.from(m.authS), weights: null };
    const index = m.clips.byName.get(cfg.refClipName);
    if (index !== undefined) {
      const clip = m.clips.list[index];
      let out = new Float64Array(4);
      for (let c = 0; c < clip.channels.length; c++) {
        const ch = clip.channels[c];
        if (out.length < ch.width) out = new Float64Array(ch.width);
        agEvalChannel(ch, agSampleTime(cfg.refTime, clip.duration, false), out);
        if (ch.code === 3) {
          if (!ref.weights) ref.weights = {};
          ref.weights[ch.node] = Float64Array.from(out.subarray(0, ch.width));
          continue;
        }
        const dst = ch.code === 0 ? ref.t : ch.code === 1 ? ref.r : ref.s;
        dst.set(out.subarray(0, ch.width), ch.node * ch.width);
      }
    }
    cfg.refPose = ref;
    cfg.refPoseClips = m.clips.list;
    return ref;
  }

  const agOvParentRot = new Float64Array(4);
  const agOvLocalRot = new Float64Array(4);
  const agOvTargetRot = new Float64Array(4);
  const agOvWorldNodes: { index: number, node: number }[] = [];

  function agResolveOverrideNode(m: any, rig: any, ov: any): number {
    if (ov.node >= 0 && ov.clipList === m.clips.list && ov.rigHash === (rig ? rig.hash : 0)) return ov.node;
    if (ov.node === -2 && ov.clipList === m.clips.list && ov.rigHash === (rig ? rig.hash : 0)) return -1;
    let node = -1;
    if (rig && rig.map) {
      node = rigNode(m, rig.map, ov.bone);
    } else {
      const idx = m.nodeByName.get(ov.bone);
      node = idx === undefined ? -1 : idx;
    }
    ov.clipList = m.clips.list;
    ov.rigHash = rig ? rig.hash : 0;
    ov.node = node >= 0 && node < m.n ? node : -2;
    return ov.node >= 0 ? ov.node : -1;
  }

  function agApplyOverrides(m: any, holder: any, rig: any, root: any) {
    const data = holder.data;
    const count = data ? data.overrideCount | 0 : 0;
    if (count <= 0) return;
    const parent = m.parent;
    const w = m.world;
    let localTouched = false;
    let hasWorld = false;
    for (let i = 0; i < count; i++) {
      const ov = data.overrides[i];
      const weight = Math.max(0, Math.min(1, ov.weight));
      if (!(weight > 0)) continue;
      if (ov.flags & 4) { hasWorld = true; continue; }
      const node = agResolveOverrideNode(m, rig, ov);
      if (node < 0) continue;
      if (ov.flags & 1) {
        const o3 = node * 3;
        for (let a = 0; a < 3; a++) m.t[o3 + a] += (ov.t[a] - m.t[o3 + a]) * weight;
        m.flags[node] |= 1;
        localTouched = true;
      }
      if (ov.flags & 2) {
        agOvTargetRot[0] = ov.r[0]; agOvTargetRot[1] = ov.r[1]; agOvTargetRot[2] = ov.r[2]; agOvTargetRot[3] = ov.r[3];
        agNormalizeQuat(agOvTargetRot, 0);
        agNlerp(m.r, node * 4, m.r, node * 4, agOvTargetRot, 0, weight);
        m.flags[node] |= 2;
        localTouched = true;
      }
    }
    if (localTouched) agWorldRange(m, 0, m.order.length, root);
    if (!hasWorld) return;
    // World rotations resolve against the parent's current world rotation, so apply them in
    // skeleton order (parents first, caller order among one node's overrides): a parent applied
    // after its child would rotate the child away from the world rotation it was given.
    agOvWorldNodes.length = 0;
    for (let i = 0; i < count; i++) {
      const ov = data.overrides[i];
      if (!(ov.flags & 4) || !(Math.max(0, Math.min(1, ov.weight)) > 0)) continue;
      const node = agResolveOverrideNode(m, rig, ov);
      if (node < 0) continue;
      let at = agOvWorldNodes.length;
      while (at > 0 && m.pos[agOvWorldNodes[at - 1].node] > m.pos[node]) at--;
      agOvWorldNodes.splice(at, 0, { index: i, node });
    }
    for (let k = 0; k < agOvWorldNodes.length; k++) {
      const ov = data.overrides[agOvWorldNodes[k].index];
      const node = agOvWorldNodes[k].node;
      const weight = Math.max(0, Math.min(1, ov.weight));
      if (ov.flags & 1) {
        const o3 = node * 3;
        for (let a = 0; a < 3; a++) m.t[o3 + a] += (ov.t[a] - m.t[o3 + a]) * weight;
        m.flags[node] |= 1;
      }
      if (ov.flags & 2) {
        const p = parent[node];
        if (p >= 0 && m.reached[p]) ikWorldRot(w, p * 16, agOvParentRot, 0);
        else if (root) ikWorldRot(root, 0, agOvParentRot, 0);
        else { agOvParentRot[0] = 0; agOvParentRot[1] = 0; agOvParentRot[2] = 0; agOvParentRot[3] = 1; }
        agOvTargetRot[0] = ov.r[0]; agOvTargetRot[1] = ov.r[1]; agOvTargetRot[2] = ov.r[2]; agOvTargetRot[3] = ov.r[3];
        agNormalizeQuat(agOvTargetRot, 0);
        agQuatDelta(agOvLocalRot, 0, agOvParentRot, 0, agOvTargetRot, 0);
        agNormalizeQuat(agOvLocalRot, 0);
        agNlerp(m.r, node * 4, m.r, node * 4, agOvLocalRot, 0, weight);
        m.flags[node] |= 2;
      }
      const from = m.pos[node];
      if (from >= 0) agWorldRange(m, from, m.end[from], root);
    }
  }

  const agSpringParentRot = new Float64Array(4);
  const agSpringAnimRot = new Float64Array(4);
  const agSpringRestDir = new Float64Array(3);
  const agSpringScratch = new Float64Array(3);
  const agSpringDelta = new Float64Array(4);
  const agSpringSolvedRot = new Float64Array(4);
  const agSpringLocalRot = new Float64Array(4);

  function agConstrainSpringLength(rx: number, ry: number, rz: number, tx: number, ty: number, tz: number, len: number, fx: number, fy: number, fz: number, out: Float64Array) {
    const dx = tx - rx, dy = ty - ry, dz = tz - rz;
    const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dist < 1e-9) {
      out[0] = rx + fx * len; out[1] = ry + fy * len; out[2] = rz + fz * len;
      return;
    }
    const inv = len / dist;
    out[0] = rx + dx * inv; out[1] = ry + dy * inv; out[2] = rz + dz * inv;
  }

  function agResolveSpringColliders(ch: any, colliders: any[], w: Float32Array, wx: number, wy: number, wz: number, rx: number, ry: number, rz: number, boneLen: number, nx: number, ny: number, nz: number) {
    for (let iter = 0; iter < 3 && ch.colliders.length > 0; iter++) {
      let hit = false;
      for (let k = 0; k < ch.colliders.length; k++) {
        const col = colliders[ch.colliders[k]];
        if (!col || !col.valid) continue;
        const co = col.bone * 16;
        const ox = col.offset[0], oy = col.offset[1], oz = col.offset[2];
        const cx = w[co] * ox + w[co + 4] * oy + w[co + 8] * oz + w[co + 12];
        const cy = w[co + 1] * ox + w[co + 5] * oy + w[co + 9] * oz + w[co + 13];
        const cz = w[co + 2] * ox + w[co + 6] * oy + w[co + 10] * oz + w[co + 14];
        const dx = nx - cx, dy = ny - cy, dz = nz - cz;
        const minDist = ch.hitRadius + col.radius;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq < minDist * minDist) {
          hit = true;
          const dist = Math.sqrt(distSq);
          if (dist > 1e-9) {
            const inv = minDist / dist;
            nx = cx + dx * inv; ny = cy + dy * inv; nz = cz + dz * inv;
          } else {
            nx = cx; ny = cy + minDist; nz = cz;
          }
          agConstrainSpringLength(wx, wy, wz, nx, ny, nz, boneLen, rx, ry, rz, agSpringScratch);
          nx = agSpringScratch[0]; ny = agSpringScratch[1]; nz = agSpringScratch[2];
        }
      }
      if (!hit) break;
    }
    agSpringScratch[0] = nx; agSpringScratch[1] = ny; agSpringScratch[2] = nz;
  }

  // Deterministic Verlet spring-bone solver mirroring motion/animgraph/spring.go.
  function agSolveSprings(m: any, holder: any, rig: any) {
    const fresh = m.springSerial !== holder.serial;
    m.springSerial = holder.serial;
    const resetEpoch = holder.springResetCount | 0;
    const resetRequested = (m.springResetCount | 0) !== resetEpoch;
    m.springResetCount = resetEpoch;
    if (!rig || !Array.isArray(rig.springs) || rig.springs.length === 0) return;
    const dt = Math.max(0, Number(holder.data && holder.data.dt) || 0);
    const w = m.world;
    const parent = m.parent;
    const rootMat = m.root;
    const colliders = rig.springColliders || [];
    for (let ci = 0; ci < rig.springs.length; ci++) {
      const ch = rig.springs[ci];
      const damping = ch.drag < 1 && dt > 0 ? Math.pow(1 - ch.drag, dt * 60) : 0;
      const joints = ch.joints;
      for (let ji = 0; ji < joints.length; ji++) {
        const j = joints[ji];
        const b = j.bone;
        const bo = b * 16;
        const wx = w[bo + 12], wy = w[bo + 13], wz = w[bo + 14];
        const p = parent[b];
        if (p >= 0 && m.reached[p]) {
          ikWorldRot(w, p * 16, agSpringParentRot, 0);
        } else if (rootMat) {
          ikWorldRot(rootMat, 0, agSpringParentRot, 0);
        } else {
          agSpringParentRot[0] = 0; agSpringParentRot[1] = 0; agSpringParentRot[2] = 0; agSpringParentRot[3] = 1;
        }
        agQuatMul(agSpringAnimRot, 0, agSpringParentRot, 0, m.r, b * 4);
        agNormalizeQuat(agSpringAnimRot, 0);
        ikRotateVec(agSpringRestDir, agSpringAnimRot[0], agSpringAnimRot[1], agSpringAnimRot[2], agSpringAnimRot[3], j.tailAxis[0], j.tailAxis[1], j.tailAxis[2]);
        const rLen = Math.sqrt(agSpringRestDir[0] * agSpringRestDir[0] + agSpringRestDir[1] * agSpringRestDir[1] + agSpringRestDir[2] * agSpringRestDir[2]);
        if (rLen > 1e-12) {
          agSpringRestDir[0] /= rLen; agSpringRestDir[1] /= rLen; agSpringRestDir[2] /= rLen;
        } else {
          agSpringRestDir[0] = 0; agSpringRestDir[1] = -1; agSpringRestDir[2] = 0;
        }
        const rx = agSpringRestDir[0], ry = agSpringRestDir[1], rz = agSpringRestDir[2];
        if (!j.lastRoot) j.lastRoot = new Float64Array(3);
        const rootJump = j.initialized ? Math.hypot(wx - j.lastRoot[0], wy - j.lastRoot[1], wz - j.lastRoot[2]) : 0;
        const jumpLimit = Math.max(0.5, j.boneLen * 2.5);
        if (!j.initialized || resetRequested || rootJump > jumpLimit || (dt === 0 && rootJump > 1e-4)) {
          let nx = wx + rx * j.boneLen, ny = wy + ry * j.boneLen, nz = wz + rz * j.boneLen;
          if (ch.gravityPower !== 0 && ch.stiffness > 0) {
            const gPull = ch.gravityPower / (ch.stiffness * 60 + 1);
            agConstrainSpringLength(wx, wy, wz, nx + ch.gravityDir[0] * gPull, ny + ch.gravityDir[1] * gPull, nz + ch.gravityDir[2] * gPull, j.boneLen, rx, ry, rz, agSpringScratch);
            nx = agSpringScratch[0]; ny = agSpringScratch[1]; nz = agSpringScratch[2];
          }
          agResolveSpringColliders(ch, colliders, w, wx, wy, wz, rx, ry, rz, j.boneLen, nx, ny, nz);
          j.currTail[0] = agSpringScratch[0]; j.currTail[1] = agSpringScratch[1]; j.currTail[2] = agSpringScratch[2];
          j.prevTail.set(j.currTail);
          j.lastRoot[0] = wx; j.lastRoot[1] = wy; j.lastRoot[2] = wz;
          j.initialized = true;
        } else if (fresh && dt > 0) {
          const stiffStep = ch.stiffness * j.boneLen * dt;
          const gravStep = ch.gravityPower * dt;
          let nx = j.currTail[0] + (j.currTail[0] - j.prevTail[0]) * damping + rx * stiffStep + ch.gravityDir[0] * gravStep;
          let ny = j.currTail[1] + (j.currTail[1] - j.prevTail[1]) * damping + ry * stiffStep + ch.gravityDir[1] * gravStep;
          let nz = j.currTail[2] + (j.currTail[2] - j.prevTail[2]) * damping + rz * stiffStep + ch.gravityDir[2] * gravStep;
          agConstrainSpringLength(wx, wy, wz, nx, ny, nz, j.boneLen, rx, ry, rz, agSpringScratch);
          agResolveSpringColliders(ch, colliders, w, wx, wy, wz, rx, ry, rz, j.boneLen, agSpringScratch[0], agSpringScratch[1], agSpringScratch[2]);
          j.prevTail.set(j.currTail);
          j.currTail[0] = agSpringScratch[0]; j.currTail[1] = agSpringScratch[1]; j.currTail[2] = agSpringScratch[2];
          j.lastRoot[0] = wx; j.lastRoot[1] = wy; j.lastRoot[2] = wz;
        } else {
          j.lastRoot[0] = wx; j.lastRoot[1] = wy; j.lastRoot[2] = wz;
        }
        let sx = j.currTail[0] - wx, sy = j.currTail[1] - wy, sz = j.currTail[2] - wz;
        const sl = Math.sqrt(sx * sx + sy * sy + sz * sz);
        if (sl > 1e-12) { sx /= sl; sy /= sl; sz /= sl; }
        else { sx = rx; sy = ry; sz = rz; }
        ikFromTo(agSpringDelta, 0, rx, ry, rz, sx, sy, sz, 1);
        agQuatMul(agSpringSolvedRot, 0, agSpringDelta, 0, agSpringAnimRot, 0);
        agNormalizeQuat(agSpringSolvedRot, 0);
        agQuatDelta(agSpringLocalRot, 0, agSpringParentRot, 0, agSpringSolvedRot, 0);
        agNormalizeQuat(agSpringLocalRot, 0);
        m.r[b * 4] = agSpringLocalRot[0]; m.r[b * 4 + 1] = agSpringLocalRot[1]; m.r[b * 4 + 2] = agSpringLocalRot[2]; m.r[b * 4 + 3] = agSpringLocalRot[3];
        m.flags[b] |= 2;
        const from = m.pos[b], to = m.end[from];
        agWorldRange(m, from, to, rootMat);
      }
    }
  }

  function agWriteFeedback(m: any, holder: any, rig: any, overridden: boolean) {
    const fb = holder.feedback;
    const chains = rig ? rig.ik.length : 0, looks = rig ? rig.lookAt.length : 0;
    fb[0] = rig ? m.rigHash : 0;
    fb[1] = chains; fb[2] = looks;
    let at = 3;
    for (let i = 0; i < chains; i++) {
      const c = rig.ik[i];
      for (let k = 0; k < 9; k++) fb[at + k] = c.feedback[k];
      at += 9;
    }
    for (let i = 0; i < looks; i++) {
      const c = rig.lookAt[i];
      for (let k = 0; k < 6; k++) fb[at + k] = c.feedback[k];
      at += 6;
    }
    let rootNode = rig && rig.hips >= 0 ? rig.hips : -1;
    if (rootNode < 0) for (let k = 0; k < m.order.length; k++) if (m.rootSet[m.order[k]]) { rootNode = m.order[k]; break; }
    const w = m.world, o = rootNode >= 0 ? rootNode * 16 : -1;
    fb[at] = o >= 0 ? w[o + 12] : 0; fb[at + 1] = o >= 0 ? w[o + 13] : 0; fb[at + 2] = o >= 0 ? w[o + 14] : 0;
    fb[at + 3] = m.evalMicros;
    holder.feedbackCount = at + 4;
    holder.midCount = 0;
    if (overridden && chains > 0) {
      const midAt = holder.feedbackCount, w = m.world;
      let mask = 0;
      fb[midAt] = 0;
      for (let i = 0; i < chains; i++) {
        const node = rig.ik[i].b, o = node * 16, xyzAt = midAt + 1 + i * 3;
        if (node >= 0 && node % 1 === 0 && o + 14 < w.length) {
          mask |= 1 << i;
          fb[xyzAt] = w[o + 12]; fb[xyzAt + 1] = w[o + 13]; fb[xyzAt + 2] = w[o + 14];
        } else {
          fb[xyzAt] = 0; fb[xyzAt + 1] = 0; fb[xyzAt + 2] = 0;
        }
      }
      fb[midAt] = mask;
      if (mask) holder.midCount = 1 + 3 * chains;
    }
  }

  // ---------------------------------------------------------------------------
  // Record hookup
  // ---------------------------------------------------------------------------

  // The graph sampler replaces record.clipSampler. pose() is the allocation-
  // free skinning path; sample() serves models with morph targets or rigid
  // node animation, which take the general Map-based path.
  function agInstallSampler(state: any, record: any, holder: any) {
    if (record.clipSampler && record.clipSampler.__animGraph) return record.clipSampler;
    const fallback = record.clipSampler || null;
    const graph: any = { __animGraph: true, model: null as any, holder, fallback };
    graph.pose = function(rec: any) {
      const m = agModelFor(graph, rec);
      if (!m || !holder.data) return fallback ? fallback.pose(rec) : false;
      if (rec.nodeAnimTargets && rec.nodeAnimTargets.length > 0) return false;
      agEvaluate(m, holder);
      if (rec.morphTargets && rec.morphTargets.length > 0 && !agFoldSkinnedMorphs(rec, m)) return false;
      return true;
    };
    graph.sample = function(layers: any, count: number, output: Map<any, any>) {
      const m = agModelFor(graph, record);
      if (!m || !holder.data) return fallback ? fallback.sample(layers, count, output) : output;
      agEvaluate(m, holder);
      const entries = m.entries;
      for (let node = 0; node < m.n; node++) {
        const f = m.flags[node];
        const mw = m.morphTouched[node];
        if (!f && !mw) continue;
        let entry = entries[node];
        if (!entry) entry = entries[node] = { translation: undefined, rotation: undefined, scale: undefined, weights: undefined, _t: [0, 0, 0], _r: [0, 0, 0, 1], _s: [1, 1, 1] };
        if (f) {
          // The general walk applies the model's own joint scales itself.
          const own = record.jointScales ? record.jointScales[node] : 1;
          for (let k = 0; k < 3; k++) { entry._t[k] = m.t[node * 3 + k]; entry._s[k] = m.s[node * 3 + k] / own; }
          for (let k = 0; k < 4; k++) entry._r[k] = m.r[node * 4 + k];
          entry.translation = entry._t;
          entry.rotation = entry._r;
          entry.scale = entry._s;
        } else {
          entry.translation = entry.rotation = entry.scale = undefined;
        }
        entry.weights = mw ? m.morphEntries[node].weights : undefined;
        output.set(node, entry);
      }
      return output;
    };
    record.clipSampler = graph;
    return graph;
  }

  // A graph model's skinned morph targets fold in primitive-local space before
  // skinning, so the allocation-free pose path keeps them — both static
  // Model.MorphWeights overrides and animated morph weights from GSA2 or clip
  // "weights" channels. Returns false when an entry is rigid and needs the
  // general path's node transforms.
  function agFoldSkinnedMorphs(rec: any, m?: any) {
    const entries = rec.morphTargets;
    for (let i = 0; i < entries.length; i++) if (!entries[i] || !entries[i].skinned) return false;
    const api = window.__gosx_scene3d_gltf_api || rec.morphApi;
    if (!api || typeof api.applyMorphPose !== "function") return false;
    let animatedWeights: any = null;
    if (m && (m.morphMap.size > 0 || m.hadMorphAnim)) {
      animatedWeights = m.morphMap;
      m.hadMorphAnim = m.morphMap.size > 0;
    }
    api.applyMorphPose(entries, animatedWeights, null, rec.model && rec.model.morphWeights);
    return true;
  }

  function agModelFor(graph: any, record: any) {
    if (graph.model && graph.model.record === record) return graph.model;
    const clips = record.__animGraphClips;
    if (!clips) {
      agLoadRecordClips(record);
      return null;
    }
    graph.model = agCreateModel(record, clips);
    return graph.model;
  }

  // Fallback for a record created before this chunk could capture its clips
  // (the animation chunk loaded first): parse the model's animations again.
  function agLoadRecordClips(record: any) {
    if (record.__animGraphClipLoad) return;
    const api = window.__gosx_scene3d_gltf_api;
    const src = record.model && typeof record.model.src === "string" ? record.model.src : "";
    if (!api || typeof api.sceneLoadGLTFModel !== "function" || !src) return;
    record.__animGraphClipLoad = Promise.resolve(api.sceneLoadGLTFModel(src)).then(function(asset: any) {
      record.__animGraphClips = asset && Array.isArray(asset.animations) ? asset.animations : [];
      record.poseDirty = true;
    }, function(error: any) {
      console.warn("[gosx] animation graph could not load clips for", src, error && error.message ? error.message : error);
    });
  }

  function agRecordIndex(state: any) {
    const skins = Array.isArray(state._modelSkins) ? state._modelSkins : [];
    let index = state._animGraphIndex;
    if (!index || index.skins !== skins || index.length !== skins.length) {
      index = { skins, length: skins.length, byID: new Map<string, any>() };
      for (let i = 0; i < skins.length; i++) {
        const r = skins[i];
        if (r && r.id && r.clipSampler) index.byID.set(r.id, r);
      }
      state._animGraphIndex = index;
    }
    return index;
  }

  const AG_APPLIED = [{ applied: true, pending: false }, { applied: true, pending: true }];

  // The mount's live transform patch, kept from the last applyClipFrame call
  // so a record that hydrates between frames starts where its last frame put
  // it.
  let agPatchModel: any = null;
  // One reused patch keeps a 22-player frame free of garbage.
  const agRootPatch = { x: 0, y: 0, z: 0, rotationY: 0 };

  // agPlaceRecord moves a record to its holder's root: a world position and a
  // rotation about +Y. The model's other rotations and its scale stay as
  // declared. The mount's live patch updates the model's fields and its root
  // transform together.
  function agPlaceRecord(state: any, record: any, holder: any) {
    if (!holder.hasRoot || typeof agPatchModel !== "function") return;
    agRootPatch.x = holder.root[0]; agRootPatch.y = holder.root[1]; agRootPatch.z = holder.root[2];
    agRootPatch.rotationY = holder.root[3];
    agPatchModel(state, record, agRootPatch);
  }

  // agApply runs inside the mount's applyClipFrame with the mount's own scene
  // state and pose function, so it can find records and re-skin them.
  function agApply(state: any, frame: any, applyPose: any, patchModel?: any) {
    if (typeof patchModel === "function") agPatchModel = patchModel;
    const pending = Boolean(state._modelHydrationPromise || state._modelHydrationUncommitted);
    const index = agRecordIndex(state);
    for (let i = 0; i < frame.count; i++) {
      const record = index.byID.get(frame.models[i].id);
      if (!record && !pending) return { applied: false, reason: "unknown-model", id: frame.models[i].id };
    }
    // Models whose IK reaches another model's bones pose after the models
    // that do not, so their targets come from this frame's poses.
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < frame.count; i++) {
        const src = frame.models[i];
        if (agReachesOthers(src) !== (pass === 1)) continue;
        const holder = agHolder(state, src.id);
        if (src.hasRoot) { holder.root.set(src.root); holder.hasRoot = true; }
        else holder.hasRoot = false;
        if ((src.springEpoch >>> 0) !== (holder.springEpoch >>> 0)) {
          holder.springEpoch = src.springEpoch >>> 0;
          if (holder.springEpoch !== 0) holder.springResetCount = (holder.springResetCount | 0) + 1;
        }
        // A placement-only entry keeps the held pose: the serial stays, so
        // the evaluator re-skins the last pose at the new root.
        holder.state = state;
        const record = index.byID.get(src.id);
        // Place first: whether this frame repeats the held pose depends on
        // where the model now stands.
        if (record) agPlaceRecord(state, record, holder);
        if (!src.hold && !agFrameUnchanged(record, holder, src)) {
          holder.data = agCopyModel(holder.data, src, frame);
          holder.serial++;
        }
        if (!record) continue;
        agInstallSampler(state, record, holder);
        applyPose(record, 0, false);
        // The pose just written is current for the new placement, so the
        // mount's next animation pass has nothing to redo for this record.
        record.poseDirty = false;
      }
    }
    return AG_APPLIED[pending ? 1 : 0];
  }

  // agFrameUnchanged is true when a full frame entry repeats the held one for
  // a settled model, so keeping the held data (and its serial) poses exactly
  // as copying it would: the evaluator then only re-skins for the placement.
  function agFrameUnchanged(record: any, holder: any, src: any) {
    const graph = record && record.clipSampler;
    const m = graph && graph.__animGraph ? graph.model : null;
    if (!m || !m.settled || !m.posed || m.record !== record || !holder.data || m.posedSerial !== holder.serial) return false;
    if (m.posedScales !== (record.jointScales || null)) return false;
    // Only an unmoved model qualifies: a re-skin at a new placement rounds
    // differently from a full evaluation there, so a moved one evaluates.
    if (!agReskinCurrent(m, record.rootTransform || null)) return false;
    return agSameFrame(holder.data, src);
  }

  function agReachesOthers(model: any) {
    for (let k = 0; k < model.ikCount; k++) if (model.ik[k].flags & 8) return true;
    return false;
  }

  // agBoneTarget writes the world position of another model's canonical bone
  // plus an offset in that bone's frame into out, or returns false when the
  // model, its rig or the bone is not available.
  function agBoneTarget(holder: any, entry: any, out: Float64Array) {
    const state = holder.state;
    if (!state || !entry.otherID) return false;
    const record = agRecordIndex(state).byID.get(entry.otherID);
    const sampler = record && record.clipSampler;
    const other = sampler && sampler.__animGraph ? sampler.model : null;
    if (!other || !other.rig || !other.posed) return false;
    const node = other.rig.map.bone.get(RIG_BONES[entry.bone]);
    if (node === undefined || !other.reached[node]) return false;
    const q = agBoneQuat;
    ikWorldRot(other.world, node * 16, q, 0);
    ikRotateVec(out, q[0], q[1], q[2], q[3], entry.offset[0], entry.offset[1], entry.offset[2]);
    out[0] += other.world[node * 16 + 12]; out[1] += other.world[node * 16 + 13]; out[2] += other.world[node * 16 + 14];
    if (entry.flags & 64) {
      ikCapsule[6] = 0;
      const from = other.rig.map.bone.get(RIG_BONES[entry.capsuleFrom]);
      const to = other.rig.map.bone.get(RIG_BONES[entry.capsuleTo]);
      if (from !== undefined && to !== undefined && other.reached[from] && other.reached[to]) {
        const ax = other.world[from * 16 + 12], ay = other.world[from * 16 + 13], az = other.world[from * 16 + 14];
        const bx = other.world[to * 16 + 12], by = other.world[to * 16 + 13], bz = other.world[to * 16 + 14];
        const fraction = entry.capsuleFraction;
        ikCapsule[0] = ax; ikCapsule[1] = ay; ikCapsule[2] = az;
        ikCapsule[3] = ax + fraction * (bx - ax); ikCapsule[4] = ay + fraction * (by - ay); ikCapsule[5] = az + fraction * (bz - az);
        ikCapsule[6] = entry.capsuleRadius;
      }
    }
    return true;
  }
  const agBoneQuat = new Float64Array(4);

  // Wrap the animation API once it exists: capture each sampled record's
  // clips, install the graph sampler on records that already have frame data,
  // and route graph frames that arrive through applyClipFrame.
  function agPatchAnimationAPI(api: any) {
    if (!api || api.__animGraphPatched) return;
    api.__animGraphPatched = true;
    const configure = api.configureSampledRecord;
    if (typeof configure === "function") {
      api.configureSampledRecord = function(state: any, record: any, clips: any[], instanceModel: any) {
        const result = configure.apply(this, arguments);
        if (record) {
          record.__animGraphClips = clips;
          const holders = state && state._animGraphHolders;
          const holder = holders && record.id ? holders.get(record.id) : null;
          if (holder) agPlaceRecord(state, record, holder);
          if (holder && holder.data) agInstallSampler(state, record, holder);
        }
        return result;
      };
    }
    const applyClipFrame = api.applyClipFrame;
    api.applyClipFrame = function(state: any, models: any, applyPose: any, patchModel?: any) {
      if (models && models[AG_MARKER] === true) {
        const result = agApply(state, models.frame, applyPose, patchModel);
        models.result = result;
        if (models.handle) agStates.set(models.handle, state);
        return result;
      }
      return applyClipFrame.apply(this, arguments);
    };
  }

  // The animation chunk assigns window.__gosx_scene3d_animation_api when it
  // runs. If it has not run yet, patch the object as it is assigned, so
  // records created later carry their clips.
  function agHookAnimationAPI() {
    const existing = window.__gosx_scene3d_animation_api;
    if (existing) { agPatchAnimationAPI(existing); return; }
    let value: any = undefined;
    try {
      Object.defineProperty(window, "__gosx_scene3d_animation_api", {
        configurable: true,
        enumerable: true,
        get() { return value; },
        set(next) { value = next; agPatchAnimationAPI(next); },
      });
    } catch (_error) {}
  }

  // ---------------------------------------------------------------------------
  // Public API on window.__gosx.scene3d
  // ---------------------------------------------------------------------------

  const agStates = new WeakMap<any, any>();
  const agDecode = agCreateDecoder();
  const agMarker: any = { [AG_MARKER]: true, frame: null, result: null, handle: null };
  let agCommandRequested = false;

  function agHandle(target: any) {
    const ok = (h: any) => Boolean(h && h.__gosxScene3DCommandReady === true && typeof h.applyClipFrame === "function");
    if (ok(target)) return target;
    if (target && ok(target.__gosxScene3DHandle)) return target.__gosxScene3DHandle;
    const id = typeof target === "string" ? target.trim() : target && typeof target.id === "string" ? target.id.trim() : "";
    if (!id) return null;
    const mount = typeof document !== "undefined" && document.getElementById ? document.getElementById(id) as any : null;
    if (mount && ok(mount.__gosxScene3DHandle)) return mount.__gosxScene3DHandle;
    const engines = window.__gosx && window.__gosx.engines;
    const engine = engines && typeof engines.get === "function" ? engines.get(id) : null;
    return engine && ok(engine.handle) ? engine.handle : null;
  }

  const AG_NOT_READY = { applied: false, pending: false, reason: "not-ready" };

  // dispatchAnimationFrame(target, bytes) applies one frame synchronously.
  // It returns {applied, pending} or {applied: false, reason}; "not-ready"
  // means retry with the next frame (the command bridge or the target mount is
  // still loading).
  function agDispatch(target: any, bytes: any, out?: any, mids = false) {
    const result = agDispatchFrame(target, bytes);
    if (out && typeof out.length === "number" && out.length >= AG_BATCH_HEADER) agWriteFeedbackBatch(target, result, out, mids);
    return result;
  }

  function agDispatchFrame(target: any, bytes: any) {
    const handle = agHandle(target);
    if (!handle) return AG_NOT_READY;
    if (!window.__gosx_scene3d_command_bridge) {
      if (!agCommandRequested && window.__gosx && window.__gosx.scene3d && typeof window.__gosx.scene3d.whenReady === "function") {
        agCommandRequested = true;
        Promise.resolve(window.__gosx.scene3d.whenReady(target)).catch(function() { agCommandRequested = false; });
      }
      return AG_NOT_READY;
    }
    const animationApi = window.__gosx_scene3d_animation_api;
    if (!animationApi || typeof animationApi.applyClipFrame !== "function") return AG_NOT_READY;
    agPatchAnimationAPI(animationApi);
    let frame;
    try {
      frame = agDecode(bytes);
    } catch (error: any) {
      return { applied: false, pending: false, reason: String(error && error.message || error) };
    }
    agLastBatch.target = target; agLastBatch.count = frame.count;
    for (let i = 0; i < frame.count; i++) agLastBatch.ids[i] = frame.models[i].id;
    agMarker.frame = frame; agMarker.result = null; agMarker.handle = handle;
    try {
      handle.applyClipFrame(agMarker);
    } catch (error: any) {
      const reason = agMarker.result && agMarker.result.reason ? agMarker.result.reason : String(error && error.message || error);
      return { applied: false, pending: false, reason };
    }
    return agMarker.result || AG_NOT_READY;
  }

  // Batched feedback. When dispatchAnimationFrame gets a Float64Array as its
  // third argument it fills it with one record per model of the frame, in
  // frame order, so the caller crosses the Go/JS boundary once per frame:
  //   out[0] status: 0 applied, 1 not applied (the result carries the reason)
  //   out[1] floats used, or, when out is too small, the floats needed
  //   out[2] model count
  //   out[3] layout version, 1 (a runtime that predates batching leaves it 0)
  //   then per model: n, then n feedback floats (n is 0 when it has none)
  // A buffer that is too small holds only the header; animationFeedbackBatch
  // (target, out) writes the same records for the last frame into a larger one.
  const AG_BATCH_HEADER = 4;
  // The last applied frame's target and model IDs, reused every frame.
  const agLastBatch = { target: null as any, ids: [] as string[], count: 0 };

  function agWriteFeedbackBatch(target: any, result: any, out: any, mids = false) {
    out[0] = result && result.applied ? 0 : 1;
    out[1] = AG_BATCH_HEADER; out[2] = 0; out[3] = 1;
    if (out[0] !== 0) return;
    agFillFeedbackBatch(out, mids);
  }

  function agFillFeedbackBatch(out: any, mids = false) {
    const last = agLastBatch;
    const handle = last.count > 0 ? agHandle(last.target) : null;
    const state = handle ? agStates.get(handle) : null;
    const holders = state && state._animGraphHolders ? state._animGraphHolders : null;
    let need = AG_BATCH_HEADER;
    for (let i = 0; i < last.count; i++) {
      const holder = holders ? holders.get(last.ids[i]) : null;
      need += 1 + (holder ? holder.feedbackCount + (mids === true ? (holder.midCount || 0) : 0) : 0);
    }
    if (need > out.length) { out[1] = need; return; }
    let at = AG_BATCH_HEADER;
    for (let i = 0; i < last.count; i++) {
      const holder = holders ? holders.get(last.ids[i]) : null;
      const n = holder ? holder.feedbackCount + (mids === true ? (holder.midCount || 0) : 0) : 0;
      out[at++] = n;
      for (let k = 0; k < n; k++) out[at++] = holder.feedback[k];
    }
    out[1] = at;
    out[2] = last.count;
  }

  function agFeedbackBatch(target: any, out: any, mids = false) {
    if (!out || typeof out.length !== "number" || out.length < AG_BATCH_HEADER || agLastBatch.target !== target) return 0;
    out[0] = 0; out[1] = AG_BATCH_HEADER; out[2] = 0; out[3] = 1;
    agFillFeedbackBatch(out, mids);
    return out[1];
  }

  // animationFeedback(target, modelID, out) copies the model's last feedback
  // into out (a Float64Array) and returns the number of values, or 0.
  function agFeedback(target: any, id: any, out: any) {
    const handle = agHandle(target);
    const state = handle ? agStates.get(handle) : null;
    const holder = state && state._animGraphHolders ? state._animGraphHolders.get(String(id)) : null;
    if (!holder || !holder.feedbackCount || !out || typeof out.length !== "number") return 0;
    const count = Math.min(holder.feedbackCount, out.length);
    for (let i = 0; i < count; i++) out[i] = holder.feedback[i];
    return count;
  }

  // agMeasure fully re-evaluates a posed model (or every graph model of the
  // mount, for id "*") `iterations` times and returns the mean microseconds
  // per iteration, or -1. Mode "reskin" times only the re-skin a skipped,
  // moving model pays instead. Browsers coarsen
  // performance.now() on pages that are not cross-origin isolated (Chrome to
  // 100 us), so the per-frame EvalMicros feedback is only meaningful as a
  // long average; this loop gives tools and tests a stable figure. The IK
  // smoothing state does not advance (the frame serial is unchanged).
  function agMeasure(target: any, id: any, iterations: any, mode?: any) {
    const handle = agHandle(target);
    const state = handle ? agStates.get(handle) : null;
    if (!state) return -1;
    const samplers: any[] = [];
    agRecordIndex(state).byID.forEach(function(record: any, key: string) {
      const sampler = record && record.clipSampler;
      if (sampler && sampler.__animGraph && sampler.model && sampler.holder.data && (id === "*" || key === String(id))) samplers.push(sampler);
    });
    if (!samplers.length) return -1;
    const n = Math.max(1, Math.min(100000, Math.floor(Number(iterations) || 1)));
    const start = performance.now();
    const reskin = mode === "reskin";
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < samplers.length; k++) {
        const m = samplers[k].model;
        if (reskin) agReskin(m, m.record.rootTransform || null);
        else agEvaluate(m, samplers[k].holder, true);
      }
    }
    return ((performance.now() - start) * 1000) / n;
  }

  if (typeof window !== "undefined") {
    agHookAnimationAPI();
    const namespace = window.__gosx || (window.__gosx = {});
    const scene3d = namespace.scene3d || (namespace.scene3d = {});
    scene3d.defineAnimationRig = agDefineRig;
    scene3d.dispatchAnimationFrame = agDispatch;
    scene3d.animationFeedback = agFeedback;
    scene3d.animationFeedbackBatch = agFeedbackBatch;
  }
