//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/runtimebundle"
	"m31labs.dev/gosx/island"
)

var (
	lit2DRuntimeOnce sync.Once
	lit2DRuntime     runtimebundle.CachedRuntime
	lit2DRuntimeErr  error
)

// The lit2d chunk is build-only: nothing in client/js holds it. Compile the
// runtime the way the gosx CLI does and serve the chunk from that build.
func lit2DCompiledRuntime(t *testing.T, root string) string {
	t.Helper()
	lit2DRuntimeOnce.Do(func() {
		lit2DRuntime, lit2DRuntimeErr = runtimebundle.CompileCached(root, filepath.Join(os.TempDir(), "gosx-e2e-runtime-cache"))
	})
	if lit2DRuntimeErr != nil {
		t.Fatalf("compile runtime: %v", lit2DRuntimeErr)
	}
	return filepath.Join(lit2DRuntime.Root, "client/js")
}

// Run both required backends on Mac Chrome. Select just one with
// GOSX_LIT2D_BACKEND=webgpu or webgl2; an unavailable requested backend fails.
//
// GOWORK=off go test -tags e2e -run '^TestLit2D(PresentRoundTrip|PassRowOrder)$' -count=1 -timeout=10m ./e2e/
func lit2DBackends(t *testing.T) []string {
	t.Helper()
	if backend := os.Getenv("GOSX_LIT2D_BACKEND"); backend != "" {
		if backend != "webgpu" && backend != "webgl2" {
			t.Fatalf("invalid GOSX_LIT2D_BACKEND %q", backend)
		}
		return []string{backend}
	}
	return []string{"webgpu", "webgl2"}
}

func lit2DPage(t *testing.T, backend string) *browserPage {
	t.Helper()
	root := e2eRepoRoot(t)
	renderer := island.NewRenderer("lit2d")
	node := renderer.RenderEngine(engine.LitSurface("Lit2DFixture", 37, 19, engine.WithLitBackend(backend)), gosx.Text("A GPU is required"))
	manifest, err := json.Marshal(renderer.Manifest())
	if err != nil {
		t.Fatal(err)
	}
	page := fmt.Sprintf(`<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}#gosx-lit-Lit2DFixture{width:37px;height:19px}</style></head><body>%s<script type="application/json" id="gosx-manifest">%s</script><script src="/host-compat.js"></script><script src="/gosx/bootstrap-runtime.js" data-gosx-script="bootstrap"></script><script>window.__gosx_register_engine_factory('Lit2DFixture',ctx=>{window.__lit2d=ctx.runtime.frame();return {dispose(){}}});</script></body></html>`, gosx.RenderHTML(node), manifest)
	compiled := lit2DCompiledRuntime(t, root)
	server := httptest.NewServer(withHostCompat(root, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" {
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte(page))
			return
		}
		if strings.HasPrefix(r.URL.Path, "/gosx/bootstrap") && strings.HasSuffix(r.URL.Path, ".js") {
			name := filepath.Base(r.URL.Path)
			dir := filepath.Join(root, "client/js")
			if name == "bootstrap-feature-lit2d.js" {
				dir = compiled
			}
			http.ServeFile(w, r, filepath.Join(dir, name))
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(server.Close)
	url := server.URL
	if e2eWindowsRelay() {
		url = e2eExposeToWindows(t, server.URL)
	}
	flags := map[string]any{"force-device-scale-factor": "1"}
	if backend == "webgl2" {
		flags["disable-features"] = "WebGPU"
	} else {
		flags["enable-unsafe-webgpu"] = true
	}
	browser := newBrowserPage(t, e2eChromePath(t), flags, 320, 240, "", 150*time.Second)
	// A connected Mac Chrome may already be running on a Retina display and
	// cannot receive launch flags. Pin the test's actual device pixel ratio.
	if err := chromedp.Run(browser.ctx, emulation.SetDeviceMetricsOverride(320, 240, 1, false)); err != nil {
		t.Fatal(err)
	}
	browser.navigate(t, url+"/")
	browser.waitFor(t, `!!window.__lit2d`, 60*time.Second, "the lit2d engine surface")
	var selected string
	browser.eval(t, `window.__lit2d.facts.backend`, &selected)
	if selected != backend {
		t.Fatalf("requested %s, mounted %s (fallback would hide a failure)", backend, selected)
	}
	return browser
}

func lit2DPattern() []int {
	pattern := make([]int, 37*19*4)
	for y := 0; y < 19; y++ {
		for x := 0; x < 37; x++ {
			at := (y*37 + x) * 4
			pattern[at], pattern[at+1], pattern[at+2], pattern[at+3] = (x*17+y*3)%256, (y*29+x*7)%256, (x*11+y*13)%256, 255
		}
	}
	return pattern
}

func TestLit2DPresentRoundTrip(t *testing.T) {
	for _, backend := range lit2DBackends(t) {
		t.Run(backend, func(t *testing.T) {
			browser := lit2DPage(t, backend)
			pattern := lit2DPattern()
			encoded, _ := json.Marshal(pattern)
			var actual []int
			browser.eval(t, `(async()=>{const h=window.__lit2d;await h.upload(Uint8Array.from(`+string(encoded)+`));await h.present();if(h.canvas.width!==37||h.canvas.height!==19)throw new Error('test requires 1x presentation');const d=window.__gosx_lit2d_debug;const ids=d.surfaces();if(ids.length!==1)throw new Error('expected one debug surface');return d.capture(ids[0])})()`, &actual)
			if !slices.Equal(actual, pattern) {
				t.Fatalf("%s present round trip differs: got %d bytes, want %d", backend, len(actual), len(pattern))
			}
			t.Logf("%s present: %d bytes equal at 1x", backend, len(actual))
		})
	}
}

func TestLit2DPassRowOrder(t *testing.T) {
	for _, backend := range lit2DBackends(t) {
		t.Run(backend, func(t *testing.T) {
			browser := lit2DPage(t, backend)
			// Top, middle and bottom points distinguish a vertical flip from a
			// half-texel shift or an accidental double flip. Neither pass uploads.
			for _, point := range [][2]int{{3, 0}, {11, 7}, {29, 18}} {
				x, y := point[0], point[1]
				var actual []int
				browser.eval(t, fmt.Sprintf(`(async()=>{const h=window.__lit2d;for(const name of ['marker-a','marker-b'])h.targets.allocate(name,{width:37,height:19,format:'rgba8unorm'});await h.pass(h.materials.marker,'marker-a',{}, {marker:[%d,%d],ink:[1,0,1,1]});await h.pass(h.materials.copy,'marker-b',{image:'marker-a'});return Array.from(await h.capture('marker-b'))})()`, x, y), &actual)
				want := make([]int, 37*19*4)
				at := (y*37 + x) * 4
				want[at], want[at+2], want[at+3] = 255, 255, 255
				if !slices.Equal(actual, want) {
					t.Fatalf("%s marker (%d,%d) changed coordinate or bytes across two screen passes", backend, x, y)
				}
				// Carry the rendered texture through present as well, covering both
				// WebGL2 vertex variants and canvas readback's top-first conversion.
				browser.eval(t, `(async()=>{const h=window.__lit2d;await h.present('marker-b');return Array.from(await h.capture())})()`, &actual)
				if !slices.Equal(actual, want) {
					t.Fatalf("%s marker (%d,%d) changed through present", backend, x, y)
				}
				t.Logf("%s marker (%d,%d): %d bytes equal across two passes and present", backend, x, y, len(want))
			}
		})
	}
}
