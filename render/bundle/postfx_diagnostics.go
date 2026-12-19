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
	for _, effect := range b.PostEffects {
		switch strings.ToLower(strings.TrimSpace(effect.Kind)) {
		case "bloom":
			if strings.EqualFold(strings.TrimSpace(effect.Source), "specular") {
				out = append(out, engine.RenderDiagnostic{
					Severity: "warning", Code: "scene.native.specular_bloom_unsupported", Backend: "native",
					Message: "specular bloom requires a separate radiance attachment; skipped on the native renderer",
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
