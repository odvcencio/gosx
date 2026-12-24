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

// stillWebGPUShot mounts a still WebGPU scene and returns its canvas once two
// screenshots in a row match. patch edits the lowered scene record.
func stillWebGPUShot(t *testing.T, init string, patch func(sceneIR, environment map[string]any), nodes ...scene.Node) (image.Image, map[string]string) {
	t.Helper()
	yes, no := true, false
	raw, err := json.Marshal(scene.Props{
		Width: 320, Height: 240, Background: "#506070", AutoRotate: &no, PreferWebGPU: &yes,
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 1.5, Z: 6}, Rotation: scene.Euler{X: -0.2}, FOV: 55, Near: 0.1, Far: 100},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.35},
		Graph: scene.NewGraph(append(nodes,
			scene.DirectionalLight{ID: "sun", Color: "#fff5e0", Intensity: 2.5, Direction: scene.Vector3{X: -0.4, Y: -0.8, Z: -0.5}})...),
	})
	if err != nil {
		t.Fatal(err)
	}
	var props map[string]any
	if err := json.Unmarshal(raw, &props); err != nil {
		t.Fatal(err)
	}
	record, _ := props["scene"].(map[string]any)
	environment, _ := record["environment"].(map[string]any)
	if environment == nil {
		t.Fatalf("no scene environment: %v", props)
	}
	patch(record, environment)

	url := renderUpgradeServer(t, e2eRepoRoot(t), renderUpgradePage(t, "still-root", 320, 240, props))
	browser := renderUpgradeBrowser(t, "webgpu", 320, 240, recordWGPUErrors+init)
	browser.navigate(t, url+"/")
	var last []byte
	same := 0
	for deadline := time.Now().Add(60 * time.Second); same < 3; time.Sleep(500 * time.Millisecond) {
		if time.Now().After(deadline) {
			var mirrorState string
			browser.eval(t, `document.querySelector('[data-gosx-scene3d-mounted]')?.getAttribute("data-gosx-scene3d-planar-reflector") || ""`, &mirrorState)
			t.Fatalf("the picture never settled (mirror=%q console=%s)", mirrorState, browser.Console())
		}
		var mounted bool
		// A mirror reports "pending" while its own pipelines compile.
		browser.eval(t, `(() => { const m = document.querySelector('[data-gosx-scene3d-mounted]'); return Boolean(m) && m.getAttribute("data-gosx-scene3d-planar-reflector") !== "pending"; })()`, &mounted)
		if !mounted {
			continue
		}
		var shot []byte
		if err := chromedp.Run(browser.ctx, chromedp.Screenshot("canvas", &shot, chromedp.ByQuery)); err != nil {
			t.Fatal(err)
		}
		if bytes.Equal(shot, last) {
			same++
		} else {
			same, last = 0, shot
		}
	}
	img, err := png.Decode(bytes.NewReader(last))
	if err != nil {
		t.Fatal(err)
	}
	state := map[string]string{}
	browser.eval(t, `(() => { const m = document.querySelector('[data-gosx-scene3d-mounted]'); return Object.fromEntries([...m.attributes].map((a) => [a.name.replace("data-gosx-scene3d-", ""), a.value])); })()`, &state)
	var errs []string
	browser.eval(t, `window.__wgpuErrors || []`, &errs)
	if len(errs) > 0 || len(browser.PageErrors()) > 0 {
		t.Fatalf("validation=%v pageErrors=%v", errs, browser.PageErrors())
	}
	if state["backend"] != "webgpu" {
		t.Fatalf("backend = %q, fallback = %q (console=%s)", state["backend"], state["fallback-reason"], browser.Console())
	}
	return img, state
}

func stillBox() scene.Node {
	return scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 2, Height: 2, Depth: 2}, Rotation: scene.Euler{Y: 0.6}, Material: scene.StandardMaterial{Color: "#e6855c", Roughness: 0.4}}
}

// midBoxes are overlapping grey boxes with no channel near black or white:
// RCAS leaves a pixel alone when one of its channels clips.
func midBoxes() []scene.Node {
	var nodes []scene.Node
	for i, color := range []string{"#909890", "#606878", "#b0a8a0"} {
		nodes = append(nodes, scene.Mesh{ID: color, Geometry: scene.BoxGeometry{Width: 1.6, Height: 1.6, Depth: 1.6}, Position: scene.Vector3{X: float64(i-1) * 1.1, Z: float64(i) * -0.3}, Rotation: scene.Euler{Y: 0.6}, Material: scene.StandardMaterial{Color: color, Roughness: 0.9}})
	}
	return nodes
}

func postEffects(effects ...map[string]any) func(map[string]any, map[string]any) {
	return func(record, _ map[string]any) {
		list := []any{}
		for _, effect := range effects {
			list = append(list, effect)
		}
		record["postEffects"] = list
	}
}

// TestScene3DSharpenPixels checks that a sharpen effect draws on WebGPU.
func TestScene3DSharpenPixels(t *testing.T) {
	tone := map[string]any{"kind": "toneMapping", "mode": "aces", "exposure": 1.0}
	plain, _ := stillWebGPUShot(t, "", postEffects(tone), midBoxes()...)
	sharp, _ := stillWebGPUShot(t, "", postEffects(tone, map[string]any{"kind": "sharpen", "strength": 1, "clamp": 0.01}), midBoxes()...)
	if n := differingPixels(plain, sharp, 2); n < 100 {
		t.Fatalf("sharpen changed %d pixels, want its edges to change", n)
	}
}

// TestScene3DOpticsAgXPixels checks that environment.optics maps an AgX tone
// effect the way it maps any other tone effect.
func TestScene3DOpticsAgXPixels(t *testing.T) {
	shot := func(mode string, optics bool) image.Image {
		img, _ := stillWebGPUShot(t, "", func(record, environment map[string]any) {
			postEffects(map[string]any{"kind": "toneMapping", "mode": mode, "exposure": 1.0})(record, environment)
			if optics {
				environment["optics"] = map[string]any{"enabled": true, "toneMapping": "pbr-neutral"}
			}
		}, stillBox())
		return img
	}
	aces, agx, builtin := shot("aces", true), shot("agx", true), shot("agx", false)
	if n := differingPixels(agx, builtin, 4); n < 1000 {
		t.Fatalf("optics changed %d pixels of the AgX picture", n)
	}
	if n := differingPixels(aces, agx, 4); n > 100 {
		t.Fatalf("with optics on, the AgX and ACES effects differ in %d pixels", n)
	}
}

// TestScene3DMirrorGlassPixels checks that a planar mirror stays behind glass
// when the scene can replay a render bundle: the picture must match the one
// drawn with bundles off.
func TestScene3DMirrorGlassPixels(t *testing.T) {
	half := 0.5
	nodes := []scene.Node{
		scene.Mesh{ID: "mirror", Geometry: scene.PlaneGeometry{Width: 7, Height: 7}, Position: scene.Vector3{Y: -1}, Material: scene.StandardMaterial{Color: "#404040", Roughness: 0.4}},
		scene.Mesh{ID: "column", Geometry: scene.BoxGeometry{Width: 0.5, Height: 2, Depth: 0.5}, Position: scene.Vector3{Z: -0.2}, Material: scene.StandardMaterial{Color: "#ff4040"}},
		scene.Mesh{ID: "glass", Geometry: scene.BoxGeometry{Width: 2, Height: 1.2, Depth: 0.1}, Position: scene.Vector3{Y: -0.4, Z: 1.5}, Material: scene.StandardMaterial{Color: "#20e040", Opacity: &half, BlendMode: scene.BlendAlpha}},
	}
	mirror := func(_, environment map[string]any) {
		environment["planarReflector"] = map[string]any{"enabled": true, "mirrorNode": "mirror"}
	}
	direct, directState := stillWebGPUShot(t, `window.__gosx_scene3d_webgpu_render_bundles = false;`, mirror, nodes...)
	bundled, state := stillWebGPUShot(t, "", mirror, nodes...)
	if state["planar-reflector"] != "active" {
		t.Fatalf("mirror state = %q", state["planar-reflector"])
	}
	plain, _ := stillWebGPUShot(t, "", func(_, _ map[string]any) {}, nodes...)
	if n := differingPixels(plain, direct, 8); n < 1000 {
		t.Fatalf("the mirror changed %d pixels", n)
	}
	t.Logf("mirror %d px, bundled against direct %d px, bundle states direct=%q bundled=%q", differingPixels(plain, direct, 8), differingPixels(direct, bundled, 8), directState["webgpu-bundle-state"], state["webgpu-bundle-state"])
	if n := differingPixels(direct, bundled, 8); n > 100 {
		t.Fatalf("bundled and direct frames differ in %d pixels", n)
	}
}
