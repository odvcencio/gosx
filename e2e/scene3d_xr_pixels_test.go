//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"image"
	"image/png"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

// fakeXRDevice stands in for a headset: two eyes 0.6 m apart, so the views
// differ visibly, drawn into the left and right halves of the canvas.
const fakeXRDevice = `
	(() => {
		const identityAt = (x) => [1,0,0,0, 0,1,0,0, 0,0,1,0, x,0,0,1];
		const listeners = new Map();
		let aim = identityAt(0);
		const frame = {
			getViewerPose() {
				const canvas = document.querySelector("canvas");
				const aspect = canvas.width / 2 / canvas.height, f = 1 / Math.tan(30 * Math.PI / 180);
				// window.__xrOffset makes the eyes off-center, mirrored sideways as a headset's are.
				const off = window.__xrOffset || [0, 0];
				return { views: ["left", "right"].map((eye, i) => ({ eye,
					projectionMatrix: [f / aspect,0,0,0, 0,f,0,0, i ? off[0] : -off[0], off[1],-1.002,-1, 0,0,-0.2,0],
					transform: { inverse: { matrix: identityAt(i ? -0.3 : 0.3) } } })) };
			},
			getPose: () => ({ transform: { matrix: aim } }),
		};
		const session = {
			inputSources: [],
			addEventListener(type, fn) { (listeners.get(type) || listeners.set(type, new Set()).get(type)).add(fn); },
			removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
			emit(type, event) { for (const fn of listeners.get(type) || []) fn(event || {}); },
			updateRenderState() {},
			requestReferenceSpace: async () => ({}),
			requestAnimationFrame: (fn) => requestAnimationFrame((t) => fn(t, frame)),
			cancelAnimationFrame: (id) => cancelAnimationFrame(id),
			async end() { this.emit("end"); },
		};
		Object.defineProperty(navigator, "xr", { configurable: true, value: { isSessionSupported: async () => true, requestSession: async () => session } });
		WebGL2RenderingContext.prototype.makeXRCompatible = async () => {};
		window.XRWebGLLayer = class {
			constructor(_, gl) { this.gl = gl; this.framebuffer = null; }
			getViewport(view) {
				const w = Math.floor(this.gl.drawingBufferWidth / 2);
				return { x: view.eye === "left" ? 0 : w, y: 0, width: w, height: this.gl.drawingBufferHeight };
			}
		};
		window.__picked = [];
		document.addEventListener("gosx:engine:scene-interaction", (e) => { if (e.detail.detail.type === "select") window.__picked.push(JSON.stringify(e.detail.detail)); });
		window.__xrSelect = (x, y, z) => {
			const n = Math.hypot(x, y, z);
			aim = identityAt(0); aim[8] = -x / n; aim[9] = -y / n; aim[10] = -z / n;
			const event = { inputSource: { targetRaySpace: {}, targetRayMode: "tracked-pointer" }, frame };
			for (const type of ["selectstart", "select", "selectend"]) session.emit(type, event);
		};
	})();
`

// TestScene3DXRStereoPixels runs a scene.XR page in Chrome against a fake XR
// device. No headset is involved.
func TestScene3DXRStereoPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	raw, err := json.Marshal(baseLazySceneProps(t, "webgl"))
	if err != nil {
		t.Fatal(err)
	}
	var props map[string]any
	if err := json.Unmarshal(raw, &props); err != nil {
		t.Fatal(err)
	}
	var xr map[string]any
	if err := json.Unmarshal(scene.Props{XR: &scene.XR{}}.RawPropsJSON(), &xr); err != nil {
		t.Fatal(err)
	}
	props["xr"] = xr["xr"]
	props["pickSignalNamespace"] = "$scene.pick"

	url := renderUpgradeServer(t, root, renderUpgradePage(t, "xr-webgl", 640, 320, props))
	browser := renderUpgradeBrowser(t, "webgl", 640, 320, fakeXRDevice)
	browser.navigate(t, url+"/")
	assertCanvasPixelsRendered(t, browser, "webgl", "before the session")

	const button = `[data-gosx-scene3d-xr-enter]`
	if err := chromedp.Run(browser.ctx, chromedp.Click(button, chromedp.ByQuery)); err != nil {
		t.Fatalf("enter: %v (console=%s)", err, browser.Console())
	}
	var state string
	browser.eval(t, `(async () => {
		for (let i = 0; i < 40; i++) await new Promise((r) => requestAnimationFrame(r));
		document.querySelector("[data-gosx-scene3d-xr-enter]").style.display = "none";
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
		const mount = document.querySelector("[data-gosx-scene3d-mounted]");
		return [mount.getAttribute("data-gosx-scene3d-xr"), mount.getAttribute("data-gosx-scene3d-render-loop-reason")].join(" ");
	})()`, &state)
	if state != "presenting frame-driver" {
		t.Fatalf("session state = %q (pageErrors=%v console=%s)", state, browser.PageErrors(), browser.Console())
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

	// The head stands at the camera (0, 0.7, 5.5); aim at the sphere.
	var picked []string
	browser.eval(t, `window.__xrSelect(-0.75, -0.45, -5.5), window.__picked`, &picked)
	deadline := time.Now().Add(10 * time.Second)
	for len(picked) == 0 && time.Now().Before(deadline) {
		time.Sleep(100 * time.Millisecond)
		browser.eval(t, `window.__picked`, &picked)
	}
	if len(picked) == 0 || !bytes.Contains([]byte(picked[0]), []byte("opaque-hero")) {
		t.Fatalf("select picked %v, want opaque-hero", picked)
	}
	if errs := browser.PageErrors(); len(errs) > 0 {
		t.Fatalf("page errors: %v", errs)
	}
}

// xrCompareHalves counts lit pixels in each half and the pixels that differ
// between the same position in the two.
func xrCompareHalves(img image.Image) (lit [2]int, differing, total int) {
	b := img.Bounds()
	half := b.Dx() / 2
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := 0; x < half; x++ {
			total++
			left, right := lumaAt(img, b.Min.X+x, y), lumaAt(img, b.Min.X+half+x, y)
			if left > 12 {
				lit[0]++
			}
			if right > 12 {
				lit[1]++
			}
			if left-right > 8 || right-left > 8 {
				differing++
			}
		}
	}
	return lit, differing, total
}
