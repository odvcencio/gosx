// mount-camera.ts — the camera of a mounted scene, as the page sets and reads it.

interface SceneCameraHost extends SceneMountHost {
  motion: any;
  // The camera controller of the controls in use, or null for fixed controls.
  controller(): any;
}

function createSceneMountCamera(host: SceneCameraHost) {
  const { props, sceneState, motion, controller, scheduleRender } = host;
  let lastPublishedCamera: any = null;
  // A camera with TransitionMS eases to its pose; any other camera cuts (sceneCameraMover, mount-controls.ts).
  const cameraMover = sceneCameraMover({ state: sceneState, current: currentMountedSceneCamera, cut: setMountedSceneCamera, reduced: () => motion.reducedMotion, alive: () => !host.disposed() });

  // The camera before the controls and the scroll position move it.
  function readSceneSourceCamera() {
    const bundle = host.bundle();
    if (!bundle || bundle.pageCamera) {
      return sceneState.camera; // the bundle's camera has the controls, the lens and the scroll in it, or is a driver's
    }
    return bundle.sourceCamera || bundle.camera || sceneState.camera;
  }

  function currentMountedSceneCamera(sourceCamera?: any) {
    return sceneRenderCamera(sceneViewportCamera(sceneCurrentControlCamera(
      controller(), sourceCamera || readSceneSourceCamera(), sceneState._scrollCamera), sceneState.camera, host.viewport()));
  }

  function currentMountedSceneOrbitState() {
    const controls = controller();
    if (!controls || controls.mode !== "orbit") {
      return null;
    }
    const sourceCamera = readSceneSourceCamera();
    syncSceneControlsFromCamera(controls, sourceCamera);
    const orbit = controls.orbit || sceneOrbitStateFromCamera(sourceCamera, controls.target, controls);
    if (!orbit) {
      return null;
    }
    const target = orbit.target || controls.target || { x: 0, y: 0, z: 0 };
    return {
      target: {
        x: sceneNumber(target.x, 0),
        y: sceneNumber(target.y, 0),
        z: sceneNumber(target.z, 0),
      },
      radius: sceneNumber(orbit.radius, 0),
      yaw: sceneNumber(orbit.yaw, 0),
      pitch: sceneNumber(orbit.pitch, 0),
    };
  }

  function publishMountedSceneCamera(camera: any, reason: any) {
    const nextCamera = sceneRenderCamera(camera);
    if (lastPublishedCamera && sceneCameraEquivalent(lastPublishedCamera, nextCamera)) {
      return;
    }
    lastPublishedCamera = nextCamera;
    host.emit("scene-camera", {
      camera: nextCamera,
      reason: reason || "render",
    });
    // The input signal's cut and each step of its move share one reason, and the output stays quiet for it.
    if (typeof props.cameraOutputSignal === "string" && props.cameraOutputSignal && reason !== "signal-camera") {
      queueInputSignal(props.cameraOutputSignal, nextCamera);
    }
  }

  function setMountedSceneCamera(camera: any, reason: any) {
    if (!sceneIsPlainObject(camera)) {
      return false;
    }
    const currentCamera = currentMountedSceneCamera();
    const nextCamera = normalizeSceneCamera(camera, currentCamera);
    // The orbit target and limits change first, so the orbit continues from the new target.
    if (!sceneControlsApplyOrbit(controller(), camera.orbit) && sceneCameraEquivalent(currentCamera, nextCamera)) return false;
    sceneState.camera = nextCamera;
    applySceneControlsCamera(controller(), nextCamera);
    scheduleRender(reason || "camera");
    publishMountedSceneCamera(nextCamera, reason || "camera");
    return true;
  }

  return {
    source: readSceneSourceCamera,
    // The camera that the scene is seen through now.
    current: currentMountedSceneCamera,
    orbit: currentMountedSceneOrbitState,
    publish: publishMountedSceneCamera,
    set: setMountedSceneCamera,
    move(camera: any, reason?: string) { return sceneIsPlainObject(camera) && cameraMover.apply(camera, reason); },
    stop: cameraMover.stop,
  };
}
