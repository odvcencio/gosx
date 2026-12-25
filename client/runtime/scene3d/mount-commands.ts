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

  // The hydration outcome of commands that had no model to load.
  function committed() {
    return Promise.resolve({
      generation: Math.max(0, Math.floor(sceneNumber(sceneState._modelHydrationGeneration, 0))),
      committed: true,
      stale: false,
    });
  }

  function applyFullModels(models: any) {
    const result = applySceneCommands(sceneState, [{ kind: 10, data: { models } }]);
    host.changed("progressive-models");
    if (result && typeof result.then === "function") {
      scheduleRender("progressive-models");
      return result.then(function(outcome: any) {
        scheduleRender("progressive-models-hydrated");
        return sceneModelHydrationOutcomeDetail(outcome) || outcome;
      });
    }
    scheduleRender("progressive-models");
    return committed();
  }

  // Load the full models once the preview is drawn.
  function followModels(initialHydration: any) {
    return scheduleSceneProgressiveModelLifecycle(sceneState, mount, initialHydration, applyFullModels, {
      canRender: host.canRender,
      renderTimeoutMS: sceneNumber(props && props.progressiveModelRenderTimeoutMS, 2000),
      restorePreview(models: any) {
        sceneState.models = models;
        applySceneCommands(sceneState, [{ kind: 10, data: { models } }]);
        scheduleRender("progressive-models-restore-preview");
      },
    });
  }

  // Apply one batch of scene commands to the mounted scene.
  function apply(commands: any, reason: string) {
    const setModelsCommands = Array.isArray(commands) && commands.some((command: any) => command?.kind === 10);
    if (setModelsCommands) {
      cancelSceneProgressiveModelLifecycle(sceneState);
    }
    // A camera command that carries TransitionMS eases; the rest of the batch applies as usual.
    const eased = sceneSplitEasedCamera(commands);
    if (eased) commands = eased.rest;
    const postSource = sceneState._adaptiveSourcePostEffects;
    const result = applySceneCommands(sceneState, commands);
    if (sceneControlsFollowCameraCommands(host.controller(), sceneState, commands)) { camera.stop(); camera.publish(sceneState.camera, reason); }
    if (eased) camera.move(eased.camera, reason);
    if (postSource !== sceneState._adaptiveSourcePostEffects) sceneApplyAdaptivePostFX(sceneState, adaptiveQuality);
    host.changed(reason);
    if (result && typeof result.then === "function") {
      scheduleRender(reason);
      return result.then(function() {
        scheduleRender(reason + "-async");
        if (setModelsCommands) {
          followModels(result);
        }
        return { applied: true };
      });
    }
    scheduleRender(reason);
    if (setModelsCommands) {
      followModels(committed());
    }
    return Promise.resolve({ applied: true });
  }

  return { apply, followModels };
}
