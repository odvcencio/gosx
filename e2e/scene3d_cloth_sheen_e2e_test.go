//go:build e2e

// The cloth sheen lobe (StandardMaterial.SheenModel "charlie") draws the same
// on WebGPU and WebGL2, and costs little on a scene of skinned figures.
//
//   - TestClothSheenOnTheGPU lights three spheres (three roughness values) and
//     reads each at three view angles. The lobe must show (the sphere differs
//     from the same sphere with the rim glow), and the two renderers must agree
//     within 2 of 255 on every channel.
//   - TestClothSheenFrameCost reports the whole-frame GPU time of 22 skinned
//     figures, every material set to the model named by GOSX_CLOTH_MODEL
//     ("" for the rim glow, "charlie" for the lobe). It asserts nothing: run it
//     with the model off and on, alternating, and compare the medians.
//
// Run on a GPU runner:
//
//	mac-gpu-run <checkout> env GOSX_WATER_E2E_REQUIRE_WEBGPU=1 go test -tags e2e -run TestClothSheen -timeout 900s ./e2e/
package e2e

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/cdproto/page"
	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/scene"
)

const clothW, clothH = 640, 360

// clothSphereProps lights three spheres of roughness 0.4, 0.6 and 0.85 under
// the physical light model: a key light from the front right, a sky and ground
// hemisphere, and no shadows. model is the sheen model of every sphere.
func clothSphereProps(t *testing.T, model string) json.RawMessage {
	t.Helper()
	no := false
	sphere := func(id string, x, roughness float64) scene.Mesh {
		return scene.Mesh{ID: id, Position: scene.Vec3(x, 0, 0), Geometry: scene.SphereGeometry{Radius: 1, Segments: 64},
			Material: scene.StandardMaterial{Color: "#a02840", Roughness: roughness, Sheen: 1, SheenModel: model}}
	}
	props := scene.Props{
		Width: clothW, Height: clothH, Background: "#101216", AutoRotate: &no, Responsive: &no, DragToRotate: &no, AdaptiveQuality: &no,
		MaxDevicePixelRatio: 1,
		Environment:         scene.Environment{LightModel: "physical", ToneMapping: "linear"},
		Camera:              scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 10), FOV: 30, Near: 0.1, Far: 50},
		Graph: scene.NewGraph(
			scene.DirectionalLight{ID: "key", Color: "#fff4e0", Intensity: 2.5, Direction: scene.Vec3(-0.5, -0.4, -1)},
			scene.HemisphereLight{ID: "sky", SkyColor: "#a8c4ff", GroundColor: "#2a2018", Intensity: 0.1},
			sphere("a", -2.4, 0.4), sphere("b", 0, 0.6), sphere("c", 2.4, 0.85),
		),
	}
	data, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// clothPoint is one reading: the mean of a 3 by 3 patch.
type clothPoint [3]float64

// clothReadings reads each sphere at three radii (0.44, 0.87 and 0.95 of the
// silhouette, which are view cosines of about 0.90, 0.49 and 0.31), on the side
// the key light comes from (upper right) and on the side it does not reach
// (lower left). The rim glow lights the limb whatever the light does; the lobe
// follows the lights, so the two differ most on the dark side.
func clothReadings(img image.Image) []clothPoint {
	// 10 units of distance and a 30 degree field: 180 rows span 2.68 units, so a unit of radius is about 67.5 px.
	const radius = 67.5
	var out []clothPoint
	for _, cx := range []float64{320 - 2.4*67.1, 320, 320 + 2.4*67.1} {
		for _, side := range []float64{1, -1} {
			for _, rho := range []float64{0.44, 0.87, 0.95} {
				px, py := int(math.Round(cx+side*rho*radius*math.Cos(math.Pi/4))), int(math.Round(180-side*rho*radius*math.Sin(math.Pi/4)))
				var sum clothPoint
				for y := py - 1; y <= py+1; y++ {
					for x := px - 1; x <= px+1; x++ {
						r, g, b, _ := img.At(x, y).RGBA()
						sum[0] += float64(r >> 8)
						sum[1] += float64(g >> 8)
						sum[2] += float64(b >> 8)
					}
				}
				for c := range sum {
					sum[c] /= 9
				}
				out = append(out, sum)
			}
		}
	}
	return out
}

func logBrowserWarnings(t *testing.T, ctx context.Context) {
	t.Helper()
	chromedp.ListenTarget(ctx, func(ev any) {
		if e, ok := ev.(*runtime.EventConsoleAPICalled); ok && (e.Type == runtime.APITypeError || e.Type == runtime.APITypeWarning) {
			var parts []string
			for _, a := range e.Args {
				if len(a.Value) > 0 {
					parts = append(parts, string(a.Value))
				} else {
					parts = append(parts, a.Description)
				}
			}
			text := strings.Join(parts, " ")
			if len(text) > 1500 {
				text = text[:1500]
			}
			t.Logf("console %s: %s", e.Type, text)
		}
	})
}

func clothShot(t *testing.T, backend, model string) (image.Image, []byte) {
	t.Helper()
	ctx, closeBrowser := decalBrowser(t, backend)
	defer closeBrowser()
	url, stop := shadowParityServerFor(t, clothW, clothH, clothSphereProps(t, model))
	defer stop()
	if err := chromedp.Run(ctx, emulation.SetDeviceMetricsOverride(clothW, clothH, 1, false)); err != nil {
		t.Fatal(err)
	}
	logBrowserWarnings(t, ctx)
	decalNavigate(t, ctx, url, backend)
	time.Sleep(2 * time.Second)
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

func TestClothSheenOnTheGPU(t *testing.T) {
	read := map[string][]clothPoint{}
	for _, backend := range decalBackends(t) {
		for _, model := range []string{"charlie", ""} {
			img, data := clothShot(t, backend, model)
			if dir := os.Getenv("GOSX_CLOTH_EVIDENCE"); dir != "" {
				_ = os.MkdirAll(dir, 0o755)
				name := "cloth-" + backend + "-rim.png"
				if model != "" {
					name = "cloth-" + backend + "-" + model + ".png"
				}
				_ = os.WriteFile(filepath.Join(dir, name), data, 0o644)
			}
			read[backend+"/"+model] = clothReadings(img)
			t.Logf("%s model %q: %.0f", backend, model, read[backend+"/"+model])
		}
	}
	for _, backend := range decalBackends(t) {
		lobe, rim := read[backend+"/charlie"], read[backend+"/"]
		most := 0.0
		for i := range lobe {
			for c := 0; c < 3; c++ {
				most = math.Max(most, math.Abs(lobe[i][c]-rim[i][c]))
			}
		}
		if most < 8 {
			t.Errorf("%s: the lobe does not show: the largest difference from the rim glow is %.1f of 255", backend, most)
		}
	}
	gpu, gl := read["webgpu/charlie"], read["webgl2/charlie"]
	for i := range gpu {
		for c := 0; c < 3; c++ {
			if d := math.Abs(gpu[i][c] - gl[i][c]); d > 2 {
				t.Errorf("sphere %d, point %d, channel %d: WebGPU %.1f and WebGL2 %.1f differ by %.1f of 255 (limit 2)", i/6, i%6, c, gpu[i][c], gl[i][c], d)
			}
		}
	}
}

// clothFigureGLB builds a skinned figure: a tube 1.8 high and 0.6 across with
// three joints (hips, spine, head), weights that blend along its height, and a
// looping animation that sways the spine.
func clothFigureGLB(t *testing.T) []byte {
	t.Helper()
	const radial, rings = 24, 24
	var bin bytes.Buffer
	var views, accessors []map[string]any
	view := func(data any, target int) int {
		for bin.Len()%4 != 0 {
			bin.WriteByte(0)
		}
		offset := bin.Len()
		if err := binary.Write(&bin, binary.LittleEndian, data); err != nil {
			t.Fatal(err)
		}
		v := map[string]any{"buffer": 0, "byteOffset": offset, "byteLength": bin.Len() - offset}
		if target != 0 {
			v["target"] = target
		}
		views = append(views, v)
		return len(views) - 1
	}
	add := func(viewIndex, componentType, count int, kind string, extra map[string]any) int {
		a := map[string]any{"bufferView": viewIndex, "componentType": componentType, "count": count, "type": kind}
		for k, v := range extra {
			a[k] = v
		}
		accessors = append(accessors, a)
		return len(accessors) - 1
	}
	var pos, nrm, uvs []float32
	var jnt []uint8
	var wgt []float32
	for r := 0; r <= rings; r++ {
		v := float64(r) / rings
		y := 1.8 * v
		radius := 0.3 * (0.75 + 0.25*math.Sin(math.Pi*v))
		// Joints at heights 0, 0.9 and 1.8: blend the two nearest.
		var a, b uint8
		var w float32
		if v < 0.5 {
			a, b, w = 0, 1, float32(v*2)
		} else {
			a, b, w = 1, 2, float32((v-0.5)*2)
		}
		for s := 0; s <= radial; s++ {
			u := float64(s) / radial
			angle := 2 * math.Pi * u
			pos = append(pos, float32(radius*math.Cos(angle)), float32(y), float32(radius*math.Sin(angle)))
			nrm = append(nrm, float32(math.Cos(angle)), 0, float32(math.Sin(angle)))
			uvs = append(uvs, float32(u), float32(v))
			jnt = append(jnt, a, b, 0, 0)
			wgt = append(wgt, 1-w, w, 0, 0)
		}
	}
	var idx []uint16
	for r := 0; r < rings; r++ {
		for s := 0; s < radial; s++ {
			i := uint16(r*(radial+1) + s)
			n := uint16(radial + 1)
			idx = append(idx, i, i+n, i+1, i+1, i+n, i+n+1)
		}
	}
	attrs := map[string]int{
		"POSITION":   add(view(pos, 34962), 5126, len(pos)/3, "VEC3", map[string]any{"min": []float32{-0.3, 0, -0.3}, "max": []float32{0.3, 1.8, 0.3}}),
		"NORMAL":     add(view(nrm, 34962), 5126, len(nrm)/3, "VEC3", nil),
		"TEXCOORD_0": add(view(uvs, 34962), 5126, len(uvs)/2, "VEC2", nil),
		"JOINTS_0":   add(view(jnt, 34962), 5121, len(jnt)/4, "VEC4", nil),
		"WEIGHTS_0":  add(view(wgt, 34962), 5126, len(wgt)/4, "VEC4", nil),
	}
	indices := add(view(idx, 34963), 5123, len(idx), "SCALAR", nil)
	ibm := []float32{
		1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
		1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -0.9, 0, 1,
		1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1.8, 0, 1,
	}
	ibmAccessor := add(view(ibm, 0), 5126, 3, "MAT4", nil)
	times := add(view([]float32{0, 1, 2}, 0), 5126, 3, "SCALAR", map[string]any{"min": []float32{0}, "max": []float32{2}})
	sway := add(view([]float32{0, 0, -0.22, 0.975, 0, 0, 0, 1, 0, 0, 0.22, 0.975}, 0), 5126, 3, "VEC4", nil)
	doc := map[string]any{
		"asset":  map[string]any{"version": "2.0", "generator": "gosx-e2e"},
		"scene":  0,
		"scenes": []map[string]any{{"nodes": []int{0, 1}}},
		"nodes": []map[string]any{
			{"name": "figure", "mesh": 0, "skin": 0},
			{"name": "hips", "children": []int{2}},
			{"name": "spine", "translation": []float32{0, 0.9, 0}, "children": []int{3}},
			{"name": "head", "translation": []float32{0, 0.9, 0}},
		},
		"meshes": []map[string]any{{"primitives": []map[string]any{{"attributes": attrs, "indices": indices, "material": 0}}}},
		"materials": []map[string]any{{"doubleSided": true, "pbrMetallicRoughness": map[string]any{
			"baseColorFactor": []float32{0.5, 0.1, 0.15, 1}, "roughnessFactor": 0.8, "metallicFactor": 0}}},
		"skins": []map[string]any{{"joints": []int{1, 2, 3}, "inverseBindMatrices": ibmAccessor}},
		"animations": []map[string]any{{"name": "sway",
			"samplers": []map[string]any{{"input": times, "output": sway, "interpolation": "LINEAR"}},
			"channels": []map[string]any{{"sampler": 0, "target": map[string]any{"node": 2, "path": "rotation"}}}}},
		"accessors":   accessors,
		"bufferViews": views,
		"buffers":     []map[string]any{{"byteLength": bin.Len()}},
	}
	chunk, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	for len(chunk)%4 != 0 {
		chunk = append(chunk, ' ')
	}
	payload := bin.Bytes()
	for len(payload)%4 != 0 {
		payload = append(payload, 0)
	}
	var out bytes.Buffer
	out.WriteString("glTF")
	_ = binary.Write(&out, binary.LittleEndian, uint32(2))
	_ = binary.Write(&out, binary.LittleEndian, uint32(12+8+len(chunk)+8+len(payload)))
	_ = binary.Write(&out, binary.LittleEndian, uint32(len(chunk)))
	_ = binary.Write(&out, binary.LittleEndian, uint32(0x4E4F534A))
	out.Write(chunk)
	_ = binary.Write(&out, binary.LittleEndian, uint32(len(payload)))
	_ = binary.Write(&out, binary.LittleEndian, uint32(0x004E4942))
	out.Write(payload)
	return out.Bytes()
}

// clothFigureProps stands 22 figures in two rows of 11, each 3.6 units tall, in
// a 1920 by 1080 frame under a shadow-casting key light and a hemisphere.
func clothFigureProps(t *testing.T, w, h int, model string) json.RawMessage {
	t.Helper()
	no, yes := false, true
	nodes := []scene.Node{
		scene.DirectionalLight{ID: "key", Color: "#fff4e0", Intensity: 2.5, Direction: scene.Vec3(-0.5, -0.8, -0.6), CastShadow: true, ShadowSize: 1536, ShadowBias: 0.001},
		scene.HemisphereLight{ID: "sky", SkyColor: "#a8c4ff", GroundColor: "#2a2018", Intensity: 0.6},
		scene.Mesh{ID: "floor", Geometry: scene.PlaneGeometry{Width: 60, Height: 40}, Rotation: scene.Euler{X: -math.Pi / 2}, Position: scene.Vec3(0, -4.2, 0), Material: scene.StandardMaterial{Color: "#303338", Roughness: 1}, ReceiveShadow: true},
	}
	for i := 0; i < 22; i++ {
		row, col := i/11, i%11
		nodes = append(nodes, scene.Model{
			ID: fmt.Sprintf("figure-%d", i), Src: "/figure.glb", Animation: "sway", Loop: &yes, CastShadow: true, ReceiveShadow: true,
			Position: scene.Vec3(float64(col-5)*1.55, 0.2-float64(row)*4.1, 0), Scale: scene.Vec3(2, 2, 2),
			Material: scene.StandardMaterial{Color: "#7a1f2b", Roughness: 0.8, Sheen: 0.7, SheenModel: model},
		})
	}
	props := scene.Props{
		Width: w, Height: h, Background: "#101216", AutoRotate: &no, Responsive: &no, DragToRotate: &no, AdaptiveQuality: &no,
		MaxDevicePixelRatio: 1,
		Environment:         scene.Environment{LightModel: "physical", ToneMapping: "linear"},
		Camera:              scene.PerspectiveCamera{Position: scene.Vec3(0, -1.2, 14), FOV: 45, Near: 0.1, Far: 80},
		Graph:               scene.NewGraph(nodes...),
	}
	data, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// clothFigureServer is shadowParityServerFor with one more file: /figure.glb.
func clothFigureServer(t *testing.T, w, h int, sceneJSON json.RawMessage, glb []byte) (string, func()) {
	t.Helper()
	markup := fmt.Sprintf(smaaPage, w, h, "", strings.ReplaceAll(string(sceneJSON), "%", "%%"))
	mux := http.NewServeMux()
	mux.Handle("/gosx/", http.StripPrefix("/gosx/", http.FileServer(http.Dir(filepath.Join(e2eRepoRoot(t), "client", "js")))))
	mux.HandleFunc("/figure.glb", func(rw http.ResponseWriter, r *http.Request) {
		rw.Header().Set("Content-Type", "model/gltf-binary")
		_, _ = rw.Write(glb)
	})
	mux.HandleFunc("/", func(rw http.ResponseWriter, r *http.Request) {
		rw.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = rw.Write([]byte(markup))
	})
	server := httptest.NewUnstartedServer(mux)
	listener, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	server.Listener = listener
	server.Start()
	return fmt.Sprintf("http://localhost:%d", listener.Addr().(*net.TCPAddr).Port), server.Close
}

// TestClothSheenFrameCost reports the whole-frame GPU time of 22 skinned
// figures after a 3 s warm-up whose frames are dropped, and the time from the
// page's load to the first drawn frame. GOSX_CLOTH_MODEL names the sheen model
// of every figure.
func TestClothSheenFrameCost(t *testing.T) {
	const width, height = 1920, 1080
	model := os.Getenv("GOSX_CLOTH_MODEL")
	glb := clothFigureGLB(t)
	for _, backend := range decalBackends(t) {
		t.Run(backend, func(t *testing.T) {
			ctx, closeBrowser := decalBrowser(t, backend)
			defer closeBrowser()
			url, stop := clothFigureServer(t, width, height, clothFigureProps(t, width, height, model), glb)
			defer stop()
			if err := chromedp.Run(ctx, emulation.SetDeviceMetricsOverride(width, height, 1, false)); err != nil {
				t.Fatal(err)
			}
			// Count the programs the page compiles and the longest gaps between its first frames:
			// a program compiled on first use shows as one long frame.
			counters := `(() => { const c = window.__prog = { link: 0, pipelines: 0, modules: 0, gaps: [] };
 const gl2 = window.WebGL2RenderingContext && WebGL2RenderingContext.prototype, link = gl2 && gl2.linkProgram;
 if (link) gl2.linkProgram = function (p) { c.link++; return link.call(this, p); };
 if (window.GPUDevice) { const d = GPUDevice.prototype; for (const [name, key] of [["createRenderPipeline", "pipelines"], ["createRenderPipelineAsync", "pipelines"], ["createShaderModule", "modules"]]) { const f = d[name]; if (f) d[name] = function (...a) { c[key]++; return f.apply(this, a); }; } }
 let last = performance.now(); const end = last + 6000;
 requestAnimationFrame(function tick(now) { c.gaps.push(now - last); last = now; if (now < end) requestAnimationFrame(tick); });
})()`
			if err := chromedp.Run(ctx, chromedp.ActionFunc(func(ctx context.Context) error {
				_, err := page.AddScriptToEvaluateOnNewDocument(counters).Do(ctx)
				return err
			})); err != nil {
				t.Fatal(err)
			}
			start := time.Now()
			decalNavigate(t, ctx, url, backend)
			mounted := time.Since(start)
			time.Sleep(2500 * time.Millisecond)
			var startup string
			if err := chromedp.Run(ctx, chromedp.Evaluate(`JSON.stringify({ link: window.__prog.link, pipelines: window.__prog.pipelines, modules: window.__prog.modules, gaps: window.__prog.gaps.slice().sort((a, b) => b - a).slice(0, 3).map(g => Math.round(g)) })`, &startup)); err != nil {
				t.Fatal(err)
			}
			t.Logf("%s startup, sheen model %q: %s", backend, model, startup)
			var raw string
			err := chromedp.Run(ctx, chromedp.Evaluate(`(async () => {
 let n = 0;
 const warmEnd = performance.now() + 3000;
 await new Promise(resolve => { function warm(now) { n++; window.handle.setCamera({ x: (n % 40) * 0.01, y: -1.2, z: 14, fov: 45, near: 0.1, far: 80 }); if (now < warmEnd) requestAnimationFrame(warm); else resolve(); } requestAnimationFrame(warm); });
 window.gpuFrames = []; const gpu = []; let seq = -1; const end = performance.now() + 4000;
 await new Promise(resolve => { function tick(now) { n++;
   const snap = window.__gosx_scene3d_debug && window.__gosx_scene3d_debug.inspect("s"), ft = snap && snap.frameTiming;
   if (ft && ft.status === "measured" && ft.gpuMS > 0 && ft.frameSeq !== seq) { seq = ft.frameSeq; gpu.push(ft.gpuMS); }
   window.handle.setCamera({ x: (n % 40) * 0.01, y: -1.2, z: 14, fov: 45, near: 0.1, far: 80 });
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
			t.Logf("%s @%dx%d, 22 skinned figures, sheen model %q: whole-frame GPU p50 %.3f ms, p95 %.3f ms over %d timed frames; page ready %d ms after navigation", backend, width, height, model, gpu[len(gpu)/2], gpu[len(gpu)*95/100], len(gpu), mounted.Milliseconds())
		})
	}
}
