//go:build e2e

package e2e

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/render/bundle"
	"m31labs.dev/gosx/render/gpu/headless"
	"m31labs.dev/gosx/scene"
	"m31labs.dev/gosx/scene/preview"
)

const nativeGPUWidth, nativeGPUHeight = 320, 240

// TestNativeGPUShaderParity runs render_full.go -> bundle.Renderer -> jsgpu in
// Chrome, so native lit/shadow WGSL really executes on a GPU. No bootstrap.js or
// TypeScript Scene3D renderer is loaded. Both renderers receive the exact same
// RenderBundle lowered by scene/preview, at time zero and the same resolution.
//
// Run on a GPU host (or under its gpu-chrome.sh wrapper):
//
//	GOWORK=off GOSX_WATER_E2E_REQUIRE_WEBGPU=1 go test -tags e2e -v -count=1 -run '^TestNativeGPUShaderParity$' -timeout 10m ./e2e/
//
// GOSX_RENDER_OUT optionally retains both PNGs, an absolute-difference PNG, and
// raw GPU timestamp samples in JSON for each fixture. GPU p50/p95 cover the first
// pass's beginning through the last pass's end, including culling, shadows and
// postprocessing; they exclude CPU encoding, readback and presentation latency.
func TestNativeGPUShaderParity(t *testing.T) {
	requireRenderGPU(t) // same opt-in and skip reason as TestDOFGatherOnGPU
	root := e2eRepoRoot(t)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprintf(w, `<!doctype html><meta charset="utf-8"><canvas id="native" width="%d" height="%d"></canvas><script>%s</script>`, nativeGPUWidth, nativeGPUHeight, nativeGPUPage)
	}))
	t.Cleanup(server.Close)
	url := server.URL
	if e2eWindowsRelay() {
		url = e2eExposeToWindows(t, url)
	}
	browser := newBrowserPage(t, e2eChromePath(t), map[string]any{
		"enable-unsafe-webgpu": true, "ignore-gpu-blocklist": true,
	}, nativeGPUWidth+80, nativeGPUHeight+80, "", 8*time.Minute)
	browser.navigate(t, url)
	var probe struct{ Reason, Adapter string }
	browser.eval(t, `nativeGPUProbe()`, &probe)
	if probe.Reason != "" {
		t.Skipf("needs a GPU-capable Chrome: %s", probe.Reason)
	}
	t.Logf("native WebGPU adapter: %s", probe.Adapter)

	// Probe first: machines without a usable GPU do not build a large WASM file.
	dir := buildNativeGPUWASM(t, root)
	assets := httptest.NewServer(http.FileServer(http.Dir(dir)))
	t.Cleanup(assets.Close)
	assetURL := assets.URL
	if e2eWindowsRelay() {
		assetURL = e2eExposeToWindows(t, assetURL)
	}
	// Navigate to the same origin as the WASM assets (Go's streaming loader uses
	// fetch). The small fixture page is written only into the test's temp dir.
	page := fmt.Sprintf(`<!doctype html><meta charset="utf-8"><canvas id="native" width="%d" height="%d"></canvas><script src="/wasm_exec.js"></script><script>%s</script>`, nativeGPUWidth, nativeGPUHeight, nativeGPUPage)
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte(page), 0o600); err != nil {
		t.Fatal(err)
	}
	browser.navigate(t, assetURL)
	browser.eval(t, `nativeGPULoad()`, nil)

	for _, fixture := range nativeGPUFixtures(t) {
		t.Run(fixture.name, func(t *testing.T) {
			frame := preview.Bundle(fixture.props, preview.Options{Width: nativeGPUWidth, Height: nativeGPUHeight})
			for i := range frame.InstancedMeshes {
				if mesh := &frame.InstancedMeshes[i]; strings.HasPrefix(mesh.ID, "skinned") {
					mesh.SkinID = mesh.ID // draws with the palette of one bone at rest
				}
			}
			frameJSON, err := json.Marshal(frame)
			if err != nil {
				t.Fatal(err)
			}
			reference := nativeGPUReference(t, frame, false)
			nativeGPUAssertFixture(t, fixture.name, frame, reference)
			request, err := json.Marshal(map[string]any{
				"id": fixture.name, "bundle": string(frameJSON),
				"width": nativeGPUWidth, "height": nativeGPUHeight, "frames": nativeGPUFrames(frame), "step": nativeGPUStep(frame),
			})
			if err != nil {
				t.Fatal(err)
			}
			var got struct {
				Pixels       string
				GPU          []float64
				TimingReason string
				Errors       []string
			}
			browser.eval(t, "nativeGPURun("+string(request)+")", &got)
			if len(got.Errors) != 0 {
				t.Fatalf("native WebGPU errors: %v", got.Errors)
			}
			if errors := browser.PageErrors(); len(errors) != 0 {
				t.Fatalf("page errors: %v", errors)
			}
			pixels, err := base64.StdEncoding.DecodeString(got.Pixels)
			if err != nil {
				t.Fatal(err)
			}
			if len(pixels) != nativeGPUWidth*nativeGPUHeight*4 {
				t.Fatalf("readback has %d bytes, want %d RGBA bytes", len(pixels), nativeGPUWidth*nativeGPUHeight*4)
			}
			actual := &image.RGBA{Pix: pixels, Stride: nativeGPUWidth * 4, Rect: reference.Rect}
			nativeGPUArtifacts(t, fixture.name, actual, reference, got.GPU)
			nativeGPUCompare(t, actual, reference)
			t.Run("frame_time", func(t *testing.T) {
				if got.TimingReason != "" {
					t.Skip(got.TimingReason) // pixel parity above still ran
				}
				if len(got.GPU) < 20 {
					t.Fatalf("only %d GPU timestamp samples, want at least 20", len(got.GPU))
				}
				for _, ms := range got.GPU {
					if ms <= 0 || math.IsNaN(ms) || math.IsInf(ms, 0) {
						t.Fatalf("invalid GPU frame time %v ms", ms)
					}
				}
				sort.Float64s(got.GPU)
				t.Logf("native %s @%dx%d: whole-frame GPU p50 %.3f ms, p95 %.3f ms over %d timed frames (3 s warm-up)", fixture.name, nativeGPUWidth, nativeGPUHeight, got.GPU[len(got.GPU)/2], got.GPU[len(got.GPU)*95/100], len(got.GPU))
			})
		})
	}
}

func buildNativeGPUWASM(t *testing.T, root string) string {
	t.Helper()
	dir := t.TempDir()
	cmd := exec.CommandContext(t.Context(), "nice", "-n", "15", "go", "build", "-tags", "gosx_native_gpu_e2e gosx_native_render", "-o", filepath.Join(dir, "native.wasm"), "./client/wasm")
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "GOOS=js", "GOARCH=wasm", "CGO_ENABLED=0", "GOWORK=off")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build native renderer WASM: %v\n%s", err, out)
	}
	cmd = exec.CommandContext(t.Context(), "go", "env", "GOROOT")
	cmd.Env = append(os.Environ(), "GOWORK=off")
	rootBytes, err := cmd.Output()
	if err != nil {
		t.Fatalf("go env GOROOT: %v", err)
	}
	for _, rel := range []string{"lib/wasm/wasm_exec.js", "misc/wasm/wasm_exec.js"} {
		data, err := os.ReadFile(filepath.Join(strings.TrimSpace(string(rootBytes)), rel))
		if err != nil {
			continue
		}
		if err := os.WriteFile(filepath.Join(dir, "wasm_exec.js"), data, 0o600); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	t.Fatal("wasm_exec.js not found under GOROOT")
	return ""
}

type nativeGPUFixture struct {
	name  string
	props scene.Props
}

// bakedStudio bakes image light with a warm lamp overhead and blue light from the
// sides.
func bakedStudio(t *testing.T) scene.EnvironmentIBL {
	t.Helper()
	probe, err := ibl.BakeProbeFunc(32, func(dir ibl.Vec3) ibl.Vec3 {
		light := ibl.Vec3{X: 0.1, Y: 0.15 + 0.1*math.Abs(dir.X), Z: 0.3 + 0.3*math.Abs(dir.X)}
		if dir.Y > 0.8 {
			light = ibl.Vec3{X: 4, Y: 3, Z: 2}
		}
		return light
	}, ibl.ProbeBakeOptions{IrradianceSize: 16, Samples: 64})
	if err != nil {
		t.Fatal(err)
	}
	table, err := ibl.BakeBRDFLUT(32, 64)
	if err != nil {
		t.Fatal(err)
	}
	product := func(data []byte, levels int) scene.TextureDescriptor {
		return scene.TextureDescriptor{URI: "data:image/ktx2;base64," + base64.StdEncoding.EncodeToString(data), MipLevels: levels}
	}
	return scene.EnvironmentIBL{
		BRDFModel: ibl.BRDFModel, RoughnessPerLevel: probe.RoughnessPerLevel, Radiance: product(probe.RadianceKTX2, probe.RadianceMipLevels),
		Irradiance: product(probe.IrradianceKTX2, 1), BRDFLUT: product(table, 1),
	}
}

// decalImage is an atlas of two cells with see-through parts.
const decalImage = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAECAYAAACzzX7wAAAAUElEQVR4nGN4ZqPB8MxG4z8UM/y6o7FAo+LZfxjNwsDA8J8BAf7rzdnHcCnFaaHenH3xl1KcFjIxoAFkSb05++JZGBgYGJFMYdSbs+8/siIAYTIst3aQPsUAAAAASUVORK5CYII="

func nativeGPUFixtures(t *testing.T) []nativeGPUFixture {
	no := false
	base := scene.Props{
		Width: nativeGPUWidth, Height: nativeGPUHeight, Background: "#101820", AutoRotate: &no,
		Camera: scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 40},
		Environment: scene.Environment{
			ToneMapping: "aces", Exposure: 1,
			AmbientColor: "#404858", AmbientIntensity: 0.35,
			SkyColor: "#ccddff", SkyIntensity: 0.15, GroundColor: "#483c38", GroundIntensity: 0.1,
		},
	}
	material := scene.StandardMaterial{Color: "#b87848", Roughness: 0.8, Metalness: 0.1}
	light := scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1, Direction: scene.Vector3{X: -0.5, Y: -1, Z: -1}}
	lit := base
	lit.Graph = scene.NewGraph(light, scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1.8, Height: 1.8, Depth: 1.8}, Rotation: scene.Euler{X: 0.25, Y: 0.45}, Material: material})
	shadowed := base
	shadowed.Camera = scene.PerspectiveCamera{Position: scene.Vector3{Y: 6, Z: 8}, Rotation: scene.Euler{X: -math.Atan2(6, 8)}, FOV: 50, Near: 0.1, Far: 40}
	shadowLight := light
	shadowLight.Direction = scene.Vector3{X: 0.6, Y: -1, Z: -0.3}
	shadowLight.CastShadow = true
	shadowed.Graph = scene.NewGraph(shadowLight,
		scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 18, Height: 0.2, Depth: 18}, Position: scene.Vector3{Y: -0.1}, Material: scene.StandardMaterial{Color: "#888888", Roughness: 1}, ReceiveShadow: true},
		scene.Mesh{ID: "caster", Geometry: scene.BoxGeometry{Width: 2, Height: 2, Depth: 2}, Position: scene.Vector3{X: -1, Y: 1.8}, Material: material, CastShadow: true},
	)
	instanced := base
	instanced.Camera.Position.Z = 8
	instanced.Graph = scene.NewGraph(light, scene.InstancedMesh{ID: "batch", Count: 5,
		Geometry: scene.BoxGeometry{Width: 0.9, Height: 0.9, Depth: 0.9}, Material: material,
		Positions: []scene.Vector3{{X: -2, Y: -0.5}, {X: -1, Y: 0.5}, {}, {X: 1, Y: 0.5}, {X: 2, Y: -0.5}},
		Rotations: []scene.Euler{{Y: -0.4}, {X: 0.3}, {Y: 0.4}, {X: -0.3}, {Y: 0.6}},
	})
	orthographic := shadowed
	orthographic.OrthographicCamera = &scene.OrthographicCamera{Position: shadowed.Camera.Position, Rotation: shadowed.Camera.Rotation,
		Left: -4, Right: 4, Top: 3, Bottom: -3, Near: 0.1, Far: 60}
	fog := instanced
	fog.Environment.FogColor, fog.Environment.FogDensity = "#c0d8ff", 0.12
	tinted := base
	tinted.Camera.Position.Z = 8
	tinted.Graph = scene.NewGraph(light, scene.InstancedMesh{ID: "tinted", Count: 5,
		Geometry:  scene.BoxGeometry{Width: 0.9, Height: 0.9, Depth: 0.9},
		Material:  scene.StandardMaterial{Color: "#ffffff", Roughness: 0.8, Opacity: scene.Float(0.9)},
		Positions: []scene.Vector3{{X: -2, Y: -0.5}, {X: -1, Y: 0.5}, {}, {X: 1, Y: 0.5}, {X: 2, Y: -0.5}},
		Colors:    []string{"#ff4030", "#30ff60", "#4060ff80", "#ffffff", "#ffd020"},
	})
	looks := base
	looks.Graph = scene.NewGraph(light,
		scene.Mesh{ID: "flat", Geometry: scene.BoxGeometry{Width: 0.8, Height: 0.8, Depth: 0.8}, Material: scene.FlatMaterial{Color: "#ffb020"}, Position: scene.Vec3(-1.5, 0.6, 0)},
		scene.Mesh{ID: "glass", Geometry: scene.SphereGeometry{Radius: 0.7}, Material: scene.GlassMaterial{Color: "#80c0ff"}, Position: scene.Vec3(-1, 0, 1)},
		scene.Mesh{ID: "glow", Geometry: scene.SphereGeometry{Radius: 0.7}, Material: scene.GlowMaterial{Color: "#ff4080"}, Position: scene.Vec3(0.5, 0, 0.5)},
		scene.Mesh{ID: "ghost", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: scene.GhostMaterial{Color: "#60ff90"}, Position: scene.Vec3(1.1, 0, -0.5)},
	)
	// A double-sided wall with its back to the camera and the light, over a floor
	// that takes its shadow, beside a one-sided wall and two colored glows.
	yes := true
	wall := scene.ShapeGeometry(scene.Shape{Outline: []float64{-0.9, -0.9, 0.9, -0.9, 0.9, 0.9, -0.9, 0.9}}, 0)
	surfaces := shadowed
	surfaces.Graph = scene.NewGraph(shadowLight,
		scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 18, Height: 0.2, Depth: 18}, Position: scene.Vector3{Y: -0.1}, Material: scene.StandardMaterial{Color: "#888888", Roughness: 1}, ReceiveShadow: true},
		scene.Mesh{ID: "both", Geometry: wall, Position: scene.Vec3(-2, 1.2, 0), Rotation: scene.Euler{X: math.Pi / 3}, Material: scene.StandardMaterial{Color: "#b87848", Roughness: 0.8, DoubleSided: &yes}, CastShadow: true},
		scene.Mesh{ID: "one", Geometry: wall, Position: scene.Vec3(0.5, 1.2, 0), Rotation: scene.Euler{X: -math.Pi / 3}, Material: material, CastShadow: true},
		scene.Mesh{ID: "glow", Geometry: scene.SphereGeometry{Radius: 0.6}, Position: scene.Vec3(2, 0.7, 1), Material: scene.StandardMaterial{Color: "#303030", Roughness: 0.8, Emissive: 0.7, EmissiveColor: &[3]float64{0.1, 0.6, 1}, RimColor: &[3]float64{1, 0.6, 0.2}, RimPower: 3, RimStrength: 0.8, SpecularAA: &scene.GeometricSpecularAA{Variance: 0.5, Threshold: 0.3}}},
	)
	// Four mid-tone sRGB texels, as a base color, an emissive map and a normal map.
	const texels = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGM4Mc3GZtoJxjybaRo9RwAqIwXu7gJnSAAAAABJRU5ErkJggg=="
	textured := base
	textured.Graph = scene.NewGraph(light,
		scene.Mesh{ID: "color", Geometry: scene.BoxGeometry{Width: 1.3, Height: 1.3, Depth: 1.3}, Position: scene.Vec3(-1.8, 0, 0), Rotation: scene.Euler{X: 0.25, Y: 0.45}, Material: scene.StandardMaterial{Color: "#ffffff", Roughness: 0.8, Texture: texels}},
		scene.Mesh{ID: "glow", Geometry: scene.BoxGeometry{Width: 1.3, Height: 1.3, Depth: 1.3}, Rotation: scene.Euler{X: 0.25, Y: 0.45}, Material: scene.StandardMaterial{Color: "#404040", Roughness: 0.8, Emissive: 0.6, EmissiveMap: texels, EmissiveColor: &[3]float64{1, 0.6, 0.3}}},
		scene.Mesh{ID: "relief", Geometry: scene.BoxGeometry{Width: 1.3, Height: 1.3, Depth: 1.3}, Position: scene.Vec3(1.8, 0, 0), Rotation: scene.Euler{X: 0.25, Y: 0.45}, Material: scene.StandardMaterial{Color: "#b87848", Roughness: 0.8, NormalMap: texels, NormalScale: scene.Float(0.4)}},
	)
	// Metal and rough balls under a turned environment image.
	reflected := base
	reflected.Environment.EnvironmentMap, reflected.Environment.EnvRotation = texels, 0.6
	reflected.Graph = scene.NewGraph(light,
		scene.Mesh{ID: "mirror", Geometry: scene.SphereGeometry{Radius: 0.8}, Position: scene.Vec3(-1.8, 0, 0), Material: scene.StandardMaterial{Color: "#ffffff", Roughness: 0.05, Metalness: 1}},
		scene.Mesh{ID: "satin", Geometry: scene.SphereGeometry{Radius: 0.8}, Material: scene.StandardMaterial{Color: "#ffcc88", Roughness: 0.4, Metalness: 1}},
		scene.Mesh{ID: "chalk", Geometry: scene.SphereGeometry{Radius: 0.8}, Position: scene.Vec3(1.8, 0, 0), Material: scene.StandardMaterial{Color: "#ffffff", Roughness: 1}},
	)
	// The same balls under baked image light, bright on one side.
	baked := reflected
	baked.Environment.EnvironmentMap, baked.Environment.IBL = "", bakedStudio(t)
	// Two rooms with image light of their own, which share the middle ball.
	rooms := baked
	rooms.Environment.IBL = scene.EnvironmentIBL{}
	dim := 0.6
	studio := bakedStudio(t)
	rooms.Environment.Probes = []scene.EnvironmentProbe{
		{ID: "left", Position: scene.Vec3(-1.5, 0.5, 0), IBL: studio, Influence: scene.ProbeBounds{Min: scene.Vec3(-2.3, -2, -2), Max: scene.Vec3(0.4, 2, 2)}},
		{ID: "right", Position: scene.Vec3(1.5, -0.5, 1), IBL: studio, BlendDistance: 0.8, Intensity: &dim, Influence: scene.ProbeBounds{Min: scene.Vec3(-0.5, -2, -2), Max: scene.Vec3(3, 2, 2)},
			Projection: &scene.ProbeBounds{Min: scene.Vec3(-1, -1, -3), Max: scene.Vec3(4, 3, 3)}},
	}
	// And under a light probe, with every band in use.
	probes := reflected
	probes.Environment.EnvironmentMap = ""
	probes.Environment.IBL.SphericalHarmonics = [][3]float64{{0.6, 0.6, 0.8}, {0, 0.2, 0.4}, {}, {0.3, 0, 0}, {}, {}, {}, {}, {0, 0.2, 0}}
	probes.Graph = scene.NewGraph(append(slices.Clone(reflected.Graph.Nodes), scene.LightProbe{Color: "#ffeedd", Intensity: 0.8, Coefficients: []scene.Vector3{
		scene.Vec3(1, 1, 1), scene.Vec3(0.5, 0, 0), scene.Vec3(0, 0.4, 0), scene.Vec3(0, 0, 0.6), scene.Vec3(0.2, 0, 0), scene.Vec3(0, 0.2, 0), scene.Vec3(0, 0, 0.2), scene.Vec3(0.2, 0.2, 0), scene.Vec3(-0.2, 0, 0.2),
	}})...)
	// A gradient, and a blurred environment image, behind the balls.
	gradient, backdrop := base, reflected
	gradient.Graph = reflected.Graph
	gradient.Environment.Sky = &scene.Sky{Mode: "gradient", TopColor: "#2040a0", HorizonColor: "#f0c8a0", BottomColor: "#304030"}
	backdrop.Environment.Sky = &scene.Sky{Mode: "environment", Blur: 0.3, Intensity: 0.8}
	daylight := base
	daylight.Graph = reflected.Graph
	daylight.Environment.Sky = &scene.Sky{Mode: "physical", SunDirection: scene.Vec3(0.3, 0.2, -0.9), HorizonTint: "#ff8c68", HorizonTintStrength: 0.4, ZenithDarken: 0.2}
	daylight.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.GodRays{Intensity: 0.8}}}
	night := base
	night.Graph = reflected.Graph
	night.Environment.Sky = &scene.Sky{Mode: "physical", SunDirection: scene.Vec3(0.3, -0.5, -0.9), Night: &scene.SkyNight{
		MoonPhase: 0.4, MoonDirection: scene.Vec3(0.1, 0.1, -1), MoonRadius: 4, StarDensity: 1, StarBrightness: 3}}
	cloudy, moonlit := base, night
	cloudy.Graph = reflected.Graph
	cloudy.Environment.Sky = &scene.Sky{Mode: "physical", SunDirection: scene.Vec3(0.2, 0.12, -0.9), Clouds: &scene.SkyClouds{Coverage: 0.45, Scale: 1500, Opacity: 0.6, Direction: 30}}
	moonSky := *night.Environment.Sky
	moonSky.Clouds = &scene.SkyClouds{Coverage: 0.4}
	moonlit.Environment.Sky = &moonSky
	sea, moonSea := base, night
	sea.Camera = scene.PerspectiveCamera{Position: scene.Vector3{Y: 2, Z: 6}, FOV: 60, Near: 0.1, Far: 5000}
	moonSea.Camera, sea.Graph, moonSea.Graph = sea.Camera, reflected.Graph, reflected.Graph
	sea.Environment.Sky, moonSea.Environment.Sky = cloudy.Environment.Sky, &moonSky
	sea.Environment.Ocean = &scene.Ocean{Level: -0.6, WindDirection: 30}
	moonSea.Environment.Ocean = &scene.Ocean{Level: -0.6, WaveHeight: 2, WaveLength: 9, Choppiness: 1, Foam: 1}
	// The wind sea that kernels simulate, with whitecaps.
	gale, storm := sea, scene.OceanPreset("storm")
	gale.Camera.Position.Y = 5
	gale.Environment.Ocean = &scene.Ocean{Level: -0.6, WindDirection: 30, Foam: 1, Spectrum: &storm}
	// The water shows the scene that stands in it.
	mirror, glade := sea, sea
	mirror.Environment.Ocean = &scene.Ocean{Level: -0.6, WaveHeight: 0.15, WaveLength: 6, Reflections: &scene.OceanReflections{Mode: "ssr"}}
	glade.Camera.Position.Z += 3
	// The same water from below: the undersides show, which no picture from above has.
	pond := mirror
	pond.Environment.Ocean = &scene.Ocean{Level: -0.6, WaveHeight: 0.15, WaveLength: 6, Reflections: &scene.OceanReflections{Mode: "planar", Resolution: 1}}
	quiet := scene.OceanPreset("calm")
	glade.Environment.Ocean = &scene.Ocean{Level: -0.6, WindDirection: 30, Spectrum: &quiet, Reflections: &scene.OceanReflections{Mode: "ssr", Resolution: 1}}
	heights, err := scene.HeightmapFromFunc(65, 65, func(u, v float64) float64 {
		return 0.62 * math.Exp(-((u-0.5)*(u-0.5)+(v-0.42)*(v-0.42))*14)
	})
	if err != nil {
		t.Fatal(err)
	}
	seabed, err := scene.BakeShoreline(&scene.Terrain{Width: 60, HeightScale: 8, Position: scene.Vector3{Y: -4}, Heightmap: heights}, -0.6, scene.OceanShoreline{Distance: 8})
	if err != nil {
		t.Fatal(err)
	}
	shore := base
	shore.Camera = scene.PerspectiveCamera{Position: scene.Vector3{Y: 7, Z: 16}, Rotation: scene.Euler{X: -0.35}, FOV: 55, Near: 0.1, Far: 5000}
	shore.Environment.Sky = &scene.Sky{Mode: "physical", SunDirection: scene.Vec3(0.3, 0.6, -0.7)}
	shore.Environment.Ocean = &scene.Ocean{Level: -0.6, WindDirection: 30, WaveHeight: 0.4, Clarity: 6, Bathymetry: seabed}
	shore.Graph = scene.NewGraph(light, scene.Mesh{ID: "ground", Geometry: scene.BoxGeometry{Width: 60, Height: 0.1, Depth: 60}, Position: scene.Vec3(0, -2.2, 0), Material: material})
	// Every texture of the ground, both masks, all levels, and shadows of every kind.
	hills := base
	hills.Camera = scene.PerspectiveCamera{Position: scene.Vector3{X: 2, Y: 7, Z: 24}, Rotation: scene.Euler{X: -0.3}, FOV: 55, Near: 0.1, Far: 500}
	rough, err := scene.HeightmapFromFunc(129, 129, func(u, v float64) float64 {
		return 0.5 + 0.3*math.Sin(u*19)*math.Cos(v*13) + 0.15*math.Sin(u*47+v*31)
	})
	if err != nil {
		t.Fatal(err)
	}
	splat := &scene.SplatMap{Columns: 8, Rows: 8}
	for i := range 64 {
		splat.Data = append(splat.Data, byte(i*4), byte(255-i*3), byte(i%8*32), 255)
	}
	hills.Environment.Terrain = &scene.Terrain{Width: 60, HeightScale: 9, Position: scene.Vector3{Y: -5}, Heightmap: rough, Splat: splat, PixelError: 4, Layers: []scene.TerrainLayer{
		{Color: "#a0c070", Albedo: texels, Normal: texels, Scale: 3}, {Color: "#ffc0a0", Albedo: texels, Normal: texels, Scale: 5, MinSlope: 25},
		{Color: "#80a0ff", Albedo: texels, Normal: texels, MaxHeight: scene.Float(-1)}, {Color: "#ffffff", Albedo: texels, Normal: texels, Roughness: 0.3, MinHeight: scene.Float(1)}}}
	hills.Graph = scene.NewGraph(
		scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 2, Height: 5, Depth: 2}, Position: scene.Vec3(1, 1, 8), Material: material, CastShadow: true, ReceiveShadow: true},
		scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.6, Direction: scene.Vec3(-0.8, -0.5, -0.3), CastShadow: true},
		scene.SpotLight{ID: "beam", Color: "#ffc080", Intensity: 900, Position: scene.Vec3(9, 6, 14), Direction: scene.Vec3(-0.8, -0.5, -0.4), Angle: 0.7, Penumbra: 0.4, CastShadow: true, ShadowSize: 512})
	hills.PostFX.Effects = []scene.PostEffect{scene.GTAO{Radius: 2, Intensity: 1.5}}
	panels := base
	panels.Graph = reflected.Graph
	panels.Graph.Nodes = append(slices.Clone(panels.Graph.Nodes),
		scene.RectAreaLight{ID: "panel", Color: "#ffd0a0", Intensity: 4, Position: scene.Vec3(-1.5, 1.5, 2.5), Direction: scene.Vec3(0.5, -0.5, -1), Width: 2, Height: 1},
		scene.RectAreaLight{ID: "strip", Color: "#80a0ff", Intensity: 6, Position: scene.Vec3(2.5, 0, 1), Direction: scene.Vec3(-1, 0, -0.4), Width: 0.3, Height: 3, Range: 8, Decay: 1})
	lamps := base
	lamps.Graph = reflected.Graph
	lamps.Graph.Nodes = append(slices.Clone(lamps.Graph.Nodes),
		scene.Mesh{ID: "backdrop", Geometry: scene.BoxGeometry{Width: 8, Height: 5, Depth: 0.2}, Position: scene.Vec3(0, 0, -1.5), Material: scene.StandardMaterial{Color: "#ffffff", Roughness: 1}, ReceiveShadow: true},
		scene.Mesh{ID: "post", Geometry: scene.BoxGeometry{Width: 0.2, Height: 1.6, Depth: 0.2}, Position: scene.Vec3(0.9, 0, 0.8), Material: scene.StandardMaterial{Color: "#80a0ff", Roughness: 1}, CastShadow: true},
		scene.PointLight{ID: "bulb", Intensity: 12, Position: scene.Vec3(0.3, 0.4, 2.2), CastShadow: true},
		scene.SpotLight{ID: "beam", Color: "#ffc080", Intensity: 40, Position: scene.Vec3(3, 2, 3), Direction: scene.Vec3(-0.7, -0.5, -1), Angle: 0.7, Penumbra: 0.4, CastShadow: true, ShadowSize: 512, ShadowSoftness: 0.2},
		scene.DirectionalLight{ID: "side", Color: "#a0c0ff", Intensity: 0.6, Direction: scene.Vec3(-1, -0.2, -0.8), CastShadow: true, ShadowSize: 512})
	shapes := lamps
	shapes.Graph.Nodes = lamps.Graph.Nodes[:len(lamps.Graph.Nodes)-3]
	shapes.Environment.AreaLights = []scene.AreaLight{
		{Shape: scene.AreaLightShapeDisk, Color: "#ffd0a0", Intensity: 5, Position: scene.Vec3(-1.5, 1.5, 2.5), Direction: scene.Vec3(0.5, -0.5, -1), Radius: 0.5, CastShadow: true},
		{Shape: scene.AreaLightShapeTube, Color: "#80a0ff", Intensity: 6, Position: scene.Vec3(0.4, 0.9, 0.6), Tangent: scene.Vec3(1, 0.2, 0), Width: 2, Radius: 0.05},
		{Color: "#80ff90", Intensity: 3, Position: scene.Vec3(2, -0.5, 0), Direction: scene.Vec3(1, 0, 0), Tangent: scene.Vec3(0, 1, 1), Width: 1, Height: 0.3, TwoSided: true},
	}
	dust := fog
	dust.Graph.Nodes = append(slices.Clone(fog.Graph.Nodes),
		scene.Points{ID: "dust", Count: 60, Color: "#ffd080", Style: "glow", BlendMode: "additive", Attenuation: true, MaxPixelSize: 30,
			Generator: &scene.PointsGenerator{Seed: 3, Stride: 4, OffsetY: 1, OffsetZ: 2, OffsetSize: 3, Extent: scene.Vec3(5, 3, 3), SizeMin: 0.1, SizeMax: 0.8}},
		scene.Points{ID: "stars", Count: 3, Style: "focus", BlendMode: "alpha", Positions: []scene.Vector3{scene.Vec3(-1, 0.8, 1), scene.Vec3(0, 1, 1), scene.Vec3(1.1, 0.7, 1)},
			Sizes: []float64{9, 15, 21}, Colors: []string{"#ff4040", "#40ff40", "#4080ff"}},
		scene.Points{ID: "blocks", Count: 2, Size: 12, Opacity: 0.6, Color: "#ff60c0", Positions: []scene.Vector3{scene.Vec3(-0.6, -0.5, 1), scene.Vec3(0.7, -0.6, 1)}})
	flags := fog
	flags.Graph.Nodes = append(slices.Clone(fog.Graph.Nodes),
		scene.Sprite{ID: "large", Src: texels, Position: scene.Vec3(-0.8, 0.2, 1), Width: 1.4, Opacity: 0.7},
		scene.Sprite{ID: "wide", Src: texels, Position: scene.Vec3(0.9, 0.4, 1), Width: 1.2, Height: 0.5, Fit: "cover"},
		scene.Sprite{ID: "front", Src: texels, Position: scene.Vec3(0.6, 0.1, 1), Width: 0.7, Height: 0.4, Fit: "fill", Priority: 2, OffsetX: 5.5},
		scene.Sprite{ID: "hidden", Src: texels, Position: scene.Vec3(0, 0, -3), Occlude: true})
	strokes := base
	strokes.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.SMAA{}}}
	stroke := func(id string, material scene.Material, points ...scene.Vector3) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.LinesGeometry{Points: points}, Material: material}
	}
	colored, half := func(color string) scene.MaterialStyle { return scene.MaterialStyle{Color: color} }, 0.5
	strokes.Graph = scene.NewGraph(light,
		scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 0.7, Height: 0.7, Depth: 0.7}, Position: scene.Vec3(-1, -1.1, 0.2), Material: material},
		stroke("solid", scene.LineBasicMaterial{MaterialStyle: colored("#ff8040"), Width: 5}, scene.Vec3(-2.6, 1.6, 0), scene.Vec3(-0.4, 1.9, 1), scene.Vec3(-1.5, 0.3, -2)),
		stroke("dashes", scene.LineDashedMaterial{MaterialStyle: colored("#40c0ff"), Width: 4, DashSize: 14, GapSize: 6}, scene.Vec3(0.4, 1.7, 2), scene.Vec3(2.6, 0.4, -6)),
		stroke("clear", scene.LineBasicMaterial{MaterialStyle: scene.MaterialStyle{Color: "#80ff80", Opacity: &half}, Width: 11}, scene.Vec3(-2.6, -1.4, 0), scene.Vec3(2.4, -0.7, 0)),
		// One end is behind the camera.
		stroke("passing", scene.LineDashedMaterial{MaterialStyle: colored("#ffffff"), Width: 3, DashSize: 9}, scene.Vec3(1, -0.6, 12), scene.Vec3(-1, -0.4, -20)),
	)
	settled := lit
	settled.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.TAA{}}}
	moving := settled
	moving.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.MotionBlur{Quality: scene.MotionBlurHigh, Strength: 1, MaxBlur: 64}, scene.TAA{TrackInstances: true}, scene.WBOIT{WeightPower: 4, DepthScale: 5}}}
	mover := func(id string, x, y, z float64, material scene.Material) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Position: scene.Vec3(x, y, z), Rotation: scene.Euler{X: 0.25, Y: 0.45, Z: 0.2}, Material: material}
	}
	glass := scene.StandardMaterial{Color: "#60a0ff", Opacity: &half}
	moving.Graph = scene.NewGraph(light, mover("box", -2, 0.9, 0, material), mover("skinned-box", -1, -0.9, 0, material),
		mover("glass", -1.3, 0.6, 1, glass), mover("skinned-glass", -0.3, -0.6, 1, glass))
	// A polished floor at a flat angle, under boxes and a skinned one.
	polished := base
	polished.Camera = scene.PerspectiveCamera{Position: scene.Vector3{Y: 0.7, Z: 6}, FOV: 50, Near: 0.1, Far: 40}
	polished.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.SSR{Intensity: 2, MaxDistance: 12}}}
	polished.Graph = scene.NewGraph(light,
		scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 18, Height: 0.2, Depth: 18}, Position: scene.Vector3{Y: -0.1}, Material: scene.StandardMaterial{Color: "#404850", Roughness: 0.15, Metalness: 1}},
		mover("box", -1.4, 0.8, 0, material), mover("skinned-box", 0.2, 0.8, -1, scene.StandardMaterial{Color: "#40c0ff", Roughness: 0.8}),
		mover("glow", 1.8, 0.8, 0.5, scene.FlatMaterial{Color: "#ff4040"}))
	// The same objects close to the floor, so that they dim the ambient light and cast
	// contact shadows there. Paint lies on the floor and on a box.
	corners := polished
	corners.Environment = scene.Environment{AmbientColor: "#c0d0ff", AmbientIntensity: 1}
	corners.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.GTAO{Radius: 16, Intensity: 1.5}, scene.Decals{
		Materials: []scene.DecalMaterial{
			{Name: "sign", Albedo: decalImage, Columns: 2, Roughness: 0.3, EdgeFade: 0.02},
			{Name: "dirt", Albedo: decalImage, Columns: 2, Blend: "multiply", Color: "#c0a080"},
			{Name: "glow", Color: "#000000", EmissiveColor: "#20ff40", EmissiveIntensity: 0.8},
		},
		Items: []scene.ProjectedDecal{
			{Material: "sign", Position: scene.Vector3{X: 0.2, Z: 1.6}, Size: scene.Vector3{X: 1.6, Y: 1.6, Z: 0.5}, Rotation: 0.4},
			{Material: "dirt", Position: scene.Vector3{X: 0.9, Z: 1.4}, Size: scene.Vector3{X: 1.6, Y: 1.6, Z: 0.5}, Frame: 1},
			{Material: "sign", Position: scene.Vector3{X: -1.4, Y: 0.55, Z: 0.5}, Normal: scene.Vector3{Z: 1}, Frame: 1, Size: scene.Vector3{X: 1, Y: 1, Z: 0.8}},
			{Material: "glow", Position: scene.Vector3{X: 1.8, Z: 1.8}, Size: scene.Vector3{X: 0.7, Y: 0.7, Z: 0.4}, Opacity: 0.6},
		},
	}, scene.ContactShadows{Distance: 1.5, Thickness: 0.6, Intensity: 0.8}}}
	corners.Graph = scene.NewGraph(light,
		scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 18, Height: 0.2, Depth: 18}, Position: scene.Vector3{Y: -0.1}, Material: scene.StandardMaterial{Color: "#c0c0c0", Roughness: 0.9}},
		mover("box", -1.4, 0.55, 0, material), mover("skinned-box", 0.2, 0.55, -1, scene.StandardMaterial{Color: "#40c0ff", Roughness: 0.4}),
		mover("glow", 1.8, 0.55, 0.5, scene.FlatMaterial{Color: "#ff4040"}))
	// The tone curve between effects that work on light and on the colors of the screen.
	graded := settled
	graded.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.Bloom{Threshold: 0.4, Strength: 0.8}, scene.Tonemap{Mode: scene.TonemapReinhard, Exposure: 1.5},
		scene.ColorGrade{Exposure: 1, Contrast: 1.2, Saturation: 1.3}, scene.Vignette{Intensity: 1}, scene.FXAA{}, scene.Sharpen{Strength: 1}, scene.Grain{Intensity: 0.05}}}
	// Overlay meshes behind a wall, except for the last one, which lies too far behind it.
	overlays := base
	over := func(mesh scene.Mesh, mode scene.OverlayMode, order int) scene.Mesh {
		mesh.Overlay, mesh.OverlayOrder = mode, order
		return mesh
	}
	tile := func(id string, x, z float64) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.BoxGeometry{Width: 0.8, Height: 0.8, Depth: 0.02}, Position: scene.Vector3{X: x, Y: -0.8, Z: z}, Material: material}
	}
	overlays.Graph = scene.NewGraph(light,
		scene.Mesh{ID: "wall", Geometry: scene.BoxGeometry{Width: 6, Height: 4, Depth: 0.2}, Material: scene.StandardMaterial{Color: "#406080", Roughness: 0.8}},
		over(mover("box", -1.4, 0.8, -1, material), scene.OverlayAlways, 1),
		over(mover("skinned-box", 0.2, 0.8, -1, scene.StandardMaterial{Color: "#40c0ff", Roughness: 0.8}), scene.OverlayAlways, 1),
		over(mover("glass", 1, 0.6, -1.5, scene.StandardMaterial{Color: "#ffffff", Opacity: scene.Float(0.5)}), scene.OverlayAlways, 2),
		over(tile("close", -1, 0.075), scene.OverlayBias, 0), over(tile("far", 1, -0.05), scene.OverlayBias, 0))
	// Balls with one layered material each.
	layered := base
	layered.Environment.AmbientIntensity = 0.8
	ball := func(id string, x, y float64, m scene.StandardMaterial) scene.Mesh {
		m.Color, m.Roughness = "#8040a0", 0.5
		return scene.Mesh{ID: id, Geometry: scene.SphereGeometry{Radius: 0.6, Segments: 48}, Material: m, Position: scene.Vec3(x, y, 0)}
	}
	layered.Graph = scene.NewGraph(light,
		ball("polished-coat", -2.2, 0.8, scene.StandardMaterial{Clearcoat: 1, ClearcoatRoughness: 0.1}),
		ball("rough-coat", -0.7, 0.8, scene.StandardMaterial{Clearcoat: 0.7, ClearcoatRoughness: 0.5}),
		ball("velvet", 0.8, 0.8, scene.StandardMaterial{Sheen: 1, SheenColor: &[3]float64{1, 0.6, 0.3}, SheenRoughness: scene.Float(0.3)}),
		ball("brushed", -2.2, -0.7, scene.StandardMaterial{Metalness: 1, Anisotropy: 0.8, AnisotropyRotation: 0.6}),
		ball("brushed-across", -0.7, -0.7, scene.StandardMaterial{Metalness: 0.5, Anisotropy: -0.6}),
		ball("oiled", 0.8, -0.7, scene.StandardMaterial{Metalness: 1, Iridescence: 1, IridescenceIOR: scene.Float(1.6), IridescenceThicknessMax: scene.Float(300)}),
		ball("coated-velvet", 2.3, 0.8, scene.StandardMaterial{Sheen: 0.8, Clearcoat: 1}),
		ball("crystal", 2.3, -0.7, scene.StandardMaterial{Transmission: 0.9, Thickness: 0.8, Dispersion: 4, AttenuationColor: &[3]float64{0.9, 0.6, 0.3}, AttenuationDistance: 1}),
		scene.Mesh{ID: "behind-crystal", Geometry: scene.BoxGeometry{Width: 0.3, Height: 1.2, Depth: 0.1}, Material: scene.StandardMaterial{Color: "#f0f0f0"}, Position: scene.Vec3(2.8, -0.8, -1.5)},
	)
	// The same layers with a map each, and one ball with several maps.
	mapped := layered
	mapped.Graph = scene.NewGraph(light,
		ball("coat", -2.2, 0.8, scene.StandardMaterial{Clearcoat: 1, ClearcoatRoughness: 0.6, ClearcoatRoughnessMap: texels}),
		ball("bumps", -0.7, 0.8, scene.StandardMaterial{Clearcoat: 1, ClearcoatRoughness: 0.3, ClearcoatNormalMap: texels, ClearcoatNormalScale: scene.Float(0.4)}),
		ball("velvet", 0.8, 0.8, scene.StandardMaterial{SheenColorMap: texels}),
		ball("several", 2.3, 0.8, scene.StandardMaterial{Clearcoat: 1, ClearcoatRoughness: 0.5, ClearcoatRoughnessMap: texels, SheenColorMap: texels, SheenRoughnessMap: texels}),
		ball("brushed", -2.2, -0.7, scene.StandardMaterial{Metalness: 1, Anisotropy: 0.8, AnisotropyMap: texels}),
		ball("oiled", -0.7, -0.7, scene.StandardMaterial{Metalness: 1, Iridescence: 1, IridescenceThicknessMax: scene.Float(600), IridescenceThicknessMap: texels}),
		ball("crystal", 0.8, -0.7, scene.StandardMaterial{Transmission: 1, TransmissionMap: texels, Thickness: 0.8, ThicknessMap: texels, AttenuationColor: &[3]float64{0.9, 0.6, 0.3}, AttenuationDistance: 0.5}),
	)
	// Thin surfaces under light from behind, from each kind of light.
	leaves := base
	leaves.Graph = scene.NewGraph(
		scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1, Direction: scene.Vector3{X: 0.5, Y: -0.3, Z: 1}},
		scene.PointLight{ID: "lamp", Color: "#80a0ff", Intensity: 4, Position: scene.Vector3{X: -1, Z: -1.5}},
		scene.RectAreaLight{ID: "window", Color: "#ffd0a0", Intensity: 4, Position: scene.Vector3{Z: -2}, Direction: scene.Vector3{Z: 1}, Width: 3, Height: 1},
		scene.HemisphereLight{ID: "sky", SkyColor: "#4060ff", GroundColor: "#a04010", Intensity: 0.4},
		ball("solid", -1.6, 0.8, scene.StandardMaterial{}),
		ball("leaf", 0, 0.8, scene.StandardMaterial{DiffuseTransmission: 0.7, DiffuseTransmissionColor: &[3]float64{0.6, 0.9, 0.1}}),
		ball("half-metal", 1.6, 0.8, scene.StandardMaterial{DiffuseTransmission: 1, Metalness: 0.5}),
		ball("mapped-strength", -1.6, -0.8, scene.StandardMaterial{DiffuseTransmission: 1, DiffuseTransmissionMap: texels}),
		ball("mapped-color", 0, -0.8, scene.StandardMaterial{DiffuseTransmission: 1, DiffuseTransmissionColorMap: texels}),
		ball("glass", 1.6, -0.8, scene.StandardMaterial{DiffuseTransmission: 0.6, Transmission: 0.5}),
	)

	// Light beyond the half floats that a scene is drawn into, with an exposure that
	// brings it back.
	blinding := base
	strong := light
	strong.Intensity = 3e5
	blinding.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.GodRays{}, scene.WBOIT{}, scene.Decals{
		Materials: []scene.DecalMaterial{{Name: "glow", Color: "#000000", EmissiveColor: "#20ff40", EmissiveIntensity: 1e6}},
		Items:     []scene.ProjectedDecal{{Material: "glow", Position: scene.Vector3{X: 1.4, Z: 0.5}, Normal: scene.Vector3{Z: 1}, Size: scene.Vector3{X: 0.6, Y: 0.6, Z: 0.8}}},
	}, scene.TAA{}, scene.Bloom{Threshold: 1e4, Strength: 0.5}, scene.Tonemap{Exposure: 1e-5}}}
	blinding.Graph = scene.NewGraph(strong, mover("box", -1.4, 0, 0, material), mover("target", 1.4, 0, 0, material),
		mover("glass", -0.6, 0.3, 1, glass), mover("rear-glass", 0.3, -0.3, 0.5, scene.StandardMaterial{Color: "#ff8040", Opacity: &half}))

	painted := lit
	painted.Graph = scene.NewGraph(light, scene.Model{ID: "solid", Src: nativeGPUPaintedModel(t, "OPAQUE"), Position: scene.Vec3(-1.4, 0, 0)},
		scene.Model{ID: "clear", Src: nativeGPUPaintedModel(t, "BLEND"), Position: scene.Vec3(1.4, 0.8, 0)},
		scene.Model{ID: "cut", Src: nativeGPUPaintedModel(t, "MASK"), Position: scene.Vec3(1.4, -0.9, 0)})

	// Light that spreads under the surface, on meshes and instances, across an edge.
	waxen := base
	waxen.Environment.HairSSS = &scene.HairSSSConfig{Enabled: true, Subsurface: true, ScatterRadius: 4}
	block := func(id, color string, x, strength float64) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.BoxGeometry{Width: 0.5, Height: 1.4, Depth: 0.5}, Position: scene.Vec3(x, -0.6, 0),
			Material: scene.StandardMaterial{Color: color, Subsurface: strength}}
	}
	waxen.Graph = scene.NewGraph(light, ball("skin", -1.6, 0.8, scene.StandardMaterial{Color: "#e0b8a0", Subsurface: 1}),
		ball("stone", 0, 0.8, scene.StandardMaterial{Color: "#e0b8a0"}), block("white", "#ffffff", -0.5, 1), block("black", "#101010", 0, 1), block("half", "#ffffff", 0.5, 0.5),
		scene.InstancedMesh{ID: "wax", Count: 2, Geometry: scene.BoxGeometry{Width: 0.6, Height: 0.6, Depth: 0.6}, Material: scene.StandardMaterial{Color: "#ff6040", Subsurface: 0.8},
			Positions: []scene.Vector3{{X: 1.6, Y: 0.8}, {X: 1.9, Y: -0.6, Z: -0.5}}})

	// Reeds that a gust bends by different amounts, and a rigid post among them.
	windy, calm := base, &scene.Terrain{Heightmap: &scene.Heightmap{Columns: 2, Rows: 2, Data: []uint16{0, 0, 0, 0}}, Width: 5, Position: scene.Vec3(0, -1.2, 0)}
	windy.Environment.Wind = &scene.Wind{Direction: 70, Speed: 9, Gust: 0.6, GustScale: 3}
	plant := func(name, color string, sway float64) scene.ScatterSpecies {
		return scene.ScatterSpecies{Name: name, Density: 0.6, MinScale: 0.7, MaxScale: 1.3, Wind: sway, WindHeight: 1, LODs: []scene.ScatterLOD{{Distance: 100,
			Geometry: scene.BoxGeometry{Width: 0.15, Height: 2, Depth: 0.15}, Material: scene.StandardMaterial{Color: color}}}}
	}
	windy.Graph = scene.NewGraph(light, scene.Scatter{ID: "bank", Terrain: calm, Seed: 4, Species: []scene.ScatterSpecies{plant("reed", "#80b040", 0.9), plant("post", "#b0b0b0", 0)}})

	// A hall with small lamps. Seventy of them hang in one spot, more than a cell of
	// 128 lights lists, so it falls back to all of them.
	hall := base
	hall.Camera = scene.PerspectiveCamera{Position: scene.Vector3{Y: 3, Z: 7}, Rotation: scene.Euler{X: -0.4}, FOV: 55, Near: 0.1, Far: 40}
	hall.Environment.ClusteredLighting = true
	nodes := []scene.Node{light,
		scene.PointLight{ID: "endless", Color: "#4060ff", Intensity: 0.4, Position: scene.Vector3{X: -3, Y: 1}},
		scene.RectAreaLight{ID: "panel", Color: "#ffffff", Intensity: 1, Width: 1, Height: 1, Position: scene.Vector3{X: 3, Y: 1.5}, Direction: scene.Vector3{Y: -1}},
		scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 14, Height: 0.1, Depth: 20}, Position: scene.Vector3{Y: -1.05, Z: -4}, Material: material},
		scene.Mesh{ID: "block", Geometry: scene.BoxGeometry{Width: 1.6, Height: 1.6, Depth: 1.6}, Position: scene.Vector3{Y: -0.2}, Rotation: scene.Euler{Y: 0.5}, Material: material},
	}
	colors := []string{"#ff5030", "#40ff60", "#5070ff", "#ffd040"}
	lamp := func(i int, at scene.Vector3, reach float64) scene.Node {
		if i%3 == 0 {
			return scene.SpotLight{ID: fmt.Sprint("lamp-", i), Color: colors[i%4], Intensity: 5, Range: reach * 2, Decay: 1, Angle: 0.4 + 0.1*float64(i%4), Penumbra: 0.3, Position: at, Direction: scene.Vector3{X: 0.4 * float64(i%5-2), Y: -1, Z: 0.2}}
		}
		return scene.PointLight{ID: fmt.Sprint("lamp-", i), Color: colors[i%4], Intensity: 2, Range: reach, Decay: 1, Position: at}
	}
	for i := range 40 {
		nodes = append(nodes, lamp(i, scene.Vector3{X: 1.5*float64(i%8) - 5.2, Y: -0.3 + 0.2*float64(i%3), Z: 3 - 3.4*float64(i/8)}, 1.3))
	}
	hallNear := hall
	hallNear.Graph = scene.NewGraph(nodes...)
	for i := range 70 {
		node := scene.PointLight{ID: fmt.Sprint("swarm-", i), Color: colors[i%4], Intensity: 0.05, Range: 1.5, Decay: 1, Position: scene.Vector3{X: 1.6 + 0.01*float64(i%10), Y: -0.4, Z: 1 + 0.01*float64(i/10)}}
		nodes = append(nodes, node)
	}
	hall.Graph = scene.NewGraph(nodes...)
	// The same without perspective, and with lists of the longer kind.
	flatHall := hall
	flatHall.Camera, flatHall.OrthographicCamera = scene.PerspectiveCamera{}, &scene.OrthographicCamera{Position: hall.Camera.Position, Rotation: hall.Camera.Rotation, Left: -6, Right: 5, Bottom: -4, Top: 4.25, Near: 0.5, Far: 30}
	for i := range 90 {
		nodes = append(nodes, lamp(100+i, scene.Vector3{X: 0.7*float64(i%15) - 5, Y: 0.4, Z: 2 - 1.3*float64(i/15)}, 0.9))
	}
	flatHall.Graph = scene.NewGraph(nodes...)

	return []nativeGPUFixture{{"hall", hallNear}, {"swarm", hall}, {"flathall", flatHall}, {"windy", windy}, {"rooms", rooms}, {"waxen", waxen}, {"leaves", leaves}, {"painted", painted}, {"blinding", blinding}, {"layered", layered}, {"mapped", mapped}, {"overlays", overlays}, {"corners", corners}, {"graded", graded}, {"polished", polished}, {"moving", moving}, {"settled", settled}, {"strokes", strokes}, {"daylight", daylight}, {"flags", flags}, {"dust", dust}, {"lamps", lamps}, {"shapes", shapes}, {"night", night}, {"cloudy", cloudy}, {"sea", sea}, {"moonsea", moonSea}, {"gale", gale}, {"mirror", mirror}, {"pond", pond}, {"glade", glade}, {"shore", shore}, {"hills", hills}, {"moonlit", moonlit}, {"panels", panels}, {"gradient", gradient}, {"backdrop", backdrop}, {"textured", textured}, {"reflected", reflected}, {"baked", baked}, {"probes", probes}, {"surfaces", surfaces}, {"looks", looks}, {"fog", fog}, {"tinted", tinted}, {"lit", lit}, {"shadowed", shadowed}, {"instanced", instanced}, {"orthographic", orthographic}}
}

// nativeGPUPaintedModel writes a square whose corners differ in color and opacity.
func nativeGPUPaintedModel(t *testing.T, alphaMode string) string {
	t.Helper()
	doc := gltfedit.New("gosx parity test")
	accessor := func(kind string, values ...float64) int {
		index, err := doc.AddAccessor(values, kind, gltfedit.ComponentFloat, false, 0)
		if err != nil {
			t.Fatal(err)
		}
		return index
	}
	mesh := 0
	doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{{Material: &mesh, Attributes: map[string]int{
		"POSITION": accessor("VEC3", -1, -0.8, 0, 1, -0.8, 0, 1, 0.8, 0.4, -1, -0.8, 0, 1, 0.8, 0.4, -1, 0.8, 0.4),
		"COLOR_0":  accessor("VEC4", 1, 0.1, 0.1, 1, 0.1, 1, 0.1, 0.2, 0.1, 0.1, 1, 1, 1, 0.1, 0.1, 1, 0.1, 0.1, 1, 1, 1, 1, 0.2, 0.1),
	}}}}}
	doc.AddNode(gltfedit.Node{Mesh: &mesh})
	doc.Scenes = []gltfedit.Scene{{Nodes: []int{0}}}
	doc.MarkScenesChanged()
	material := map[string]any{"alphaMode": alphaMode, "doubleSided": true, "pbrMetallicRoughness": map[string]any{"baseColorFactor": []float64{0.8, 0.9, 1, 1}, "metallicFactor": 0, "roughnessFactor": 0.7}}
	if err := doc.SetSection("materials", []any{material}); err != nil {
		t.Fatal(err)
	}
	data, err := doc.WriteGLB()
	if err != nil {
		t.Fatal(err)
	}
	name := filepath.Join(t.TempDir(), "painted.glb")
	if err := os.WriteFile(name, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return name
}

func nativeGPUReference(t *testing.T, frame engine.RenderBundle, disableShadows bool) *image.RGBA {
	t.Helper()
	if len(frame.MeshObjects)+len(frame.InstancedMeshes) == 0 {
		t.Fatal("fixture produced no native mesh draws")
	}
	if disableShadows {
		frame.InstancedMeshes = slices.Clone(frame.InstancedMeshes)
		frame.MeshObjects = slices.Clone(frame.MeshObjects)
		for i := range frame.InstancedMeshes {
			frame.InstancedMeshes[i].CastShadow = false
		}
		for i := range frame.MeshObjects {
			frame.MeshObjects[i].CastShadow = false
		}
	}
	device, surface := headless.New(nativeGPUWidth, nativeGPUHeight)
	renderer, err := bundle.New(bundle.Config{Device: device, Surface: surface})
	if err != nil {
		t.Fatal(err)
	}
	defer device.Destroy()
	defer renderer.Destroy()
	step := nativeGPUStep(frame)
	if step != 0 {
		frame.InstancedMeshes = slices.Clone(frame.InstancedMeshes)
		for i := range frame.InstancedMeshes {
			frame.InstancedMeshes[i].Transforms = slices.Clone(frame.InstancedMeshes[i].Transforms)
		}
	}
	for range nativeGPUFrames(frame) {
		for i := range frame.InstancedMeshes {
			for x := 12; x < len(frame.InstancedMeshes[i].Transforms); x += 16 {
				frame.InstancedMeshes[i].Transforms[x] += step
			}
		}
		if err := renderer.Frame(frame, nativeGPUWidth, nativeGPUHeight, 0); err != nil {
			t.Fatal(err)
		}
	}
	return device.Framebuffer()
}

// nativeGPUStep is how far every mesh moves before each frame. The fixture with
// movers is the one that tracks instances.
func nativeGPUStep(frame engine.RenderBundle) float64 {
	for _, effect := range frame.PostEffects {
		if effect.Params["trackInstances"] > 0 {
			return 0.08
		}
	}
	return 0
}

// nativeGPUFrames is the number of frames to draw before the picture is read.
// Temporal antialiasing needs a few to gather a history.
func nativeGPUFrames(frame engine.RenderBundle) int {
	if slices.ContainsFunc(frame.PostEffects, func(e engine.RenderPostEffect) bool { return e.Kind == "taa" }) {
		return 12
	}
	return 1
}

// Eight code values per RGBA channel allow float/half-float quantization. A
// maximum of 1% of pixels may exceed that tolerance at raster/FXAA/shadow edges;
// the whole-image mean absolute channel error must also stay <= 2/255. No pixel
// alignment, colour normalization, or adaptive tolerance is applied.
func nativeGPUCompare(t *testing.T, actual, reference *image.RGBA) {
	t.Helper()
	const tolerance, maxBadFraction, maxMeanError = 8, 0.01, 2.0
	bad, maxDelta, total := 0, 0, 0
	for i := 0; i < len(reference.Pix); i += 4 {
		pixelBad := false
		for c := 0; c < 4; c++ {
			delta := int(actual.Pix[i+c]) - int(reference.Pix[i+c])
			if delta < 0 {
				delta = -delta
			}
			total += delta
			maxDelta = max(maxDelta, delta)
			pixelBad = pixelBad || delta > tolerance
		}
		if pixelBad {
			bad++
		}
	}
	fraction := float64(bad) / float64(len(reference.Pix)/4)
	mean := float64(total) / float64(len(reference.Pix))
	t.Logf("RGBA tolerance %d/255: %.3f%% pixels exceed it, mean channel error %.3f, max %d", tolerance, fraction*100, mean, maxDelta)
	if fraction > maxBadFraction || mean > maxMeanError {
		t.Errorf("native GPU/headless parity: want <= 1%% pixels above %d/255 and mean channel error <= 2/255", tolerance)
	}
}

func nativeGPUArtifacts(t *testing.T, name string, actual, reference *image.RGBA, samples []float64) {
	t.Helper()
	out := os.Getenv("GOSX_RENDER_OUT")
	if out == "" {
		return
	}
	if err := os.MkdirAll(out, 0o755); err != nil {
		t.Fatal(err)
	}
	diff := image.NewRGBA(reference.Rect)
	for i := range diff.Pix {
		if i%4 == 3 {
			diff.Pix[i] = 255
		} else {
			delta := int(actual.Pix[i]) - int(reference.Pix[i])
			diff.Pix[i] = uint8(absNativeGPUDelta(delta))
		}
	}
	for label, img := range map[string]*image.RGBA{"gpu": actual, "headless": reference, "diff": diff} {
		file, err := os.Create(filepath.Join(out, "native-"+name+"-"+label+".png"))
		if err != nil {
			t.Fatal(err)
		}
		err = png.Encode(file, img)
		closeErr := file.Close()
		if err != nil || closeErr != nil {
			t.Fatalf("save PNG: encode %v, close %v", err, closeErr)
		}
	}
	data, err := json.MarshalIndent(map[string]any{"scene": name, "width": nativeGPUWidth, "height": nativeGPUHeight, "gpuMS": samples}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(out, "native-"+name+"-timing.json"), data, 0o644); err != nil {
		t.Fatal(err)
	}
}

func absNativeGPUDelta(v int) int {
	if v < 0 {
		return -v
	}
	return v
}

// TestNativeGPUParityFixtures also runs without Chrome. It prevents a blank
// fixture or an ineffective caster from making the GPU comparison vacuous.
func TestNativeGPUParityFixtures(t *testing.T) {
	for _, fixture := range nativeGPUFixtures(t) {
		t.Run(fixture.name, func(t *testing.T) {
			frame := preview.Bundle(fixture.props, preview.Options{Width: nativeGPUWidth, Height: nativeGPUHeight})
			img := nativeGPUReference(t, frame, false)
			nativeGPUAssertFixture(t, fixture.name, frame, img)
		})
	}
}

func nativeGPUAssertFixture(t *testing.T, name string, frame engine.RenderBundle, img *image.RGBA) {
	t.Helper()
	colors := map[[3]byte]int{}
	for i := 0; i < len(img.Pix); i += 4 {
		colors[[3]byte{img.Pix[i], img.Pix[i+1], img.Pix[i+2]}]++
	}
	largest := 0
	for _, count := range colors {
		largest = max(largest, count)
	}
	t.Logf("headless fixture: %d colors, most common covers %.1f%%", len(colors), 100*float64(largest)/float64(nativeGPUWidth*nativeGPUHeight))
	if len(colors) < 4 || largest > nativeGPUWidth*nativeGPUHeight*98/100 {
		t.Fatalf("fixture is blank or flat: %d colors, most common covers %d pixels", len(colors), largest)
	}
	if name == "instanced" && (len(frame.InstancedMeshes) != 1 || frame.InstancedMeshes[0].InstanceCount != 5) {
		t.Fatalf("fixture must exercise one five-instance GPU draw, got %v", frame.InstancedMeshes)
	}
	if name == "shadowed" {
		unshadowed := nativeGPUReference(t, frame, true)
		changed := 0
		for i := 0; i < len(img.Pix); i += 4 {
			if int(unshadowed.Pix[i])-int(img.Pix[i]) > 16 {
				changed++
			}
		}
		// Larger than the parity outlier allowance, so dropping the shadow
		// cannot pass as a few differing edge pixels.
		t.Logf("caster darkens %d pixels by >16/255 (%.2f%%)", changed, 100*float64(changed)/float64(nativeGPUWidth*nativeGPUHeight))
		if changed < nativeGPUWidth*nativeGPUHeight*2/100 {
			t.Fatalf("caster darkened only %d pixels by >16/255, want at least 2%% of the frame", changed)
		}
	}
}

// The hooks add readback usage and timestamps, never change shader source or
// pipeline state. The WASM fixture mounts render_full.go's engineRenderer and
// draws through the same bundle.Renderer.Frame as its production entry point.
const nativeGPUPage = `
const nativeState = { device: null, context: null, format: '', active: null, errors: [] };
async function nativeGPUProbe() {
  if (!navigator.gpu) return {reason: 'navigator.gpu is unavailable'};
  let adapter;
  try { adapter = await navigator.gpu.requestAdapter(); }
  catch (e) { return {reason: 'requestAdapter: ' + e}; }
  if (!adapter) return {reason: 'no WebGPU adapter'};
  const info = adapter.info || {}, description = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(' ');
  if (adapter.isFallbackAdapter || info.isFallbackAdapter || /swiftshader|llvmpipe|lavapipe|software/i.test(description))
    return {reason: 'software/fallback adapter: ' + description};
  try { const device = await adapter.requestDevice(); device.destroy(); }
  catch (e) { return {reason: 'requestDevice: ' + e}; }
  return {adapter: description || 'hardware adapter (description unavailable)'};
}
function nativeGPUInstallHooks() {
  const requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function(desc = {}) {
    const requiredFeatures = new Set(desc.requiredFeatures || []);
    if (this.features.has('timestamp-query')) requiredFeatures.add('timestamp-query');
    const device = await requestDevice.call(this, {...desc, requiredFeatures: [...requiredFeatures]});
    nativeState.device = device;
    device.addEventListener('uncapturederror', e => nativeState.errors.push(e.error && e.error.message ? e.error.constructor.name + ': ' + e.error.message : String(e.error)));
    device.lost.then(info => { if (info.reason !== 'destroyed') nativeState.errors.push('device lost: ' + info.message); });
    return device;
  };
  const configure = GPUCanvasContext.prototype.configure;
  GPUCanvasContext.prototype.configure = function(desc) {
    nativeState.context = this; nativeState.format = desc.format;
    return configure.call(this, {...desc, usage: (desc.usage || GPUTextureUsage.RENDER_ATTACHMENT) | GPUTextureUsage.COPY_SRC});
  };
  for (const method of ['beginRenderPass', 'beginComputePass']) {
    const begin = GPUCommandEncoder.prototype[method];
    GPUCommandEncoder.prototype[method] = function(desc = {}) {
      const sample = nativeState.active;
      if (sample) {
        if (sample.encoder && sample.encoder !== this) throw new Error('expected one native frame encoder');
        sample.encoder = this;
        if (sample.count + 2 > 512) throw new Error('native GPU timestamp capacity exceeded');
        desc = {...desc, timestampWrites: {querySet: sample.queries, beginningOfPassWriteIndex: sample.count++, endOfPassWriteIndex: sample.count++}};
      }
      return begin.call(this, desc);
    };
  }
  const finish = GPUCommandEncoder.prototype.finish;
  GPUCommandEncoder.prototype.finish = function(desc) {
    const sample = nativeState.active;
    if (sample && sample.encoder === this) {
      this.resolveQuerySet(sample.queries, 0, sample.count, sample.resolve, 0);
      this.copyBufferToBuffer(sample.resolve, 0, sample.read, 0, sample.count * 8);
    }
    return finish.call(this, desc);
  };
}
async function nativeGPULoad() {
  nativeGPUInstallHooks();
  const go = new Go(), module = await WebAssembly.instantiateStreaming(fetch('/native.wasm'), go.importObject);
  go.run(module.instance).catch(e => nativeState.errors.push('Go WASM runtime: ' + e));
  const deadline = performance.now() + 30000;
  while (typeof __gosx_render_engine_to_canvas !== 'function') {
    if (nativeState.errors.length) throw new Error(nativeState.errors.join('\n'));
    if (performance.now() > deadline) throw new Error('native WASM runtime did not register its canvas entry point');
    await new Promise(r => setTimeout(r, 10));
  }
  if (typeof __gosx_native_gpu_prepare !== 'function') throw new Error('missing test-only WASM prepare hook');
}
function nativeGPUDraw(req, step = 0) {
  const error = __gosx_native_gpu_frame(step);
  if (error !== null) throw new Error('native frame: ' + error);
}
async function nativeGPUPixels(req) {
  const device = nativeState.device, rowBytes = Math.ceil(req.width * 4 / 256) * 256;
  const buffer = device.createBuffer({size: rowBytes * req.height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
  // Submit the frame and copy its current swap-chain texture in the same JS
  // turn, before Chrome can present and replace that texture.
  for (let i = 0; i < req.frames; i++) nativeGPUDraw(req, req.step);
  const encoder = device.createCommandEncoder();
  encoder.copyTextureToBuffer({texture: nativeState.context.getCurrentTexture()}, {buffer, bytesPerRow: rowBytes}, [req.width, req.height]);
  device.queue.submit([encoder.finish()]);
  await buffer.mapAsync(GPUMapMode.READ);
  try {
    const mapped = new Uint8Array(buffer.getMappedRange()), pixels = new Uint8Array(req.width * req.height * 4);
    if (!['rgba8unorm', 'bgra8unorm'].includes(nativeState.format)) throw new Error('unexpected canvas format ' + nativeState.format);
    for (let y = 0; y < req.height; y++) {
      pixels.set(mapped.subarray(y * rowBytes, y * rowBytes + req.width * 4), y * req.width * 4);
    }
    if (nativeState.format === 'bgra8unorm') {
      for (let i = 0; i < pixels.length; i += 4) [pixels[i], pixels[i+2]] = [pixels[i+2], pixels[i]];
    }
    let binary = '';
    for (let i = 0; i < pixels.length; i += 8192) binary += String.fromCharCode(...pixels.subarray(i, i + 8192));
    return btoa(binary);
  } finally { buffer.unmap(); buffer.destroy(); }
}
async function nativeGPUTimedFrame(req) {
  const device = nativeState.device;
  const sample = {
    queries: device.createQuerySet({type: 'timestamp', count: 512}), count: 0, encoder: null,
    resolve: device.createBuffer({size: 512 * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC}),
    read: device.createBuffer({size: 512 * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ})
  };
  try {
    nativeState.active = sample;
    try { nativeGPUDraw(req); } finally { nativeState.active = null; }
    if (!sample.count) throw new Error('native frame recorded no timestamped passes');
    await sample.read.mapAsync(GPUMapMode.READ);
    const stamps = new BigUint64Array(sample.read.getMappedRange());
    const ms = Number(stamps[sample.count - 1] - stamps[0]) / 1e6;
    sample.read.unmap();
    return ms;
  } finally { sample.queries.destroy(); sample.resolve.destroy(); sample.read.destroy(); }
}
async function nativeGPURun(req) {
  await __gosx_native_gpu_prepare(req.id, 'native', req.bundle, req.width, req.height);
  try {
    const pixels = await nativeGPUPixels(req), gpu = [];
    let timingReason = '';
    const device = nativeState.device;
    if (device.features.has('timestamp-query')) {
      const warmEnd = performance.now() + 3000;
      while (performance.now() < warmEnd) {
        await new Promise(requestAnimationFrame);
        nativeGPUDraw(req);
        await device.queue.onSubmittedWorkDone();
      }
      for (let i = 0; i < 60; i++) {
        await new Promise(requestAnimationFrame);
        gpu.push(await nativeGPUTimedFrame(req));
      }
    } else { timingReason = 'GPU timestamp-query is unavailable; pixel parity was still checked'; }
    await device.queue.onSubmittedWorkDone();
    return {pixels, gpu, timingReason, errors: nativeState.errors.slice()};
  } finally { __gosx_dispose_engine_renderer(req.id); }
}
`
