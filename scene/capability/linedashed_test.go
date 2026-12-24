package capability

import (
	"strings"
	"testing"
)

// canvasRendererPath is the Canvas 2D fallback renderer. It is the only backend
// that draws a dash pattern, which is why the line-dashed row needed correcting.
const canvasRendererPath = "../../client/js/bootstrap-src/18-scene-canvas.ts"

// mountBackendPath owns the runtime backend choice.
const mountBackendPath = "../../client/runtime/scene3d/mount-backend.ts"

// TestLineDashedIsDrawnByEveryBackend pins each true cell to the code that draws
// the pattern, so the row cannot claim a dash that no renderer draws.
func TestLineDashedIsDrawnByEveryBackend(t *testing.T) {
	for _, row := range []struct {
		backend Backend
		path    string
		symbols []string
	}{
		{BackendWebGL, "../../client/js/bootstrap-src/16e-scene-webgl-legacy.ts", []string{"attribute vec2 a_dash;", "discard;"}},
		{BackendWebGPU, webgpuRendererPath, []string{"@location(7) dash: vec2f", "discard;"}},
		{BackendCanvas2D, canvasRendererPath, []string{"ctx2d.setLineDash(dashed ? [dashSize, gapSize] : []);"}},
	} {
		if !Matrix[FeatureLineDashed][row.backend] {
			t.Errorf("Matrix[line-dashed][%s] is false but %s draws the dashes", row.backend, row.path)
		}
		source := readRenderer(t, row.path)
		for _, symbol := range row.symbols {
			if !strings.Contains(source, symbol) {
				t.Errorf("Matrix[line-dashed][%s] is true but %q is missing from %s", row.backend, symbol, row.path)
			}
		}
	}
}
