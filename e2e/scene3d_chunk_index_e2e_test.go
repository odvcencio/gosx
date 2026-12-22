//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/runtimetest"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/server"
)

// A page does not list the foliage chunk of a scene without foliage. A command
// that turns it on must find the chunk through the index the page names.
func TestScene3DCommandTurnsOnAChunkFoundThroughTheIndex(t *testing.T) {
	yes, no := true, false
	props := func(worker bool, field *scene.FoliageField) scene.Props {
		p := scene.Props{
			Width: 320, Height: 240, Background: "#101820", AutoRotate: &no, PreferWebGPU: &yes, AdaptiveQuality: &no,
			OffscreenWorker: &worker,
			Camera:          scene.PerspectiveCamera{Position: scene.Vector3{Y: 1.5, Z: 6}, FOV: 50, Near: 0.1, Far: 60},
			Environment:     scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.3},
			Graph: scene.NewGraph(
				scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 0.5, Height: 0.7, Depth: 0.1}, Position: scene.Vector3{X: -0.7, Y: 0.55, Z: 3}, Material: scene.FlatMaterial{Color: "#ff0000", Wireframe: &no}},
				scene.Mesh{ID: "spinner", Geometry: scene.BoxGeometry{Width: 0.1, Height: 0.1, Depth: 0.1}, Position: scene.Vector3{Z: 40}, Material: scene.FlatMaterial{Color: "#ffffff", Wireframe: &no}, Spin: scene.Euler{Y: 1}},
				scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 2.5, Direction: scene.Vector3{X: -0.3, Y: -1, Z: -0.4}},
			),
		}
		// Without antialiasing a bare frame has too few colours to count as
		// rendered. These match in both frames.
		for i, hue := range []string{"#00ff00", "#ffff00", "#ff00ff", "#00ffff", "#8080ff", "#ffffff"} {
			p.Graph.Nodes = append(p.Graph.Nodes, scene.Mesh{ID: "swatch" + hue[1:], Geometry: scene.BoxGeometry{Width: 0.3, Height: 0.3, Depth: 0.3}, Position: scene.Vector3{X: -2.4 + 0.6*float64(i), Y: 2.8}, Material: scene.FlatMaterial{Color: hue, Wireframe: &no}})
		}
		if field != nil {
			p.Environment.Foliage = &scene.FoliageConfig{Enabled: true, Field: field}
		}
		return p
	}
	field := scene.NewFoliageField(scene.WithFoliageDensity(1), scene.WithFoliageColors("#2a6010", "#b0e040"))
	field.BladeCount, field.FieldSize, field.BladeWidth = 4000, 4, 0.06
	commands, err := json.Marshal([]scene.Command{scene.SetEnvironmentCommand(props(false, &field).SceneIR().Environment)})
	if err != nil {
		t.Fatal(err)
	}

	control := func(t *testing.T, worker bool, field *scene.FoliageField) int {
		browser := renderUpgradeBrowser(t, "webgpu", 320, 240, "")
		app := server.New()
		app.SetRuntimeRoot(runtimetest.Root(t))
		t.Cleanup(island.ResetManifestRoot)
		app.Page("/", func(ctx *server.Context) gosx.Node {
			config := props(worker, field).EngineConfig()
			config.MountID = "scene"
			return ctx.Engine(config, gosx.Text(""))
		})
		web := httptest.NewServer(app.Build())
		t.Cleanup(web.Close)
		url := web.URL
		if e2eWindowsRelay() {
			url = e2eExposeToWindows(t, url)
		}
		browser.navigate(t, url)
		assertCanvasPixelsRendered(t, browser, "webgpu", "control")
		time.Sleep(3 * time.Second)
		pixels := canvasImage(t, browser)
		return countColour(pixels, func(r, g, b uint32) bool { return g > r && g > b })
	}
	t.Run("control", func(t *testing.T) {
		for _, worker := range []bool{false, true} {
			bare, grass := control(t, worker, nil), control(t, worker, &field)
			if grass < bare+2000 {
				t.Errorf("worker=%v: foliage from the start drew %d green pixels, %d without it", worker, grass, bare)
			}
		}
	})

	app := server.New()
	app.SetRuntimeRoot(runtimetest.Root(t))
	t.Cleanup(island.ResetManifestRoot)
	app.EnableNavigation()
	for route, page := range map[string]struct {
		worker bool
		next   string
	}{"/": {next: "/next"}, "/next": {next: "/"}, "/worker": {worker: true, next: "/"}} {
		app.Page(route, func(ctx *server.Context) gosx.Node {
			config := props(page.worker, nil).EngineConfig()
			config.MountID = "scene" + strings.ReplaceAll(route, "/", "-")
			return gosx.El("main", ctx.Engine(config, gosx.Text("")), server.Link(page.next, gosx.Attrs(gosx.Attr("id", "next")), gosx.Text("next")))
		})
	}
	handler := app.Build()

	var mu sync.Mutex
	var requests []string
	// "/next" stands for a page of another build: its scene names an index in
	// another folder, which holds the chunks it names. "/worker" does too, so
	// that its requests are not answered from the cache of an earlier case.
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "scene3d") {
			mu.Lock()
			requests = append(requests, r.URL.Path)
			mu.Unlock()
		}
		for _, folder := range []string{"/other-build/", "/worker-build/"} {
			r.URL.Path = strings.Replace(r.URL.Path, folder, "/", 1)
		}
		folder := map[string]string{"/next": "other-build/", "/worker": "worker-build/"}[r.URL.Path]
		if folder == "" {
			handler.ServeHTTP(w, r)
			return
		}
		r.Header.Del("Accept-Encoding")
		recorded := httptest.NewRecorder()
		handler.ServeHTTP(recorded, r)
		for name, values := range recorded.Header() {
			w.Header()[name] = values
		}
		w.Header().Del("Content-Length")
		w.Header().Del("Etag")
		attr := []byte(`data-gosx-scene3d-chunks-url="/gosx/assets/runtime/`)
		_, _ = w.Write(bytes.Replace(recorded.Body.Bytes(), attr, append(attr, folder...), 1))
	}))
	t.Cleanup(web.Close)
	url := web.URL
	if e2eWindowsRelay() {
		url = e2eExposeToWindows(t, url)
	}

	for _, c := range []struct {
		name, path, folder string
		navigate           bool
	}{
		{name: "page", path: "/", folder: "/gosx/assets/runtime/"},
		{name: "worker", path: "/worker", folder: "/gosx/assets/runtime/worker-build/"},
		{name: "after-navigation", path: "/", folder: "/gosx/assets/runtime/other-build/", navigate: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			browser := renderUpgradeBrowser(t, "webgpu", 320, 240, "")
			mu.Lock()
			requests = nil
			mu.Unlock()
			browser.navigate(t, url+c.path)
			ready := func(id string) {
				browser.eval(t, fmt.Sprintf(`(async()=>{for(;;){const m=document.getElementById(%q);if(m&&m.getAttribute("data-gosx-scene3d-command-ready")==="true")return true;await new Promise(r=>setTimeout(r,100))}})()`, id), nil)
			}
			id := "scene" + strings.ReplaceAll(c.path, "/", "-")
			ready(id)
			if c.navigate {
				browser.eval(t, `(()=>{window.stayed=true;document.getElementById("next").click();return true})()`, nil)
				id = "scene-next"
				ready(id)
				var stayed bool
				browser.eval(t, `window.stayed===true`, &stayed)
				if !stayed {
					t.Fatal("the link loaded a new document instead of navigating in the page")
				}
			}
			assertCanvasPixelsRendered(t, browser, "webgpu", c.name)
			bare := canvasImage(t, browser)
			mu.Lock()
			before := append([]string(nil), requests...)
			mu.Unlock()
			t.Logf("startup requests=%v", before)
			mu.Lock()
			requests = nil
			mu.Unlock()
			for _, request := range before {
				if strings.Contains(request, "scene3d-chunks.") || strings.Contains(request, "scene3d-foliage") {
					t.Errorf("a scene without foliage fetched %s at startup", request)
				}
			}
			browser.eval(t, fmt.Sprintf(`(async()=>{await window.__gosx.scene3d.dispatchCommands(document.getElementById(%q), %s);return true})()`, id, commands), nil)
			changed := 0
			if c.name == "worker" {
				var drawnIn string
				browser.eval(t, fmt.Sprintf(`document.getElementById(%q).getAttribute("data-gosx-scene3d-offscreen")||""`, id), &drawnIn)
				if drawnIn != "worker" {
					t.Fatalf("the scene is drawn in %q, not in a worker", drawnIn)
				}
			}
			for deadline := time.Now().Add(20 * time.Second); changed < 2000 && time.Now().Before(deadline); time.Sleep(250 * time.Millisecond) {
				changed = differingPixels(bare, canvasImage(t, browser), 4)
			}
			mu.Lock()
			after := append([]string(nil), requests...)
			mu.Unlock()
			t.Logf("changed=%d requests=%v", changed, after)
			if changed < 2000 {
				t.Errorf("turning on foliage changed only %d pixels", changed)
			}
			var indexes, chunks int
			for _, request := range after {
				// The page names the command chunk itself, so it does not come from the index's folder.
				if !strings.HasPrefix(request, c.folder) && !strings.Contains(request, "scene3d-command.") {
					t.Errorf("request outside the page's folder %s: %s", c.folder, request)
				}
				if strings.Contains(request, "scene3d-chunks.") {
					indexes++
				} else if strings.Contains(request, "scene3d-foliage") {
					chunks++
				}
			}
			if indexes != 1 || chunks != 1 {
				t.Errorf("fetched the index %d times and the chunk %d times, want 1 and 1: %v", indexes, chunks, after)
			}
			if errs := browser.PageErrors(); len(errs) > 0 {
				t.Errorf("page errors: %v", errs)
			}
		})
	}
}
