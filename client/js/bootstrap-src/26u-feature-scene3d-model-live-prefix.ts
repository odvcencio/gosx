// Scene3D model chunk. Core publishes the helpers below
// (26d1-feature-scene3d-parts-bridge.ts).
(function() {
let {
  appendSceneObjectToBundle, ensureAnimationFeatureLoaded, gosxSceneEmit,
  hydrateSceneStateModels, publishSceneModelHydrationStatus, sceneAffineDeterminant,
  sceneAffineNormalMatrix, sceneApplyModelObjectHiddenState, sceneApplyRigidModelPose, sceneBool,
  sceneBoundsDepthMetrics, sceneBundleMaterialIndex, sceneCloneHydrationModel,
  sceneCloneModelAnimations, sceneCloneModelMeshIndices, sceneCommitImportedModelPose,
  sceneCrowdBatchParentObject, sceneDestroyStagedModelHydrations, sceneGetRetainedBinaryPoseBindings,
  sceneHydrationModels, sceneInstancedGLBHydrationTemplates, sceneInstancedGLBMeshToModels,
  sceneInstancedGLBTints, sceneIsPlainObject, sceneMat4Multiply,
  sceneMatrixTransformInto, sceneMeshObjectEffectivelyInvisible, sceneModelHasNodeAnimations,
  sceneModelHasOwnMorphs, sceneModelHasSkins, sceneModelHasWeightAnimations,
  sceneModelHydrationAPI, sceneModelHydrationCounts, sceneModelHydrationIsCurrent,
  sceneModelHydrationOutcome, sceneModelJointScales, sceneModelTransform,
  sceneModelTransformMatrix, sceneModelTransformMeshFloats, sceneModelTransformTangents,
  sceneNormalizeDirection, sceneNumber, sceneObjectMaterialProfile,
  sceneObjectModelMatrix, sceneObjectTransformNormal, sceneOwns,
  sceneStampRetainedMeshCSSInput, sceneTransformMeshBounds, sceneWorldObjectRenderPass,
} = window.__gosx_scene3d_api || {};
