//go:build e2e

package e2e

import (
	"fmt"
	"image"
	"testing"

	"m31labs.dev/gosx/assetpipe/meshlet"
	"m31labs.dev/gosx/scene"
)

// withVSM turns on virtual shadow maps in a scene of rockScene.
func withVSM(props map[string]any, config map[string]any) map[string]any {
	config["enabled"] = true
	props["scene"].(map[string]any)["environment"].(map[string]any)["vsm"] = config
	return props
}

// The copies of a mesh must cast into virtual shadow maps as ordinary meshes do.
func TestScene3DVirtualShadowsOfCopies(t *testing.T) {
	root := e2eRepoRoot(t)
	const rings = 24
	assets := map[string][]byte{"/rock.gsd": rockAsset(t, rings, meshlet.WriteHierarchy)}
	placements := scene.VisBufferPlacements{
		{Position: scene.Vector3{X: -2.4, Y: 1.2}, Rotation: scene.Euler{X: 0.4, Y: 1.1, Z: -0.7}},
		{Position: scene.Vector3{X: 1.2, Y: 2.6, Z: -1.5}, Rotation: scene.Euler{Z: 1.4}, Scale: 1.2},
		{Position: scene.Vector3{X: 0.6, Y: 0.6, Z: 0.4}, Rotation: scene.Euler{X: -1, Y: 0.3}, Scale: 0.6},
	}
	floor := scene.Mesh{ID: "floor", Position: scene.Vector3{Y: -0.25}, ReceiveShadow: true,
		Geometry: scene.BoxGeometry{Width: 14, Height: 0.5, Depth: 12}, Material: scene.StandardMaterial{Color: "#d8d2c4", Roughness: 0.8}}
	camera := scene.PerspectiveCamera{Position: scene.Vector3{Y: 8, Z: 7}, Rotation: scene.Euler{X: -0.85}, FOV: 50, Near: 0.1, Far: 60}
	sun := scene.DirectionalLight{ID: "shade", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: 0.6, Y: -1, Z: 0.2}, CastShadow: true}
	spot := scene.SpotLight{ID: "shade", Color: "#ffffff", Intensity: 200, Position: scene.Vector3{X: -4, Y: 9, Z: 2},
		Direction: scene.Vector3{X: 0.42, Y: -0.9, Z: -0.2}, Angle: 0.7, CastShadow: true}
	for name, test := range map[string]struct {
		light  scene.Node
		config func() map[string]any
	}{
		"sun": {sun, func() map[string]any { return map[string]any{"virtualResolution": 640, "physicalPages": 64} }},
		"levels": {sun, func() map[string]any {
			return map[string]any{"clipmapLevels": 3, "virtualResolution": 1024, "staticPageCache": true}
		}},
		// Drawn in four parts.
		"large": {spot, func() map[string]any { return map[string]any{"virtualResolution": 4096, "staticPageCache": true} }},
	} {
		t.Run(name, func(t *testing.T) {
			want := shootWebGPUScene(t, root, "vsm-copies-"+name+"-meshes", withVSM(rockScene(t, camera, nil, append(rockMeshes(rings, placements), test.light, floor)...), test.config()))
			copies := func(shot string, cast bool) int {
				vis := &scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &placements, CastShadow: cast, ReceiveShadow: true}
				got, _ := openWebGPUSceneWithAssets(t, root, "vsm-copies-"+name+shot, withVSM(rockScene(t, camera, vis, test.light, floor), test.config()), assets, "gosx-visbuffer-deferred-pbr")
				return differingPixels(want, got, 14)
			}
			if shaded := copies("-off", false); shaded < 3000 {
				t.Fatalf("the shadows cover %d pixels", shaded)
			}
			off := copies("-on", true)
			t.Logf("%d pixels differ from ordinary meshes", off)
			if off > 150 {
				t.Errorf("%d pixels differ from ordinary meshes", off)
			}
		})
	}
}

// A flight over a field of copies must look the same whether the pages of virtual
// shadow maps are kept or drawn again in every frame, and keeping them must save
// nearly all of the drawing.
func TestScene3DVirtualShadowsKeepPagesInFlight(t *testing.T) {
	root := e2eRepoRoot(t)
	const rings, side = 16, 9
	var field scene.VisBufferPlacements
	for i := range side * side {
		x, z := i%side, i/side
		field = append(field, scene.VisBufferPlacement{Position: scene.Vector3{X: 3.4 * float64(x-side/2), Y: 1 + float64((x*5+z*3)%4)*0.8, Z: -3.4 * float64(z)},
			Rotation: scene.Euler{Y: float64(x*7+z*13) * 0.61}, Scale: 0.9 + 0.05*float64((x*31+z*17)%10)})
	}
	page := func(cache bool) map[string]any {
		return withVSM(rockScene(t, scene.PerspectiveCamera{Position: scene.Vector3{Y: 9, Z: 6}, Rotation: scene.Euler{X: -0.8}, FOV: 55, Near: 0.1, Far: 100},
			&scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &field, CastShadow: true, ReceiveShadow: true},
			scene.DirectionalLight{ID: "shade", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: 0.5, Y: -1, Z: 0.2}, CastShadow: true},
			scene.Mesh{ID: "post", Position: scene.Vector3{X: 1.7, Y: 2, Z: -10}, Geometry: scene.BoxGeometry{Width: 0.5, Height: 4, Depth: 0.5}, Material: rockMaterial, CastShadow: true, ReceiveShadow: true},
			scene.Mesh{ID: "floor", Position: scene.Vector3{Y: -0.25, Z: -20}, ReceiveShadow: true,
				Geometry: scene.BoxGeometry{Width: 60, Height: 0.5, Depth: 60}, Material: scene.StandardMaterial{Color: "#d8d2c4", Roughness: 0.8}}),
			map[string]any{"clipmapLevels": 3, "virtualResolution": 1024, "staticPageCache": cache})
	}
	assets := map[string][]byte{"/rock.gsd": rockAsset(t, rings, meshlet.WriteHierarchy)}
	type tally struct{ Frames, Pages, Most int }
	open := func(name string, props map[string]any) (*browserPage, image.Image) {
		first, browser := openWebGPUSceneWithAssets(t, root, "vsm-flight-"+name, props, assets, "gosx-visbuffer-deferred-pbr", "gosx-cluster-shadow-pages")
		var ready bool
		browser.eval(t, `(() => {
			const api = window.__gosx_scene3d_vsm_wgpu_api, draw = api.renderVSMFrame, tally = window.vsmTally = { frames: 0, pages: 0, most: 0 };
			api.renderVSMFrame = (ctx) => {
				const drawn = draw(ctx);
				tally.frames++; tally.pages += drawn.dirtyPagesRendered; tally.most = Math.max(tally.most, drawn.dirtyPagesRendered);
				return drawn;
			};
			return true;
		})()`, &ready)
		return browser, first
	}
	// fly moves the camera in steps to z, and x half as far, and counts what is drawn.
	fly := func(browser *browserPage, from, to float64, steps int) (count tally) {
		browser.eval(t, fmt.Sprintf(`(async () => {
			const scene = document.getElementById("feature-shot").__gosxScene3DHandle;
			Object.assign(window.vsmTally, { frames: 0, pages: 0, most: 0 });
			for (let i = 1; i <= %[3]d; i++) {
				const at = %[1]g + (%[2]g - %[1]g) * i / %[3]d, before = scene.getFrameStats().completeFrames;
				scene.setCamera({ x: at / 2 - 3, y: 9, z: at, rotationX: -0.8, fov: 55, near: 0.1, far: 100 });
				for (let k = 0; k < 600 && scene.getFrameStats().completeFrames === before; k++) await new Promise((r) => requestAnimationFrame(r));
			}
			return window.vsmTally;
		})()`, from, to, steps), &count)
		return count
	}
	kept, start := open("kept", page(true))
	drawn, _ := open("drawn", page(false))
	from := 6.0
	for _, to := range []float64{3, -12} { // a slow flight, and one that leaves little of the finest level
		count, plain := fly(kept, from, to, 6), fly(drawn, from, to, 6)
		want, got := shootWebGPUPage(t, drawn, fmt.Sprintf("vsm-flight-drawn-%g", to)), shootWebGPUPage(t, kept, fmt.Sprintf("vsm-flight-kept-%g", to))
		off := differingPixels(want, got, 14)
		t.Logf("from %g to %g: %d pixels differ, %+v with kept pages and %+v without", from, to, off, count, plain)
		if off > 40 {
			t.Errorf("at %g: %d pixels differ from pages that are drawn in every frame", to, off)
		}
		if count.Pages == 0 || count.Pages*3 > plain.Pages {
			t.Errorf("from %g to %g: kept pages draw %+v, and without them it is %+v", from, to, count, plain)
		}
		from = to
		if moved := differingPixels(start, got, 14); moved < 5000 {
			t.Errorf("the flight to %g changed %d pixels", to, moved)
		}
	}
}
