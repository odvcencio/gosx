// Package sceneprobe reads the server decisions from a Scene3D payload once.
package sceneprobe

import (
	"bytes"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"strings"

	"m31labs.dev/gosx/internal/scenechunks"
)

type Texture struct{ URI string }

type IBLTextures struct{ Radiance, Irradiance, BRDFLUT Texture }

func (m Record) Textures() []string {
	sources := []string{m.Texture, m.NormalMap, m.RoughnessMap, m.MetalnessMap, m.OcclusionMap, m.EmissiveMap, m.SpecularIntensityMap, m.SpecularColorMap, m.ORMMap}
	for i, name := range []string{"baseColor", "normal", "roughness", "metalness", "occlusion", "emissive", "specularIntensity", "specularColor", "orm"} {
		descriptor, ok := m.TextureDescriptors[name]
		if !ok {
			for key, value := range m.TextureDescriptors {
				if strings.EqualFold(key, name) {
					descriptor = value
					break
				}
			}
		}
		if strings.TrimSpace(descriptor.URI) != "" {
			sources[i] = descriptor.URI
		}
	}
	if m.ShaderLayout != nil {
		for _, st := range m.ShaderLayout.SurfaceTextures {
			if src := strings.TrimSpace(st.PreviewURI); src != "" {
				sources = append(sources, src)
			} else if src := strings.TrimSpace(st.URI); src != "" {
				sources = append(sources, src)
			}
		}
	}
	return sources
}

type Record struct {
	ID   any
	Kind string

	Src, PreviewSrc, FullSrc                                          string
	Progressive                                                       bool
	Animation, AnimationSeq                                           string
	Instances                                                         []struct{ Animation string }
	Texture, NormalMap, RoughnessMap, MetalnessMap                    string
	OcclusionMap, EmissiveMap, SpecularIntensityMap, SpecularColorMap string
	ORMMap, TileTexture, CubeMap                                      string
	TextureDescriptors                                                map[string]Texture
	// ShaderLayout is the Selena binding descriptor of a custom material;
	// only the parts that gate the Selena lighting chunk are decoded.
	ShaderLayout *ShaderLayout `json:"shaderLayout"`
	// CustomUniforms is read only to find "gosx:data:<key>" texture references.
	CustomUniforms     map[string]json.RawMessage `json:"customUniforms"`
	Uniforms           map[string]json.RawMessage `json:"uniforms"`
	MaterialOverride   *Record                    `json:"materialOverride"`
	RenderShaderLayout *ShaderLayout              `json:"renderShaderLayout"`
	RenderUniforms     map[string]json.RawMessage `json:"renderUniforms"`
	CustomPost         *Record                    `json:"customPost"`
	// LODGroup marks a record in a level-of-detail band, which the terrain chunk
	// selects.
	LODGroup Presence `json:"lodGroup"`
	// CastShadow of a light and CustomVertex of a material gate the shadows chunk.
	// CustomFragment also gates the instanced-shaders chunk.
	CastShadow     Presence `json:"castShadow"`
	CustomVertex   string   `json:"customVertex"`
	CustomFragment string   `json:"customFragment"`

	Generator            Presence `json:"generator"`
	CompressedPositions  Presence `json:"compressedPositions"`
	CompressedSizes      Presence `json:"compressedSizes"`
	CompressedTransforms Presence `json:"compressedTransforms"`
	CompressedTimes      Presence `json:"compressedTimes"`
	CompressedValues     Presence `json:"compressedValues"`
	PreviewPositions     Presence `json:"previewPositions"`
	PreviewSizes         Presence `json:"previewSizes"`
	PreviewTransforms    Presence `json:"previewTransforms"`
	PreviewTimes         Presence `json:"previewTimes"`
	PreviewValues        Presence `json:"previewValues"`

	HairSSS        json.RawMessage `json:"hairSSS"`
	HairSSSKebab   json.RawMessage `json:"hair-sss"`
	ElioVFX        json.RawMessage `json:"elioVFX"`
	ElioVFXKebab   json.RawMessage `json:"elio-vfx"`
	ElioSynth      json.RawMessage `json:"elioSynth"`
	ElioSynthKebab json.RawMessage `json:"elio-synth"`
}

func (rec Record) NeedsDecompress() bool {
	return rec.Generator.Present ||
		rec.CompressedPositions.Present ||
		rec.CompressedSizes.Present ||
		rec.CompressedTransforms.Present ||
		rec.CompressedTimes.Present ||
		rec.CompressedValues.Present ||
		rec.PreviewPositions.Present ||
		rec.PreviewSizes.Present ||
		rec.PreviewTransforms.Present ||
		rec.PreviewTimes.Present ||
		rec.PreviewValues.Present
}

type Clip struct {
	Channels []Record `json:"channels"`
}

// Probe reads the two shapes a Scene3D engine can carry: the wire
// IR under props.scene, and the flat props form the runtime also accepts.
// NeedsCompute reports whether the scene reaches
// bootstrap-feature-scene3d-compute.js. Two paths do: a compute particle
// system, which both renderers build through createSceneParticleSystem, and an
// instanced mesh, which the WebGPU renderer culls on the GPU with a kernel from
// the same file.
//
// Be permissive on purpose. A URL the runtime never uses costs about sixty
// bytes of HTML; a missing URL drops a particle system the author asked for.
func (p *Probe) NeedsCompute() bool {
	if p == nil {
		return false
	}
	if p.ParticleBursts || len(p.ComputeParticles) > 0 || len(p.InstancedMeshes) > 0 || p.ShaderWarmup.WarmsCompute() {
		return true
	}
	return p.Scene.NeedsCompute()
}

// NeedsDecompress reports whether the scene reaches
// bootstrap-feature-scene3d-decompress.js. A compression policy alone is
// enough: progressive and level-of-detail mode both drive the chunk after the
// first frame, even when the first payload arrives plain.
func (p *Probe) NeedsDecompress() bool {
	if p == nil {
		return false
	}
	if p.Compression.NonNull {
		return true
	}
	for i := range p.Points {
		if p.Points[i].NeedsDecompress() {
			return true
		}
	}
	for i := range p.InstancedMeshes {
		if p.InstancedMeshes[i].NeedsDecompress() {
			return true
		}
	}
	for i := range p.Animations {
		for j := range p.Animations[i].Channels {
			if p.Animations[i].Channels[j].NeedsDecompress() {
				return true
			}
		}
	}
	return p.Scene.NeedsDecompress()
}

type experienceFields struct {
	ExperienceRef, MetricsSignal                string
	Optics, Presentation, DayCycle, Exploration json.RawMessage
}

func (p *Probe) HasOptics() bool { return p != nil && len(p.Optics) > 0 && string(p.Optics) != "null" }
func (p *Probe) HasExperience() bool {
	if p == nil {
		return false
	}
	if strings.TrimSpace(p.ExperienceRef) != "" || strings.TrimSpace(p.MetricsSignal) != "" || p.HasOptics() {
		return true
	}
	for _, value := range []json.RawMessage{p.Presentation, p.DayCycle, p.Exploration} {
		if len(value) > 0 && string(value) != "null" {
			return true
		}
	}
	return false
}

// LazyFields captures raw feature-toggle JSON blobs during the single Probe decode.
type LazyFields struct {
	VisBuffer             json.RawMessage `json:"visBuffer"`
	VSM                   json.RawMessage `json:"vsm"`
	TAAU                  json.RawMessage `json:"taau"`
	HairSSS               json.RawMessage `json:"hairSSS"`
	HairSSSKebab          json.RawMessage `json:"hair-sss"`
	GPUBVH                json.RawMessage `json:"gpuBVH"`
	GPUBVHKebab           json.RawMessage `json:"gpu-bvh"`
	GI                    json.RawMessage `json:"gi"`
	PathTracer            json.RawMessage `json:"pathTracer"`
	ElioVFX               json.RawMessage `json:"elioVFX"`
	ElioVFXKebab          json.RawMessage `json:"elio-vfx"`
	ElioSynth             json.RawMessage `json:"elioSynth"`
	ElioSynthKebab        json.RawMessage `json:"elio-synth"`
	FloatingOrigin        json.RawMessage `json:"floatingOrigin"`
	FloatingOriginKebab   json.RawMessage `json:"floating-origin"`
	WorldStream           json.RawMessage `json:"worldStream"`
	WorldStreamKebab      json.RawMessage `json:"world-stream"`
	PipelineIDBCache      json.RawMessage `json:"pipelineIDBCache"`
	PipelineIDBCacheKebab json.RawMessage `json:"pipeline-idb-cache"`
	AreaLights            json.RawMessage `json:"areaLights"`
	SWRaster              json.RawMessage `json:"swRaster"`
	SWRasterKebab         json.RawMessage `json:"sw-raster"`
	RadianceCascades      json.RawMessage `json:"radianceCascades"`
	RadianceCascadesKebab json.RawMessage `json:"radiance-cascades"`
	GPUDriven             json.RawMessage `json:"gpuDriven"`
	Foliage               json.RawMessage `json:"foliage"`
	WaterWakes            json.RawMessage `json:"waterWakes"`
	ToneMapping           string          `json:"toneMapping"`
}

type Probe struct {
	experienceFields
	LazyFields
	ComputeChunk, DecompressChunk, WebGPU, WebGL        bool            `json:"-"`
	MaterialMotion                                      bool            `json:"-"`
	wboit, htmlSurface, domRegions, ocean, terrainTiles bool            `json:"-"`
	lazyFlags                                           map[string]bool `json:"-"`
	MaterialMotionProgram                               json.RawMessage `json:"materialMotionProgram,omitempty"`

	Controls  string
	Stats     Presence `json:"stats"`
	Inspector Presence `json:"inspector"`

	DragToRotate                                                                                          bool
	PickSignalNamespace, EventSignalNamespace, CursorOutputSignal, SelectionInputSignal, GizmoInputSignal string

	Scene                                                                                                                                                    *Probe
	ParticleBursts, Timelines, ControlZoom, ModelPreparation                                                                                                 bool
	PostEffects, PostFX                                                                                                                                      json.RawMessage
	HTML                                                                                                                                                     json.RawMessage `json:"html"`
	Scene3DRules                                                                                                                                             json.RawMessage `json:"scene3dRules"`
	Scene3DBindings                                                                                                                                          json.RawMessage `json:"scene3dBindings"`
	CSSUniforms                                                                                                                                              json.RawMessage `json:"cssUniforms"`
	ForceWebGL, RequireWebGL, PreferCanvas                                                                                                                   bool
	OffscreenWorker                                                                                                                                          bool
	PreferWebGL                                                                                                                                              *bool
	BackendCaps                                                                                                                                              *struct{ Capable []string }
	Compression                                                                                                                                              Presence
	ShaderWarmup                                                                                                                                             WarmupProbe // gate the opt-in warm-up and text atlas chunks
	TextAtlases                                                                                                                                              Presence
	PipelineWarmup                                                                                                                                           Presence // Props.PipelineWarmup travels with the warm-up chunk
	XR                                                                                                                                                       Presence // Props.XR gates the WebXR chunk
	Materials, Groups, ComputeParticles, InstancedMeshes, Points, Models, InstancedGLBMeshes, Objects, Sprites, Ribbons, Splats, WaterSystems, Nodes, Labels []Record

	Lights      []Record
	ShadowAtlas bool

	ComputeGraphs []struct{ Enabled *bool }
	Deformables   []struct{ Enabled *bool }
	Animations    []Clip
	Environment   struct {
		LazyFields
		Optics            json.RawMessage `json:"optics"`
		StudioIBL         json.RawMessage `json:"studioIBL"`
		PlanarReflector   json.RawMessage `json:"planarReflector"`
		SelenaEffect      json.RawMessage `json:"selenaEffect"`
		SelenaPostChain   json.RawMessage `json:"selenaPostChain"`
		FrameGraph        json.RawMessage `json:"frameGraph"`
		EnvMap            string
		IBL               IBLTextures
		Probes            []struct{ IBL IBLTextures }
		ClusteredLighting bool
		Ocean             struct{ Spectrum Presence }
		VolumetricFog     VolumetricFogProbe
		AutoExposure      Presence
		// Terrain, Wind and Crowds gate the terrain and crowd chunks.
		Terrain, Wind Presence
		Crowds        Items
	}
	Walk                            map[string]json.RawMessage
	Vessel                          *struct{ NodeID string }
	Poster                          string
	PosterWidth, PosterHeight       float64
	PosterAlt                       string
	Err                             error `json:"-"`
	ChunkErr, PreloadErr, PosterErr error `json:"-"`
}

// ShaderLayout holds the Selena descriptor fields a page needs to decide
// whether to advertise the Selena scene lighting chunk.
type ShaderLayout struct {
	Context         []string
	Textures        []struct{ Engine, Format, SampleMode string }
	SurfaceTextures []struct {
		URI           string `json:"uri"`
		PreviewURI    string `json:"previewURI"`
		RefinementURI string `json:"refinementURI"`
	} `json:"surfaceTextures"`
}

// selenaLightingInputs are the Selena engine inputs only the lighting chunk
// supplies. The classic cameraPos, sunDir, sunColor and ambient are supplied
// inline by both the WebGL and WebGPU prefix shims on frame 0 without fetching
// the lighting chunk.
var selenaLightingInputs = map[string]bool{
	"cameraForward": true, "fog": true, "exposure": true,
	"skyBetaR": true, "skyBetaM": true, "skySun": true, "skyG": true,
	"wind": true, "windGust": true,
	"lightCount": true, "lights": true,
	"shadow0": true, "shadow1": true, "shadowSplits0": true, "shadowSplits1": true,
	"shadowMatrices0": true, "shadowMatrices1": true, "shadowMap0": true, "shadowMap1": true,
	"planarReflection": true, "opaqueColor": true, "opaqueDepth": true,
}

func (p *Probe) selenaRecordGroups() [][]Record {
	return [][]Record{
		p.Objects, p.InstancedMeshes, p.Points, p.InstancedGLBMeshes, p.Models, p.Sprites,
		p.Materials, p.ShaderWarmup.Materials, p.ComputeParticles, p.postEffectRecords(),
	}
}

func (p *Probe) postEffectRecords() []Record {
	var out []Record
	for _, field := range []json.RawMessage{p.PostEffects, p.PostFX, p.ShaderWarmup.PostEffects} {
		if len(bytes.TrimSpace(field)) == 0 {
			continue
		}
		// Decode entries individually: one malformed entry (for example a
		// plain-string kind) must not discard usable siblings such as a
		// customPost object, matching the browser's normalizer.
		var entries []json.RawMessage
		if json.Unmarshal(field, &entries) == nil {
			for _, entry := range entries {
				var rec Record
				if json.Unmarshal(entry, &rec) == nil {
					out = append(out, rec)
				}
			}
		}
	}
	return out
}

// NeedsSelenaLighting reports whether any Selena material in the scene, in
// either accepted props shape, reads the scene lighting block.
func (p *Probe) NeedsSelenaLighting() bool {
	if p == nil {
		return false
	}
	for _, records := range p.selenaRecordGroups() {
		for _, record := range records {
			if record.readsSelenaLighting() {
				return true
			}
		}
	}
	return p.Scene.NeedsSelenaLighting()
}

// NeedsSelenaDataTexture reports whether any Selena material in the scene reads
// a data texture: a texture the descriptor marks sampleMode "load" or "both",
// one with an explicit float format, or a uniform that references a host-written
// texture ("gosx:data:<key>"). Only such a scene advertises the data-texture
// chunk.
func (p *Probe) NeedsSelenaDataTexture() bool {
	if p == nil {
		return false
	}
	for _, records := range p.selenaRecordGroups() {
		for _, record := range records {
			if record.readsDataTexture() {
				return true
			}
		}
	}
	return p.Scene.NeedsSelenaDataTexture()
}

func (l *ShaderLayout) readsDataTexture() bool {
	if l == nil {
		return false
	}
	for _, texture := range l.Textures {
		switch texture.SampleMode {
		case "load", "both":
			return true
		}
		switch texture.Format {
		case "r16float", "r32float", "rgba16float", "rgba32float":
			return true
		}
	}
	for _, st := range l.SurfaceTextures {
		if strings.HasPrefix(strings.TrimSpace(st.URI), "gosx:data:") {
			return true
		}
	}
	return false
}

// referencesDataTexture is permissive on purpose: a "gosx:data:" substring in
// any custom uniform, bare or inside a {resource|ref|sceneResource} object,
// costs at most one unused chunk URL.
func (r Record) readsSelenaLighting() bool {
	return r.ShaderLayout.readsSelenaLighting() || r.RenderShaderLayout.readsSelenaLighting() || (r.MaterialOverride != nil && r.MaterialOverride.readsSelenaLighting()) || (r.CustomPost != nil && r.CustomPost.readsSelenaLighting())
}

func (r Record) readsDataTexture() bool {
	return r.ShaderLayout.readsDataTexture() || r.RenderShaderLayout.readsDataTexture() || r.referencesDataTexture() || (r.MaterialOverride != nil && r.MaterialOverride.readsDataTexture()) || (r.CustomPost != nil && r.CustomPost.readsDataTexture())
}

func (r Record) referencesDataTexture() bool {
	for _, uniforms := range []map[string]json.RawMessage{r.CustomUniforms, r.Uniforms, r.RenderUniforms} {
		for _, raw := range uniforms {
			if bytes.Contains(raw, []byte("gosx:data:")) {
				return true
			}
		}
	}
	return false
}

func (l *ShaderLayout) readsSelenaLighting() bool {
	if l == nil {
		return false
	}
	for _, name := range l.Context {
		if selenaLightingInputs[name] {
			return true
		}
	}
	for _, texture := range l.Textures {
		if selenaLightingInputs[texture.Engine] {
			return true
		}
	}
	return false
}

// NeedsShaderWarmup reports whether the scene sets Props.ShaderWarmup or
// Props.PipelineWarmup, which bootstrap-feature-scene3d-warmup.js serves.
func (p *Probe) NeedsShaderWarmup() bool {
	return p != nil && (p.ShaderWarmup.Truthy || p.PipelineWarmup.Truthy || p.Scene.NeedsShaderWarmup())
}

// NeedsTextAtlases reports whether the scene declares Props.TextAtlases, which
// bootstrap-feature-scene3d-text-atlas.js draws.
func (p *Probe) NeedsTextAtlases() bool {
	return p != nil && (p.TextAtlases.Truthy || p.Scene.NeedsTextAtlases())
}

// NeedsXR reports whether the scene sets Props.XR, which
// bootstrap-feature-scene3d-xr.js serves.
func (p *Probe) NeedsXR() bool {
	return p != nil && (p.XR.Truthy || p.Scene.NeedsXR())
}

// NeedsDepthFX reports whether the scene declares a decals or motionBlur post
// effect in either accepted props shape. Those passes live in
// bootstrap-feature-scene3d-depthfx.js. An effect entry that cannot be read as
// an object counts as absent.
func (p *Probe) NeedsDepthFX() bool {
	return p != nil && (p.hasPostEffect("decals", "motionBlur") || p.Scene.NeedsDepthFX())
}

// NeedsPostFX reports whether the scene declares a taa or dof post effect, or
// environment.autoExposure, in either accepted props shape. Both renderers run
// those passes from their bootstrap-feature-scene3d-postfx-<backend>.js chunk.
func (p *Probe) NeedsPostFX() bool {
	return p != nil && (p.Environment.AutoExposure.Truthy || p.hasPostEffect("taa", "dof") || p.Scene.NeedsPostFX())
}

// NeedsWebGPUPostFX adds motionBlur and volumetricFog to NeedsPostFX: WebGPU
// motion blur reads the velocity pass and froxel volumetrics run in the WebGPU
// post-effects chunk. WebGL2 marches volumetric fog in its own renderer chunk
// and keeps motion blur camera-only.
func (p *Probe) NeedsWebGPUPostFX() bool {
	return p != nil && (p.NeedsPostFX() || p.Environment.VolumetricFog.Active() || p.hasPostEffect("ssao", "gtao", "ssr", "taau", "wboit", "motionBlur", "volumetric", "volumetrics", "volumetricFog", "volumetricClouds") || p.Scene.NeedsWebGPUPostFX())
}

// NeedsWebGPUPost reports whether the WebGPU renderer draws the scene through
// its post chain, which ships in bootstrap-feature-scene3d-webgpu-post.js: a
// declared post effect, or a feature that renders in HDR (wgpuEnvUsesHDR).
func (p *Probe) NeedsWebGPUPost() bool {
	if p == nil {
		return false
	}
	flags := p.LazyChunkFlags()
	for _, key := range []string{scenechunks.TAAU, "gi", "pathtracer", scenechunks.HairSSS, "elio-vfx", "wboit", scenechunks.VisBuffer, scenechunks.SWRaster, "radiance-cascades", scenechunks.SelenaEffect, "optics"} {
		if flags[key] {
			return true
		}
	}
	return p.NeedsWebGPUPostFX() || p.NeedsDepthFX() || p.NeedsSMAA() || p.hasAnyPostEffect() || p.Scene.NeedsWebGPUPost()
}

func (p *Probe) hasAnyPostEffect() bool {
	for _, field := range []json.RawMessage{p.PostEffects, p.PostFX, p.ShaderWarmup.PostEffects} {
		var list []json.RawMessage
		if json.Unmarshal(field, &list) == nil && len(list) > 0 {
			return true
		}
	}
	return false
}

// NeedsSMAA reports whether the scene declares an smaa post effect in either
// accepted props shape. Both renderers run SMAA from
// bootstrap-feature-scene3d-smaa.js; no other scene fetches it.
func (p *Probe) NeedsSMAA() bool {
	return p != nil && (p.hasPostEffect("smaa") || p.Scene.NeedsSMAA())
}

// NeedsScreenFX reports whether the scene declares an ssao, gtao, ssr or wboit
// post effect, or lens glare in environment.optics. The WebGL2 renderer draws
// those from bootstrap-feature-scene3d-screen-fx.js; no other scene fetches it.
func (p *Probe) NeedsScreenFX() bool {
	return p != nil && (p.hasPostEffect("ssao", "gtao", "ssr", "wboit") || hasGlare(p.Environment.Optics) || p.Scene.NeedsScreenFX())
}

// hasGlare reports whether the environment's optics settings ask for lens glare.
func hasGlare(optics json.RawMessage) bool {
	var setting struct{ Enabled, Glare bool }
	return json.Unmarshal(optics, &setting) == nil && setting.Enabled && setting.Glare
}

// hasPostEffect reports whether the live chain or shader warmup declares an
// effect of one of kinds.
func (p *Probe) hasPostEffect(kinds ...string) bool {
	for _, field := range []json.RawMessage{p.PostEffects, p.PostFX, p.ShaderWarmup.PostEffects} {
		var list []json.RawMessage
		if json.Unmarshal(field, &list) != nil {
			continue
		}
		for _, raw := range list {
			var name string
			if json.Unmarshal(raw, &name) == nil && slices.Contains(kinds, name) {
				return true
			}
			var effect struct{ Kind string }
			if json.Unmarshal(raw, &effect) == nil && slices.Contains(kinds, effect.Kind) {
				return true
			}
		}
	}
	return false
}

// NeedsShadowAtlas reports whether the scene reaches
// bootstrap-feature-scene3d-shadows.js: a shadow atlas, volumetric fog, a point
// light that casts, or any casting light over terrain or over a material that
// can move its vertices. A sun or a spot over plain meshes does not.
func (p *Probe) NeedsShadowAtlas() bool {
	casts, moves := p.shadowNeeds()
	return casts && moves
}

// shadowNeeds reports whether a light casts, and whether what it falls on or how
// it shines needs the shadows chunk. The two can be in different props shapes.
func (p *Probe) shadowNeeds() (casts, moves bool) {
	if p == nil {
		return false, false
	}
	if p.ShadowAtlas || p.Environment.VolumetricFog.Active() || p.hasPostEffect("volumetric", "volumetrics", "volumetricFog") {
		return true, true
	}
	casts, moves = p.Scene.shadowNeeds()
	for _, light := range p.Lights {
		if light.CastShadow.Truthy {
			casts = true
			moves = moves || strings.EqualFold(light.Kind, "point")
		}
	}
	moves = moves || p.Environment.Terrain.Truthy
	for _, records := range [][]Record{p.Objects, p.InstancedMeshes, p.InstancedGLBMeshes, p.Models, p.Materials} {
		moves = moves || slices.ContainsFunc(records, Record.movesVertices)
	}
	return casts, moves
}

func (r Record) movesVertices() bool {
	return r.ShaderLayout != nil || strings.TrimSpace(r.CustomVertex) != "" || (r.MaterialOverride != nil && r.MaterialOverride.movesVertices())
}

// NeedsTerrain reports whether the scene reaches
// bootstrap-feature-scene3d-terrain.js, in either accepted props shape. The
// mount fetches that chunk for Environment.Terrain, for Environment.Wind, and
// for a level-of-detail band (lodGroup) on anything but a mesh or a model.
func (p *Probe) NeedsTerrain() bool {
	if p == nil {
		return false
	}
	if p.Environment.Terrain.Truthy || p.Environment.Wind.Truthy {
		return true
	}
	// Malformed HTML entries are not bands; the browser drops them too.
	var html []Record
	_ = json.Unmarshal(p.HTML, &html)
	banded := func(record Record) bool { return record.LODGroup.Truthy }
	for _, records := range [][]Record{p.InstancedMeshes, p.Points, p.ComputeParticles, p.Labels, p.Sprites, p.Lights, html} {
		if slices.ContainsFunc(records, banded) {
			return true
		}
	}
	return p.Scene.NeedsTerrain()
}

// NeedsTerrainTiles reports whether the scene declares at least one
// Environment.Terrain.Tiles entry, in either accepted props shape.
func (p *Probe) NeedsTerrainTiles() bool {
	return p != nil && (p.terrainTiles || p.Scene.NeedsTerrainTiles())
}

// NeedsCrowds reports whether the scene declares at least one
// Environment.Crowds entry, in either accepted props shape.
func (p *Probe) NeedsCrowds() bool {
	return p != nil && (p.Environment.Crowds.Any || p.Scene.NeedsCrowds())
}

// NeedsGPUDrivenHost reports whether the scene turns GPU-driven drawing on:
// a gpuDriven object (Props.GPUDriven) or environment.gpuDriven.enabled.
func (p *Probe) NeedsGPUDrivenHost() bool {
	if p == nil {
		return false
	}
	object := func(raw json.RawMessage) bool {
		trimmed := bytes.TrimSpace(raw)
		return len(trimmed) > 0 && trimmed[0] == '{'
	}
	return p.lazyFlags[scenechunks.GPUDriven] || object(p.LazyFields.GPUDriven) ||
		p.Scene != nil && object(p.Scene.LazyFields.GPUDriven)
}

// NeedsInstancedShaders reports whether a scene with an instanced mesh has an
// authored shader, which bootstrap-feature-scene3d-instanced-shaders.js rewrites
// to read the instances. Like the mount, it does not match materials to meshes.
func (p *Probe) NeedsInstancedShaders() bool {
	if p == nil {
		return false
	}
	return len(p.InstancedMeshes) > 0 && (slices.ContainsFunc(p.InstancedMeshes, Record.authorsShader) || slices.ContainsFunc(p.Materials, Record.authorsShader)) ||
		p.Scene.NeedsInstancedShaders()
}

func (r Record) authorsShader() bool {
	return r.ShaderLayout != nil || strings.TrimSpace(r.CustomVertex) != "" || strings.TrimSpace(r.CustomFragment) != "" ||
		len(r.CustomUniforms) > 0 || (r.MaterialOverride != nil && r.MaterialOverride.authorsShader())
}

// NeedsWebGPUCrowd also covers animated GLB instances. Model hydration
// decides whether the asset has a compatible skin before fetching the shader.
func (p *Probe) NeedsWebGPUCrowd() bool {
	if p == nil || !p.WebGPU {
		return false
	}
	if p.NeedsCrowds() {
		return true
	}
	for s := p; s != nil; s = s.Scene {
		for i := range s.InstancedGLBMeshes {
			for _, instance := range s.InstancedGLBMeshes[i].Instances {
				if strings.TrimSpace(instance.Animation) != "" {
					return true
				}
			}
		}
	}
	return false
}

// NeedsWaterSystems reports whether the scene declares at least one
// WaterSystems entry, in either accepted props shape. This is deliberately
// independent of NeedsOceanFFT: flat/ordinary water uses the water feature
// chunks, while only Environment.Ocean.Spectrum opts into ocean-fft.
// Only such a scene fetches bootstrap-feature-scene3d-webgpu-water.js or
// bootstrap-feature-scene3d-control-forms.js.
func (p *Probe) NeedsWaterSystems() bool {
	return p != nil && (len(p.WaterSystems) > 0 || p.Scene.NeedsWaterSystems())
}

// NeedsOffscreenWorker reports whether the scene asks to render in a worker.
func (p *Probe) NeedsOffscreenWorker() bool {
	return p != nil && (p.OffscreenWorker || p.Scene.NeedsOffscreenWorker())
}

// NeedsRibbons reports whether the scene declares at least one ribbon, in
// either accepted props shape. Only such a scene fetches
// bootstrap-feature-scene3d-ribbon.js.
func (p *Probe) NeedsRibbons() bool {
	return p != nil && (len(p.Ribbons) > 0 || p.Scene.NeedsRibbons())
}

// NeedsSplats reports whether the scene declares Gaussian splats directly or
// as SceneIR splat nodes, in either accepted props shape.
func (p *Probe) NeedsSplats() bool {
	if p == nil {
		return false
	}
	if len(p.Splats) > 0 {
		return true
	}
	for _, node := range p.Nodes {
		if strings.EqualFold(strings.TrimSpace(node.Kind), "splat") {
			return true
		}
	}
	return p.Scene.NeedsSplats()
}

// NeedsNeuralML reports whether the scene opts into neural rendering or
// denoising features, including relit splats, in either accepted props shape.
func (p *Probe) NeedsNeuralML() bool {
	if p == nil {
		return false
	}
	for _, raw := range []json.RawMessage{p.GI, p.PathTracer, p.Environment.GI, p.Environment.PathTracer} {
		if hasNeuralMLToggle(raw) {
			return true
		}
	}
	for _, record := range append(append([]Record(nil), p.Splats...), p.Nodes...) {
		kind := strings.ToLower(strings.TrimSpace(record.Kind))
		if kind == "relit" || kind == "relit-splat" || kind == "relitsplat" {
			return true
		}
	}
	return p.Scene.NeedsNeuralML()
}

func hasNeuralMLToggle(raw json.RawMessage) bool {
	if len(raw) == 0 || string(raw) == "null" {
		return false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		return false
	}
	for key, value := range fields {
		normalized := strings.ToLower(strings.ReplaceAll(strings.ReplaceAll(key, "-", ""), "_", ""))
		switch normalized {
		case "neuraldenoise", "nrcenabled", "neuralbrdf", "neuralbrdfenabled", "neuralibl", "neuraliblenabled":
			var enabled bool
			if json.Unmarshal(value, &enabled) == nil && enabled {
				return true
			}
			if len(value) > 0 && string(value) != "false" && string(value) != "null" && string(value) != `""` {
				return true
			}
		}
		if hasNeuralMLToggle(value) {
			return true
		}
	}
	return false
}

// NeedsDeformable reports whether the scene declares at least one enabled
// deformable mesh, in either accepted props shape. Only such a scene fetches
// bootstrap-feature-scene3d-deformable.js.
func (p *Probe) NeedsDeformable() bool {
	if p == nil {
		return false
	}
	for _, d := range p.Deformables {
		if d.Enabled == nil || *d.Enabled {
			return true
		}
	}
	return p.Scene.NeedsDeformable()
}

func (p *Probe) NeedsEnvironmentProbes() bool {
	return p != nil && (len(p.Environment.Probes) > 0 || p.Scene.NeedsEnvironmentProbes())
}

func (p *Probe) NeedsClusteredLighting() bool {
	return p != nil && (p.Environment.ClusteredLighting || p.Scene.NeedsClusteredLighting())
}

// NeedsOcean reports whether the scene declares an open ocean, which ships in
// bootstrap-feature-scene3d-webgl-ocean.js and -webgpu-ocean.js.
func (p *Probe) NeedsOcean() bool { return p != nil && p.ocean }

// declaresOcean reports whether environment.ocean is an object, in either
// accepted props shape; the browser ignores anything else. The byte search keeps
// a scene without an ocean from being read a second time.
func declaresOcean(raw json.RawMessage) bool {
	if !bytes.Contains(raw, []byte(`"ocean"`)) {
		return false
	}
	type props struct {
		Environment struct{ Ocean json.RawMessage }
	}
	var shapes struct {
		props
		Scene props
	}
	// A field of the wrong type stops nothing: the rest is still decoded.
	_ = json.Unmarshal(raw, &shapes)
	isObject := func(v json.RawMessage) bool { return bytes.HasPrefix(bytes.TrimSpace(v), []byte("{")) }
	return isObject(shapes.Environment.Ocean) || isObject(shapes.Scene.Environment.Ocean)
}

// NeedsOceanFFT reports whether the scene's ocean carries an active wave
// spectrum, in either accepted props shape. Falsy spectrum placeholders (such
// as false or 0) do not opt into spectral simulation.
func (p *Probe) NeedsOceanFFT() bool {
	return p != nil && (p.Environment.Ocean.Spectrum.Truthy || p.Scene.NeedsOceanFFT())
}

// NeedsElioGraphs reports whether the scene uses any Elio pass graph (either an
// open-ocean FFT spectrum or declared ComputeGraphs).
func (p *Probe) NeedsElioGraphs() bool {
	if p == nil {
		return false
	}
	if p.NeedsOceanFFT() {
		return true
	}
	for _, g := range p.ComputeGraphs {
		if g.Enabled == nil || *g.Enabled {
			return true
		}
	}
	return p.Scene.NeedsElioGraphs()
}

// NeedsMaterialMotion identifies declared native material programs in either
// accepted props shape. Other optional-field errors do not erase this decision.
func (p *Probe) NeedsMaterialMotion() bool {
	if p == nil {
		return false
	}
	var program string
	return p.MaterialMotion ||
		len(p.MaterialMotionProgram) > 0 && json.Unmarshal(p.MaterialMotionProgram, &program) == nil && strings.TrimSpace(program) != "" ||
		p.Scene.NeedsMaterialMotion()
}

func Decode(raw json.RawMessage) *Probe {
	p := new(Probe)
	if len(raw) > 0 {
		p.Err = json.Unmarshal(raw, p)
	}
	p.ocean = declaresOcean(raw)
	p.terrainTiles = declaresTerrainTiles(raw)
	if p.Err != nil {
		return decodeFallback(raw, p)
	}
	p.Poster = strings.TrimSpace(p.Poster)
	p.ComputeChunk = p.NeedsCompute()
	p.DecompressChunk = p.NeedsDecompress()
	p.WebGPU, p.WebGL = p.Backends()
	p.finalizeDerived()
	return p
}

func (p *Probe) NeedsWBOIT() bool       { return p != nil && p.wboit }
func (p *Probe) NeedsHTMLSurface() bool { return p != nil && p.htmlSurface }
func (p *Probe) NeedsDOMRegions() bool  { return p != nil && p.domRegions }
func (p *Probe) LazyChunkFlags() map[string]bool {
	if p == nil || len(p.lazyFlags) == 0 {
		return nil
	}
	return p.lazyFlags
}

func probeNonNullPresent(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) && !bytes.Equal(trimmed, []byte("[]")) && !bytes.Equal(trimmed, []byte("{}"))
}

func probeLazyFieldEnabled(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) || bytes.Equal(trimmed, []byte("false")) {
		return false
	}
	if bytes.Equal(trimmed, []byte("true")) {
		return true
	}
	if trimmed[0] != '{' {
		return false
	}
	var opt struct {
		Enabled bool `json:"enabled"`
	}
	return json.Unmarshal(trimmed, &opt) == nil && opt.Enabled
}

func probeLazyFieldTwo(primary, fallback json.RawMessage) bool {
	trimmed := bytes.TrimSpace(primary)
	if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
		return probeLazyFieldEnabled(primary)
	}
	return probeLazyFieldEnabled(fallback)
}

func probeHasNonEmptyArray(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) <= 2 || trimmed[0] != '[' {
		return false
	}
	var items []json.RawMessage
	return json.Unmarshal(trimmed, &items) == nil && len(items) > 0
}

// VisBufferMaterials lists the materials that a scene names for its huge mesh
// (scene.VisBufferConfig.Materials).
func (f *LazyFields) VisBufferMaterials() []Record {
	var config struct{ Materials []Record }
	if json.Unmarshal(f.VisBuffer, &config) != nil { // the config may be true instead of an object
		return nil
	}
	return config.Materials
}

func probeVisBufferSubflags(raw json.RawMessage) (hybridSW, tileClassify bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false, false
	}
	var opt struct {
		HybridSW     bool `json:"hybridSW"`
		TileClassify bool `json:"tileClassify"`
	}
	if json.Unmarshal(trimmed, &opt) != nil {
		return false, false
	}
	return opt.HybridSW, opt.TileClassify
}

func probeGIRadianceCascades(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	var opt struct {
		RadianceCascades bool `json:"radianceCascades"`
	}
	return json.Unmarshal(trimmed, &opt) == nil && opt.RadianceCascades
}

func (p *Probe) finalizeDerived() {
	if p == nil {
		return
	}
	p.wboit, p.htmlSurface, p.domRegions, p.lazyFlags = false, false, false, nil
	addLazy := func(key string) {
		if p.lazyFlags == nil {
			p.lazyFlags = map[string]bool{}
		}
		p.lazyFlags[key] = true
	}
	scanLazy := func(lf *LazyFields) {
		if probeLazyFieldEnabled(lf.VisBuffer) {
			addLazy(scenechunks.VisBuffer)
		}
		if hybridSW, tileClassify := probeVisBufferSubflags(lf.VisBuffer); hybridSW || tileClassify {
			if hybridSW {
				addLazy(scenechunks.SWRaster)
			}
			if tileClassify {
				addLazy(scenechunks.VisBufferTile)
			}
		}
		if probeLazyFieldTwo(lf.SWRaster, lf.SWRasterKebab) {
			addLazy(scenechunks.SWRaster)
		}
		// The software rasterizer fills the visibility buffer.
		if p.lazyFlags[scenechunks.SWRaster] {
			addLazy(scenechunks.VisBuffer)
		}
		if probeLazyFieldEnabled(lf.VSM) {
			addLazy(scenechunks.VSM)
		}
		if probeLazyFieldEnabled(lf.TAAU) {
			addLazy(scenechunks.TAAU)
		}
		if probeLazyFieldTwo(lf.HairSSS, lf.HairSSSKebab) || probeHasNonEmptyArray(lf.AreaLights) {
			addLazy(scenechunks.HairSSS)
		}
		if probeLazyFieldTwo(lf.GPUBVH, lf.GPUBVHKebab) {
			addLazy(scenechunks.GPUBVH)
		}
		if probeLazyFieldEnabled(lf.GI) {
			addLazy(scenechunks.GI)
			addLazy(scenechunks.GPUBVH)
		}
		if probeGIRadianceCascades(lf.GI) || probeLazyFieldTwo(lf.RadianceCascades, lf.RadianceCascadesKebab) {
			addLazy(scenechunks.RadianceCascades)
		}
		if tm := strings.ToLower(strings.TrimSpace(lf.ToneMapping)); tm == "agx" || tm == "pbr-neutral" {
			addLazy(scenechunks.Optics)
		}
		if probeLazyFieldEnabled(lf.PathTracer) {
			addLazy(scenechunks.PathTracer)
			addLazy(scenechunks.GPUBVH)
		}
		if probeLazyFieldTwo(lf.ElioVFX, lf.ElioVFXKebab) {
			addLazy(scenechunks.ElioVFX)
		}
		if probeLazyFieldTwo(lf.ElioSynth, lf.ElioSynthKebab) {
			addLazy(scenechunks.ElioSynth)
		}
		if probeLazyFieldTwo(lf.FloatingOrigin, lf.FloatingOriginKebab) || probeLazyFieldTwo(lf.WorldStream, lf.WorldStreamKebab) {
			addLazy(scenechunks.WorldStream)
		}
		if probeLazyFieldTwo(lf.PipelineIDBCache, lf.PipelineIDBCacheKebab) {
			addLazy(scenechunks.PipelineIDBCache)
		}
		if probeLazyFieldEnabled(lf.GPUDriven) {
			addLazy(scenechunks.GPUDriven)
		}
		if probeLazyFieldEnabled(lf.Foliage) {
			addLazy(scenechunks.Foliage)
		}
		if probeLazyFieldEnabled(lf.WaterWakes) {
			addLazy(scenechunks.WaterWakes)
		}
	}
	scanLazy(&p.LazyFields)
	scanLazy(&p.Environment.LazyFields)
	if probeLazyFieldEnabled(p.Environment.Optics) || probeLazyFieldEnabled(p.Optics) {
		addLazy(scenechunks.Optics)
	}
	if probeLazyFieldEnabled(p.Environment.StudioIBL) {
		addLazy(scenechunks.StudioIBL)
	}
	if probeLazyFieldEnabled(p.Environment.PlanarReflector) {
		addLazy(scenechunks.PlanarReflector)
	}
	if probeLazyFieldEnabled(p.Environment.SelenaEffect) || probeLazyFieldEnabled(p.Environment.SelenaPostChain) || probeLazyFieldEnabled(p.Environment.FrameGraph) {
		addLazy(scenechunks.SelenaEffect)
	}
	for _, rec := range p.Materials {
		if probeLazyFieldTwo(rec.HairSSS, rec.HairSSSKebab) {
			addLazy(scenechunks.HairSSS)
		}
		if probeLazyFieldTwo(rec.ElioSynth, rec.ElioSynthKebab) {
			addLazy(scenechunks.ElioSynth)
		}
	}
	for _, rec := range p.Objects {
		if probeLazyFieldTwo(rec.HairSSS, rec.HairSSSKebab) {
			addLazy(scenechunks.HairSSS)
		}
		if probeLazyFieldTwo(rec.ElioSynth, rec.ElioSynthKebab) {
			addLazy(scenechunks.ElioSynth)
		}
	}
	for _, rec := range p.ComputeParticles {
		if probeLazyFieldTwo(rec.ElioVFX, rec.ElioVFXKebab) {
			addLazy(scenechunks.ElioVFX)
		}
	}
	if probeNonNullPresent(p.Scene3DRules) || probeNonNullPresent(p.Scene3DBindings) || probeNonNullPresent(p.CSSUniforms) {
		p.domRegions = true
	}
	if len(bytes.TrimSpace(p.HTML)) > 2 {
		var entries []struct {
			Mode        string          `json:"mode"`
			Interactive bool            `json:"interactive"`
			WheelScroll bool            `json:"wheelScroll"`
			TextQuad    json.RawMessage `json:"textQuad"`
		}
		if json.Unmarshal(p.HTML, &entries) == nil {
			for _, item := range entries {
				if strings.EqualFold(strings.TrimSpace(item.Mode), "texture") || item.Interactive || item.WheelScroll || probeNonNullPresent(item.TextQuad) {
					p.htmlSurface = true
					break
				}
			}
		}
	}
	for _, rawFX := range []json.RawMessage{p.PostEffects, p.PostFX} {
		trimmedFX := bytes.TrimSpace(rawFX)
		if len(trimmedFX) <= 2 || trimmedFX[0] != '[' {
			continue
		}
		var items []json.RawMessage
		if json.Unmarshal(trimmedFX, &items) != nil {
			continue
		}
		for _, item := range items {
			var fx struct {
				Kind       string          `json:"kind"`
				Enabled    *bool           `json:"enabled"`
				DOMRegions json.RawMessage `json:"domRegions"`
			}
			if json.Unmarshal(item, &fx) != nil {
				continue
			}
			kind := strings.TrimSpace(fx.Kind)
			enabled := fx.Enabled == nil || *fx.Enabled
			if enabled && strings.EqualFold(kind, "wboit") {
				p.wboit = true
			}
			if enabled && strings.EqualFold(kind, scenechunks.TAAU) {
				addLazy(scenechunks.TAAU)
			}
			if probeNonNullPresent(fx.DOMRegions) {
				p.domRegions = true
			}
		}
	}
	if p.Scene != nil {
		p.Scene.finalizeDerived()
		if p.Scene.wboit {
			p.wboit = true
		}
		if p.Scene.htmlSurface {
			p.htmlSurface = true
		}
		if p.Scene.domRegions {
			p.domRegions = true
		}
		for k, v := range p.Scene.lazyFlags {
			if v {
				addLazy(k)
			}
		}
	}
}

func (p *Probe) Backends() (webgpu, webgl bool) {
	webgpu, webgl = true, p.PreferWebGL == nil || *p.PreferWebGL
	if p.ForceWebGL || p.RequireWebGL {
		return false, true
	}
	if p.PreferCanvas {
		return false, false
	}
	caps := p.BackendCaps
	if p.Scene != nil && p.Scene.BackendCaps != nil {
		caps = p.Scene.BackendCaps
	}
	if caps != nil && caps.Capable != nil {
		gpuAllowed, glAllowed := false, false
		for _, backend := range caps.Capable {
			backend = strings.ToLower(backend)
			gpuAllowed = gpuAllowed || backend == "webgpu"
			glAllowed = glAllowed || backend == "webgl" || backend == "webgl2"
		}
		webgpu, webgl = webgpu && gpuAllowed, webgl && glAllowed
	}
	return
}

// TruthyJSON applies JavaScript truthiness without decoding arrays or objects.
func TruthyJSON(raw json.RawMessage) bool {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) || bytes.Equal(raw, []byte("false")) || bytes.Equal(raw, []byte(`""`)) {
		return false
	}
	if raw[0] == '-' || raw[0] >= '0' && raw[0] <= '9' {
		n, err := strconv.ParseFloat(string(raw), 64)
		return err == nil && n != 0
	}
	return true
}

func (r Record) PerfNeedsDecompress() bool {
	for _, raw := range []Presence{r.Generator, r.CompressedPositions, r.CompressedSizes, r.CompressedTransforms, r.CompressedTimes, r.CompressedValues, r.PreviewPositions, r.PreviewSizes, r.PreviewTransforms, r.PreviewTimes, r.PreviewValues} {
		if raw.Truthy {
			return true
		}
	}
	return false
}

// Presence records gate decisions without copying large compressed arrays.
type Presence struct{ Present, NonNull, Truthy bool }

func (p *Presence) UnmarshalJSON(raw []byte) error {
	p.Present = true
	p.NonNull = !bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
	p.Truthy = TruthyJSON(raw)
	return nil
}

// declaresTerrainTiles reports whether either top-level environment.terrain or
// nested scene.environment.terrain declares a non-empty tiles array.
func declaresTerrainTiles(raw json.RawMessage) bool {
	var body struct {
		Environment struct {
			Terrain struct {
				Tiles []json.RawMessage `json:"tiles"`
			} `json:"terrain"`
		} `json:"environment"`
		Scene struct {
			Environment struct {
				Terrain struct {
					Tiles []json.RawMessage `json:"tiles"`
				} `json:"terrain"`
			} `json:"environment"`
		} `json:"scene"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &body) != nil {
		return false
	}
	return len(body.Environment.Terrain.Tiles) > 0 || len(body.Scene.Environment.Terrain.Tiles) > 0
}

// VolumetricFogProbe decodes environment.volumetricFog presence while honoring
// explicit {"enabled": false} so disabled configs do not advertise postfx chunks.
type VolumetricFogProbe struct {
	Presence
	Disabled bool
}

func (v *VolumetricFogProbe) UnmarshalJSON(raw []byte) error {
	if err := v.Presence.UnmarshalJSON(raw); err != nil {
		return err
	}
	var payload struct {
		Enabled *bool `json:"enabled"`
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) > 0 && trimmed[0] == '{' && json.Unmarshal(trimmed, &payload) == nil && payload.Enabled != nil && !*payload.Enabled {
		v.Disabled = true
	}
	return nil
}

// Active reports whether volumetric fog is present and not explicitly disabled.
func (v VolumetricFogProbe) Active() bool { return v.Truthy && !v.Disabled }

// WarmupProbe decodes ShaderWarmup presence while retaining any embedded
// materials and post effects for feature-chunk gating.
type WarmupProbe struct {
	Presence
	Materials   []Record        `json:"materials"`
	PostEffects json.RawMessage `json:"postEffects"`
	Particles   []struct {
		Compute bool `json:"compute"`
	} `json:"particles"`
	// Culled is set by an entry with enough instances for the GPU cull kernel.
	Culled bool `json:"-"`
}

// warmupCullMinInstances is SCENE_WEBGPU_BUILTIN_CULL_MIN_INSTANCES in the
// WebGPU renderer.
const warmupCullMinInstances = 256

// WarmsCompute reports whether the warmup lists a compute particle variant or a
// GPU-culled instanced draw, which the WebGPU renderer builds from the compute
// chunk.
func (w *WarmupProbe) WarmsCompute() bool {
	return w.Culled || w.WarmsComputeParticle()
}

// WarmsComputeParticle reports whether the warmup lists a compute particle
// variant.
func (w *WarmupProbe) WarmsComputeParticle() bool {
	for _, particle := range w.Particles {
		if particle.Compute {
			return true
		}
	}
	return false
}

func (w *WarmupProbe) UnmarshalJSON(raw []byte) error {
	if err := w.Presence.UnmarshalJSON(raw); err != nil {
		return err
	}
	if len(raw) == 0 || bytes.TrimSpace(raw)[0] != '{' {
		return nil
	}
	// Each field decodes on its own: a malformed entry must not hide the valid
	// declarations beside it, because the server gates feature chunks on them.
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		return nil
	}
	w.PostEffects = fields["postEffects"]
	var materials []json.RawMessage
	if json.Unmarshal(fields["materials"], &materials) == nil {
		for _, item := range materials {
			var record Record
			// A field of another type (instances is a count here) leaves the
			// rest of the record readable.
			var typed *json.UnmarshalTypeError
			if err := json.Unmarshal(item, &record); err == nil || errors.As(err, &typed) {
				w.Materials = append(w.Materials, record)
			}
			var draw struct{ Instances float64 }
			if json.Unmarshal(item, &draw) == nil && draw.Instances >= warmupCullMinInstances {
				w.Culled = true
			}
		}
	}
	var particles []json.RawMessage
	if json.Unmarshal(fields["particles"], &particles) == nil {
		for _, item := range particles {
			var particle struct {
				Compute json.RawMessage `json:"compute"`
			}
			// The runtime reads particle.compute by JavaScript truthiness, so a
			// malformed entry counts as compute and the chunk is requested.
			compute := json.Unmarshal(item, &particle) != nil || TruthyJSON(particle.Compute)
			w.Particles = append(w.Particles, struct {
				Compute bool `json:"compute"`
			}{Compute: compute})
		}
	}
	return nil
}

// Items records whether a JSON value is an array with at least one element,
// without decoding the elements.
type Items struct{ Any bool }

func (i *Items) UnmarshalJSON(raw []byte) error {
	raw = bytes.TrimSpace(raw)
	i.Any = len(raw) > 2 && raw[0] == '[' && len(bytes.TrimSpace(raw[1:len(raw)-1])) > 0
	return nil
}

// NeedsSceneControls reports whether the scene mounts a camera controller. It
// matches sceneUsesControls in client/runtime/scene3d/mount-parts.ts.
func (p *Probe) NeedsSceneControls() bool {
	if p == nil {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(p.Controls)) {
	case "orbit", "first-person", "firstperson", "fps", "fly", "free", "free-camera":
		return true
	}
	return p.ControlZoom || p.HasOptics() || p.Vessel != nil && p.Vessel.NodeID != ""
}

// NeedsSceneOverlays matches sceneUsesOverlays in mount-parts.ts.
func (p *Probe) NeedsSceneOverlays() bool {
	return p != nil && (p.Stats.Truthy || p.Inspector.Truthy)
}

// NeedsSceneInput reports whether the props ask for picking, object drag or a
// gizmo. A scene whose nodes alone are focusable loads the chunk from the mount.
func (p *Probe) NeedsSceneInput() bool {
	return p != nil && (p.DragToRotate || p.PickSignalNamespace != "" || p.EventSignalNamespace != "" ||
		p.CursorOutputSignal != "" || p.SelectionInputSignal != "" || p.GizmoInputSignal != "")
}
