// mount-render-report.ts — what a mount reports about the first frame of a new renderer.

function sceneListCount(list: any): number {
  return Array.isArray(list) ? list.length : 0;
}

// sceneFrameHasContent mirrors the render-empty report's notion of a
// drawable frame: legacy verts, surfaces, or a modern PBR mesh/instance
// list on the bundle, else declared points/objects on sceneState (the
// points path draws from state, not the bundle lists).
function sceneFrameHasContent(bundle: any, sceneState: any): boolean {
  if (bundle) {
    const environment = bundle.environment;
    if ((environment && (environment.sky || environment.ocean || environment.selenaEffect?.enabled === true)) || Number(bundle.vertexCount || 0) > 0 || Number(bundle.worldVertexCount || 0) > 0) {
      return true;
    }
    if (sceneListCount(bundle.surfaces) || sceneListCount(bundle.meshObjects) || sceneListCount(bundle.instancedMeshes) || sceneListCount(bundle.splats)) {
      return true;
    }
  }
  return sceneListCount(sceneState.points) > 0
    || sceneListCount(sceneState.meshObjects) > 0
    || sceneListCount(sceneState.objects) > 0;
}

// createSceneRenderReport follows each renderer swap to its first frame, so
// that a silent black canvas after a restore shows up in the telemetry.
function createSceneRenderReport(host: Pick<SceneRendererHost, "sceneState" | "renderer" | "canvas" | "disposed">) {
  const sceneState = host.sceneState;
  // Why the renderer was swapped, until its first frame; null at all other times.
  let swapReason: string | null = null;

  // emitRendererWarmup: called once per renderer-swap, after the first
  // render on the new renderer. Reports the bundle inventory the fresh
  // renderer just had to deal with so a silent post-restore black canvas
  // can be narrowed down to a specific resource class (PBR mesh count,
  // instanced mesh count, lights, post-fx, etc.) in the server slog.
  function emitRendererWarmup(reason: string, bundle: any) {
    gosxSceneEmit("info", "renderer-warmup", {
      rendererKind: host.renderer()?.kind || "",
      reason: reason || "",
      bundleMeshObjects: sceneListCount(bundle.meshObjects),
      bundleInstancedMeshes: sceneListCount(bundle.instancedMeshes),
      bundlePoints: sceneListCount(bundle.points),
      bundleLights: sceneListCount(bundle.lights),
      bundleLabels: sceneListCount(bundle.labels),
      bundleSprites: sceneListCount(bundle.sprites),
      bundleSurfaces: sceneListCount(bundle.surfaces),
      bundleComputeParticles: sceneListCount(bundle.computeParticles),
      bundleWorldVertexCount: Number(bundle.worldVertexCount || 0),
      bundleVertexCount: Number(bundle.vertexCount || 0),
      bundleHasPostFX: Boolean(bundle.postEffects && Object.keys(bundle.postEffects).length > 0),
    });
  }

  function maybeEmitRenderEmpty(bundle: any) {
    if (swapReason === null) {
      return;
    }
    const reason = swapReason;
    swapReason = null;
    const bundleVerts = Number(bundle.vertexCount || 0);
    const worldVerts = Number(bundle.worldVertexCount || 0);
    const bundleMeshObjects = sceneListCount(bundle.meshObjects);
    const bundleInstancedMeshes = sceneListCount(bundle.instancedMeshes);
    // A bundle with legacy verts, surfaces, OR a modern PBR mesh/instance list
    // means the renderer had something to draw. Only if ALL paths are empty
    // and sceneState itself has drawable content do we call it render-empty.
    if (bundleVerts > 0 || worldVerts > 0 || sceneListCount(bundle.surfaces) > 0
        || bundleMeshObjects > 0 || bundleInstancedMeshes > 0) {
      // Bundle had geometry — schedule a canvas-pixel check next tick to
      // confirm something actually landed on the drawing buffer. Gated by
      // GOSX_TELEMETRY feature flag on the client config so we don't probe
      // on every swap in production unless requested.
      scheduleCanvasBlankProbe(reason, {
        bundleMeshObjects,
        bundleInstancedMeshes,
        bundleVerts: bundleVerts + worldVerts,
      });
      return;
    }
    const pointCount = sceneListCount(sceneState.points);
    const objectCount = sceneListCount(sceneState.meshObjects) + sceneListCount(sceneState.objects);
    const instanceCount = sceneListCount(sceneState.instancedMeshes);
    if (pointCount + objectCount + instanceCount === 0) {
      return;
    }
    gosxSceneEmit("error", "render-empty", {
      rendererKind: host.renderer()?.kind || "",
      lastSwapReason: reason,
      scenePoints: pointCount,
      sceneObjects: objectCount,
      sceneInstances: instanceCount,
    });
  }

  // scheduleCanvasBlankProbe: readback-based blank-canvas diagnostics are
  // deliberately opt-in. Canvas serialization/readPixels can force GPU
  // synchronization and has caused context loss in active scenes.
  function scheduleCanvasBlankProbe(reason: string, stats: object) {
    const config = window.__gosx_telemetry_config;
    if (!config || config.probeCanvasBlank !== true || config.allowCanvasReadbackProbe !== true) {
      return;
    }
    // A renderer that is gone, or another kind of renderer, has nothing to probe.
    const probing = () => !host.disposed() && host.renderer()?.kind === "webgl";
    engineFrame(function () {
      engineFrame(function () {
        if (!probing() || typeof host.canvas().toBlob !== "function") {
          return;
        }
        host.canvas().toBlob(function (blob: Blob | null) {
          if (!probing()) {
            return;
          }
          // PNG threshold: a uniform-color 800x461 PNG is ~400-900 bytes;
          // set the floor generously to avoid false positives on sparse scenes.
          const kCanvasBlankPNGBytesThreshold = 1800;
          const byteSize = blob && typeof blob.size === "number" ? blob.size : 0;
          if (byteSize > kCanvasBlankPNGBytesThreshold) {
            return;
          }
          const gl = sceneCanvasWebGLContext(host.canvas());
          gosxSceneEmit("error", "render-canvas-blank", {
            rendererKind: "webgl",
            lastSwapReason: reason,
            ...stats,
            canvasPngBytes: byteSize,
            canvasPngThreshold: kCanvasBlankPNGBytesThreshold,
            glError: gl && typeof gl.getError === "function" ? gl.getError() : 0,
          });
        }, "image/png");
      });
    });
  }

  return {
    swapped(reason: string) { swapReason = reason; },
    warmup: emitRendererWarmup,
    empty: maybeEmitRenderEmpty,
  };
}
