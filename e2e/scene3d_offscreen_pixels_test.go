//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

// TestScene3DOffscreenWorkerPixels draws one textured scene on the page and in
// a worker (Props.OffscreenWorker), on both backends. The pictures must match,
// before and after a resize, and a worker that cannot start must leave the page
// drawing with a reason.
func TestScene3DOffscreenWorkerPixels(t *testing.T) {
	root := e2eRepoRoot(t)

	checker := image.NewRGBA(image.Rect(0, 0, 64, 64))
	for y := 0; y < 64; y++ {
		for x := 0; x < 64; x++ {
			c := color.RGBA{R: 230, G: 90, B: 40, A: 255}
			if (x/8+y/8)%2 == 0 {
				c = color.RGBA{R: 40, G: 200, B: 230, A: 255}
			}
			checker.Set(x, y, c)
		}
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, checker); err != nil {
		t.Fatal(err)
	}
	assets := map[string][]byte{"/checker.png": encoded.Bytes()}

	for _, backend := range renderUpgradeBackends() {
		t.Run(backend, func(t *testing.T) {
			decals := false
			page := func(extra map[string]any) []byte {
				yes, no := true, false
				props := scene.Props{
					Width: 320, Height: 240, Background: "#101828", AutoRotate: &no,
					Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 0.6, Z: 5}, FOV: 55, Near: 0.1, Far: 50},
					Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.4},
					Graph: scene.NewGraph(
						scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.6, Direction: scene.Vector3{X: -0.4, Y: -0.8, Z: -0.5}},
						scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1, Segments: 24}, Position: scene.Vector3{X: -1.1}, Material: scene.StandardMaterial{Color: "#e6855c", Roughness: 0.4}},
						scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1.4, Height: 1.4, Depth: 1.4}, Position: scene.Vector3{X: 1.1}, Rotation: scene.Euler{X: 0.4, Y: 0.6}, Material: scene.StandardMaterial{Color: "#ffffff", Texture: "/checker.png", Roughness: 0.7}},
					),
				}
				if decals {
					props.PostFX = scene.PostFX{Effects: []scene.PostEffect{
						scene.Decals{
							Materials: []scene.DecalMaterial{{Name: "mark", Color: "#20ff40", EdgeFade: 0.001, AngleFadeStart: 80}},
							Items:     []scene.ProjectedDecal{{Material: "mark", Position: scene.Vector3{X: 1.1, Z: 0.7}, Normal: scene.Vector3{Z: 1}, Size: scene.Vector3{X: 0.9, Y: 0.9, Z: 1.4}}},
						},
						scene.Tonemap{Mode: scene.TonemapACES, Exposure: 1},
					}}
				}
				if backend == "webgl" {
					props.ForceWebGL, props.RequireWebGL = &yes, &yes
				} else {
					props.PreferWebGPU = &yes
				}
				raw, err := json.Marshal(props)
				if err != nil {
					t.Fatal(err)
				}
				var m map[string]any
				if err := json.Unmarshal(raw, &m); err != nil {
					t.Fatal(err)
				}
				for key, value := range extra {
					m[key] = value
				}
				return renderUpgradePage(t, "offscreen", 320, 240, m)
			}

			// shoot loads one page and returns its canvas before and after a resize.
			// complete and resizedComplete, when set, tell whether a picture shows everything.
			shoot := func(extra map[string]any, wantOffscreen, wantFallback bool, complete, resizedComplete func(image.Image) bool) (image.Image, image.Image) {
				browser := renderUpgradeBrowser(t, backend, 320, 240, `window.__gosx_scene3d_render_truth = true;`)
				browser.navigate(t, renderUpgradeServerWithAssets(t, root, page(extra), assets)+"/")
				state := func() (got struct{ Ready, Backend, Offscreen, Fallback string }) {
					browser.eval(t, `(() => { const m = document.getElementById("offscreen");
						const a = (n) => m.getAttribute("data-gosx-scene3d-" + n) || "";
						return { Ready: a("ready"), Backend: a("backend"), Offscreen: a("offscreen"), Fallback: a("offscreen-fallback") }; })()`, &got)
					return got
				}
				deadline := time.Now().Add(90 * time.Second)
				for state().Ready != "true" {
					if time.Now().After(deadline) {
						t.Fatalf("never ready: %+v pageErrors=%v console=%s", state(), browser.PageErrors(), browser.Console())
					}
					time.Sleep(200 * time.Millisecond)
				}
				got := state()
				if got.Backend != backend || (got.Offscreen == "worker") != wantOffscreen || (got.Fallback != "") != wantFallback {
					t.Fatalf("state %+v; want backend=%s worker=%v fallback=%v console=%s", got, backend, wantOffscreen, wantFallback, browser.Console())
				}
				// The texture and the effects arrive after the first frame, so wait
				// for two equal shots. While shaders compile, a picture without its
				// objects can also stand still that long: complete rules it out.
				settled := func(complete func(image.Image) bool) image.Image {
					var previous []byte
					for until := time.Now().Add(30 * time.Second); ; {
						time.Sleep(700 * time.Millisecond)
						shot := browser.screenshotElement(t, "canvas")
						if late := time.Now().After(until); late || bytes.Equal(shot, previous) {
							img, err := png.Decode(bytes.NewReader(shot))
							if err != nil {
								t.Fatal(err)
							}
							if late || complete == nil || complete(img) {
								return img
							}
						}
						previous = shot
					}
				}
				first := settled(complete)
				var ignored bool
				browser.eval(t, `(() => { const m = document.getElementById("offscreen"); m.style.width = "240px"; m.style.height = "180px"; return true; })()`, &ignored)
				second := settled(resizedComplete)
				if errs := browser.PageErrors(); len(errs) > 0 {
					t.Fatalf("page errors: %v console=%s", errs, browser.Console())
				}
				return first, second
			}

			// matches tells whether a picture is within the limit of the comparisons below.
			matches := func(want image.Image) func(image.Image) bool {
				return func(img image.Image) bool {
					return differingPixels(want, img, 2) <= img.Bounds().Dx()*img.Bounds().Dy()/500
				}
			}
			sixColors := func(img image.Image) bool { return distinctColors(img) >= 6 }
			mainFirst, mainResized := shoot(nil, false, false, sixColors, sixColors)
			workerFirst, workerResized := shoot(map[string]any{"offscreenWorker": true}, true, false, matches(mainFirst), matches(mainResized))
			for _, pair := range []struct {
				name string
				a, b image.Image
			}{{"first", mainFirst, workerFirst}, {"resized", mainResized, workerResized}} {
				if !sixColors(pair.a) {
					savePagePair(t, "offscreen-"+backend+"-"+pair.name, pair.a, pair.b)
					t.Fatalf("%s: the reference picture has only %d colors", pair.name, distinctColors(pair.a))
				}
				if pair.a.Bounds().Size() != pair.b.Bounds().Size() {
					savePagePair(t, "offscreen-"+backend+"-"+pair.name, pair.a, pair.b)
					t.Fatalf("%s: sizes differ: %v and %v", pair.name, pair.a.Bounds(), pair.b.Bounds())
				}
				changed := differingPixels(pair.a, pair.b, 2)
				t.Logf("%s: %d pixels differ between page and worker", pair.name, changed)
				if changed > pair.a.Bounds().Dx()*pair.a.Bounds().Dy()/500 {
					savePagePair(t, "offscreen-"+backend+"-"+pair.name, pair.a, pair.b)
					t.Errorf("%s: %d pixels differ between page and worker", pair.name, changed)
				}
			}

			// A decal on the box needs the depth-effects chunk in the worker.
			decals = true
			decalFirst, _ := shoot(nil, false, false, func(img image.Image) bool { return greenPixels(img) >= 200 }, nil)
			decalWorker, _ := shoot(map[string]any{"offscreenWorker": true}, true, false, matches(decalFirst), nil)
			decals = false
			if differingPixels(mainFirst, decalFirst, 8) < 500 || greenPixels(decalFirst) < 200 {
				t.Fatal("the decal does not show on the page, so the comparison proves nothing")
			}
			changed := differingPixels(decalFirst, decalWorker, 2)
			t.Logf("decal: %d pixels differ between page and worker", changed)
			if changed > decalFirst.Bounds().Dx()*decalFirst.Bounds().Dy()/500 {
				savePagePair(t, "offscreen-"+backend+"-decal", decalFirst, decalWorker)
				t.Errorf("decal: %d pixels differ between page and worker", changed)
			}

			shoot(map[string]any{"offscreenWorker": true, "offscreenWorkerURL": "/missing-worker.js"}, false, true, nil, nil)
		})
	}
}

// distinctColors counts the distinct coarse colors of a picture.
func distinctColors(img image.Image) int {
	seen := map[uint32]bool{}
	b := img.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			r, g, bl, _ := img.At(x, y).RGBA()
			seen[(r>>11)<<10|(g>>11)<<5|bl>>11] = true
		}
	}
	return len(seen)
}

// greenPixels counts the pixels of the decal: nothing else in the scene is green.
func greenPixels(img image.Image) int {
	count := 0
	b := img.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			r, g, bl, _ := img.At(x, y).RGBA()
			if g>>8 > r>>8+40 && g>>8 > bl>>8+40 {
				count++
			}
		}
	}
	return count
}

// savePagePair keeps the pictures of the page and the worker of a failed
// comparison. The hosted browser jobs upload GOSX_E2E_PROOF_DIR.
func savePagePair(t *testing.T, name string, page, worker image.Image) {
	t.Helper()
	dir := os.Getenv("GOSX_E2E_PROOF_DIR")
	if dir == "" {
		return
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Error(err)
		return
	}
	for side, img := range map[string]image.Image{"page": page, "worker": worker} {
		var data bytes.Buffer
		if err := png.Encode(&data, img); err != nil {
			t.Error(err)
			continue
		}
		if err := os.WriteFile(filepath.Join(dir, name+"-"+side+".png"), data.Bytes(), 0o644); err != nil {
			t.Error(err)
		}
	}
}
