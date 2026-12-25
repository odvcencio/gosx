// Scene3D motion after the first frame: transitions, clip and timeline poses and
// animated materials, loaded only by scenes that use them. Core publishes the
// helpers below (26d1-feature-scene3d-parts-bridge.ts).

(function() {
  "use strict";

  const {
    sceneApplyModelLivePatch, sceneApplyTransitionPatch, sceneCancelEntryTransition, sceneCloneData, sceneCloneTransitionData, sceneColorRGBA, sceneDefaultTransitionPatch,
    sceneFindById, sceneMaterialLookup, sceneModelRecords, sceneNormalizeEntryByKind, sceneNumber, sceneQuatToEulerXYZ,
    sceneRehydrateModelsAfterCommand, sceneStartEntryTransition, sceneTransitionBuildDelta, sceneTransitionKey,
    sceneTransitionStatePatch, sceneTransitionTimingForPhase,
  } = window.__gosx_scene3d_api;
  // A scene that has imported parts has loaded the model chunk.
  const sceneSetModelPartLook = (object: any, change: any) => window.__gosx_scene3d_model_live_api?.sceneSetModelPartLook(object, change);
