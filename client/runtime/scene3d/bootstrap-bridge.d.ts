// bootstrap-bridge.d.ts — ambient declarations for the Scene3D type-check
// program only. It ships in no bundle and no browser ever loads it.
//
// cmd/buildbootstrap concatenates each scene3d/*.ts fragment into a chunk.
// That chunk also holds sibling fragments from client/js/bootstrap-src (see
// client/js/bootstrap-src/chunks.json). Those siblings share one function
// scope with the scene3d fragments. They define the names below as `var`
// or `function` bindings, so scene3d/*.ts reads them as ordinary globals
// at runtime. tsconfig.scene3d.json type-checks the scene3d/*.ts fragments
// on their own, without their bootstrap-src neighbors. It needs a stand-in
// for that shared scope. Each declaration below asserts only that the name
// exists; it does not model the bootstrap-src function's real signature.
// Give a name a precise type here (or in its own scene3d/*.ts file) as a
// later, stricter slice narrows it away from `any`.
//
// window carries the same ad hoc bag of custom properties (__gosx_*) that
// the runtime installs from many separately-authored chunks. Model it as
// an open dictionary here, instead of narrowing every read with a cast.
// This widens only the scene3d type-check program. client/runtime/types.d.ts,
// which backs the strict generated-ABI check, stays untouched.
interface Window {
  [name: string]: any;
}

// navigator.gpu is the WebGPU entry point. TypeScript 5.9's bundled DOM lib
// ships no WebGPU types yet, so lib.dom.d.ts's Navigator interface omits it.
interface Navigator {
  gpu?: any;
}

// Pre-standardization pointer-lock vendor prefixes (mount-controls.ts). Every
// shipping browser has carried the unprefixed pointerLockElement /
// exitPointerLock for years, but the fallback reads stay for the handful of
// older embedded WebViews GoSX still supports, so the checked program needs
// them too.
interface Document {
  mozPointerLockElement?: Element | null;
  webkitPointerLockElement?: Element | null;
  mozExitPointerLock?: () => void;
  webkitExitPointerLock?: () => void;
}

// sceneFilterPointsByQualityGroups (mount-quality.ts) and its object
// counterpart both attach a documented own property to the points/objects
// array they return, so a caller can read a point-quality-skipped count off
// the array without a second pass. Array.isArray narrows an `any`-typed
// parameter to `any[]`, which does not carry this expando, so the checked
// program needs it added here once rather than cast at every read site.
interface Array<T> {
  qualitySkippedCount?: number;
}

// WebGPU spec globals. TypeScript 5.9's bundled DOM lib ships no WebGPU
// types yet, so the buffer/texture/shader-stage/map-mode usage bitmasks
// used across the WebGPU renderer and the compute source need a stand-in
// too.
declare var GPUBufferUsage: any;
declare var GPUMapMode: any;
declare var GPUShaderStage: any;
declare var GPUTextureUsage: any;

declare var SCENE_CMD_SET_TRANSFORM: any;
declare var SCENE_IDENTITY_MAT4: any;
declare var SCENE_POST_BLOOM: any;
declare var SCENE_POST_COLOR_GRADE: any;
declare var SCENE_POST_CUSTOM_POST: any;
declare var SCENE_POST_DOF: any;
declare var SCENE_POST_FXAA: any;
declare var SCENE_POST_SSAO: any;
declare var SCENE_POST_TONE_MAPPING: any;
declare var SCENE_POST_VIGNETTE: any;
declare var SCENE_TEXTURE_UNIT_DEFAULT_MAX: any;
declare var SCENE_TEXTURE_UNIT_MATERIALS: any;
declare var _animScratch3: any;
declare var _animScratch4: any;
declare var _externalProbe: any;
declare var _sceneMat4ScratchA: any;
declare var applySceneCommands: any;
declare var applySceneObjectPatch: any;
declare var applyScenePostUniformsCommand: any;
declare var applyTextLayoutPresentation: any;
declare var backendSelectionOrder: any;
declare var bindSceneManagedControlForms: any;
declare var buildSceneWorldDrawPlan: any;
declare var cancelEngineFrame: any;
declare var clamp01: any;
declare var clearChildren: any;
declare var createSceneCanvasRenderer: any;
declare var createSceneCustomPostDOMRegionTracker: any;
declare var createSceneRenderBundle: any;
declare var createSceneState: any;
declare var scenePrepareGroups: any;
declare var createSceneThickLineScratch: any;
declare var createSceneWebGLProgram: any;
declare var createSceneWebGLRenderer: any;
declare var createSceneWebGLResources: any;
declare var createSceneWebGLSurfaceProgram: any;
declare var createSceneWebGPURendererOrFallback: any;
declare var createSceneWorldDrawScratch: any;
declare var disposeSceneWebGLRenderer: any;
declare var engineFrame: any;
declare var expandSceneThickLineIntoScratch: any;
declare var extractFrustumPlanesJS: any;
declare var generateInstancedGeometry: any;
declare var gosxApplyCurrentScriptNonce: any;
declare var gosxLowEndHardware: any;
declare var gosxSubscribeSharedSignal: any;
declare var gosxTextLayoutRevision: any;
declare var hashEnvironmentContent: any;
declare var hashLightContent: any;
declare var inflateSceneShaderLib: any;
declare var instancePassesCullTest: any;
declare var layoutBrowserText: any;
declare var loadManifest: any;
declare var normalizeInstancedGeometryKind: any;
declare var normalizeSceneCamera: any;
declare var normalizeSceneHTML: any;
declare var normalizeSceneHTMLMode: any;
declare var normalizeSceneHTMLPointerEvents: any;
declare var normalizeSceneLabel: any;
declare var normalizeSceneLabelAlign: any;
declare var normalizeSceneLabelCollision: any;
declare var normalizeSceneLabelWhiteSpace: any;
declare var normalizeSceneLight: any;
declare var normalizeSceneMaterialKind: any;
declare var normalizeSceneObject: any;
declare var normalizeScenePointsEntry: any;
declare var normalizeSceneSprite: any;
declare var normalizeSceneSpriteFit: any;
declare var normalizeTextLayoutOverflow: any;
declare var notifySceneTextureLoaded: any;
declare var onSceneTextureLoaded: any;
declare var onTextLayoutInvalidated: any;
declare var prepareScene: any;
declare var queueInputSignal: any;
declare var renderSceneWebGLWorldBundle: any;
declare var renderSceneWebGLSurfaces: any;
declare var resolvePostFXFactor: any;
declare var resolveShadowSize: any;
declare var sceneAdvanceTransitions: any;
declare var sceneAffineDeterminant: any;
declare var sceneAffineNormalMatrix: any;
declare var sceneAllocateTextureUnits: any;
declare var sceneApplyLiveEvent: any;
declare var sceneBackendRegistry: any;
declare var sceneBase64Decode: any;
declare var sceneBool: any;
declare var sceneCachedBuffer: any;
declare var sceneCameraEquivalent: any;
declare var sceneCanvasAlpha: any;
declare var sceneClamp: any;
declare var sceneCloneHydrationModel: any;
declare var sceneColorRGBA: any;
declare function scenePackProbeSH(out: Float32Array | undefined, lights: any[], count: number, physical: boolean): Float32Array | undefined;
declare function sceneEnvironmentSH(lights: any[], count: number, physical: boolean, environment: any): Float32Array;
declare function sceneReliefBindings(mat: any, base: any[], hasAO: boolean): any;
declare var sceneDragMatchesActivePointer: any;
declare var sceneEulerMatrixInto: any;
declare var sceneEventSignalNamespace: any;
declare var sceneFiniteNumber: any;
declare var sceneGizmoTargetAnchor: any;
declare var sceneHTMLAnimated: any;
declare var sceneHasActiveTransitions: any;
declare var sceneInstancedGLBHydrationTemplates: any;
declare var sceneInstancedGLBBatchIDs: any;
declare var sceneInstancedGLBBatchParents: any;
declare var sceneInstancedGLBTints: any;
declare var sceneInstancedGLBMeshes: any;
declare var sceneInstancedGLBModelsFromBatches: any;
declare function sceneInstancedGLBMeshToModels(batch: any, batchIndex: number): any[];
declare var sceneIsNumericTypedArray: any;
declare var sceneIsPlainObject: any;
declare var sceneLabelAnimated: any;
declare var sceneLabelLayoutCacheLimit: any;
declare var sceneLocalPointerPoint: any;
declare var sceneLocalPointerSample: any;
declare var sceneMat4Multiply: any;
declare var sceneMat4MultiplyInto: any;
declare var sceneMat4Ortho2DProj: any;
declare var sceneMat4Ortho2DView: any;
declare var sceneMaterialHasEnabledNumericAlphaCutoff: any;
declare var sceneMaterialUsesAuthoredMeshShader: any;
declare var sceneMatrixTransformInto: any;
declare var sceneModels: any;
declare var sceneNormalizeDirection: any;
declare var sceneNormalizeMaterialAlphaCutoff: any;
declare var sceneNormalizeMaterialList: any;
declare var sceneNowMilliseconds: any;
declare var sceneNumber: any;
declare var sceneObjectAnimated: any;
declare var sceneObjectDepthCenter: any;
declare var sceneObjectKey: any;
declare var sceneObjectMaterialKindValue: any;
declare var sceneObjectMaterialProfile: any;
declare var sceneObjectMaterialValue: any;
declare var sceneObjectModelMatrix: any;
declare var sceneObjectTransformNormal: any;
declare var scenePBRDepthSort: any;
declare var scenePBRObjectRenderPass: any;
declare var scenePBRObjectBlendPass: any;
declare var sceneOverlayMode: any;
declare var sceneOverlayDepthState: any;
declare var sceneOverlaySteps: any;
declare var sceneOverlayBias: any;
declare var sceneInstancedPassMatches: any;
declare var scenePBRProjectionMatrix: any;
declare var scenePBRProjectionMatrixForCamera: any;
declare var scenePBRViewMatrix: any;
declare var sceneParseRadianceHDR: any;
declare var scenePickSignalNamespace: any;
declare var scenePointInPolygon: any;
declare var scenePostEffects: any;
declare var scenePointStyleCode: any;
declare var scenePointerCanStartDrag: any;
declare var scenePostDOMRegionPixelBounds: any;
declare var scenePreparedCommandSequence: any;
declare var scenePrimeInitialTransitions: any;
declare var sceneProjectedObjectHull: any;
declare var sceneProjectedObjectSegments: any;
declare var sceneProjectedSegmentsBounds: any;
declare var sceneQualityLadder: any;
declare var sceneQuatToEulerXYZ: any;
declare var sceneRehydrateModelsAfterCommand: any;
// What scene-motion.ts and mount-parts.ts use from the scene core.
declare var sceneApplyTransitionPatch: any;
declare var sceneCancelEntryTransition: any;
declare var sceneCloneData: any;
declare var sceneCloneTransitionData: any;
declare var sceneDefaultTransitionPatch: any;
declare var sceneFindById: any;
declare var sceneLoadMotion: any;
declare var sceneMaterialLookup: any;
declare var sceneNormalizeEntryByKind: any;
declare var sceneStartEntryTransition: any;
declare function sceneTransformMeshBounds(localBounds: object, modelMatrix: ArrayLike<number> | undefined): any;
declare var sceneTransitionBuildDelta: any;
declare var sceneTransitionKey: any;
declare var sceneTransitionStatePatch: any;
declare var sceneTransitionTimingForPhase: any;
declare var sceneRenderCamera: any;
declare var sceneViewportCamera: any;
declare var sceneResolveMaterialUniforms: any;
declare var sceneRotatePoint: any;
declare var sceneSelenaMaterialValue: any;
declare var sceneSelenaUniformData: any, sceneSelenaUniformValue: any, sceneSelenaWriteUniformField: any, wgpuSyncSelenaFrameState: any;
declare var sceneShadowCascadeBiasScale: any;
declare var sceneShadowComputeBounds: any;
declare var expandBoundsPoint: any;
declare var instancedLocalBounds: any;
declare var expandInstancedBounds: any;
declare var sceneShadowLightSpaceMatrix: any;
declare var sceneShadowIsStaticCaster: any;
declare var sceneShadowStaticLightSpaceMatrix: any;
declare var sceneShadowMaskKey: any;
declare var sceneShadowStaticKey: any;
declare var sceneSpriteAnimated: any;
declare var sceneStateHTML: any;
declare var sceneStateInstancedMeshesWithMaterials: any;
declare var sceneStateLabels: any;
declare var sceneStateLights: any;
declare var sceneStateObjects: any;
declare var sceneStateObjectsWithMaterials: any;
declare var sceneStatePointsWithMaterials: any;
declare var sceneStateSprites: any;
declare var sceneStateRibbons: any;
declare var sceneStateSplats: any;
declare var sceneShowSplatPoster: any;
declare var sceneTRSToMat4: any;
declare var sceneTRSToMat4Into: any;
declare var sceneTypedFloatArray: any;
declare var sceneViewportValue: any;
declare var sceneWaterAdvanceClock: any;
declare var sceneWaterResetClock: any;
declare var sceneWebGPUDiagnostics: any;
declare var setAttrValue: any;
declare var setStyleValue: any;
declare var setupSceneDragInteractions: any;
declare var setupSceneGizmoDragInteractions: any;
declare var setupScenePickInteractions: any;
declare function sceneFrameMeterRecord(owner: unknown, frameMS: number, startMS: number, endMS: number, quality: unknown): void;
declare function sceneFrameMeterStats(owner: unknown, backend: unknown, quality: unknown, viewport: unknown): unknown;
declare function sceneReadinessReset(owner: unknown, nowMS: number): void;
declare function sceneReadinessRecord(owner: unknown, nowMS: number, readings: unknown, announce: unknown, usable?: unknown): void;
declare function sceneResourceReadings(renderer: unknown, state: unknown): { pending: number; failed: number; refinements?: number };
declare function sceneReadinessAnnounce(mount: unknown, detail: unknown, usable?: boolean): void;
declare var webGPUObjectModelMatrix: any;

declare var sceneSkyUniformData: any;
declare var sceneSelenaFillLighting: any;
declare var sceneSelenaLightingValue: any;
declare var sceneSelenaShadowMapSlot: any;
declare var sceneSelenaFrameLighting: any;
declare var sceneSelenaWGPUTextureLayout: any;
declare function sceneTextureChannelSource(image: any, descriptor: any): any;
declare function sceneSelenaReplaceMarkedRegion(source: string, beginMarker: string, endMarker: string, replacement: string): { source: string; replaced: boolean };
declare function sceneSelenaInsertAtMarker(source: string, marker: string, snippet: string, fallbackAnchor: string): string;
declare function sceneLinearSRGBToDisplayP3(rgb: ArrayLike<number>): [number, number, number];
declare function sceneLinearDisplayP3ToSRGB(rgb: ArrayLike<number>): [number, number, number];
declare function sceneInstancedTypedArrayEqual(a: any, b: any): boolean;
declare function sceneSRGBChannelToLinear(value: any): number;
declare function sceneDielectricF0(ior: any): number;
declare function sceneBloomBlur(radius: any): [number, number, number];
declare var sceneDataTextureView: any;
declare var sceneDataTextureSampler: any;
declare var sceneDataTextureBind: any;
declare var sceneSelenaShadowMapView: any;
declare var sceneSkyPhysicalParams: any;
declare var sceneSkyPhysicalShaderSource: any;
declare var sceneSkyPhysicalSource: any;
declare var sceneOceanUniformData: any;
// The ocean passes ship beside each renderer, in the ocean chunks and in
// bootstrap.js. A chunk takes the renderer's helpers through its bind function.
declare function bindOceanWebGL(helpers: any): void;
declare function bindOceanWebGPU(helpers: any): void;
declare function sceneOceanWebGLDraw(resources: any, gl: any, opts: any): void;
declare function wgpuOceanCreate(resources: any, host: any, featureKey: number): any;
declare function wgpuOceanDraw(resources: any, pass: any, opts: any): boolean;

declare function createSceneWebGLMipBloom(host: any): any;
declare function createSceneWebGPUMipBloom(host: any): any;

declare function sceneDetailVariantKey(kind: any, detail: any): any;
declare function sceneDetailUniformData(detail: any, masks: any, enabled: any): any;
declare function sceneDetailTextureRecords(detail: any, load: any): any;
declare function sceneDetailShaderSource(language: any): any;
declare function sceneDetailQualityEnabled(state: any): any;
declare function sceneAtmosphereQuality(meta: any): any;
declare function sceneReflectionMatrices(view: any, proj: any, level: number, webgpu: boolean): any;
declare function sceneReflectWebGL(resources: any, gl: any, opts: any): any;
declare function sceneReflectWebGPU(resources: any, device: any, opts: any): any;
declare function sceneReflectDispose(resources: any): void;
declare function sceneOceanReflectGLSL(): string;
declare function sceneOceanReflectWGSL(): string;

declare function sceneReflectWebGLBegin(resources: any, gl: any, opts: any): any;
declare function sceneReflectWebGLEnd(resources: any, width: number, height: number): void;
declare function sceneReflectWebGLDrawOpaque(gl: any, ctx: any, view: any, proj: any): void;
declare function sceneWebGLSafeSyncFrameUBO(gl: any, program: any, view: any, proj: any, camera: any, bundle: any, linear: any): void;
declare function sceneReleaseTextAtlases(mount: any): void;
declare function sceneReflectOpaqueList(list: any, materials: any): any;

declare function sceneReflectWebGLBind(gl: any, program: any, record: any): void;

declare function sceneAtmosphereTier(state: any, deviceTier?: any): any;

declare function sceneCloudWebGLDraw(resources: any, gl: any, opts: any): void;
declare function sceneCloudWebGPUDraw(resources: any, device: any, pass: any, opts: any): void;
declare function sceneCloudDispose(resources: any): void;

declare function sceneAtmosphereBundle(bundle: any, meta: any): any;
declare function sceneAtmosphereEffects(effects: any, env: any, meta: any, lights?: any): any;
declare function sceneAtmosphereInverse(m: any): Float32Array;
declare function createSceneAtmospherePostWebGL(host: any): any;
declare function createSceneAtmospherePostWebGPU(host: any): any;
interface Window {
  __gosx_scene3d_ocean_waves: any;
  __gosx_scene3d_ocean_query: any;
  __gosx_scene3d_elio_ocean: any;
  __gosx_scene3d_ocean_fft_surface: any;
  __gosx_scene3d_ocean_fft_api: any;
  __gosx_scene3d_shadows_api: any;
  __gosx_scene3d_instanced_shaders_api: any;
  __gosx_scene3d_webgl_ocean_api: any;
  __gosx_scene3d_webgpu_ocean_api: any;
  __gosx_scene3d_terrain_api: any;
  __gosx_scene3d_crowd_api: any;
  __gosx_scene3d_hair_sss_wgpu_api: any;
  __gosx_scene3d_ribbon_api: any;
  __gosx_scene3d_ocean_fft_surface_gl: any;
  __gosx_elio_graph: any;
  __gosx_scene3d_elio_synth_api: any;
  __gosx_scene3d_ocean_fft_gl_api: any;
  __gosx_scene3d_vessel_api: any;
  __gosx_scene3d_vessel_navigation: any;
}
// Transmission shader/resource fragments precede their backend in each chunk.
declare function wgpuPBRWithoutScreenTransmission(src: string): string;
declare function sceneCreateTransmissionWebGL(gl: any): any;
declare function wgpuCreateTransmissionResources(device: any): any;
declare function sceneTransmissionPresent(bundle: any): boolean;
declare function sceneTransmissionMaterial(material: any): boolean;
declare function sceneTransmissionDepthWrite(object: any, material: any, defaultWrite: boolean): boolean;
declare function sceneTransmissionSettings(frameMeta: any, mount: any): { screen: boolean; levels: number };
declare function sceneRenderBackground(background: any, effect: any): number[];
declare function sceneTransmissionEffects(effects: any[], environment: any, bundle?: any): any[];
declare function sceneFrameLinear(effects: any[]): boolean;
declare function sceneTransmissionVolume(material: any): number[];
declare function sceneTransmissionPublish(mount: any, state: string): void;

declare var scenePickTargetAtEvent: any;

declare var sceneScreenToRay: any;

declare function sceneSpecularBloomRequested(effects: any[]): boolean;
declare function sceneSpecularBloomEffects(bundle: any, effects: any[], backend: string, unsupported: boolean, mount: any): any[];
declare namespace sceneSpecularBloomEffects { var failed: Set<string>; }
declare function setSharedSignalValue(name: string, value: any): any;

declare var scenePrepareCrowdColors: any;
declare var sceneCommitCrowdPoseUpdates: any;
declare var sceneCrowdBatchTouch: any;
declare var sceneWorldObjectRenderPass: any;

declare function sceneOceanReflections(raw: any): any;
declare function sceneSkyClouds(raw: any): any;
declare function sceneCloudUniformData(opts: any, out?: Float32Array): Float32Array;
declare function sceneAtmospherePostKey(effect: any): string;
declare function sceneAtmospherePostUniforms(effect: any, ctx: any, webgpu: boolean, out: Float32Array): any;
declare function sceneAgXSource(kind: string): string;
declare const SCENE_TEXTURE_UNIT_FIRST_SHARED: number;
interface HTMLElement { __gosxScene3DHandle?: any }
interface GPUBindGroupLayoutDescriptor { entries: Iterable<object> }
interface GPUPipelineLayoutDescriptor { bindGroupLayouts: Iterable<GPUBindGroupLayout | null> }
interface GPUBindGroupLayout {}
interface GPUPipelineLayout {}
interface GPUDevice {
  createBindGroupLayout(desc: GPUBindGroupLayoutDescriptor): GPUBindGroupLayout;
  createPipelineLayout(desc: GPUPipelineLayoutDescriptor): GPUPipelineLayout;
}

declare function sceneFogLights(config: any, lights: any): any[];
// 26y-feature-scene3d-webgpu-water-prefix.ts defines this in the lazy water chunk only.
declare const createSceneWebGPUWater: ((...host: unknown[]) => ReturnType<typeof sceneStartWebGPUWater>) | undefined;
