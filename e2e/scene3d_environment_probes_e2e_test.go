//go:build e2e

package e2e

import (
	"fmt"
	"math"
	"testing"
	"time"

	"m31labs.dev/gosx/assetpipe/ibl"
	"m31labs.dev/gosx/scene"
)

func TestScene3DEnvironmentProbePixels(t *testing.T) {
	const width, height = 280, 200
	assets := make(map[string][]byte)
	products := func(name string, rgb [3]float64) scene.EnvironmentIBL {
		files, env := e2eSceneFiles(t, func(ibl.Vec3) (float64, float64, float64) { return rgb[0], rgb[1], rgb[2] })
		for _, d := range []*scene.TextureDescriptor{&env.Radiance, &env.Irradiance, &env.BRDFLUT} {
			uri := "/" + name + d.URI
			assets[uri] = files[d.URI]
			d.URI = uri
		}
		return env
	}
	global := products("global", [3]float64{0, 0, .5})
	box := func(left, right float64) scene.ProbeBounds {
		return scene.ProbeBounds{Min: scene.Vec3(left, -3, -2), Max: scene.Vec3(right, 3, 1)}
	}
	red := scene.EnvironmentProbe{ID: "red", Influence: box(-2.8, 1.1), Position: scene.Vec3(-1, 0, 0), BlendDistance: .75,
		IBL: products("red", [3]float64{.5, 0, 0})}
	green := scene.EnvironmentProbe{ID: "green", Influence: box(-1.1, 2.8), Position: scene.Vec3(1, 0, 0), BlendDistance: .75,
		IBL: products("green", [3]float64{0, .5, 0})}
	green.IBL.BRDFLUT = red.IBL.BRDFLUT
	mesh := func(id string, y, metalness float64) scene.Mesh {
		return scene.Mesh{ID: id, Geometry: scene.BoxGeometry{Width: 7, Height: 2.5, Depth: .1}, Position: scene.Vec3(0, y, -.2),
			Material: scene.StandardMaterial{Color: "#ffffff", Roughness: .35, Metalness: metalness}}
	}
	props := scene.Props{
		Width: width, Height: height, Responsive: scene.Bool(false), MSAASamples: 1,
		PreferWebGPU: scene.Bool(true), AutoRotate: scene.Bool(false), MaxDevicePixelRatio: 1, RenderBeforeModels: scene.Bool(true),
		OrthographicCamera: &scene.OrthographicCamera{Position: scene.Vec3(0, 0, 3), Left: -3.5, Right: 3.5, Top: 2.5, Bottom: -2.5, Near: .1, Far: 8},
		Environment:        scene.Environment{ToneMapping: "linear", IBL: global, LightModel: "physical"},
		Graph:              scene.NewGraph(mesh("diffuse", 1.25, 0), mesh("metal", -1.25, 1)),
	}
	flags := map[string]any{"enable-unsafe-webgpu": true, "use-webgpu-adapter": "swiftshader", "enable-unsafe-swiftshader": true, "use-gl": "angle", "use-angle": "swiftshader"}
	browser := newBrowserPage(t, e2eChromePath(t), flags, width+60, height+60, displayWedgeWebGPUTarget, time.Minute)
	sample := func(p scene.Props, active, failed int) [][3]int {
		t.Helper()
		url := renderUpgradeServerWithAssets(t, e2eRepoRoot(t), renderUpgradePage(t, "probe-test", width, height, p), assets)
		browser.navigate(t, url+"/")
		if !browser.pollFor(fmt.Sprintf(`(() => {
  const mount = document.getElementById('probe-test');
  const stats = mount.__gosxScene3DHandle?.getFrameStats();
  return mount.dataset.gosxScene3dBackend === 'webgpu' && stats?.completeFrames > 0 &&
    stats.failedResources === %d && Number(mount.dataset.gosxScene3dProbesActive || 0) === %d;
})()`, failed, active), 12*time.Second) {
			var diagnostic any
			_ = browser.tryEval(`(() => {
  const mount = document.getElementById('probe-test');
  return {active: mount.dataset.gosxScene3dProbesActive, failed: mount.dataset.gosxScene3dProbesFailed,
    probeError: mount.dataset.gosxScene3dProbesError, backend: mount.dataset.gosxScene3dBackend,
    ibl: mount.dataset.gosxScene3dIblState, stats: mount.__gosxScene3DHandle?.getFrameStats(),
    resources: performance.getEntriesByType('resource').map(r => [new URL(r.name).pathname, r.responseStatus])};
})()`, &diagnostic)
			t.Fatalf("expected %d active and %d failed probes: %v\nBrowser errors: %v\n%s", active, failed, diagnostic, browser.PageErrors(), browser.Console())
		}
		var rgb [][3]int
		browser.eval(t, `window.sampleDisplayWedge(40, '#probe-test canvas')`, &rgb)
		if len(rgb) != 35 {
			t.Fatalf("sample count = %d", len(rgb))
		}
		return append(rgb[7:14:14], rgb[21:28]...)
	}
	baseline := sample(props, 0, 0)
	props.Environment.Probes = []scene.EnvironmentProbe{red, green}
	lit := sample(props, 2, 0)
	decode := func(code int) float64 { return math.Pow((float64(code)/255+.055)/1.055, 2.4) }
	for row := range 2 {
		base, values := baseline[row*7:(row+1)*7], lit[row*7:(row+1)*7]
		if base[3][2] < 100 || values[0] != base[0] || values[6] != base[6] {
			t.Fatalf("row %d: global IBL should remain visible outside both boxes, got %v from %v", row, values, base)
		}
		if values[1][0] < 100 || values[1][1] > 1 || values[5][1] < 100 || values[5][0] > 1 {
			t.Fatalf("row %d: expected distinct probe colours, got %v", row, values)
		}
		for channel, singleProbe := range []int{1, 5} {
			if delta := decode(values[3][channel]) - .5*decode(values[singleProbe][channel]); math.Abs(delta) > .015 {
				t.Fatalf("row %d: overlap channel %d should have half radiance, delta %.4f, pixels %v", row, channel, delta, values)
			}
		}
	}
	// A loaded cubemap with incompatible metadata must settle as failed and
	// preserve the global result on the very same mesh.
	red.IBL.Radiance.URI = red.IBL.Irradiance.URI
	props.Environment.Probes = []scene.EnvironmentProbe{red}
	failed := sample(props, 0, 1)
	for i := range failed {
		if failed[i] != baseline[i] {
			t.Fatalf("invalid probe changed fallback pixel %d: %v vs %v", i, failed[i], baseline[i])
		}
	}
}
