package island

import (
	"encoding/json"
	"fmt"
	"html"
	"m31labs.dev/gosx/internal/sceneprobe"
	"net/url"
	"strings"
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

// validScene3DPreloadPath reports whether path is safe to name in a head
// hint, mirroring the gate add() applies to static <link> preloads.
func validScene3DPreloadPath(path string) bool {
	path = strings.TrimSpace(path)
	if path == "" {
		return false
	}
	parsed, err := url.Parse(path)
	if err != nil {
		return false
	}
	return parsed.Scheme == "" || parsed.Scheme == "http" || parsed.Scheme == "https"
}

// scene3DInlineScriptString encodes path as a JavaScript string literal that
// cannot break out of its <script> element. encoding/json HTML-escapes
// <, > and & by default; the explicit replacer keeps the guarantee if that
// default ever changes, matching server/page.go and server/metadata_render.go.
func scene3DInlineScriptString(path string) string {
	raw, err := json.Marshal(strings.TrimSpace(path))
	if err != nil {
		return `""`
	}
	return strings.NewReplacer(
		"<", `\u003c`,
		">", `\u003e`,
		"&", `\u0026`,
	).Replace(string(raw))
}

// writeScene3DDualBackendPreload emits the tiny head script that closes the
// dual-backend blind spot: a Scene3D with gpu && gl previously preloaded
// neither renderer, so the browser learned the winner only after bootstrap
// ran. When navigator.gpu exists the script preloads the WebGPU chunk and
// kicks off the early adapter request; otherwise it preloads the WebGL
// chunk. The script is CSP-nonce-aware via preloadNonceAttr, the same
// helper the static preloads use.
func (r *Renderer) writeScene3DDualBackendPreload(b *strings.Builder, nonce string) {
	gpuPath := strings.TrimSpace(r.bootstrapFeatureScene3dWebGPUPath)
	glPath := strings.TrimSpace(r.bootstrapFeatureScene3dWebGLPath)
	if !validScene3DPreloadPath(gpuPath) || !validScene3DPreloadPath(glPath) {
		return
	}
	fmt.Fprintf(b, `<script data-gosx-script="scene3d-backend-preload"%s>`, preloadNonceAttr(nonce))
	b.WriteString(`(function(){try{var preload=function(href){if(!href)return;var link=document.createElement("link");link.rel="preload";link.as="script";link.crossOrigin="anonymous";link.referrerPolicy="no-referrer";link.href=href;(document.head||document.documentElement).appendChild(link);};if(typeof navigator!=="undefined"&&navigator.gpu&&typeof navigator.gpu.requestAdapter==="function"){preload(`)
	b.WriteString(scene3DInlineScriptString(gpuPath))
	b.WriteString(`);try{window.__gosxEarlyAdapter=navigator.gpu.requestAdapter({ powerPreference: "high-performance" });if(window.__gosxEarlyAdapter&&typeof window.__gosxEarlyAdapter.catch==="function")window.__gosxEarlyAdapter.catch(function(){});}catch(e){window.__gosxEarlyAdapter=null;}}else{preload(`)
	b.WriteString(scene3DInlineScriptString(glPath))
	b.WriteString(`);}}catch(e){}})();`)
	b.WriteString("</script>\n")
}

func (r *Renderer) writeScene3DPreloads(b *strings.Builder, nonce string) {
	seen := map[string]bool{}
	add := func(path, as string) {
		path = strings.TrimSpace(path)
		parsed, err := url.Parse(path)
		if path == "" || err != nil || (parsed.Scheme != "" && parsed.Scheme != "http" && parsed.Scheme != "https") {
			return
		}
		key := as + ":" + path
		if seen[key] {
			return
		}
		seen[key] = true
		fmt.Fprintf(b, `<link rel="preload" href="%s" as="%s" crossorigin="anonymous"`, html.EscapeString(path), as)
		if as == "script" {
			b.WriteString(` referrerpolicy="no-referrer"`)
			b.WriteString(preloadNonceAttr(nonce))
		}
		b.WriteString(">\n")
	}
	needsDualBackend := false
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
			// With both candidates the browser picks at runtime, so neither
			// chunk is statically hinted; writeScene3DDualBackendPreload
			// emits a nonce-aware inline script that picks at parse time.
			if gpu && !gl {
				add(r.bootstrapFeatureScene3dWebGPUPath, "script")
			}
			if gl && !gpu {
				add(r.bootstrapFeatureScene3dWebGLPath, "script")
			}
			if gpu && gl {
				needsDualBackend = true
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
			for _, list := range [][]sceneprobe.Record{s.Objects, s.Models, s.InstancedGLBMeshes, s.InstancedMeshes, s.Points, s.Sprites} {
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
	if needsDualBackend {
		r.writeScene3DDualBackendPreload(b, nonce)
	}
}
