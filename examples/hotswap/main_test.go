package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/buildmanifest"
	"m31labs.dev/gosx/client/vm"
	"m31labs.dev/gosx/examples/internal/islandcheck"
	"m31labs.dev/gosx/server"
)

// TestCounterIslandCompiles keeps counter.gsx, the file the README tells you to
// edit, compiling to an island program, and checks the page mounts it.
func TestCounterIslandCompiles(t *testing.T) {
	prog, data, err := compileIsland("counter.gsx", "Counter")
	if err != nil {
		t.Fatal(err)
	}
	if prog.Name != "Counter" || len(data) == 0 {
		t.Fatalf("unexpected island: name=%q bytes=%d", prog.Name, len(data))
	}

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	app := server.New()
	app.Route("/", func(_ *http.Request) gosx.Node { return counterPage(prog, "", 0) })
	app.Build().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `data-gosx-island="Counter"`) {
		t.Fatalf("page does not mount the island: status %d\n%s", rec.Code, rec.Body)
	}
}

func TestCounterStepHotSwap(t *testing.T) {
	prog, _, err := compileIsland("counter.gsx", "Counter")
	if err != nil {
		t.Fatal(err)
	}
	island := vm.NewIsland(prog, "{}")
	t.Cleanup(island.Dispose)

	check := func(want int) {
		t.Helper()
		for _, node := range island.CurrentTree().Nodes {
			if node.Tag != "span" {
				continue
			}
			current := island.CurrentTree()
			var text string
			for _, child := range node.Children {
				text += current.Nodes[child].Text
			}
			if got := strings.Join(strings.Fields(text), " "); got != fmt.Sprintf("count is %d", want) {
				t.Fatalf("count text = %q, want %q", got, fmt.Sprintf("count is %d", want))
			}
			return
		}
		t.Fatal("no <span> found in current tree")
	}
	click := func(label string) {
		island.Dispatch(islandcheck.ClickHandler(t, island, label), "{}")
	}

	check(0)
	click("+")
	check(1)

	source, err := os.ReadFile("counter.gsx")
	if err != nil {
		t.Fatal(err)
	}
	edited := strings.ReplaceAll(string(source), "onClick={step(-1)}", "onClick={step(-5)}")
	edited = strings.ReplaceAll(edited, "onClick={step(1)}", "onClick={step(5)}")
	path := filepath.Join(t.TempDir(), "counter.gsx")
	if err := os.WriteFile(path, []byte(edited), 0644); err != nil {
		t.Fatal(err)
	}
	prog2, _, err := compileIsland(path, "Counter")
	if err != nil {
		t.Fatal(err)
	}
	island.SwapProgram(prog2)
	check(1)
	click("+")
	check(6)
	click("-")
	check(1)
}

func TestStandaloneSetup(t *testing.T) {
	t.Setenv("GOSX_DEV", "")
	root := t.TempDir()
	sourceDir := filepath.Join(root, "examples", "demo")
	if _, err := newApp(sourceDir); err == nil || !strings.Contains(err.Error(), "this example must be run from a checkout of the repository") {
		t.Fatalf("missing checkout: %v", err)
	}
	if err := os.MkdirAll(sourceDir, 0755); err != nil {
		t.Fatal(err)
	}
	if _, err := newApp(sourceDir); err == nil || !strings.Contains(err.Error(), filepath.Join(root, "build", "gosx-runtime.wasm")) {
		t.Fatalf("missing runtime: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(root, "build"), 0755); err != nil {
		t.Fatal(err)
	}
	src, err := os.ReadFile("counter.gsx")
	if err != nil {
		t.Fatal(err)
	}
	for path, data := range map[string][]byte{filepath.Join(sourceDir, "counter.gsx"): src, filepath.Join(root, "build", "gosx-runtime.wasm"): []byte("runtime"), filepath.Join(root, "build", "wasm_exec.js"): []byte("exec")} {
		if err := os.WriteFile(path, data, 0644); err != nil {
			t.Fatal(err)
		}
	}
	app, err := newApp(sourceDir)
	if err != nil {
		t.Fatal(err)
	}
	handler := app.Build()
	check := func(data string) {
		t.Helper()
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest("GET", "/", nil))
		body := rec.Body.String()
		if !strings.Contains(body, buildmanifest.ContentHash([]byte(data))) || !strings.Contains(body, fmt.Sprintf(`"size":%d`, len(data))) {
			t.Fatalf("runtime metadata missing: %s", body)
		}
	}
	check("runtime")
	if err := os.WriteFile(filepath.Join(root, "build", "gosx-runtime.wasm"), []byte("new runtime"), 0644); err != nil {
		t.Fatal(err)
	}
	check("new runtime")
}
