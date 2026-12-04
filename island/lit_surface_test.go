package island

import (
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
)

func TestRenderEngineLitSurfaceFeature(t *testing.T) {
	r := NewRenderer("main")
	if strings.Contains(gosx.RenderHTML(r.BootstrapScript()), "lit2d") {
		t.Fatal("lit2d loaded on an empty page")
	}
	cfg := engine.LitSurface("image", 37, 19, engine.WithLitBackend("webgl2"))
	r.RenderEngine(cfg, gosx.Text("GPU unavailable"))
	entry := r.Manifest().Engines[0]
	if entry.LitSurface == nil || *entry.LitSurface != *cfg.LitSurface {
		t.Fatalf("lost mount config: %#v", entry)
	}
	if len(r.Manifest().Features) != 1 || r.Manifest().Features[0] != "lit2d" {
		t.Fatalf("features: %v", r.Manifest().Features)
	}
	if got := r.FeaturePaths()["lit2d"]; got != "/gosx/bootstrap-feature-lit2d.js" {
		t.Fatalf("feature URL: %q", got)
	}
}
