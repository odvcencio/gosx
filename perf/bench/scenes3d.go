package bench

import (
	"encoding/json"
	"fmt"
	"math"
	"slices"

	"m31labs.dev/gosx/scene"
)

// Scene is one browser benchmark: full mount props authored in Go, plus what
// the runner does with them and how it knows the feature under test ran.
type Scene struct {
	ID    string         `json:"id"`
	Props map[string]any `json:"props"`
	// Action is "camera" to move the camera every frame, or "views" to drive
	// the mount with two views through setFrameDriver.
	Action string `json:"action,omitempty"`
	// Proof names, for a feature, what must be observed for its numbers to
	// count: a substring of the label of a pass or bound pipeline. "gpu-driven"
	// means the mount reports that path active, "worker"
	// means the offscreen worker took the canvas and "views" that the second
	// viewport was drawn.
	Proof string `json:"proof,omitempty"`
	// Waits says whose work the row waits for while the proof is missing.
	Waits string `json:"waits,omitempty"`
	// Quick scenes also run in a quick run; the others only in a full one.
	Quick bool `json:"-"`
}

// Scene3DOptions is the input of the browser runner.
type Scene3DOptions struct {
	Width  int     `json:"width"`
	Height int     `json:"height"`
	Frames int     `json:"frames"`
	Scenes []Scene `json:"scenes"`
}

const (
	meshSide      = 100 // meshSide squared is the ordinary mesh count
	instanceCount = 100_000
)

func ptr[T any](v T) *T { return &v }

func baseProps(nodes ...scene.Node) scene.Props {
	nodes = append([]scene.Node{
		scene.DirectionalLight{ID: "sun", Color: "#ffffff", Intensity: 1.6, Direction: scene.Vector3{X: -0.4, Y: -0.8, Z: -0.5}},
	}, nodes...)
	return scene.Props{
		Width: 320, Height: 180, Background: "#101820",
		PreferWebGPU: ptr(true), AutoRotate: ptr(false), Responsive: ptr(false),
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 4, Z: 18}, FOV: 50, Near: 0.1, Far: 200},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 0.3},
		Graph:       scene.NewGraph(nodes...),
	}
}

// meshGrid is meshSide x meshSide ordinary meshes of one geometry and
// material; the first `moving` of them spin.
func meshGrid(moving int) []scene.Node {
	material := scene.StandardMaterial{Color: "#4dd9e8", Roughness: 0.55, Metalness: 0.1}
	nodes := make([]scene.Node, 0, meshSide*meshSide)
	for i := range meshSide * meshSide {
		mesh := scene.Mesh{
			ID:       fmt.Sprintf("m%d", i),
			Geometry: scene.BoxGeometry{Width: 0.09, Height: 0.09, Depth: 0.09},
			Material: material,
			Position: scene.Vector3{X: (float64(i%meshSide) - meshSide/2) * 0.16, Y: (float64(i/meshSide) - meshSide/2) * 0.09},
		}
		if i < moving {
			mesh.Spin = scene.Euler{Y: 1}
		}
		nodes = append(nodes, mesh)
	}
	return nodes
}

func instances() scene.InstancedMesh {
	side := int(math.Ceil(math.Sqrt(instanceCount)))
	mesh := scene.InstancedMesh{
		ID: "field", Count: instanceCount,
		Geometry: scene.BoxGeometry{Width: 0.03, Height: 0.03, Depth: 0.03},
		Material: scene.StandardMaterial{Color: "#ffb84d", Roughness: 0.6},
	}
	for i := range instanceCount {
		mesh.Positions = append(mesh.Positions, scene.Vector3{X: (float64(i%side) - float64(side)/2) * 0.05, Z: (float64(i/side) - float64(side)/2) * 0.05})
	}
	return mesh
}

// smallScene is what the single-feature scenes add their feature to.
func smallScene(extra ...scene.Node) []scene.Node {
	nodes := []scene.Node{
		scene.Mesh{ID: "ground", Geometry: scene.BoxGeometry{Width: 14, Height: 0.2, Depth: 14}, Position: scene.Vector3{Y: -1.2}, Material: scene.StandardMaterial{Color: "#6f8f4a", Roughness: 0.9}},
		scene.Mesh{ID: "ball", Geometry: scene.SphereGeometry{Radius: 1, Segments: 24}, Material: scene.StandardMaterial{Color: "#e6855c", Roughness: 0.35}},
		scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1, Height: 1, Depth: 1}, Position: scene.Vector3{X: 2.4}, Spin: scene.Euler{Y: 1}, Material: scene.StandardMaterial{Color: "#4d78ff"}},
	}
	return append(nodes, extra...)
}

// wakes uses emitters with authored motion, so the wake simulation has work on
// every run without moving a node.
func wakes(worldSize, width float64) *scene.WaterWakesConfig {
	return &scene.WaterWakesConfig{
		Enabled:         true,
		WaterWakeConfig: scene.WaterWakeConfig{WorldSize: worldSize, WaveSpeed: 1},
		Emitters:        []scene.WaterWakeEmitter{{DirectionX: 1, Speed: 4, Strength: 1, Width: width, Foam: 1}},
	}
}

// quickScenes catch the most for their time: startup, the cost of each moving
// object, and instancing under a moving camera.
var quickScenes = []string{"cold-start", "meshes-10k-all-moving", "instances-100k-camera"}

// Scenes3D returns the browser benchmark scenes. A scene has the same size in
// quick and full runs, so its counts compare.
func Scenes3D() ([]Scene, error) {
	var out []Scene
	var failure error
	add := func(id, action, proof, waits string, props scene.Props, edit ...func(map[string]any)) {
		data, err := json.Marshal(props)
		var m map[string]any
		if err == nil {
			err = json.Unmarshal(data, &m)
		}
		if err != nil {
			failure = fmt.Errorf("scene %s: %w", id, err)
			return
		}
		for _, f := range edit {
			f(m)
		}
		out = append(out, Scene{ID: id, Props: m, Action: action, Proof: proof, Waits: waits, Quick: slices.Contains(quickScenes, id)})
	}

	add("cold-start", "", "", "", baseProps(smallScene()...))
	for _, gpuDriven := range []bool{false, true} {
		for _, variant := range []struct {
			name   string
			moving int
		}{{"static", 0}, {"one-moving", 1}, {"all-moving", meshSide * meshSide}} {
			props := baseProps(meshGrid(variant.moving)...)
			id, proof, waits := "meshes-10k-"+variant.name, "", ""
			if gpuDriven {
				props.GPUDriven = &scene.GPUDriven{}
				id, proof, waits = "meshes-10k-gpu-driven-"+variant.name, "gpu-driven", "pine (mesh batches) and hazel (GPU-driven host)"
			}
			add(id, "", proof, waits, props)
		}
	}
	add("instances-100k-camera", "camera", "", "", baseProps(instances()))

	foliage := baseProps(smallScene()...)
	field := scene.NewFoliageField(scene.WithFoliageWind(0.35, 1.2))
	field.BladeCount, field.FieldSize = 20_000, 12
	foliage.Environment.Foliage = &scene.FoliageConfig{Enabled: true, Field: &field}
	add("foliage", "camera", "foliage", "willow (main-pass hook and frame context) and pine (settings)", foliage)

	ocean := baseProps(smallScene()...)
	// Wakes show on the spectral ocean only.
	ocean.Environment.Ocean = &scene.Ocean{WaveHeight: 0.4, Spectrum: &scene.OceanSpectrum{WindSpeed: 9}}
	ocean.Environment.WaterWakes = wakes(64, 1)
	add("water-wakes-ocean", "camera", "water-wake", "the water wakes work (plan item 9)", ocean)

	pool := baseProps(smallScene(scene.WaterSystem{ID: "pool", Resolution: 128, PoolWidth: 8, PoolLength: 8, PoolHeight: 1})...)
	pool.Environment.WaterWakes = wakes(8, 0.15)
	add("water-wakes-pool", "camera", "water-wake", "the water wakes work (plan item 9)", pool)

	visibility := baseProps(smallScene()...)
	visibility.Environment.VisBuffer = &scene.VisBufferConfig{Enabled: true}
	add("visibility-buffer", "camera", "visbuffer-deferred", "rowan (visibility buffer)", visibility)

	raster := baseProps(smallScene()...)
	raster.Environment.VisBuffer = &scene.VisBufferConfig{Enabled: true}
	raster.Environment.SWRaster = &scene.SWRasterConfig{Enabled: true}
	add("visibility-buffer-sw-raster", "camera", "sw-raster", "the software raster work (plan item 11)", raster)

	add("offscreen-worker", "camera", "worker", "juniper (worker bundle and URL)", baseProps(smallScene()...), func(m map[string]any) {
		m["offscreenWorker"] = true
	})
	add("xr-two-views", "views", "views", "juniper (frame driver) and oak (views in WebGPU)", baseProps(smallScene()...))
	return out, failure
}
