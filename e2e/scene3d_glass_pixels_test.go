//go:build e2e

package e2e

import (
	"bytes"
	"image/png"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

// A clear glass ball stands in front of a red wall under white ambient light.
// Through its middle you must see the wall, on both renderers. A renderer that
// does not read the scene behind the glass shows the white light there instead.
func TestScene3DGlassShowsWhatIsBehindIt(t *testing.T) {
	root := e2eRepoRoot(t)
	for _, backend := range renderUpgradeBackends() {
		t.Run(backend, func(t *testing.T) {
			props := scene.Props{
				Width: 320, Height: 240, Background: "#000000", AutoRotate: scene.Bool(false), AdaptiveQuality: scene.Bool(false),
				Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 50},
				Environment: scene.Environment{ToneMapping: "linear", AmbientColor: "#ffffff", AmbientIntensity: 1},
				Graph: scene.NewGraph(
					scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 8, Height: 6, Depth: 0.1}, Position: scene.Vector3{Z: -1},
						Material: scene.StandardMaterial{Color: "#d01010", Roughness: 1}},
					scene.Mesh{ID: "glass", Geometry: scene.SphereGeometry{Radius: 0.8, Segments: 32}, Position: scene.Vector3{Z: 1},
						Material: scene.StandardMaterial{Color: "#ffffff", Roughness: 0.05, Transmission: 1, IOR: scene.Float(1.3), Thickness: 0.4}},
				),
			}
			if backend == "webgl" {
				props.ForceWebGL, props.RequireWebGL = scene.Bool(true), scene.Bool(true)
			} else {
				props.PreferWebGPU = scene.Bool(true)
			}
			url := renderUpgradeServer(t, root, renderUpgradePage(t, "glass", 320, 240, props))
			browser := renderUpgradeBrowser(t, backend, 320, 240, "")
			browser.navigate(t, url+"/")
			var active string
			var shot []byte
			var wall, glass [3]uint32
			for deadline := time.Now().Add(60 * time.Second); time.Now().Before(deadline); time.Sleep(250 * time.Millisecond) {
				browser.eval(t, `document.querySelector('[data-gosx-scene3d-mounted]')?.getAttribute('data-gosx-scene3d-backend')||''`, &active)
				if active != backend {
					continue
				}
				if err := chromedp.Run(browser.ctx, chromedp.Screenshot("canvas", &shot, chromedp.ByQuery)); err != nil {
					t.Fatal(err)
				}
				img, err := png.Decode(bytes.NewReader(shot))
				if err != nil {
					t.Fatal(err)
				}
				b := img.Bounds()
				at := func(x, y int) (c [3]uint32) {
					c[0], c[1], c[2], _ = img.At(b.Min.X+b.Dx()*x/320, b.Min.Y+b.Dy()*y/240).RGBA()
					return [3]uint32{c[0] >> 8, c[1] >> 8, c[2] >> 8}
				}
				wall, glass = at(20, 120), at(160, 120)
				if wall[0] > 80 && wall[1] < 60 && glass[0] > 80 && glass[1] < 80 && glass[2] < 80 {
					break
				}
			}
			if out := os.Getenv("GOSX_RENDER_OUT"); out != "" && len(shot) > 0 {
				_ = os.MkdirAll(out, 0o755)
				_ = os.WriteFile(filepath.Join(out, "glass-"+backend+".png"), shot, 0o644)
			}
			t.Logf("%s: wall %v, middle of the glass %v", active, wall, glass)
			if active != backend {
				t.Fatalf("drew with %q, want %q", active, backend)
			}
			if wall[0] <= 80 || wall[1] >= 60 {
				t.Fatalf("the wall is %v, want red", wall)
			}
			if glass[0] <= 80 || glass[1] >= 80 || glass[2] >= 80 {
				t.Errorf("the middle of the glass is %v, want the red wall behind it", glass)
			}
		})
	}
}
