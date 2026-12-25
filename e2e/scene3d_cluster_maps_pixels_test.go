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

// paintedMaps are maps of every kind.
func paintedMaps(t *testing.T) map[string][]byte {
	t.Helper()
	return map[string][]byte{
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
}

// Copies of an asset must show every map of its material as ordinary meshes do.
func TestScene3DClusterMapsMatchMeshes(t *testing.T) {
	root := e2eRepoRoot(t)
	const rings = 48
	maps := paintedMaps(t)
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

// patches gives the triangles of a mesh some materials, in patches with ragged
// borders, across by down of them.
func patches(mesh meshlet.Mesh, materials, across, down int) []uint32 {
	of := make([]uint32, len(mesh.Indices)/3)
	for i := range of {
		u, v := float64(mesh.UVs[2*mesh.Indices[3*i]]), float64(mesh.UVs[2*mesh.Indices[3*i]+1])
		of[i] = uint32(int(float64(across)*u+0.3*math.Sin(20*v))+across*int(float64(down)*v+0.2*math.Sin(30*u))) % uint32(materials)
	}
	return of
}

// partOf is the part of a mesh that has one material.
func partOf(mesh meshlet.Mesh, material int) meshlet.Mesh {
	part := mesh
	part.Indices = nil
	for i, m := range mesh.Materials {
		if int(m) == material {
			part.Indices = append(part.Indices, mesh.Indices[3*i:3*i+3]...)
		}
	}
	return part
}

// An asset with several materials must show the maps of each, up to the borders
// between them, as a mesh for each of them does.
func TestScene3DClusterMaterialsMatchMeshes(t *testing.T) {
	half := 0.5
	color := scene.StandardMaterial{Color: "#ffffff", Roughness: 0.8, Texture: "/color.png", Emissive: 0.2}
	plain := scene.StandardMaterial{Color: "#30a0c0", Roughness: 0.4}
	several := []scene.StandardMaterial{color, plain,
		{Color: "#f0e0d0", Roughness: 0.9, Metalness: 0.8, NormalMap: "/normal.png", NormalScale: &half, RoughnessMap: "/roughness.png", MetalnessMap: "/metalness.png"},
		{Color: "#d04020", Roughness: 0.9, Emissive: 0.3},
		{Color: "#c0a080", Roughness: 0.9, Metalness: 0.8, ORMMap: "/orm.png", EmissiveMap: "/glow.png", EmissiveColor: &[3]float64{1, 0.2, 0.6}, Emissive: 0.5},
		{Color: "#60c040", Roughness: 0.6},
	}
	var many []scene.StandardMaterial
	for i := range 48 {
		many = append(many, scene.StandardMaterial{Color: fmt.Sprintf("#%02x%02x%02x", 80+i*3, 224-i*3, 80+i%7*24), Roughness: 0.8, Texture: "/color.png"})
	}
	rocks := scene.VisBufferPlacements{
		{Position: scene.Vector3{X: -1.6, Y: 0.2}, Rotation: scene.Euler{X: 0.4, Y: 1.1, Z: -0.7}},
		{Position: scene.Vector3{X: 1.7, Y: -0.1}, Rotation: scene.Euler{X: -1, Y: 2.3}, Scale: 1.1},
	}
	for _, c := range []struct {
		name         string
		materials    []scene.StandardMaterial
		across, down int
		samples      int
		most         int // pixels that may differ, most of them on outlines
	}{
		{"one textured", []scene.StandardMaterial{plain, color}, 5, 4, 1, 100},
		{"several", several, 5, 4, 1, 100},
		{"several with 4 samples", several, 5, 4, 4, 200},
		{"many", many, 8, 6, 1, 100},
	} {
		t.Run(c.name, func(t *testing.T) {
			mesh := rock(48)
			mesh.Materials = patches(mesh, len(c.materials), c.across, c.down)
			matchMaterials(t, c.name, mesh, c.materials, rocks, c.samples, c.most)
		})
	}
	// The left edge of a wall is in the middle of the last column of pixels of a
	// tile, so that tile shows the wall in two of its four samples and not in the
	// first one.
	t.Run("edge of a tile", func(t *testing.T) {
		const cells = 24
		var wall meshlet.Mesh
		for j := range cells + 1 {
			for i := range cells + 1 {
				u, v := float32(i)/cells, float32(j)/cells
				wall.Positions = append(wall.Positions, 1.8*u, 3*v-1.5, 0)
				wall.Normals = append(wall.Normals, 0, 0, 1)
				wall.UVs = append(wall.UVs, u, v)
				if i < cells && j < cells {
					a := uint32(j*(cells+1) + i)
					b := a + cells + 1
					wall.Indices = append(wall.Indices, a, a+1, b+1, a, b+1, b)
					wall.Materials = append(wall.Materials, uint32(2*i/cells), uint32(2*i/cells))
				}
			}
		}
		pixel := 12 * math.Tan(math.Pi/8) / 240 // as the camera sees it on the wall
		matchMaterials(t, "edge", wall, []scene.StandardMaterial{color, several[4]}, scene.VisBufferPlacements{{Position: scene.Vector3{X: -0.5 * pixel}}}, 4, 20)
	})
}

// matchMaterials compares copies of a mesh whose triangles have several materials
// with ordinary meshes.
func matchMaterials(t *testing.T, name string, mesh meshlet.Mesh, materials []scene.StandardMaterial, placements scene.VisBufferPlacements, samples, most int) {
	t.Helper()
	root, assets := e2eRepoRoot(t), paintedMaps(t)
	camera := scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 45, Near: 0.1, Far: 100}
	geometry, err := scene.GenerateTangents(meshGeometry(mesh))
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range geometry.Tangents {
		mesh.Tangents = append(mesh.Tangents, float32(v))
	}
	assets["/rock.gsd"] = meshAsset(t, mesh, meshlet.WriteHierarchy)
	var named scene.VisBufferMaterials
	var meshes []scene.Node
	for i, material := range materials {
		named = append(named, material)
		part := geometry
		part.Indices = meshGeometry(partOf(mesh, i)).Indices
		for _, node := range meshCopies(part, material, placements) {
			copied := node.(scene.Mesh)
			copied.ID += fmt.Sprint("-part-", i)
			meshes = append(meshes, copied)
		}
	}
	picture := func(kind string, vis *scene.VisBufferConfig, nodes []scene.Node, passes ...string) image.Image {
		props := materialProps(rockMaterial, camera, vis, nodes...)
		props.MSAASamples = samples
		// Makes ordinary drawing resolve its samples in linear light too.
		props.PostFX = scene.PostFX{Effects: []scene.PostEffect{scene.Tonemap{}}}
		img, _ := openWebGPUSceneWithAssets(t, root, "materials-"+name+"-"+kind, propsMap(t, props), assets, passes...)
		return img
	}
	want := picture("meshes", nil, meshes)
	got := picture("copies", &scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &placements, Materials: &named}, nil, "gosx-visbuffer-deferred-pbr")
	off := differingPixels(want, got, 14)
	t.Logf("%d pixels differ from ordinary meshes", off)
	if off > most {
		t.Errorf("%d pixels differ from ordinary meshes, want at most %d", off, most)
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
