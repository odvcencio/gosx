package island

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"html"
	"net/url"
	"strings"

	"m31labs.dev/gosx/hydrate"
	"m31labs.dev/gosx/internal/sceneprobe"
)

func scenePreloadTextureDestination(src string) string {
	parsed, err := url.Parse(src)
	if err == nil {
		lower := strings.ToLower(parsed.Path)
		if strings.HasSuffix(lower, ".hdr") || strings.HasSuffix(lower, ".ktx2") {
			return "fetch"
		}
	}
	return "image"
}

func (r *Renderer) scene3DCanUseWebGPU() bool {
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		props := sceneProbe(entry)
		if props.PreloadErr != nil {
			return true
		}
		if gpu, _ := props.WebGPU, props.WebGL; gpu {
			return true
		}
	}
	return false
}

func preloadNonceAttr(nonce string) string {
	if nonce == "" {
		return ""
	}
	return ` nonce="` + html.EscapeString(nonce) + `"`
}

//go:embed scene_backend_preload.ts
var sceneBackendPreload string

// EnableScene3DBackendPreload has no effect: a page with a scene for both
// backends always hints the renderer chunk that its browser needs.
//
// Deprecated: remove the call.
func (r *Renderer) EnableScene3DBackendPreload() {}

func scene3DPreloadPath(path string) string {
	path = strings.TrimSpace(path)
	parsed, err := url.Parse(path)
	if path == "" || err != nil || (parsed.Scheme != "" && parsed.Scheme != "http" && parsed.Scheme != "https") {
		return ""
	}
	return path
}

func (r *Renderer) writeScene3DPreloads(b *strings.Builder, nonce string) {
	seen := map[string]bool{}
	add := func(path, as string) {
		path = scene3DPreloadPath(path)
		if path == "" {
			return
		}
		key := as + ":" + path
		if seen[key] {
			return
		}
		seen[key] = true
		fmt.Fprintf(b, `<link rel="preload" href="%s" as="%s"`, html.EscapeString(path), as)
		if as == "script" {
			b.WriteString(r.scriptPreloadAttrs(path, nonce))
		} else {
			b.WriteString(` crossorigin="anonymous"`)
		}
		b.WriteString(">\n")
	}
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if r.usesSelectiveRuntimeBootstrap() && entry.DeferUntilOpen {
			continue
		}
		if !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		props := sceneProbe(entry)
		if props.PreloadErr != nil {
			continue
		}
		gpu, gl := props.WebGPU, props.WebGL
		if r.usesSelectiveRuntimeBootstrap() {
			if entry.ProgramRef != "" {
				add(r.bootstrapFeatureScene3dCommandPath, "script")
			}
			// Hint a renderer chunk only when the scene allows one backend.
			// With both candidates the browser picks at runtime, and a hint
			// for each would make every page download a renderer it never
			// runs; the chosen chunk then loads on demand.
			if gpu && !gl {
				add(r.bootstrapFeatureScene3dWebGPUPath, "script")
			}
			if gl && !gpu {
				add(r.bootstrapFeatureScene3dWebGLPath, "script")
			}
			chunks := props
			if chunks.ChunkErr == nil {
				if chunks.ComputeChunk {
					add(r.bootstrapFeatureScene3dComputePath, "script")
				}
				if chunks.DecompressChunk {
					add(r.bootstrapFeatureScene3dDecompressPath, "script")
				}
			}
		}
		// Every page with a split scene chunk loads these parts from it, so
		// they are hinted whatever the runtime bootstrap is.
		if r.bootstrapFeatureScene3dPath != "" {
			if gpu && !gl && props.NeedsWebGPUPost() { // a scene that allows WebGL2 fetches it from the mount
				add(r.requiredFeaturePath("scene3d-webgpu-post"), "script")
			}
			if gpu != gl && props.NeedsOcean() {
				if gpu {
					add(r.requiredFeaturePath("scene3d-webgpu-ocean"), "script")
				} else {
					add(r.requiredFeaturePath("scene3d-webgl-ocean"), "script")
				}
			}
			if gl && !gpu && props.NeedsScreenFX() {
				add(r.requiredFeaturePath("scene3d-screen-fx"), "script")
			}
			if props.WebGPU && props.NeedsGPUDrivenHost() {
				add(r.requiredFeaturePath("scene3d-gpu-driven-host"), "script")
			}
			if props.NeedsInstancedShaders() {
				add(r.requiredFeaturePath("scene3d-instanced-shaders"), "script")
			}
			if props.NeedsOffscreenWorker() {
				add(r.requiredFeaturePath("scene3d-offscreen-host"), "script")
			}
			input := props.NeedsSceneInput()
			if props.NeedsSceneOverlays() {
				add(r.requiredFeaturePath("scene3d-overlays"), "script")
			}
			if input || props.NeedsSceneControls() {
				add(r.requiredFeaturePath("scene3d-controls"), "script")
			}
			if input {
				add(r.requiredFeaturePath("scene3d-input"), "script")
			}
		}
		s := props
		if props.Scene != nil {
			s = props.Scene
		}
		ibl := s.Environment.IBL
		if r.usesSelectiveRuntimeBootstrap() {
			if len(s.Models) > 0 || len(s.InstancedGLBMeshes) > 0 || (ibl.Radiance.URI != "" && ibl.Irradiance.URI != "" && ibl.BRDFLUT.URI != "") || gpu && len(s.Environment.Probes) > 0 {
				add(r.bootstrapFeatureScene3dGLTFPath, "script")
			}
			animated := len(s.Animations) > 0
			for _, list := range [][]sceneprobe.Record{s.Models, s.InstancedGLBMeshes} {
				for _, model := range list {
					animated = animated || model.Animation != "" || model.AnimationSeq != ""
					for _, instance := range model.Instances {
						animated = animated || instance.Animation != ""
					}
				}
			}
			if animated {
				add(r.bootstrapFeatureScene3dAnimationPath, "script")
			}
		}
		if r.usesSelectiveRuntimeBootstrap() {
			for _, list := range [][]sceneprobe.Record{s.Objects, s.Models, s.InstancedGLBMeshes, s.InstancedMeshes, s.Points, s.Sprites, s.Environment.VisBufferMaterials()} {
				for _, m := range list {
					for _, src := range m.Textures() {
						parsed, err := url.Parse(src)
						if err == nil && strings.HasSuffix(strings.ToLower(parsed.Path), ".ktx2") {
							add(r.bootstrapFeatureScene3dGLTFPath, "script")
						}
					}
				}
			}
		}

		parsedEnv, envErr := url.Parse(s.Environment.EnvMap)
		if r.usesSelectiveRuntimeBootstrap() && envErr == nil && strings.HasSuffix(strings.ToLower(parsedEnv.Path), ".ktx2") {
			add(r.bootstrapFeatureScene3dGLTFPath, "script")
		}

		// Preload one model per scene, preferring the initial progressive asset.
		models := s.Models
		if len(models) == 0 {
			models = s.InstancedGLBMeshes
		}
		if len(models) > 0 {
			model := models[0]
			src := model.Src
			if model.Progressive && model.PreviewSrc != "" && model.FullSrc != "" {
				src = model.PreviewSrc
			}
			add(src, "fetch")
		}
		// Bound texture hints to the first material in each visible node class,
		// plus the scene-wide lighting and first water system. Do not preload
		// full progressive models, animation payloads, or later materials.
		for _, list := range [][]sceneprobe.Record{s.Objects, s.Models, s.InstancedGLBMeshes, s.InstancedMeshes, s.Points, s.Sprites} {
			if len(list) == 0 {
				continue
			}
			m := list[0]
			for _, src := range m.Textures() {
				add(src, scenePreloadTextureDestination(src))
			}
		}
		if len(s.Sprites) > 0 {
			add(s.Sprites[0].Src, "image")
		}
		add(s.Environment.EnvMap, scenePreloadTextureDestination(s.Environment.EnvMap))
		if ibl.Radiance.URI != "" && ibl.Irradiance.URI != "" && ibl.BRDFLUT.URI != "" {
			for _, src := range []string{ibl.Radiance.URI, ibl.Irradiance.URI, ibl.BRDFLUT.URI} {
				add(src, "fetch")
			}
		}
		// A required WebGPU mount consumes the local lighting products before
		// its first complete frame. A backend-neutral mount picks at runtime.
		if gpu && !gl {
			if r.usesSelectiveRuntimeBootstrap() && s.Environment.ClusteredLighting {
				add(r.requiredFeaturePath("scene3d-clustered-lights"), "script")
			}
			if r.usesSelectiveRuntimeBootstrap() && len(s.Environment.Probes) > 0 {
				add(r.requiredFeaturePath("scene3d-environment-probes"), "script")
			}
			for _, probe := range s.Environment.Probes {
				add(probe.IBL.Radiance.URI, "fetch")
				add(probe.IBL.Irradiance.URI, "fetch")
				add(probe.IBL.BRDFLUT.URI, "fetch")
			}
		}
		if len(s.WaterSystems) > 0 {
			water := s.WaterSystems[0]
			add(water.TileTexture, "image")
			base := strings.TrimSpace(water.CubeMap)
			if base != "" {
				for _, face := range []string{"xpos", "xneg", "ypos", "zpos", "zneg"} {
					src := strings.Replace(base, "{face}", face, 1)
					if !strings.Contains(base, "{face}") {
						src = strings.TrimRight(base, "/") + "/" + face + ".jpg"
					}
					add(src, "image")
				}
			}
		}
	}
}

// sceneEntryPrefersWebGPU mirrors scenePrefersWebGPU in mount-backend.ts.
func sceneEntryPrefersWebGPU(entry *hydrate.EngineEntry, probe *sceneprobe.Probe) bool {
	var props struct {
		PreferWebGPU *bool `json:"preferWebGPU"`
	}
	if json.Unmarshal(entry.Props, &props) == nil && props.PreferWebGPU != nil {
		return *props.PreferWebGPU
	}
	for _, deformable := range probe.Deformables {
		if deformable.Enabled == nil || *deformable.Enabled {
			return true
		}
	}
	return false
}

// scene3DBackendPreloadScript returns the inline hint that fetches the one
// renderer chunk this browser can use, when the scene allows both backends. It
// must follow the script tag that carries the chunk URLs, which it reads.
func (r *Renderer) scene3DBackendPreloadScript(nonce string) string {
	if !r.usesSelectiveRuntimeBootstrap() ||
		scene3DPreloadPath(r.bootstrapFeatureScene3dWebGPUPath) == "" || scene3DPreloadPath(r.bootstrapFeatureScene3dWebGLPath) == "" {
		return ""
	}
	for i := range r.manifest.Engines {
		entry := &r.manifest.Engines[i]
		if entry.DeferUntilOpen || entry.DeferUntil != "" || !strings.EqualFold(strings.TrimSpace(entry.Component), "GoSXScene3D") {
			continue
		}
		// A worker scene loads its renderer in the worker, not the page.
		props := sceneProbe(entry)
		if props.PreloadErr == nil && props.WebGPU && props.WebGL && !props.NeedsOffscreenWorker() {
			// The hint skips WebGPU where the mount would not choose it: saved
			// data and low-end touch devices, unless the scene asks for WebGPU.
			attr := preloadNonceAttr(nonce)
			if sceneEntryPrefersWebGPU(entry, props) {
				attr += ` data-webgpu="prefer"`
			}
			return "\n<script data-gosx-script=\"scene3d-backend-preload\"" + attr + ">" + sceneBackendPreload + "</script>"
		}
	}
	return ""
}
