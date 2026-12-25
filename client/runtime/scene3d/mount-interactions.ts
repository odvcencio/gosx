// mount-interactions.ts — picking, dragging and camera controls on a mount's canvas.

interface SceneInteractionHost extends SceneMountHost {
  overlay: any;
  focusProxies: any;
  // The camera that the controls take up when they start.
  sourceCamera(): any;
}

// createSceneInteractions installs the input handles on the canvas. It also
// owns what they act on: the selected object and the gizmo form in use.
function createSceneInteractions(host: SceneInteractionHost) {
  const { mount, props, sceneState, viewport, bundle, scheduleRender } = host;
  // Stands in for a handle that is not installed.
  const noHandle = { dispose() {} };
  let sceneControlHandle: any = null;
  let dragHandle: any = null;
  let gizmoDragHandle: any = null;
  let pickHandle: any = null;
  let releaseControllerPickBridge: any = null;
  let latestScenePickDetail: any = null;
  let selectionID: string | null = null;
  let gizmoMode: string | null = null;

  function selectedObject() {
    return selectionID ? sceneStateObjects(sceneState).find((object: any) => object.id === selectionID) : null;
  }

  function dispatchInput(kind: string, input: any) {
    if (typeof mount.dispatchEvent !== "function") return;
    const detail = { kind, input };
    mount.dispatchEvent(typeof CustomEvent === "function"
      ? new CustomEvent("gosx:scene3d:input", { detail, bubbles: true })
      : { type: "gosx:scene3d:input", detail });
  }

  function install() {
    const canvas = host.canvas();
    releaseControllerPickBridge = setupSceneControllerPickBridge(mount, canvas, viewport, bundle);
    pickHandle = setupScenePickInteractions(canvas, props, viewport, bundle, function(detail: any) {
      latestScenePickDetail = detail ? sceneDebugClone(detail, 4, undefined) : null;
      host.overlay.pointer(bundle(), detail);
      host.emit("scene-interaction", detail);
      dispatchInput("pick", detail ? sceneDebugClone(detail, 4, undefined) : null);
    }, sceneFocusEnabled.call(null, sceneState), sceneFocusPointerHandler.call(null, host.focusProxies));
    // Gizmo drags own pointer-down near an active TransformControls form.
    // Registered before the camera controls so stopImmediatePropagation can
    // reserve the gesture; presses away from the gizmo fall through.
    gizmoDragHandle = setupSceneGizmoDragInteractions(canvas, props, viewport, bundle, function() {
      const target = gizmoMode && selectedObject();
      return target ? { targetID: selectionID, mode: gizmoMode, anchor: sceneGizmoTargetAnchor(target) } : null;
    }, function(payload: any) {
      if (payload && payload.phase !== "start" && payload.mode === "translate" && payload.position) {
        applySceneObjectPatch(sceneState, payload.target, { x: payload.position.x, y: payload.position.y, z: payload.position.z });
        syncMountedSceneGizmoHelpers();
        scheduleRender("gizmo-drag");
      }
      if (typeof props.gizmoOutputSignal === "string" && props.gizmoOutputSignal) {
        queueInputSignal(props.gizmoOutputSignal, payload);
      }
      dispatchInput("gizmo-commit", payload);
    });
    // Picking owns pointer-down on authored targets. Register it before
    // orbit controls so preventDefault can reserve the gesture; background
    // drags still fall through to camera navigation.
    sceneControlHandle = setupSceneBuiltInControls(canvas, props, viewport, host.sourceCamera, scheduleRender, sceneState);
    dragHandle = sceneControlHandle.controller
      ? noHandle
      : setupSceneDragInteractions(canvas, props, viewport, bundle);
  }

  // syncMountedSceneGizmoHelpers is the shared live-update pass for
  // TransformControls helper meshes (Mesh.GizmoHelper / gizmoHelper:true;
  // see scene.go's lowerTransformControls). Re-run after either the
  // selection signal or the gizmo-mode signal changes, so the two signals
  // together drive every GizmoHelper mesh: hidden while nothing is
  // selected, repositioned onto the selected object's live world
  // transform otherwise, and — of the three baked forms (translate axes
  // triad / rotate ring / scale handle cubes) — only the one whose
  // gizmoFormMode matches the active mode signal shown. No page
  // navigation / SSR round-trip needed for any of it.
  //
  // Also preserves the legacy selection-independent mode-only toggle (P6)
  // for any plain Mesh.GizmoRing=true object that doesn't opt into the
  // full gizmoHelper group.
  function syncMountedSceneGizmoHelpers() {
    const mode = gizmoMode || "translate";
    const target = selectedObject();
    const anchor = target ? sceneGizmoTargetAnchor(target) : null;
    for (const obj of sceneStateObjects(sceneState)) {
      if (obj.gizmoHelper) {
        applySceneObjectPatch(sceneState, obj.id, { visible: Boolean(target) && obj.gizmoFormMode === mode, ...anchor });
      } else if (obj.gizmoRing) {
        applySceneObjectPatch(sceneState, obj.id, { visible: mode === "rotate" });
      }
    }
  }

  install();

  return {
    controls: () => sceneControlHandle,
    // The detail of the last pick event, and that detail or else the pick state now.
    pickDetail: () => latestScenePickDetail,
    lastPick: () => latestScenePickDetail || pickHandle.getSnapshot(),
    selectionID: () => selectionID || "",
    select(value: unknown) {
      const id = typeof value === "string" ? value : "";
      if (id === selectionID) return;
      for (const object of sceneStateObjects(sceneState)) {
        applySceneObjectPatch(sceneState, object.id, { selected: object.id === id });
      }
      selectionID = id;
      syncMountedSceneGizmoHelpers();
      scheduleRender("signal-selection");
    },
    // Drives the TransformControls gizmo live off Props.GizmoInputSignal.
    // Like select, it patches already-mounted objects in place, with no
    // server round-trip.
    setGizmoMode(value: unknown) {
      const mode = typeof value === "string" ? value : "";
      if (mode === gizmoMode) return;
      gizmoMode = mode;
      syncMountedSceneGizmoHelpers();
      scheduleRender("signal-gizmo-mode");
    },
    // Moves the handles to the canvas that replaced the old one.
    reinstall(reason: string) {
      releaseControllerPickBridge();
      dragHandle.dispose();
      pickHandle.dispose();
      sceneControlHandle.dispose();
      // New controls can call the page while they start (an optics signal that is
      // already on). The page must then get the scene's camera, not the old controls'.
      sceneControlHandle = noHandle;
      gizmoDragHandle?.dispose();
      install();
      gosxSceneEmit("info", "scene-canvas-interactions-rebound", { reason });
    },
    // The handles stay readable after this, as the mount's own handle does.
    dispose() {
      dragHandle.dispose();
      gizmoDragHandle?.dispose();
      pickHandle.dispose();
      releaseControllerPickBridge();
      sceneControlHandle.dispose();
    },
  };
}
