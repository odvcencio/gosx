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

// TestEngineProgramDrawsItsFirstMesh runs a scene as an engine program in the client
// runtime. The first mesh has the first material and the first vertex, two zeros that the
// browser needs in the JSON of a frame.
func TestEngineProgramDrawsItsFirstMesh(t *testing.T) {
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

	colors := [][3]float64{{255, 32, 32}, {32, 255, 32}, {32, 32, 255}}
	var boxes engine.Program
	literal := func(op program.OpCode, value string, kind program.ExprType) program.ExprID {
		boxes.Exprs = append(boxes.Exprs, program.Expr{Op: op, Value: value, Type: kind})
		return program.ExprID(len(boxes.Exprs) - 1)
	}
	for i, color := range colors {
		boxes.EngineNodes = append(boxes.EngineNodes, engine.Node{Kind: "mesh", Geometry: "box", Material: "standard",
			Props: map[string]program.ExprID{
				"x":         literal(program.OpLitFloat, fmt.Sprint(2*i-2), program.TypeFloat),
				"color":     literal(program.OpLitString, fmt.Sprintf("#%02x%02x%02x", int(color[0]), int(color[1]), int(color[2])), program.TypeString),
				"wireframe": literal(program.OpLitBool, "false", program.TypeBool),
			}})
	}
	data, err := engine.EncodeProgramJSON(&boxes)
	if err != nil {
		t.Fatal(err)
	}

	yes := true
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			props := scene.Props{Width: 600, Height: 300, Background: "#000000", ProgramRef: "/boxes.json", Controls: "none",
				Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1, ToneMapping: "none"}}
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
			page := "<!doctype html><html><head>" + gosx.RenderHTML(renderer.PageHead()) + "</head><body>" + body + "</body></html>"
			app := server.New()
			app.SetRuntimeRoot(runtimetest.Root(t))
			t.Cleanup(island.ResetManifestRoot)
			scripts := app.Build()
			host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/":
					w.Header().Set("Content-Type", "text/html; charset=utf-8")
					_, _ = io.WriteString(w, page)
				case "/boxes.json":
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
			p := newBrowserPage(t, e2eChromePath(t), flags, 1000, 800, "", 2*time.Minute)
			p.navigate(t, url)
			p.waitFor(t, fmt.Sprintf(`document.querySelector('[data-gosx-scene3d-renderer=%q]') !== null`, backend), time.Minute, "the scene to start on "+backend)

			// The boxes stand side by side, 0.24 of the canvas height apart, around its middle.
			var middle []float64
			p.eval(t, `(box => [box.left + box.width / 2, box.top + box.height / 2, box.height])(document.querySelector('canvas').getBoundingClientRect())`, &middle)
			var got [3][3]float64
			drawn := func() bool {
				var shot []byte
				p.run(t, chromedp.CaptureScreenshot(&shot))
				picture, err := png.Decode(bytes.NewReader(shot))
				if err != nil {
					t.Fatal(err)
				}
				ok := true
				for i, want := range colors {
					r, g, b, _ := picture.At(int(middle[0]+0.24*middle[2]*float64(i-1)), int(middle[1])).RGBA()
					got[i] = [3]float64{float64(r >> 8), float64(g >> 8), float64(b >> 8)}
					for c := range want {
						ok = ok && math.Abs(got[i][c]-want[c]) <= 8
					}
				}
				return ok
			}
			for deadline := time.Now().Add(20 * time.Second); !drawn(); time.Sleep(100 * time.Millisecond) {
				if time.Now().After(deadline) {
					t.Fatalf("the boxes show %v, want %v\n%s", got, colors, p.Console())
				}
			}
			if errors := p.PageErrors(); len(errors) > 0 {
				t.Errorf("the page threw: %v", errors)
			}
		})
	}
}
