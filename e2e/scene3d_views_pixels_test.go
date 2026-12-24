//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"image/png"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

// fakeXRGPUBinding draws both eyes into halves of the canvas texture, with a
// depth texture, so the per-view copy and its depth write run on a real device.
const fakeXRGPUBinding = `
	(() => {
		window.XRGPUBinding = class {
			constructor(_, device) { this.device = device; }
			getPreferredColorFormat() { return navigator.gpu.getPreferredCanvasFormat(); }
			createProjectionLayer() { return {}; }
			getViewSubImage(_, view) {
				const canvas = document.querySelector("canvas");
				const w = Math.floor(canvas.width / 2), h = canvas.height;
				if (!this.depth || this.depth.width !== canvas.width || this.depth.height !== h) {
					this.depth = this.device.createTexture({ size: [canvas.width, h], format: "depth24plus", usage: GPUTextureUsage.RENDER_ATTACHMENT });
				}
				return { viewport: { x: view.eye === "left" ? 0 : w, y: 0, width: w, height: h },
					colorTexture: canvas.getContext("webgpu").getCurrentTexture(), depthStencilTexture: this.depth };
			}
		};
	})();
`

// TestScene3DViewsPixels presents a WebGPU scene.XR page against a fake device
// and checks that each eye got its own picture.
func TestScene3DViewsPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	raw, err := json.Marshal(baseLazySceneProps(t, "webgpu"))
	if err != nil {
		t.Fatal(err)
	}
	var props, xr map[string]any
	if err := json.Unmarshal(raw, &props); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(scene.Props{XR: &scene.XR{}}.RawPropsJSON(), &xr); err != nil {
		t.Fatal(err)
	}
	props["xr"] = xr["xr"]

	url := renderUpgradeServer(t, root, renderUpgradePage(t, "xr-webgpu", 640, 320, props))
	// 70 to 180 seconds on CI's machines, which draw in software.
	browser := newBrowserPage(t, e2eChromePath(t), renderUpgradeFlags("webgpu"), 640+80, 320+80, recordWGPUErrors+fakeXRDevice+fakeXRGPUBinding, 6*time.Minute)
	browser.navigate(t, url+"/")

	if err := chromedp.Run(browser.ctx, chromedp.Click(`[data-gosx-scene3d-xr-enter]`, chromedp.ByQuery)); err != nil {
		t.Fatalf("enter: %v (console=%s)", err, browser.Console())
	}
	var state string
	browser.eval(t, `(async () => {
		// The click can come before the first frame: the session then drives the
		// frames that compile the pipelines, which takes a GPU a while.
		for (const end = performance.now() + 15000; !document.querySelector("[data-gosx-scene3d-mounted]") && performance.now() < end;) await new Promise((r) => requestAnimationFrame(r));
		for (let i = 0; i < 60; i++) await new Promise((r) => requestAnimationFrame(r));
		document.querySelector("[data-gosx-scene3d-xr-enter]").style.display = "none";
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
		const mount = document.querySelector("[data-gosx-scene3d-mounted]");
		if (!mount) return "unmounted " + [...document.querySelectorAll("*")].flatMap((el) => [...el.attributes].filter((a) => /^data-gosx-scene3d.*(xr|backend|renderer|fallback|mount|error|fail|webgpu|device|lost|unmount|disposed|views)/.test(a.name)).map((a) => a.name + "=" + a.value)).join(" ");
		return [mount.getAttribute("data-gosx-scene3d-backend"), mount.getAttribute("data-gosx-scene3d-xr")].join(" ");
	})()`, &state)
	if state != "webgpu presenting" {
		t.Fatalf("state = %q (pageErrors=%v console=%s)", state, browser.PageErrors(), browser.Console())
	}
	var shot []byte
	if err := chromedp.Run(browser.ctx, chromedp.Screenshot("canvas", &shot, chromedp.ByQuery)); err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(shot))
	if err != nil {
		t.Fatal(err)
	}
	lit, differing, total := xrCompareHalves(img)
	t.Logf("lit pixels left=%d right=%d, differing=%d of %d per eye", lit[0], lit[1], differing, total)
	if lit[0] < total/25 || lit[1] < total/25 {
		t.Fatalf("an eye is blank: lit=%v of %d", lit, total)
	}
	if differing < total/50 {
		t.Fatalf("the two views are the same: %d of %d pixels differ", differing, total)
	}
	var errs []string
	browser.eval(t, `window.__wgpuErrors || []`, &errs)
	if len(errs) > 0 || len(browser.PageErrors()) > 0 {
		t.Fatalf("validation=%v pageErrors=%v", errs, browser.PageErrors())
	}
}
