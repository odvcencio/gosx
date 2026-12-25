//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"testing"

	"m31labs.dev/gosx/assetpipe/meshlet"
	"m31labs.dev/gosx/scene"
)

// A ball, a tree of a grove, an animated body and a copy of a huge mesh move over a
// field of posts. With kept pages, virtual shadow maps must show the same shadows as with pages that are
// drawn again in every frame, and draw only a few of them.
func TestScene3DVirtualShadowsOfMovingThings(t *testing.T) {
	root := e2eRepoRoot(t)
	no := false
	// The body rises for two seconds, and then it stays.
	assets := map[string][]byte{"/rig.glb": skinnedRigGLBWithLift(t, 120, []float32{0, 2}, []float32{0, 1.5}), "/rock.gsd": rockAsset(t, 24, meshlet.WriteHierarchy)}
	grove := func(last scene.Vector3) scene.InstancedMesh {
		return scene.InstancedMesh{ID: "grove", Geometry: scene.CylinderGeometry{RadiusTop: 0.05, RadiusBottom: 0.35, Height: 2, Segments: 12}, Material: rockMaterial, CastShadow: true, ReceiveShadow: true,
			Positions: []scene.Vector3{{X: -5, Y: 1, Z: 1}, {X: -4, Y: 1, Z: -3}, last}}
	}
	page := func(cache bool, last, rock scene.Vector3) map[string]any {
		rocks := scene.VisBufferPlacements{{Position: scene.Vector3{X: -7, Y: 1, Z: 5}}, {Position: rock, Scale: 0.4}, {Position: scene.Vector3{X: 7, Y: 1, Z: 5}}}
		nodes := []scene.Node{
			scene.DirectionalLight{ID: "shade", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: 0.5, Y: -1, Z: -0.4}, CastShadow: true},
			scene.Mesh{ID: "floor", Position: scene.Vector3{Y: -0.25}, ReceiveShadow: true, Geometry: scene.BoxGeometry{Width: 24, Height: 0.5, Depth: 24}, Material: scene.StandardMaterial{Color: "#d8d2c4", Roughness: 0.8}},
			scene.Mesh{ID: "ball", Position: scene.Vector3{X: 1, Y: 0.8, Z: 2}, Geometry: scene.SphereGeometry{Radius: 0.5, Segments: 24}, Material: rockMaterial, CastShadow: true, ReceiveShadow: true},
			scene.Model{ID: "rig", Src: "/rig.glb", Animation: "lift", Loop: &no, CastShadow: true, Position: scene.Vector3{X: 2, Y: 0.3, Z: -2}},
			grove(last),
		}
		for i := range 25 {
			nodes = append(nodes, scene.Mesh{ID: fmt.Sprintf("post-%d", i), Position: scene.Vector3{X: float64(i%5)*3 - 6.5, Y: 0.6, Z: float64(i/5)*3 - 8}, CastShadow: true, ReceiveShadow: true,
				Geometry: scene.BoxGeometry{Width: 0.3, Height: 1.2, Depth: 0.3}, Material: rockMaterial})
		}
		return withVSM(rockScene(t, scene.PerspectiveCamera{Position: scene.Vector3{Y: 11, Z: 9}, Rotation: scene.Euler{X: -0.95}, FOV: 50, Near: 0.1, Far: 60},
			&scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &rocks, CastShadow: true, ReceiveShadow: true}, nodes...),
			map[string]any{"clipmapLevels": 3, "virtualResolution": 1024, "staticPageCache": cache})
	}
	tree, rock := scene.Vector3{X: 4, Y: 1, Z: 1}, scene.Vector3{X: -3, Y: 1, Z: 5}
	open := func(name string, cache bool) *browserPage {
		_, browser := openWebGPUSceneWithAssets(t, root, "vsm-moving-"+name+"-start", page(cache, tree, rock), assets, "gosx-cluster-shadow-pages")
		var ready bool
		browser.eval(t, `(async () => {
			const api = window.__gosx_scene3d_vsm_wgpu_api, draw = api.renderVSMFrame;
			window.vsmPages = [];
			api.renderVSMFrame = (ctx) => { const drawn = draw(ctx); window.vsmPages.push(drawn.dirtyPagesRendered); return drawn; };
			// Waits until the scene has drawn as many frames as given and draws no more, and the graphics card is done with them.
			window.atRest = async (frames) => {
				for (let still = 0, last = -1; still < 20 || last < frames; still++) {
					await new Promise((r) => requestAnimationFrame(r));
					await window.__wgpuDevice.queue.onSubmittedWorkDone();
					if (window.vsmPages.length !== last) still = 0;
					last = window.vsmPages.length;
				}
			};
			await window.atRest(0); // the body has risen
			return true;
		})()`, &ready)
		return browser
	}
	kept, drawn := open("kept", true), open("drawn", false)
	next := page(true, scene.Vector3{X: 4.5, Y: 1, Z: 3}, scene.Vector3{X: 3, Y: 1.5, Z: 5})["scene"].(map[string]any)
	wire := func(value any) string {
		out, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return string(out)
	}
	before := shootWebGPUPage(t, kept, "vsm-moving-kept-before")
	for _, step := range []struct{ name, commands string }{
		{"ball", `[{ kind: 2, objectId: "ball", data: { x: -1.5, y: 1.4, z: 4 } }]`},
		{"tree", `[{ kind: 8, data: { instancedMeshes: ` + wire(next["instancedMeshes"]) + ` } }]`},
		{"body", `[{ kind: 16, data: { models: [{ id: "rig", x: 1, y: 0.3, z: 0 }] } }]`},
		{"rock", `[{ kind: 13, data: { environment: { visBuffer: ` + wire(next["environment"].(map[string]any)["visBuffer"]) + ` } } }]`},
		{"gone", `[{ kind: 1, objectId: "ball" }, { kind: 1, objectId: "post-12" }]`},
	} {
		most := func(browser *browserPage) (pages int) {
			browser.eval(t, `(async () => {
				const scene = document.getElementById("feature-shot").__gosxScene3DHandle;
				window.vsmPages.length = 0;
				await scene.applyCommands(`+step.commands+`);
				await window.atRest(1);
				return Math.max(...window.vsmPages);
			})()`, &pages)
			return pages
		}
		few, all := most(kept), most(drawn)
		want, got := shootWebGPUPage(t, drawn, "vsm-moving-drawn-"+step.name), shootWebGPUPage(t, kept, "vsm-moving-kept-"+step.name)
		off, changed := differingPixels(want, got, 10), differingPixels(before, got, 10)
		t.Logf("%s: %d pixels changed, %d differ, at most %d pages in a frame with kept pages and %d without", step.name, changed, off, few, all)
		if off > 40 {
			t.Errorf("%s: %d pixels differ from pages that are drawn in every frame", step.name, off)
		}
		if changed < 100 {
			t.Errorf("%s changed %d pixels", step.name, changed)
		}
		if few == 0 || few*3 > all {
			t.Errorf("%s: with kept pages a frame draws %d of %d", step.name, few, all)
		}
		before = got
	}
}
