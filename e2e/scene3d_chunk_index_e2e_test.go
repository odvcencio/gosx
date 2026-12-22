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
	// another folder, which holds the chunks it names.
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "scene3d-chunks.") || strings.Contains(r.URL.Path, "scene3d-foliage") {
			mu.Lock()
			requests = append(requests, r.URL.Path)
			mu.Unlock()
		}
		r.URL.Path = strings.Replace(r.URL.Path, "/other-build/", "/", 1)
		if r.URL.Path != "/next" {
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
		_, _ = w.Write(bytes.Replace(recorded.Body.Bytes(), attr, append(attr, "other-build/"...), 1))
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
		{name: "worker", path: "/worker", folder: "/gosx/assets/runtime/"},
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
			if len(before) != 0 {
				t.Fatalf("a scene without foliage fetched %v", before)
			}
			browser.eval(t, fmt.Sprintf(`(async()=>{await window.__gosx.scene3d.dispatchCommands(document.getElementById(%q), %s);return true})()`, id, commands), nil)
			changed := 0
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
				if !strings.HasPrefix(request, c.folder) {
					t.Errorf("request outside the page's folder %s: %s", c.folder, request)
				}
				if strings.Contains(request, "scene3d-chunks.") {
					indexes++
				} else {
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
