//go:build e2e

// An instanced mesh that casts a shadow casts the same shadow on both renderers,
// whether its instance sits where the scene declared it or is moved every frame
// through an instance stream. One sphere (one instance, CastShadow on) floats
// over a floor that receives the light; the check reads the floor's pixels:
//
//   - the sphere is drawn (the pixel under its centre is not floor-coloured);
//   - the floor shows a shadow where the light puts it (a patch of the floor is
//     darker than the lit floor by a margin).
//
// Run on a GPU runner:
//
//	mac-gpu-run <checkout> env GOSX_WATER_E2E_REQUIRE_WEBGPU=1 go test -tags e2e -run TestInstancedShadow -timeout 600s ./e2e/
package e2e

import (
	"bytes"
	"encoding/base64"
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

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

// instancedShadowScene is the shadow stage of shadowParityProps with the wall
// replaced by one instanced sphere. The light travels toward +x, -y and -z, so a
// sphere at (0, 1.5, 0) shades the floor around (0.9, 0, -0.75).
func instancedShadowScene(t *testing.T, at scene.Vector3) json.RawMessage {
	t.Helper()
	no := false
	props := scene.Props{
		Width: shadowParityW, Height: shadowParityH, Background: "#f0ede6", AutoRotate: &no, Responsive: &no, DragToRotate: &no, AdaptiveQuality: &no,
		MaxDevicePixelRatio: 1,
		Environment:         scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.35, ToneMapping: "linear"},
		Camera:              scene.PerspectiveCamera{Position: scene.Vec3(0, 15, 0.001), Rotation: scene.Euler{X: -math.Pi / 2}, FOV: 50, Near: 0.1, Far: 100},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "key", Color: "#ffffff", Intensity: 3, Direction: scene.Vec3(0.6, -1, -0.5), CastShadow: true, ShadowSize: 1024, ShadowBias: 0.0012},
			scene.Mesh{ID: "floor", Geometry: scene.PlaneGeometry{Width: 40, Height: 40}, Material: scene.StandardMaterial{Color: "#d8d4c8", Roughness: 1}, ReceiveShadow: true},
			scene.InstancedMesh{ID: "ball", Count: 1, Geometry: scene.SphereGeometry{Radius: 0.4, Segments: 24}, Material: scene.StandardMaterial{Color: "#b0552f", Roughness: 0.8},
				Positions: []scene.Vector3{at}, CastShadow: true},
		),
	}
	data, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// instancedShadowReading is what one still says about the floor.
type instancedShadowReading struct {
	ball, floor, shadow float64
}

// readInstancedShadow samples three patches of the still: under the sphere's
// centre, on the lit floor, and where the light puts the shadow.
func readInstancedShadow(img image.Image) instancedShadowReading {
	patch := func(cx, cy int) float64 {
		var sum float64
		for y := cy - 3; y <= cy+3; y++ {
			for x := cx - 3; x <= cx+3; x++ {
				sum += shadowLuma(img, x, y)
			}
		}
		return sum / 49
	}
	// 14 world units span the 300 rows at the floor, so 1 unit is 21.4 px.
	const px = 21.4
	dx, dy := int(math.Round(0.9*px)), int(math.Round(0.75*px))
	return instancedShadowReading{ball: patch(240, 150), floor: patch(60, 60), shadow: patch(240+dx, 150-dy)}
}

// instancedShadowShot mounts the scene with the sphere declared at declared and,
// when streamTo is set, streams it to streamTo before the still.
func instancedShadowShot(t *testing.T, backend string, declared scene.Vector3, streamTo *scene.Vector3) (image.Image, []byte) {
	t.Helper()
	ctx, closeBrowser := decalBrowser(t, backend)
	defer closeBrowser()
	url, stop := shadowParityServerFor(t, shadowParityW, shadowParityH, instancedShadowScene(t, declared))
	defer stop()
	if err := chromedp.Run(ctx, emulation.SetDeviceMetricsOverride(shadowParityW, shadowParityH, 1, false)); err != nil {
		t.Fatal(err)
	}
	decalNavigate(t, ctx, url, backend)
	if streamTo != nil {
		var m [16]float32
		scene.PlaceInstance(m[:], *streamTo, scene.Vec3(1, 1, 1), 0, 0)
		frame := scene.InstanceStreamFrame{BatchID: "ball", Revision: 1, Kind: scene.InstanceStreamTransform, Count: 1, Data: m[:]}
		raw, err := frame.Encode()
		if err != nil {
			t.Fatal(err)
		}
		script := fmt.Sprintf(`(async () => { const b = atob(%q); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); await window.handle.applyInstanceStream(u); return "sent"; })()`, base64.StdEncoding.EncodeToString(raw))
		var sent string
		if err := chromedp.Run(ctx, chromedp.Evaluate(script, &sent, func(p *runtime.EvaluateParams) *runtime.EvaluateParams { return p.WithAwaitPromise(true) })); err != nil {
			t.Fatalf("the instance stream frame was not accepted: %v", err)
		}
	}
	time.Sleep(2500 * time.Millisecond)
	var data []byte
	if err := chromedp.Run(ctx, chromedp.CaptureScreenshot(&data)); err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	return img, data
}

func TestInstancedShadowOnTheGPU(t *testing.T) {
	over := scene.Vec3(0, 1.5, 0)
	away := scene.Vec3(25, 1.5, 25) // outside the light's view of the floor patch, and off screen
	cases := []struct {
		name     string
		declared scene.Vector3
		stream   *scene.Vector3
	}{
		{"static", over, nil},
		{"stream", away, &over},
	}
	for _, backend := range decalBackends(t) {
		for _, c := range cases {
			t.Run(backend+"/"+c.name, func(t *testing.T) {
				img, data := instancedShadowShot(t, backend, c.declared, c.stream)
				if dir := os.Getenv("GOSX_SHADOW_EVIDENCE"); dir != "" {
					_ = os.MkdirAll(dir, 0o755)
					_ = os.WriteFile(filepath.Join(dir, "instanced-"+backend+"-"+c.name+".png"), data, 0o644)
				}
				r := readInstancedShadow(img)
				t.Logf("%s %s: sphere patch %.1f, lit floor %.1f, shadow patch %.1f", backend, c.name, r.ball, r.floor, r.shadow)
				if math.Abs(r.ball-r.floor) < 20 {
					t.Fatalf("the sphere is not drawn: the pixels under its centre read %.1f, like the floor (%.1f)", r.ball, r.floor)
				}
				if r.floor-r.shadow < 25 {
					t.Errorf("no shadow: the floor where the light puts the sphere's shadow reads %.1f against %.1f lit (the sphere casts nothing)", r.shadow, r.floor)
				}
			})
		}
	}
}

// instancedCostScene is the shadow stage with 400 instanced spheres in a 20 by 20
// grid, all casting, 1920 by 1080, for TestInstancedShadowFrameCost.
func instancedCostScene(t *testing.T, w, h int) json.RawMessage {
	t.Helper()
	no := false
	var at []scene.Vector3
	for i := 0; i < 400; i++ {
		at = append(at, scene.Vec3(float64(i%20-10)*0.9, 0.6+0.4*float64(i%3), float64(i/20-10)*0.9))
	}
	props := scene.Props{
		Width: w, Height: h, Background: "#f0ede6", AutoRotate: &no, Responsive: &no, DragToRotate: &no, AdaptiveQuality: &no,
		MaxDevicePixelRatio: 1,
		Environment:         scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.35, ToneMapping: "linear"},
		Camera:              scene.PerspectiveCamera{Position: scene.Vec3(0, 15, 0.001), Rotation: scene.Euler{X: -math.Pi / 2}, FOV: 50, Near: 0.1, Far: 100},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "key", Color: "#ffffff", Intensity: 3, Direction: scene.Vec3(0.6, -1, -0.5), CastShadow: true, ShadowSize: 1536, ShadowCascades: 2, ShadowBias: 0.0012},
			scene.Mesh{ID: "floor", Geometry: scene.PlaneGeometry{Width: 40, Height: 40}, Material: scene.StandardMaterial{Color: "#d8d4c8", Roughness: 1}, ReceiveShadow: true},
			scene.InstancedMesh{ID: "balls", Count: len(at), Geometry: scene.SphereGeometry{Radius: 0.3, Segments: 16}, Material: scene.StandardMaterial{Color: "#b0552f", Roughness: 0.8}, Positions: at, CastShadow: true, ReceiveShadow: true},
		),
	}
	data, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// TestInstancedShadowFrameCost reports the whole-frame GPU time of a scene whose
// 400 instanced spheres all cast shadows, after a 3 s warm-up whose frames are
// dropped. It asserts nothing: run it on the tree before and the tree after a
// change to the shadow pass, alternating, and compare.
func TestInstancedShadowFrameCost(t *testing.T) {
	const width, height = 1920, 1080
	for _, backend := range decalBackends(t) {
		t.Run(backend, func(t *testing.T) {
			ctx, closeBrowser := decalBrowser(t, backend)
			defer closeBrowser()
			url, stop := shadowParityServerFor(t, width, height, instancedCostScene(t, width, height))
			defer stop()
			if err := chromedp.Run(ctx, emulation.SetDeviceMetricsOverride(width, height, 1, false)); err != nil {
				t.Fatal(err)
			}
			decalNavigate(t, ctx, url, backend)
			time.Sleep(1500 * time.Millisecond)
			var raw string
			err := chromedp.Run(ctx, chromedp.Evaluate(`(async () => {
 let n = 0;
 const warmEnd = performance.now() + 3000;
 await new Promise(resolve => { function warm(now) { n++; window.handle.setCamera({ x: (n % 40) * 0.01, y: 15, z: 0.001, fov: 50, near: 0.1, far: 100 }); if (now < warmEnd) requestAnimationFrame(warm); else resolve(); } requestAnimationFrame(warm); });
 window.gpuFrames = []; const gpu = []; let seq = -1; const end = performance.now() + 4000;
 await new Promise(resolve => { function tick(now) { n++;
   const snap = window.__gosx_scene3d_debug && window.__gosx_scene3d_debug.inspect("s"), ft = snap && snap.frameTiming;
   if (ft && ft.status === "measured" && ft.gpuMS > 0 && ft.frameSeq !== seq) { seq = ft.frameSeq; gpu.push(ft.gpuMS); }
   window.handle.setCamera({ x: (n % 40) * 0.01, y: 15, z: 0.001, fov: 50, near: 0.1, far: 100 });
   if (now < end) requestAnimationFrame(tick); else resolve(); } requestAnimationFrame(tick); });
 return JSON.stringify(gpu.length ? gpu : window.gpuFrames.slice(5));
})()`, &raw, func(p *runtime.EvaluateParams) *runtime.EvaluateParams { return p.WithAwaitPromise(true) }))
			if err != nil {
				t.Fatal(err)
			}
			var gpu []float64
			if err := json.Unmarshal([]byte(raw), &gpu); err != nil || len(gpu) < 20 {
				t.Fatalf("%s reported %d timed frames (%v)", backend, len(gpu), err)
			}
			sort.Float64s(gpu)
			t.Logf("%s @%dx%d, 400 instanced casters: whole-frame GPU p50 %.3f ms, p95 %.3f ms over %d timed frames", backend, width, height, gpu[len(gpu)/2], gpu[len(gpu)*95/100], len(gpu))
		})
	}
}
