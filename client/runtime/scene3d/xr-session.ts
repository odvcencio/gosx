// WebXR for Scene3D, on WebGL2 and WebGPU.
//
// attachSceneXR(mount, props) serves scene.XR: it shows an enter button when the
// device supports the session, and while the session runs it drives the mount's
// frames (handle.setFrameDriver) with one view per eye and turns controller and
// hand rays into the scene's own pointer events.
//
// startSceneXR is the lower-level adapter for a page that draws each view itself.
// XR interfaces are structural so this module works with DOM libs that omit WebXR.

import "./webgl-views.ts";

type XRLike = any;

export interface SceneXRView {
  backend: SceneXRBackend;
  eye: string;
  viewport: { x: number; y: number; width: number; height: number };
  viewMatrix: Float32Array;
  projectionMatrix: Float32Array;
  transform: unknown;
  frame: unknown;
  time: number;
  framebuffer: unknown;
  subImage?: unknown;
  colorTexture?: unknown;
  depthStencilTexture?: unknown;
}

export type SceneXRBackend = "webgl2" | "webgpu";

export interface SceneXRSessionOptions {
  gl?: WebGL2RenderingContext;
  device?: unknown;
  backend?: SceneXRBackend;
  xr?: XRLike;
  mode?: "immersive-vr" | "immersive-ar";
  referenceSpaceType?: string;
  requiredFeatures?: string[];
  optionalFeatures?: string[];
  // Clip distances in meters, handed to the session.
  depthNear?: number;
  depthFar?: number;
  // 0 (off) to 1 (strongest), where the device supports fixed foveation.
  foveation?: number;
  framebufferScale?: number;
  layerFactory?: (session: XRLike, gl: any) => XRLike;
  gpuBindingFactory?: (session: XRLike, device: unknown) => XRLike;
}

export interface SceneXROptions extends SceneXRSessionOptions {
  renderView(view: SceneXRView): void;
  onEnd?: () => void;
  onError?: (error: unknown) => void;
}

interface OpenedXR {
  session: XRLike;
  space: XRLike;
  spaceType: string;
  layer: XRLike;
  // The views of one frame, or null while the device has no pose.
  views(frame: XRLike): any[] | null;
}

// openSceneXR requests a session and builds its layer and reference space. The
// request happens before the first await, so a click handler may call it.
async function openSceneXR(options: SceneXRSessionOptions, onSession: (session: XRLike) => void): Promise<OpenedXR> {
  const backend = options.backend ?? (options.gl ? "webgl2" : "webgpu");
  const gl = options.gl as (WebGL2RenderingContext & { makeXRCompatible?: () => Promise<void> }) | undefined;
  const xr = options.xr ?? (globalThis.navigator as any)?.xr;
  if (!xr?.requestSession) throw new Error("WebXR is unavailable");
  const requested = options.referenceSpaceType ?? "local-floor";
  const spaces = [requested, "local-floor", "local"].filter((type, index, all) => all.indexOf(type) === index);
  const required = (options.requiredFeatures ?? []).concat(backend === "webgpu" ? ["webgpu"] : []);
  const optional = (options.optionalFeatures ?? []).concat(spaces.filter(type => type !== "local" && type !== "viewer"));
  const init: Record<string, unknown> = { optionalFeatures: optional.filter((f, i) => optional.indexOf(f) === i && !required.includes(f)) };
  if (required.length) init.requiredFeatures = required;
  const session: XRLike = await xr.requestSession(options.mode ?? "immersive-vr", init);
  onSession(session);

  let layer: XRLike, binding: XRLike = null, format = "";
  const state: Record<string, unknown> = {};
  if (options.depthNear! > 0) state.depthNear = options.depthNear;
  if (options.depthFar! > 0) state.depthFar = options.depthFar;
  const scale = options.framebufferScale! > 0 ? options.framebufferScale : undefined;
  if (backend === "webgl2") {
    if (typeof gl!.makeXRCompatible === "function") await gl!.makeXRCompatible();
    layer = options.layerFactory ? options.layerFactory(session, gl)
      : new (globalThis as any).XRWebGLLayer(session, gl, scale ? { framebufferScaleFactor: scale } : undefined);
    state.baseLayer = layer;
  } else {
    binding = options.gpuBindingFactory
      ? options.gpuBindingFactory(session, options.device)
      : new (globalThis as any).XRGPUBinding(session, options.device);
    format = binding.getPreferredColorFormat?.() || (globalThis.navigator as any)?.gpu?.getPreferredCanvasFormat?.() || "bgra8unorm";
    layer = binding.createProjectionLayer({ colorFormat: format, depthStencilFormat: "depth24plus", ...(scale ? { scaleFactor: scale } : null) });
    state.layers = [layer];
  }
  if (typeof options.foveation === "number" && layer && "fixedFoveation" in layer) {
    layer.fixedFoveation = Math.max(0, Math.min(1, options.foveation));
  }
  session.updateRenderState(state);

  let space: XRLike, spaceType = "", spaceError: unknown;
  for (const type of spaces) {
    try { space = await session.requestReferenceSpace(type); spaceType = type; break; }
    catch (error) { spaceError = error; }
  }
  if (!spaceType) throw spaceError;

  const views = (frame: XRLike) => {
    const pose = frame.getViewerPose(space);
    if (!pose) return null;
    const out: any[] = [];
    for (const view of pose.views) {
      const subImage = backend === "webgpu" ? binding.getViewSubImage(layer, view) : undefined;
      const viewport = backend === "webgl2" ? layer.getViewport(view) : subImage?.viewport;
      if (!viewport) continue;
      let target: unknown = layer.framebuffer;
      if (backend === "webgpu") {
        const descriptor = subImage.getViewDescriptor?.();
        target = {
          colorView: subImage.colorTexture?.createView?.(descriptor),
          depthView: subImage.depthStencilTexture?.createView?.(descriptor),
          format,
        };
      }
      out.push({
        eye: view.eye, viewport: { x: viewport.x, y: viewport.y, width: viewport.width, height: viewport.height },
        viewMatrix: view.transform.inverse.matrix, projectionMatrix: view.projectionMatrix,
        transform: view.transform, target, subImage,
      });
    }
    return out.length ? out : null;
  };
  return { session, space, spaceType, layer, views };
}

export async function startSceneXR(options: SceneXROptions): Promise<{ session: XRLike; space: XRLike; end: () => Promise<void> }> {
  const backend = options?.backend ?? (options?.gl ? "webgl2" : "webgpu");
  if (backend === "webgl2" && !options?.gl) throw new TypeError("startSceneXR requires gl for WebGL2");
  if (backend === "webgpu" && !options?.device) throw new TypeError("startSceneXR requires device for WebGPU");
  if (typeof options.renderView !== "function") throw new TypeError("startSceneXR requires renderView");
  const gl = options.gl!;
  let session: XRLike;
  let ended = false;
  let frameHandle: number | null = null;
  let ending: Promise<void> | null = null;
  const report = (error: unknown) => { try { options.onError?.(error); } catch (_) {} };
  const cleanup = () => {
    if (ended) return;
    ended = true;
    if (frameHandle !== null) { try { session?.cancelAnimationFrame?.(frameHandle); } catch (_) {} frameHandle = null; }
    try { session?.removeEventListener?.("end", cleanup); } catch (_) {}
    try { options.onEnd?.(); } catch (error) { report(error); }
  };
  const end = async () => {
    if (ending) return ending;
    if (ended) return;
    ending = (async () => {
      try { if (session && !ended) await session.end(); }
      catch (error) { report(error); }
      finally { cleanup(); }
    })();
    return ending;
  };
  try {
    const opened = await openSceneXR(options, value => { session = value; session.addEventListener?.("end", cleanup); });
    if (ended) throw new Error("XR session ended during initialization");
    const draw = (time: number, frame: XRLike) => {
      frameHandle = null;
      if (ended) return;
      try {
        const views = opened.views(frame);
        if (views) {
          const web = backend === "webgl2";
          const oldFramebuffer = web ? gl.getParameter(gl.FRAMEBUFFER_BINDING) : null;
          const oldViewport = web ? gl.getParameter(gl.VIEWPORT) : null;
          const oldScissorBox = web ? gl.getParameter(gl.SCISSOR_BOX) : null;
          const scissorEnabled = web && gl.isEnabled(gl.SCISSOR_TEST);
          try {
            for (const view of views) {
              const viewport = view.viewport;
              if (web) {
                gl.bindFramebuffer(gl.FRAMEBUFFER, view.target);
                gl.enable(gl.SCISSOR_TEST);
                gl.viewport(viewport.x, viewport.y, viewport.width, viewport.height);
                gl.scissor(viewport.x, viewport.y, viewport.width, viewport.height);
              }
              options.renderView({
                backend, eye: view.eye, viewport, viewMatrix: view.viewMatrix,
                projectionMatrix: view.projectionMatrix, transform: view.transform, frame, time,
                framebuffer: web ? view.target : null,
                subImage: view.subImage, colorTexture: view.subImage?.colorTexture, depthStencilTexture: view.subImage?.depthStencilTexture,
              });
            }
          } finally {
            if (web) {
              gl.bindFramebuffer(gl.FRAMEBUFFER, oldFramebuffer);
              gl.viewport(oldViewport[0], oldViewport[1], oldViewport[2], oldViewport[3]);
              gl.scissor(oldScissorBox[0], oldScissorBox[1], oldScissorBox[2], oldScissorBox[3]);
              if (scissorEnabled) gl.enable(gl.SCISSOR_TEST); else gl.disable(gl.SCISSOR_TEST);
            }
          }
        }
      } catch (error) { report(error); void end(); return; }
      if (!ended && !ending) frameHandle = session.requestAnimationFrame(draw);
    };
    if (!ended && !ending) frameHandle = session.requestAnimationFrame(draw);
    return { session, space: opened.space, end };
  } catch (error) {
    report(error);
    if (session && !ended) {
      try { await session.end(); } catch (_) {}
      cleanup();
    }
    throw error;
  }
}

// Where the XR space sits in the scene: the head's first position goes to the
// scene camera and its first heading to the camera's, so the headset starts with
// the authored view. Pitch and roll stay the head's own, to keep the horizon level.
export function sceneXRPlacement(views: any[], camera: any) {
  const pose = (globalThis as any).__gosx_scene3d_views.pose;
  const eyes = views.map(view => pose(view.viewMatrix));
  const head = [0, 0, 0];
  for (const eye of eyes) { head[0]! += eye.x / eyes.length; head[1]! += eye.y / eyes.length; head[2]! += eye.z / eyes.length; }
  const w = eyes[0].world;
  const headYaw = Math.atan2(w[8], w[10]);
  const origin = [Number(camera?.x) || 0, Number(camera?.y) || 0, camera?.z == null ? 6 : Number(camera.z) || 0];
  const turn = (Number(camera?.rotationY) || 0) - headYaw;
  const c = Math.cos(turn), s = Math.sin(turn);
  const rotate = (x: number, y: number, z: number) => [c * x + s * z, y, c * z - s * x];
  const toScene = (x: number, y: number, z: number) => {
    const r = rotate(x - head[0]!, y - head[1]!, z - head[2]!);
    return { x: r[0]! + origin[0]!, y: r[1]! + origin[1]!, z: r[2]! + origin[2]! };
  };
  // The inverse placement, column-major: scene space to XR space.
  const back = [c * origin[0]! - s * origin[2]!, origin[1]!, c * origin[2]! + s * origin[0]!];
  const inverse = [c, 0, s, 0, 0, 1, 0, 0, -s, 0, c, 0, head[0]! - back[0]!, head[1]! - back[1]!, head[2]! - back[2]!, 1];
  return {
    // view = XR view * (scene to XR)
    view(viewMatrix: any) {
      const out = new Float32Array(16);
      for (let col = 0; col < 4; col++) for (let row = 0; row < 4; row++) {
        let sum = 0;
        for (let k = 0; k < 4; k++) sum += viewMatrix[k * 4 + row] * inverse[col * 4 + k]!;
        out[col * 4 + row] = sum;
      }
      return out;
    },
    ray(matrix: any) {
      const d = rotate(-matrix[8], -matrix[9], -matrix[10]);
      const length = Math.hypot(d[0]!, d[1]!, d[2]!) || 1;
      return { origin: toScene(matrix[12], matrix[13], matrix[14]), dir: { x: d[0]! / length, y: d[1]! / length, z: d[2]! / length } };
    },
  };
}

// Controller and hand rays reach the scene's picking as pointer presses that
// carry their ray, so a select runs the same handlers as a click.
function sceneXRInput(canvas: any, session: XRLike, space: XRLike, placement: () => any) {
  let pressed: any = null, clicked = false, frames = 0, hovering = false;
  const dispatch = (type: string, ray: any) => {
    const rect = canvas.getBoundingClientRect?.();
    const detail = { type, pointerId: 9001, pointerType: "xr", isPrimary: true, button: 0, gosxSceneRay: ray,
      clientX: rect ? rect.left + rect.width / 2 : 0, clientY: rect ? rect.top + rect.height / 2 : 0 };
    hovering = type !== "pointerleave";
    canvas.dispatchEvent(new (globalThis as any).CustomEvent("gosx:scene3d:xr-pointer", { detail }));
  };
  const ray = (source: any, frame: XRLike) => {
    const place = placement();
    const pose = place && source?.targetRaySpace && frame?.getPose?.(source.targetRaySpace, space);
    return pose ? place.ray(pose.transform.matrix) : null;
  };
  let lastRay: any = null;
  const cancel = () => {
    if (!pressed) return;
    pressed = null;
    dispatch("pointercancel", lastRay);
  };
  const listeners: Record<string, (event: any) => void> = {
    selectstart(event) {
      if (pressed) return; // one press at a time
      const next = ray(event.inputSource, event.frame);
      if (!next) return;
      pressed = event.inputSource; clicked = false; lastRay = next;
      dispatch("pointerdown", next);
    },
    select(event) { if (event.inputSource === pressed) clicked = true; },
    selectend(event) {
      if (event.inputSource !== pressed) return;
      lastRay = ray(event.inputSource, event.frame) || lastRay;
      if (!clicked) return cancel();
      pressed = null;
      dispatch("pointerup", lastRay);
    },
    inputsourceschange(event) { if (pressed && Array.from(event.removed || []).includes(pressed)) cancel(); },
  };
  for (const [name, listener] of Object.entries(listeners)) session.addEventListener?.(name, listener);
  return {
    // Hover follows the pressing source, or the first one that points. A pick
    // walks the scene on the CPU, so it runs every sixth frame.
    frame(frame: XRLike) {
      if (frames++ % 6) return;
      const source = pressed || Array.from<any>(session.inputSources || []).find(s => s.targetRayMode === "tracked-pointer");
      const next = source && ray(source, frame);
      if (next) { lastRay = next; dispatch("pointermove", next); }
      else if (hovering && !pressed) dispatch("pointerleave", lastRay);
    },
    cancel,
    dispose() {
      cancel();
      if (hovering) dispatch("pointerleave", lastRay);
      for (const [name, listener] of Object.entries(listeners)) session.removeEventListener?.(name, listener);
    },
  };
}

function sceneXRReport(level: string, message: string, fields: Record<string, unknown>) {
  (globalThis as any).window?.__gosx_emit?.(level, "scene3d", message, fields);
}

// enterSceneXR puts a mounted scene into a session. Call it from a click handler.
export async function enterSceneXR(mount: any, config: any = {}, options: Partial<SceneXRSessionOptions> & { onEnd?: () => void } = {}) {
  const handle = mount?.__gosxScene3DHandle;
  const canvas = mount?.querySelector?.("canvas");
  if (!handle?.setFrameDriver || !canvas) throw new Error("the Scene3D mount is not ready");
  const kind = mount.getAttribute("data-gosx-scene3d-renderer");
  const backend: SceneXRBackend = kind === "webgpu" ? "webgpu" : "webgl2";
  if (kind !== "webgl" && kind !== "webgpu") throw new Error("the " + kind + " renderer cannot draw a WebXR session");
  const camera = handle.getCamera?.() || {};
  const near = Number(camera.near) > 0 ? Number(camera.near) : 0.05;
  const far = Number(camera.far) > near ? Number(camera.far) : 1000;
  const setup: SceneXRSessionOptions = {
    backend, mode: config.mode || "immersive-vr", referenceSpaceType: config.referenceSpace || "local-floor",
    requiredFeatures: config.requiredFeatures, optionalFeatures: config.optionalFeatures,
    foveation: typeof config.foveation === "number" ? config.foveation : 1,
    framebufferScale: config.framebufferScale, depthNear: near, depthFar: far,
    gl: backend === "webgl2" ? canvas.getContext("webgl2") : undefined,
    device: backend === "webgpu" ? (globalThis as any).window?.__gosx_scene3d_webgpu_probe?.()?.device : undefined,
    ...options,
  };
  if (backend === "webgpu" && !setup.device) throw new Error("the WebGPU device is unavailable");

  let session: XRLike, ended = false, input: any = null, placement: any = null, space: XRLike = null;
  const endListeners = new Set<() => void>();
  const droppedBefore = mount.getAttribute("data-gosx-scene3d-dropped") || "";
  let reported = "";
  const cleanup = () => {
    if (ended) return;
    ended = true;
    input?.dispose();
    session?.removeEventListener?.("end", cleanup);
    session?.removeEventListener?.("visibilitychange", onVisibility);
    space?.removeEventListener?.("reset", onReset);
    if (reported) mount.setAttribute("data-gosx-scene3d-dropped", droppedBefore);
    mount.removeAttribute("data-gosx-scene3d-xr-visibility");
    mount.setAttribute("data-gosx-scene3d-xr", "ready");
    for (const listener of Array.from(endListeners)) listener();
    options.onEnd?.();
  };
  const end = async () => {
    if (ended) return;
    try { await session?.end(); } catch (error) { sceneXRReport("warn", "xr-end-failed", { error: String(error) }); }
    cleanup();
  };
  const onVisibility = () => {
    const state = session.visibilityState || "visible";
    mount.setAttribute("data-gosx-scene3d-xr-visibility", state);
    // A blurred or hidden session receives no input, so a press cannot finish.
    if (state !== "visible") input?.cancel();
  };
  const onReset = () => { placement = null; };
  // What the renderer could not draw per eye joins the scene's dropped list.
  const reportDropped = () => {
    const dropped = mount.getAttribute("data-gosx-scene3d-views-dropped") || "";
    if (!dropped || dropped === reported) return;
    reported = dropped;
    mount.setAttribute("data-gosx-scene3d-dropped", droppedBefore ? droppedBefore + "," + dropped : dropped);
    for (const feature of dropped.split(",")) sceneXRReport("warn", "renderer-feature-gap", { rendererKind: kind, feature, reason: "webxr" });
  };

  try {
    const opened = await openSceneXR(setup, value => { session = value; session.addEventListener?.("end", cleanup); });
    if (ended) throw new Error("XR session ended during initialization");
    // makeXRCompatible may lose the context, and the mount then replaces its renderer.
    if (mount.querySelector("canvas") !== canvas || mount.getAttribute("data-gosx-scene3d-renderer") !== kind) {
      throw new Error("the renderer changed while the session started");
    }
    space = opened.space;
    space.addEventListener?.("reset", onReset);
    session.addEventListener?.("visibilitychange", onVisibility);
    input = sceneXRInput(canvas, session, space, () => placement);
    const driver = {
      requestFrame(callback: (now: number, frame: any) => void) {
        const pending = { id: 0 };
        const tick = (time: number, frame: XRLike) => {
          if (ended) return;
          let views: any[] | null = null;
          try { views = opened.views(frame); }
          catch (error) { sceneXRReport("error", "xr-frame-failed", { error: String(error) }); void end(); return; }
          if (!views) { pending.id = session.requestAnimationFrame(tick); return; }
          placement ||= sceneXRPlacement(views, camera);
          // pageFov sizes screen-space widths as the page showed them.
          for (const view of views) { view.viewMatrix = placement.view(view.viewMatrix); view.pageFov = Number(camera.fov) || 75; }
          input.frame(frame);
          callback(time, { views, camera: (globalThis as any).__gosx_scene3d_views.cullCamera(views, { near, far }) });
          reportDropped();
        };
        pending.id = session.requestAnimationFrame(tick);
        return pending;
      },
      cancelFrame(pending: { id: number }) { session.cancelAnimationFrame?.(pending.id); },
      onEnd(listener: () => void) { endListeners.add(listener); return () => endListeners.delete(listener); },
      // The mount let go on its own: a swapped renderer, a failure or disposal.
      released(reason: string) { if (reason !== "ended") void end(); },
    };
    mount.setAttribute("data-gosx-scene3d-xr", "presenting");
    handle.setFrameDriver(driver);
    return { session, end };
  } catch (error) {
    await end();
    throw error;
  }
}

const sceneXRMounts = new WeakMap<object, () => void>();

// attachSceneXR adds the enter control for scene.XR to a mount. It returns the
// function that removes it, and does nothing on a mount that already has one.
export function attachSceneXR(mount: any, props: any, env: { xr?: XRLike; session?: Partial<SceneXRSessionOptions> } = {}) {
  const config = props?.xr;
  const existing = sceneXRMounts.get(mount);
  if (existing || !config || !mount) return existing || (() => {});
  const xr = env.xr ?? (globalThis.navigator as any)?.xr;
  let button: any = null, active: any = null, busy = false, removed = false;
  const label = config.enterLabel || (config.mode === "immersive-ar" ? "Enter AR" : "Enter VR");
  const show = () => { if (button) button.textContent = active ? config.exitLabel || "Exit XR" : label; };
  // A WebGPU mount needs the browser's WebGPU binding for XR; without it the
  // mount moves to WebGL2, which every WebXR browser can present.
  const hasGPUBinding = () => Boolean(env.session?.gpuBindingFactory) || typeof (globalThis as any).XRGPUBinding === "function";
  const useWebGL = async () => {
    for (let tries = 0; !mount.__gosxScene3DHandle && !removed && tries < 100; tries++) await new Promise(resolve => setTimeout(resolve, 50));
    return Boolean(await mount.__gosxScene3DHandle?.useWebGL?.("webxr"));
  };
  const drawable = async () => mount.getAttribute("data-gosx-scene3d-renderer") !== "webgpu" || hasGPUBinding() || useWebGL();
  const onClick = () => {
    if (busy) return;
    if (active) { void active.end(); return; }
    busy = true;
    mount.removeAttribute("data-gosx-scene3d-xr-error");
    enterSceneXR(mount, config, { xr, ...env.session, onEnd: () => { active = null; show(); } }).then(
      started => { busy = false; active = started; if (removed) void started.end(); show(); },
      error => {
        busy = false;
        mount.setAttribute("data-gosx-scene3d-xr-error", String(error?.message || error));
        // The browser has the binding but refuses a WebGPU session: the next click uses WebGL2.
        if (error?.name === "NotSupportedError" && mount.getAttribute("data-gosx-scene3d-renderer") === "webgpu") void useWebGL();
        sceneXRReport("warn", "xr-start-failed", { error: String(error?.message || error) });
      });
  };
  const check = async () => {
    let supported = false;
    try { supported = Boolean(await xr?.isSessionSupported?.(config.mode || "immersive-vr")) && await drawable(); } catch (_) {}
    if (removed) return;
    if (supported && !button) {
      button = mount.ownerDocument.createElement("button");
      button.setAttribute("type", "button");
      button.setAttribute("data-gosx-scene3d-xr-enter", "");
      button.setAttribute("style", "position:absolute;bottom:16px;left:50%;transform:translateX(-50%);z-index:10;" +
        "min-height:44px;padding:8px 20px;font:600 16px system-ui,sans-serif;color:#fff;background:#111;border:2px solid #fff;border-radius:8px;cursor:pointer");
      button.addEventListener("click", onClick);
      show();
      mount.appendChild(button);
      mount.setAttribute("data-gosx-scene3d-xr", "ready");
    } else if (!supported && button && !active) {
      button.remove();
      button = null;
      mount.removeAttribute("data-gosx-scene3d-xr");
    }
  };
  xr?.addEventListener?.("devicechange", check);
  void check();
  const detach = () => {
    if (removed) return;
    removed = true;
    sceneXRMounts.delete(mount);
    xr?.removeEventListener?.("devicechange", check);
    button?.remove();
    mount.removeAttribute?.("data-gosx-scene3d-xr");
    if (active) void active.end();
  };
  sceneXRMounts.set(mount, detach);
  return detach;
}

function detachSceneXR(mount: any) { sceneXRMounts.get(mount)?.(); }

// Preload this adapter before a user gesture. The click handler can then
// request a session synchronously without losing transient user activation.
if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_xr_api = { startSession: startSceneXR, attach: attachSceneXR, detach: detachSceneXR, enter: enterSceneXR };
}
