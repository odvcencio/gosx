// mount-wasm-motion.ts — one mount's motion programs in the WebAssembly motion kernel.
//
// A scene can declare two programs: transform motion, which is opt-in through
// window.__gosx_motion_wasm, and material motion, which runs whenever it is
// declared. Both load, tick and decode the same way; they differ in when they
// load and in what a sampled channel is written to.

interface SceneMotionTrack {
  handle: number; // kernel handle; 0 = not loaded, -1 = disabled and never retried
  refs?: { target?: any[]; prop?: any[] } | null;
  f64?: Float64Array;
  u8?: Uint8Array;
}

function createSceneWasmMotion(sceneState: any, props: any, motion: { reducedMotion: boolean }) {
  const transforms: SceneMotionTrack = { handle: 0 }, materials: SceneMotionTrack = { handle: 0 };
  let materialSource = "";

  function program(name: "motionProgram" | "materialMotionProgram"): string {
    const value = (props.scene || props)[name];
    return typeof value === "string" ? value.trim() : "";
  }

  function allocate(track: SceneMotionTrack, length: number) {
    track.f64 = new Float64Array(length);
    track.u8 = new Uint8Array(track.f64.buffer);
  }

  function load(track: SceneMotionTrack, source: string) {
    track.handle = window.__gosx_motion_load(sceneBase64Decode(source));
    track.refs = track.handle >= 1 ? window.__gosx_motion_refs?.(track.handle) : null;
    allocate(track, 256);
  }

  function release(track: SceneMotionTrack, nextHandle: number) {
    if (track.handle >= 1) window.__gosx_motion_unload?.(track.handle);
    track.handle = nextHandle;
    track.refs = null;
  }

  // Hands every channel sampled at timeSeconds to apply, and returns the length
  // of the sample. Absolute-time sampling permits a buffer grow and retick.
  function sample(track: SceneMotionTrack, timeSeconds: number,
      apply: (target: any, prop: any, arity: number, width: number, f: Float64Array, at: number) => void): number {
    const tick = () => window.__gosx_motion_tick(track.handle, timeSeconds, motion.reducedMotion === true, track.u8);
    const { target, prop } = track.refs!;
    let count = tick();
    if (count > track.f64!.length) {
      allocate(track, count);
      count = Math.min(tick(), count);
    }
    const f = track.f64!;
    for (let i = 0; i + 3 <= count;) {
      const arity = f[i + 2];
      // motion.ValueArity ordinal → component width: Scalar=0→1, Vec2=1→2,
      // Vec3=2→3, Vec4=3→4, Quat=4→4, Color=5→4.
      const width = arity >= 3 ? 4 : arity + 1;
      const targetRef = target?.[f[i]], propRef = prop?.[f[i + 1]], at = i + 3;
      if (at + width > count) break;
      i = at + width;
      if (targetRef != null && propRef != null) apply(targetRef, propRef, arity, width, f, at);
    }
    return count;
  }

  return {
    // Whether a declared material program still has frames to give.
    materialsMove(): boolean {
      const source = program("materialMotionProgram");
      return Boolean(source) && (materials.handle >= 0 || source !== materialSource);
    },
    // Transform motion on the JS scene-state path. Shared engine bundles
    // already include transforms evaluated by client/vm and return earlier.
    applyTransforms(timeSeconds: number) {
      if (transforms.handle < 0 || !window.__gosx_motion_wasm || typeof window.__gosx_motion_load !== "function") return;
      if (!transforms.refs) {
        const source = program("motionProgram");
        if (source) load(transforms, source);
        if (!transforms.refs) { transforms.handle = -1; return; }
      }
      const commands: any[] = [];
      sample(transforms, timeSeconds, (ref, prop, arity, width, f, at) => {
        if (prop === "rotation" && arity === 4 && window.__gosx_scene3d_hierarchy_api?.spin(sceneState, ref, timeSeconds, f, at)) return;
        let data = null;
        if (prop === "position" && width >= 3) {
          data = { x: f[at], y: f[at + 1], z: f[at + 2] };
        } else if (prop === "scale" && width >= 3) {
          data = { scaleX: f[at], scaleY: f[at + 1], scaleZ: f[at + 2] };
        } else if (prop === "rotation" && arity === 4) {
          const e = sceneQuatToEulerXYZ(f[at], f[at + 1], f[at + 2], f[at + 3]);
          data = { rotationX: e.x, rotationY: e.y, rotationZ: e.z };
        }
        if (data) commands.push({ kind: SCENE_CMD_SET_TRANSFORM, objectId: ref, data });
      });
      if (commands.length > 0) applySceneCommands(sceneState, commands);
    },
    // Sample native material tracks before bundle creation so Selena sees the
    // current uniforms.
    applyMaterials(timeSeconds: number) {
      const source = program("materialMotionProgram");
      if (source !== materialSource) {
        release(materials, 0);
        materialSource = source;
      }
      if (!source || materials.handle < 0 || typeof window.__gosx_motion_load !== "function") return;
      if (materials.handle === 0) {
        try { load(materials, source); } catch (_error) {}
        if (!materials.refs) return release(materials, -1);
      }
      const count = sample(materials, timeSeconds, (meshID, uniformName, _arity, width, f, at) => {
        const value = width === 1 ? f[at] : Array.prototype.slice.call(f, at, at + width);
        if (window.__gosx_scene3d_motion_api?.material(sceneState, String(meshID), uniformName, value)) return;
        const uniforms = sceneResolveMaterialUniforms(sceneState, meshID);
        if (uniforms) uniforms[uniformName] = value;
      });
      if (!(count > 0)) release(materials, -1);
    },
    dispose() {
      if (transforms.refs) release(transforms, -1);
      transforms.handle = -1;
      release(materials, -1);
    },
  };
}
