// mount-controls.ts — the built-in camera controls: orbit, fly, pointer lock and inertia.
// @ts-check
//
// setupSceneBuiltInControls attaches the pointer, wheel and key listeners and
// returns a handle. The handle is the ONLY way outside code reaches this
// state: an earlier version let the managed control-forms camera callback read
// flyMode, controls and cancelOrbitInertia directly, which threw
// ReferenceError because those are locals of setupSceneBuiltInControls.
//
// This file is a gate candidate: a scene with Controls "none" runs none of it.

/**
 * @typedef {object} GoSXSceneControlState
 * @property {string} mode
 * @property {boolean} active
 * @property {() => void} dispose
 */
  function normalizeSceneControlsMode(value: any) {
    switch (String(value || "").trim().toLowerCase()) {
      case "orbit":
        return "orbit";
      case "first-person":
      case "firstperson":
      case "fps":
        return "first-person";
      case "fly":
      case "free":
      case "free-camera":
        return "fly";
      default:
        return "";
    }
  }

  //
  function sceneWalkEnabled(props: any) {
    return props && normalizeSceneControlsMode(props.controls) === "first-person" && props.walk && typeof props.walk === "object" && !Array.isArray(props.walk);
  }

  //
  function sceneVesselEnabled(props: any) {
    return props && props.vessel && typeof props.vessel === "object" && typeof props.vessel.nodeId === "string" && props.vessel.nodeId.length > 0;
  }

  // One predicate picks the ocean quality tier for the shader (mount frame meta) and the vessel's water query.
  function sceneLowHardware() {
    //
    return gosxLowEndHardware((navigator as any).deviceMemory, navigator.hardwareConcurrency);
  }

  //
  function sceneRunFrameGuard(callback: any, args: any, shouldRecover: any, recover: any) {
    try { return callback.apply(null, args); } catch (error) { if (shouldRecover()) recover(); throw error; }
  }

  //
  function sceneControlController(handle: any) {
    return handle && handle.controller;
  }

  //
  function applySceneMotionBindings(bundle: any, sceneState: any, controlHandle: any) {
    applyMotionBindingsToRuntimeBundle.call(null, bundle, sceneState, sceneControlController(controlHandle));
    return bundle;
  }

  function motionSceneCameraProperty() {
    const property = arguments[0];
    const parts = String(property || "").split("."), group = parts.length > 1 ? parts[0] : "", field = parts[parts.length - 1];
    if (group === "rotation" && ["x", "y", "z"].includes(field)) return "rotation" + field.toUpperCase();
    return ["x", "y", "z", "fov", "near", "far", "zoom", "rotationX", "rotationY", "rotationZ"].includes(field) ? field : "";
  }

  function sceneMotionObjects() {
    const motion = window.__gosx && window.__gosx.motion;
    let objects = arguments[0];
    const state = arguments[1], clock = arguments[2];
    // Direct mounts bypass the VM clip sampler. Resolve translations before
    // baking bounds so the renderer and physics see the same world pose.
    if (Number.isFinite(clock) && state?.animations?.length) {
      for (const clip of state.animations) {
        const time = clip.duration > 0 ? clock % clip.duration : clock;
        for (const channel of clip.channels) {
          const { property, interpolation, times, values, targetID } = channel;
          if (property !== "translation" || (interpolation !== "LINEAR" && interpolation !== "STEP") ||
              !times.length || values.length !== 3 * times.length) continue;
          const index = typeof targetID === "number" ? targetID : objects.findIndex((object = { id: "" }) => object.id === targetID);
          const base = arguments[0][index];
          if (!base) continue;
          let lo = 0, hi = times.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (times[mid] <= time) lo = mid + 1;
            else hi = mid;
          }
          const a = Math.max(0, lo - 1), b = Math.min(lo, times.length - 1);
          const mix = interpolation === "STEP" || a === b ? 0 : (time - times[a]) / (times[b] - times[a]);
          const offset = (axis = 0) => values[3 * a + axis] + mix * (values[3 * b + axis] - values[3 * a + axis]);
          if (objects === arguments[0]) objects = objects.slice();
          objects[index] = { ...base, x: base.x + offset(0), y: base.y + offset(1), z: base.z + offset(2) };
        }
      }
    }
    return motion && motion._sceneObjects ? motion._sceneObjects(objects, state) : objects;
  }

  function applyMotionBindingsToRuntimeBundle() {
    const bundle = arguments[0], sceneState = arguments[1], controls = arguments[2];
    const layers = sceneState?._gosxMotionRuntimeBindings;
    if (!bundle || !layers?.values) return;
    const materials = new Map();
    let cameraOverride = false;
    for (const layer of layers.values()) {
      for (const item of layer.values()) {
        if (item.binding.target === "camera") {
          const field = motionSceneCameraProperty.call(null, item.binding.property);
          if (field) { if (!bundle.camera) bundle.camera = {}; bundle.camera[field] = item.value; cameraOverride = true; }
        } else {
          const apply = window.__gosx.motion._sceneBinding;
          if (apply) apply(bundle, item.binding, item.value, materials);
          // Finite timelines use validated canonical properties and can run
          // without the optional scalar-track adapters.
          else if (item.binding.target === "sceneNode") for (const object of bundle.meshObjects || []) {
            if (object.id === item.binding.node) object[item.binding.property] = item.value;
          }
        }
      }
    }
    if (cameraOverride) applySceneControlsCamera(controls, bundle.camera);
  }

  function attachSceneMotionBridge() {
    const mount = arguments[0], sceneState = arguments[1], scheduleRender = arguments[2];
    const motion = window.__gosx && window.__gosx.motion;
    if (!motion || typeof motion.attachScene !== "function") return function() {};
    return motion.attachScene(mount, {
      write: function() {
        const binding = arguments[0], value = arguments[1], programToken = arguments[2] || "motion";
        /** @type {Map<object|string, Map<string, any>>} */
        const layers = sceneState._gosxMotionRuntimeBindings || (sceneState._gosxMotionRuntimeBindings = new Map());
        let entries = layers.get(programToken);
        if (!entries) { entries = new Map(); layers.set(programToken, entries); }
        if ((binding.target === "sceneNode" || binding.target === "camera") && ["position", "scale", "rotation"].includes(binding.property)) {
          if (!Array.isArray(value) || value.length !== (binding.property === "rotation" ? 4 : 3) || value.some(component => !Number.isFinite(component))) return;
          let components = value;
          if (binding.property === "rotation") {
            const euler = sceneQuatToEulerXYZ(value[0], value[1], value[2], value[3]);
            components = [euler.x, euler.y, euler.z];
          }
          for (let i = 0; i < 3; i++) {
            const property = binding.property + "." + ["x", "y", "z"][i];
            const key = [binding.target, binding.node || "", property].join("|");
            const entry = entries.get(key);
            if (entry) entry.value = components[i];
            else entries.set(key, {key, binding: Object.assign({}, binding, {property}), value: components[i]});
          }
          return;
        }
        const key = [binding.target, binding.node || "", binding.property || ""].join("|");
        entries.set(key, { key, binding: Object.assign({}, binding), value });
      },
      pin: function() {
        const pin = arguments[0], elementRect = arguments[1], sceneRect = arguments[2], programToken = arguments[3] || "motion";
        if (!(sceneRect.width > 0) || !(sceneRect.height > 0)) return false;
        const camera = sceneState.camera || {}, distance = Math.max(0.01, Math.abs(sceneNumber(camera.z, 6)));
        const worldHeight = 2 * distance * Math.tan(sceneNumber(camera.fov, 75) * Math.PI / 360);
        const x = sceneNumber(camera.x, 0) + (elementRect.left + elementRect.width * 0.5 - sceneRect.left - sceneRect.width * 0.5) * worldHeight / sceneRect.height;
        const y = sceneNumber(camera.y, 0) + (sceneRect.top + sceneRect.height * 0.5 - elementRect.top - elementRect.height * 0.5) * worldHeight / sceneRect.height;
        const layers = sceneState._gosxMotionRuntimeBindings || (sceneState._gosxMotionRuntimeBindings = new Map());
        let entries = layers.get(programToken);
        if (!entries) { entries = new Map(); layers.set(programToken, entries); }
        const node = String(pin.node || "");
        const xKey = ["sceneNode", node, "position.x"].join("|");
        const yKey = ["sceneNode", node, "position.y"].join("|");
        const oldX = entries.get(xKey), oldY = entries.get(yKey);
        const changed = !oldX || !oldY || !Object.is(oldX.value, x) || !Object.is(oldY.value, y);
        entries.set(xKey, { key: xKey, binding: { target: "sceneNode", node: node, property: "position.x" }, value: x });
        entries.set(yKey, { key: yKey, binding: { target: "sceneNode", node: node, property: "position.y" }, value: y });
        return changed;
      },
      disposeProgram: function() {
        const layers = sceneState._gosxMotionRuntimeBindings;
        if (!layers?.delete?.(arguments[0] || "motion")) return;
        const baseCamera = sceneState.camera;
        let camera = baseCamera && typeof baseCamera === "object" ? Object.assign({}, baseCamera) : {};
        let hasCameraOverride = false;
        for (const layer of layers.values()) for (const item of layer.values()) if (item.binding.target === "camera") {
          const field = motionSceneCameraProperty.call(null, item.binding.property);
          if (field) {
            if (!camera || typeof camera !== "object") camera = {};
            camera[field] = item.value;
            hasCameraOverride = true;
          }
        }
        if (!hasCameraOverride) camera = baseCamera;
        applySceneControlsCamera(sceneState._gosxMotionController, camera);
        scheduleRender("motion-dispose");
      },
      invalidate: function() { scheduleRender("motion-binding"); },
    });
  }

  function sceneMotionRequestFrame() {
    const callback = arguments[0];
    const scheduler = window.__gosx && window.__gosx.motion && window.__gosx.motion.scheduler;
    if (scheduler && typeof scheduler.request === "function") return scheduler.request(callback);
    if (typeof window.requestAnimationFrame === "function") return window.requestAnimationFrame(callback);
    return setTimeout(function() { callback(Date.now()); }, 16);
  }

  function sceneControlsTarget(props: any) {
    const raw = props && props.controlTarget && typeof props.controlTarget === "object" ? props.controlTarget : null;
    return {
      x: sceneNumber(raw && raw.x, 0),
      y: sceneNumber(raw && raw.y, 0),
      z: sceneNumber(raw && raw.z, 0),
    };
  }

  // sceneControlsFollowCameraCommands runs after SetCamera commands wrote the
  // scene camera (applySceneCommands writes only the scene state). Built-in
  // controls keep their own orbit or fly state, so the last camera command,
  // with its orbit settings, goes through them as handle.setCamera does. It
  // reports whether a camera command was present.
  //
  function sceneControlsFollowCameraCommands(controls: any, sceneState: any, commands: any) {
    let hasCamera = false;
    for (const command of commands) {
      if (!command || command.kind !== 5) continue;
      hasCamera = true;
      sceneControlsApplyOrbit(controls, command.data && command.data.orbit);
    }
    if (!hasCamera) return false;
    applySceneControlsCamera(controls, sceneState.camera);
    return true;
  }

  // The camera command a mount eases: the batch's last camera command, when it
  // carries TransitionMS above zero. Returns that command's camera and the rest
  // of the batch, or null when the batch has no such command.
  //
  function sceneSplitEasedCamera(commands: any) {
    for (let index = commands.length - 1; index >= 0; index--) {
      const command = commands[index];
      if (!command || command.kind !== 5) continue;
      if (!(sceneNumber(command.data && command.data.transitionMS, 0) > 0)) return null;
      const rest = commands.slice();
      rest.splice(index, 1);
      return { camera: command.data, rest };
    }
    return null;
  }

  // The pose at progress (0..1) of a move from one camera to another: the
  // fields, the cubic-bezier(.4, 0, .2, 1) curve and the end state of
  // scene.CameraTransition.Sample, without its FOVArc. A portrait lens is an
  // override, so it eases only between two overrides.
  const SCENE_CAMERA_EASE = { kind: 4, args: [0.4, 0, 0.2, 1] };
  const SCENE_CAMERA_MOVE_FIELDS = ["x", "y", "z", "rotationX", "rotationY", "rotationZ", "fov", "portraitFOV", "left", "right", "top", "bottom", "zoom", "near", "far"];
  //
  function sceneCameraBetween(from: any, to: any, progress: any) {
    const ease = window.__gosx.motion?.ease;
    const eased = ease ? ease(progress, SCENE_CAMERA_EASE) : progress;
    const camera = Object.assign({}, to, { transitionMS: 0 });
    for (const key of SCENE_CAMERA_MOVE_FIELDS) {
      const start = sceneNumber(from[key], to[key]);
      camera[key] = start + (to[key] - start) * eased;
    }
    if (!(from.portraitFOV > 0 && to.portraitFOV > 0)) camera.portraitFOV = to.portraitFOV;
    return camera;
  }

  // sceneCameraMoveStop ends the move in progress on a scene state, if any. A
  // player's drag, wheel or key calls it so the controls take the camera back.
  //
  function sceneCameraMoveStop(state: any) {
    if (state) state._cameraMove = null;
  }

  // sceneCameraMover eases a mounted scene's camera. A camera with TransitionMS
  // above zero moves over that many milliseconds, stepped on the page's frames,
  // so a Go caller makes one call per move and not one per frame. A later
  // camera replaces the move, starting from the pose on screen; one without
  // TransitionMS cuts and ends it. A call for the pose the move is already
  // heading to keeps the move, but its orbit target and limits still apply.
  // Reduced motion and a change of camera kind cut. Each step is reported with
  // the reason of the call that began the move, so a move the input signal
  // started stays quiet on the output signal as its cut would. The host
  // supplies the mount's seams: state is the scene state, which holds the move,
  // current(null) is the pose on screen, cut(camera, reason) sets a camera at
  // once, and reduced() and alive() read the motion preference and the mount.
  //
  function sceneCameraMover(host: any) {
    const state = host.state;
    return {
      stop() { sceneCameraMoveStop(state); },
      //
      apply(camera: any, reason: any) {
        if (!(sceneNumber(camera.transitionMS, 0) > 0)) { state._cameraMove = null; return host.cut(camera, reason); }
        const from = host.current(null), to = normalizeSceneCamera(camera, from);
        if (host.reduced() || from.kind !== to.kind) { state._cameraMove = null; return host.cut(camera, reason); }
        const heading = state._cameraMove && sceneCameraEquivalent(state._cameraMove.to, to);
        if (!heading) state._cameraMove = null;
        // The orbit target and limits change first, as for a cut; the pose stays put.
        from.portraitFOV = sceneNumber(state.camera.portraitFOV, 0);
        const settled = host.cut(Object.assign({}, from, { orbit: camera.orbit }), reason);
        if (heading || sceneCameraEquivalent(from, to)) return settled;
        const move = state._cameraMove = { start: sceneNowMilliseconds(), to };
        const step = () => {
          if (state._cameraMove !== move || !host.alive()) return;
          const progress = (sceneNowMilliseconds() - move.start) / to.transitionMS;
          const done = !(progress < 1) || host.reduced();
          if (done) state._cameraMove = null; else sceneMotionRequestFrame.call(null, step);
          host.cut(done ? Object.assign({}, to, { transitionMS: 0 }) : sceneCameraBetween(from, to, progress), reason);
        };
        sceneMotionRequestFrame.call(null, step);
        return true;
      },
    };
  }

  // The orbit target now in effect: the controller's, which a camera command or
  // pan may have moved since mount, else the mount-time prop.
  //
  function sceneControlsCurrentTarget(controls: any, props: any) {
    return controls && controls.target ? Object.assign({}, controls.target) : sceneControlsTarget(props);
  }

  function sceneScrollViewportHeight() {
    const scrollingElement = document.scrollingElement || document.documentElement || document.body;
    const visualViewport = window.visualViewport;
    return Math.max(1, sceneNumber(
      visualViewport && visualViewport.height,
      sceneNumber(window.innerHeight, sceneNumber(scrollingElement && scrollingElement.clientHeight, 0)),
    ));
  }

  function sceneScrollTop() {
    const scrollingElement = document.scrollingElement || document.documentElement || document.body;
    const visualViewport = window.visualViewport;
    const visualViewportTop = sceneNumber(visualViewport && visualViewport.pageTop, NaN);
    if (Number.isFinite(visualViewportTop)) {
      return Math.max(0, visualViewportTop);
    }
    return Math.max(0, sceneNumber(
      window.scrollY,
      sceneNumber(window.pageYOffset, sceneNumber(scrollingElement && scrollingElement.scrollTop, 0)),
    ));
  }

  function sceneScrollMax() {
    const scrollingElement = document.scrollingElement || document.documentElement || document.body;
    const scrollHeight = Math.max(
      sceneNumber(scrollingElement && scrollingElement.scrollHeight, 0),
      sceneNumber(document.documentElement && document.documentElement.scrollHeight, 0),
      sceneNumber(document.body && document.body.scrollHeight, 0),
    );
    return Math.max(1, scrollHeight - sceneScrollViewportHeight());
  }

  function sceneUpdateScrollCameraMetrics(scrollCamera: any, includeMax?: any, activeInput?: any) {
    if (!scrollCamera) {
      return;
    }
    scrollCamera._scrollTop = sceneScrollTop();
    if (includeMax || !Number.isFinite(sceneNumber(scrollCamera._scrollMax, NaN))) {
      scrollCamera._scrollMax = sceneScrollMax();
    }
    if (activeInput) {
      scrollCamera._activeInputUntil = sceneNowMilliseconds() + 180;
    }
  }

  function sceneAdvanceScrollCamera(scrollCamera: any) {
    if (!scrollCamera) {
      return;
    }
    const scrollTop = sceneNumber(scrollCamera._scrollTop, 0);
    const scrollMax = Math.max(1, sceneNumber(scrollCamera._scrollMax, 1));
    const usesRange = scrollCamera.start !== scrollCamera.end;
    scrollCamera._progress = usesRange ? Math.pow(Math.min(1, Math.max(0, scrollTop / scrollMax)), 0.5) : 0;
    var target = usesRange ? (scrollCamera._progress || 0) : 0;
    var current = sceneNumber(scrollCamera._smoothProgress, target);
    if (sceneNumber(scrollCamera._activeInputUntil, 0) >= sceneNowMilliseconds()) {
      current = target;
    } else if (Math.abs(target - current) < 0.0005) {
      current = target;
    } else {
      const now = sceneNowMilliseconds(), dt = Math.min(0.1, Math.max(0.001, (now - sceneNumber(scrollCamera._lastSmoothMS, now - 16.67)) / 1000));
      scrollCamera._lastSmoothMS = now;
      current += (target - current) * (1 - Math.exp(-5 * dt));
    }
    scrollCamera._smoothProgress = current;
  }

  // A normalized, renderer-owned signal for materials that need to react to
  // the scroll camera entering the scene. This intentionally follows the
  // smoothed progress rather than raw scrollTop, so every backend receives the
  // same calm value and material activity cannot jump ahead of the camera.
  // A camera without a declared scroll range has no proximity signal.
  function sceneCameraProximityValue(scrollCamera: any) {
    if (!scrollCamera || scrollCamera.start === scrollCamera.end) {
      return 0;
    }
    const progress = sceneNumber(
      scrollCamera._smoothProgress,
      sceneNumber(scrollCamera._progress, 0),
    );
    return Math.max(0, Math.min(1, progress));
  }

  function sceneCurrentControlCamera(controls: any, sourceCamera: any, scrollCamera: any) {
    var cam;
    if (controls && controls.currentCamera) {
      controls.syncCamera(sourceCamera);
      cam = Object.assign({}, controls.currentCamera()); // scrolling and zoom change a copy
      // An orthographic camera has no field of view: a zoom by angle scales its zoom.
      if (cam.kind === "orthographic" && cam._gosxZoomFOV) {
        const authored = sceneRenderCamera(sourceCamera), half = Math.PI / 360;
        cam.zoom = authored.zoom * Math.tan((authored.fov || 75) * half) / Math.tan(cam.fov * half);
      }
    } else if (controls && controls.mode === "orbit") {
      syncSceneControlsFromCamera(controls, sourceCamera);
      cam = controls.orbit ? sceneOrbitCamera(controls.orbit, sourceCamera) : sceneRenderCamera(sourceCamera);
    } else if (controls && (controls.mode === "first-person" || controls.mode === "fly")) {
      syncSceneControlsFromCamera(controls, sourceCamera);
      cam = controls.fly ? sceneFlyCamera(controls.fly, sourceCamera) : sceneRenderCamera(sourceCamera);
    } else {
      cam = sceneRenderCamera(sourceCamera);
    }
    if (scrollCamera && scrollCamera.start !== scrollCamera.end) {
      var progress = sceneNumber(scrollCamera._smoothProgress, sceneNumber(scrollCamera._progress, 0));
      cam.z = scrollCamera.start + progress * (scrollCamera.end - scrollCamera.start);
    }
    if (scrollCamera && scrollCamera.offset) {
      var scrollTop = sceneNumber(scrollCamera._scrollTop, 0);
      cam.x += scrollTop * sceneNumber(scrollCamera.offset.x, 0);
      cam.y += scrollTop * sceneNumber(scrollCamera.offset.y, 0);
      cam.z += scrollTop * sceneNumber(scrollCamera.offset.z, 0);
    }
    return cam;
  }

  function sceneBundleWithCameraOverride(bundle: any, camera: any) {
    if (!bundle) {
      return bundle;
    }
    const targetCamera = sceneRenderCamera(camera);
    const sourceCamera = sceneRenderCamera(bundle.camera);
    if (sceneCameraEquivalent(targetCamera, sourceCamera)) {
      return bundle;
    }
    return Object.assign({}, bundle, {
      camera: targetCamera,
      sourceCamera: sourceCamera,
    });
  }
