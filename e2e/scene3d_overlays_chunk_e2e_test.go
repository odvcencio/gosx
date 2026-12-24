//go:build e2e

package e2e

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/runtimetest"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/server"
)

// The stats overlay and the inspector ship in their own chunk. A scene that
// shows one downloads it and draws it, however it was turned on; a scene that
// shows neither does not download it.
func TestScene3DOverlaysChunkLoadsOnlyWhenShown(t *testing.T) {
	yes, no := true, false
	for _, c := range []struct {
		name, init, shown string
		stats, inspector  *bool
	}{
		{name: "plain"},
		{name: "stats", stats: &yes, shown: "[data-gosx-scene3d-stats]"},
		{name: "inspector-prop", inspector: &yes, shown: "[data-gosx-scene3d-inspector]"},
		{name: "inspector-flag", init: "window.__gosx_scene3d_inspector=true", shown: "[data-gosx-scene3d-inspector]"},
	} {
		t.Run(c.name, func(t *testing.T) {
			browser := renderUpgradeBrowser(t, "webgl", 320, 240, c.init)
			app := server.New()
			app.SetRuntimeRoot(runtimetest.Root(t))
			t.Cleanup(island.ResetManifestRoot)
			app.Page("/", func(ctx *server.Context) gosx.Node {
				props := scene.Props{
					Width: 320, Height: 240, Background: "#101820", AutoRotate: &no,
					ForceWebGL: &yes, RequireWebGL: &yes, Stats: c.stats, Inspector: c.inspector,
					Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 50, Near: 0.1, Far: 30},
					Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.4},
					Graph: scene.NewGraph(
						scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1}, Material: scene.StandardMaterial{Color: "#c04040"}},
						scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: -0.3, Y: -1, Z: -0.4}},
					),
				}
				config := props.EngineConfig()
				config.MountID = "scene"
				return ctx.Engine(config, gosx.Text(""))
			})
			handler := app.Build()
			var mu sync.Mutex
			var requests []string
			web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.Contains(r.URL.Path, "scene3d") {
					mu.Lock()
					requests = append(requests, r.URL.Path)
					mu.Unlock()
				}
				handler.ServeHTTP(w, r)
			}))
			t.Cleanup(web.Close)
			url := web.URL
			if e2eWindowsRelay() {
				url = e2eExposeToWindows(t, url)
			}
			browser.navigate(t, url)
			assertCanvasPixelsRendered(t, browser, "webgl", c.name)

			var found bool
			for _, selector := range []string{"[data-gosx-scene3d-stats]", "[data-gosx-scene3d-inspector]"} {
				browser.eval(t, fmt.Sprintf(`Boolean(document.querySelector(%q))`, selector), &found)
				if found != (selector == c.shown) {
					t.Errorf("%s present = %v, want %v", selector, found, selector == c.shown)
				}
			}
			mu.Lock()
			fetched := append([]string(nil), requests...)
			mu.Unlock()
			t.Logf("requests=%v", fetched)
			count := func(chunk string) (n int) {
				for _, request := range fetched {
					if strings.Contains(request, chunk) {
						n++
					}
				}
				return n
			}
			want := 0
			if c.shown != "" {
				want = 1
			}
			if got := count("feature-scene3d-overlays"); got != want {
				t.Errorf("fetched the overlays chunk %d times, want %d: %v", got, want, fetched)
			}
			if got := count("feature-scene3d-offscreen"); got != 0 {
				t.Errorf("a scene without OffscreenWorker fetched %d offscreen files: %v", got, fetched)
			}
			if errs := browser.PageErrors(); len(errs) > 0 {
				t.Errorf("page errors: %v", errs)
			}
		})
	}
}
