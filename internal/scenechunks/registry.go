// Package scenechunks owns the Scene3D lazy chunk build and browser metadata.
// It stays below scene and island in the import graph.
package scenechunks

import (
	"strings"
	"sync"
)

// Content-gated feature keys shared by the public scene and island adapters.
const (
	VisBuffer        = "visbuffer"
	VSM              = "vsm"
	TAAU             = "taau"
	HairSSS          = "hair-sss"
	GPUBVH           = "gpu-bvh"
	GI               = "gi"
	PathTracer       = "pathtracer"
	NeuralML         = "neural-ml"
	ElioVFX          = "elio-vfx"
	ElioSynth        = "elio-synth"
	WorldStream      = "world-stream"
	PipelineIDBCache = "pipeline-idb-cache"
	Deformable       = "deformable"
	HDR              = "hdr"
	SWRaster         = "sw-raster"
	VisBufferTile    = "visbuffer-tile"
	RadianceCascades = "radiance-cascades"
	Optics           = "optics"
	StudioIBL        = "studio-ibl"
	PlanarReflector  = "planar-reflector"
	SelenaEffect     = "selena-effect"
	GPUDriven        = "gpu-driven"
	Foliage          = "foliage"
	WaterWakes       = "water-wakes"
)

// Spec describes a chunk, its browser contract and the scene content using it.
type Spec struct {
	Key, FeatureName, ChunkFile, DefaultPath          string
	DataAttr, IntegrityAttr, DatasetKey, IntegrityKey string
	APIKey, AltAPIKey, Content                        string
	Sources                                           []string
	// LegacyOrder preserves the public feature flag order; zero is excluded.
	LegacyOrder int
	// DemandOrder preserves the optional runtime's demand-load order.
	DemandOrder int
	// FeatureAsset selects build.json runtime.features rather than a legacy field.
	FeatureAsset bool
}

func chunk(key, api, altAPI, content string, legacy, demand int, feature bool, sources ...string) Spec {
	name := "scene3d-" + key
	dataset := "gosxScene3d"
	for _, part := range strings.Split(key, "-") {
		dataset += strings.ToUpper(part[:1]) + part[1:]
	}
	return Spec{Key: key, FeatureName: name, ChunkFile: "bootstrap-feature-" + name + ".js", DefaultPath: "/gosx/bootstrap-feature-" + name + ".js",
		DataAttr: "data-gosx-" + name + "-url", IntegrityAttr: "data-gosx-" + name + "-integrity", DatasetKey: dataset + "Url", IntegrityKey: dataset + "Integrity",
		APIKey: api, AltAPIKey: altAPI, Content: content, LegacyOrder: legacy, DemandOrder: demand, FeatureAsset: feature, Sources: sources}
}

// registry is the only authored Scene3D chunk list. Build source paths are
// relative to client/js, matching the bootstrap build's source-map labels.
// Initialize on first lookup so merely importing scene in a WASM consumer
// does not retain the build-source table in its startup path.
var registry []Spec
var registryOnce sync.Once

func specs() []Spec {
	registryOnce.Do(func() {
		registry = []Spec{
			chunk("webgl", "__gosx_scene3d_webgl_api", "", "renderer selection permits WebGL", 0, 0, false,
				"bootstrap-src/26j-feature-scene3d-webgl-prefix.ts",
				"bootstrap-src/15a1-scene-texture-budget.ts",
				"bootstrap-src/16c3-scene-data-texture-shims.ts",
				"bootstrap-src/16e-scene-webgl-legacy.ts",
				"../runtime/scene3d/webgl-material.ts",
				"../runtime/scene3d/webgl-brdf.ts",
				"../runtime/scene3d/webgl-area-lights.ts",
				"../runtime/scene3d/webgl-transmission.ts",
				"../runtime/scene3d/webgl-detail.ts",
				"../runtime/scene3d/webgl-selena-surface.ts",
				"../runtime/scene3d/webgl-points.ts",
				"../runtime/scene3d/webgl-vao-ubo.ts",
				"../runtime/scene3d/webgl-textures.ts",
				"../runtime/scene3d/webgl-views.ts",
				"../runtime/scene3d/webgl-frame.ts",
				"../runtime/scene3d/webgl-shadow-atlas.ts",
				"../runtime/scene3d/webgl-frame-timer.ts",
				"../runtime/scene3d/webgl-lit-shaders.ts",
				"../runtime/scene3d/webgl-shadow-pass.ts",
				"../runtime/scene3d/webgl-post-programs.ts",
				"../runtime/scene3d/webgl-water-sim.ts",
				"../runtime/scene3d/webgl-water.ts",
				"../runtime/scene3d/webgl-post-chain.ts",
				"../runtime/scene3d/webgl-lit-uniforms.ts",
				"../runtime/scene3d/webgl-selena-program.ts",
				"../runtime/scene3d/webgl-programs.ts",
				"../runtime/scene3d/webgl-lights.ts",
				"../runtime/scene3d/webgl-environment.ts",
				"../runtime/scene3d/webgl.ts",
				"../runtime/scene3d/webgl-context.ts",
				"../runtime/scene3d/webgl-instanced-custom.ts",
				"../runtime/scene3d/webgl-ocean-host.ts",
				"../runtime/scene3d/webgl-volumetric-fog.ts",
				"../runtime/scene3d/webgl-warmup.ts",
				"../runtime/scene3d/webgl-atmosphere.ts",
				"../runtime/scene3d/webgl-specular-bloom.ts",
				"../runtime/scene3d/webgl-bloom.ts",
				"../runtime/scene3d/webgl-depth-post.ts",
				"../runtime/scene3d/webgl-contact-shadows.ts",
				"../runtime/scene3d/webgl-soft-particles.ts",
				"../runtime/scene3d/webgl-postfx.ts",
				"bootstrap-src/26j-feature-scene3d-webgl-suffix.ts"),
			chunk("experience", "__gosx_runtime_api.scene3DExperience", "", "experienceRef, metricsSignal, optics, presentation, dayCycle or exploration", 0, 0, false,
				"../runtime/scene3d/mount-presentation.ts"),
			chunk("command", "__gosx_scene3d_command_bridge", "", "first public scene command", 0, 0, false,
				"../runtime/scene3d/command-runtime.ts"),
			chunk("pose-interp", "__gosx_scene3d_pose_interp_api", "", "first timed pose frame", 0, 0, true,
				"../runtime/scene3d/pose-interp.ts"),
			chunk("instance-stream", "__gosx_scene3d_instance_stream_bridge", "", "first applyInstanceStream call", 0, 0, false,
				"../runtime/scene3d/instance-stream.ts"),
			chunk("hydrate", "__gosx_runtime_api.scene3DHydrateInitialProgram", "", "progressive model hydration", 0, 0, false,
				"../runtime/scene3d/hydrate-input.ts"),
			chunk("webgpu", "__gosx_scene3d_webgpu_api", "", "renderer selection permits WebGPU", 0, 0, false,
				"bootstrap-src/26e-feature-scene3d-webgpu-prefix.ts",
				"bootstrap-src/26e1-feature-scene3d-webgpu-compute-bridge.ts",
				"bootstrap-src/16c3-scene-data-texture-shims.ts",
				"../runtime/scene3d/webgpu-material.ts",
				"../runtime/scene3d/webgpu-brdf.ts",
				"../runtime/scene3d/webgpu-probes.ts",
				"../runtime/scene3d/webgpu-clustered-lights.ts",
				"../runtime/scene3d/webgpu-transmission.ts",
				"../runtime/scene3d/webgpu-detail.ts",
				"../runtime/scene3d/webgpu-selena-surface.ts",
				"../runtime/scene3d/webgpu-material-hooks.ts",
				"../runtime/scene3d/webgpu-instanced-custom.ts",
				"../runtime/scene3d/pipeline-recovery.ts",
				"../runtime/scene3d/webgpu-selena-textures.ts",
				"../runtime/scene3d/webgpu-cutaway.ts",
				"../runtime/scene3d/webgpu-shadows.ts",
				"../runtime/scene3d/webgpu-shadow-authored.ts",
				"../runtime/scene3d/webgpu-vsm-forward.ts",
				"../runtime/scene3d/webgpu-shadow-atlas.ts",
				"../runtime/scene3d/webgpu-helpers.ts",
				"../runtime/scene3d/webgpu-present.ts",
				"../runtime/scene3d/webgpu-inspector.ts",
				"../runtime/scene3d/webgpu-timing.ts",
				"../runtime/scene3d/webgpu-mesh-buffers.ts",
				"../runtime/scene3d/webgpu-frame-uniforms.ts",
				"../runtime/scene3d/webgpu-bind-groups.ts",
				"../runtime/scene3d/webgpu-pipeline-cache.ts",
				"../runtime/scene3d/webgpu-shadow-pass.ts",
				"../runtime/scene3d/webgpu-draw-meshes.ts",
				"../runtime/scene3d/webgpu-draw-particles.ts",
				"../runtime/scene3d/webgpu-draw-primitives.ts",
				"../runtime/scene3d/webgpu-canvas-status.ts",
				"../runtime/scene3d/webgpu-instanced-buffers.ts",
				"../runtime/scene3d/webgpu-prepare.ts",
				"../runtime/scene3d/webgpu-lazy-feature-dispatch.ts",
				"../runtime/scene3d/webgpu-lazy-feature-scene.ts",
				"../runtime/scene3d/webgpu-selena-post.ts",
				"../runtime/scene3d/webgpu-post-shaders.ts",
				"../runtime/scene3d/webgpu-compose-present-shader.ts",
				"../runtime/scene3d/webgpu-bloom-bright-shader.ts",
				"../runtime/scene3d/webgpu-textures.ts",
				"../runtime/scene3d/webgpu-frame-guard.ts",
				"../runtime/scene3d/webgpu-shader-common.ts",
				"../runtime/scene3d/webgpu-optional-parts.ts",
				"../runtime/scene3d/webgpu-lit-shaders.ts",
				"../runtime/scene3d/webgpu-post-programs.ts",
				"../runtime/scene3d/webgpu-pipelines.ts",
				"../runtime/scene3d/webgpu-picking.ts",
				"../runtime/scene3d/webgpu-light-buffer.ts",
				"../runtime/scene3d/webgpu-draw-bundles.ts",
				"../runtime/scene3d/webgpu-surface-state.ts",
				"../runtime/scene3d/webgpu-sky.ts",
				"../runtime/scene3d/webgpu-frame-passes.ts",
				"../runtime/scene3d/webgpu.ts",
				"../runtime/scene3d/webgpu-material-frame.ts",
				"bootstrap-src/16a1-scene-webgpu-selena-uniforms.ts",
				"../runtime/scene3d/webgpu-ocean-host.ts",
				"../runtime/scene3d/webgpu-atmosphere.ts",
				"../runtime/scene3d/webgpu-specular-bloom.ts",
				"../runtime/scene3d/webgpu-bloom.ts",
				"../runtime/scene3d/webgpu-contact-shadows.ts",
				"../runtime/scene3d/webgpu-points.ts",
				"../runtime/scene3d/webgpu-soft-particles.ts",
				"../runtime/scene3d/webgpu-postfx.ts",
				"bootstrap-src/26e-feature-scene3d-webgpu-suffix.ts"),
			chunk("compute", "__gosx_scene3d_compute_api", "", "computeParticles, instancedMeshes or particleBursts", 0, 0, false,
				"bootstrap-src/26k-feature-scene3d-compute-prefix.ts",
				"../runtime/scene3d/instanced-cull-kernel.ts",
				"../runtime/scene3d/compute.ts",
				"bootstrap-src/26k-feature-scene3d-compute-suffix.ts"),
			chunk("ocean-query", "__gosx_scene3d_ocean_query_api", "", "vessel node or experienceRef", 0, 0, false,
				"../runtime/scene3d/ocean-query.ts"),
			chunk("ocean-fft", "__gosx_scene3d_ocean_fft_api", "", "ocean.spectrum or enabled computeGraphs", 0, 0, false,
				"../runtime/scene3d/ocean-fft-kernels.ts",
				"../runtime/scene3d/elio-graph.ts",
				"../runtime/scene3d/elio-graph-gather.ts",
				"../runtime/scene3d/elio-graph-compute.ts",
				"../runtime/scene3d/ocean-fft-surface.ts",
				"../runtime/scene3d/ocean-fft-surface-gl.ts",
				"../runtime/scene3d/ocean-fft.ts"),
			chunk("vessel", "__gosx_scene3d_vessel_api", "", "vessel.nodeID or experienceRef", 0, 0, false,
				"../runtime/scene3d/vessel-instruments.ts",
				"../runtime/scene3d/vessel-navigation.ts",
				"../runtime/scene3d/vessel-physics.ts",
				"../runtime/scene3d/vessel-input.ts",
				"../runtime/scene3d/vessel-model.ts",
				"../runtime/scene3d/vessel-wake.ts",
				"../runtime/scene3d/vessel-external.ts",
				"../runtime/scene3d/vessel-decks.ts",
				"../runtime/scene3d/vessel-cutaway.ts",
				"../runtime/scene3d/mount-vessel.ts"),
			chunk("hierarchy", "__gosx_scene3d_hierarchy_api", "", "public hierarchy operations", 0, 0, false,
				"../runtime/scene3d/hierarchy.ts"),
			chunk("selena-lighting", "__gosx_scene3d_selena_lighting_api", "", "material shader layout reads lighting context", 0, 0, false,
				"bootstrap-src/26n-feature-scene3d-selena-lighting-prefix.ts",
				"bootstrap-src/16c2-scene-selena-lighting.ts",
				"bootstrap-src/26n-feature-scene3d-selena-lighting-suffix.ts"),
			chunk("data-texture", "__gosx_scene3d_data_texture_api", "", "material reads a data texture", 0, 0, false,
				"../runtime/scene3d/data-texture.ts"),
			chunk("warmup", "__gosx_scene3d_warmup_api", "", "shaderWarmup", 0, 0, false,
				"../runtime/scene3d/pipeline-warmup.ts"),
			chunk("text-atlas", "__gosx_scene3d_text_atlas_api", "", "textAtlases", 0, 0, false,
				"../runtime/scene3d/text-atlas.ts"),
			chunk("particle-burst", "__gosx_scene3d_api['particle-burst']", "", "particleBursts", 0, 0, false,
				"../runtime/scene3d/particle-burst.ts"),
			chunk("postfx-webgpu", "__gosx_scene3d_postfx_webgpu_api", "", "WebGPU post effects or wboit", 0, 18, false,
				"bootstrap-src/26o-feature-scene3d-postfx-webgpu-prefix.ts",
				"../runtime/scene3d/temporal-camera.ts",
				"../runtime/scene3d/taa-wgpu.ts",
				"../runtime/scene3d/dof-wgpu.ts",
				"../runtime/scene3d/exposure-wgpu.ts",
				"../runtime/scene3d/gtao-wgpu.ts",
				"../runtime/scene3d/ssr-wgpu.ts",
				"../runtime/scene3d/wboit-wgpu.ts",
				"../runtime/scene3d/rendergraph-wgpu.ts",
				"../runtime/scene3d/volumetrics-wgpu.ts",
				"bootstrap-src/26o-feature-scene3d-postfx-webgpu-api.ts"),
			chunk("postfx-webgl", "__gosx_scene3d_postfx_webgl_api", "", "postEffects or postFX", 0, 0, false,
				"bootstrap-src/26o-feature-scene3d-postfx-webgl-prefix.ts",
				"../runtime/scene3d/temporal-camera.ts",
				"../runtime/scene3d/taa-motion-gl.ts",
				"../runtime/scene3d/taa-gl.ts",
				"../runtime/scene3d/dof-gl.ts",
				"../runtime/scene3d/exposure-gl.ts",
				"bootstrap-src/26o-feature-scene3d-postfx-webgl-api.ts"),
			chunk("depthfx", "__gosx_scene3d_depthfx_api", "", "decals or motion blur", 0, 0, false,
				"../runtime/scene3d/depthfx.ts",
				"../runtime/scene3d/decal-data.ts",
				"../runtime/scene3d/decal-wgpu.ts",
				"../runtime/scene3d/decal-gl.ts",
				"../runtime/scene3d/motion-blur.ts",
				"../runtime/scene3d/motion-blur-wgpu.ts",
				"../runtime/scene3d/motion-blur-gl.ts"),
			chunk("smaa", "__gosx_scene3d_smaa_api", "", "smaa post effect", 0, 0, true,
				"../runtime/scene3d/smaa.ts",
				"../runtime/scene3d/smaa-wgpu.ts",
				"../runtime/scene3d/smaa-gl.ts"),
			chunk("screen-fx", "__gosx_scene3d_screen_fx_api", "", "ssao, gtao, ssr or wboit post effect, or optics glare", 0, 0, true,
				"../runtime/scene3d/screen-fx.ts",
				"../runtime/scene3d/screen-fx-gl.ts",
				"../runtime/scene3d/screen-fx-mesh-gl.ts"),
			chunk(VisBuffer, "__gosx_scene3d_visbuffer_wgpu_api", "", "visBuffer.enabled", 1, 7, true,
				"../runtime/scene3d/residency.ts",
				"../runtime/scene3d/virtual-texture.ts",
				"../runtime/scene3d/gpu-scene-wgpu.ts",
				"../runtime/scene3d/cluster-pages-wgpu.mts",
				"../runtime/scene3d/cluster-hierarchy-wgpu.mts",
				"../runtime/scene3d/cluster-material-wgpu.mts",
				"../runtime/scene3d/cluster-residency-wgpu.mts",
				"../runtime/scene3d/cluster-shadows-wgpu.mts",
				"../runtime/scene3d/cluster-shadow-pages-wgpu.mts",
				"../runtime/scene3d/visbuffer-wgpu.ts",
				"../runtime/scene3d/visbuffer-bridge.ts"),
			chunk(VSM, "__gosx_scene3d_vsm_wgpu_api", "", "vsm.enabled", 2, 8, true,
				"../runtime/scene3d/vsm-wgpu.ts"),
			chunk(TAAU, "__gosx_scene3d_taau_wgpu_api", "", "taau.enabled or taau post effect", 3, 9, true,
				"../runtime/scene3d/temporal-camera.ts",
				"../runtime/scene3d/taau-wgpu.ts"),
			chunk(HairSSS, "__gosx_scene3d_hair_sss_wgpu_api", "", "hairSSS.enabled on scene, materials or objects; areaLights", 4, 10, true,
				"../runtime/scene3d/hair-sss-wgpu.ts"),
			chunk(GPUBVH, "__gosx_scene3d_bvh_wgpu_api", "", "gpuBVH.enabled, gi.enabled or pathTracer.enabled", 5, 11, true,
				"../runtime/scene3d/bvh-refit.ts",
				"../runtime/scene3d/gpu-bvh-wgpu.ts"),
			chunk(GI, "__gosx_scene3d_gi_wgpu_api", "", "gi.enabled", 6, 12, true,
				"../runtime/scene3d/gi-wgpu.ts"),
			chunk(PathTracer, "__gosx_scene3d_pathtracer_wgpu_api", "", "pathTracer.enabled", 7, 13, true,
				"../runtime/scene3d/pathtracer-wgpu.ts"),
			chunk(ElioVFX, "__gosx_scene3d_elio_vfx_api", "", "elioVFX.enabled on scene or computeParticles", 8, 14, true,
				"../runtime/scene3d/elio-vfx.ts"),
			chunk(ElioSynth, "__gosx_scene3d_elio_synth_api", "", "elioSynth.enabled on scene, materials or objects", 9, 15, true,
				"../runtime/scene3d/elio-synth.ts"),
			chunk(WorldStream, "__gosx_scene3d_world_stream_api", "__gosx_scene3d_floating_origin_api", "worldStream.enabled or floatingOrigin.enabled", 10, 16, true,
				"../runtime/scene3d/floating-origin.ts",
				"../runtime/scene3d/world-stream.ts",
				"../runtime/scene3d/world-host.ts"),
			chunk("webgpu-water", "__gosx_scene3d_webgpu_water_api", "", "WebGPU water systems", 0, 1, true,
				"bootstrap-src/26y-feature-scene3d-webgpu-water-prefix.ts",
				"bootstrap-src/scene3d-webgpu-water-shaders.ts",
				"../runtime/scene3d/webgpu-water-settings.ts",
				"../runtime/scene3d/webgpu-water-objects.ts",
				"../runtime/scene3d/webgpu-water-selena.ts",
				"../runtime/scene3d/webgpu-water-events.ts",
				"../runtime/scene3d/webgpu-water-bindings.ts",
				"../runtime/scene3d/webgpu-water-systems.ts",
				"../runtime/scene3d/webgpu-water-selena-draws.ts",
				"../runtime/scene3d/webgpu-water-surface.ts",
				"../runtime/scene3d/webgpu-water-object-passes.ts",
				"../runtime/scene3d/webgpu-water.ts",
				"bootstrap-src/26y-feature-scene3d-webgpu-water-suffix.ts"),
			chunk("webgpu-post", "__gosx_scene3d_webgpu_post_api", "", "post effects or an HDR environment on WebGPU", 0, 32, true,
				"bootstrap-src/26r-feature-scene3d-webgpu-post-prefix.ts",
				"../runtime/scene3d/webgpu-post.ts",
				"bootstrap-src/26r-feature-scene3d-webgpu-post-suffix.ts"),
			chunk("webgl-ocean", "__gosx_scene3d_webgl_ocean_api", "", "environment.ocean on WebGL2", 0, 34, true,
				"bootstrap-src/26x-feature-scene3d-webgl-ocean-prefix.ts",
				"../runtime/scene3d/webgl-ocean.ts",
				"../runtime/scene3d/webgl-reflect.ts",
				"bootstrap-src/26x-feature-scene3d-webgl-ocean-api.ts",
				"bootstrap-src/26x-feature-scene3d-webgl-ocean-suffix.ts"),
			chunk("webgpu-ocean", "__gosx_scene3d_webgpu_ocean_api", "", "environment.ocean on WebGPU", 0, 35, true,
				"bootstrap-src/26x-feature-scene3d-webgpu-ocean-prefix.ts",
				"../runtime/scene3d/webgpu-ocean.ts",
				"../runtime/scene3d/webgpu-reflect.ts",
				"bootstrap-src/26x-feature-scene3d-webgpu-ocean-api.ts",
				"bootstrap-src/26x-feature-scene3d-webgpu-ocean-suffix.ts"),
			chunk("webgpu-crowd", "__gosx_scene3d_webgpu_crowd_api", "", "WebGPU crowd meshes", 0, 2, true,
				"../runtime/scene3d/webgpu-crowd.ts"),
			chunk("model-hydration", "__gosx_scene3d_model_hydration_api", "", "progressive GLTF models", 0, 3, true,
				"bootstrap-src/26u-feature-scene3d-model-live-prefix.ts",
				"../runtime/scene3d/model-pose-data.ts",
				"../runtime/scene3d/mount-model-live.ts",
				"../runtime/scene3d/skinned-mesh.ts",
				"bootstrap-src/17c-scene-crowd-batch.ts",
				"bootstrap-src/26u-feature-scene3d-model-live-suffix.ts",
				"../runtime/scene3d/model-hydration.ts"),
			chunk(HDR, "__gosx_scene3d_hdr_api", "", "Radiance HDR environment", 0, 19, true,
				"bootstrap-src/16b-scene-hdr.ts"),
			chunk("control-forms", "__gosx_scene3d_control_forms_api", "", "managed fluid or water controls", 0, 4, true,
				"bootstrap-src/scene3d-control-forms.ts"),
			chunk("overlay-dom", "__gosx_scene3d_overlay_dom_api", "", "labels, sprites or html", 0, 5, true,
				"../runtime/scene3d/overlay-dom.ts"),
			chunk("dom-regions", "__gosx_scene3d_dom_regions_api", "", "DOM region post effects or scene3dBindings", 0, 6, true,
				"../runtime/scene3d/dom-regions.ts"),
			chunk(PipelineIDBCache, "__gosx_scene3d_pipeline_idb_cache_api", "", "pipelineIDBCache.enabled", 11, 17, true,
				"../runtime/scene3d/pipeline-idb-cache.ts"),
			chunk(SWRaster, "__gosx_scene3d_sw_raster_wgpu_api", "", "visBuffer.hybridSW or swRaster.enabled", 13, 22, true,
				"../runtime/scene3d/sw-raster-wgpu.mts",
				"../runtime/scene3d/sw-raster-bridge.ts"),
			chunk(VisBufferTile, "__gosx_scene3d_visbuffer_tile_api", "", "visBuffer.tileClassify", 14, 23, true,
				"../runtime/scene3d/visbuffer-tile-classify.mts",
				"../runtime/scene3d/visbuffer-tile-bridge.ts"),
			chunk(RadianceCascades, "__gosx_scene3d_radiance_cascades_api", "", "gi.radianceCascades or radianceCascades.enabled", 15, 24, true,
				"../runtime/scene3d/radiance-cascades-wgpu.mts",
				"../runtime/scene3d/radiance-cascades-bridge.ts"),
			chunk(Optics, "__gosx_scene3d_optics_tonemap_api", "", "optics.enabled or toneMapping agx/pbr-neutral", 16, 25, true,
				"../runtime/scene3d/optics-tonemap-wgpu.mts",
				"../runtime/scene3d/optics-tonemap-bridge.ts"),
			chunk("selena-effect", "__gosx_scene3d_selena_effect_api", "", "environment.selenaEffect, environment.selenaPostChain or environment.frameGraph", 19, 28, true,
				"../runtime/scene3d/selena-effect-wgpu.mts",
				"../runtime/scene3d/selena-effect-bridge.ts",
				"../runtime/scene3d/webgpu-frame-graph.mts",
				"../runtime/scene3d/flagship-pipeline.mts",
				"../runtime/scene3d/flagship-pipeline-bridge.ts",
				"../runtime/scene3d/selena-effect-entry.ts"),
			chunk("planar-reflector", "__gosx_scene3d_planar_reflector_api", "", "environment.planarReflector.enabled", 18, 27, true,
				"../runtime/scene3d/planar-reflector-wgpu.mts",
				"../runtime/scene3d/planar-reflector-bridge.ts"),
			chunk("studio-ibl", "__gosx_scene3d_studio_ibl_api", "", "environment.studioIBL.enabled", 17, 26, true,
				"../runtime/scene3d/studio-ibl-wgpu.mts",
				"../runtime/scene3d/studio-ibl-bridge.ts"),
			chunk("model-preparation", "__gosx_scene3d_model_preparation_api", "", "modelPreparation", 0, 0, false,
				"../runtime/scene3d/model-preparation.ts"),
			chunk("timeline", "__gosx_scene3d_api.timeline", "", "timelines", 0, 0, false,
				"../runtime/scene3d/timeline.ts"),
			chunk("environment-probes", "__gosx_scene3d_environment_probes_api", "", "environment.probes", 0, 0, true,
				"../runtime/scene3d/environment-probes.ts"),
			chunk("clustered-lights", "__gosx_scene3d_clustered_lights_api", "", "environment.clusteredLighting", 0, 0, true,
				"../runtime/scene3d/clustered-lights.ts",
				"../runtime/scene3d/clustered-lights-kernel.ts",
				"../runtime/scene3d/clustered-lights-elio.ts"),
			chunk("crowd", "__gosx_scene3d_crowd_api", "", "environment.crowds", 0, 0, true,
				"../runtime/scene3d/crowd-layout.ts",
				"../runtime/scene3d/crowd-rig.ts",
				"../runtime/scene3d/crowd-state.ts",
				"../runtime/scene3d/crowd-glsl.ts",
				"../runtime/scene3d/crowd-wgsl.ts",
				"../runtime/scene3d/crowd.ts"),
			chunk("ribbon", "__gosx_scene3d_ribbon_api", "", "ribbons", 0, 0, true,
				"../runtime/scene3d/ribbon.ts"),
			chunk("splat", "__gosx_scene3d_splat_api", "", "splats", 0, 0, true,
				"../runtime/scene3d/splat-ply.ts",
				"../runtime/scene3d/splat-settings.ts",
				"../runtime/scene3d/residency.ts",
				"../runtime/scene3d/splat-segments.ts",
				"../runtime/scene3d/splat-stream.ts",
				"../runtime/scene3d/splat-records.ts",
				"../runtime/scene3d/splat-fetch.ts",
				"../runtime/scene3d/splat-frustum.ts",
				"../runtime/scene3d/splat-slots.ts",
				"../runtime/scene3d/splat-resident.ts",
				"../runtime/scene3d/splat-wgsl.ts",
				"../runtime/scene3d/splat-sort-wgsl.ts",
				"../runtime/scene3d/splat-deform-wgsl.ts",
				"../runtime/scene3d/splat-wgpu.ts",
				"../runtime/scene3d/splat-gl.ts",
				"../runtime/scene3d/splat-deform.ts",
				"../runtime/scene3d/splat-deform-bridge.ts",
				"../runtime/scene3d/splat-runtime.ts",
				"../runtime/scene3d/splat-mount-bridge.ts"),
			chunk(Deformable, "__gosx_scene3d_deformable_api", "", "deformables", 0, 0, true,
				"../runtime/scene3d/deformable-nedo-shaders.ts",
				"../runtime/scene3d/deformable-contact-shaders.ts",
				"../runtime/scene3d/deformable-solver-shaders.ts",
				"../runtime/scene3d/deformable-weights.ts",
				"../runtime/scene3d/deformable-mesh.ts",
				"../runtime/scene3d/deformable-wgpu.ts",
				"../runtime/scene3d/deformable-host-wgpu.ts"),
			chunk("xr", "__gosx_scene3d_xr_api", "", "scene.XR or an explicit WebXR session", 0, 21, true,
				"../runtime/scene3d/xr-attach.ts"),
			chunk("xr-session", "__gosx_scene3d_xr_session_api", "", "a device that supports the scene's WebXR session", 0, 33, true,
				"../runtime/scene3d/webgl-views.ts",
				"../runtime/scene3d/xr-session.ts"),
			chunk(NeuralML, "__gosx_scene3d_neural_mll_api", "", "neural denoising, material, sky or splat model", 12, 20, true,
				"../runtime/scene3d/neural-mll-wgpu.ts",
				"../runtime/scene3d/ml-shader-wgpu.ts",
				"../runtime/scene3d/neural-denoise-wgpu.ts",
				"../runtime/scene3d/neural-radiance-cache-wgpu.ts",
				"../runtime/scene3d/splat-relight-wgsl.ts",
				"../runtime/scene3d/neural-brdf-wgpu.ts",
				"../runtime/scene3d/neural-ibl-wgpu.ts"),
			chunk("zoom", "__gosx_runtime_api.scene3DZoom", "", "controlZoom, optics or experienceRef", 0, 0, false,
				"../runtime/scene3d/mount-pan.ts",
				"../runtime/scene3d/mount-zoom.ts"),
			chunk("html-surface", "__gosx_scene3d_html_surface_api", "", "texture html, interactive html, wheelScroll or textQuad", 0, 0, true,
				"../runtime/scene3d/html-surface.ts"),
			chunk("terrain", "__gosx_scene3d_terrain_api", "", "environment.terrain, environment.wind or instancedMeshes.lodGroup", 0, 0, true,
				"../runtime/scene3d/terrain.ts",
				"../runtime/scene3d/terrain-wgsl.ts",
				"../runtime/scene3d/terrain-glsl.ts"),
			chunk("shadows", "__gosx_scene3d_shadows_api", "", "shadowAtlas, volumetric fog, a casting point light, or a casting light over terrain or moving vertices", 0, 0, true,
				"bootstrap-src/26t-feature-scene3d-shadows-prefix.ts",
				"bootstrap-src/15a2-scene-shadow-atlas-plan.ts",
				"../runtime/scene3d/shadow-atlas-gl.ts",
				"../runtime/scene3d/volumetric-fog-gl.ts",
				"../runtime/scene3d/shadow-authored-gl.ts",
				"../runtime/scene3d/terrain-shadow.ts",
				"bootstrap-src/26t-feature-scene3d-shadows-suffix.ts"),
			chunk("walk", "__gosx_scene3d_walk_api", "", "walk controls", 0, 0, false,
				"../runtime/scene3d/walk-surfaces.ts",
				"../runtime/scene3d/walk-input.ts",
				"../runtime/scene3d/mount-walk.ts"),
			chunk("decompress", "__gosx_scene3d_api", "", "compressed or generated arrays, previews or compression policy", 0, 0, false,
				"bootstrap-src/26l-feature-scene3d-decompress-prefix.ts",
				"bootstrap-src/11a-scene-decompress.ts",
				"bootstrap-src/11b-scene-points-generate.ts",
				"bootstrap-src/26l-feature-scene3d-decompress-suffix.ts"),
			chunk("gltf", "__gosx_scene3d_gltf_api", "", "GLTF model loading", 0, 0, false,
				"bootstrap-src/26f-feature-scene3d-gltf-prefix.ts",
				"bootstrap-src/19a-scene-ktx2.ts",
				"../runtime/scene3d/gltf-decode-worker.ts",
				"../runtime/scene3d/gltf-draco.ts",
				"../runtime/scene3d/gltf-basis.ts",
				"../runtime/scene3d/gltf-codecs.ts",
				"../runtime/scene3d/gltf-decoder.ts",
				"../runtime/scene3d/gltf-extras.ts",
				"../runtime/scene3d/gltf-animation.ts",
				"../runtime/scene3d/gltf-materials.ts",
				"../runtime/scene3d/gltf-scene.ts",
				"../runtime/scene3d/gltf-variants.ts",
				"../runtime/scene3d/gltf.ts",
				"../runtime/scene3d/asset-ext.ts",
				"../runtime/scene3d/asset-meshopt.ts",
				"bootstrap-src/26f-feature-scene3d-gltf-suffix.ts"),
			chunk("animation", "__gosx_scene3d_animation_api", "", "animated model or public animation call", 0, 0, false,
				"bootstrap-src/26g-feature-scene3d-animation-prefix.ts",
				"../runtime/scene3d/animation.ts",
				"bootstrap-src/26g-feature-scene3d-animation-suffix.ts"),
			chunk("animation-graph", "__gosx_scene3d_animation_graph_api", "", "animationGraph", 0, 0, true,
				"bootstrap-src/26n-feature-scene3d-animation-graph-prefix.ts",
				"../runtime/scene3d/animation-rig.ts",
				"../runtime/scene3d/ik.ts",
				"../runtime/scene3d/animation-graph.ts",
				"bootstrap-src/26n-feature-scene3d-animation-graph-suffix.ts"),
			chunk(GPUDriven, "__gosx_scene3d_gpu_driven_api", "", "environment.gpuDriven.enabled", 20, 29, true,
				"../runtime/scene3d/gpu-driven-subgroups.mts",
				"../runtime/scene3d/sab-transform-ring.mts",
				"../runtime/scene3d/gpu-driven-bridge.ts",
				"../runtime/scene3d/gpu-driven-entry.ts"),
			chunk("gpu-driven-host", "__gosx_scene3d_gpu_driven_host_api", "", "Props.GPUDriven or environment.gpuDriven.enabled", 0, 0, true,
				"bootstrap-src/26s-feature-scene3d-gpu-driven-host-prefix.ts",
				"../runtime/scene3d/indirect-instancing.ts",
				"bootstrap-src/26s-feature-scene3d-gpu-driven-host-suffix.ts"),
			chunk("instanced-shaders", "__gosx_scene3d_instanced_shaders_api", "", "an authored shader on an instanced mesh", 0, 0, true,
				"../runtime/scene3d/instanced-shaders.ts"),
			chunk("offscreen-worker", "__gosx_scene3d_offscreen_worker_api", "", "Props.OffscreenWorker", 0, 0, true,
				"../runtime/scene3d/offscreen-worker-runner.mts",
				"../runtime/scene3d/offscreen-worker-scene.mts"),
			chunk(Foliage, "__gosx_scene3d_foliage_api", "", "environment.foliage.enabled", 21, 30, true,
				"../runtime/scene3d/foliage-wgpu.mts",
				"../runtime/scene3d/foliage-bridge.ts",
				"../runtime/scene3d/foliage-entry.ts"),
			chunk(WaterWakes, "__gosx_scene3d_water_wakes_api", "", "environment.waterWakes.enabled", 22, 31, true,
				"../runtime/scene3d/water-wakes-wgpu.mts",
				"../runtime/scene3d/water-wakes-bridge.ts",
				"../runtime/scene3d/water-wakes-entry.ts"),
			chunk("offscreen-host", "__gosx_scene3d_offscreen_host_api", "", "Props.OffscreenWorker", 0, 0, true,
				"bootstrap-src/26v-feature-scene3d-offscreen-host-prefix.ts",
				"../runtime/scene3d/offscreen-worker-mirror.ts",
				"../runtime/scene3d/mount-offscreen.ts",
				"bootstrap-src/26v-feature-scene3d-offscreen-host-suffix.ts"),
			chunk("overlays", "__gosx_scene3d_overlays_api", "", "stats or inspector", 0, 0, true,
				"bootstrap-src/26t-feature-scene3d-overlays-prefix.ts",
				"../runtime/scene3d/overlays.ts",
				"bootstrap-src/26t-feature-scene3d-overlays-suffix.ts"),
			chunk("motion", "__gosx_scene3d_motion_api", "", "transitions, clips, timelines or animated materials", 0, 0, true,
				"bootstrap-src/26w-feature-scene3d-motion-prefix.ts",
				"../runtime/scene3d/scene-motion.ts",
				"bootstrap-src/26w-feature-scene3d-motion-suffix.ts"),
			chunk("controls", "__gosx_scene3d_controls_api", "", "controls, controlZoom, optics, walk or vessel", 0, 0, true,
				"bootstrap-src/26p-feature-scene3d-controls-prefix.ts",
				"bootstrap-src/17a-scene-pointer.ts",
				"../runtime/scene3d/controls-runtime.ts",
				"bootstrap-src/26p-feature-scene3d-controls-suffix.ts"),
			chunk("input", "__gosx_scene3d_input_api", "", "picking, drag, gizmo or focusable nodes", 0, 0, true,
				"bootstrap-src/26q-feature-scene3d-input-prefix.ts",
				"bootstrap-src/17b-scene-input-interactions.ts",
				"bootstrap-src/26q-feature-scene3d-input-suffix.ts"),
		}
	})
	return registry
}

// All returns independent records, so callers cannot mutate the registry.
func All() []Spec {
	out := make([]Spec, len(specs()))
	for i, spec := range specs() {
		out[i] = spec
		out[i].Sources = append([]string(nil), spec.Sources...)
	}
	return out
}

// Lookup accepts the key, manifest feature name or compatibility filename.
func Lookup(key string) (Spec, bool) {
	key = strings.ToLower(strings.TrimSpace(key))
	for _, spec := range specs() {
		if key == spec.Key || key == spec.FeatureName || key == spec.ChunkFile {
			spec.Sources = append([]string(nil), spec.Sources...)
			return spec, true
		}
	}
	return Spec{}, false
}

// Legacy returns the content-gated records supported by the public flag structs.
func Legacy() []Spec {
	var out []Spec
	for order := 1; ; order++ {
		found := false
		for _, spec := range specs() {
			if spec.LegacyOrder == order {
				spec.Sources = append([]string(nil), spec.Sources...)
				out = append(out, spec)
				found = true
				break
			}
		}
		if !found {
			return out
		}
	}
}
