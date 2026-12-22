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

// sceneLoadMountParts resolves when every part the props (and, once it exists,
// the scene state) need is ready. A part that cannot load is reported by the
// loader, and the scene draws without it.
async function sceneLoadMountParts(props: any, sceneState?: any): Promise<void> {
  if (typeof sceneSplitParts === "undefined") return;
  const load = function(kind: string, key: string) {
    return Promise.resolve(ensureSceneGatedFeatureLoaded(kind, key, "/gosx/bootstrap-feature-scene3d-" + kind + ".js", true)).catch(function() {});
  };
  const input = sceneUsesInput(props, sceneState);
  // Canvas interactions share their pointer helpers with the controls.
  if (input || sceneUsesControls(props)) await load("controls", "gosxScene3dControlsUrl");
  if (input) await load("input", "gosxScene3dInputUrl");
}
