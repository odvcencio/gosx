//go:build e2e

package e2e

import (
	_ "embed"
	"testing"
	"time"

	"m31labs.dev/gosx/internal/toolscript"
)

//go:embed testdata/scene3d-hiz-reference.ts
var scene3DHiZReference string

func TestGPUDrivenHiZMatchesDepthReference(t *testing.T) {
	if !gpuRunnerAvailable() {
		t.Skip("needs a GPU runner: gpu-chrome.sh run or mac-gpu-run")
	}
	html := []byte(`<!doctype html><script>window.__gosx_scene3d_api={}</script>
		<script src="/gosx/bootstrap-feature-scene3d-gpu-driven-host.js"></script>`)
	base := renderUpgradeServer(t, e2eRepoRoot(t), html)
	flags := map[string]any{"enable-unsafe-webgpu": true, "ignore-gpu-blocklist": true}
	browser := newBrowserPage(t, e2eChromePath(t), flags, 640, 480, "", 45*time.Second)
	browser.navigate(t, base)
	var result struct {
		Adapter string
		Checks  []struct{ CheckedFloats int }
	}
	browser.eval(t, toolscript.Compile(scene3DHiZReference, "testdata/scene3d-hiz-reference.ts")+"\nwindow.__gosxCheckHiZ()", &result)
	if len(result.Checks) != 12 {
		t.Fatalf("compared %d depth pyramids, want 12", len(result.Checks))
	}
	var floats int
	for _, check := range result.Checks {
		floats += check.CheckedFloats
	}
	t.Logf("%s matched %d depth values across %d sizes and sample modes", result.Adapter, floats, len(result.Checks))
}
