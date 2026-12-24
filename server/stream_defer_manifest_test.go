package server

import (
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"m31labs.dev/gosx"
	"m31labs.dev/gosx/hydrate"
	"m31labs.dev/gosx/island/program"
)

var (
	manifestDeltaPattern = regexp.MustCompile(`<script type="application/json" id="[^"]+" data-gosx-manifest-delta[^>]*>(.*?)</script>`)
	pageManifestPattern  = regexp.MustCompile(`<script id="gosx-manifest" type="application/json"[^>]*>(.*?)</script>`)
	islandIDPattern      = regexp.MustCompile(`id="(gosx-island-[^"]+)"`)
)

// deferredIslandApp serves a page with one island in the shell and one island
// inside each of two Suspense blocks. A runtime root with a bootstrap file
// turns the page runtime on, as it is in a real build.
func deferredIslandApp(t *testing.T) http.Handler {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "build"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "build", "bootstrap.js"), []byte("//"), 0o644); err != nil {
		t.Fatal(err)
	}
	app := New()
	app.SetRuntimeRoot(root)
	app.Page("GET /", func(ctx *Context) gosx.Node {
		block := func(delay time.Duration) DeferredStateResolver {
			return func(state *PageState) (gosx.Node, error) {
				time.Sleep(delay)
				return state.Runtime().Island(program.CounterProgram(), nil), nil
			}
		}
		return gosx.El("main",
			ctx.Runtime().Island(program.CounterProgram(), nil),
			ctx.SuspenseState(gosx.Text("a"), block(15*time.Millisecond)),
			ctx.SuspenseState(gosx.Text("b"), block(0)),
		)
	})
	return app.Build()
}

// TestDeferredStateIslandsHydrate asserts the browser receives a manifest entry
// for every island that streams in after the shell, with IDs that match the
// DOM and never repeat an ID of the page manifest or of a sibling block.
func TestDeferredStateIslandsHydrate(t *testing.T) {
	w := httptest.NewRecorder()
	deferredIslandApp(t).ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))
	body := w.Body.String()

	page := pageManifestPattern.FindStringSubmatch(body)
	if page == nil {
		t.Fatalf("no page manifest in %q", body)
	}
	var pageManifest hydrate.Manifest
	if err := json.Unmarshal([]byte(page[1]), &pageManifest); err != nil {
		t.Fatal(err)
	}
	if len(pageManifest.Islands) != 1 {
		t.Fatalf("page manifest islands = %d, want the 1 shell island", len(pageManifest.Islands))
	}

	deltas := manifestDeltaPattern.FindAllStringSubmatch(body, -1)
	if len(deltas) != 2 {
		t.Fatalf("manifest deltas = %d, want 2 (one per deferred island)\n%s", len(deltas), body)
	}
	seen := map[string]bool{pageManifest.Islands[0].ID: true}
	for _, d := range deltas {
		var delta hydrate.Manifest
		if err := json.Unmarshal([]byte(d[1]), &delta); err != nil {
			t.Fatalf("delta is not a manifest: %v", err)
		}
		if len(delta.Islands) != 1 {
			t.Fatalf("delta islands = %d, want 1", len(delta.Islands))
		}
		id := delta.Islands[0].ID
		if seen[id] {
			t.Fatalf("island ID %q is assigned twice", id)
		}
		seen[id] = true
		if !strings.Contains(body, `id="`+id+`"`) {
			t.Fatalf("delta island %q has no element in the body", id)
		}
	}
	if got := len(islandIDPattern.FindAllStringSubmatch(body, -1)); got != 3 {
		t.Fatalf("island elements = %d, want 3", got)
	}
	// Navigation by a GoSX link runs only the inline scripts with this marker.
	if got := strings.Count(body, "<script data-gosx-navigation-replay"); got != 2 {
		t.Fatalf("scripts that hand over a delta after a link = %d, want 2\n%s", got, body)
	}
	// The delta must follow the fragment, so the island element exists when the
	// browser hydrates it.
	if strings.Index(body, "data-gosx-manifest-delta") < strings.Index(body, "data-gosx-stream-template") {
		t.Fatalf("manifest delta precedes its fragment")
	}
}

// TestDeferredStateIslandsAreRaceFree runs concurrent requests, each with
// sibling blocks that register islands from their own goroutines. Run it with
// -race: before DeferState, the same shape raced on the request's PageState.
func TestDeferredStateIslandsAreRaceFree(t *testing.T) {
	handler := deferredIslandApp(t)
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))
			if got := len(manifestDeltaPattern.FindAllString(w.Body.String(), -1)); got != 2 {
				t.Errorf("manifest deltas = %d, want 2", got)
			}
		}()
	}
	wg.Wait()
}

func TestDeferredStateFailedBlockStreamsNoDelta(t *testing.T) {
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, "build"), 0o755)
	os.WriteFile(filepath.Join(root, "build", "bootstrap.js"), []byte("//"), 0o644)
	app := New()
	app.SetRuntimeRoot(root)
	app.Page("GET /", func(ctx *Context) gosx.Node {
		return ctx.DeferState(gosx.Text("wait"), func(state *PageState) (gosx.Node, error) {
			state.Runtime().Island(program.CounterProgram(), nil)
			panic("boom")
		})
	})
	w := httptest.NewRecorder()
	app.Build().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))
	body := w.Body.String()
	if strings.Contains(body, "data-gosx-manifest-delta") {
		t.Fatalf("failed block streamed a delta: %q", body)
	}
	if !strings.Contains(body, "data-gosx-stream-error") {
		t.Fatalf("failed block streamed no error node: %q", body)
	}
}

// A section that registers an island and leaves its markup out tells the browser
// nothing about that island.
func TestDeferredStateLeavesOutIslandsWithoutMarkup(t *testing.T) {
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, "build"), 0o755)
	os.WriteFile(filepath.Join(root, "build", "bootstrap.js"), []byte("//"), 0o644)
	app := New()
	app.SetRuntimeRoot(root)
	app.Page("GET /", func(ctx *Context) gosx.Node {
		return ctx.DeferState(gosx.Text("wait"), func(state *PageState) (gosx.Node, error) {
			state.Runtime().Island(program.CounterProgram(), map[string]any{"secret": "left-out"})
			return state.Runtime().Island(program.CounterProgram(), map[string]any{"note": "sent"}), nil
		})
	})
	w := httptest.NewRecorder()
	app.Build().ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))
	body := w.Body.String()
	if strings.Contains(body, "left-out") {
		t.Fatalf("the response names an island without markup: %s", body)
	}
	deltas := manifestDeltaPattern.FindAllStringSubmatch(body, -1)
	if len(deltas) != 1 {
		t.Fatalf("manifest deltas = %d, want 1: %s", len(deltas), body)
	}
	var delta hydrate.Manifest
	if err := json.Unmarshal([]byte(deltas[0][1]), &delta); err != nil {
		t.Fatal(err)
	}
	if len(delta.Islands) != 1 || !strings.Contains(string(delta.Islands[0].Props), "sent") {
		t.Fatalf("delta islands = %+v, want only the island that was sent", delta.Islands)
	}
}

// TestLegacyDeferredResolversShareRuntimeSafely is the audit repro. Two
// ctx.Suspense resolvers register islands through the request's own
// ctx.Runtime() from their goroutines. Run with -race: before the runtime took
// a lock, it reported a data race on PageState.runtime.
//
// What such a resolver registers cannot reach the browser, because the page
// manifest flushed with the shell. The runtime logs that once per request and
// names DeferState.
func TestLegacyDeferredResolversShareRuntimeSafely(t *testing.T) {
	var logs strings.Builder
	var logMu sync.Mutex
	log.SetOutput(writerFunc(func(p []byte) (int, error) {
		logMu.Lock()
		defer logMu.Unlock()
		return logs.Write(p)
	}))
	defer log.SetOutput(os.Stderr)

	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, "build"), 0o755)
	os.WriteFile(filepath.Join(root, "build", "bootstrap.js"), []byte("//"), 0o644)
	app := New()
	app.SetRuntimeRoot(root)
	app.Page("GET /", func(ctx *Context) gosx.Node {
		block := func() (gosx.Node, error) {
			return ctx.Runtime().Island(program.CounterProgram(), nil), nil
		}
		return gosx.El("main",
			ctx.Suspense(gosx.Text("a"), block),
			ctx.Suspense(gosx.Text("b"), block),
		)
	})
	handler := app.Build()
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/", nil))
			if got := strings.Count(w.Body.String(), `data-gosx-island=`); got != 2 {
				t.Errorf("islands in body = %d, want 2", got)
			}
		}()
	}
	wg.Wait()

	logMu.Lock()
	defer logMu.Unlock()
	if got := strings.Count(logs.String(), "ctx.DeferState or ctx.SuspenseState"); got != 8 {
		t.Fatalf("warnings = %d, want one per request (8)\n%s", got, logs.String())
	}
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(p []byte) (int, error) { return f(p) }

// TestDeferredStateLoadsWhatLateIslandsNeed is for a page whose only island is
// in a streamed section. The lite runtime cannot start it, and the scripts of
// the island are not on the page either.
func TestDeferredStateLoadsWhatLateIslandsNeed(t *testing.T) {
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "build"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "build", "bootstrap.js"), []byte("//"), 0o644); err != nil {
		t.Fatal(err)
	}
	app := New()
	app.SetRuntimeRoot(root)
	page := func(shell bool) func(*Context) gosx.Node {
		return func(ctx *Context) gosx.Node {
			ctx.SetNonce("n0nce")
			var head gosx.Node
			if shell {
				head = ctx.Runtime().Island(program.CounterProgram(), nil)
			}
			return gosx.El("main", head, ctx.DeferState(gosx.Text("wait"), func(state *PageState) (gosx.Node, error) {
				return state.Runtime().Island(program.CounterProgram(), nil), nil
			}))
		}
	}
	app.Page("GET /bare", page(false))
	app.Page("GET /shell", page(true))
	handler := app.Build()
	for path, late := range map[string]int{"/bare": 1, "/shell": 0} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path, nil))
		head, section, ok := strings.Cut(w.Body.String(), "data-gosx-stream-template")
		if !ok {
			t.Fatalf("%s streamed no section: %s", path, w.Body.String())
		}
		if !strings.Contains(head, `data-gosx-bootstrap-mode="full"`) || !strings.Contains(head, `data-gosx-script="patch"`) {
			t.Errorf("%s does not load the full runtime and patch.js: %s", path, head)
		}
		if got := strings.Count(head, `data-gosx-script="wasm-exec"`); got != 1-late {
			t.Errorf("%s loads wasm_exec.js %d times with the page, want %d", path, got, 1-late)
		}
		scripts, _, _ := strings.Cut(section, "data-gosx-manifest-delta")
		if got := strings.Count(scripts, `<script data-gosx-script="wasm-exec" src="`); got != late {
			t.Errorf("%s loads wasm_exec.js %d times before the manifest of the section, want %d: %s", path, got, late, section)
		}
		if late > 0 && !strings.Contains(scripts, `nonce="n0nce"`) {
			t.Errorf("%s: the script has no nonce: %s", path, scripts)
		}
	}
}
