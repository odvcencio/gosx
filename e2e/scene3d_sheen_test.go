//go:build e2e

package e2e

import (
	"bytes"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestScene3DSheenTakesTheEnvironment compares fabric under a gray environment
// image in both renderers. The fibers mirror the image whatever lies below them,
// so black fabric must not stay black.
func TestScene3DSheenTakesTheEnvironment(t *testing.T) {
	root := e2eRepoRoot(t)
	sky := image.NewRGBA(image.Rect(0, 0, 4, 2))
	draw.Draw(sky, sky.Bounds(), image.NewUniform(color.RGBA{R: 200, G: 200, B: 200, A: 255}), image.Point{}, draw.Src)
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, sky); err != nil {
		t.Fatal(err)
	}
	no := false
	shoot := func(backend string) image.Image {
		webgpu := backend == "webgpu"
		ball := func(id, base string, x float64) scene.Mesh {
			return scene.Mesh{ID: id, Geometry: scene.SphereGeometry{Radius: 0.9, Segments: 32}, Position: scene.Vector3{X: x},
				Material: scene.StandardMaterial{Color: base, Roughness: 1, Sheen: 1, SheenRoughness: scene.Float(1)}}
		}
		props := scene.Props{
			Width: 320, Height: 240, Background: "#101820", AutoRotate: &no, AdaptiveQuality: &no, PreferWebGPU: &webgpu,
			Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 5}, FOV: 50, Near: 0.1, Far: 60},
			Environment: scene.Environment{EnvironmentMap: "/env.png", EnvIntensity: 2, ToneMapping: "none"},
			Graph: scene.NewGraph(ball("black", "#000000", -1), ball("red", "#ff0000", 1),
				// Off screen. It keeps the frame loop running, so the canvas can be read.
				scene.Mesh{ID: "spinner", Geometry: scene.BoxGeometry{Width: 0.1, Height: 0.1, Depth: 0.1}, Position: scene.Vector3{Z: 40}, Material: scene.FlatMaterial{Color: "#ffffff"}, Spin: scene.Euler{Y: 1}}),
		}
		browser := renderUpgradeBrowser(t, backend, 320, 240, "")
		browser.navigate(t, renderUpgradeServerWithAssets(t, root, renderUpgradePage(t, "sheen", 320, 240, props), map[string][]byte{"/env.png": encoded.Bytes()})+"/")
		assertCanvasPixelsRendered(t, browser, backend, "sheen")
		if errs := browser.PageErrors(); len(errs) > 0 {
			t.Errorf("%s page errors: %v", backend, errs)
		}
		return canvasImage(t, browser)
	}
	webgl, webgpu := shoot("webgl"), shoot("webgpu")
	for name, middle := range map[string]image.Rectangle{"black": image.Rect(100, 110, 120, 130), "red": image.Rect(200, 110, 220, 130)} {
		want, got := meanBlue(webgl, middle), meanBlue(webgpu, middle)
		t.Logf("%s fabric: blue %.1f in WebGL2, %.1f in WebGPU", name, want, got)
		if want < 30 || got < want-4 || got > want+4 {
			t.Errorf("%s fabric takes %.1f of the image in WebGL2 and %.1f in WebGPU", name, want, got)
		}
	}
}
