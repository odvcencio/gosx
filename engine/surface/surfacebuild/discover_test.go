//go:build !js || !wasm

package surfacebuild

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/engine/surface"
	"m31labs.dev/gosx/markup"
)

// TestDiscoverCompilesTheSurfacesOfATree runs the whole host-side path: walk,
// compile, lower, manifest, bytecode route and renderer.
func TestDiscoverCompilesTheSurfacesOfATree(t *testing.T) {
	t.Setenv("GOSX_DISABLE_SURFACE_AUTO", "")
	root := t.TempDir()
	for name, content := range map[string]string{
		"graph/graph.gsx": `package graph

//gosx:engine surface
//gosx:capabilities canvas,animation
func DiscoverTreeGraph(props GraphProps) Node {
	return <canvas id="graph" onMount={Mount} />
}
`,
		"graph/graph.go":  "package graph\n\nfunc Mount() int { return 7 }\n",
		"broken/page.gsx": "package broken\n\nfunc Page() Node {\n\treturn <h2>open</h3>\n}\n",
		".hidden/x.gsx":   "not a gsx file",
	} {
		path := filepath.Join(root, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var events []string
	previous := OnBuildEvent(func(component string, event BuildEvent, err error) {
		if event == BuildSuccess && err == nil {
			events = append(events, component)
		}
	})
	t.Cleanup(func() { OnBuildEvent(previous) })

	if err := Discover(root); err != nil {
		t.Fatal(err)
	}
	if strings.Join(events, ",") != "DiscoverTreeGraph" {
		t.Fatalf("built surfaces = %q, want DiscoverTreeGraph", events)
	}
	raw, err := os.ReadFile(filepath.Join(root, ".gosx", "cache", "surfaces", "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	var manifest surfaceManifest
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	if len(manifest.Surfaces) != 1 {
		t.Fatalf("manifest holds %d surfaces, want 1: %s", len(manifest.Surfaces), raw)
	}
	entry := manifest.Surfaces[0]
	if entry.Component != "DiscoverTreeGraph" || entry.PropsType != "GraphProps" || entry.MountAttrs["id"] != "graph" || strings.Join(entry.Capabilities, ",") != "canvas,animation" {
		t.Fatalf("manifest entry = %+v", entry)
	}
	rec := httptest.NewRecorder()
	surface.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, entry.BytecodeURL, nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Mount") {
		t.Fatalf("GET %s = %d %q", entry.BytecodeURL, rec.Code, rec.Body)
	}
	if html := markup.RenderHTML(surface.NewRenderer("DiscoverTreeGraph").Mount(nil)); !strings.Contains(html, entry.BytecodeURL) || !strings.Contains(html, `id="graph"`) {
		t.Fatalf("rendered placeholder = %s", html)
	}
}
