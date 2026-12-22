//go:build e2e

// Real-GPU check for the mount's readiness report (FrameStats.PendingResources,
// FailedResources, CompleteFrames, FirstCompleteFrameMs and the one-shot
// "gosx:scene3d:first-complete-frame" event): a wall textured with a picture
// that the server holds back shows the white placeholder until the picture
// decodes. Each animation frame the page samples the canvas centre and the
// mount's frame meter. No frame counted complete may show the placeholder, and
// the first complete frame is the one the event announced. A second page asks for
// a picture that does not exist: the scene settles with FailedResources 1 and
// reports its first complete frame, so a page never waits forever. Run on a GPU
// Chrome, for example:
//
//	/home/draco/work/.runtime/tools/gpu/gpu-chrome.sh run -- go test -tags e2e -timeout 20m -count=3 -run TestFirstCompleteFrame ./e2e/
package e2e

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

const readinessHold = 1200 * time.Millisecond

func readinessScene(backend, texture string) scene.Props {
	yes, no := true, false
	props := scene.Props{
		Width: 320, Height: 240, Background: "#202020", AutoRotate: &no, AdaptivePostFX: &no,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 3}, FOV: 60, Near: 0.1, Far: 50},
		Environment: scene.Environment{ToneMapping: "linear", AmbientColor: "#ffffff", AmbientIntensity: 1.2},
		Graph: scene.NewGraph(
			scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 6, Height: 6, Depth: 0.2}, Material: scene.StandardMaterial{Color: "#ffffff", Texture: texture, Roughness: 1}},
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1, Direction: scene.Vector3{Z: -1}},
		),
	}
	if backend == "webgl" {
		props.ForceWebGL, props.RequireWebGL = &yes, &yes
	} else {
		props.PreferWebGPU = &yes
	}
	return props
}

// readinessServer serves the page and bundles, a red picture after readinessHold,
// and a 404 for anything under /missing/.
func readinessServer(t *testing.T, root string, page []byte) string {
	t.Helper()
	var red bytes.Buffer
	img := image.NewRGBA(image.Rect(0, 0, 64, 64))
	for y := 0; y < 64; y++ {
		for x := 0; x < 64; x++ {
			img.Set(x, y, color.RGBA{220, 20, 20, 255})
		}
	}
	if err := png.Encode(&red, img); err != nil {
		t.Fatal(err)
	}
	bundles := renderUpgradeBundles(t)
	server := httptest.NewServer(withHostCompat(t, root, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/":
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write(page)
		case r.URL.Path == "/bootstrap.js" || strings.HasPrefix(r.URL.Path, "/gosx/bootstrap-feature-") && strings.HasSuffix(r.URL.Path, ".js"):
			w.Header().Set("Content-Type", "application/javascript")
			http.ServeFile(w, r, filepath.Join(bundles, filepath.Base(r.URL.Path)))
		case r.URL.Path == "/slow.png":
			time.Sleep(readinessHold)
			w.Header().Set("Content-Type", "image/png")
			w.Header().Set("Cache-Control", "no-store")
			_, _ = w.Write(red.Bytes())
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	if e2eWindowsRelay() {
		return e2eExposeToWindows(t, server.URL)
	}
	return server.URL
}

type readinessSample struct {
	At       float64 `json:"at"`
	Complete int     `json:"complete"`
	Pending  int     `json:"pending"`
	Failed   int     `json:"failed"`
	R        int     `json:"r"`
	G        int     `json:"g"`
}

type readinessRun struct {
	Samples []readinessSample `json:"samples"`
	Events  []struct {
		At       float64 `json:"at"`
		Failed   int     `json:"failed"`
		FirstMS  float64 `json:"firstMS"`
		Complete int     `json:"complete"`
	} `json:"events"`
	First float64 `json:"first"`
}

// readinessRecorder runs before the page's own scripts. It records the event
// with the time it arrived, and after every animation-frame callback (the
// mount's own frame among them, in the same task, before the browser presents
// it) it samples the canvas centre and the mount's frame meter. A sample that
// reads black means nothing was drawn in that task and is ignored.
const readinessRecorder = `(() => {
  const run = { samples: [], events: [], first: 0 };
  window.__readiness = run;
  const dispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function(e) {
    if (e && e.type === 'gosx:scene3d:first-complete-frame') {
      const mount = document.querySelector('[data-gosx-scene3d-mounted]');
      const s = mount && mount.__gosxScene3DHandle ? mount.__gosxScene3DHandle.getFrameStats() : { completeFrames: -1 };
      run.events.push({ at: performance.now(), failed: e.detail.failedResources, firstMS: e.detail.firstCompleteFrameMs, complete: s.completeFrames });
    }
    return dispatch.call(this, e);
  };
  const probe = document.createElement('canvas'); probe.width = 1; probe.height = 1;
  const pctx = probe.getContext('2d', { willReadFrequently: true });
  const sample = () => {
    const mount = document.querySelector('[data-gosx-scene3d-mounted]');
    const canvas = mount && mount.querySelector('canvas');
    if (!canvas || !mount.__gosxScene3DHandle || run.samples.length >= 600) return;
    const s = mount.__gosxScene3DHandle.getFrameStats();
    let r = -1, g = -1;
    try { pctx.drawImage(canvas, Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1, 0, 0, 1, 1); const d = pctx.getImageData(0, 0, 1, 1).data; r = d[0]; g = d[1]; } catch (_) {}
    if (r === 0 && g === 0) return;
    run.samples.push({ at: performance.now(), complete: s.completeFrames, pending: s.pendingResources, failed: s.failedResources, r: r, g: g });
  };
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => raf((t) => { try { cb(t); } finally { sample(); } });
})();`

func runReadiness(t *testing.T, root, backend, texture string) readinessRun {
	t.Helper()
	url := readinessServer(t, root, renderUpgradePage(t, "readiness-root", 320, 240, readinessScene(backend, texture)))
	browser := renderUpgradeBrowser(t, backend, 320, 240, readinessRecorder)
	browser.navigate(t, url+"/")
	browser.waitFor(t, `document.querySelector('[data-gosx-scene3d-mounted]')?.getAttribute('data-gosx-scene3d-backend') === '`+backend+`'`, 60*time.Second, "the mount on "+backend)
	browser.waitFor(t, `window.__readiness.events.length > 0`, 40*time.Second, "the first complete frame")
	time.Sleep(700 * time.Millisecond)
	var run readinessRun
	browser.eval(t, `JSON.parse(JSON.stringify(window.__readiness))`, &run)
	if errors := browser.PageErrors(); len(errors) != 0 {
		t.Fatalf("page errors: %v", errors)
	}
	var shot []byte
	if err := chromedp.Run(browser.ctx, chromedp.Screenshot("canvas", &shot, chromedp.ByQuery)); err == nil {
		if img, err := png.Decode(bytes.NewReader(shot)); err == nil {
			c := color.RGBAModel.Convert(img.At(img.Bounds().Dx()/2, img.Bounds().Dy()/2)).(color.RGBA)
			t.Logf("screenshot centre after the event: r%d g%d b%d", c.R, c.G, c.B)
		}
	}
	for i, sample := range run.Samples {
		if i%10 == 0 || i == len(run.Samples)-1 {
			t.Logf("sample %d: t %.0f pending %d failed %d complete %d centre r%d g%d", i, sample.At, sample.Pending, sample.Failed, sample.Complete, sample.R, sample.G)
		}
	}
	return run
}

func isPlaceholder(s readinessSample) bool { return s.R > 200 && s.G > 200 } // the white 1x1 stand-in

func TestFirstCompleteFrameOnGPU(t *testing.T) {
	root := e2eRepoRoot(t)
	for _, backend := range renderUpgradeBackends() {
		t.Run(backend+"/late texture", func(t *testing.T) {
			run := runReadiness(t, root, backend, "/slow.png")
			if len(run.Events) != 1 {
				t.Fatalf("the event fired %d times, want once", len(run.Events))
			}
			sawPending, sawPlaceholder, sawPicture := false, false, false
			firstComplete := -1
			for i, s := range run.Samples {
				if s.Pending > 0 {
					sawPending = true
					if isPlaceholder(s) {
						sawPlaceholder = true
					}
				}
				if s.Complete > 0 && firstComplete < 0 {
					firstComplete = i
				}
				if s.Complete > 0 && s.R > 200 && s.G < 100 {
					sawPicture = true
				}
				if s.Complete > 0 && isPlaceholder(s) {
					t.Fatalf("frame %d is counted complete (%d) but shows the placeholder (r %d g %d)", i, s.Complete, s.R, s.G)
				}
			}
			if !sawPending || !sawPlaceholder {
				t.Fatalf("the page never showed the placeholder while pending (pending seen %v, placeholder seen %v): the check proves nothing", sawPending, sawPlaceholder)
			}
			if firstComplete < 0 || !sawPicture {
				t.Fatalf("no frame counted complete showed the picture (first complete sample %d, picture seen %v)", firstComplete, sawPicture)
			}
			// The event and the first sample that reads CompleteFrames above zero are
			// within one animation frame of each other. A software frame can take
			// much longer than 34 ms, so only a GPU run checks the time.
			gap := run.Samples[firstComplete].At - run.Events[0].At
			if gpuRunnerAvailable() && (gap < -34 || gap > 34) {
				t.Errorf("the first complete sample came %.1f ms from the event, want within one frame", gap)
			}
			if run.Events[0].FirstMS < float64(readinessHold/time.Millisecond)*0.8 {
				t.Errorf("first complete frame at %.0f ms, but the picture was held back %d ms", run.Events[0].FirstMS, readinessHold/time.Millisecond)
			}
			if run.Events[0].Failed != 0 {
				t.Errorf("failed resources %d, want 0", run.Events[0].Failed)
			}
			t.Logf("%s: first complete frame %.0f ms after mount (the picture was held %d ms); event-to-sample gap %.1f ms; %d samples", backend, run.Events[0].FirstMS, readinessHold/time.Millisecond, gap, len(run.Samples))
		})
		t.Run(backend+"/missing texture", func(t *testing.T) {
			run := runReadiness(t, root, backend, "/missing/none.png")
			if len(run.Events) != 1 {
				t.Fatalf("the event fired %d times, want once (a missing file must not hold the page)", len(run.Events))
			}
			last := run.Samples[len(run.Samples)-1]
			if last.Pending != 0 || last.Failed < 1 || last.Complete < 1 {
				t.Errorf("last sample pending %d failed %d complete %d, want 0, at least 1, at least 1", last.Pending, last.Failed, last.Complete)
			}
			if run.Events[0].Failed < 1 {
				t.Errorf("the event reports %d failed resources, want at least 1", run.Events[0].Failed)
			}
			t.Logf("%s: missing picture settled at %.0f ms with %d failed", backend, run.Events[0].FirstMS, run.Events[0].Failed)
		})
	}
}
