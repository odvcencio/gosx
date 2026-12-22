//go:build e2e

package e2e

import "testing"

// Software raster must run for a dense mesh and draw what hardware draws, both
// from swRaster alone (which turns the visibility buffer on) and as the
// visibility buffer's hybridSW.
func TestScene3DSWRasterPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	hardware := shootWebGPUScene(t, root, "hw", denseScene(t, map[string]any{"visBuffer": map[string]any{"enabled": true}}), "gosx-visbuffer-deferred-pbr")
	total := hardware.Bounds().Dx() * hardware.Bounds().Dy()
	for name, features := range map[string]map[string]any{
		"swRaster": {"swRaster": map[string]any{"enabled": true}},
		"hybridSW": {"visBuffer": map[string]any{"enabled": true, "hybridSW": true}},
	} {
		t.Run(name, func(t *testing.T) {
			got, browser := openWebGPUScene(t, root, name, denseScene(t, features), "gosx-visbuffer-sw-raster", "gosx-visbuffer-sw-merge")
			var counts []struct{ HardwareTriangles, SoftwareTriangles, SoftwareMeshlets int }
			browser.eval(t, `window.__gosx_scene3d_visbuffer_wgpu_api.rasterCounts()`, &counts)
			if len(counts) != 1 || counts[0].SoftwareTriangles < 1000 || counts[0].HardwareTriangles < 1 {
				t.Fatalf("raster counts = %+v, want both paths in use", counts)
			}
			t.Logf("raster counts: %+v", counts[0])
			if differs := differingPixels(hardware, got, 14); differs > total/100 {
				t.Errorf("software raster differs from hardware at %d of %d pixels", differs, total)
			}
		})
	}
}
