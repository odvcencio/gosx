package island

import (
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
)

func dualBackendRenderer(t *testing.T) *Renderer {
	t.Helper()
	r := NewRenderer("main")
	r.bootstrapRuntimePath = "/gosx/bootstrap-runtime.js"
	r.bootstrapFeatureScene3dPath = "/gosx/bootstrap-feature-scene3d.js"
	r.bootstrapFeatureScene3dWebGPUPath = "/gosx/bootstrap-feature-scene3d-webgpu.js"
	r.bootstrapFeatureScene3dWebGLPath = "/gosx/bootstrap-feature-scene3d-webgl.js"
	return r
}

func renderSceneHints(t *testing.T, r *Renderer, props string, nonce string) string {
	t.Helper()
	cfg := engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(props)}
	r.RenderEngine(cfg, gosx.Text(""))
	if nonce == "" {
		return gosx.RenderHTML(r.PreloadHints())
	}
	return gosx.RenderHTML(r.PreloadHintsWithNonce(nonce))
}

func TestScene3DDualBackendEmitsInlineBackendPreloadScript(t *testing.T) {
	r := dualBackendRenderer(t)
	hints := renderSceneHints(t, r, `{"scene":{}}`, "")

	for _, want := range []string{
		`data-gosx-script="scene3d-backend-preload"`,
		`navigator.gpu`,
		`requestAdapter`,
		`powerPreference: "high-performance"`,
		`window.__gosxEarlyAdapter`,
		`/gosx/bootstrap-feature-scene3d-webgpu.js`,
		`/gosx/bootstrap-feature-scene3d-webgl.js`,
	} {
		if !strings.Contains(hints, want) {
			t.Errorf("dual-backend hints missing %q: %s", want, hints)
		}
	}
	// Neither renderer is statically preloaded: the inline script picks at runtime.
	for _, absent := range []string{
		`bootstrap-feature-scene3d-webgpu.js" as="script"`,
		`bootstrap-feature-scene3d-webgl.js" as="script"`,
	} {
		if strings.Contains(hints, absent) {
			t.Errorf("dual-backend hints must not statically preload %q: %s", absent, hints)
		}
	}
	if strings.Count(hints, `data-gosx-script="scene3d-backend-preload"`) != 1 {
		t.Errorf("expected exactly one dual-backend script: %s", hints)
	}
}

func TestScene3DDualBackendScriptIsNonceAware(t *testing.T) {
	r := dualBackendRenderer(t)
	hints := renderSceneHints(t, r, `{"scene":{}}`, `x"<&`)

	var scriptLine string
	for _, line := range strings.Split(hints, "\n") {
		if strings.Contains(line, `data-gosx-script="scene3d-backend-preload"`) {
			scriptLine = line
		}
	}
	if scriptLine == "" {
		t.Fatalf("dual-backend script not found: %s", hints)
	}
	if !strings.Contains(scriptLine, `nonce="x&#34;&lt;&amp;"`) {
		t.Errorf("script nonce not escaped: %s", scriptLine)
	}
	if strings.Contains(scriptLine, `nonce="x"<&"`) {
		t.Errorf("script nonce not escaped (raw): %s", scriptLine)
	}

	// Empty nonce must not add an attribute.
	r2 := dualBackendRenderer(t)
	plain := renderSceneHints(t, r2, `{"scene":{}}`, "")
	for _, line := range strings.Split(plain, "\n") {
		if strings.Contains(line, `data-gosx-script="scene3d-backend-preload"`) {
			if strings.Contains(line, `nonce=`) {
				t.Errorf("empty nonce added attribute: %s", line)
			}
		}
	}
}

func TestScene3DNoBackendPreloadScriptForSingleBackend(t *testing.T) {
	for _, tc := range []struct {
		name  string
		props string
		want  string
	}{
		{"WebGPU only", `{"scene":{"backendCaps":{"capable":["webgpu"]}}}`, `bootstrap-feature-scene3d-webgpu.js" as="script"`},
		{"WebGL only", `{"forceWebGL":true,"scene":{"objects":[{"texture":"/albedo.jpg"}]}}`, `bootstrap-feature-scene3d-webgl.js" as="script"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := dualBackendRenderer(t)
			hints := renderSceneHints(t, r, tc.props, "n")
			if strings.Contains(hints, `scene3d-backend-preload`) || strings.Contains(hints, `__gosxEarlyAdapter`) {
				t.Errorf("single-backend mode must not emit dual script: %s", hints)
			}
			if !strings.Contains(hints, tc.want) {
				t.Errorf("single-backend mode missing static hint %q: %s", tc.want, hints)
			}
		})
	}
}

func TestScene3DDualBackendScriptEscapesPaths(t *testing.T) {
	r := NewRenderer("main")
	r.bootstrapRuntimePath = "/gosx/bootstrap-runtime.js"
	r.bootstrapFeatureScene3dPath = "/gosx/bootstrap-feature-scene3d.js"
	r.bootstrapFeatureScene3dWebGPUPath = `/gosx/webgpu.js"><script>alert(1)</script>`
	r.bootstrapFeatureScene3dWebGLPath = `/gosx/webgl.js?a="&b=<c>`
	cfg := engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(`{"scene":{}}`)}
	r.RenderEngine(cfg, gosx.Text(""))
	hints := gosx.RenderHTML(r.PreloadHintsWithNonce("n"))

	if !strings.Contains(hints, `__gosxEarlyAdapter`) {
		t.Fatalf("dual-backend script not emitted for hostile paths: %s", hints)
	}
	if strings.Contains(hints, `"><script>alert(1)</script>`) || strings.Contains(hints, `<script>alert(1)</script>`) {
		t.Errorf("hostile path broke out of script: %s", hints)
	}
	// The closing </script> of the inline script is the only script-close after preload marker.
	afterScript := hints[strings.Index(hints, "scene3d-backend-preload"):]
	if strings.Count(afterScript, "</script>") != 1 {
		t.Errorf("expected exactly one </script> close after inline script, got %d: %s", strings.Count(afterScript, "</script>"), hints)
	}
}

func TestScene3DDualBackendScriptEmittedOnceForMultipleScenes(t *testing.T) {
	r := dualBackendRenderer(t)
	cfg := engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(`{"scene":{}}`)}
	r.RenderEngine(cfg, gosx.Text(""))
	r.RenderEngine(cfg, gosx.Text(""))
	hints := gosx.RenderHTML(r.PreloadHints())
	if strings.Count(hints, `data-gosx-script="scene3d-backend-preload"`) != 1 {
		t.Errorf("expected one dual-backend script for two scenes: %s", hints)
	}
	if strings.Count(hints, `window.__gosxEarlyAdapter=navigator.gpu.requestAdapter`) != 1 {
		t.Errorf("expected one __gosxEarlyAdapter assignment: %s", hints)
	}
}

func TestScene3DDualBackendScriptSkippedWhenPathMissing(t *testing.T) {
	r := NewRenderer("main")
	r.bootstrapRuntimePath = "/gosx/bootstrap-runtime.js"
	r.bootstrapFeatureScene3dPath = "/gosx/bootstrap-feature-scene3d.js"
	r.bootstrapFeatureScene3dWebGPUPath = "/gosx/bootstrap-feature-scene3d-webgpu.js"
	r.bootstrapFeatureScene3dWebGLPath = ""
	cfg := engine.Config{Name: "GoSXScene3D", Kind: engine.KindSurface, Props: json.RawMessage(`{"scene":{}}`)}
	r.RenderEngine(cfg, gosx.Text(""))
	hints := gosx.RenderHTML(r.PreloadHints())
	if strings.Contains(hints, `scene3d-backend-preload`) || strings.Contains(hints, `__gosxEarlyAdapter`) {
		t.Errorf("missing WebGL path must not emit dual script: %s", hints)
	}
}
