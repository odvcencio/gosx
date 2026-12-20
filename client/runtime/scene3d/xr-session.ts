// Opt-in backend-neutral WebXR stereo session adapter for WebGL2 and WebGPU.
// XR interfaces are structural so this module works with DOM libs that omit WebXR.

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

export interface SceneXROptions {
  gl?: WebGL2RenderingContext;
  device?: unknown;
  backend?: SceneXRBackend;
  renderView(view: SceneXRView): void;
  xr?: XRLike;
  mode?: "immersive-vr" | "immersive-ar";
  referenceSpaceType?: string;
  onEnd?: () => void;
  onError?: (error: unknown) => void;
  layerFactory?: (session: XRLike, gl: any) => XRLike;
  gpuBindingFactory?: (session: XRLike, device: unknown) => XRLike;
}

export async function startSceneXR(options: SceneXROptions): Promise<{ session: XRLike; space: XRLike; end: () => Promise<void> }> {
  const backend = options?.backend ?? (options?.gl ? "webgl2" : "webgpu");
  if (backend === "webgl2" && !options?.gl) throw new TypeError("startSceneXR requires gl for WebGL2");
  if (backend === "webgpu" && !options?.device) throw new TypeError("startSceneXR requires device for WebGPU");
  if (typeof options.renderView !== "function") throw new TypeError("startSceneXR requires renderView");
  const gl = options.gl as (WebGL2RenderingContext & { makeXRCompatible?: () => Promise<void> }) | undefined;
  let session: XRLike;
  let space: XRLike;
  let ended = false;
  let frameHandle: number | null = null;
  let ending: Promise<void> | null = null;
  const cleanup = () => {
    if (ended) return;
    ended = true;
    if (frameHandle !== null) { try { session?.cancelAnimationFrame?.(frameHandle); } catch (_) {} frameHandle = null; }
    try { session?.removeEventListener?.("end", onSessionEnd); } catch (_) {}
    try { options.onEnd?.(); } catch (error) { report(error); }
  };
  const report = (error: unknown) => { try { options.onError?.(error); } catch (_) {} };
  const onSessionEnd = () => cleanup();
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
    const xr = options.xr ?? (globalThis.navigator as any)?.xr;
    if (!xr?.requestSession) throw new Error("WebXR is unavailable");
    const requested = options.referenceSpaceType ?? "local-floor";
    const feature = requested === "local" || requested === "viewer" ? [] : [requested];
    session = await xr.requestSession(options.mode ?? "immersive-vr", { optionalFeatures: feature });
    session.addEventListener?.("end", onSessionEnd);
    let layer: XRLike;
    let binding: XRLike = null;
    if (backend === "webgl2") {
      if (typeof gl!.makeXRCompatible === "function") await gl!.makeXRCompatible();
      layer = options.layerFactory ? options.layerFactory(session, gl) : new (globalThis as any).XRWebGLLayer(session, gl);
      session.updateRenderState({ baseLayer: layer });
    } else {
      binding = options.gpuBindingFactory
        ? options.gpuBindingFactory(session, options.device)
        : new (globalThis as any).XRGPUBinding(session, options.device);
      layer = binding.createProjectionLayer();
      session.updateRenderState({ layers: [layer] });
    }
    try { space = await session.requestReferenceSpace(requested); }
    catch (error) {
      if (requested !== "local-floor") throw error;
      space = await session.requestReferenceSpace("local");
    }
    if (ended) throw new Error("XR session ended during initialization");
    const draw = (time: number, frame: XRLike) => {
      frameHandle = null;
      if (ended) return;
      try {
        const pose = frame.getViewerPose(space);
        if (pose) {
          const oldFramebuffer = backend === "webgl2" ? gl!.getParameter(gl!.FRAMEBUFFER_BINDING) : null;
          const oldViewport = backend === "webgl2" ? gl!.getParameter(gl!.VIEWPORT) : null;
          const oldScissorBox = backend === "webgl2" ? gl!.getParameter(gl!.SCISSOR_BOX) : null;
          const scissorEnabled = backend === "webgl2" && gl!.isEnabled(gl!.SCISSOR_TEST);
          try {
            for (const view of pose.views) {
              const subImage = backend === "webgpu" ? binding.getViewSubImage(layer, view) : undefined;
              const viewport = backend === "webgl2" ? layer.getViewport(view) : subImage?.viewport;
              if (!viewport) continue;
              if (backend === "webgl2") {
                gl!.bindFramebuffer(gl!.FRAMEBUFFER, layer.framebuffer);
                gl!.enable(gl!.SCISSOR_TEST);
                gl!.viewport(viewport.x, viewport.y, viewport.width, viewport.height);
                gl!.scissor(viewport.x, viewport.y, viewport.width, viewport.height);
              }
              options.renderView({
                backend, eye: view.eye, viewport, viewMatrix: view.transform.inverse.matrix,
                projectionMatrix: view.projectionMatrix, transform: view.transform, frame, time,
                framebuffer: backend === "webgl2" ? layer.framebuffer : null,
                subImage, colorTexture: subImage?.colorTexture, depthStencilTexture: subImage?.depthStencilTexture,
              });
            }
          } finally {
            if (backend === "webgl2") {
              gl!.bindFramebuffer(gl!.FRAMEBUFFER, oldFramebuffer);
              gl!.viewport(oldViewport[0], oldViewport[1], oldViewport[2], oldViewport[3]);
              gl!.scissor(oldScissorBox[0], oldScissorBox[1], oldScissorBox[2], oldScissorBox[3]);
              if (scissorEnabled) gl!.enable(gl!.SCISSOR_TEST); else gl!.disable(gl!.SCISSOR_TEST);
            }
          }
        }
      } catch (error) { report(error); void end(); return; }
      if (!ended && !ending) frameHandle = session.requestAnimationFrame(draw);
    };
    if (!ended && !ending) frameHandle = session.requestAnimationFrame(draw);
    return { session, space, end };
  } catch (error) {
    report(error);
    if (session && !ended) {
      try { await session.end(); } catch (_) {}
      cleanup();
    }
    throw error;
  }
}

// Preload this adapter before a user gesture. The click handler can then
// request a session synchronously without losing transient user activation.
if (typeof window !== "undefined") {
  (window as any).__gosx_scene3d_xr_api = { startSession: startSceneXR };
}
