//go:build e2e

package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"testing"

	"m31labs.dev/gosx/assetpipe/meshlet"
	"m31labs.dev/gosx/scene"
)

// paintMap makes a map of 256 by 256 that repeats without an edge. paint gets
// the angles of a turn across the map and down it.
func paintMap(t *testing.T, paint func(u, v float64) (r, g, b float64)) []byte {
	t.Helper()
	const side = 256
	img := image.NewNRGBA(image.Rect(0, 0, side, side))
	level := func(x float64) uint8 { return uint8(math.Round(255 * min(1, max(0, x)))) }
	for y := range side {
		for x := range side {
			r, g, b := paint(2*math.Pi*(float64(x)+0.5)/side, 2*math.Pi*(float64(y)+0.5)/side)
			img.SetNRGBA(x, y, color.NRGBA{R: level(r), G: level(g), B: level(b), A: 255})
		}
	}
	var out bytes.Buffer
	if err := png.Encode(&out, img); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

// Copies of an asset must show every map of its material as ordinary meshes do.
func TestScene3DClusterMapsMatchMeshes(t *testing.T) {
	root := e2eRepoRoot(t)
	const rings = 48
	maps := map[string][]byte{
		"/color.png": paintMap(t, func(u, v float64) (float64, float64, float64) {
			return 0.55 + 0.4*math.Sin(6*u), 0.55 + 0.4*math.Sin(5*v), 0.5 + 0.4*math.Sin(3*u+4*v)
		}),
		// The slopes of waves that run both ways, stronger one way than the other.
		"/normal.png": paintMap(t, func(u, v float64) (float64, float64, float64) {
			x, y := 0.5*math.Cos(8*u), 0.3*math.Cos(6*v+1)
			l := math.Sqrt(x*x + y*y + 1)
			return 0.5 + 0.5*x/l, 0.5 + 0.5*y/l, 0.5 + 0.5/l
		}),
		"/roughness.png": paintMap(t, func(u, v float64) (float64, float64, float64) { return 0, 0.6 + 0.35*math.Sin(4*u), 0 }),
		"/metalness.png": paintMap(t, func(u, v float64) (float64, float64, float64) { return 0, 0, 0.5 + 0.5*math.Sin(3*v) }),
		"/occlusion.png": paintMap(t, func(u, v float64) (float64, float64, float64) { return 0.5 + 0.5*math.Sin(5*u+2*v), 0, 0 }),
		"/orm.png": paintMap(t, func(u, v float64) (float64, float64, float64) {
			return 0.5 + 0.5*math.Sin(5*u+2*v), 0.6 + 0.35*math.Sin(4*u), 0.5 + 0.5*math.Sin(3*v)
		}),
		"/glow.png": paintMap(t, func(u, v float64) (float64, float64, float64) {
			return 0, math.Max(0, math.Sin(4*u)*math.Sin(4*v)), 0.2
		}),
	}
	half := 0.5
	cases := map[string]struct {
		material scene.StandardMaterial
		tangents bool
	}{
		"color": {material: scene.StandardMaterial{Color: "#ffffff", Roughness: 0.8, Texture: "/color.png", Emissive: 0.2}},
		"every map": {tangents: true, material: scene.StandardMaterial{Color: "#f0e0d0", Roughness: 0.9, Metalness: 0.8, Texture: "/color.png", NormalMap: "/normal.png", NormalScale: &half,
			RoughnessMap: "/roughness.png", MetalnessMap: "/metalness.png", OcclusionMap: "/occlusion.png", EmissiveMap: "/glow.png", Emissive: 0.4}},
		"packed": {material: scene.StandardMaterial{Color: "#c0a080", Roughness: 0.9, Metalness: 0.8, NormalMap: "/normal.png", ORMMap: "/orm.png", OcclusionStrength: &half,
			EmissiveMap: "/glow.png", EmissiveColor: &[3]float64{1, 0.2, 0.6}, Emissive: 0.5}},
	}
	placements := scene.VisBufferPlacements{
		{Position: scene.Vector3{X: -1.6, Y: 0.2}, Rotation: scene.Euler{X: 0.4, Y: 1.1, Z: -0.7}},
		{Position: scene.Vector3{X: 1.7, Y: -0.1}, Rotation: scene.Euler{X: -1, Y: 2.3}, Scale: 1.1},
	}
	camera := scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 45, Near: 0.1, Far: 100}
	// With the detail that pages get, the maps must stay in place as well.
	vis := &scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &placements}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			mesh := rock(rings)
			geometry, err := scene.GenerateTangents(meshGeometry(mesh))
			if err != nil {
				t.Fatal(err)
			}
			if c.tangents {
				for _, v := range geometry.Tangents {
					mesh.Tangents = append(mesh.Tangents, float32(v))
				}
			}
			assets := map[string][]byte{"/rock.gsd": meshAsset(t, mesh, meshlet.WriteHierarchy)}
			for path, data := range maps {
				assets[path] = data
			}
			want, _ := openWebGPUSceneWithAssets(t, root, "maps-"+name+"-meshes", materialScene(t, c.material, camera, nil, meshCopies(geometry, c.material, placements)...), assets)
			got, _ := openWebGPUSceneWithAssets(t, root, "maps-"+name+"-copies", materialScene(t, c.material, camera, vis), assets, "gosx-visbuffer-deferred-pbr")
			off := differingPixels(want, got, 14)
			t.Logf("%d pixels differ from ordinary meshes", off)
			if off > 200 {
				t.Errorf("%d pixels differ from ordinary meshes", off)
			}
		})
	}
}

// The copies must follow their material in a scene that is open, whether it comes
// from an object of the scene or is named for the asset.
func TestScene3DClusterMaterialChangesLive(t *testing.T) {
	root := e2eRepoRoot(t)
	assets := map[string][]byte{
		"/rock.gsd": rockAsset(t, 24, meshlet.WriteHierarchy),
		"/color.png": paintMap(t, func(u, v float64) (float64, float64, float64) {
			return 0.55 + 0.4*math.Sin(6*u), 0.55 + 0.4*math.Sin(5*v), 0.5
		}),
	}
	camera := scene.PerspectiveCamera{Position: scene.Vector3{Z: 4}, FOV: 45, Near: 0.1, Far: 100}
	of := map[string]func(material scene.Material) scene.Props{
		"scene": func(material scene.Material) scene.Props {
			return materialProps(material, camera, &scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &scene.VisBufferPlacements{{}}})
		},
		"asset": func(material scene.Material) scene.Props {
			return materialProps(rockMaterial, camera, &scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &scene.VisBufferPlacements{{}}, Materials: &scene.VisBufferMaterials{material}})
		},
	}
	materials := []scene.StandardMaterial{
		{Color: "#d03020", Roughness: 0.9},
		{Color: "#2040d0", Roughness: 0.3},
		{Color: "#ffffff", Roughness: 0.3, Texture: "/color.png"},
		{Color: "#d03020", Roughness: 0.9},
	}
	for owner, props := range of {
		t.Run(owner, func(t *testing.T) {
			_, browser := openWebGPUSceneWithAssets(t, root, "material-live-"+owner, propsMap(t, props(materials[0])), assets, "gosx-visbuffer-deferred-pbr")
			for i, material := range materials[1:] {
				commands, err := json.Marshal(scene.DiffPropsCommands(props(materials[i]), props(material)))
				if err != nil {
					t.Fatal(err)
				}
				var done bool
				browser.eval(t, fmt.Sprintf(`(async () => {
					const scene = document.getElementById("feature-shot").__gosxScene3DHandle;
					await scene.applyCommands(%s);
					for (let i = 0; i < 90; i++) await new Promise((r) => requestAnimationFrame(r));
					await window.__wgpuDevice?.queue.onSubmittedWorkDone();
					return true;
				})()`, commands), &done)
				got, err := png.Decode(bytes.NewReader(browser.screenshotElement(t, "canvas")))
				if err != nil {
					t.Fatal(err)
				}
				want, _ := openWebGPUSceneWithAssets(t, root, fmt.Sprintf("material-fresh-%s-%d", owner, i), propsMap(t, props(material)), assets, "gosx-visbuffer-deferred-pbr")
				if off := differingPixels(want, got, 14); off > 20 {
					t.Errorf("change %d: %d pixels differ from a fresh scene\n%s", i+1, off, commands)
				}
			}
		})
	}
}
