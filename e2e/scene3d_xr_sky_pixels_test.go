//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"image"
	"image/png"
	"math"
	"testing"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

// brightestRow is the row, as a fraction of the height, where the middle column
// of one half of img is brightest.
func brightestRow(img image.Image, half int) float64 {
	b := img.Bounds()
	x := b.Min.X + b.Dx()/4 + half*b.Dx()/2
	first, last, best := 0, 0, -1.0
	for y := b.Min.Y; y < b.Max.Y; y++ {
		switch l := lumaAt(img, x, y); {
		case l > best+0.5:
			best, first, last = l, y, y
		case l > best-0.5:
			last = y
		}
	}
	return (float64(first+last)/2 - float64(b.Min.Y)) / float64(b.Dy())
}

// TestScene3DXRSkyPixels looks level at a gradient sky with off-center eyes on a
// square canvas. The horizon must sit where each eye's projection puts it. A
// browser without XRGPUBinding must present its WebGPU page through WebGL2.
func TestScene3DXRSkyPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	const size, offsetY = 640, -0.3
	for _, c := range []struct{ name, backend, renderer, extra string }{
		{"webgl2", "webgl", "webgl", ""},
		{"webgpu", "webgpu", "webgpu", fakeXRGPUBinding},
		{"webgpu-page-without-binding", "webgpu", "webgl", "delete window.XRGPUBinding;"},
	} {
		t.Run(c.name, func(t *testing.T) {
			sky := scene.Props{Width: size, Height: size, Responsive: scene.Bool(false), MaxDevicePixelRatio: 1, Controls: "none",
				Camera:      scene.PerspectiveCamera{Position: scene.Vec3(0, 1, 4), FOV: 60, Near: 0.1, Far: 100},
				Environment: scene.Environment{Sky: &scene.Sky{Mode: "gradient", TopColor: "#000000", HorizonColor: "#ffffff", BottomColor: "#000000"}},
				XR:          &scene.XR{}}
			var props map[string]any
			if err := json.Unmarshal(sky.RawPropsJSON(), &props); err != nil {
				t.Fatal(err)
			}
			if c.backend == "webgl" {
				props["forceWebGL"] = true
			} else {
				props["preferWebGPU"] = true
			}
			url := renderUpgradeServer(t, root, renderUpgradePage(t, "xr-sky-"+c.name, size, size, props))
			init := recordWGPUErrors + fakeXRDevice + c.extra + "window.__xrOffset = [0.25, -0.3];"
			browser := renderUpgradeBrowser(t, c.backend, size, size, init)
			browser.navigate(t, url+"/")
			if err := chromedp.Run(browser.ctx, chromedp.Click(`[data-gosx-scene3d-xr-enter]`, chromedp.ByQuery)); err != nil {
				t.Fatalf("enter: %v (console=%s)", err, browser.Console())
			}
			var state string
			browser.eval(t, `(async () => {
				for (const end = performance.now() + 15000; !document.querySelector("[data-gosx-scene3d-mounted]") && performance.now() < end;) await new Promise((r) => requestAnimationFrame(r));
				for (let i = 0; i < 60; i++) await new Promise((r) => requestAnimationFrame(r));
				document.querySelector("[data-gosx-scene3d-xr-enter]").style.display = "none";
				await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
				const mount = document.querySelector("[data-gosx-scene3d-mounted]");
				return mount ? mount.getAttribute("data-gosx-scene3d-renderer") + " " + mount.getAttribute("data-gosx-scene3d-xr") : "unmounted";
			})()`, &state)
			if want := c.renderer + " presenting"; state != want {
				t.Fatalf("state = %q, want %q (pageErrors=%v console=%s)", state, want, browser.PageErrors(), browser.Console())
			}
			var shot []byte
			if err := chromedp.Run(browser.ctx, chromedp.Screenshot("canvas", &shot, chromedp.ByQuery)); err != nil {
				t.Fatal(err)
			}
			img, err := png.Decode(bytes.NewReader(shot))
			if err != nil {
				t.Fatal(err)
			}
			// A level ray meets this projection at clip y = -offsetY.
			want := (1 + offsetY) / 2
			for half := range 2 {
				if row := brightestRow(img, half); math.Abs(row-want) > 0.03 {
					t.Errorf("eye %d: horizon at %.3f of the height, want %.3f", half, row, want)
				}
			}
			var errs []string
			browser.eval(t, `window.__wgpuErrors || []`, &errs)
			if len(errs) > 0 || len(browser.PageErrors()) > 0 {
				t.Errorf("validation=%v pageErrors=%v", errs, browser.PageErrors())
			}
		})
	}
}
