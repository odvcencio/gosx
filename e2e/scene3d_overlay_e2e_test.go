//go:build e2e

// Overlays on a real GPU. A gray plate faces the camera and hides a magenta ring that lies behind it. The test
// mounts the page once per case and counts magenta pixels inside the plate's screen area:
//
//	no overlay, ring behind the plate     none
//	OverlayAlways, ring behind the plate  a full ring
//	OverlayBias, ring far behind          none (the depth test still hides it)
//	no overlay, ring just inside the face none
//	OverlayBias, ring just inside the face a full ring (the bias wins against near-coplanar geometry)
//
// Both an instanced ring and a plain mesh ring run on WebGPU and on forced WebGL2.
//
// Run with a GPU runner and GOSX_WATER_E2E_REQUIRE_WEBGPU=1:
//
//	GOSX_WATER_E2E_REQUIRE_WEBGPU=1 /home/draco/work/.runtime/tools/gpu/gpu-chrome.sh run --lock-timeout 3600 -- go test -tags e2e -run TestOverlay -timeout 900s ./e2e/
package e2e

import (
	"bytes"
	"context"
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
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/runtimetest"
	"m31labs.dev/gosx/scene"

	"github.com/chromedp/cdproto/runtime"
	"github.com/chromedp/chromedp"
)

type overlayCase struct {
	name    string
	mode    scene.OverlayMode
	ringZ   float64
	visible bool
}

func overlaySceneJSON(t *testing.T, c overlayCase, instanced bool) string {
	t.Helper()
	nodes := []scene.Node{
		scene.Mesh{ID: "plate", Geometry: scene.BoxGeometry{Width: 2, Height: 2, Depth: 0.4}, Material: scene.StandardMaterial{Color: "#808080", Roughness: 0.9}},
		scene.AmbientLight{ID: "amb", Color: "#ffffff", Intensity: 0.5},
		scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.2, Direction: scene.Vec3(0, -0.3, -1)},
	}
	geometry := scene.TorusGeometry{Radius: 0.6, Tube: 0.02}
	material := scene.FlatMaterial{Color: "#ff00ff"}
	if instanced {
		nodes = append(nodes, scene.InstancedMesh{ID: "ring", Count: 1, Geometry: geometry, Material: material, Positions: []scene.Vector3{{Z: c.ringZ}}, Rotations: []scene.Euler{scene.Rotate(math.Pi/2, 0, 0)}, Overlay: c.mode})
	} else {
		nodes = append(nodes, scene.Mesh{ID: "ring", Geometry: geometry, Material: scene.StandardMaterial{Color: "#ff00ff", Emissive: 1}, Position: scene.Vec3(0, 0, c.ringZ), Rotation: scene.Rotate(math.Pi/2, 0, 0), Overlay: c.mode})
	}
	props := scene.Props{
		Camera: scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 8), FOV: 60, Near: 0.1, Far: 100},
		Graph:  scene.NewGraph(nodes...),
	}
	data, err := json.Marshal(props.SceneIR())
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func overlayServer(t *testing.T, sceneJSON string) (string, func()) {
	t.Helper()
	root := e2eRepoRoot(t)
	markup := fmt.Sprintf(decalPage, decalShotW, decalShotH, mustJSON(t, map[string]any{
		"width": decalShotW, "height": decalShotH, "responsive": false, "maxDevicePixelRatio": 1, "controls": "none",
		"shaded": true, "background": "#101820", "scene": json.RawMessage(sceneJSON),
	}))
	mux := http.NewServeMux()
	mux.Handle("/gosx/", http.StripPrefix("/gosx/", http.FileServer(http.Dir(filepath.Join(runtimetest.Root(t), "static", "gosx")))))
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(markup))
	})
	server := httptest.NewUnstartedServer(withHostCompat(t, root, mux.ServeHTTP))
	listener, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	server.Listener = listener
	server.Start()
	return fmt.Sprintf("http://localhost:%d", listener.Addr().(*net.TCPAddr).Port), server.Close
}

// magentaInPlate counts ring-colored pixels inside the plate's screen area. The 2 unit plate covers about 100 px
// (x 350..450, y 175..275 in the 800 x 450 shot); the test insets by 5 px. The ring has a 0.6 unit radius, so it
// lies wholly inside that area.
func magentaInPlate(img *image.NRGBA) int {
	count := 0
	for y := 180; y < 270; y++ {
		for x := 355; x < 445; x++ {
			p := img.NRGBAAt(x, y)
			if p.R > 150 && p.B > 150 && p.G < 90 {
				count++
			}
		}
	}
	return count
}

func TestOverlayStaysVisibleThroughNearerGeometryOnTheGPU(t *testing.T) {
	cases := []overlayCase{
		{"normal-behind", scene.OverlayNone, -1, false},
		{"always-behind", scene.OverlayAlways, -1, true},
		{"bias-far-behind", scene.OverlayBias, -1, false},
		{"normal-just-inside", scene.OverlayNone, 0.17, false},
		{"bias-just-inside", scene.OverlayBias, 0.17, true},
	}
	for _, backend := range decalBackends(t) {
		for _, instanced := range []bool{true, false} {
			kind := "mesh"
			if instanced {
				kind = "instanced"
			}
			t.Run(backend+"/"+kind, func(t *testing.T) {
				ctx, closeBrowser := decalBrowser(t, backend)
				defer closeBrowser()
				chromedp.ListenTarget(ctx, func(ev any) {
					if e, ok := ev.(*runtime.EventConsoleAPICalled); ok && (e.Type == runtime.APITypeWarning || e.Type == runtime.APITypeError) {
						parts := make([]string, 0, len(e.Args))
						for _, a := range e.Args {
							parts = append(parts, strings.Trim(string(a.Value), "\""))
						}
						t.Logf("page %s: %s", e.Type, strings.Join(parts, " "))
					}
				})
				for _, c := range cases {
					url, stop := overlayServer(t, overlaySceneJSON(t, c, instanced))
					overlayNavigate(t, ctx, url, backend)
					shot := decalShot(t, ctx)
					stop()
					if dir := os.Getenv("GOSX_OVERLAY_EVIDENCE"); dir != "" {
						var out bytes.Buffer
						_ = png.Encode(&out, shot)
						_ = os.MkdirAll(dir, 0o755)
						_ = os.WriteFile(filepath.Join(dir, backend+"-"+kind+"-"+c.name+".png"), out.Bytes(), 0o644)
					}
					var failure string
					_ = chromedp.Run(ctx, chromedp.Evaluate(`document.getElementById('s').getAttribute('data-gosx-scene3d-backend-error') || ''`, &failure))
					n := magentaInPlate(shot)
					t.Logf("%s/%s %s: magenta pixels inside the plate = %d", backend, kind, c.name, n)
					if failure != "" {
						t.Fatalf("%s: backend error %s", c.name, failure)
					}
					if c.visible && n < 300 {
						t.Errorf("%s: only %d ring pixels over the plate, want a visible ring", c.name, n)
					}
					if !c.visible && n > 30 {
						t.Errorf("%s: %d ring pixels over the plate, want the plate to hide the ring", c.name, n)
					}
				}
			})
		}
	}
}

// overlayNavigate loads a page and waits for the requested backend. When the page falls back to another backend it
// reports the backend error the page recorded, which decalNavigate does not.
func overlayNavigate(t *testing.T, ctx context.Context, url, backend string) {
	t.Helper()
	err := chromedp.Run(ctx, chromedp.Navigate(url))
	for i := 0; err != nil && strings.Contains(err.Error(), "ERR_CONNECTION_REFUSED") && i < 20; i++ {
		time.Sleep(500 * time.Millisecond)
		err = chromedp.Run(ctx, chromedp.Navigate(url))
	}
	if err != nil {
		t.Fatal(err)
	}
	want := "webgpu"
	if backend == "webgl2" {
		want = "webgl"
	}
	deadline := time.Now().Add(90 * time.Second)
	for time.Now().Before(deadline) {
		var state, failure string
		_ = chromedp.Run(ctx, chromedp.Evaluate(`window.mountError ? 'error:' + window.mountError : (window.mounted ? (document.getElementById('s').getAttribute('data-gosx-scene3d-backend') || 'none') : '')`, &state))
		_ = chromedp.Run(ctx, chromedp.Evaluate(`document.getElementById('s').getAttribute('data-gosx-scene3d-backend-error') || ''`, &failure))
		if state == want {
			return
		}
		if state != "" && state != "none" {
			t.Fatalf("backend %q, want %q; backend error: %s", state, want, failure)
		}
		time.Sleep(300 * time.Millisecond)
	}
	t.Fatal("scene did not mount")
}
