// Opt-in WebXR stereo session for an existing WebGL2 context.
// XR interfaces are structural so this module works with DOM libs that omit WebXR.

type XRLike = any;

export interface SceneXRView {
  eye: string;
  viewport: { x: number; y: number; width: number; height: number };
  viewMatrix: Float32Array;
  projectionMatrix: Float32Array;
  transform: unknown;
  frame: unknown;
  time: number;
  framebuffer: unknown;
}

export interface SceneXROptions {
  gl: WebGL2RenderingContext;
  renderView(view: SceneXRView): void;
  xr?: XRLike;
  mode?: "immersive-vr" | "immersive-ar";
  referenceSpaceType?: string;
  onEnd?: () => void;
  onError?: (error: unknown) => void;
  layerFactory?: (session: XRLike, gl: any) => XRLike;
}

export async function startSceneXR(options: SceneXROptions): Promise<{ session: XRLike; space: XRLike; end: () => Promise<void> }> {
  if (!options?.gl) throw new TypeError("startSceneXR requires gl");
  if (typeof options.renderView !== "function") throw new TypeError("startSceneXR requires renderView");
  const gl: WebGL2RenderingContext & { makeXRCompatible?: () => Promise<void> } = options.gl;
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
    // Keep requestSession directly in this async call: callers can invoke from a user gesture.
    const requested = options.referenceSpaceType ?? "local-floor";
    const feature = requested === "local" || requested === "viewer" ? [] : [requested];
    session = await xr.requestSession(options.mode ?? "immersive-vr", { optionalFeatures: feature });
    session.addEventListener?.("end", onSessionEnd);
    if (typeof gl.makeXRCompatible === "function") await gl.makeXRCompatible();
    const layer = options.layerFactory ? options.layerFactory(session, gl) : new (globalThis as any).XRWebGLLayer(session, gl);
    session.updateRenderState({ baseLayer: layer });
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
          const oldFramebuffer = gl.getParameter(gl.FRAMEBUFFER_BINDING);
          const oldViewport = gl.getParameter(gl.VIEWPORT);
          const oldScissorBox = gl.getParameter(gl.SCISSOR_BOX);
          const scissorEnabled = gl.isEnabled(gl.SCISSOR_TEST);
          try {
            for (const view of pose.views) {
              const viewport = layer.getViewport(view);
              if (!viewport) continue;
              gl.bindFramebuffer(gl.FRAMEBUFFER, layer.framebuffer);
              gl.enable(gl.SCISSOR_TEST);
              gl.viewport(viewport.x, viewport.y, viewport.width, viewport.height);
              gl.scissor(viewport.x, viewport.y, viewport.width, viewport.height);
              options.renderView({ eye: view.eye, viewport, viewMatrix: view.transform.inverse.matrix, projectionMatrix: view.projectionMatrix, transform: view.transform, frame, time, framebuffer: layer.framebuffer });
            }
          } finally {
            gl.bindFramebuffer(gl.FRAMEBUFFER, oldFramebuffer);
            gl.viewport(oldViewport[0], oldViewport[1], oldViewport[2], oldViewport[3]);
            gl.scissor(oldScissorBox[0], oldScissorBox[1], oldScissorBox[2], oldScissorBox[3]);
            if (scissorEnabled) gl.enable(gl.SCISSOR_TEST); else gl.disable(gl.SCISSOR_TEST);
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
