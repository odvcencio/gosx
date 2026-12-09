//go:build e2e

// The static shadow layer on a real GPU, on both browser renderers, against the native oracle.
//
// A cube 6 wide sits far up the light's path, so far that the directional cascades (fitted to the camera's view and
// limited to shadowDistance 40) do not reach it. Marked StaticShadow, it still shades the floor. Four frames of one
// top-down floor view, with the same light:
//
//	static   the far cube, StaticShadow set
//	control  the far cube, no flag: the cascades miss it, so the floor stays lit
//	near     a cube along the same light ray but near enough for the cascades, no flag (kept for the native oracle)
//	empty    no cube
//
// Checks, per backend:
//
//   - static differs from control and from empty over at least 10% of the frame (measured 19.9%) (the layer draws a shadow);
//   - control matches empty: the cascades alone leave the floor lit (the scenario tests the layer, not the cascades);
//   - the shadow's bounding box lands within 2 px of the analytic (measured within 0.4 px) footprint of the cube (the near frame is not the reference:
//     a cascade clips that caster's shadow, which is the gap the layer closes);
//   - the mount reports one static-shadow pass for the static frame and none for the others;
//   - the shadow mask matches the native oracle (scene/preview, the headless rasterizer) with an IoU of at least 0.95 (measured 0.984 on both backends).
//
// Run on a GPU runner:
//
//	/home/draco/work/.runtime/tools/gpu/gpu-chrome.sh run --lock-timeout 3600 -- env GOSX_WATER_E2E_REQUIRE_WEBGPU=1 GOWORK=off go test -tags e2e -run TestStaticShadow -timeout 30m ./e2e
package e2e

import (
	"bytes"
	"encoding/json"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"

	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/preview"
)

const staticShadowW, staticShadowH = 480, 300

type staticShadowCase struct {
	name   string
	caster *scene.Vector3 // nil: no cube
	static bool
}

// The light travels (0.6, -0.8, 0), so a point at height y shades the floor at x - 0.75*y.
func staticShadowCases() []staticShadowCase {
	far, near := scene.Vec3(-75, 100, 0), scene.Vec3(-22.5, 30, 0)
	return []staticShadowCase{{"static", &far, true}, {"control", &far, false}, {"near", &near, false}, {"empty", nil, false}}
}

func staticShadowProps(c staticShadowCase) scene.Props {
	no := false
	nodes := []scene.Node{
		scene.DirectionalLight{ID: "key", Color: "#ffffff", Intensity: 0.6, Direction: scene.Vec3(0.6, -0.8, 0), CastShadow: true,
			ShadowSize: 1024, ShadowCascades: 2, ShadowDistance: 40, ShadowBias: 0.0012},
		scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 40, Height: 0.2, Depth: 40}, Position: scene.Vec3(0, -0.1, 0), Material: scene.StandardMaterial{Color: "#d8d4c8", Roughness: 1}, ReceiveShadow: true},
	}
	if c.caster != nil {
		nodes = append(nodes, scene.Mesh{ID: "bowl", Geometry: scene.BoxGeometry{Width: 6, Height: 6, Depth: 6}, Position: *c.caster,
			Material: scene.StandardMaterial{Color: "#b0552f", Roughness: 0.8}, CastShadow: true, StaticShadow: c.static})
	}
	return scene.Props{
		Width: staticShadowW, Height: staticShadowH, Background: "#f0ede6", AutoRotate: &no, Responsive: &no, DragToRotate: &no, AdaptiveQuality: &no,
		MaxDevicePixelRatio: 1,
		Environment:         scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.2, ToneMapping: "linear"},
		Camera:              scene.PerspectiveCamera{Position: scene.Vec3(0, 15, 0.001), Rotation: scene.Euler{X: -1.5707963}, FOV: 50, Near: 0.1, Far: 300},
		Graph:               scene.NewGraph(nodes...),
	}
}

func staticShadowShot(t *testing.T, backend string, c staticShadowCase) (image.Image, int) {
	t.Helper()
	data, err := json.Marshal(staticShadowProps(c))
	if err != nil {
		t.Fatal(err)
	}
	ctx, closeBrowser := decalBrowser(t, backend)
	defer closeBrowser()
	url, stop := shadowParityServerFor(t, staticShadowW, staticShadowH, data)
	defer stop()
	if err := chromedp.Run(ctx, emulation.SetDeviceMetricsOverride(staticShadowW, staticShadowH, 1, false)); err != nil {
		t.Fatal(err)
	}
	decalNavigate(t, ctx, url, backend)
	var png64 []byte
	var passes, state string
	attr := "data-gosx-scene3d-webgpu-static-shadow-passes"
	if backend == "webgl2" {
		attr = "data-gosx-scene3d-webgl-static-shadow-passes"
	}
	// WebGL2 on Direct3D compiles the lit shader for seconds before the first frame shows; a capture taken earlier is black.
	// Wait for a lit pixel (the black frame has luma 0), then let the shadow settle.
	deadline := time.Now().Add(90 * time.Second)
	for {
		time.Sleep(time.Second)
		if err := chromedp.Run(ctx, chromedp.CaptureScreenshot(&png64)); err != nil {
			t.Fatal(err)
		}
		if shot, err := png.Decode(bytes.NewReader(png64)); err == nil && shadowLuma(shot, staticShadowW/2, staticShadowH/2) > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s %s: no frame after 90 s", backend, c.name)
		}
	}
	time.Sleep(time.Second)
	if err := chromedp.Run(ctx, chromedp.CaptureScreenshot(&png64),
		chromedp.Evaluate(`document.getElementById('s').getAttribute('`+attr+`') || '0'`, &passes),
		chromedp.Evaluate(`['data-gosx-scene3d-renderer','data-gosx-scene3d-renderer-fallback'].map(a => a + '=' + (document.getElementById('s').getAttribute(a) || '')).join(' ')`, &state)); err != nil {
		t.Fatal(err)
	}
	t.Logf("%s %s: %s", backend, c.name, state)
	img, err := png.Decode(bytes.NewReader(png64))
	if err != nil {
		t.Fatal(err)
	}
	if dir := os.Getenv("GOSX_SHADOW_EVIDENCE"); dir != "" {
		_ = os.MkdirAll(dir, 0o755)
		_ = os.WriteFile(filepath.Join(dir, "static-shadow-"+backend+"-"+c.name+".png"), png64, 0o644)
	}
	n, _ := strconv.Atoi(passes)
	return img, n
}

// staticShadowMask marks the pixels darker than the midpoint between the lit floor and the darkest floor pixel.
func staticShadowMask(img image.Image) (mask []bool, lit, dark float64) {
	b := img.Bounds()
	lit, dark = shadowLuma(img, b.Min.X+8, b.Min.Y+b.Dy()-8), 255
	for y := b.Min.Y + 20; y < b.Max.Y-20; y++ {
		for x := b.Min.X + 20; x < b.Max.X-20; x++ {
			if v := shadowLuma(img, x, y); v < dark {
				dark = v
			}
		}
	}
	mid := (lit + dark) / 2
	mask = make([]bool, b.Dx()*b.Dy())
	for y := 0; y < b.Dy(); y++ {
		for x := 0; x < b.Dx(); x++ {
			mask[y*b.Dx()+x] = shadowLuma(img, b.Min.X+x, b.Min.Y+y) < mid
		}
	}
	return mask, lit, dark
}

func maskIoU(a, b []bool) (iou float64, area int) {
	var both, either int
	for i := range a {
		if a[i] && b[i] {
			both++
		}
		if a[i] || b[i] {
			either++
		}
	}
	if either == 0 {
		return 0, 0
	}
	return float64(both) / float64(either), either
}

func TestStaticShadowOnTheGPU(t *testing.T) {
	cases := staticShadowCases()
	// The native oracle renders every case through the headless rasterizer. The native renderer pitches the camera the
	// other way: the browser's -90 degrees looks down; native +90.
	nativeMask := func(c staticShadowCase) (mask []bool, lit, dark float64) {
		props := staticShadowProps(c)
		cam := props.Camera
		cam.Rotation.X = -cam.Rotation.X
		shot, err := preview.Render(props, preview.Options{Width: staticShadowW, Height: staticShadowH, Camera: &cam})
		if err != nil {
			t.Fatal(err)
		}
		return staticShadowMask(shot.Image)
	}
	oracle, oracleLit, oracleDark := nativeMask(cases[0])
	t.Logf("native oracle, static: lit floor %.1f, shadow %.1f, shadow area %d px", oracleLit, oracleDark, countTrue(oracle))
	if oracleLit-oracleDark < 15 {
		t.Fatalf("the native oracle shows no static shadow (lit %.1f, darkest %.1f): the oracle, not the browser, is wrong", oracleLit, oracleDark)
	}
	if _, lit, dark := nativeMask(cases[1]); lit-dark > 2 {
		t.Fatalf("the native control (far cube, no flag) shows a shadow (lit %.1f, darkest %.1f): the native cascades should miss it", lit, dark)
	}
	nearMask, _, _ := nativeMask(cases[2])
	if iou, _ := maskIoU(oracle, nearMask); iou < 0.9 {
		t.Fatalf("native static shadow and native cascade shadow of the same ray differ: IoU %.3f, want at least 0.9", iou)
	}
	total := staticShadowW * staticShadowH
	for _, backend := range decalBackends(t) {
		t.Run(backend, func(t *testing.T) {
			shots := map[string]image.Image{}
			for _, c := range cases {
				if c.name == "near" {
					continue // the near frame feeds the native oracle only
				}
				img, passes := staticShadowShot(t, backend, c)
				shots[c.name] = img
				want := 0
				if c.static {
					want = 1
				}
				if passes != want {
					t.Errorf("%s: static-shadow passes = %d, want %d", c.name, passes, want)
				}
			}
			diff := func(a, b string, tol int) int { return differingPixels(shots[a], shots[b], tol) }
			shadowPx := diff("static", "empty", 24)
			t.Logf("%s: static vs empty %d px, static vs control %d px, control vs empty %d px (of %d)",
				backend, shadowPx, diff("static", "control", 24), diff("control", "empty", 24), total)
			if shadowPx < total*10/100 || diff("static", "control", 24) < total*10/100 {
				t.Errorf("%s: the static layer draws no shadow (static differs from empty by %d px, from control by %d px, want at least %d)", backend, shadowPx, diff("static", "control", 24), total*10/100)
			}
			if d := diff("control", "empty", 24); d > total/100 {
				t.Errorf("%s: the cascades already shade the floor from the far cube (%d px differ from empty): the scenario no longer isolates the layer", backend, d)
			}
			mask, lit, dark := staticShadowMask(shots["static"])
			iou, area := maskIoU(mask, oracle)
			t.Logf("%s: lit floor %.1f, shadow %.1f, shadow mask vs native oracle IoU %.3f over %d px", backend, lit, dark, iou, area)
			if iou < 0.95 {
				t.Errorf("%s: shadow mask IoU against the native oracle is %.3f, want at least 0.95", backend, iou)
			}
			// The shadow of a cube along the light is a rectangle whose corners follow from the camera: its bounding box
			// must land on the analytic one. (The "near" frame is not the reference: a cascade clips that caster's
			// shadow, which is the gap the layer closes.)
			x0, y0, x1, y1 := maskBounds(mask, staticShadowW)
			const wantX0, wantY0, wantX1, wantY1 = 127.6, 86.0, 352.4, 214.0
			t.Logf("%s: shadow box x %d..%d, y %d..%d; analytic x %.1f..%.1f, y %.1f..%.1f", backend, x0, x1, y0, y1, wantX0, wantX1, wantY0, wantY1)
			for _, edge := range []struct {
				name      string
				got, want float64
			}{{"left", float64(x0), wantX0}, {"right", float64(x1), wantX1}, {"top", float64(y0), wantY0}, {"bottom", float64(y1), wantY1}} {
				if d := edge.got - edge.want; d > 2 || d < -2 {
					t.Errorf("%s: shadow %s edge at %.0f px, analytic %.1f px: more than 2 px apart", backend, edge.name, edge.got, edge.want)
				}
			}
		})
	}
}

// maskBounds is the bounding box of the set pixels of a mask w pixels wide.
func maskBounds(m []bool, w int) (x0, y0, x1, y1 int) {
	x0, y0, x1, y1 = w, len(m)/w, -1, -1
	for i, v := range m {
		if !v {
			continue
		}
		x, y := i%w, i/w
		x0, x1, y0, y1 = min(x0, x), max(x1, x+1), min(y0, y), max(y1, y+1)
	}
	return
}

func countTrue(m []bool) (n int) {
	for _, v := range m {
		if v {
			n++
		}
	}
	return n
}
