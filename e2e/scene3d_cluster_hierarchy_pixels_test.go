//go:build e2e

package e2e

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"image/png"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"sync"
	"testing"
	"time"

	"m31labs.dev/gosx/assetpipe/meshlet"
	"m31labs.dev/gosx/scene"
)

// rock is a closed lump with a texture seam, unlike itself from every side.
func rock(rings int) meshlet.Mesh { return bumpyRock(rings, 0) }

// bumpyRock is a rock with bumps of the given height, about 0.15 apart.
func bumpyRock(rings int, bumps float64) meshlet.Mesh {
	var m meshlet.Mesh
	wide := 2*rings + 1
	for j := 0; j <= rings; j++ {
		for i := 0; i < wide; i++ {
			theta, phi := math.Pi*float64(j)/float64(rings), math.Pi*float64(i%(2*rings))/float64(rings)
			x, y, z := math.Sin(theta)*math.Cos(phi), math.Cos(theta), math.Sin(theta)*math.Sin(phi)
			if j == 0 || j == rings {
				x, y, z = 0, math.Copysign(1, y), 0
			}
			r := 1 + 0.25*x + 0.12*math.Sin(4*x+1)*math.Sin(5*y)*math.Cos(3*z) + bumps*math.Sin(40*x)*math.Sin(40*y)*math.Sin(40*z+1)
			m.Positions = append(m.Positions, float32(1.4*x*r), float32(y*r), float32(0.7*z*r))
			m.UVs = append(m.UVs, float32(i)/float32(2*rings), float32(j)/float32(rings))
			if j == rings || i == 2*rings {
				continue
			}
			a, b := uint32(j*wide+i), uint32((j+1)*wide+i)
			if j > 0 {
				m.Indices = append(m.Indices, a, a+1, b)
			}
			if j < rings-1 {
				m.Indices = append(m.Indices, a+1, b+1, b)
			}
		}
	}
	// Normals are smooth across the seam, for both renderers alike.
	normals := make([][3]float64, len(m.Positions)/3)
	same := func(v uint32) int { // the first vertex at the position of v
		row, col := int(v)/wide, int(v)%wide
		if row == 0 || row == rings {
			return row * wide
		}
		return row*wide + col%(2*rings)
	}
	at := func(v uint32) [3]float64 {
		return [3]float64{float64(m.Positions[v*3]), float64(m.Positions[v*3+1]), float64(m.Positions[v*3+2])}
	}
	for i := 0; i < len(m.Indices); i += 3 {
		a, b, c := at(m.Indices[i]), at(m.Indices[i+1]), at(m.Indices[i+2])
		u, v := [3]float64{b[0] - a[0], b[1] - a[1], b[2] - a[2]}, [3]float64{c[0] - a[0], c[1] - a[1], c[2] - a[2]}
		n := [3]float64{u[1]*v[2] - u[2]*v[1], u[2]*v[0] - u[0]*v[2], u[0]*v[1] - u[1]*v[0]}
		for _, k := range m.Indices[i : i+3] {
			for d := range n {
				normals[same(k)][d] += n[d]
			}
		}
	}
	for v := range normals {
		n := normals[same(uint32(v))]
		l := math.Sqrt(n[0]*n[0] + n[1]*n[1] + n[2]*n[2])
		m.Normals = append(m.Normals, float32(n[0]/l), float32(n[1]/l), float32(n[2]/l))
	}
	return m
}

func rockAsset(t *testing.T, rings int, write func(io.Writer, meshlet.DAGResult) error) []byte {
	t.Helper()
	return meshAsset(t, rock(rings), write)
}

func meshAsset(t *testing.T, mesh meshlet.Mesh, write func(io.Writer, meshlet.DAGResult) error) []byte {
	t.Helper()
	dag, err := meshlet.BuildDAG(mesh, meshlet.DAGOptions{})
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := write(&out, dag); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func rockScene(t *testing.T, camera scene.PerspectiveCamera, vis *scene.VisBufferConfig, nodes ...scene.Node) map[string]any {
	t.Helper()
	return materialScene(t, rockMaterial, camera, vis, nodes...)
}

func materialScene(t *testing.T, material scene.Material, camera scene.PerspectiveCamera, vis *scene.VisBufferConfig, nodes ...scene.Node) map[string]any {
	t.Helper()
	return propsMap(t, materialProps(material, camera, vis, nodes...))
}

func propsMap(t *testing.T, props scene.Props) map[string]any {
	t.Helper()
	raw, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func materialProps(material scene.Material, camera scene.PerspectiveCamera, vis *scene.VisBufferConfig, nodes ...scene.Node) scene.Props {
	yes, no := true, false
	return scene.Props{
		Width: 320, Height: 240, Background: "#101418", AutoRotate: &no, PreferWebGPU: &yes, Camera: camera, VisBuffer: vis,
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.3},
		Graph: scene.NewGraph(append([]scene.Node{
			scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: -0.5, Y: -1, Z: -0.6}},
			// Takes slot 0 of the palette, which is the asset's material.
			scene.Mesh{ID: "palette", Position: scene.Vector3{Y: -500}, Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Material: material},
		}, nodes...)...),
	}
}

var rockMaterial = scene.StandardMaterial{Color: "#c08050", Roughness: 0.8}

// rockMeshes draws the copies as ordinary meshes that cast and receive shadows.
func rockMeshes(rings int, placements scene.VisBufferPlacements) []scene.Node {
	return meshCopies(meshGeometry(rock(rings)), rockMaterial, placements)
}

func meshGeometry(mesh meshlet.Mesh) scene.BufferGeometry {
	geometry := scene.BufferGeometry{}
	for _, v := range mesh.Positions {
		geometry.Positions = append(geometry.Positions, float64(v))
	}
	for _, v := range mesh.Normals {
		geometry.Normals = append(geometry.Normals, float64(v))
	}
	for _, v := range mesh.UVs {
		geometry.UVs = append(geometry.UVs, float64(v))
	}
	for _, v := range mesh.Indices {
		geometry.Indices = append(geometry.Indices, int(v))
	}
	return geometry
}

func meshCopies(geometry scene.BufferGeometry, material scene.Material, placements scene.VisBufferPlacements) []scene.Node {
	var nodes []scene.Node
	for i, p := range placements {
		if p.Scale == 0 {
			p.Scale = 1
		}
		nodes = append(nodes, scene.Mesh{ID: fmt.Sprintf("rock-%d", i), Geometry: geometry, Material: material, CastShadow: true, ReceiveShadow: true,
			Position: p.Position, Rotation: p.Rotation, Scale: scene.Vector3{X: p.Scale, Y: p.Scale, Z: p.Scale}})
	}
	return nodes
}

type hierarchyCounts struct {
	HardwareTriangles, NodesTested, ClustersTested, ClustersDropped, ShadowTriangles int
	Pages, Resident, Slots                                                           int
	ShadowClustersDropped                                                            int
	Coarser, ShadowCoarser                                                           float64
}

func readHierarchyCounts(t *testing.T, browser *browserPage) hierarchyCounts {
	t.Helper()
	var counts []hierarchyCounts
	browser.eval(t, `window.__gosx_scene3d_visbuffer_wgpu_api.rasterCounts()`, &counts)
	if len(counts) != 1 {
		t.Fatalf("raster counts = %+v", counts)
	}
	return counts[0]
}

// Copies of a hierarchy must be where, as big and as bright as ordinary meshes
// with the same position, rotation and scale.
func TestScene3DClusterHierarchyMatchesMeshes(t *testing.T) {
	root := e2eRepoRoot(t)
	const rings = 24
	placements := scene.VisBufferPlacements{
		{Position: scene.Vector3{X: -2.6, Y: 0.3}, Rotation: scene.Euler{X: 0.4, Y: 1.1, Z: -0.7}},
		{Position: scene.Vector3{X: 0.8, Y: 1.1, Z: -3}, Rotation: scene.Euler{Z: 1.4}, Scale: 1.5},
		{Position: scene.Vector3{X: 2.2, Y: -0.9, Z: 1}, Rotation: scene.Euler{X: -1, Y: 0.3}, Scale: 0.7},
	}
	camera := scene.PerspectiveCamera{Position: scene.Vector3{Z: 9}, FOV: 45, Near: 0.1, Far: 100}
	want := shootWebGPUScene(t, root, "rock-meshes", rockScene(t, camera, nil, rockMeshes(rings, placements)...))
	if drawn := differingPixels(want, shootWebGPUScene(t, root, "rock-none", rockScene(t, camera, nil)), 14); drawn < 9000 {
		t.Fatalf("the meshes cover %d pixels", drawn)
	}
	for name, write := range map[string]func(io.Writer, meshlet.DAGResult) error{"hierarchy": meshlet.WriteHierarchy, "dag": meshlet.WriteDAG} {
		t.Run(name, func(t *testing.T) {
			vis := &scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &placements}
			assets := map[string][]byte{"/rock.gsd": rockAsset(t, rings, write)}
			got, _ := openWebGPUSceneWithAssets(t, root, "rock-"+name, rockScene(t, camera, vis), assets, "gosx-visbuffer-deferred-pbr")
			if off := differingPixels(want, got, 14); off > 150 {
				t.Errorf("%d pixels differ from ordinary meshes", off)
			}
		})
	}
}

// A field of copies must look like its finest level and cost a small part of it.
func TestScene3DClusterHierarchyManyCopies(t *testing.T) {
	root := e2eRepoRoot(t)
	const rings = 64
	assets := map[string][]byte{"/rock.gsd": rockAsset(t, rings, meshlet.WriteHierarchy)}
	shoot := func(name string, side int, pixels float64) (image.Image, hierarchyCounts, int) {
		var copies scene.VisBufferPlacements
		for z := range side {
			for x := range side {
				copies = append(copies, scene.VisBufferPlacement{
					Position: scene.Vector3{X: 2.6 * float64(x-side/2), Y: math.Sin(float64(x)*1.7) * math.Cos(float64(z)*0.9), Z: -2.6 * float64(z)},
					Rotation: scene.Euler{Y: float64(x*7+z*13) * 0.61}, Scale: 0.7 + 0.05*float64((x*31+z*17)%10),
				})
			}
		}
		camera := scene.PerspectiveCamera{Position: scene.Vector3{Y: 3, Z: 7}, Rotation: scene.Euler{X: -0.2}, FOV: 50, Near: 0.1, Far: 400}
		vis := &scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &copies, LODErrorPixels: pixels}
		img, browser := openWebGPUSceneWithAssets(t, root, name, rockScene(t, camera, vis), assets, "gosx-visbuffer-deferred-pbr")
		counts := readHierarchyCounts(t, browser)
		total := len(copies) * rock(rings).TriangleCount()
		t.Logf("%s: %d triangles in the scene, %+v", name, total, counts)
		if counts.ClustersDropped != 0 {
			t.Errorf("%s: %d clusters did not fit", name, counts.ClustersDropped)
		}
		return img, counts, total
	}

	finest, all, _ := shoot("rocks-finest", 12, 1e-6)
	chosen, fewer, _ := shoot("rocks-chosen", 12, 0)
	if off := differingPixels(finest, chosen, 20); off > 320*240/200 {
		t.Errorf("%d pixels differ from the finest level", off)
	}
	if fewer.HardwareTriangles*2 > all.HardwareTriangles {
		t.Errorf("%d triangles drawn, %d at the finest level", fewer.HardwareTriangles, all.HardwareTriangles)
	}

	_, many, total := shoot("rocks-many", 70, 0)
	if many.HardwareTriangles*50 > total {
		t.Errorf("%d of %d triangles drawn", many.HardwareTriangles, total)
	}
	if many.ClustersTested > 100_000 {
		t.Errorf("%d clusters tested for a scene of %d", many.ClustersTested, total/80)
	}
}

// Copies must shade the ground and each other as ordinary meshes do.
func TestScene3DClusterHierarchyCastsShadows(t *testing.T) {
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
	sun := scene.DirectionalLight{ID: "shade", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: 0.6, Y: -1, Z: 0.2}, CastShadow: true, ShadowSize: 1024}
	cascades := sun
	cascades.ShadowCascades = 3
	for name, light := range map[string]scene.Node{
		"sun": sun, "cascades": cascades,
		"spot": scene.SpotLight{ID: "shade", Color: "#ffffff", Intensity: 200, Position: scene.Vector3{X: -4, Y: 9, Z: 2},
			Direction: scene.Vector3{X: 0.42, Y: -0.9, Z: -0.2}, Angle: 0.7, CastShadow: true, ShadowSize: 1024},
	} {
		t.Run(name, func(t *testing.T) {
			copies := func(shot string, cast bool) image.Image {
				vis := &scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &placements, CastShadow: cast, ReceiveShadow: true}
				props := rockScene(t, camera, vis, light, floor)
				if name == "cascades" { // a map that is redrawn in every fourth frame only still gets the copies
					props["scene"].(map[string]any)["qualityLadder"] = []any{map[string]any{"name": "held", "expensivePassCadence": 4}}
				}
				img, _ := openWebGPUSceneWithAssets(t, root, "rock-shadow-"+name+shot, props, assets, "gosx-visbuffer-deferred-pbr")
				return img
			}
			want := shootWebGPUScene(t, root, "rock-shadow-"+name+"-meshes", rockScene(t, camera, nil, append(rockMeshes(rings, placements), light, floor)...))
			if shaded := differingPixels(want, copies("-off", false), 14); shaded < 3000 {
				t.Fatalf("the shadows cover %d pixels", shaded)
			}
			if off := differingPixels(want, copies("-on", true), 14); off > 150 {
				t.Errorf("%d pixels differ from ordinary meshes", off)
			}
		})
	}
}

// A copy that moves must take its shadow along, also between others that don't
// move, beside a caster whose own map is kept, and when a quality rung redraws
// shadows only every eighth frame.
func TestScene3DClusterHierarchyMovedCopyTakesItsShadow(t *testing.T) {
	root := e2eRepoRoot(t)
	assets := map[string][]byte{"/rock.gsd": rockAsset(t, 24, meshlet.WriteHierarchy)}
	page := func(x float64, cadence int) map[string]any {
		// The outer copies are the bigger ones, so that the box around all three
		// stays the same.
		copies := scene.VisBufferPlacements{
			{Position: scene.Vector3{X: -4, Y: 1.4, Z: -1}},
			{Position: scene.Vector3{X: x, Y: 1.4, Z: 0.5}, Scale: 0.5},
			{Position: scene.Vector3{X: 4, Y: 1.4, Z: 2}},
		}
		props := rockScene(t, scene.PerspectiveCamera{Position: scene.Vector3{Y: 9, Z: 6}, Rotation: scene.Euler{X: -1}, FOV: 55, Near: 0.1, Far: 60},
			&scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &copies, CastShadow: true, ReceiveShadow: true},
			scene.DirectionalLight{ID: "shade", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: 0.3, Y: -1, Z: 0.3}, CastShadow: true, ShadowSize: 1024},
			scene.Mesh{ID: "post", Position: scene.Vector3{Y: 0.8, Z: -3}, Geometry: scene.BoxGeometry{Width: 0.4, Height: 1.6, Depth: 0.4}, Material: rockMaterial, CastShadow: true, StaticShadow: true},
			scene.Mesh{ID: "floor", Position: scene.Vector3{Y: -0.25}, ReceiveShadow: true,
				Geometry: scene.BoxGeometry{Width: 14, Height: 0.5, Depth: 12}, Material: scene.StandardMaterial{Color: "#d8d2c4", Roughness: 0.8}})
		props["qualityLadder"] = []map[string]any{{"name": "only", "expensivePassCadence": cadence}}
		return props
	}
	places := []float64{-1.5, 1.5}
	want := map[float64]image.Image{}
	for _, x := range places {
		want[x], _ = openWebGPUSceneWithAssets(t, root, fmt.Sprintf("rock-moved-want-%g", x), page(x, 1), assets, "gosx-cluster-shadow")
	}
	if moved := differingPixels(want[-1.5], want[1.5], 14); moved < 1500 {
		t.Fatalf("the copy and its shadow cover %d pixels", moved)
	}
	for _, cadence := range []int{1, 8} {
		_, browser := openWebGPUSceneWithAssets(t, root, "rock-moved-start", page(places[0], cadence), assets, "gosx-cluster-shadow")
		for move := 1; move <= 4; move++ {
			x := places[move%2]
			environment, err := json.Marshal(map[string]any{"visBuffer": page(x, cadence)["scene"].(map[string]any)["environment"].(map[string]any)["visBuffer"]})
			if err != nil {
				t.Fatal(err)
			}
			var drawn bool
			browser.eval(t, fmt.Sprintf(`(async () => {
				const scene = document.getElementById("feature-shot").__gosxScene3DHandle, before = scene.getFrameStats().completeFrames;
				await scene.applyCommands([{ kind: 13, data: { environment: %s } }]);
				for (let i = 0; i < 600 && scene.getFrameStats().completeFrames === before; i++) await new Promise((r) => requestAnimationFrame(r));
				await window.__wgpuDevice?.queue.onSubmittedWorkDone();
				for (let i = 0; i < 4; i++) await new Promise((r) => requestAnimationFrame(r));
				return scene.getFrameStats().completeFrames > before;
			})()`, environment), &drawn)
			if !drawn {
				t.Fatalf("cadence %d: move %d draws no frame", cadence, move)
			}
			got, err := png.Decode(bytes.NewReader(browser.screenshotElement(t, "canvas")))
			if err != nil {
				t.Fatal(err)
			}
			if off := differingPixels(want[x], got, 14); off > 60 {
				t.Errorf("cadence %d: %d pixels differ from a fresh scene after move %d", cadence, off, move)
			} else {
				t.Logf("cadence %d: %d pixels differ after move %d", cadence, off, move)
			}
		}
	}
}

// A field wider than anything else in the scene must be inside the shadow map,
// and cost the map only the detail that it can hold.
func TestScene3DClusterHierarchyFieldShadows(t *testing.T) {
	root := e2eRepoRoot(t)
	const rings, side = 32, 9
	var copies scene.VisBufferPlacements
	for i := range side * side {
		x, z := i%side, i/side
		copies = append(copies, scene.VisBufferPlacement{Position: scene.Vector3{X: 3.4 * float64(x-side/2), Y: float64((x*5+z*3)%4) * 0.8, Z: -3.4 * float64(z)},
			Rotation: scene.Euler{Y: float64(x*7+z*13) * 0.61}, Scale: 0.9 + 0.05*float64((x*31+z*17)%10)})
	}
	camera := scene.PerspectiveCamera{Position: scene.Vector3{Y: 14, Z: 8}, Rotation: scene.Euler{X: -0.75}, FOV: 60, Near: 0.1, Far: 100}
	sun := scene.DirectionalLight{ID: "shade", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: 1, Y: -0.6, Z: 0.2}, CastShadow: true, ShadowSize: 1024}
	post := scene.Mesh{ID: "post", Position: scene.Vector3{X: 1.7, Z: -12}, Geometry: scene.BoxGeometry{Width: 0.5, Height: 4, Depth: 0.5}, Material: rockMaterial, ReceiveShadow: true}
	want := shootWebGPUScene(t, root, "rock-field-meshes", rockScene(t, camera, nil, append(rockMeshes(rings, copies), sun, post)...))
	vis := &scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &copies, CastShadow: true, ReceiveShadow: true}
	assets := map[string][]byte{"/rock.gsd": rockAsset(t, rings, meshlet.WriteHierarchy)}
	got, browser := openWebGPUSceneWithAssets(t, root, "rock-field-copies", rockScene(t, camera, vis, sun, post), assets, "gosx-visbuffer-deferred-pbr", "gosx-cluster-shadow")
	off, counts := differingPixels(want, got, 20), readHierarchyCounts(t, browser)
	total := len(copies) * rock(rings).TriangleCount()
	t.Logf("%d pixels differ, %d triangles in the scene, %+v", off, total, counts)
	if off > 900 {
		t.Errorf("%d pixels differ from ordinary meshes", off)
	}
	if counts.ShadowTriangles == 0 || counts.ShadowTriangles*3 > total {
		t.Errorf("%d of %d triangles drawn into the shadow map", counts.ShadowTriangles, total)
	}
}

// smallBuffers makes the page believe in a GPU whose buffers hold 1 MB, so that
// the lists between the steps of the walk are short.
const smallBuffers = recordWGPUErrors + `
	Object.defineProperty(GPUSupportedLimits.prototype, "maxStorageBufferBindingSize", { get: () => 1 << 20 });
`

// A picture that needs more than the lists of the walk hold must get coarser,
// alike in the shadow maps, and not lose the copies that come last.
func TestScene3DClusterHierarchyWithFullListsIsWhole(t *testing.T) {
	root := e2eRepoRoot(t)
	assets := map[string][]byte{"/rock.gsd": rockAsset(t, 64, meshlet.WriteHierarchy)}
	const side = 34
	var copies scene.VisBufferPlacements
	for i := range side * side {
		x, z := i%side, i/side
		copies = append(copies, scene.VisBufferPlacement{Position: scene.Vector3{X: 2.7 * float64(x-side/2), Y: math.Sin(float64(x)*1.7) * math.Cos(float64(z)*0.9), Z: -2.7 * float64(z)},
			Rotation: scene.Euler{Y: float64(x*7+z*13) * 0.61}, Scale: 0.7 + 0.05*float64((x*31+z*17)%10)})
	}
	camera := scene.PerspectiveCamera{Position: scene.Vector3{Y: 16, Z: 9}, Rotation: scene.Euler{X: -0.6}, FOV: 60, Near: 0.1, Far: 400}
	page := renderUpgradePage(t, "feature-shot", 320, 240, rockScene(t, camera,
		&scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &copies, LODErrorPixels: 0.02, CastShadow: true, ReceiveShadow: true},
		scene.DirectionalLight{ID: "shade", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: 1, Y: -0.6, Z: 0.2}, CastShadow: true, ShadowSize: 1024},
		scene.Mesh{ID: "floor", Position: scene.Vector3{Y: -2, Z: -45}, ReceiveShadow: true,
			Geometry: scene.BoxGeometry{Width: 100, Height: 0.5, Depth: 110}, Material: scene.StandardMaterial{Color: "#d8d2c4", Roughness: 0.8}}))
	shoot := func(name, script string) (image.Image, hierarchyCounts) {
		browser := renderUpgradeBrowser(t, "webgpu", 320, 240, script)
		browser.navigate(t, renderUpgradeServerWithAssets(t, root, page, assets)+"/")
		requirePass(t, browser, "gosx-visbuffer-deferred-pbr")
		img, counts := shootWebGPUPage(t, browser, name), readHierarchyCounts(t, browser)
		// The scene asks for frames until everything fits.
		for until := time.Now().Add(time.Minute); counts.ClustersDropped+counts.ShadowClustersDropped > 0 && time.Now().Before(until); {
			time.Sleep(200 * time.Millisecond)
			counts = readHierarchyCounts(t, browser)
		}
		if name == "rocks-short-lists" {
			img = shootWebGPUPage(t, browser, name)
			counts = readHierarchyCounts(t, browser)
		}
		t.Logf("%s: %+v", name, counts)
		return img, counts
	}
	want, room := shoot("rocks-long-lists", recordWGPUErrors)
	if room.ClustersDropped+room.ShadowClustersDropped > 0 || room.Coarser != 1 || room.ShadowCoarser != 1 {
		t.Fatalf("the scene does not fit into the usual lists: %+v", room)
	}
	got, full := shoot("rocks-short-lists", smallBuffers)
	if full.Coarser <= 1 || full.ShadowCoarser <= 1 {
		t.Errorf("the lists were not too short for this scene: %+v", full)
	}
	if full.ClustersDropped+full.ShadowClustersDropped > 0 {
		t.Errorf("%d clusters are missing, and %d in the shadow map", full.ClustersDropped, full.ShadowClustersDropped)
	}
	off := differingPixels(want, got, 20)
	t.Logf("%d pixels differ from a picture with room for everything", off)
	if off > 320*240/100 {
		t.Errorf("%d pixels differ from a picture with room for everything", off)
	}
}

// Copies of one size change their level all at once in a shadow map, so that the
// lists are too full at one error and nearly empty at the next. The picture must
// come to rest all the same.
func TestScene3DClusterHierarchyEqualCopiesComeToRest(t *testing.T) {
	root := e2eRepoRoot(t)
	const side = 78
	var copies scene.VisBufferPlacements
	for i := range side * side {
		copies = append(copies, scene.VisBufferPlacement{Position: scene.Vector3{X: 3 * float64(i%side-side/2), Z: -3 * float64(i/side)}})
	}
	page := renderUpgradePage(t, "feature-shot", 320, 240, rockScene(t,
		scene.PerspectiveCamera{Position: scene.Vector3{Y: 30, Z: 20}, Rotation: scene.Euler{X: -0.5}, FOV: 60, Near: 0.1, Far: 600},
		&scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &copies, LODErrorPixels: 0.5, CastShadow: true, ReceiveShadow: true},
		scene.DirectionalLight{ID: "shade", Color: "#ffffff", Intensity: 2, Direction: scene.Vector3{X: 1, Y: -0.6, Z: 0.2}, CastShadow: true, ShadowSize: 1024}))
	browser := renderUpgradeBrowser(t, "webgpu", 320, 240, smallBuffers)
	browser.navigate(t, renderUpgradeServerWithAssets(t, root, page, map[string][]byte{"/rock.gsd": rockAsset(t, 64, meshlet.WriteHierarchy)})+"/")
	requirePass(t, browser, "gosx-visbuffer-deferred-pbr")
	shootWebGPUPage(t, browser, "rocks-equal")
	var frames []int
	browser.eval(t, `(async () => {
		const drawn = () => document.getElementById("feature-shot").__gosxScene3DHandle.getFrameStats().completeFrames;
		const all = [drawn()], until = performance.now() + 60000;
		while (performance.now() < until && (all.length < 2 || all.at(-1) !== all.at(-2))) {
			await new Promise((r) => setTimeout(r, 1500));
			await window.__wgpuDevice.queue.onSubmittedWorkDone();
			all.push(drawn());
		}
		return all;
	})()`, &frames)
	counts := readHierarchyCounts(t, browser)
	t.Logf("frames over time %v, then %+v", frames, counts)
	if n := len(frames); frames[n-1] != frames[n-2] {
		t.Errorf("a still scene is drawn again and again: %v", frames)
	}
	if counts.ShadowCoarser <= 1 {
		t.Errorf("the lists were not too short for this scene: %+v", counts)
	}
	if counts.ClustersDropped+counts.ShadowClustersDropped > 0 {
		t.Errorf("%d clusters are missing, and %d in the shadow map", counts.ClustersDropped, counts.ShadowClustersDropped)
	}
}

// openRock shows a scene whose /rock.gsd is served by asset.
func openRock(t *testing.T, root string, props map[string]any, asset http.HandlerFunc) *browserPage {
	t.Helper()
	inner, err := url.Parse(renderUpgradeServerWithAssets(t, root, renderUpgradePage(t, "feature-shot", 320, 240, props), nil))
	if err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.Handle("/", httputil.NewSingleHostReverseProxy(inner))
	mux.HandleFunc("/rock.gsd", asset)
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	browser := renderUpgradeBrowser(t, "webgpu", 320, 240, recordWGPUErrors)
	browser.navigate(t, server.URL+"/")
	requirePass(t, browser, "gosx-visbuffer-deferred-pbr")
	return browser
}

// The mesh must be whole from its first page on, and sharpen while the rest of
// the file is on its way.
func TestScene3DClusterHierarchySharpensAsItLoads(t *testing.T) {
	root := e2eRepoRoot(t)
	const rings = 96
	asset := rockAsset(t, rings, meshlet.WriteHierarchy)
	placements := scene.VisBufferPlacements{{Rotation: scene.Euler{X: 0.4, Y: 1.1, Z: -0.7}}}
	camera := scene.PerspectiveCamera{Position: scene.Vector3{Z: 3.2}, FOV: 45, Near: 0.1, Far: 100}
	want := shootWebGPUScene(t, root, "rock-load-meshes", rockScene(t, camera, nil, rockMeshes(rings, placements)...))

	vis := &scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &placements, LODErrorPixels: 0.01}
	rest := make(chan struct{})
	browser := openRock(t, root, rockScene(t, camera, vis), func(w http.ResponseWriter, r *http.Request) {
		first := firstPageEnd(asset)
		_, _ = w.Write(asset[:first])
		w.(http.Flusher).Flush()
		select {
		case <-rest:
			_, _ = w.Write(asset[first:])
		case <-r.Context().Done():
		}
	})
	early, coarse := shootWebGPUPage(t, browser, "rock-load-first"), readHierarchyCounts(t, browser)
	close(rest)
	fine := coarse
	for until := time.Now().Add(time.Minute); fine.HardwareTriangles < rock(rings).TriangleCount()/4 && time.Now().Before(until); {
		time.Sleep(200 * time.Millisecond)
		fine = readHierarchyCounts(t, browser)
	}
	late := shootWebGPUPage(t, browser, "rock-load-all")
	t.Logf("%d triangles from the first page, %d in the end; %d and %d pixels differ from an ordinary mesh",
		coarse.HardwareTriangles, fine.HardwareTriangles, differingPixels(want, early, 14), differingPixels(want, late, 14))
	if coarse.HardwareTriangles == 0 || coarse.HardwareTriangles*4 > fine.HardwareTriangles {
		t.Errorf("%d triangles from the first page, %d in the end", coarse.HardwareTriangles, fine.HardwareTriangles)
	}
	if open := holes(want, early, 3); open > 0 {
		t.Errorf("the first page leaves %d pixels open", open)
	}
	if off := differingPixels(want, late, 14); off > 150 {
		t.Errorf("%d pixels differ from an ordinary mesh in the end", off)
	}
}

// Hundreds of separate pieces need several pages for their coarsest version, and
// zeros for normals light each triangle on its own. The picture must be the one of
// an ordinary mesh with three vertices of its own for each triangle.
func TestScene3DClusterHierarchyOfManyFlatPieces(t *testing.T) {
	root := e2eRepoRoot(t)
	const wide, deep, size = 24, 24, 0.2
	var pieces, plain meshlet.Mesh
	stone := rock(4)
	for i := range wide * deep {
		first := uint32(pieces.VertexCount())
		for v, x := range stone.Positions {
			pieces.Positions = append(pieces.Positions, x*size+[3]float32{0.6 * float32(i%wide-wide/2), 0.1 * float32(i%5), -0.6 * float32(i/wide)}[v%3])
		}
		for _, v := range stone.Indices {
			pieces.Indices = append(pieces.Indices, first+v)
		}
	}
	pieces.Normals = make([]float32, len(pieces.Positions))
	for t := 0; t < len(pieces.Indices); t += 3 {
		var p [3][3]float64
		for k, v := range pieces.Indices[t : t+3] {
			for d := range 3 {
				p[k][d] = float64(pieces.Positions[int(v)*3+d])
			}
			plain.Positions = append(plain.Positions, pieces.Positions[v*3:v*3+3]...)
			plain.Indices = append(plain.Indices, uint32(t+k))
		}
		u, v := [3]float64{}, [3]float64{}
		for d := range 3 {
			u[d], v[d] = p[1][d]-p[0][d], p[2][d]-p[0][d]
		}
		n := [3]float64{u[1]*v[2] - u[2]*v[1], u[2]*v[0] - u[0]*v[2], u[0]*v[1] - u[1]*v[0]}
		l := math.Sqrt(n[0]*n[0] + n[1]*n[1] + n[2]*n[2])
		for range 3 {
			plain.Normals = append(plain.Normals, float32(n[0]/l), float32(n[1]/l), float32(n[2]/l))
		}
	}
	asset := meshAsset(t, pieces, meshlet.WriteHierarchy)
	if needs := binary.LittleEndian.Uint32(asset[36:]); needs != 3 {
		t.Fatalf("the file needs %b, so this tests less than it says", needs)
	}
	// It is turned and scaled, and so must be the directions of its triangles.
	placements := scene.VisBufferPlacements{{Rotation: scene.Euler{Y: 0.3, Z: 0.1}, Scale: 1.3}}
	camera := scene.PerspectiveCamera{Position: scene.Vector3{Y: 1.5, Z: 2}, Rotation: scene.Euler{X: -0.25}, FOV: 50, Near: 0.1, Far: 100}
	want := shootWebGPUScene(t, root, "pieces-mesh", rockScene(t, camera, nil, meshCopies(meshGeometry(plain), rockMaterial, placements)...))
	if drawn := differingPixels(want, shootWebGPUScene(t, root, "pieces-none", rockScene(t, camera, nil)), 14); drawn < 15000 {
		t.Fatalf("the mesh covers %d pixels", drawn)
	}
	counts := map[float64]int{}
	for _, pixels := range []float64{0.01, 6} {
		vis := &scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", Placements: &placements, LODErrorPixels: pixels}
		got, browser := openWebGPUSceneWithAssets(t, root, fmt.Sprintf("pieces-%g", pixels), rockScene(t, camera, vis), map[string][]byte{"/rock.gsd": asset}, "gosx-visbuffer-deferred-pbr")
		off, open := differingPixels(want, got, 14), holes(want, got, 12)
		counts[pixels] = readHierarchyCounts(t, browser).HardwareTriangles
		t.Logf("an error of %g pixels: %d triangles of %d, %d pixels differ, %d are open", pixels, counts[pixels], pieces.TriangleCount(), off, open)
		if pixels < 1 && off > 150 {
			t.Errorf("%d pixels differ from an ordinary mesh", off)
		}
		if open > 0 {
			t.Errorf("%d pixels are open with an error of %g pixels", open, pixels)
		}
	}
	if counts[6]*4 > counts[0.01]*3 {
		t.Errorf("%d triangles with a large error, and %d with none", counts[6], counts[0.01])
	}
}

// partServer serves an asset, or parts of it, and counts what it sends.
type partServer struct {
	asset             []byte
	mu                sync.Mutex
	open, parts, sent int
	last              time.Time
}

func (p *partServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.count(1, 0, 0)
	defer p.count(-1, 0, 0)
	// Slow enough for frames between a request and its answer.
	time.Sleep(20 * time.Millisecond)
	w.Header().Set("ETag", `"rock"`)
	http.ServeContent(&countWriter{ResponseWriter: w, server: p, cancelled: r.Context().Done()}, r, "rock.gsd", time.Time{}, bytes.NewReader(p.asset))
}

func (p *partServer) count(open, parts, sent int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.open += open
	p.parts += parts
	p.sent += sent
	p.last = time.Now()
}

type countWriter struct {
	http.ResponseWriter
	server    *partServer
	cancelled <-chan struct{}
	pause     int // bytes until the page should have cancelled
}

func (w *countWriter) WriteHeader(status int) {
	if status == http.StatusPartialContent {
		w.server.count(0, 1, 0)
	} else {
		w.pause = firstPageEnd(w.server.asset) + 2<<20
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *countWriter) Write(b []byte) (int, error) {
	n, err := w.ResponseWriter.Write(b)
	w.server.count(0, 0, n)
	// The buffers on the way have room for the whole file, so a page that is busy
	// would get all of it before it can say that it has enough. A page that never
	// says so gets the rest later.
	if w.pause > 0 {
		if w.pause -= n; w.pause <= 0 {
			if flusher, ok := w.ResponseWriter.(http.Flusher); ok {
				flusher.Flush()
			}
			select {
			case <-w.cancelled:
			case <-time.After(20 * time.Second):
			}
		}
	}
	return n, err
}

// settle waits until every request has ended and none has come for a while.
func (p *partServer) settle() (parts, sent int) {
	for {
		p.mu.Lock()
		quiet, parts, sent := p.open == 0 && time.Since(p.last) > 1500*time.Millisecond, p.parts, p.sent
		p.mu.Unlock()
		if quiet {
			return parts, sent
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// A mesh that is too big for its memory must look like one that has room for
// everything, wherever the camera goes, and load only what it shows.
func TestScene3DClusterHierarchyStaysWithinItsMemory(t *testing.T) {
	root := e2eRepoRoot(t)
	asset := meshAsset(t, bumpyRock(224, 0.02), meshlet.WriteHierarchy)
	page := func(cacheBytes int) map[string]any {
		return rockScene(t, scene.PerspectiveCamera{Position: scene.Vector3{Z: 3.4}, FOV: 45, Near: 0.1, Far: 100},
			&scene.VisBufferConfig{Enabled: true, DAGURL: "/rock.gsd", CacheBytes: cacheBytes, LODErrorPixels: 2, CastShadow: true, ReceiveShadow: true},
			scene.DirectionalLight{ID: "back", Color: "#ffffff", Intensity: 1.5, Direction: scene.Vector3{X: 0.5, Y: -0.7, Z: 1}, CastShadow: true, ShadowSize: 1024},
			scene.Mesh{ID: "floor", Position: scene.Vector3{Y: -1.3}, ReceiveShadow: true,
				Geometry: scene.BoxGeometry{Width: 6, Height: 0.2, Depth: 6}, Material: scene.StandardMaterial{Color: "#d8d2c4", Roughness: 0.8}})
	}
	whole := openRock(t, root, page(0), func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(asset) })
	server := &partServer{asset: asset}
	small := openRock(t, root, page(5<<20), server.ServeHTTP)
	// The first picture of a slow GPU may come after everything has loaded.
	shootWebGPUPage(t, small, "rock-memory-start")
	before, _ := server.settle()
	for _, view := range []struct {
		name, camera string
		most         int // pixels that may differ
	}{
		{"front", `x: 0, y: 0, z: 3.4, rotationY: 0`, 30},
		{"side", `x: 3.4, y: 0, z: 0, rotationY: Math.PI / 2`, 30},
		{"back", `x: 0, y: 0, z: -3.4, rotationY: Math.PI`, 30},
		// Needs more pages than there is room for.
		{"near", `x: -0.6, y: 0.3, z: -1.5, rotationY: Math.PI`, 200},
		{"front-again", `x: 0, y: 0, z: 3.4, rotationY: 0`, 30},
	} {
		move := func(browser *browserPage) {
			var moved bool
			browser.eval(t, `(() => { document.getElementById("feature-shot").__gosxScene3DHandle.setCamera({`+view.camera+`, fov: 45, near: 0.1, far: 100}); return true; })()`, &moved)
		}
		move(whole)
		want := shootWebGPUPage(t, whole, "rock-memory-"+view.name+"-whole")
		move(small)
		early, err := png.Decode(bytes.NewReader(small.screenshotElement(t, "canvas")))
		if err != nil {
			t.Fatal(err)
		}
		parts, sent := server.settle()
		got := shootWebGPUPage(t, small, "rock-memory-"+view.name)
		counts, off := readHierarchyCounts(t, small), differingPixels(want, got, 14)
		t.Logf("%s: %d pixels differ, %d at first; %d parts loaded, %d kB of %d; %+v", view.name, off, differingPixels(want, early, 14), parts-before, sent>>10, len(asset)>>10, counts)
		if off > view.most {
			t.Errorf("%s: %d pixels differ from a mesh with room for everything", view.name, off)
		}
		if open := holes(want, early, 3); open > 0 {
			t.Errorf("%s: %d pixels were open after the camera moved", view.name, open)
		}
		if counts.Resident > counts.Slots || counts.Slots*2 > counts.Pages {
			t.Errorf("%s: %d of %d pages in %d places", view.name, counts.Resident, counts.Pages, counts.Slots)
		}
		if view.name == "front-again" && (parts == before || sent*4 > len(asset)*3) {
			t.Errorf("%d parts loaded for a view that was left, %d of %d bytes in all", parts-before, sent, len(asset))
		}
		before = parts
	}
}

// firstPageEnd is where the second page of a GSD3 asset starts.
func firstPageEnd(asset []byte) int {
	word := func(at int) int { return int(binary.LittleEndian.Uint32(asset[at:])) }
	clusters, nodes, pages := word(8), word(16), word(24)
	table := meshlet.HierarchyHeaderBytes + clusters*(meshlet.GPUMeshletStrideBytes+16+4) + nodes*meshlet.HierarchyNodeStrideBytes
	return table + pages*16 + word(table+8)*meshlet.GPUVertexStrideBytes + (word(table+12)*2+3)&^3
}

// holes counts the pixels where got shows the background and want shows
// something else for reach pixels around.
func holes(want, got image.Image, reach int) int {
	b := want.Bounds()
	back := want.At(b.Min.X, b.Min.Y)
	count := 0
	for y := b.Min.Y + reach; y < b.Max.Y-reach; y++ {
	pixel:
		for x := b.Min.X + reach; x < b.Max.X-reach; x++ {
			if got.At(x, y) != back {
				continue
			}
			for dy := -reach; dy <= reach; dy++ {
				for dx := -reach; dx <= reach; dx++ {
					if want.At(x+dx, y+dy) == back {
						continue pixel
					}
				}
			}
			count++
		}
	}
	return count
}
