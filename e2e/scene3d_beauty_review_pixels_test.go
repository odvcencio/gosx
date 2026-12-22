//go:build e2e

package e2e

import (
	"bytes"
	"image"
	"image/png"
	"math"
	"testing"
	"time"

	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/scene"
)

// decodeShot returns the canvas as the page shows it.
func decodeShot(t *testing.T, browser *browserPage) image.Image {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(browser.screenshotElement(t, "canvas")))
	if err != nil {
		t.Fatal(err)
	}
	return img
}

// beautyPage mounts props on WebGPU and waits for the first pictures.
func beautyPage(t *testing.T, root string, props scene.Props) *browserPage {
	t.Helper()
	props.PreferWebGPU = scene.Bool(true)
	browser := renderUpgradeBrowser(t, "webgpu", 320, 320, recordPassLabels)
	browser.navigate(t, renderUpgradeServer(t, root, renderUpgradePage(t, "beauty", 320, 320, props))+"/")
	assertCanvasPixelsRendered(t, browser, "webgpu", "beauty")
	return browser
}

func mountAttribute(t *testing.T, browser *browserPage, name string) (value string) {
	t.Helper()
	browser.eval(t, `document.getElementById("beauty").getAttribute("`+name+`") || ""`, &value)
	return value
}

// A mirror beside glass: the mirrored pass holds the frame bind group, and with
// it the transmission texture, which a resize replaces. Two equal cubes are one
// instanced batch, which the mirror draws with that full group.
func TestScene3DMirrorGlassResizePixels(t *testing.T) {
	root := e2eRepoRoot(t)
	props := mirrorSceneProps(&scene.PlanarReflectorConfig{Enabled: true, MirrorNode: "floor"})
	props.AdaptiveQuality = scene.Bool(false) // the lowest quality tier, which slow software frames reach, has no screen transmission
	cube := func(id string, x float64, material scene.Material) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.CubeGeometry{Size: 0.5}, Position: scene.Vector3{X: x, Y: 0.6, Z: 1}, Material: material}
	}
	props.Graph.Nodes = append(props.Graph.Nodes,
		cube("glass", 0, scene.StandardMaterial{Color: "#ffffff", Roughness: 0.05, Transmission: 0.9}),
		cube("twin-a", -2.2, scene.StandardMaterial{Color: "#c0c0c0"}),
		cube("twin-b", 2.2, scene.StandardMaterial{Color: "#c0c0c0"}))
	browser := beautyPage(t, root, props)
	requirePass(t, browser, "planar-reflector-mirror")
	var ignored bool
	for _, width := range []string{"280px", "300px", "260px"} {
		browser.eval(t, `(async () => {
			document.getElementById("beauty").style.width = "`+width+`";
			for (let i = 0; i < 45; i++) await new Promise((r) => requestAnimationFrame(r));
			return true;
		})()`, &ignored)
	}
	if failed := mountAttribute(t, browser, "data-gosx-scene3d-webgpu-pipeline-failed"); failed != "" {
		t.Errorf("a resize failed a WebGPU pass: %s\n%s", failed, browser.Console())
	}
	if got := mountAttribute(t, browser, "data-gosx-scene3d-transmission"); got != "screen" {
		t.Errorf("glass transmission after a resize = %q, want screen", got)
	}
}

// Optics must leave a flat background as authored, and a transparent canvas
// transparent.
func TestScene3DOpticsBackgroundPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	for _, mode := range []struct {
		name        string
		toneMapping string
		optics      *scene.OpticsConfig
	}{
		{"tone-mapping-agx", "agx", nil},
		{"optics-agx", "", &scene.OpticsConfig{Enabled: true}},
		{"optics-pbr-neutral", "", &scene.OpticsConfig{Enabled: true, ToneMapping: "pbr-neutral"}},
	} {
		for background, want := range map[string][3]int{"#336699": {51, 102, 153}, "#ff00ff": {255, 0, 255}, "transparent": {0, 200, 0}} {
			props := opticsSceneProps(mode.optics)
			props.Environment.ToneMapping = mode.toneMapping
			props.Background = background
			browser := beautyPage(t, root, props)
			requirePass(t, browser, "gosx-optics-tonemap")
			var ignored bool
			// A green page shows through a transparent canvas.
			browser.eval(t, `(document.documentElement.style.background = document.body.style.background = "#00c800", true)`, &ignored)
			time.Sleep(300 * time.Millisecond)
			corner := colourAt(decodeShot(t, browser), image.Pt(4, 4))
			for i := range corner {
				if d := corner[i] - want[i]; d > 3 || d < -3 {
					t.Errorf("%s, background %s: corner = %v, want %v", mode.name, background, corner, want)
					break
				}
			}
		}
	}
}

// The mirror floor helper and the flagship showroom must show their reflection.
func TestScene3DMirrorHelperPixels(t *testing.T) {
	root := e2eRepoRoot(t)
	props := mirrorSceneProps(nil)
	floor := scene.EnableMirrorFloor(&props, scene.MirrorFloorOptions{Width: 8, Depth: 8})
	nodes := []scene.Node{floor}
	for _, node := range props.Graph.Nodes {
		if mesh, ok := node.(scene.Mesh); !ok || mesh.ID != "floor" {
			nodes = append(nodes, node)
		}
	}
	props.Graph.Nodes = nodes
	shot := shootBeauty(t, root, "mirror-helper", "planar-reflector-mirror", props)
	at := mirrorScreen(-1.2, -1.2, 0)
	if got := colourAt(shot.img, at); got[0] < got[1]+30 || got[0] < got[2]+30 {
		t.Errorf("no ball reflection on the helper's floor at %v: %v", at, got)
	}

	flagship := scene.NewFlagshipShowroom().Build()
	browser := beautyPage(t, root, flagship)
	requirePass(t, browser, "planar-reflector-mirror")
	for name, want := range map[string]string{
		"data-gosx-scene3d-planar-reflector":  "active",
		"data-gosx-scene3d-studio-ibl":        "active",
		"data-gosx-scene3d-renderer-fallback": "",
		"data-gosx-scene3d-backend":           "webgpu",
	} {
		if got := mountAttribute(t, browser, name); got != want {
			t.Errorf("flagship %s = %q, want %q", name, got, want)
		}
	}
}

// A probe far from a chrome sphere must not take the studio light away from it.
func TestScene3DStudioProbePixels(t *testing.T) {
	root := e2eRepoRoot(t)
	files, env := e2eSceneFiles(t, func(ibl.Vec3) (float64, float64, float64) { return 0.5, 0, 0 })
	probe := scene.EnvironmentProbe{ID: "far", Position: scene.Vec3(20, 0, 0),
		Influence: scene.ProbeBounds{Min: scene.Vec3(18, -2, -2), Max: scene.Vec3(22, 2, 2)}, IBL: env}
	props := studioSphereProps(&scene.StudioIBLConfig{Enabled: true})
	alone := shootBeauty(t, root, "studio-no-probe", "studio-ibl-generate-pass", props)
	props.Environment.Probes = []scene.EnvironmentProbe{probe}
	both := shootBeauty(t, root, "studio-far-probe", "studio-ibl-generate-pass", props, files)
	sphere := image.Rect(130, 60, 190, 125)
	mean := func(img image.Image) (sum float64) {
		for y := sphere.Min.Y; y < sphere.Max.Y; y++ {
			for x := sphere.Min.X; x < sphere.Max.X; x++ {
				sum += lumaAt(img, x, y)
			}
		}
		return sum / float64(sphere.Dx()*sphere.Dy())
	}
	if a, b := mean(alone.img), mean(both.img); math.Abs(a-b) > 6 {
		t.Errorf("the sphere's mean brightness is %.1f with the studio alone and %.1f beside a distant probe", a, b)
	}
}
