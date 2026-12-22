//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/chromedp/cdproto/emulation"
	"github.com/chromedp/chromedp"
	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/runtimetest"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/shadergraph"
)

// deformableStudioRadiance builds a high-contrast photography studio HDRI with
// dark slate surroundings, a warm key overhead softbox, a cool cyan-blue rim
// strip, and a subtle warm floor bounce so metallic shells gleam cleanly.
func deformableStudioRadiance(d ibl.Vec3) (float64, float64, float64) {
	r, g, b := 0.07, 0.08, 0.11
	if d.Y < 0 {
		t := math.Min(1, -d.Y)
		r += 0.06 * t
		g += 0.055 * t
		b += 0.05 * t
	}
	// Warm overhead key softbox
	if d.Y > 0.45 && d.X > -0.65 && d.X < 0.35 && d.Z > -0.55 && d.Z < 0.65 {
		r += 3.2
		g += 2.95
		b += 2.5
	}
	// Cool right-back rim strip for silhouette highlights on metal & velvet
	if d.X > 0.35 && d.Z > 0.15 && d.Y > -0.1 && d.Y < 0.75 {
		r += 0.75
		g += 1.25
		b += 2.1
	}
	// Subtle front fill card so shadowed gold facets keep rich warmth
	if d.Z > 0.65 && math.Abs(d.X) < 0.55 && d.Y > -0.15 && d.Y < 0.55 {
		r += 0.55
		g += 0.50
		b += 0.44
	}
	return r, g, b
}

type deformableStatsSnapshot struct {
	SystemsCreated        int     `json:"systemsCreated"`
	Steps                 int     `json:"steps"`
	Draws                 int     `json:"draws"`
	ShadowDraws           int     `json:"shadowDraws"`
	WeightsLoaded         int     `json:"weightsLoaded"`
	WeightsFailed         int     `json:"weightsFailed"`
	ActiveCount           int     `json:"activeCount"`
	LastModelArch         string  `json:"lastModelArch"`
	LastLatentDim         int     `json:"lastLatentDim"`
	LastPassesEncoded     float64 `json:"lastPassesEncoded"`
	LastDispatchesEncoded int     `json:"lastDispatchesEncoded"`
	PipelineCompiles      int     `json:"pipelineCompiles"`
	PipelineCacheHits     int     `json:"pipelineCacheHits"`
	AvgStepCpuMs          float64 `json:"avgStepCpuMs"`
}

const deformableStagePage = `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;background:#0c111b;overflow:hidden}#s{width:%dpx;height:%dpx}</style></head><body>
<div id="s"></div>
<script src="/gosx/host-compat.js"></script>
<script src="/gosx/bootstrap-runtime.js"></script>
<script data-gosx-script="feature-scene3d"
 data-gosx-scene3d-webgl-url="/gosx/bootstrap-feature-scene3d-webgl.js"
 data-gosx-scene3d-webgpu-url="/gosx/bootstrap-feature-scene3d-webgpu.js"
 data-gosx-scene3d-deformable-url="/gosx/bootstrap-feature-scene3d-deformable.js"
 data-gosx-scene3d-selena-lighting-url="/gosx/bootstrap-feature-scene3d-selena-lighting.js"
 data-gosx-scene3d-terrain-url="/gosx/bootstrap-feature-scene3d-terrain.js"
 data-gosx-scene3d-postfx-webgpu-url="/gosx/bootstrap-feature-scene3d-postfx-webgpu.js"
 data-gosx-scene3d-command-url="/gosx/bootstrap-feature-scene3d-command.js"
 data-gosx-scene3d-model-hydration-url="/gosx/bootstrap-feature-scene3d-model-hydration.js"
 data-gosx-scene3d-model-preparation-url="/gosx/bootstrap-feature-scene3d-model-preparation.js"
 data-gosx-scene3d-gltf-url="/gosx/bootstrap-feature-scene3d-gltf.js"
 data-gosx-scene3d-animation-url="/gosx/bootstrap-feature-scene3d-animation.js"
 data-gosx-scene3d-animation-graph-url="/gosx/bootstrap-feature-scene3d-animation-graph.js"
 src="/gosx/bootstrap-feature-scene3d.js"></script>
<script>
window.__gosx_scene3d_render_truth = true;
window.stageHandle = null;
window.mounted = false;
const rawProps = %s;
if (rawProps && rawProps.scene && rawProps.scene.shaderLib && typeof rawProps.scene.shaderLib === 'object') {
  const lib = rawProps.scene.shaderLib;
  const fields = ['customVertex', 'customFragment', 'customVertexWGSL', 'customFragmentWGSL', 'specularFragmentGLSL', 'specularFragmentWGSL'];
  for (const col of ['objects', 'models', 'instancedGLBMeshes', 'instancedMeshes', 'points', 'materials']) {
    const items = rawProps.scene[col];
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      for (const f of fields) {
        const refKey = f + 'Ref';
        if (typeof item[refKey] === 'string') {
          if (typeof lib[item[refKey]] === 'string') item[f] = lib[item[refKey]];
          delete item[refKey];
        }
      }
    }
  }
  delete rawProps.scene.shaderLib;
}
window.ready = window.__gosx_engine_factories.GoSXScene3D({
  mount: document.getElementById('s'),
  emit() {},
  props: rawProps
}).then(handle => {
  window.stageHandle = handle;
  window.mounted = true;
}).catch(error => {
  window.mountError = String(error && error.stack || error);
});
</script></body></html>`

var allTopRowPins = []int{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20}
var grommetTopPins = []int{0, 1, 2, 9, 10, 11, 18, 19, 20}

func deformableTriadProps(withPostFX bool, mllURL string, envIBL scene.EnvironmentIBL) scene.Props {
	no, yes := false, true
	solver := func() scene.DeformableSolverConfig {
		cfg := scene.DeformableSolverConfig{
			CollisionMode: scene.DeformableCollisionDAT,
			Substeps:      2,
			Iterations:    10,
			ContactRadius: 0.018,
			QueryRadius:   0.055,
			DATRelaxation: 0.84,
		}
		if mllURL != "" {
			cfg.OptimizerModel = mllURL
		}
		return cfg
	}

	var effects []scene.PostEffect
	if withPostFX {
		effects = []scene.PostEffect{
			scene.Tonemap{Mode: scene.TonemapAgX, Exposure: 1.05},
		}
	}

	return scene.Props{
		Width:               960,
		Height:              540,
		Background:          "#020306",
		Controls:            "none",
		AutoRotate:          &no,
		Responsive:          &no,
		DragToRotate:        &no,
		AdaptiveQuality:     &no,
		PreferWebGPU:        &yes,
		MaxDevicePixelRatio: 1,
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0, 2.35, 5.6),
			Rotation: scene.Euler{X: -0.22},
			FOV:      44,
			Near:     0.1,
			Far:      100,
		},
		Environment: scene.Environment{
			IBL:              envIBL,
			EnvIntensity:     0.65,
			AmbientColor:     "#cad8f0",
			AmbientIntensity: 0.06,
			SkyColor:         "#d9e6ff",
			SkyIntensity:     0.28,
			GroundColor:      "#302a24",
			GroundIntensity:  0.18,
			Wind: &scene.Wind{
				Direction: 75,
				Speed:     1.6,
			},
		},
		PostFX: scene.PostFX{
			Effects:   effects,
			MaxPixels: 4096 * 4096,
		},
		Graph: scene.NewGraph(
			scene.DirectionalLight{
				ID:             "sun-key",
				Color:          "#fff4e0",
				Intensity:      2.8,
				Direction:      scene.Vec3(-0.65, -1.0, -0.55),
				CastShadow:     true,
				ShadowSize:     2048,
				ShadowBias:     0.0005,
				ShadowCascades: 2,
			},
			scene.DirectionalLight{
				ID:        "sun-rim",
				Color:     "#8ec5ff",
				Intensity: 0.85,
				Direction: scene.Vec3(0.65, -0.4, 0.7),
			},
			scene.HemisphereLight{
				ID:          "hemi-fill",
				SkyColor:    "#d9e6ff",
				GroundColor: "#302a24",
				Intensity:   0.25,
			},
			scene.AmbientLight{
				ID:        "amb-fill",
				Color:     "#ffffff",
				Intensity: 0.06,
			},
			scene.Mesh{
				ID:            "floor-ground",
				Geometry:      scene.BoxGeometry{Width: 9.2, Height: 0.2, Depth: 5.8},
				Position:      scene.Vec3(0, -0.1, 0),
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:     "#bfb9ad",
					Roughness: 0.88,
					Metalness: 0.04,
				},
			},
			scene.Mesh{
				ID:            "brass-orb",
				Geometry:      scene.SphereGeometry{Radius: 0.42, Segments: 24},
				Position:      scene.Vec3(-2.15, 1.32, -0.52),
				CastShadow:    true,
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:     "#c89b3c",
					Metalness: 0.88,
					Roughness: 0.24,
				},
			},
			scene.Mesh{
				ID:            "crimson-rod",
				Geometry:      scene.BoxGeometry{Width: 1.85, Height: 0.06, Depth: 0.06},
				Position:      scene.Vec3(-2.15, 2.54, 0.06),
				CastShadow:    true,
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:     "#302b26",
					Metalness: 0.7,
					Roughness: 0.35,
				},
			},
			scene.Mesh{
				ID:            "gold-rod",
				Geometry:      scene.BoxGeometry{Width: 1.75, Height: 0.06, Depth: 0.06},
				Position:      scene.Vec3(2.15, 2.54, 0.0),
				CastShadow:    true,
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:     "#302b26",
					Metalness: 0.7,
					Roughness: 0.35,
				},
			},
			scene.Mesh{
				ID:            "crimson-banner",
				Geometry:      scene.BoxGeometry{Width: 1.65, Height: 1.85, Depth: 0.02},
				Position:      scene.Vec3(-2.15, 1.60, 0.06),
				CastShadow:    true,
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:     "#9e1928",
					Roughness: 0.82,
					Sheen:     0.45,
				},
			},
			scene.Mesh{
				ID:            "emerald-backdrop-bar",
				Geometry:      scene.BoxGeometry{Width: 1.5, Height: 0.34, Depth: 0.08},
				Position:      scene.Vec3(0, 0.58, -1.05),
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:     "#f0ede6",
					Roughness: 0.35,
					Emissive:  0.25,
				},
			},
			scene.Mesh{
				ID:            "emerald-gel",
				Geometry:      scene.BoxGeometry{Width: 0.96, Height: 0.96, Depth: 0.96},
				Position:      scene.Vec3(0, 1.35, 0),
				CastShadow:    true,
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:               "#0ca654",
					Roughness:           0.07,
					Transmission:        0.92,
					Thickness:           1.2,
					AttenuationDistance: 0.55,
					AttenuationColor:    &[3]float64{0.05, 0.88, 0.38},
					IOR:                 scene.Float(1.48),
				},
			},
			scene.Mesh{
				ID:            "gold-shell",
				Geometry:      scene.BoxGeometry{Width: 1.55, Height: 1.75, Depth: 0.02},
				Position:      scene.Vec3(2.15, 1.64, 0.0),
				CastShadow:    true,
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:              "#d9a944",
					Metalness:          0.92,
					Roughness:          0.24,
					Anisotropy:         0.72,
					Clearcoat:          0.35,
					ClearcoatRoughness: 0.14,
				},
			},
		),
		Deformables: []scene.Deformable{
			{
				ID:                  "crimson-cloth",
				TargetObjectID:      "crimson-banner",
				Kind:                scene.DeformableCloth,
				UsePhysicsColliders: true,
				WindCoupling:        0.9,
				PinnedVertices:      append([]int(nil), grommetTopPins...),
				Solver:              solver(),
				Material: scene.DeformableMaterial{
					Density:          180,
					Mu:               1600,
					Lambda:           950,
					BendingStiffness: 0.09,
					Friction:         0.45,
					Damping:          0.35,
				},
			},
			{
				ID:                  "emerald-softbody",
				TargetObjectID:      "emerald-gel",
				Kind:                scene.DeformableSoftBody,
				UsePhysicsColliders: true,
				Solver:              solver(),
				Material: scene.DeformableMaterial{
					Density:  18,
					Mu:       2600,
					Lambda:   7200,
					Friction: 0.5,
					Damping:  0.45,
				},
			},
			{
				ID:                  "gold-shell-def",
				TargetObjectID:      "gold-shell",
				Kind:                scene.DeformableShell,
				UsePhysicsColliders: true,
				WindCoupling:        0.65,
				PinnedVertices:      append([]int(nil), grommetTopPins...),
				Solver:              solver(),
				Material: scene.DeformableMaterial{
					Density:           320,
					Thickness:         0.004,
					Mu:                5000,
					Lambda:            7500,
					BendingStiffness:  0.35,
					Friction:          0.45,
					Damping:           0.45,
					PlasticYieldAngle: 0.18,
					PlasticHardening:  0.35,
				},
			},
		},
	}
}

func deformableDirectClothProps(mllURL string) scene.Props {
	no, yes := false, true
	solver := scene.DeformableSolverConfig{
		CollisionMode:  scene.DeformableCollisionDAT,
		Substeps:       2,
		Iterations:     10,
		ContactRadius:  0.018,
		QueryRadius:    0.055,
		DATRelaxation:  0.84,
		OptimizerModel: mllURL,
	}
	return scene.Props{
		Width:               960,
		Height:              540,
		Background:          "#0c111b",
		Controls:            "none",
		AutoRotate:          &no,
		Responsive:          &no,
		DragToRotate:        &no,
		AdaptiveQuality:     &no,
		PreferWebGPU:        &yes,
		MaxDevicePixelRatio: 1,
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0, 2.1, 4.8),
			Rotation: scene.Euler{X: -0.18},
			FOV:      44,
			Near:     0.1,
			Far:      100,
		},
		Environment: scene.Environment{
			AmbientColor:     "#cad8f0",
			AmbientIntensity: 0.20,
			SkyColor:         "#d9e6ff",
			SkyIntensity:     0.70,
			GroundColor:      "#302a24",
			GroundIntensity:  0.35,
			Wind: &scene.Wind{
				Direction: 75,
				Speed:     4.2,
			},
		},
		Graph: scene.NewGraph(
			scene.DirectionalLight{
				ID:             "sun-key",
				Color:          "#fff4e0",
				Intensity:      2.5,
				Direction:      scene.Vec3(-0.65, -1.0, -0.55),
				CastShadow:     true,
				ShadowSize:     2048,
				ShadowBias:     0.0005,
				ShadowCascades: 2,
			},
			scene.HemisphereLight{
				ID:          "hemi-fill",
				SkyColor:    "#d9e6ff",
				GroundColor: "#302a24",
				Intensity:   0.72,
			},
			scene.Mesh{
				ID:            "floor-ground",
				Geometry:      scene.BoxGeometry{Width: 9.2, Height: 0.2, Depth: 5.8},
				Position:      scene.Vec3(0, -0.1, 0),
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:     "#c9c4b8",
					Roughness: 0.88,
					Metalness: 0.04,
				},
			},
			scene.Mesh{
				ID:            "brass-orb",
				Geometry:      scene.SphereGeometry{Radius: 0.42, Segments: 24},
				Position:      scene.Vec3(0, 1.32, -0.52),
				CastShadow:    true,
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:     "#c89b3c",
					Metalness: 0.88,
					Roughness: 0.24,
				},
			},
			scene.Mesh{
				ID:            "crimson-rod",
				Geometry:      scene.BoxGeometry{Width: 1.95, Height: 0.06, Depth: 0.06},
				Position:      scene.Vec3(0, 2.52, 0.06),
				CastShadow:    true,
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:     "#302b26",
					Metalness: 0.7,
					Roughness: 0.35,
				},
			},
			scene.Mesh{
				ID:            "crimson-banner",
				Geometry:      scene.BoxGeometry{Width: 1.8, Height: 2.0, Depth: 0.02},
				Position:      scene.Vec3(0, 1.50, 0.06),
				CastShadow:    true,
				ReceiveShadow: true,
				Material: scene.StandardMaterial{
					Color:     "#9e1928",
					Roughness: 0.82,
					Sheen:     0.45,
				},
			},
		),
		Deformables: []scene.Deformable{
			{
				ID:                  "crimson-cloth",
				TargetObjectID:      "crimson-banner",
				Kind:                scene.DeformableCloth,
				UsePhysicsColliders: true,
				WindCoupling:        1.0,
				PinnedVertices:      append([]int(nil), allTopRowPins...),
				Solver:              solver,
				Material: scene.DeformableMaterial{
					Density:          180,
					Mu:               1600,
					Lambda:           950,
					BendingStiffness: 0.09,
					Friction:         0.45,
					Damping:          0.35,
				},
			},
		},
	}
}

func resolveDeformableMLL(t *testing.T) (dir, url, arch string) {
	t.Helper()
	dir = strings.TrimSpace(os.Getenv("GOSX_DEFORMABLE_MLL_DIR"))
	filename := "eos-nedo-v4-96-q8.mll"
	arch = "nedo_v4"
	if dir == "" {
		dir = filepath.Join("..", "examples", "gosx-docs", "public", "models")
		filename = "eos-nedo-v4-32-q8.mll"
		arch = "nedo_v4"
	}
	if _, err := os.Stat(filepath.Join(dir, filename)); err != nil {
		t.Fatalf("deformable optimizer model: %v", err)
	}
	return dir, "/models/" + filename, arch
}

func openDeformablePage(t *testing.T, props scene.Props, mllDir string, files map[string][]byte, minDraws, minSteps int) *browserPage {
	t.Helper()
	root := e2eRepoRoot(t)
	w, h := props.Width, props.Height
	mountProps := mustJSON(t, props)
	markup := []byte(fmt.Sprintf(deformableStagePage, w, h, mountProps))
	var modelHandler http.Handler
	if mllDir != "" {
		modelHandler = http.StripPrefix("/models/", http.FileServer(http.Dir(mllDir)))
	}
	server := httptest.NewServer(withHostCompat(t, root, func(wr http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/":
			wr.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = wr.Write(markup)
		case strings.HasPrefix(r.URL.Path, "/gosx/bootstrap-") && strings.HasSuffix(r.URL.Path, ".js"):
			wr.Header().Set("Content-Type", "application/javascript; charset=utf-8")
			http.ServeFile(wr, r, runtimetest.File(t, filepath.Base(r.URL.Path)))
		case modelHandler != nil && strings.HasPrefix(r.URL.Path, "/models/"):
			modelHandler.ServeHTTP(wr, r)
		case files != nil && files[r.URL.Path] != nil:
			if strings.HasSuffix(r.URL.Path, ".png") {
				wr.Header().Set("Content-Type", "image/png")
			} else {
				wr.Header().Set("Content-Type", "application/octet-stream")
			}
			_, _ = wr.Write(files[r.URL.Path])
		default:
			http.NotFound(wr, r)
		}
	}))
	t.Cleanup(server.Close)
	url := server.URL
	if e2eWindowsRelay() {
		url = e2eExposeToWindows(t, server.URL)
	}
	browser := newBrowserPage(t, e2eChromePath(t), waterBrowserFlags(), w+80, h+80, "", 180*time.Second)
	if err := chromedp.Run(browser.ctx, emulation.SetDeviceMetricsOverride(int64(w), int64(h), 1, false)); err != nil {
		t.Fatalf("set device metrics %dx%d: %v", w, h, err)
	}
	browser.navigate(t, url+"/")
	browser.waitFor(t, `!!window.mountError || (window.mounted === true && !!document.querySelector('#s')?.getAttribute('data-gosx-scene3d-backend'))`, 60*time.Second, "scene3d mount and backend selection")

	var mountError string
	browser.eval(t, `window.mountError || ''`, &mountError)
	if mountError != "" {
		t.Fatalf("mount failed: %s\nconsole=%s", mountError, browser.Console())
	}

	var backend string
	browser.eval(t, `document.getElementById('s')?.getAttribute('data-gosx-scene3d-backend') || ''`, &backend)
	if backend != "webgpu" {
		msg := fmt.Sprintf("expected webgpu backend, got %q\nconsole=%s", backend, browser.Console())
		if waterRequireWebGPU() {
			t.Fatal(msg)
		}
		t.Skip(msg)
	}

	browser.waitFor(t, fmt.Sprintf(`(() => {
		const st = window.__gosx_scene3d_deformable_api?.stats;
		return !!st && st.draws >= %d && st.steps >= %d;
	})()`, minDraws, minSteps), 45*time.Second, fmt.Sprintf("deformable draws>=%d steps>=%d", minDraws, minSteps))
	return browser
}

func readDeformableStats(t *testing.T, browser *browserPage) deformableStatsSnapshot {
	t.Helper()
	var raw string
	browser.eval(t, `JSON.stringify(window.__gosx_scene3d_deformable_api?.stats || {})`, &raw)
	var st deformableStatsSnapshot
	if err := json.Unmarshal([]byte(raw), &st); err != nil {
		t.Fatalf("unmarshal deformable stats %q: %v", raw, err)
	}
	return st
}

func assertNoDeformableGPUErrors(t *testing.T, browser *browserPage) {
	t.Helper()
	if errs := browser.PageErrors(); len(errs) > 0 {
		t.Fatalf("unexpected page errors: %v\nconsole=%s", errs, browser.Console())
	}
	consoleText := browser.Console()
	lower := strings.ToLower(consoleText)
	for _, needle := range []string{"gpuvalidationerror", "uncapturederror", "shader module compilation failed", "error while parsing wgsl"} {
		if strings.Contains(lower, needle) {
			t.Fatalf("WebGPU validation/shader error (%q) in console:\n%s", needle, consoleText)
		}
	}
}

func decodeAndSavePNG(t *testing.T, raw []byte, name string) image.Image {
	t.Helper()
	dir := strings.TrimSpace(os.Getenv("GOSX_DEFORMABLE_EVIDENCE"))
	if dir == "" {
		dir = strings.TrimSpace(os.Getenv("GOSX_DEFORMABLE_E2E_OUT"))
	}
	if dir != "" {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir evidence dir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(dir, name), raw, 0o644); err != nil {
			t.Fatalf("write evidence %s: %v", name, err)
		}
	}
	img, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("decode png %s: %v", name, err)
	}
	return img
}

func TestDeformableTriadOnTheGPU(t *testing.T) {
	mllDir, mllURL, modelArch := resolveDeformableMLL(t)
	files, envIBL := e2eSceneFiles(t, deformableStudioRadiance)
	browser := openDeformablePage(t, deformableTriadProps(true, mllURL, envIBL), mllDir, files, 3, 3)

	shot1Raw := browser.screenshotElement(t, "#s canvas")
	img1 := decodeAndSavePNG(t, shot1Raw, "01-triad-initial.png")
	stInitial := readDeformableStats(t, browser)

	targetSteps := stInitial.Steps + 25
	browser.waitFor(t, fmt.Sprintf(`(window.__gosx_scene3d_deformable_api?.stats?.steps || 0) >= %d`, targetSteps), 30*time.Second, "25 deformable steps to settle")
	time.Sleep(350 * time.Millisecond)

	shot2Raw := browser.screenshotElement(t, "#s canvas")
	img2 := decodeAndSavePNG(t, shot2Raw, "02-triad-settled.png")
	diffSettle := differingPixels(img1, img2, 8)
	if diffSettle <= 200 {
		t.Fatalf("expected visible GPU deformation between initial and settled frames, got only %d differing pixels", diffSettle)
	}

	browser.eval(t, `(() => { window.stageHandle.setDeformableWind(5.5, 0.4, -5.5); return true; })()`, nil)
	time.Sleep(800 * time.Millisecond)

	shot3Raw := browser.screenshotElement(t, "#s canvas")
	img3 := decodeAndSavePNG(t, shot3Raw, "03-triad-gust.png")
	diffGust := differingPixels(img2, img3, 8)
	if diffGust <= 200 {
		t.Fatalf("expected visible cloth/shell wind gust reaction, got only %d differing pixels", diffGust)
	}

	// The three deformables share one compute pass per simulation step. Count
	// passes by label: a slow frame runs several steps, a frozen one runs none.
	var passes struct{ Shared, Own int }
	browser.eval(t, `(async () => {
		const proto = GPUCommandEncoder.prototype, begin = proto.beginComputePass, seen = { shared: 0, own: 0 };
		proto.beginComputePass = function (desc) {
			const label = String(desc?.label || "");
			if (label.startsWith("gosx-deformable-shared-step-")) seen.shared++;
			else if (label.startsWith("gosx-deformable-")) seen.own++;
			return begin.call(this, desc);
		};
		const end = performance.now() + 10000;
		while (seen.shared < 10 && performance.now() < end) await new Promise((r) => setTimeout(r, 50));
		proto.beginComputePass = begin;
		return seen;
	})()`, &passes)
	if passes.Shared < 10 || passes.Own != 0 {
		t.Fatalf("simulation passes = %+v, want at least 10 shared and none for a single deformable", passes)
	}

	browser.eval(t, `(() => { window.stageHandle.setDeformableTimeScale(0); return true; })()`, nil)
	time.Sleep(250 * time.Millisecond)
	frozenA := decodeAndSavePNG(t, browser.screenshotElement(t, "#s canvas"), "03b-frozen-a.png")
	time.Sleep(400 * time.Millisecond)
	frozenB := decodeAndSavePNG(t, browser.screenshotElement(t, "#s canvas"), "03c-frozen-b.png")
	diffFrozen := differingPixels(frozenA, frozenB, 6)
	if diffFrozen > 20 {
		t.Fatalf("expected frozen simulation under setDeformableTimeScale(0), got %d differing pixels", diffFrozen)
	}

	st := readDeformableStats(t, browser)
	t.Logf("deformable stats: %+v (diffSettle=%d diffGust=%d diffFrozen=%d)", st, diffSettle, diffGust, diffFrozen)
	if st.SystemsCreated < 3 {
		t.Fatalf("expected systemsCreated >= 3, got %d", st.SystemsCreated)
	}
	if st.ActiveCount != 3 {
		t.Fatalf("expected activeCount == 3, got %d", st.ActiveCount)
	}
	if st.Steps < 28 || st.Draws < 30 || st.ShadowDraws < 30 {
		t.Fatalf("expected steps>=28, draws>=30, shadowDraws>=30; got %+v", st)
	}
	if st.WeightsFailed != 0 {
		t.Fatalf("expected weightsFailed == 0, got %d\nconsole=%s", st.WeightsFailed, browser.Console())
	}
	if st.PipelineCacheHits <= 0 {
		t.Fatalf("expected pipelineCacheHits > 0 across 3 deformables, got %+v", st)
	}
	// Verify right-third brushed gold metallic shell reads as rich illuminated gold (warm yellow-gold, not dark mud)
	bounds2 := img2.Bounds()
	goldWarmPixels := 0
	goldBrightPeak := 0
	for y := bounds2.Min.Y + bounds2.Dy()/6; y < bounds2.Min.Y+bounds2.Dy()*2/3; y += 2 {
		for x := bounds2.Min.X + bounds2.Dx()*2/3; x < bounds2.Max.X; x += 2 {
			r32, g32, b32, _ := img2.At(x, y).RGBA()
			r, g, b := int(r32>>8), int(g32>>8), int(b32>>8)
			if r > 90 && g > 60 && r > b+35 {
				goldWarmPixels++
				if r > goldBrightPeak {
					goldBrightPeak = r
				}
			}
		}
	}
	t.Logf("gold shell quality: warmPixels=%d peakR=%d", goldWarmPixels, goldBrightPeak)
	if goldWarmPixels < 300 || goldBrightPeak < 120 {
		t.Fatalf("expected gleaming brushed gold metallic shell in right third, got warmPixels=%d peakR=%d", goldWarmPixels, goldBrightPeak)
	}
	if st.WeightsLoaded < 1 || st.LastModelArch != modelArch {
		t.Fatalf("expected at least 1 successful model loads with architecture %q, got %+v", modelArch, st)
	}
	assertNoDeformableGPUErrors(t, browser)
}

func TestDeformableDirectCanvasNoPostFX(t *testing.T) {
	mllDir, mllURL, _ := resolveDeformableMLL(t)
	browser := openDeformablePage(t, deformableDirectClothProps(mllURL), mllDir, nil, 1, 10)

	shotRaw := browser.screenshotElement(t, "#s canvas")
	img := decodeAndSavePNG(t, shotRaw, "04-direct-srgb.png")
	bounds := img.Bounds()
	crimsonPixels := 0
	stoneFloorPixels := 0
	brightClippedPixels := 0
	for y := bounds.Min.Y; y < bounds.Max.Y; y += 2 {
		for x := bounds.Min.X; x < bounds.Max.X; x += 2 {
			r32, g32, b32, _ := img.At(x, y).RGBA()
			r, g, b := int(r32>>8), int(g32>>8), int(b32>>8)
			if r > 105 && r > g+40 && r > b+40 {
				crimsonPixels++
			}
			maxC := max(r, max(g, b))
			minC := min(r, min(g, b))
			if maxC-minC < 40 && r >= 35 && r <= 235 {
				stoneFloorPixels++
			}
			if r >= 250 && g >= 250 && b >= 250 {
				brightClippedPixels++
			}
		}
	}
	totalSampled := ((bounds.Dx() + 1) / 2) * ((bounds.Dy() + 1) / 2)
	st := readDeformableStats(t, browser)
	t.Logf("direct-srgb stats: %+v (crimson=%d stoneFloor=%d clipped=%d/%d)", st, crimsonPixels, stoneFloorPixels, brightClippedPixels, totalSampled)
	if crimsonPixels < 400 {
		t.Fatalf("expected crimson cloth pixels under direct-to-canvas sRGB output, got %d/%d", crimsonPixels, totalSampled)
	}
	if stoneFloorPixels < 400 {
		t.Fatalf("expected lit and shadowed stone stage pixels, got %d/%d", stoneFloorPixels, totalSampled)
	}
	if brightClippedPixels > totalSampled/4 {
		t.Fatalf("direct sRGB output looks blown out (%d/%d clipped white pixels)", brightClippedPixels, totalSampled)
	}
	assertNoDeformableGPUErrors(t, browser)
}

func TestDeformableSelenaMaterialsOnTheGPU(t *testing.T) {
	mllDir, mllURL, modelArch := resolveDeformableMLL(t)
	files, envIBL := e2eSceneFiles(t, deformableStudioRadiance)

	const clothSurfaceSrc = `material DeformableVelvetSurface {
    param baseTint : color = rgb(0.72, 0.09, 0.16)
    surface(geo) -> Surface {
        let p = geo.uv * 28.0 * 6.2831853
        let weave = 0.90 + 0.10 * sin(p.x) * sin(p.y)
        return withSheen(pbr(baseTint * weave, 0.78, 0.02), 0.65)
    }
}`
	clothSurfaceMat, _, err := scene.CompileSelenaSurfaceV3([]byte(clothSurfaceSrc), scene.SelenaSurfaceV3Options{
		SelenaSurfaceV2Options: scene.SelenaSurfaceV2Options{
			SelenaMaterialOptions: scene.SelenaMaterialOptions{
				Standard: scene.StandardMaterial{BlendMode: scene.BlendOpaque},
			},
			Lobes: scene.SelenaSurfaceV2Lobes{
				SheenColor:     scene.SelenaSurfaceVec3(1.0, 0.55, 0.58),
				SheenRoughness: scene.SelenaSurfaceFloat(0.45),
			},
		},
		Overrides: []shadergraph.OverrideSpec{
			{Name: "weaveContrast", Type: shadergraph.OverrideF32, Default: 0.14, Stage: shadergraph.StageFragment},
		},
	})
	if err != nil {
		t.Fatalf("compile selena surface cloth material: %v", err)
	}

	const meshLitSrc = `material DeformableSelenaGold {
    context {
        cameraPos       : vec3
        cameraForward   : vec3
        ambient         : vec3
        fog             : vec4
        lightCount      : float
        lights          : array<vec4, 32>
        shadow0         : vec4
        shadowSplits0   : vec4
        shadowMatrices0 : array<vec4, 16>
        shadowMap0      : textureDepth2dArray
    }
    param baseGold  : color = rgb(0.92, 0.68, 0.22)
    param shininess : float = 42.0
    surface(geo) -> color {
        let n = normalize(geo.worldNormal)
        let v = normalize(cameraPos - geo.worldPos)
        let s0 = mlShadow0(geo.worldPos)
        var lit = ambient * baseGold
        for (var i = 0i; i < 4i; i = i + 1i) {
            let diff = mlLightDiffuse(i, n, geo.worldPos)
            let spec = mlLightSpecular(i, n, v, geo.worldPos, shininess)
            var shadow = 1.0
            if (i == 0i) {
                shadow = s0
            }
            lit = lit + (baseGold * diff * 0.7 + vec3f(1.0, 0.85, 0.5) * spec * 0.6) * shadow
        }
        let fresnel = pow(1.0 - max(dot(n, v), 0.0), 3.0)
        lit = lit + vec3f(0.45, 0.72, 1.0) * fresnel * 0.45
        return lit
    }
}`
	meshLitMat, _, err := scene.CompileSelenaMaterial([]byte(meshLitSrc), scene.SelenaMaterialOptions{
		Standard: scene.StandardMaterial{BlendMode: scene.BlendOpaque},
		Modules:  []string{"lighting"},
	})
	if err != nil {
		t.Fatalf("compile selena mesh lit material: %v", err)
	}

	no, yes := false, true
	solver := scene.DeformableSolverConfig{
		CollisionMode:  scene.DeformableCollisionDAT,
		Substeps:       2,
		Iterations:     10,
		ContactRadius:  0.018,
		QueryRadius:    0.055,
		DATRelaxation:  0.84,
		OptimizerModel: mllURL,
	}
	props := scene.Props{
		Width:               960,
		Height:              540,
		Background:          "#070b14",
		Controls:            "none",
		AutoRotate:          &no,
		Responsive:          &no,
		DragToRotate:        &no,
		AdaptiveQuality:     &no,
		PreferWebGPU:        &yes,
		MaxDevicePixelRatio: 1,
		Camera: scene.PerspectiveCamera{
			Position: scene.Vec3(0, 2.2, 5.2),
			Rotation: scene.Euler{X: -0.20},
			FOV:      44,
			Near:     0.1,
			Far:      100,
		},
		Environment: scene.Environment{
			IBL:              envIBL,
			EnvIntensity:     0.65,
			AmbientColor:     "#cad8f0",
			AmbientIntensity: 0.06,
			SkyColor:         "#d9e6ff",
			SkyIntensity:     0.28,
			GroundColor:      "#302a24",
			GroundIntensity:  0.18,
			Wind:             &scene.Wind{Direction: 70, Speed: 2.8},
		},
		PostFX: scene.PostFX{
			Effects:   []scene.PostEffect{scene.Tonemap{Mode: scene.TonemapAgX, Exposure: 1.0}},
			MaxPixels: 4096 * 4096,
		},
		Graph: scene.NewGraph(
			scene.DirectionalLight{
				ID:             "sun-key",
				Color:          "#fff4e0",
				Intensity:      2.6,
				Direction:      scene.Vec3(-0.6, -1.0, -0.5),
				CastShadow:     true,
				ShadowSize:     2048,
				ShadowBias:     0.0005,
				ShadowCascades: 2,
			},
			scene.DirectionalLight{
				ID:        "cool-rim",
				Color:     "#8ec8ff",
				Intensity: 1.5,
				Direction: scene.Vec3(0.75, -0.35, -0.45),
			},
			scene.PointLight{
				ID:        "gold-spec-point",
				Color:     "#ffe4ad",
				Intensity: 7.5,
				Position:  scene.Vec3(2.35, 2.25, 2.05),
			},
			scene.HemisphereLight{
				ID:          "hemi-fill",
				SkyColor:    "#d9e6ff",
				GroundColor: "#302a24",
				Intensity:   0.7,
			},
			scene.Mesh{
				ID:            "floor-ground",
				Geometry:      scene.BoxGeometry{Width: 9.2, Height: 0.2, Depth: 5.8},
				Position:      scene.Vec3(0, -0.1, 0),
				ReceiveShadow: true,
				Material:      scene.StandardMaterial{Color: "#b8b2a6", Roughness: 0.85},
			},
			scene.Mesh{
				ID:            "selena-cloth-banner",
				Geometry:      scene.BoxGeometry{Width: 1.8, Height: 1.9, Depth: 0.02},
				Position:      scene.Vec3(-1.35, 1.55, 0.0),
				CastShadow:    true,
				ReceiveShadow: true,
				Material:      clothSurfaceMat,
			},
			scene.Mesh{
				ID:            "selena-gold-orb",
				Geometry:      scene.SphereGeometry{Radius: 0.36, Segments: 24},
				Position:      scene.Vec3(1.35, 1.15, -0.42),
				CastShadow:    true,
				ReceiveShadow: true,
				Material:      scene.StandardMaterial{Color: "#5c4a32", Metalness: 0.7, Roughness: 0.35},
			},
			scene.Mesh{
				ID:            "selena-mesh-shell",
				Geometry:      scene.BoxGeometry{Width: 1.8, Height: 1.9, Depth: 0.02},
				Position:      scene.Vec3(1.35, 1.55, 0.0),
				CastShadow:    true,
				ReceiveShadow: true,
				Material:      meshLitMat,
			},
		),
		Deformables: []scene.Deformable{
			{
				ID:             "selena-surface-cloth",
				TargetObjectID: "selena-cloth-banner",
				Kind:           scene.DeformableCloth,
				WindCoupling:   0.9,
				PinnedVertices: append([]int(nil), grommetTopPins...),
				Solver:         solver,
				Material:       scene.DeformableMaterial{Density: 180, Mu: 1600, Lambda: 950, BendingStiffness: 0.09, Damping: 0.35},
			},
			{
				ID:                  "selena-full-shell",
				TargetObjectID:      "selena-mesh-shell",
				Kind:                scene.DeformableShell,
				UsePhysicsColliders: true,
				WindCoupling:        0.7,
				PinnedVertices:      append([]int(nil), grommetTopPins...),
				Solver:              solver,
				Material:            scene.DeformableMaterial{Density: 260, Thickness: 0.004, Mu: 3800, Lambda: 6200, BendingStiffness: 0.45, Damping: 0.4},
			},
		},
	}

	browser := openDeformablePage(t, props, mllDir, files, 2, 3)
	shot1 := browser.screenshotElement(t, "#s canvas")
	img1 := decodeAndSavePNG(t, shot1, "05-selena-initial.png")
	stInitial := readDeformableStats(t, browser)

	browser.eval(t, `(() => { window.stageHandle.setDeformableWind(4.2, 0.3, -4.6); return true; })()`, nil)
	targetSteps := stInitial.Steps + 25
	browser.waitFor(t, fmt.Sprintf(`(window.__gosx_scene3d_deformable_api?.stats?.steps || 0) >= %d`, targetSteps), 30*time.Second, "25 deformable Selena steps")
	time.Sleep(350 * time.Millisecond)

	shot2 := browser.screenshotElement(t, "#s canvas")
	img2 := decodeAndSavePNG(t, shot2, "06-selena-settled.png")
	diff := differingPixels(img1, img2, 8)
	if diff <= 150 {
		t.Fatalf("expected visible GPU deformation with Selena materials, got only %d differing pixels", diff)
	}

	var fallbackCount string
	browser.eval(t, `document.getElementById('s')?.getAttribute('data-gosx-scene3d-render-mesh-material-fallback') || ''`, &fallbackCount)
	if fallbackCount != "" && fallbackCount != "0" {
		t.Fatalf("expected zero Selena material fallbacks on deformables, got %q\nconsole=%s", fallbackCount, browser.Console())
	}
	var customMatFallback string
	browser.eval(t, `document.getElementById('s')?.getAttribute('data-gosx-scene3d-webgpu-custom-material-fallbacks') || ''`, &customMatFallback)
	if customMatFallback != "" && customMatFallback != "0" {
		t.Fatalf("expected zero WebGPU custom material fallbacks on deformables, got %q\nconsole=%s", customMatFallback, browser.Console())
	}

	bounds := img2.Bounds()
	crimsonSurfacePx := 0
	goldMeshPx := 0
	var goldLumas []int
	for y := bounds.Min.Y + bounds.Dy()/8; y < bounds.Min.Y+bounds.Dy()*3/4; y += 2 {
		for x := bounds.Min.X; x < bounds.Max.X; x += 2 {
			r32, g32, b32, _ := img2.At(x, y).RGBA()
			r, g, b := int(r32>>8), int(g32>>8), int(b32>>8)
			if x < bounds.Min.X+bounds.Dx()/2 && r > 90 && r > g+35 && r > b+30 {
				crimsonSurfacePx++
			}
			if x >= bounds.Min.X+bounds.Dx()/2 && r > 80 && g > 55 && r > b+30 {
				goldMeshPx++
				goldLumas = append(goldLumas, (299*r+587*g+114*b)/1000)
			}
		}
	}
	sort.Ints(goldLumas)
	goldLumaSpread := 0
	if len(goldLumas) >= 10 {
		goldLumaSpread = goldLumas[len(goldLumas)*9/10] - goldLumas[len(goldLumas)/10]
	}
	st := readDeformableStats(t, browser)
	t.Logf("selena deformable stats: %+v (diff=%d crimsonSurfacePx=%d goldMeshPx=%d goldLumaSpread=%d fallback=%q customFallback=%q)", st, diff, crimsonSurfacePx, goldMeshPx, goldLumaSpread, fallbackCount, customMatFallback)
	if st.ActiveCount != 2 || st.Draws < 20 || st.ShadowDraws < 20 {
		t.Fatalf("expected 2 active Selena deformables with >=20 draws/shadowDraws, got %+v", st)
	}
	if st.WeightsLoaded < 2 || st.LastModelArch != modelArch {
		t.Fatalf("expected at least 2 successful model loads with architecture %q, got %+v", modelArch, st)
	}
	if crimsonSurfacePx < 300 {
		t.Fatalf("expected visible crimson Selena surface cloth on left, got %d pixels", crimsonSurfacePx)
	}
	if goldMeshPx < 300 {
		t.Fatalf("expected visible gold full-Selena mesh shell on right, got %d pixels\nconsole=%s", goldMeshPx, browser.Console())
	}
	if goldLumaSpread < 8 {
		t.Fatalf("expected multi-tone gold fold shading (p90-p10 luma spread >= 8), got %d", goldLumaSpread)
	}
	assertNoDeformableGPUErrors(t, browser)
}
