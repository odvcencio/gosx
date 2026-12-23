//go:build e2e

package e2e

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/render/lit2d"
	"m31labs.dev/gosx/render/palette"
	"m31labs.dev/gosx/runtimetest"
)

// Run both backends on a GPU runner (mac-gpu-run or gpu-chrome.sh). Without
// one, WebGL2 runs on SwiftShader and WebGPU is skipped. Select just one with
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
	requireGPUBrowser(t) // under GOSX_REQUIRE_GPU, no SwiftShader fallback
	if !gpuRunnerAvailable() {
		t.Log("lit2d: no GPU runner, so WebGPU is skipped and WebGL2 runs on SwiftShader; use mac-gpu-run for both")
		return []string{"webgl2"}
	}
	return []string{"webgpu", "webgl2"}
}

// lit2DOptions sizes the fixture page. The zero value is the 37 x 19 surface at 1x.
type lit2DOptions struct {
	ViewW, ViewH   int               // internal pixels
	MountW, MountH int               // CSS pixels of the mount (device pixels: the test pins a pixel ratio of 1)
	Clear          [4]uint8          // letterbox colour
	Data           map[string][]byte // served at /data/<name>
}

func lit2DPage(t *testing.T, backend string) *browserPage {
	return lit2DPageWith(t, backend, lit2DOptions{})
}

func lit2DPageWith(t *testing.T, backend string, o lit2DOptions) *browserPage {
	t.Helper()
	if o.ViewW == 0 {
		o.ViewW, o.ViewH = 37, 19
	}
	if o.MountW == 0 {
		o.MountW, o.MountH = o.ViewW, o.ViewH
	}
	root := e2eRepoRoot(t)
	renderer := island.NewRenderer("lit2d")
	node := renderer.RenderEngine(engine.LitSurface("Lit2DFixture", o.ViewW, o.ViewH, engine.WithLitBackend(backend), engine.WithLitClearColor(o.Clear[0], o.Clear[1], o.Clear[2], o.Clear[3])), gosx.Text("A GPU is required"))
	manifest, err := json.Marshal(renderer.Manifest())
	if err != nil {
		t.Fatal(err)
	}
	page := fmt.Sprintf(`<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0}#gosx-lit-Lit2DFixture{width:%dpx;height:%dpx}</style></head><body>%s<script type="application/json" id="gosx-manifest">%s</script><script src="/host-compat.js"></script><script src="/gosx/bootstrap-runtime.js" data-gosx-script="bootstrap"></script><script>window.__gosx_register_engine_factory('Lit2DFixture',ctx=>{window.__lit2d=ctx.runtime.frame();return {dispose(){}}});</script></body></html>`, o.MountW, o.MountH, gosx.RenderHTML(node), manifest)
	server := httptest.NewServer(withHostCompat(t, root, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/" {
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte(page))
			return
		}
		if name, ok := strings.CutPrefix(r.URL.Path, "/data/"); ok {
			if data, found := o.Data[name]; found {
				w.Header().Set("Content-Type", "application/octet-stream")
				_, _ = w.Write(data)
				return
			}
		}
		if strings.HasPrefix(r.URL.Path, "/gosx/bootstrap") && strings.HasSuffix(r.URL.Path, ".js") {
			// Serve the built runtime; the lit2d chunk exists only there.
			http.ServeFile(w, r, runtimetest.File(t, filepath.Base(r.URL.Path)))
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
		if !gpuRunnerAvailable() {
			// Headless Chrome on a GPU-less runner offers WebGL only through
			// SwiftShader. GPU runners' Chrome ignores launch flags.
			for k, v := range map[string]any{"use-gl": "angle", "use-angle": "swiftshader", "enable-unsafe-swiftshader": true, "enable-webgl": true} {
				flags[k] = v
			}
		}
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

// ---- Unlit path (R2): grade, snap and present with scroll classes ----
//
// The references below are Go-only. `final` is compared with palette.Snap (and
// GPUSnap.Pixel) and the canvas with a float64 port of the present rule.
//
// GOWORK=off go test -tags e2e -run '^TestLit2DUnlit' -count=1 -timeout=20m ./e2e/

// evalBytes runs an expression that returns a Promise of a Uint8Array.
func (p *browserPage) evalBytes(t *testing.T, expr string) []byte {
	t.Helper()
	var encoded string
	p.eval(t, `(async()=>{const b=await (`+expr+`);let s='';for(let i=0;i<b.length;i+=8192)s+=String.fromCharCode.apply(null,b.subarray(i,i+8192));return btoa(s)})()`, &encoded)
	out, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

// lit2DColors includes 0x101010 and 0x111111, which share one LUT cell, so the
// GPU pass must apply the exact-colour overrides.
var lit2DColors = []uint32{0x000000, 0x1a1c2c, 0x5d275d, 0xb13e53, 0xef7d57, 0xffcd75, 0xa7f070, 0x38b764, 0x257179, 0x29366f, 0x3b5dc9, 0x41a6f6, 0x73eff7, 0xf4f4f4, 0x94b0c2, 0x566c86, 0x333c57, 0x101010, 0x111111}

func lit2DLUT(t *testing.T) *palette.LUT {
	t.Helper()
	lut, err := palette.BuildLUT(lit2DColors, nil)
	if err != nil {
		t.Fatal(err)
	}
	return lut
}

// lit2DPaletteData serves the snap tables as separate files.
func lit2DPaletteData(g *palette.GPUSnap, data map[string][]byte) map[string][]byte {
	data["atlas"], data["palette"] = g.Atlas, g.PaletteRow
	return data
}

func lit2DSetPalette(t *testing.T, browser *browserPage, g *palette.GPUSnap) {
	t.Helper()
	overrides := make([][2]uint32, len(g.Overrides))
	for i, o := range g.Overrides {
		overrides[i] = [2]uint32{o.RGB, o.Color}
	}
	encoded, err := json.Marshal(map[string]any{"size": g.Size, "thresholds": g.Thresholds, "bayer": g.Bayer, "overrides": overrides})
	if err != nil {
		t.Fatal(err)
	}
	browser.eval(t, `(async()=>{const fb=async n=>new Uint8Array(await (await fetch('/data/'+n)).arrayBuffer());window.__fb=fb;const p=`+string(encoded)+`;await window.__lit2d.setPalette({size:p.size,atlas:await fb('atlas'),paletteRow:await fb('palette'),thresholds:p.thresholds,bayer:p.bayer,overrides:p.overrides.map(([rgb,color])=>({rgb,color}))});return true})()`, new(bool))
}

type lit2DScene struct{ albedo, aux []byte } // BUF sized: (view + 2) squared in the sweep tests

func lit2DFrame(t *testing.T, cam lit2d.Camera, build func(f *lit2d.Frame)) []byte {
	t.Helper()
	f := lit2d.NewFrame(0, 0, 0)
	f.Reset(cam, 0)
	build(f)
	b, err := f.Encode()
	if err != nil {
		t.Fatal(err)
	}
	return append([]byte(nil), b...)
}

// lit2DClasses defines the play plane, three parallax layers and a sky class.
func lit2DClasses(f *lit2d.Frame, parallax [3][2]float64) {
	f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollWorld, Z: 0.5, Parallax: [2]float64{1, 1}})
	for i, z := range []float64{0.68, 0.80, 0.92} {
		f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollParallax, Z: z, Parallax: parallax[i]})
	}
	f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollScreen, Z: 1})
	f.SkyClass = 4
}

// lit2DDepths holds one depth byte per class: world (no layer within tolerance), the three layers, sky.
var lit2DDepths = [6]uint8{0, 128, lit2d.DepthByte(0.68), lit2d.DepthByte(0.80), lit2d.DepthByte(0.92), 255}

// refClass is the scroll class of a depth byte: the sky byte takes the sky
// class; otherwise the nearest parallax class within tolerance, else the play plane.
func refClass(zb uint8, d lit2d.DecodedFrame) int {
	world := 0
	for i := 0; i < int(d.Header.ClassCount); i++ {
		if d.Class(i).Kind == lit2d.ScrollWorld {
			world = i
			break
		}
	}
	if zb >= 255 {
		return int(d.Header.SkyClass)
	}
	best, cls := lit2d.DefaultDepth().Tol, world
	for i := 0; i < int(d.Header.ClassCount); i++ {
		c := d.Class(i)
		if c.Kind != lit2d.ScrollParallax {
			continue
		}
		if diff := math.Abs(float64(zb)/255 - c.Z); diff < best {
			best, cls = diff, i
		}
	}
	return cls
}

// refSnap returns preSnap and final for a BUF sized scene. Every pixel goes
// through palette.Snap and, as a cross-check, GPUSnap.Pixel.
func refSnap(t *testing.T, lut *palette.LUT, g *palette.GPUSnap, strength float64, d lit2d.DecodedFrame, sc lit2DScene, w, h int) (pre, final []byte) {
	t.Helper()
	pre, final, _ = refSnapStats(t, lut, g, strength, d, sc, w, h)
	return pre, final
}

// lit2DSnapStats counts how much of the rule a scene exercises.
type lit2DSnapStats struct{ partner, override int }

func refSnapStats(t *testing.T, lut *palette.LUT, g *palette.GPUSnap, strength float64, d lit2d.DecodedFrame, sc lit2DScene, w, h int) (pre, final []byte, stats lit2DSnapStats) {
	t.Helper()
	never := *g // the same tables with the partner disabled
	for k := range never.Thresholds {
		never.Thresholds[k] = 255
	}
	pre, final = make([]byte, w*h*4), make([]byte, w*h*4)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			i := (y*w + x) * 4
			cls := refClass(sc.aux[i], d)
			anchor := d.Class(cls).Anchor
			copy(pre[i:], sc.albedo[i:i+3])
			pre[i+3] = byte(cls)
			px := []byte{sc.albedo[i], sc.albedo[i+1], sc.albedo[i+2], 255}
			palette.Snap(px, 1, 1, lut, x+int(anchor[0]), y+int(anchor[1]), strength)
			k := ((y+int(anchor[1]))&3)*4 + ((x + int(anchor[0])) & 3)
			r, gr, b := g.Pixel(sc.albedo[i], sc.albedo[i+1], sc.albedo[i+2], k)
			if px[0] != r || px[1] != gr || px[2] != b {
				t.Fatalf("Go reference disagrees with itself at (%d,%d): Snap %v, GPUSnap.Pixel %v", x, y, px[:3], []byte{r, gr, b})
			}
			if nr, ng, nb := never.Pixel(sc.albedo[i], sc.albedo[i+1], sc.albedo[i+2], k); nr != r || ng != gr || nb != b {
				stats.partner++
			}
			rgb := uint32(sc.albedo[i])<<16 | uint32(sc.albedo[i+1])<<8 | uint32(sc.albedo[i+2])
			for _, o := range g.Overrides {
				if o.RGB == rgb {
					stats.override++
				}
			}
			copy(final[i:], px[:3])
			final[i+3] = byte(cls)
		}
	}
	return pre, final, stats
}

func lit2DCompare(t *testing.T, what string, got, want []byte, w int) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s: got %d bytes, want %d", what, len(got), len(want))
	}
	bad, first := 0, -1
	for i := range want {
		if got[i] != want[i] {
			if first < 0 {
				first = i
			}
			bad++
		}
	}
	if bad > 0 {
		p := first / 4
		t.Fatalf("%s: %d of %d bytes differ; first at (%d,%d) channel %d: got %d, want %d", what, bad, len(want), p%w, p/w, first%4, got[first], want[first])
	}
}

// lit2DSweeps builds four scenes that together cover every LUT cell at its
// first and last channel value, every byte value of every channel, every depth
// byte, every override colour with its neighbours, and a random remainder.
func lit2DSweeps(g *palette.GPUSnap, side int) [4]lit2DScene {
	var lo, hi [64]int
	for c := range lo {
		lo[c], hi[c] = -1, -1
	}
	for v := 0; v < 256; v++ {
		c := int(g.Cells[v])
		if lo[c] < 0 {
			lo[c] = v
		}
		hi[c] = v
	}
	var out [4]lit2DScene
	for s := range out {
		out[s] = lit2DScene{albedo: make([]byte, side*side*4), aux: make([]byte, side*side*4)}
		for i := 3; i < len(out[s].albedo); i += 4 {
			out[s].albedo[i], out[s].aux[i] = 255, 255
		}
	}
	set := func(s, x, y int, r, gr, b, z int) {
		i := (y*side + x) * 4
		out[s].albedo[i], out[s].albedo[i+1], out[s].albedo[i+2] = byte(r), byte(gr), byte(b)
		out[s].aux[i] = byte(z)
	}
	seed := uint32(12345)
	rnd := func() int { seed = seed*1664525 + 1013904223; return int(seed >> 24) }
	for y := 0; y < side; y++ {
		for x := 0; x < side; x++ {
			depth := int(lit2DDepths[(x/5+y/3+x*y)%6])
			// A and B: one pixel per cell, laid out like the atlas.
			cr, cg, cb := x%64, y%64, (y/64)*8+x/64
			set(0, x, y, lo[cr], lo[cg], lo[cb], depth)
			set(1, x, y, hi[cr], hi[cg], hi[cb], depth)
			// C: every channel value appears; depth is the column, so every depth byte appears.
			set(2, x, y, x&255, y&255, (x*3+y*5)&255, x&255)
			// D: random colours and depths.
			set(3, x, y, rnd(), rnd(), rnd(), rnd())
		}
	}
	slot := 0
	for _, o := range g.Overrides {
		r, gr, b := int(o.RGB>>16), int(o.RGB>>8&255), int(o.RGB&255)
		for _, c := range [][3]int{{r, gr, b}, {r + 1, gr, b}, {r - 1, gr, b}, {r, gr + 1, b}, {r, gr - 1, b}, {r, gr, b + 1}, {r, gr, b - 1}} {
			if c[0] < 0 || c[1] < 0 || c[2] < 0 || c[0] > 255 || c[1] > 255 || c[2] > 255 {
				continue
			}
			for s := 0; s < 4; s++ {
				set(s, slot%side, slot/side, c[0], c[1], c[2], int(lit2DDepths[slot%6]))
			}
			slot++
		}
	}
	return out
}

func TestLit2DUnlitSnapEqualsGo(t *testing.T) {
	lut := lit2DLUT(t)
	const side, view = 512, 510
	cams := [4]lit2d.Camera{{X: 14.5, Y: 9.25, Zoom: 1}, {X: -7.75, Y: 22.5, Zoom: 1}, {X: 101, Y: 1, Zoom: 1}, {X: 2.5, Y: 3.75, Zoom: 1}}
	// Strength 0 (never the partner), the default 0.03 and a wide 0.3 that picks the partner often.
	for _, backend := range lit2DBackends(t) {
		t.Run(backend, func(t *testing.T) {
			data := map[string][]byte{}
			var gs [3]*palette.GPUSnap
			strengths := [3]float64{0.3, 0.03, 0}
			for i, w := range strengths {
				gs[i] = lut.GPUSnap(w)
			}
			if len(gs[0].Overrides) == 0 {
				t.Fatal("the test palette must exercise exact-colour overrides")
			}
			scenes := lit2DSweeps(gs[0], side)
			wires := [4][]byte{}
			for s := range scenes {
				wires[s] = lit2DFrame(t, cams[s], func(f *lit2d.Frame) { lit2DClasses(f, [3][2]float64{{0.75, 0.75}, {0.5, 0.5}, {0.25, 0.25}}) })
				data[fmt.Sprintf("albedo%d", s)], data[fmt.Sprintf("aux%d", s)], data[fmt.Sprintf("frame%d", s)] = scenes[s].albedo, scenes[s].aux, wires[s]
			}
			lit2DPaletteData(gs[0], data)
			browser := lit2DPageWith(t, backend, lit2DOptions{ViewW: view, ViewH: view, Data: data})
			total, partner, override := 0, 0, 0
			for si, strength := range strengths {
				lit2DSetPalette(t, browser, gs[si])
				for s := range scenes {
					if si > 0 && s < 2 {
						continue // the per-cell scenes only run at the wide strength
					}
					d, err := lit2d.DecodeFrame(wires[s])
					if err != nil {
						t.Fatal(err)
					}
					wantPre, wantFinal, stats := refSnapStats(t, lut, gs[si], strength, d, scenes[s], side, side)
					partner += stats.partner
					override += stats.override
					browser.eval(t, fmt.Sprintf(`(async()=>{const h=window.__lit2d,fb=window.__fb;await h.upload(await fb('albedo%d'),'gAlbedo');await h.upload(await fb('aux%d'),'gAux');await h.submit(await fb('frame%d'));return true})()`, s, s, s), new(bool))
					gotPre := browser.evalBytes(t, `window.__lit2d.capture('preSnap')`)
					gotFinal := browser.evalBytes(t, `window.__lit2d.capture('final')`)
					name := fmt.Sprintf("%s strength %g scene %d", backend, strength, s)
					lit2DCompare(t, name+" preSnap (grade and class)", gotPre, wantPre, side)
					lit2DCompare(t, name+" final (snap)", gotFinal, wantFinal, side)
					total += side * side
				}
			}
			if partner == 0 || override == 0 {
				t.Fatalf("the sweeps are vacuous: %d partner picks, %d override hits", partner, override)
			}
			t.Logf("%s: final equals palette.Snap for %d pixels (byte for byte); %d pixels take the dither partner, %d hit one of %d exact-colour overrides; class anchors %v", backend, total, partner, override, len(gs[0].Overrides), lit2DAnchors(t, wires[0]))
		})
	}
}

func lit2DAnchors(t *testing.T, wire []byte) [][2]uint8 {
	d, err := lit2d.DecodeFrame(wire)
	if err != nil {
		t.Fatal(err)
	}
	var out [][2]uint8
	for i := 0; i < int(d.Header.ClassCount); i++ {
		out = append(out, d.Class(i).Anchor)
	}
	return out
}

// refPresent ports the present rule to float64 for an integer scale. It returns
// the canvas and a mask of pixels where UI alpha is partial (the GPU blends in
// float, so those may differ by one step).
func refPresent(d lit2d.DecodedFrame, final, ui []byte, vw, vh, scale, cw, ch int, clear [4]uint8) (out []byte, partial []bool) {
	out, partial = make([]byte, cw*ch*4), make([]bool, cw*ch)
	n, world := int(d.Header.ClassCount), 0
	for i := n - 1; i >= 0; i-- {
		if d.Class(i).Kind == lit2d.ScrollWorld {
			world = i
		}
	}
	s := float64(scale)
	crisp := func(v float64) float64 { return math.Round(v*s) / s }
	ox, oy := float64((cw-vw*scale)/2), float64((ch-vh*scale)/2)
	bufW, bufH := vw+2, vh+2
	idx := func(t [2]float64) int {
		qx := min(max(int(math.Floor(t[0]))+1, 0), bufW-1)
		qy := min(max(int(math.Floor(t[1]))+1, 0), bufH-1)
		return (qy*bufW + qx) * 4
	}
	for Y := 0; Y < ch; Y++ {
		for X := 0; X < cw; X++ {
			o := (Y*cw + X) * 4
			px, py := (float64(X)+0.5-ox)/s, (float64(Y)+0.5-oy)/s
			if px < 0 || py < 0 || px >= float64(vw) || py >= float64(vh) {
				copy(out[o:], clear[:])
				continue
			}
			edge := 0.5 / s
			v := [2]float64{min(max(px-crisp(d.Header.Shake[0]), edge), float64(vw)-edge), min(max(py-crisp(d.Header.Shake[1]), edge), float64(vh)-edge)}
			var hit, weak, world2 [2]float64
			var hasHit, hasWeak bool
			for i := 0; i < n; i++ {
				r := d.Class(i).Remainder
				ts := [2]float64{v[0] + crisp(r[0]), v[1] + crisp(r[1])}
				c := int(final[idx(ts)+3])
				if i == world {
					world2 = ts
				}
				if c == i {
					hit, hasHit = ts, true
					break
				}
				if c > i {
					weak, hasWeak = ts, true
				}
			}
			at := world2
			if hasWeak {
				at = weak
			}
			if hasHit {
				at = hit
			}
			col := final[idx(at) : idx(at)+3]
			u := (int(math.Floor(py))*vw + int(math.Floor(px))) * 4
			a := float64(ui[u+3]) / 255
			partial[Y*cw+X] = ui[u+3] != 0 && ui[u+3] != 255
			for c := 0; c < 3; c++ {
				out[o+c] = byte(math.Round((float64(col[c])/255*(1-a) + float64(ui[u+c])/255) * 255))
			}
			out[o+3] = 255
		}
	}
	return out, partial
}

// lit2DPresentScene fills a BUF sized scene with palette colours and a class pattern.
func lit2DPresentScene(w, h int, classes bool) lit2DScene {
	sc := lit2DScene{albedo: make([]byte, w*h*4), aux: make([]byte, w*h*4)}
	seed := uint32(99)
	for i := 0; i < w*h; i++ {
		seed = seed*1664525 + 1013904223
		c := lit2DColors[int(seed>>24)%len(lit2DColors)]
		sc.albedo[i*4], sc.albedo[i*4+1], sc.albedo[i*4+2], sc.albedo[i*4+3] = byte(c>>16), byte(c>>8), byte(c), 255
		if classes {
			sc.aux[i*4] = lit2DDepths[(i/3+i/w)%6]
		}
	}
	return sc
}

func lit2DUIPixels(w, h int) []byte {
	px := make([]byte, w*h*4)
	for i := 0; i < w*h; i++ {
		switch i % 3 {
		case 0: // opaque
			copy(px[i*4:], []byte{200, byte(20 * (i % 9)), 40, 255})
		case 1: // premultiplied half alpha
			copy(px[i*4:], []byte{100, 50, 20, 128})
		}
	}
	return px
}

func TestLit2DUnlitPresentWithClasses(t *testing.T) {
	lut := lit2DLUT(t)
	g := lut.GPUSnap(0.03)
	const vw, vh = 17, 11
	cases := []struct {
		name           string
		scale          int
		mountW, mountH int
		clear          [4]uint8
		whole          bool // remainders times the scale are whole device pixels
		shake          [2]float64
	}{
		{"scale4 letterbox whole remainders", 4, 72, 48, [4]uint8{9, 8, 7, 255}, true, [2]float64{0.5, -0.25}},
		{"scale4 rounded remainders", 4, 68, 44, [4]uint8{1, 2, 3, 255}, false, [2]float64{0.3, 0.3}},
		{"scale1 rounded remainders", 1, vw, vh, [4]uint8{0, 0, 0, 0}, false, [2]float64{1.2, -2.3}},
	}
	for _, backend := range lit2DBackends(t) {
		for _, c := range cases {
			t.Run(backend+"/"+c.name, func(t *testing.T) {
				sc := lit2DPresentScene(vw+2, vh+2, true)
				cam := lit2d.Camera{X: 10.5, Y: 5.5, Zoom: 1}
				parallax := [3][2]float64{{0.5, 0.5}, {1, 0.5}, {0.5, 1}} // remainders are multiples of 1/4
				if !c.whole {
					cam = lit2d.Camera{X: 10.3, Y: 5.77, Zoom: 1}
					parallax = [3][2]float64{{0.75, 0.75}, {0.5, 0.5}, {0.25, 0.25}}
				}
				ui := lit2DUIPixels(5, 4)
				uiRect := image.Rect(3, 2, 8, 6)
				frames := [][]byte{
					lit2DFrame(t, cam, func(f *lit2d.Frame) {
						lit2DClasses(f, parallax)
						f.Shake(c.shake[0], c.shake[1])
						f.UI(uiRect, ui)
					}),
					// No UI call: the texture keeps the first frame's UI.
					lit2DFrame(t, lit2d.Camera{X: cam.X + 0.25, Y: cam.Y + 0.5, Zoom: 1}, func(f *lit2d.Frame) { lit2DClasses(f, parallax) }),
				}
				// Single-class frames for the shift property; the first one erases the UI.
				single := func(c lit2d.Camera, erase bool) []byte {
					return lit2DFrame(t, c, func(f *lit2d.Frame) {
						f.Class(lit2d.ScrollClass{Kind: lit2d.ScrollWorld, Z: 0.5, Parallax: [2]float64{1, 1}})
						if erase {
							f.UI(image.Rect(0, 0, vw, vh), make([]byte, vw*vh*4))
						}
					})
				}
				data := lit2DPaletteData(g, map[string][]byte{"albedo": sc.albedo, "aux": sc.aux, "f0": frames[0], "f1": frames[1],
					"base": single(lit2d.Camera{X: 10, Y: 5, Zoom: 1}, true), "moved": single(lit2d.Camera{X: 10.5, Y: 5.75, Zoom: 1}, false)})
				browser := lit2DPageWith(t, backend, lit2DOptions{ViewW: vw, ViewH: vh, MountW: c.mountW, MountH: c.mountH, Clear: c.clear, Data: data})
				lit2DSetPalette(t, browser, g)
				browser.eval(t, `(async()=>{const h=window.__lit2d,fb=window.__fb;await h.upload(await fb('albedo'),'gAlbedo');await h.upload(await fb('aux'),'gAux');return true})()`, new(bool))
				submit := func(name string) []byte {
					browser.eval(t, `(async()=>{await window.__lit2d.submit(await window.__fb('`+name+`'));return true})()`, new(bool))
					out := browser.evalBytes(t, `window.__lit2d.capture()`)
					var size [2]int
					browser.eval(t, `[window.__lit2d.canvas.width,window.__lit2d.canvas.height]`, &size)
					if size != [2]int{c.mountW, c.mountH} {
						t.Fatalf("canvas is %v, want %dx%d", size, c.mountW, c.mountH)
					}
					return out
				}
				uiTex := make([]byte, vw*vh*4) // what the GPU's UI texture holds after the first frame
				for y := 0; y < 4; y++ {
					copy(uiTex[((2+y)*vw+3)*4:], ui[y*5*4:(y+1)*5*4])
				}
				for fi, wire := range frames {
					d, err := lit2d.DecodeFrame(wire)
					if err != nil {
						t.Fatal(err)
					}
					_, final := refSnap(t, lut, g, 0.03, d, sc, vw+2, vh+2)
					want, partial := refPresent(d, final, uiTex, vw, vh, c.scale, c.mountW, c.mountH, c.clear)
					got := submit(fmt.Sprintf("f%d", fi))
					exact, near := 0, 0
					for i := range want {
						diff := int(got[i]) - int(want[i])
						switch {
						case diff == 0:
							exact++
						case partial[i/4] && (diff == 1 || diff == -1):
							near++
						default:
							px := i / 4
							t.Fatalf("frame %d: canvas differs at (%d,%d) channel %d: got %d, want %d (partial UI alpha: %v)", fi, px%c.mountW, px/c.mountW, i%4, got[i], want[i], partial[px])
						}
					}
					t.Logf("%s frame %d: %d bytes equal, %d within one step under partial UI alpha", backend, fi, exact, near)
				}
				if c.scale != 4 || !c.whole {
					return
				}
				// The shift test: a class with remainder r moves by exactly r x scale device pixels.
				base, moved := submit("base"), submit("moved")
				mx, my := 2, 3 // 0.5 x 4 and 0.75 x 4
				ox, oy := (c.mountW-vw*c.scale)/2, (c.mountH-vh*c.scale)/2
				checked, changed := 0, 0
				for Y := oy; Y < oy+vh*c.scale-my; Y++ {
					for X := ox; X < ox+vw*c.scale-mx; X++ {
						a, b := moved[(Y*c.mountW+X)*4:(Y*c.mountW+X)*4+4], base[((Y+my)*c.mountW+X+mx)*4:((Y+my)*c.mountW+X+mx)*4+4]
						if a[0] != b[0] || a[1] != b[1] || a[2] != b[2] || a[3] != b[3] {
							t.Fatalf("shift test: moved(%d,%d) = %v, base(%d,%d) = %v", X, Y, a, X+mx, Y+my, b)
						}
						if x0 := base[(Y*c.mountW+X)*4:]; x0[0] != a[0] || x0[1] != a[1] || x0[2] != a[2] {
							changed++
						}
						checked++
					}
				}
				if changed == 0 {
					t.Fatal("shift test is vacuous: the moved image equals the unmoved one")
				}
				t.Logf("%s shift: %d device pixels move by exactly (%d,%d); %d of them differ from the unmoved image", backend, checked, mx, my, changed)
			})
		}
	}
}
