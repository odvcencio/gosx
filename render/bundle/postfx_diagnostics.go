//go:build !js || !wasm

package bundle

import (
	"strings"

	"m31labs.dev/gosx/engine"
)

// PostEffectDiagnostics reports requested effects the native renderer cannot
// execute. An unsupported selected signal is skipped, never replaced with color.
// With no device, diagnostics assume the default headless implementation.
// A live renderer also checks for a registered CPU implementation of each
// custom pass when publishing per-frame diagnostics.
func PostEffectDiagnostics(b engine.RenderBundle) []engine.RenderDiagnostic {
	return appendPostEffectDiagnostics(nil, b, nil)
}

type postExecutorLookup interface{ HasPostExecutor(label string) bool }

// A new diagnostic code added here must also be added to the filter in
// withPostEffectDiagnostics (scene/preview/preview.go), or the preview reports
// it twice. TestWithPostEffectDiagnosticsReportsEachCodeOnce checks the filter.
func appendPostEffectDiagnostics(out []engine.RenderDiagnostic, b engine.RenderBundle, post postExecutorLookup) []engine.RenderDiagnostic {
	for i, effect := range b.PostEffects {
		kind := nativePostEffectKind(effect.Kind)
		if kind == "" {
			out = append(out, engine.RenderDiagnostic{
				Severity: "warning", Code: "scene.native.post_effect_unsupported", Backend: "native", Target: effect.Kind,
				Message: "post effect \"" + effect.Kind + "\" has no native pass; skipped on the native renderer",
			})
			continue
		}
		if kind != "custompost" && kind != "fxaa" && postEffectRepeats(b.PostEffects[:i], effect) {
			out = append(out, engine.RenderDiagnostic{
				Severity: "warning", Code: "scene.native.post_effect_repeated", Backend: "native", Target: effect.Kind,
				Message: "the native renderer runs post effect \"" + effect.Kind + "\" once per frame; this later entry is skipped",
			})
			continue
		}
		switch kind {
		case "bloom":
			if strings.EqualFold(strings.TrimSpace(effect.Source), "specular") {
				out = append(out, engine.RenderDiagnostic{
					Severity: "warning", Code: "scene.native.specular_bloom_unsupported", Backend: "native",
					Message: "specular bloom requires a separate radiance attachment; skipped on the native renderer",
				})
			}
		case "decals":
			if len(effect.Pools) > 0 {
				out = append(out, engine.RenderDiagnostic{
					Severity: "warning", Code: "scene.native.decal_pools_unread", Backend: "native", Target: strings.Join(effect.Pools, ","),
					Message: "the native renderer cannot look up a decal pool by its name; append DecalPool.Records() to RenderPostEffect.Records, clear Pools, and pass the bundle to the renderer",
				})
			}
		case "custompost":
			name := effect.Name
			if name == "" {
				name = "custom"
			}
			if strings.TrimSpace(effect.FragmentWGSL) == "" {
				out = append(out, engine.RenderDiagnostic{
					Severity: "warning", Code: "scene.native.custom_post_skipped", Backend: "native", Target: name,
					Message: "custom post pass \"" + name + "\" has no WGSL source; skipped on the native renderer",
				})
				continue
			}
			if post != nil && post.HasPostExecutor("bundle.postfx.custom:"+name) {
				continue
			}
			out = append(out, engine.RenderDiagnostic{
				Severity: "warning", Code: "scene.native.custom_post_passthrough", Backend: "native", Target: name,
				Message: "custom post pass \"" + name + "\" has no CPU implementation on this device. The headless renderer copies its input.",
			})
		}
	}
	return out
}

// nativePostEffectKind returns the canonical name of a post effect that the
// native renderer runs, or "" for an effect it has no pass for.
// TestEveryPostEffectKindRunsOrIsReported checks it against the scene package.
func nativePostEffectKind(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "ssao":
		return "ssao"
	case "dof":
		return "dof"
	case "decals":
		return "decals"
	case "contactshadows":
		return "contactshadows"
	case "vignette":
		return "vignette"
	case "colorgrade", "color-grade":
		return "colorgrade"
	case "bloom":
		return "bloom"
	case "tonemapping", "tonemap", "tone-mapping":
		return "tonemapping"
	case "fxaa":
		return "fxaa" // The last pass of every frame, asked for or not.
	case "godrays":
		return "godrays"
	case "motionblur":
		return "motionblur"
	case "smaa":
		return "smaa" // Takes the place of FXAA in the last pass.
	case "taa":
		return "taa"
	case "wboit":
		return "wboit"
	case "ssr":
		return "ssr"
	case "gtao":
		return "gtao"
	case "custompost":
		return "custompost"
	}
	return ""
}

// postEffectRepeats reports whether an earlier effect already took the one slot
// the renderer has for this kind. A specular bloom never takes the bloom slot.
func postEffectRepeats(earlier []engine.RenderPostEffect, effect engine.RenderPostEffect) bool {
	specular := func(e engine.RenderPostEffect) bool {
		return strings.EqualFold(strings.TrimSpace(e.Source), "specular")
	}
	kind := nativePostEffectKind(effect.Kind)
	if kind == "bloom" && specular(effect) {
		return false
	}
	for _, e := range earlier {
		if nativePostEffectKind(e.Kind) == kind && (kind != "bloom" || !specular(e)) {
			return true
		}
	}
	return false
}
