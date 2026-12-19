// 05a — the page's one audio mixer (window.__gosx.audioMixer).
//
// Chunks: bootstrap.js, bootstrap-lite.js, bootstrap-runtime.js (after 05-document-env.ts,
// whose gosxNumber, gosxAudioClamp01 and gosxAudioVector3 helpers it shares). It cannot be lazy:
// sound must start an AudioContext synchronously inside the user gesture that calls it.

  // The page's one audio mixer. Every GoSX audio path (clips from
  // window.__gosx.audio, the arcade synth, streamed <audio> elements, and the
  // Go game/audio package) shares this AudioContext and these buses:
  //   sources -> bus gain -> master gain -> compressor -> destination
  // Each bus gain is volume * duck, or 0 while muted. Volumes and mutes are data
  // first, so settings applied before the first user gesture survive until the
  // context exists.
  const GOSX_MIXER_STANDARD_BUSES = ["music", "sfx", "voice", "ui"];
  const gosxMixerState = {
    context: null,
    master: null,
    compressor: null,
    buses: new Map(),
    listeners: new Set(),
    followsCamera: true,
    cameraKey: "",
    pose: null,
    listenerValues: null,
    reverb: { duration: 1.8, decay: 2.5, wet: 0.35, inNode: null, convolver: null, wetNode: null },
    impulseCache: new Map(),
    impulseCacheLimit: 4,
  };

  function gosxMixerBusID(id) {
    return String(id || "master").trim() || "master";
  }

  function gosxMixerBus(id, parent) {
    const key = gosxMixerBusID(id);
    let bus = gosxMixerState.buses.get(key);
    if (!bus) {
      bus = {
        id: key,
        parent: key === "master" ? "" : gosxMixerBusID(parent),
        volume: 1,
        muted: false,
        ducks: new Map(),
        node: null,
        filter: null,
        filterNode: null,
        limiter: null,
        limiterNode: null,
        reverbSend: 0,
        reverbSendNode: null,
      };
      gosxMixerState.buses.set(key, bus);
    }
    // An existing bus keeps its registered parent: ordinary lookups
    // (volume, mute, duck, filter, input) pass "master" here and must not
    // reparent a nested bus. Registration goes through
    // gosxMixerRegisterBus below.
    return bus;
  }

  // gosxMixerRegisterBus is the registration path: it creates the bus (with
  // the given parent) or, when the parent actually changes, updates it and
  // rewires an already-built node to the new parent.
  function gosxMixerRegisterBus(id, parent) {
    const bus = gosxMixerBus(id, parent);
    const key = gosxMixerBusID(id);
    if (key !== "master" && parent) {
      const newParent = gosxMixerBusID(parent);
      if (newParent !== bus.parent) {
        bus.parent = newParent;
        if (bus.node) {
          gosxMixerWireBus(bus);
        }
      }
    }
    return bus;
  }

  function gosxMixerEffective(bus) {
    if (bus.muted) {
      return 0;
    }
    let duck = 1;
    bus.ducks.forEach(function(amount) {
      duck = Math.min(duck, amount);
    });
    return bus.volume * duck;
  }

  function gosxMixerApply(bus, seconds) {
    if (!bus.node || !bus.node.gain) {
      return;
    }
    const value = gosxMixerEffective(bus);
    const param = bus.node.gain;
    const context = gosxMixerState.context;
    const constant = Math.max(0.001, seconds === undefined ? 0.015 : seconds);
    if (context && typeof param.setTargetAtTime === "function") {
      if (typeof param.cancelScheduledValues === "function") {
        param.cancelScheduledValues(context.currentTime || 0);
      }
      param.setTargetAtTime(value, context.currentTime || 0, constant / 3);
    } else {
      param.value = value;
    }
  }

  function gosxMixerNotify(bus) {
    const detail = { bus: bus.id, volume: bus.volume, muted: bus.muted, effective: gosxMixerEffective(bus) };
    gosxMixerState.listeners.forEach(function(listener) {
      try {
        listener(detail);
      } catch (_error) {}
    });
  }

  function gosxMixerBusTarget(bus) {
    if (!bus) return null;
    if (bus.id === "master") {
      return gosxMixerState.compressor || (gosxMixerState.context && gosxMixerState.context.destination) || null;
    }
    const parent = gosxMixerBus(bus.parent || "master");
    gosxMixerBuildNode(parent);
    return parent.node || null;
  }

  function gosxMixerWireBus(bus) {
    const context = gosxMixerState.context, target = gosxMixerBusTarget(bus);
    if (!context || !bus.node || !target) return;
    bus.node.disconnect();
    if (bus.filterNode) bus.filterNode.disconnect();
    if (bus.limiterNode) bus.limiterNode.disconnect();
    let out = bus.node;
    const f = bus.filter;
    if (f && typeof context.createBiquadFilter === "function") {
      const fn = bus.filterNode || (bus.filterNode = context.createBiquadFilter());
      fn.type = f.type || "lowpass";
      if (fn.frequency) fn.frequency.value = gosxNumber(f.frequency, 1000);
      if (fn.Q && f.Q !== undefined) fn.Q.value = gosxNumber(f.Q, 1);
      if (fn.gain && f.gain !== undefined) fn.gain.value = gosxNumber(f.gain, 0);
      out.connect(fn);
      out = fn;
    } else {
      bus.filterNode = null;
    }
    const lim = bus.limiter;
    if (lim && typeof context.createDynamicsCompressor === "function") {
      const ln = bus.limiterNode || (bus.limiterNode = context.createDynamicsCompressor());
      if (ln.threshold) ln.threshold.value = gosxNumber(lim.threshold, -3);
      if (ln.knee) ln.knee.value = gosxNumber(lim.knee, 6);
      if (ln.ratio) ln.ratio.value = gosxNumber(lim.ratio, 12);
      if (ln.attack) ln.attack.value = gosxNumber(lim.attack, 0.002);
      if (ln.release) ln.release.value = gosxNumber(lim.release, 0.12);
      out.connect(ln);
      out = ln;
    } else {
      bus.limiterNode = null;
    }
    out.connect(target);
    const rs = bus.reverbSendNode;
    if (bus.reverbSend > 0 && bus.id !== "master") {
      const revIn = gosxMixerEnsureReverb();
      if (revIn) {
        const s = rs || (bus.reverbSendNode = context.createGain());
        s.disconnect();
        s.gain.value = bus.reverbSend;
        out.connect(s);
        s.connect(revIn);
      }
    } else if (rs) {
      rs.disconnect();
      bus.reverbSendNode = null;
    }
  }

  function gosxMixerBuildImpulse(context, duration, decay) {
    if (!context || typeof context.createBuffer !== "function") {
      return null;
    }
    const rate = context.sampleRate || 44100;
    const len = Math.max(1, Math.floor(rate * Math.max(0.05, gosxNumber(duration, 1.8))));
    const exp = Math.max(0.1, gosxNumber(decay, 2.5));
    const cache = gosxMixerState.impulseCache;
    const key = rate + ":" + len + ":" + exp;
    if (cache.has(key)) {
      const cached = cache.get(key);
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    const buf = context.createBuffer(2, len, rate);
    let seed = 0x12345678;
    for (let ch = 0; ch < 2; ch++) {
      const data = typeof buf.getChannelData === "function" ? buf.getChannelData(ch) : null;
      if (!data) continue;
      for (let i = 0; i < len; i++) {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        const noise = ((seed >>> 0) / 4294967295) * 2 - 1;
        data[i] = noise * Math.pow(1 - i / len, exp);
      }
    }
    cache.set(key, buf);
    while (cache.size > gosxMixerState.impulseCacheLimit) {
      cache.delete(cache.keys().next().value);
    }
    return buf;
  }

  function gosxMixerEnsureReverb() {
    const ctx = gosxMixerState.context, rev = gosxMixerState.reverb;
    if (!ctx || typeof ctx.createConvolver !== "function" || typeof ctx.createGain !== "function") return null;
    if (!rev.inNode) {
      const master = gosxMixerBus("master");
      gosxMixerBuildNode(master);
      rev.inNode = ctx.createGain();
      rev.convolver = ctx.createConvolver();
      rev.wetNode = ctx.createGain();
      rev.wetNode.gain.value = rev.wet;
      rev.convolver.buffer = gosxMixerBuildImpulse(ctx, rev.duration, rev.decay);
      rev.inNode.connect(rev.convolver);
      rev.convolver.connect(rev.wetNode);
      if (master.node) rev.wetNode.connect(master.node);
    }
    return rev.inNode;
  }

  function gosxMixerConfigureReverb(options) {
    const rev = gosxMixerState.reverb, opts = options || {};
    if (opts.duration > 0) rev.duration = gosxNumber(opts.duration, rev.duration);
    if (opts.decay > 0) rev.decay = gosxNumber(opts.decay, rev.decay);
    if (opts.wet !== undefined) rev.wet = gosxAudioClamp01(opts.wet, rev.wet);
    const ctx = gosxMixerState.context;
    if (!ctx) return true;
    if (!gosxMixerEnsureReverb()) return false;
    if (rev.wetNode && rev.wetNode.gain) rev.wetNode.gain.value = rev.wet;
    if (rev.convolver && (opts.duration > 0 || opts.decay > 0)) rev.convolver.buffer = gosxMixerBuildImpulse(ctx, rev.duration, rev.decay);
    return true;
  }

  function gosxMixerSetBusFilter(id, options) {
    const bus = gosxMixerBus(id, "master");
    bus.filter = !options || !options.type || options.type === "none" ? null : {
      type: String(options.type),
      frequency: gosxNumber(options.frequency, 1000),
      Q: options.Q !== undefined ? gosxNumber(options.Q, 1) : 1,
      gain: options.gain !== undefined ? gosxNumber(options.gain, 0) : 0,
    };
    if (bus.node) gosxMixerWireBus(bus);
    return true;
  }

  function gosxMixerSetBusLimiter(id, options) {
    const bus = gosxMixerBus(id, "master");
    bus.limiter = !options ? null : {
      threshold: Math.max(-100, Math.min(0, gosxNumber(options.threshold, -3))),
      knee: Math.max(0, Math.min(40, gosxNumber(options.knee, 6))),
      ratio: Math.max(1, Math.min(20, gosxNumber(options.ratio, 12))),
      attack: Math.max(0, Math.min(1, gosxNumber(options.attack, 0.002))),
      release: Math.max(0, Math.min(1, gosxNumber(options.release, 0.12))),
    };
    if (bus.node) gosxMixerWireBus(bus);
    return true;
  }

  function gosxMixerSetBusReverbSend(id, amount) {
    const bus = gosxMixerBus(id, "master");
    if (bus.id === "master") return (bus.reverbSend = 0);
    bus.reverbSend = gosxAudioClamp01(amount, 0);
    if (bus.node) gosxMixerWireBus(bus);
    return bus.reverbSend;
  }

  function gosxMixerBuildNode(bus) {
    const context = gosxMixerState.context;
    if (!context || bus.node || typeof context.createGain !== "function") {
      return;
    }
    bus.node = context.createGain();
    bus.node.gain.value = gosxMixerEffective(bus);
    if (bus.id === "master") {
      gosxMixerState.master = bus.node;
      let tail = bus.node;
      if (typeof context.createDynamicsCompressor === "function") {
        const compressor = context.createDynamicsCompressor();
        if (compressor.threshold) compressor.threshold.value = -12;
        if (compressor.knee) compressor.knee.value = 18;
        if (compressor.ratio) compressor.ratio.value = 3;
        if (compressor.attack) compressor.attack.value = 0.008;
        if (compressor.release) compressor.release.value = 0.2;
        bus.node.connect(compressor);
        tail = compressor;
        gosxMixerState.compressor = compressor;
      }
      tail.connect(context.destination);
      if (bus.filter || bus.limiter || bus.reverbSend > 0) {
        gosxMixerWireBus(bus);
      }
      return;
    }
    const parent = gosxMixerBus(bus.parent || "master");
    gosxMixerBuildNode(parent);
    if (parent.node) {
      if (bus.filter || bus.limiter || bus.reverbSend > 0) {
        gosxMixerWireBus(bus);
      } else {
        bus.node.connect(parent.node);
      }
    }
  }

  // gosxMixerContext returns the shared AudioContext, creating it on first use.
  // options ({sampleRate, latencyHint}) apply only to that first creation; a
  // caller that needs a specific rate compares context.sampleRate afterwards.
  function gosxMixerContext(options) {
    if (gosxMixerState.context) {
      return gosxMixerState.context;
    }
    const Ctor = gosxAudioContextConstructor();
    if (!Ctor) {
      return null;
    }
    try {
      const settings = {};
      if (options && options.sampleRate > 0) settings.sampleRate = options.sampleRate;
      if (options && options.latencyHint) settings.latencyHint = options.latencyHint;
      gosxMixerState.context = new Ctor(settings);
    } catch (_error) {
      gosxMixerState.context = null;
      return null;
    }
    Array.from(gosxMixerState.buses.values()).forEach(gosxMixerBuildNode);
    if (gosxMixerState.pose) {
      gosxMixerSetListener(gosxMixerState.pose[0], gosxMixerState.pose[1], gosxMixerState.pose[2]);
    }
    return gosxMixerState.context;
  }

  // gosxMixerInput returns the node a source connects to for bus id. An
  // unknown id registers a new bus under master. Null without WebAudio.
  function gosxMixerInput(id) {
    const context = gosxMixerContext();
    if (!context) {
      return null;
    }
    const bus = gosxMixerBus(id, "master");
    gosxMixerBuildNode(bus);
    return bus.node;
  }

  function gosxMixerSetVolume(id, volume) {
    const bus = gosxMixerBus(id, "master");
    bus.volume = gosxAudioClamp01(volume, 1);
    gosxMixerApply(bus);
    gosxMixerNotify(bus);
    return bus.volume;
  }

  function gosxMixerSetMuted(id, muted) {
    const bus = gosxMixerBus(id, "master");
    bus.muted = Boolean(muted);
    gosxMixerApply(bus);
    gosxMixerNotify(bus);
    return bus.muted;
  }

  // gosxMixerDuck lowers bus id to the linear factor amount (0..1) over attack
  // seconds. key names the ducker, so two callers do not undo each other; the
  // lowest factor wins. gosxMixerUnduck(id, key, release) restores the bus.
  function gosxMixerDuck(id, amount, attack, key) {
    const bus = gosxMixerBus(id, "master");
    bus.ducks.set(String(key || "default"), gosxAudioClamp01(amount, 1));
    gosxMixerApply(bus, gosxNumber(attack, 0.05));
    gosxMixerNotify(bus);
  }

  function gosxMixerUnduck(id, key, release) {
    const bus = gosxMixerBus(id, "master");
    bus.ducks.delete(String(key || "default"));
    gosxMixerApply(bus, gosxNumber(release, 0.3));
    gosxMixerNotify(bus);
  }

  function gosxMixerSnapshot() {
    const out = {};
    gosxMixerState.buses.forEach(function(bus, id) {
      out[id] = { volume: bus.volume, muted: bus.muted, effective: gosxMixerEffective(bus), parent: bus.parent };
    });
    return out;
  }

  // gosxMixerRouteElement sends a media element's sound through bus id, so
  // streamed audio obeys the same volume, mute and duck state as clips. It
  // returns false (and leaves the element alone) when WebAudio is missing.
  function gosxMixerRouteElement(element, id) {
    const context = gosxMixerContext();
    if (!context || !element || typeof context.createMediaElementSource !== "function") {
      return false;
    }
    if (element.__gosxMixerSource) {
      return true;
    }
    const input = gosxMixerInput(id);
    if (!input) {
      return false;
    }
    try {
      const source = context.createMediaElementSource(element);
      source.connect(input);
      element.__gosxMixerSource = source;
      return true;
    } catch (_error) {
      return false;
    }
  }

  function gosxMixerListenerParam(param, value, time, endTime) {
    if (param && typeof param.linearRampToValueAtTime === "function" && endTime > time) {
      if (typeof param.cancelScheduledValues === "function") param.cancelScheduledValues(time);
      if (typeof param.setValueAtTime === "function") param.setValueAtTime(typeof param.value === "number" ? param.value : value, time);
      param.linearRampToValueAtTime(value, endTime);
    } else if (param && typeof param.setValueAtTime === "function") {
      param.setValueAtTime(value, time);
    } else if (param) {
      param.value = value;
    }
  }

  // gosxMixerSetListener places the shared AudioListener. Call it each frame
  // with the camera's position, forward direction and up vector.
  function gosxMixerSetListener(position, forward, up) {
    // Do not create the AudioContext just to move a listener: browsers keep a
    // new context suspended until a user gesture, and frames run before one.
    gosxMixerState.pose = [position, forward, up];
    const context = gosxMixerState.context;
    const listener = context && context.listener;
    if (!listener) {
      return false;
    }
    const p = gosxAudioVector3(position) || { x: 0, y: 0, z: 0 };
    const f = gosxAudioVector3(forward) || { x: 0, y: 0, z: -1 };
    const u = gosxAudioVector3(up) || { x: 0, y: 1, z: 0 };
    const now = context.currentTime || 0;
    const values = [p.x, p.y, p.z, f.x, f.y, f.z, u.x, u.y, u.z];
    const previous = gosxMixerState.listenerValues;
    if (previous && values.every(function(value, i) { return Math.abs(value - previous[i]) < 0.0001; })) return false;
    gosxMixerState.listenerValues = values;
    const rampEnd = now + 0.016;
    if (listener.positionX) {
      gosxMixerListenerParam(listener.positionX, p.x, now, rampEnd);
      gosxMixerListenerParam(listener.positionY, p.y, now, rampEnd);
      gosxMixerListenerParam(listener.positionZ, p.z, now, rampEnd);
      gosxMixerListenerParam(listener.forwardX, f.x, now, rampEnd);
      gosxMixerListenerParam(listener.forwardY, f.y, now, rampEnd);
      gosxMixerListenerParam(listener.forwardZ, f.z, now, rampEnd);
      gosxMixerListenerParam(listener.upX, u.x, now, rampEnd);
      gosxMixerListenerParam(listener.upY, u.y, now, rampEnd);
      gosxMixerListenerParam(listener.upZ, u.z, now, rampEnd);
    } else {
      if (typeof listener.setPosition === "function") listener.setPosition(p.x, p.y, p.z);
      if (typeof listener.setOrientation === "function") listener.setOrientation(f.x, f.y, f.z, u.x, u.y, u.z);
    }
    return true;
  }

  // gosxMixerRotate applies a Scene3D camera's X, Y, Z rotation to v, the same
  // order sceneRotatePoint uses to take camera space to world space.
  function gosxMixerRotate(v, rx, ry, rz) {
    let y = v[1] * Math.cos(rx) - v[2] * Math.sin(rx);
    let z = v[1] * Math.sin(rx) + v[2] * Math.cos(rx);
    let x = v[0] * Math.cos(ry) + z * Math.sin(ry);
    z = -v[0] * Math.sin(ry) + z * Math.cos(ry);
    const nx = x * Math.cos(rz) - y * Math.sin(rz);
    const ny = x * Math.sin(rz) + y * Math.cos(rz);
    return { x: nx, y: ny, z };
  }

  // gosxMixerFollowCamera moves the listener to a Scene3D camera ({x, y, z,
  // rotationX, rotationY, rotationZ}). The renderer calls it every frame; it
  // does nothing while following is off (gosxMixerAPI.followCamera(false)) and
  // skips a camera that has not moved.
  function gosxMixerFollowCamera(camera) {
    if (!gosxMixerState.followsCamera || !camera) {
      return false;
    }
    const rx = gosxNumber(camera.rotationX, 0);
    const ry = gosxNumber(camera.rotationY, 0);
    const rz = gosxNumber(camera.rotationZ, 0);
    const key = [camera.x, camera.y, camera.z, rx, ry, rz].join(",");
    if (key === gosxMixerState.cameraKey) {
      return false;
    }
    gosxMixerState.cameraKey = key;
    return gosxMixerSetListener(
      { x: gosxNumber(camera.x, 0), y: gosxNumber(camera.y, 0), z: gosxNumber(camera.z, 0) },
      gosxMixerRotate([0, 0, -1], rx, ry, rz),
      gosxMixerRotate([0, 1, 0], rx, ry, rz),
    );
  }

  const gosxMixerAPI = {
    followCamera: function(enabled) {
      gosxMixerState.followsCamera = enabled !== false;
      gosxMixerState.cameraKey = "";
    },
    updateCamera: gosxMixerFollowCamera,
    buses: ["master"].concat(GOSX_MIXER_STANDARD_BUSES),
    context: gosxMixerContext,
    input: gosxMixerInput,
    registerBus: function(id, parent) {
      gosxMixerRegisterBus(id, parent);
    },
    setVolume: gosxMixerSetVolume,
    volume: function(id) {
      return gosxMixerBus(id).volume;
    },
    setMuted: gosxMixerSetMuted,
    muted: function(id) {
      return gosxMixerBus(id).muted;
    },
    duck: gosxMixerDuck,
    unduck: gosxMixerUnduck,
    setBusFilter: gosxMixerSetBusFilter,
    clearBusFilter: function(id) {
      return gosxMixerSetBusFilter(id, null);
    },
    setBusLimiter: gosxMixerSetBusLimiter,
    clearBusLimiter: function(id) {
      return gosxMixerSetBusLimiter(id, null);
    },
    configureReverb: gosxMixerConfigureReverb,
    setBusReverbSend: gosxMixerSetBusReverbSend,
    snapshot: gosxMixerSnapshot,
    routeElement: gosxMixerRouteElement,
    setListener: gosxMixerSetListener,
    onChange: function(listener) {
      if (typeof listener !== "function") {
        return function() {};
      }
      gosxMixerState.listeners.add(listener);
      return function() {
        gosxMixerState.listeners.delete(listener);
      };
    },
  };
  gosxMixerBus("master");
  GOSX_MIXER_STANDARD_BUSES.forEach(function(id) {
    gosxMixerBus(id, "master");
  });
  window.__gosx = window.__gosx || {};
  window.__gosx.audioMixer = gosxMixerAPI;
