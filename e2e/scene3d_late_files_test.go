//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/runtimetest"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/server"
)

// TestScene3DLateTerrainInAStillScene adds terrain to a scene that does not
// move, and sends the terrain file only after the scene has drawn its last
// frame. The scene must draw once more when the file is there.
func TestScene3DLateTerrainInAStillScene(t *testing.T) {
	still := func(terrain *scene.Terrain) scene.Props {
		return scene.Props{
			Width: settingWidth, Height: settingHeight, Background: "#101820",
			Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 1.6, Z: 4}, Rotation: scene.Euler{X: -0.35}, FOV: 50, Near: 0.1, Far: 60},
			Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1, Terrain: terrain},
			Graph: scene.NewGraph(
				scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{Y: -1, Z: -0.2}},
				scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 0.4, Segments: 24}, Position: scene.Vector3{Y: 0.8}, Material: scene.StandardMaterial{Color: "#d08040"}},
			),
			RequireWebGL: scene.Bool(true), ForceWebGL: scene.Bool(true), AutoRotate: scene.Bool(false), AdaptiveQuality: scene.Bool(false),
		}
	}
	ground := &scene.Terrain{
		Heightmap: scene.GenerateHeightmap(scene.TerrainNoise{Seed: 1, Columns: 33, Rows: 33}),
		Width:     40, HeightScale: 0.01, Layers: []scene.TerrainLayer{{Color: "#a0a0a0", Roughness: 1}},
	}

	app := server.New()
	app.SetRuntimeRoot(runtimetest.Root(t))
	t.Cleanup(island.ResetManifestRoot)
	app.Page("/", func(ctx *server.Context) gosx.Node {
		config := still(nil).EngineConfig()
		config.MountID = "scene"
		return ctx.Engine(config, gosx.Text(""))
	})
	handler := app.Build()
	release := make(chan struct{})
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "scene3d-terrain") {
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(web.Close)
	url := web.URL
	if e2eWindowsRelay() {
		url = e2eExposeToWindows(t, url)
	}

	s := &settingStudio{backend: "webgl", browser: renderUpgradeBrowser(t, "webgl", settingWidth, settingHeight, ""), patience: 20 * time.Second}
	// stopped waits until the scene has drawn its last frame.
	stopped := func(when string) {
		s.browser.waitFor(t, `(() => { const m = document.getElementById("scene"); window.lateQuiet = m?.getAttribute("data-gosx-scene3d-command-ready") === "true" &&
			m.getAttribute("data-gosx-scene3d-render-loop") === "stopped" ? (window.lateQuiet || 0) + 1 : 0; return window.lateQuiet > 8; })()`, 30*time.Second, "the scene to stop drawing "+when)
	}
	// A picture of the window, because one of an element resizes the page, and
	// that draws a frame.
	light := func(name string) float64 {
		var shot []byte
		if err := chromedp.Run(s.browser.ctx, chromedp.CaptureScreenshot(&shot)); err != nil {
			t.Fatal(err)
		}
		img, err := png.Decode(bytes.NewReader(shot))
		if err != nil {
			t.Fatal(err)
		}
		s.keep(t, name, img)
		// Left of the ball, in the lower part of whatever the window shows.
		size := img.Bounds().Size()
		return meanLight(img, image.Rect(20, size.Y*3/4, size.X/4, size.Y-8))
	}

	s.browser.navigate(t, url+"/")
	stopped("at first")
	before := light("late-terrain-before")
	commands, err := json.Marshal(scene.DiffScene(still(nil).SceneIR(), still(ground).SceneIR(), scene.DiffOptions{}).Commands)
	if err != nil {
		t.Fatal(err)
	}
	s.browser.eval(t, fmt.Sprintf(`window.__gosx.scene3d.dispatchCommands(document.getElementById("scene"), %s), window.lateQuiet = 0, true`, commands), nil)
	stopped("after the command")
	if waiting := light("late-terrain-waiting"); waiting > before+2 {
		t.Fatalf("the ground shows before its file is there: light %.0f, was %.0f", waiting, before)
	}
	close(release)
	s.browser.waitFor(t, `Boolean(window.__gosx_scene3d_terrain_api)`, 20*time.Second, "the terrain file")
	s.browser.eval(t, `window.lateQuiet = 0, true`, nil)
	stopped("with the terrain file")
	if after := light("late-terrain-after"); after < before+40 {
		t.Errorf("the ground does not show after its file has loaded: light %.0f, was %.0f", after, before)
	}
	if errs := s.browser.PageErrors(); len(errs) > 0 {
		t.Errorf("page errors: %v", errs)
	}
}
