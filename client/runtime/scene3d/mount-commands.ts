// mount-commands.ts — scene commands for a mounted scene, and the models that they load.

interface SceneCommandHost extends SceneMountHost {
  adaptiveQuality: any;
  camera: ReturnType<typeof createSceneMountCamera>;
  // The camera controller of the controls in use, or null for fixed controls.
  controller(): any;
  canRender(): boolean;
  // Called when commands changed the scene records.
  changed(reason: string): void;
}

function createSceneCommands(host: SceneCommandHost) {
  const { mount, props, sceneState, adaptiveQuality, camera, scheduleRender } = host;

  // Exchange model records that are normalized already, and load their files.
  async function applyModels(models: any, reason: string) {
    sceneState.models = models;
    const hydration = sceneRehydrateModelsAfterCommand(sceneState);
    host.changed(reason);
    scheduleRender(reason);
    const outcome = await hydration;
    scheduleRender(reason + "-hydrated");
    return outcome;
  }

  // Load the full models once the preview is drawn.
  function followModels(initialHydration: any) {
    return scheduleSceneProgressiveModelLifecycle(sceneState, mount, initialHydration, applyModels, {
      canRender: host.canRender,
      renderTimeoutMS: sceneNumber(props && props.progressiveModelRenderTimeoutMS, 2000),
    });
  }

  // Apply one batch of scene commands to the mounted scene.
  function apply(commands: any, reason: string) {
    const setModelsCommands = Array.isArray(commands) && commands.some((command: any) => command?.kind === 10);
    if (setModelsCommands) cancelSceneProgressiveModelLifecycle(sceneState, true);
    // A camera command that carries TransitionMS eases; the rest of the batch applies as usual.
    const eased = sceneSplitEasedCamera(commands);
    if (eased) commands = eased.rest;
    const postSource = sceneState._adaptiveSourcePostEffects;
    const result = applySceneCommands(sceneState, commands);
    if (sceneControlsFollowCameraCommands(host.controller(), sceneState, commands)) { camera.stop(); camera.publish(sceneState.camera, reason); }
    if (eased) camera.move(eased.camera, reason);
    if (postSource !== sceneState._adaptiveSourcePostEffects) sceneApplyAdaptivePostFX(sceneState, adaptiveQuality);
    host.changed(reason);
    if (setModelsCommands) followModels(result);
    scheduleRender(reason);
    if (result && typeof result.then === "function") {
      return result.then(function() {
        scheduleRender(reason + "-async");
        return { applied: true };
      });
    }
    return Promise.resolve({ applied: true });
  }

  return { apply, followModels };
}
