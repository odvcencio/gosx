//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"image"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

// oceanBay is a ball above the horizon and, with an ocean, open water below it.
func oceanBay(ocean *scene.Ocean) scene.Props {
	return scene.Props{
		Background: "#7a5a40",
		Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Y: 4, Z: 12}, FOV: 50, Near: 0.1, Far: 2000},
		Environment: scene.Environment{
			AmbientColor: "#ffffff", AmbientIntensity: 0.4, ToneMapping: "linear", Ocean: ocean,
		},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: -0.4, Y: -0.6, Z: -0.5}},
			scene.Mesh{ID: "buoy", Geometry: scene.SphereGeometry{Radius: 1.5, Segments: 32}, Position: scene.Vector3{Y: 6}, Material: scene.StandardMaterial{Color: "#d06030", Roughness: 0.6}},
		),
	}
}

// What a server sends with a 3D scene: the core runtime and the 3D file, or
// bootstrap.js, which has both. Neither lists another file here.
const (
	splitRuntime = `<script src="/gosx/bootstrap-runtime.js"></script><script data-gosx-script="feature-scene3d" src="/gosx/bootstrap-feature-scene3d.js"></script>`
	wholeRuntime = `<script data-gosx-script="bootstrap" src="/bootstrap.js"></script>`
)

func openOceanPage(t *testing.T, backend, scripts string) *settingStudio {
	t.Helper()
	s := &settingStudio{backend: backend, pictures: map[string]image.Image{}, patience: 20 * time.Second}
	s.browser = newBrowserPage(t, e2eChromePath(t), renderUpgradeFlags(backend), settingWidth+80, settingHeight+80, "", 5*time.Minute)
	page := fmt.Appendf(nil, `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#000}#setting{width:%dpx;height:%dpx}</style></head><body><div id="setting"></div>
<script src="/host-compat.js"></script>%s</body></html>`, settingWidth, settingHeight, scripts)
	runtime, err := os.ReadFile(filepath.Join(renderUpgradeBundles(t), "bootstrap-runtime.js"))
	if err != nil {
		t.Fatal(err)
	}
	s.browser.navigate(t, renderUpgradeServerWithAssets(t, e2eRepoRoot(t), page, map[string][]byte{"/gosx/bootstrap-runtime.js": runtime})+"/")
	s.browser.eval(t, countLoadingScripts, nil)
	return s
}

// oceanFiles lists the ocean files that the page has fetched.
func (s *settingStudio) oceanFiles(t *testing.T) (files []string) {
	t.Helper()
	s.browser.eval(t, `performance.getEntriesByType("resource").map((e) => e.name.split("/").pop()).filter((name) => /gl-ocean|gpu-ocean/.test(name))`, &files)
	return files
}

// lightOverASwell is the mean light of each part over about one swell of the
// test's sea, because a single picture depends on where the waves are.
func (s *settingStudio) lightOverASwell(t *testing.T, parts map[string]image.Rectangle) map[string]float64 {
	t.Helper()
	const shots = 12
	light := map[string]float64{}
	for range shots {
		img := s.shoot(t)
		for name, part := range parts {
			light[name] += meanLight(img, part) / shots
		}
		time.Sleep(300 * time.Millisecond)
	}
	return light
}

// An ocean ships in a file of its own. A scene without one must not fetch it,
// and a scene that gains an ocean must look like one that always had it.
func TestScene3DOceanFileLoadsWithTheOcean(t *testing.T) {
	calm := oceanBay(nil)
	sea := oceanBay(&scene.Ocean{WaveHeight: 0.3, WaveLength: 20, DeepColor: "#03141f", ShallowColor: "#1f6f78"})
	sky := image.Rect(0, 0, settingWidth, settingHeight/4)
	water := image.Rect(0, settingHeight*3/4, settingWidth, settingHeight)
	parts := map[string]image.Rectangle{"sky": sky, "water": water}
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			s := openOceanPage(t, backend, splitRuntime)
			fetched := func() []string { return s.oceanFiles(t) }
			s.mount(t, calm)
			before, err := s.settled(t, false, func(image.Image) error { return nil })
			if err != nil {
				t.Fatal(err)
			}
			s.keep(t, "ocean-file-without", before)
			if files := fetched(); len(files) != 0 {
				t.Fatalf("a scene without an ocean fetched %v", files)
			}

			commands, err := json.Marshal(scene.DiffScene(calm.SceneIR(), sea.SceneIR(), scene.DiffOptions{}).Commands)
			if err != nil {
				t.Fatal(err)
			}
			s.browser.eval(t, fmt.Sprintf(`document.getElementById("setting").dispatchEvent(new CustomEvent("gosx:scene3d:commands", { detail: { revision: 1, commands: %s } }))`, commands), nil)
			s.browser.waitFor(t, `document.getElementById("setting").getAttribute("data-gosx-scene3d-ocean") === "surface"`, 30*time.Second, "the ocean to draw")
			wet := func(img image.Image) error {
				if old, now := meanLight(before, water), meanLight(img, water); now > old-20 {
					return fmt.Errorf("the lower quarter of the picture is not dark water: %.0f, was %.0f", now, old)
				}
				return nil
			}
			live, err := s.settled(t, true, wet)
			s.keep(t, "ocean-file-live", live)
			if err != nil {
				t.Fatal(err)
			}
			liveLight := s.lightOverASwell(t, parts)
			if want := []string{"bootstrap-feature-scene3d-" + backend + "-ocean.js"}; !slices.Equal(fetched(), want) {
				t.Fatalf("fetched %v, want %v", fetched(), want)
			}

			s.mount(t, sea)
			fresh, err := s.settled(t, true, wet)
			s.keep(t, "ocean-file-fresh", fresh)
			if err != nil {
				t.Fatal(err)
			}
			freshLight := s.lightOverASwell(t, parts)
			t.Logf("mean light over a swell: live %v, fresh %v", liveLight, freshLight)
			for name := range parts {
				if a, b := liveLight[name], freshLight[name]; a > b+4 || a < b-4 {
					t.Errorf("the %s of the live scene has mean light %.1f, a fresh scene has %.1f", name, a, b)
				}
			}
			if errs := s.browser.PageErrors(); len(errs) > 0 {
				t.Errorf("page errors: %v", errs)
			}
		})
	}
}

// bootstrap.js has both renderers, but fetches the ocean like the split runtime.
func TestScene3DOceanWithBootstrapJS(t *testing.T) {
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			s := openOceanPage(t, backend, wholeRuntime)
			s.mount(t, oceanBay(nil))
			s.waitForFrame(t)
			if files := s.oceanFiles(t); len(files) != 0 {
				t.Fatalf("a scene without an ocean fetched %v", files)
			}
			s.mount(t, oceanBay(&scene.Ocean{WaveHeight: 0.3, WaveLength: 20, DeepColor: "#03141f", ShallowColor: "#1f6f78"}))
			picture, err := s.settled(t, true, func(img image.Image) error {
				sky := meanLight(img, image.Rect(0, 0, settingWidth, settingHeight/4))
				if water := meanLight(img, image.Rect(0, settingHeight*3/4, settingWidth, settingHeight)); water > sky-20 {
					return fmt.Errorf("the lower quarter of the picture is not dark water: %.0f, the sky is %.0f", water, sky)
				}
				return nil
			})
			s.keep(t, "ocean-bootstrap-js", picture)
			if err != nil {
				t.Fatal(err)
			}
			if files, want := s.oceanFiles(t), []string{"bootstrap-feature-scene3d-" + backend + "-ocean.js"}; !slices.Equal(files, want) {
				t.Fatalf("fetched %v, want %v", files, want)
			}
			if errs := s.browser.PageErrors(); len(errs) > 0 {
				t.Errorf("page errors: %v", errs)
			}
		})
	}
}
