//go:build e2e

package e2e

import (
	"bytes"
	"crypto/sha256"
	"fmt"
	"image/png"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/island"
	"m31labs.dev/gosx/island/program"
	"m31labs.dev/gosx/runtimetest"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/server"
)

// engineProgram collects the nodes of a scene that runs in the client runtime.
type engineProgram struct{ engine.Program }

// node adds a node whose properties are fixed numbers, texts and booleans.
func (p *engineProgram) node(kind string, props map[string]any) {
	ids := map[string]program.ExprID{}
	for name, value := range props {
		expr := program.Expr{Op: program.OpLitFloat, Value: fmt.Sprint(value), Type: program.TypeFloat}
		switch value.(type) {
		case string:
			expr.Op, expr.Type = program.OpLitString, program.TypeString
		case bool:
			expr.Op, expr.Type = program.OpLitBool, program.TypeBool
		}
		p.Exprs = append(p.Exprs, expr)
		ids[name] = program.ExprID(len(p.Exprs) - 1)
	}
	node := engine.Node{Kind: kind, Props: ids}
	if kind == "mesh" {
		node.Geometry, node.Material = "box", "standard"
	}
	p.EngineNodes = append(p.EngineNodes, node)
}

// openEngineProgram shows p in a 600x300 scene on both backends and calls check with each page.
func openEngineProgram(t *testing.T, p *engineProgram, props scene.Props, check func(*testing.T, *browserPage)) {
	t.Helper()
	root := e2eRepoRoot(t)
	wasm := filepath.Join(t.TempDir(), "runtime.wasm")
	build := exec.Command("go", "build", "-o", wasm, "./client/wasm")
	build.Dir = root
	build.Env = append(os.Environ(), "GOOS=js", "GOARCH=wasm", "GOWORK=off")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build the runtime: %v\n%s", err, out)
	}
	runtime, err := os.ReadFile(wasm)
	if err != nil {
		t.Fatal(err)
	}
	goroot, err := exec.Command("go", "env", "GOROOT").Output()
	if err != nil {
		t.Fatal(err)
	}
	data, err := engine.EncodeProgramJSON(&p.Program)
	if err != nil {
		t.Fatal(err)
	}
	yes := true
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			props := props
			props.Width, props.Height, props.Background, props.ProgramRef, props.Controls = 600, 300, "#000000", "/program.json", "none"
			props.Environment = scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1, ToneMapping: "none"}
			flags := map[string]any{"use-gl": "angle", "use-angle": "swiftshader", "enable-unsafe-swiftshader": true}
			if backend == "webgl" {
				props.ForceWebGL, props.RequireWebGL = &yes, &yes
			} else {
				props.PreferWebGPU = &yes
				flags = softwareWebGPUFlags()
			}
			renderer := island.NewRenderer("engine-program")
			renderer.SetRuntime("/gosx/runtime.wasm", fmt.Sprintf("%x", sha256.Sum256(runtime)), int64(len(runtime)))
			body := gosx.RenderHTML(renderer.RenderEngine(props.EngineConfig(), gosx.Text("")))
			html := "<!doctype html><html><head>" + gosx.RenderHTML(renderer.PageHead()) + "</head><body>" + body + "</body></html>"
			app := server.New()
			app.SetRuntimeRoot(runtimetest.Root(t))
			t.Cleanup(island.ResetManifestRoot)
			scripts := app.Build()
			host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/":
					w.Header().Set("Content-Type", "text/html; charset=utf-8")
					_, _ = io.WriteString(w, html)
				case "/program.json":
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write(data)
				case "/gosx/runtime.wasm":
					w.Header().Set("Content-Type", "application/wasm")
					_, _ = w.Write(runtime)
				case "/gosx/wasm_exec.js":
					http.ServeFile(w, r, filepath.Join(strings.TrimSpace(string(goroot)), "lib", "wasm", "wasm_exec.js"))
				default:
					scripts.ServeHTTP(w, r)
				}
			}))
			t.Cleanup(host.Close)
			url := host.URL
			if e2eWindowsRelay() {
				url = e2eExposeToWindows(t, url)
			}
			page := newBrowserPage(t, e2eChromePath(t), flags, 1000, 800, "", 2*time.Minute)
			page.navigate(t, url)
			page.waitFor(t, fmt.Sprintf(`document.querySelector('[data-gosx-scene3d-renderer=%q]') !== null`, backend), time.Minute, "the scene to start on "+backend)
			check(t, page)
			if errors := page.PageErrors(); len(errors) > 0 {
				t.Errorf("the page threw: %v", errors)
			}
		})
	}
}

// engineProgramSpot is a point in the scene and the colour that the picture shows there.
type engineProgramSpot struct {
	x, y, z float64
	color   [3]float64
}

// showsSpots waits until the canvas shows every spot. project places a point relative to the
// middle of the canvas, in canvas heights.
func (p *browserPage) showsSpots(t *testing.T, project func(x, y, z float64) (float64, float64), spots []engineProgramSpot) {
	t.Helper()
	var middle []float64
	p.eval(t, `(box => [box.left + box.width / 2, box.top + box.height / 2, box.height])(document.querySelector('canvas').getBoundingClientRect())`, &middle)
	var got [][3]float64
	drawn := func() bool {
		var shot []byte
		p.run(t, chromedp.CaptureScreenshot(&shot))
		picture, err := png.Decode(bytes.NewReader(shot))
		if err != nil {
			t.Fatal(err)
		}
		ok := true
		got = got[:0]
		for _, spot := range spots {
			x, y := project(spot.x, spot.y, spot.z)
			r, g, b, _ := picture.At(int(middle[0]+x*middle[2]), int(middle[1]+y*middle[2])).RGBA()
			color := [3]float64{float64(r >> 8), float64(g >> 8), float64(b >> 8)}
			for c, want := range spot.color {
				ok = ok && math.Abs(color[c]-want) <= 8
			}
			got = append(got, color)
		}
		return ok
	}
	for deadline := time.Now().Add(20 * time.Second); !drawn(); time.Sleep(100 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("the spots %v show %v\n%s", spots, got, p.Console())
		}
	}
}

// The first mesh has the first material and the first vertex, two zeros that the browser
// needs in the JSON of a frame.
func TestEngineProgramDrawsItsFirstMesh(t *testing.T) {
	var boxes engineProgram
	var spots []engineProgramSpot
	for i, color := range [][3]float64{{255, 32, 32}, {32, 255, 32}, {32, 32, 255}} {
		x := float64(2*i - 2)
		boxes.node("mesh", map[string]any{"x": x, "color": hexColor(color), "wireframe": false})
		spots = append(spots, engineProgramSpot{x: x, color: color})
	}
	openEngineProgram(t, &boxes, scene.Props{}, func(t *testing.T, page *browserPage) {
		page.showsSpots(t, func(x, _, _ float64) (float64, float64) { return 0.12 * x, 0 }, spots)
	})
}

// TestEngineProgramCameras looks at a near and a far box with a label on each. The runtime
// places the labels and leaves out what the camera cannot see, and the page draws the boxes.
func TestEngineProgramCameras(t *testing.T) {
	red, green, black := [3]float64{255, 32, 32}, [3]float64{32, 255, 32}, [3]float64{}
	var p engineProgram
	p.node("mesh", map[string]any{"x": -1.5, "z": 2, "size": 1, "color": hexColor(red), "wireframe": false})
	p.node("mesh", map[string]any{"x": 1.5, "z": -10, "size": 1, "color": hexColor(green), "wireframe": false})
	p.node("label", map[string]any{"x": -1.5, "y": 1.2, "z": 2, "text": "near"})
	p.node("label", map[string]any{"x": 1.5, "y": 1.2, "z": -10, "text": "far"})
	// The front faces are at z 2.5 and -9.5, and each reaches 0.5 to every side.
	spots := []engineProgramSpot{
		{-1.5, 0, 2.5, red}, {-1.9, 0.4, 2.5, red}, {-2.1, 0, 2.5, black}, {-1.5, -0.6, 2.5, black},
		{1.5, 0, -9.5, green}, {1.9, -0.4, -9.5, green}, {2.2, 0, -9.5, black}, {1.5, -0.7, -9.5, black},
	}
	eye := scene.Vector3{Z: 8}
	for _, c := range []struct {
		name    string
		props   scene.Props
		project func(x, y, z float64) (float64, float64)
	}{
		{"perspective", scene.Props{Camera: scene.PerspectiveCamera{Position: eye, FOV: 50}}, func(x, y, z float64) (float64, float64) {
			perHeight := 2 * math.Tan(25*math.Pi/180) * (eye.Z - z)
			return x / perHeight, -y / perHeight
		}},
		{"orthographic", scene.Props{OrthographicCamera: &scene.OrthographicCamera{Position: eye, Left: -4, Right: 4, Top: 2, Bottom: -2, Near: 0.1, Far: 100}}, func(x, y, _ float64) (float64, float64) {
			return x / 4, -y / 4
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			openEngineProgram(t, &p, c.props, func(t *testing.T, page *browserPage) {
				page.showsSpots(t, c.project, spots)
				// The bottom of a label is the same distance above its point at every depth.
				near, far := scene.Vector3{X: -1.5, Y: 1.2, Z: 2}, scene.Vector3{X: 1.5, Y: 1.2, Z: -10}
				var want [4]float64
				want[0], want[1] = c.project(near.X, near.Y, near.Z)
				want[2], want[3] = c.project(far.X, far.Y, far.Z)
				placed := fmt.Sprintf(`(() => {
					const canvas = document.querySelector('canvas').getBoundingClientRect();
					const at = [...document.querySelectorAll('[data-gosx-scene-label]')].flatMap(label => {
						const box = label.getBoundingClientRect();
						return [(box.left + box.width / 2 - canvas.left - canvas.width / 2) / canvas.height, (box.bottom + 14 - canvas.top - canvas.height / 2) / canvas.height];
					});
					window.labelsAt = at;
					return at.length === 4 && %s.every((want, i) => Math.abs(at[i] - want) < 0.01);
				})()`, strings.ReplaceAll(fmt.Sprint(want), " ", ", "))
				if !page.pollFor(placed, 20*time.Second) {
					var got []float64
					page.eval(t, `window.labelsAt`, &got)
					t.Errorf("the labels are at %.3f, want %.3f", got, want)
				}
			})
		})
	}
}

func hexColor(color [3]float64) string {
	return fmt.Sprintf("#%02x%02x%02x", int(color[0]), int(color[1]), int(color[2]))
}
