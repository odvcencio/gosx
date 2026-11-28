//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

type crowdFigureCase struct {
	figure scene.CrowdFigure
	shade  float64
}

func (c crowdFigureCase) name() string {
	figure := string(c.figure)
	if figure == "" {
		figure = "box"
	}
	return fmt.Sprintf("%s-shade%02d", figure, int(math.Round(c.shade*100)))
}

// crowdFigureViews are the three views the figure is judged from: a close
// camera on the field that puts the fans of the stands at about 25 to 55 px, the
// same position at twice the zoom, and the broadcast view.
var crowdFigureViews = []crowdView{
	{"close", scene.PerspectiveCamera{Position: scene.Vector3{Y: 6, Z: 14}, Rotation: scene.Euler{X: 0.1, Y: math.Pi}, FOV: 50, Near: 0.3, Far: 600}},
	{"close-2x", scene.PerspectiveCamera{Position: scene.Vector3{Y: 6, Z: 14}, Rotation: scene.Euler{X: 0.1, Y: math.Pi}, FOV: 26, Near: 0.3, Far: 600}},
	{"wide", scene.PerspectiveCamera{Position: scene.Vector3{Y: 46, Z: 118}, Rotation: scene.Euler{X: -0.34}, FOV: 50, Near: 0.5, Far: 600}},
}

func crowdFigureProps(backend string, c crowdFigureCase, fill float64) scene.Props {
	props := crowdStadiumProps(backend, true)
	bowl := props.Environment.Crowds[0]
	bowl.Figure, bowl.ShadeVariation, bowl.Fill = c.figure, c.shade, fill
	props.Environment.Crowds = []scene.Crowd{bowl}
	return props
}

// crowdFigurePage opens a page whose viewport is the size asked for at a device
// pixel ratio of 1, so the screenshot is the canvas at its own size (a GPU
// runner's default window is smaller than the canvas, and the picture would be
// scaled down).
func crowdFigurePage(t *testing.T, chrome string, flags map[string]any, width, height int) *browserPage {
	t.Helper()
	browser := newBrowserPage(t, chrome, flags, width, height, ``, 240*time.Second)
	if err := chromedp.Run(browser.ctx, chromedp.EmulateViewport(int64(width), int64(height))); err != nil {
		t.Fatal(err)
	}
	return browser
}

// crowdFigureTimingJS samples the renderer's GPU frame time every third frame
// for ms milliseconds (the shared measurement samples every tenth, which gives
// a few dozen samples; a 0.15 ms difference needs hundreds) together with the
// crowd pass's main-thread time.
const crowdFigureTimingJS = `(async (ms) => {
  const api = window.__gosx_scene3d_crowd_api;
  const gpu = [], submit = [], cpu = [];
  let frame = 0, source = "", status = "", fans = "", tiers = "";
  const mount = document.getElementById("crowd-root");
  await new Promise((resolve) => {
    const end = performance.now() + ms;
    function tick(now) {
      frame++;
      if (api && api.stats) cpu.push(api.stats.cpuMs);
      if (frame % 3 === 0 && window.__gosx_scene3d_debug) {
        try {
          const t = window.__gosx_scene3d_debug.inspect("crowd-root").frameTiming || {};
          source = t.source || source; status = t.status || status;
          if (typeof t.gpuMS === "number") gpu.push(t.gpuMS);
          if (typeof t.cpuSubmitMS === "number") submit.push(t.cpuSubmitMS);
        } catch (_) {}
      }
      if (now < end) requestAnimationFrame(tick); else resolve();
    }
    requestAnimationFrame(tick);
  });
  fans = mount.getAttribute("data-gosx-scene3d-crowd-fans") || ""; tiers = mount.getAttribute("data-gosx-scene3d-crowd-tiers") || "";
  const mean = (list) => list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0;
  return { fans, tiers, source, status, gpu, submit, crowdCPU: mean(cpu), error: mount.getAttribute("data-gosx-scene3d-crowd-error") || "" };
})`

type crowdFigureTiming struct {
	Fans, Tiers, Source, Status string
	GPU, Submit                 []float64
	CrowdCPU                    float64
	Error                       string
}

func crowdFigureReady(backend string) string {
	return `(() => { const m = document.getElementById("crowd-root"); return !!m && m.getAttribute("data-gosx-scene3d-backend") === "` + backend + `" && m.getAttribute("data-gosx-scene3d-crowd") === "ready" })()`
}

// TestCrowdFigurePictures saves the stand through both renderers, box beside
// person, with shade variation 0 and 0.25, from the three views. GOSX_CROWD_FIGURE_SHOTS
// names the folder for the PNG files; without it the test only checks that each
// frame draws.
//
//	mac-gpu-run <worktree> go test -tags e2e -run CrowdFigurePictures -timeout 30m ./e2e
func TestCrowdFigurePictures(t *testing.T) {
	if !gpuRunnerAvailable() {
		t.Skip("needs a real GPU: use gpu-chrome.sh run -- or mac-gpu-run")
	}
	chrome := e2eChromePath(t)
	root := e2eRepoRoot(t)
	bootstrap, err := os.ReadFile(filepath.Join(root, "client/js/bootstrap.js"))
	if err != nil {
		t.Fatal(err)
	}
	dir := os.Getenv("GOSX_CROWD_FIGURE_SHOTS")
	if dir != "" {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	cases := []crowdFigureCase{{"box", 0}, {"person", 0}, {"box", 0.25}, {"person", 0.25}}
	for _, backend := range []string{"webgpu", "webgl"} {
		for _, view := range crowdFigureViews {
			for _, c := range cases {
				label := backend + "/" + view.name + "/" + c.name()
				t.Run(label, func(t *testing.T) {
					props := crowdFigureProps(backend, c, 1)
					props.Camera = view.camera
					url := crowdServe(t, root, bootstrap, props)
					browser := crowdFigurePage(t, chrome, map[string]any{"enable-unsafe-webgpu": true}, 1300, 760)
					browser.navigate(t, url+"/")
					if !browser.pollFor(crowdFigureReady(backend), 90*time.Second) {
						t.Fatalf("%s did not become ready\nConsole:\n%s", label, browser.Console())
					}
					time.Sleep(2500 * time.Millisecond)
					img := crowdShot(t, browser)
					var tiers string
					browser.eval(t, `document.getElementById("crowd-root").getAttribute("data-gosx-scene3d-crowd-tiers") || ""`, &tiers)
					t.Logf("%s tiers %s, image %v", label, tiers, img.Bounds().Size())
					if errs := browser.PageErrors(); len(errs) != 0 {
						t.Fatalf("page errors: %v", errs)
					}
					if dir == "" {
						return
					}
					file, err := os.Create(filepath.Join(dir, backend+"-"+view.name+"-"+c.name()+".png"))
					if err != nil {
						t.Fatal(err)
					}
					defer file.Close()
					if err := png.Encode(file, img); err != nil {
						t.Fatal(err)
					}
				})
			}
		}
	}
}

func median(v []float64) float64 {
	if len(v) == 0 {
		return math.NaN()
	}
	s := append([]float64(nil), v...)
	sort.Float64s(s)
	return s[len(s)/2]
}

// TestCrowdFigureCost measures a crowd of about 10,000 at 1920x1080, box against
// person, five alternating runs per renderer, and fails when the person
// figure's median GPU frame time is more than 0.15 ms above the box's on
// a renderer that reports GPU frame times (WebGL timer queries; WebGPU
// timestamps where the adapter gives them).
// GOSX_CROWD_FIGURE_REPORT names a JSON file for the runs.
//
//	mac-gpu-run <worktree> go test -tags e2e -run CrowdFigureCost -timeout 40m ./e2e
func TestCrowdFigureCost(t *testing.T) {
	if !gpuRunnerAvailable() {
		t.Skip("needs a real GPU: use gpu-chrome.sh run -- or mac-gpu-run")
	}
	chrome := e2eChromePath(t)
	root := e2eRepoRoot(t)
	bootstrap, err := os.ReadFile(filepath.Join(root, "client/js/bootstrap.js"))
	if err != nil {
		t.Fatal(err)
	}
	report := map[string]map[string][]crowdFigureTiming{}
	for _, backend := range []string{"webgpu", "webgl"} {
		report[backend] = map[string][]crowdFigureTiming{}
		for run := 0; run < 5; run++ {
			for _, c := range []crowdFigureCase{{"box", 0}, {"person", 0}} {
				t.Run(fmt.Sprintf("%s/%s/run%d", backend, c.name(), run), func(t *testing.T) {
					props := crowdFigureProps(backend, c, 10000.0/29760)
					props.Width, props.Height = 1920, 1080
					props.Camera = crowdFigureViews[0].camera
					url := crowdServe(t, root, bootstrap, props)
					browser := crowdFigurePage(t, chrome, map[string]any{"enable-unsafe-webgpu": true, "disable-gpu-vsync": true, "disable-frame-rate-limit": true}, 1940, 1100)
					browser.navigate(t, url+"/")
					if !browser.pollFor(crowdFigureReady(backend), 90*time.Second) {
						t.Fatalf("did not become ready\nConsole:\n%s", browser.Console())
					}
					time.Sleep(2500 * time.Millisecond)
					var times crowdFigureTiming
					browser.eval(t, crowdFigureTimingJS+`(15000)`, &times)
					if times.Error != "" {
						t.Fatalf("crowd error %q", times.Error)
					}
					report[backend][c.name()] = append(report[backend][c.name()], times)
					t.Logf("fans %s tiers %s source %s status %s: %d GPU samples, p50 %.3f ms; submit p50 %.3f ms; crowd pass %.3f ms", times.Fans, times.Tiers, times.Source, times.Status, len(times.GPU), median(times.GPU), median(times.Submit), times.CrowdCPU)
				})
			}
		}
	}
	if out := os.Getenv("GOSX_CROWD_FIGURE_REPORT"); out != "" {
		data, _ := json.MarshalIndent(report, "", "  ")
		_ = os.WriteFile(out, data, 0o644)
	}
	for backend, runs := range report {
		var gpuDiff, submitDiff []float64
		for i := range runs["box-shade00"] {
			box, person := runs["box-shade00"][i], runs["person-shade00"][i]
			gpuDiff = append(gpuDiff, median(person.GPU)-median(box.GPU))
			submitDiff = append(submitDiff, median(person.Submit)-median(box.Submit))
		}
		t.Logf("%s: person minus box, per run: GPU frame time p50 %v ms, submit time p50 %v ms", backend, gpuDiff, submitDiff)
		if d := median(gpuDiff); math.IsNaN(d) {
			// Some adapters give no frame timestamps (Apple's WebGPU leaves the
			// timing pending); there is nothing to compare on those.
			t.Logf("%s: the renderer gave no GPU frame times, so the cost is not compared", backend)
		} else if d > 0.15 {
			t.Errorf("%s: the person figure costs %.3f ms more GPU time at p50 than the box figure (limit 0.15)", backend, d)
		}
	}
}

// crowdStandStats is the number of stand pixels (neither the dark background
// nor the field) in the rows above the field, and their mean colour.
func crowdStandStats(img image.Image, rows int) (n int, mean [3]float64) {
	b := img.Bounds()
	var sum [3]float64
	for y := b.Min.Y; y < b.Min.Y+rows; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			r, g, bl, _ := img.At(x, y).RGBA()
			if r>>8 < 40 && g>>8 < 45 && bl>>8 < 60 {
				continue
			}
			n++
			sum[0] += float64(r >> 8)
			sum[1] += float64(g >> 8)
			sum[2] += float64(bl >> 8)
		}
	}
	for k := range mean {
		mean[k] = sum[k] / math.Max(1, float64(n))
	}
	return n, mean
}

// TestCrowdFigureTiersMatch draws one view twice with every fan forced to the
// low figure, then to the impostor, and compares what the stands cover and
// their mean colour: the switch at the level-of-detail threshold must not
// change the look of a crowd by more than 10 per cent. The box figure is
// logged beside the person figure for reference.
//
//	mac-gpu-run --host george --capture <worktree> go test -tags e2e -run CrowdFigureTiersMatch ./e2e
func TestCrowdFigureTiersMatch(t *testing.T) {
	if !gpuRunnerAvailable() {
		t.Skip("needs a real GPU: use gpu-chrome.sh run -- or mac-gpu-run")
	}
	chrome := e2eChromePath(t)
	root := e2eRepoRoot(t)
	bootstrap, err := os.ReadFile(filepath.Join(root, "client/js/bootstrap.js"))
	if err != nil {
		t.Fatal(err)
	}
	type result struct {
		n    int
		mean [3]float64
	}
	for _, backend := range []string{"webgpu", "webgl"} {
		for _, figure := range []scene.CrowdFigure{scene.CrowdFigureBox, scene.CrowdFigurePerson} {
			got := map[string]result{}
			for _, tier := range []string{"low", "impostor"} {
				t.Run(fmt.Sprintf("%s/%s/%s", backend, figure, tier), func(t *testing.T) {
					props := crowdFigureProps(backend, crowdFigureCase{figure, 0}, 1)
					props.Camera = crowdFigureViews[0].camera
					bowl := props.Environment.Crowds[0]
					// FullPixels above any size keeps the full figure out; a LowPixels
					// above any size (it clamps to FullPixels) makes every fan an impostor.
					bowl.LOD = scene.CrowdLOD{FullPixels: 100000, LowPixels: 1}
					if tier == "impostor" {
						bowl.LOD.LowPixels = 100000
					}
					props.Environment.Crowds = []scene.Crowd{bowl}
					url := crowdServe(t, root, bootstrap, props)
					browser := crowdFigurePage(t, chrome, map[string]any{"enable-unsafe-webgpu": true}, 1300, 760)
					browser.navigate(t, url+"/")
					if !browser.pollFor(crowdFigureReady(backend), 90*time.Second) {
						t.Fatalf("not ready\nConsole:\n%s", browser.Console())
					}
					time.Sleep(2500 * time.Millisecond)
					var tiers string
					browser.eval(t, `document.getElementById("crowd-root").getAttribute("data-gosx-scene3d-crowd-tiers") || ""`, &tiers)
					img := crowdShot(t, browser)
					n, mean := crowdStandStats(img, 620)
					got[tier] = result{n, mean}
					t.Logf("tiers %s: %d stand pixels, mean colour %.1f %.1f %.1f", tiers, n, mean[0], mean[1], mean[2])
				})
			}
			low, imp := got["low"], got["impostor"]
			if low.n == 0 || imp.n == 0 {
				continue
			}
			area := math.Abs(float64(low.n-imp.n)) / float64(low.n)
			worst := 0.0
			for k := range low.mean {
				worst = math.Max(worst, math.Abs(low.mean[k]-imp.mean[k])/low.mean[k])
			}
			t.Logf("%s %s: covered area differs by %.1f%%, mean colour by up to %.1f%%", backend, figure, area*100, worst*100)
			if figure == scene.CrowdFigurePerson && (area > 0.10 || worst > 0.10) {
				t.Errorf("%s: the person figure's low tier and impostor differ by %.1f%% in area and %.1f%% in colour (limit 10%%)", backend, area*100, worst*100)
			}
		}
	}
}
