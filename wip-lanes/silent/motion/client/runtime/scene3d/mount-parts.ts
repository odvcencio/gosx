// @ts-check
// Parts of the mount that ship in their own chunks. A scene loads the parts it
// uses before its first frame, so their calls stay synchronous. bootstrap.js
// keeps every part inline and has nothing to load.
declare const sceneSplitParts: boolean | undefined;

function sceneUsesControls(props: any): boolean {
  return Boolean(normalizeSceneControlsMode(props.controls) || props.controlZoom || props.optics ||
    sceneWalkEnabled(props) || sceneVesselEnabled(props));
}

function sceneUsesInput(props: any, sceneState: any): boolean {
  return sceneBool(props.dragToRotate, false) || Boolean(props.pickSignalNamespace || props.eventSignalNamespace ||
    props.cursorOutputSignal || props.selectionInputSignal || props.gizmoInputSignal) ||
    Boolean(sceneState && sceneFocusEnabled.call(null, sceneState));
}

function sceneUsesOverlays(props: any): boolean {
  return sceneBool(props.stats, false) ||
    sceneBool(props.inspector, typeof window !== "undefined" && (window as any).__gosx_scene3d_inspector === true);
}

// sceneLoadRendererFeatures loads the optional chunks a renderer draws with,
// on the page and in the worker alike. A scene draws without one that fails.
async function sceneLoadRendererFeatures(props: any): Promise<void> {
  const scene = props.scene || props;
  const warmupEffects = sceneShaderWarmupSpec(props)?.postEffects;
  const usesDepthFX = function(effect: any) {
    const kind = typeof effect === "string" ? effect : effect?.kind;
    return kind === "decals" || kind === "motionBlur";
  };
  const load = function(kind: string, key: string) {
    return Promise.resolve(ensureSceneGatedFeatureLoaded(kind, key, "")).catch(function() {});
  };
  await Promise.all([
    // Without the FFT chunk the renderer keeps the Gerstner ocean.
    (scene.environment?.ocean?.spectrum || (scene.computeGraphs || props.computeGraphs)?.length)
      ? load("ocean-fft", "gosxScene3dOceanFftUrl") : null,
    // Warmup may declare a depth effect before it appears in the live chain.
    (scenePostEffects(props).some(usesDepthFX) || (Array.isArray(warmupEffects) && warmupEffects.some(usesDepthFX)))
      ? load("depthfx", "gosxScene3dDepthfxUrl") : null,
  ]);
}

// sceneUsesMotion is true for a scene that animates after its first frame.
function sceneUsesMotion(props: any, state: any): boolean {
  const scene = props.scene || props;
  const moves = (record: any) => Object.values(record?._transition || {}).some((phase: any) => phase?.duration > 0);
  return Boolean(state.animations?.length || scene.materialMotionProgram || scene.motionProgram) || moves(state.environment) ||
    ["objects", "models", "labels", "sprites", "html", "lights", "points", "instancedMeshes", "computeParticles"]
      .some((field) => Array.from(state[field]?.values?.() || []).some(moves));
}

function sceneUsesOffscreenHost(props: any): boolean {
  return props.offscreenWorker === true || props.scene?.offscreenWorker === true;
}

// sceneLoadMountParts resolves when every part the props (and, once it exists,
// the scene state) need is ready. A part that cannot load is reported by the
// loader, and the scene draws without it.
async function sceneLoadMountParts(props: any, sceneState?: any): Promise<void> {
  if (typeof sceneSplitParts === "undefined") return;
  const load = function(kind: string, key: string) {
    return Promise.resolve(ensureSceneGatedFeatureLoaded(kind, key, "/gosx/bootstrap-feature-scene3d-" + kind + ".js", true)).catch(function() {});
  };
  if (sceneUsesOffscreenHost(props)) await load("offscreen-host", "gosxScene3dOffscreenHostUrl");
  if (sceneUsesOverlays(props)) await load("overlays", "gosxScene3dOverlaysUrl");
  // Canonical IR (nodes other than splats) becomes records before the state does.
  if (sceneState ? sceneUsesMotion(props, sceneState) : (props.scene || props).nodes?.some((node: any) => !node.splat)) {
    await load("motion", "gosxScene3dMotionUrl");
  }
  const input = sceneUsesInput(props, sceneState);
  // Canvas interactions share their pointer helpers with the controls.
  if (input || sceneUsesControls(props)) await load("controls", "gosxScene3dControlsUrl");
  if (input) await load("input", "gosxScene3dInputUrl");
}
