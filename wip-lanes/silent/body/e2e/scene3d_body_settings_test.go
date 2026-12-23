//go:build e2e

package e2e

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"testing"
	"time"

	"m31labs.dev/gosx/scene"
)

// pixelsWhere counts the pixels of a part of a picture that want accepts, given
// each colour in [0, 255].
func pixelsWhere(img image.Image, part image.Rectangle, want func(r, g, b int) bool) int {
	count := 0
	for y := part.Min.Y; y < part.Max.Y; y++ {
		for x := part.Min.X; x < part.Max.X; x++ {
			r, g, b, _ := img.At(x, y).RGBA()
			if want(int(r>>8), int(g>>8), int(b>>8)) {
				count++
			}
		}
	}
	return count
}

var wholePicture = image.Rect(0, 0, settingWidth, settingHeight)

func bodyRed(r, g, b int) bool   { return r > 90 && r > 2*g && r > 2*b }
func bodyGreen(r, g, b int) bool { return g > 90 && g > 2*r && g > 2*b }
func bodyBlue(r, g, b int) bool  { return b > 90 && b > 2*r && b > g }

// bodyBright is a shirt drawn at full strength.
func bodyBright(r, g, b int) bool { return r > 170 && r > 2*g && r > 2*b }

// moreOf wants the setting to add at least count pixels of one colour.
func moreOf(want func(r, g, b int) bool, count int) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		before, after := pixelsWhere(without, wholePicture, want), pixelsWhere(with, wholePicture, want)
		if after-before < count {
			return fmt.Errorf("the setting takes the colour from %d pixels to %d, want at least %d more", before, after, count)
		}
		return nil
	}
}

// atMost wants the setting to keep at most part of a colour.
func atMost(want func(r, g, b int) bool, part float64) func(without, with image.Image) error {
	return func(without, with image.Image) error {
		before, after := pixelsWhere(without, wholePicture, want), pixelsWhere(with, wholePicture, want)
		if before < 500 || float64(after) > part*float64(before) {
			return fmt.Errorf("the setting takes the colour from %d pixels to %d, want at most %.0f%% of it", before, after, 100*part)
		}
		return nil
	}
}

// stripes is a 16x16 image of green and blue bands, as a data URL.
func stripes(t *testing.T) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	for y := range 16 {
		for x := range 16 {
			c := color.RGBA{G: 255, A: 255}
			if (x/4)%2 == 1 {
				c = color.RGBA{B: 255, A: 255}
			}
			img.Set(x, y, c)
		}
	}
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		t.Fatal(err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(data.Bytes())
}

// A GPU-driven batch of two boxes. The level mesh is a red sphere-shaped
// stand-in, so the picture says which level each instance drew.
func lodProps(batch *scene.GPUDrivenBatch) scene.Props {
	p := scene.Props{
		Background:  "#101820",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 50},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1},
		GPUDriven:   &scene.GPUDriven{},
		Graph: scene.NewGraph(
			scene.InstancedMesh{
				ID: "crates", Count: 2, Geometry: scene.BoxGeometry{Width: 1.4, Height: 1.4, Depth: 1.4},
				Material:  scene.FlatMaterial{Color: "#e02020"},
				Positions: []scene.Vector3{{X: -1.2}, {X: 1.2}},
			},
			// Out of view: it only lends its geometry.
			scene.InstancedMesh{
				ID: "ball", Count: 1, Geometry: scene.SphereGeometry{Radius: 0.5, Segments: 16},
				Material:  scene.FlatMaterial{Color: "#e02020"},
				Positions: []scene.Vector3{{Y: 40}},
			},
		),
	}
	if batch != nil {
		p.GPUDriven.Batches = []scene.GPUDrivenBatch{*batch}
	}
	return p
}

// TestScene3DBodySettings draws the settings of deformable and rigid bodies,
// crowds, picking and GPU-driven batches, without and with each.
func TestScene3DBodySettings(t *testing.T) {
	lods := func(first scene.GPUDrivenLODLevel) *scene.GPUDrivenBatch {
		return &scene.GPUDrivenBatch{Name: "crates", LODs: []scene.GPUDrivenLODLevel{first, {MeshID: "ball"}}}
	}
	cases := []settingCase{
		// Both boxes are about 6 m away, so a level that ends at 1 m draws none.
		{name: "lod-max-distance", backends: []string{"webgpu"},
			without: lodProps(lods(scene.GPUDrivenLODLevel{})), with: lodProps(lods(scene.GPUDrivenLODLevel{MaxDistance: 1})),
			check: atMost(bodyRed, 0.5)},
		// The first 6 vertices of a box are one face: the other five go.
		{name: "lod-base-vertex", backends: []string{"webgpu"},
			without: lodProps(&scene.GPUDrivenBatch{Name: "crates"}),
			with:    lodProps(&scene.GPUDrivenBatch{Name: "crates", LODs: []scene.GPUDrivenLODLevel{{BaseVertex: 18}}})},
	}
	cases = append(cases, crowdCases(t)...)
	runSettingCases(t, cases)
}

// crowdProps is one short stand seen from the front.
func crowdProps(change func(*scene.Crowd), more ...scene.Crowd) scene.Props {
	crowd := scene.Crowd{
		ID: "near", Seed: 3,
		Stands: []scene.CrowdStand{{Start: scene.Vector3{X: -2.6}, End: scene.Vector3{X: -0.4}, Rows: 1, Facing: scene.Vector3{Z: 1}}},
		Colors: []scene.CrowdColor{{Color: "#e02020"}},
		Fan:    scene.CrowdFan{Height: 1.75},
		LOD:    scene.CrowdLOD{FullPixels: 10, LowPixels: 5},
	}
	if change != nil {
		change(&crowd)
	}
	return scene.Props{
		Background:  "#101820",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 1.6, Z: 5}, FOV: 50, Near: 0.1, Far: 50},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1, Crowds: append([]scene.Crowd{crowd}, more...)},
		// A scene without objects shows the demo cubes instead.
		Graph: scene.NewGraph(scene.Mesh{ID: "marker", Position: scene.Vector3{Y: 3}, Geometry: scene.CubeGeometry{Size: 0.4}, Material: scene.FlatMaterial{Color: "#c0c0c0"}}),
	}
}

func crowdCases(t *testing.T) []settingCase {
	fan := func(m scene.StandardMaterial) scene.Props {
		return crowdProps(func(c *scene.Crowd) {
			m.Roughness = 0.85
			c.Material.Fan = m
		})
	}
	white := scene.StandardMaterial{Color: "#ffffff"}
	half := 0.3
	yes := true
	right := scene.Crowd{
		ID: "far", Seed: 4,
		Stands: []scene.CrowdStand{{Start: scene.Vector3{X: 0.4}, End: scene.Vector3{X: 2.6}, Rows: 1, Facing: scene.Vector3{Z: 1}}},
		Colors: []scene.CrowdColor{{Color: "#2040e0"}},
		Fan:    scene.CrowdFan{Height: 1.3},
		Figure: scene.CrowdFigurePerson,
		LOD:    scene.CrowdLOD{FullPixels: 10, LowPixels: 5},
	}
	return []settingCase{
		// A second crowd of another height and figure leaves the first alone.
		{name: "two-crowds", moving: true, without: crowdProps(nil), with: crowdProps(nil, right),
			check: func(without, with image.Image) error {
				left := image.Rect(0, 0, settingWidth/2, settingHeight)
				other := image.Rect(settingWidth/2, 0, settingWidth, settingHeight)
				before, after := pixelsWhere(without, left, bodyRed), pixelsWhere(with, left, bodyRed)
				if before < 500 || after < before*8/10 {
					return fmt.Errorf("the first crowd covers %d pixels beside a second, %d alone", after, before)
				}
				if n := pixelsWhere(with, other, bodyBlue); n < 300 {
					return fmt.Errorf("the second crowd covers %d pixels", n)
				}
				return nil
			}},
		{name: "fan-texture", moving: true, without: fan(white),
			with:  fan(scene.StandardMaterial{Color: "#ffffff", Texture: stripes(t)}),
			check: atMost(bodyRed, 0.3)},
		{name: "fan-opacity", moving: true, without: fan(white),
			with:  fan(scene.StandardMaterial{Color: "#ffffff", Opacity: &half, BlendMode: scene.BlendAlpha}),
			check: atMost(bodyBright, 0.25)},
		{name: "fan-additive", moving: true, without: fan(white),
			with: fan(scene.StandardMaterial{Color: "#ffffff", BlendMode: scene.BlendAdditive}),
			// The grey behind now shows through: red pixels turn light.
			check: moreOf(func(r, g, b int) bool { return r > 150 && g > 60 && b > 60 && r > g+60 }, 300)},
		{name: "fan-wireframe", moving: true, without: fan(white),
			with:  fan(scene.StandardMaterial{Color: "#ffffff", Wireframe: &yes}),
			check: atMost(bodyRed, 0.75)},
		{name: "fan-detail", moving: true, without: fan(white),
			with: fan(scene.StandardMaterial{Color: "#ffffff", Detail: &scene.Detail{
				Ground: &scene.DetailLayer{Albedo: stripes(t)}, Steep: &scene.DetailLayer{Albedo: stripes(t)},
			}}),
			// The layer's green and blue show on the legs.
			check: moreOf(func(r, g, b int) bool { return max(g, b) > 45 && max(g, b) > 2*r }, 100)},
	}
}

// instancedTriangles is a glTF file: one node, moved 1 m up, that draws a red
// triangle four times through EXT_mesh_gpu_instancing.
func instancedTriangles(t *testing.T) string {
	t.Helper()
	var bin bytes.Buffer
	for _, v := range [][]float32{
		{-0.5, -0.4, 0, 0.5, -0.4, 0, 0, 0.4, 0},
		{0, 0, 1, 0, 0, 1, 0, 0, 1},
		{-1.3, 0.7, 0, 1.3, 0.7, 0, -1.3, -0.7, 0, 1.3, -0.7, 0},
	} {
		if err := binary.Write(&bin, binary.LittleEndian, v); err != nil {
			t.Fatal(err)
		}
	}
	return fmt.Sprintf(`{"asset":{"version":"2.0"},"extensionsUsed":["EXT_mesh_gpu_instancing"],
		"buffers":[{"byteLength":%d,"uri":"data:application/octet-stream;base64,%s"}],
		"bufferViews":[{"buffer":0,"byteOffset":0,"byteLength":36},{"buffer":0,"byteOffset":36,"byteLength":36},{"buffer":0,"byteOffset":72,"byteLength":48}],
		"accessors":[{"bufferView":0,"componentType":5126,"count":3,"type":"VEC3","min":[-0.5,-0.4,0],"max":[0.5,0.4,0]},
			{"bufferView":1,"componentType":5126,"count":3,"type":"VEC3"},{"bufferView":2,"componentType":5126,"count":4,"type":"VEC3"}],
		"materials":[{"pbrMetallicRoughness":{"baseColorFactor":[0,0,0,1]},"emissiveFactor":[1,0,0],"doubleSided":true}],
		"meshes":[{"primitives":[{"attributes":{"POSITION":0,"NORMAL":1},"material":0}]}],
		"nodes":[{"mesh":0,"translation":[0,0.5,0],"extensions":{"EXT_mesh_gpu_instancing":{"attributes":{"TRANSLATION":2}}}}],
		"scenes":[{"nodes":[0]}],"scene":0}`, bin.Len(), base64.StdEncoding.EncodeToString(bin.Bytes()))
}

// TestScene3DBodyInstancedModel draws a model whose file instances a mesh.
func TestScene3DBodyInstancedModel(t *testing.T) {
	model := instancedTriangles(t)
	props := func(more ...scene.Node) scene.Props {
		marker := scene.Mesh{ID: "marker", Position: scene.Vector3{Y: 2}, Geometry: scene.CubeGeometry{Size: 0.3}, Material: scene.FlatMaterial{Color: "#c0c0c0"}}
		return scene.Props{
			Background:  "#101820",
			Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 50},
			Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1},
			Graph:       scene.NewGraph(append(more, marker)...),
		}
	}
	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			studio := openSettingStudio(t, backend)
			quoted, err := json.Marshal(model)
			if err != nil {
				t.Fatal(err)
			}
			studio.browser.eval(t, fmt.Sprintf(`(() => {
				const real = window.fetch;
				window.fetch = (url, init) => String(url).endsWith("four.gltf") ? Promise.resolve(new Response(%s)) : real(url, init);
			})()`, quoted), nil)
			studio.compare(t, settingCase{name: "instanced-model", without: props(), with: props(scene.Model{ID: "four", Src: "/four.gltf", Position: scene.Vector3{Y: -0.5}}),
				check: func(without, with image.Image) error {
					w, h := settingWidth/2, settingHeight/2
					for _, part := range []image.Rectangle{image.Rect(0, 0, w, h), image.Rect(w, 0, 2*w, h), image.Rect(0, h, w, 2*h), image.Rect(w, h, 2*w, 2*h)} {
						if n := pixelsWhere(with, part, bodyRed); n < 300 {
							return fmt.Errorf("the instance in %v covers %d pixels, want at least 300", part, n)
						}
					}
					return nil
				}})
		})
	}
}

// drape is a red cloth or soft body over the Collider3D shapes of the scene,
// seen from the front, with a small white marker that always shows.
func drape(target scene.Mesh, body scene.Deformable, shapes []scene.Collider3D, change func(*scene.Props)) scene.Props {
	target.ID, target.Material = "body", scene.StandardMaterial{Color: "#e00000", Roughness: 0.9}
	body.ID, body.TargetObjectID, body.UsePhysicsColliders = "drape", "body", len(shapes) > 0
	p := scene.Props{
		Background:  "#101820",
		Camera:      scene.PerspectiveCamera{Position: scene.Vector3{Y: 2.5, Z: 6}, Rotation: scene.Euler{X: -0.4}, FOV: 50, Near: 0.1, Far: 100},
		Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1.2},
		Graph: scene.NewGraph(target,
			scene.Mesh{ID: "marker", Geometry: scene.CubeGeometry{Size: 0.2}, Position: scene.Vector3{X: 3, Y: 2}, Material: scene.FlatMaterial{Color: "#ffffff"}}),
		Physics:     scene.PhysicsWorld{Colliders: shapes},
		Deformables: []scene.Deformable{body},
	}
	if change != nil {
		change(&p)
	}
	return p
}

func TestScene3DBodyDeformables(t *testing.T) {
	webgpu := []string{"webgpu"}
	flag := scene.Mesh{Geometry: scene.BoxGeometry{Width: 3, Height: 2.4, Depth: 0.02}, Position: scene.Vector3{Y: 0.5}}
	corners := []int{0, 20, 420, 440}
	stretchy := scene.DeformableMaterial{Density: 400, Mu: 60, Lambda: 60}
	held := scene.Deformable{PinnedVertices: corners, Material: stretchy}
	torn := held
	torn.Material.FractureStretchThreshold = 1.35
	floor := scene.Collider3D{Shape: "plane", Normal: scene.Vector3{Y: 1}, Distance: -1.5}
	ball := scene.Mesh{Geometry: scene.SphereGeometry{Radius: 1, Segments: 32}}
	soft := scene.Deformable{Kind: scene.DeformableSoftBody, Material: scene.DeformableMaterial{Density: 20, Mu: 4000, Lambda: 8000}}
	runSettingCases(t, []settingCase{
		{name: "tear", backends: webgpu, moving: true, without: drape(flag, held, nil, nil), with: drape(flag, torn, nil, nil), check: inPieces},
		{name: "soft-ball", backends: webgpu, moving: true, without: drape(scene.Mesh{Geometry: scene.CubeGeometry{Size: 2}}, soft, []scene.Collider3D{floor}, nil), with: drape(ball, soft, []scene.Collider3D{floor}, nil), check: atMost(bodyRed, 0.9)},
	})
}

// inPieces wants a picture whose red runs are broken up: an intact sheet
// crosses a row once, torn scraps cross it many times.
func inPieces(_, with image.Image) error {
	edges := 0
	for y := 0; y < settingHeight; y++ {
		was := false
		for x := 0; x < settingWidth; x++ {
			is := pixelsWhere(with, image.Rect(x, y, x+1, y+1), bodyRed) > 0
			if is != was {
				edges++
			}
			was = is
		}
	}
	if edges < 500 {
		return fmt.Errorf("the rows of the picture cross the sheet's edge %d times, want the 500 of a torn one", edges)
	}
	return nil
}

// lowestRed is the last row with red between two columns.
func lowestRed(img image.Image, left, right int) int {
	for y := settingHeight - 1; y >= 0; y-- {
		if pixelsWhere(img, image.Rect(left, y, right, y+1), bodyRed) > 0 {
			return y
		}
	}
	return -1
}

// highestRed is the first row with red between two columns.
func highestRed(img image.Image, left, right int) int {
	for y := 0; y < settingHeight; y++ {
		if pixelsWhere(img, image.Rect(left, y, right, y+1), bodyRed) > 0 {
			return y
		}
	}
	return settingHeight
}

// A body moves by solver steps, and software rendering runs far fewer of them a
// second than a GPU. So these cases count steps, never seconds: one that waits
// for a change looks until it sees it, and one that wants no change waits
// longer than its counterpart needed.
const solverSteps = `(window.__gosx_scene3d_deformable_api?.stats?.steps || 0)`

// stepsUntil looks until check accepts the picture, and says how many solver
// steps that took.
func stepsUntil(t *testing.T, s *settingStudio, name string, check func(image.Image) error) int {
	t.Helper()
	var start, end int
	s.browser.eval(t, solverSteps, &start)
	img, err := s.settled(t, true, check)
	s.keep(t, name, img)
	if err != nil {
		t.Error(err)
	}
	s.browser.eval(t, solverSteps, &end)
	return end - start
}

// afterSteps looks once, when the body has taken that many more solver steps.
func afterSteps(t *testing.T, s *settingStudio, name string, steps int, check func(image.Image) error) {
	t.Helper()
	var start int
	s.browser.eval(t, solverSteps, &start)
	s.browser.waitFor(t, fmt.Sprintf("%s >= %d", solverSteps, start+steps), 3*time.Minute, "more solver steps")
	img := s.shoot(t)
	s.keep(t, name, img)
	if err := check(img); err != nil {
		t.Error(err)
	}
}

// Colliders hold a falling sheet where the scene declares them, and
// OceanCoupling keeps it at the surface of a sea that it would otherwise sink
// through.
func TestScene3DBodyFallingSheet(t *testing.T) {
	requireRenderGPU(t) // hundreds of solver steps, about one a second in software
	s := openSettingStudio(t, "webgpu")
	s.patience = 2 * time.Minute
	sunk := 0
	slab := scene.Collider3D{Shape: "box", Offset: scene.Vector3{Y: 0.6}, Width: 1.2, Height: 0.6, Depth: 4}
	tilted := slab
	tilted.Rotation = scene.Euler{Z: 0.6}
	sea := func(p *scene.Props) { p.Environment.Ocean = &scene.Ocean{Level: 0.9, WaveHeight: 0.02} }
	heavy := scene.DeformableMaterial{Density: 200}
	// The centre of a sheet on the slab stays up while its sides droop.
	droop := func(img image.Image) int {
		return (lowestRed(img, 60, 110)+lowestRed(img, 210, 260))/2 - lowestRed(img, 145, 175)
	}
	for _, c := range []struct {
		name   string
		body   scene.Deformable
		shapes []scene.Collider3D
		change func(*scene.Props)
		check  func(image.Image) error
	}{
		{name: "collider-box", shapes: []scene.Collider3D{slab}, check: func(img image.Image) error {
			if d := droop(img); d < 8 {
				return fmt.Errorf("the sides hang %d pixels below the centre, want at least 8", d)
			}
			return nil
		}},
		{name: "collider-turned", shapes: []scene.Collider3D{tilted}, check: func(img image.Image) error {
			if ridge, side := highestRed(img, 165, 185), highestRed(img, 105, 125); ridge > side-10 {
				return fmt.Errorf("the sheet reaches row %d right of the middle and row %d left of it, want a ridge on the right", ridge, side)
			}
			return nil
		}},
		{name: "ocean-sink", body: scene.Deformable{Material: heavy}, change: sea, check: func(img image.Image) error {
			if n := pixelsWhere(img, img.Bounds(), bodyRed); n > 700 {
				return fmt.Errorf("%d red pixels: the uncoupled sheet has not sunk", n)
			}
			return nil
		}},
		{name: "ocean-float", body: scene.Deformable{OceanCoupling: 1, Material: heavy}, change: sea, check: func(img image.Image) error {
			if n := pixelsWhere(img, img.Bounds(), bodyRed); n < 1500 {
				return fmt.Errorf("%d red pixels: the sheet does not float", n)
			}
			return nil
		}},
	} {
		t.Run(c.name, func(t *testing.T) {
			sheet := scene.Mesh{Geometry: scene.PlaneGeometry{Width: 3, Height: 3}, Position: scene.Vector3{Y: 1}}
			body := c.body
			body.Solver.Iterations, body.Solver.Substeps = 12, 2
			if c.change != nil {
				body.Solver.Substeps = 8 // enough to settle on the sea within the wait
			}
			s.mount(t, drape(sheet, body, c.shapes, c.change))
			switch c.name {
			case "ocean-float": // runs after ocean-sink, which says how long a sheet takes to sink
				afterSteps(t, s, c.name, sunk*3/2, c.check)
			case "ocean-sink":
				sunk = stepsUntil(t, s, c.name, c.check)
			default:
				stepsUntil(t, s, c.name, c.check)
			}
		})
	}
}

// A cleared history and a shrinking step scale both take the built-in
// optimizer's momentum, so the sheet stays where it began while the default
// lets it drape. They get twice the steps the default needed.
func TestScene3DBodySolverPolicies(t *testing.T) {
	requireRenderGPU(t) // hundreds of solver steps, about one a second in software
	s := openSettingStudio(t, "webgpu")
	s.patience = 2 * time.Minute
	draped := 0
	slab := []scene.Collider3D{{Shape: "box", Offset: scene.Vector3{Y: -0.6}, Width: 2.4, Height: 0.3, Depth: 4}, {Shape: "plane", Normal: scene.Vector3{Y: 1}, Distance: -1.5}}
	below := image.Rect(0, 103, settingWidth, settingHeight)
	for _, c := range []struct {
		name   string
		solver scene.DeformableSolverConfig
		drapes bool
	}{
		{name: "default", drapes: true},
		{name: "history-clear", solver: scene.DeformableSolverConfig{HistoryAtStepStart: "clear"}},
		{name: "log-reciprocal", solver: scene.DeformableSolverConfig{ScaleResponse: "log_reciprocal"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			sheet := scene.Mesh{Geometry: scene.PlaneGeometry{Width: 3, Height: 3}, Position: scene.Vector3{Y: 1}}
			s.mount(t, drape(sheet, scene.Deformable{Solver: c.solver}, slab, nil))
			check := func(img image.Image) error {
				if n := pixelsWhere(img, below, bodyRed); (n > 200) != c.drapes {
					return fmt.Errorf("%d red pixels below the sheet's start, want drape %v", n, c.drapes)
				}
				if n := pixelsWhere(img, img.Bounds(), bodyRed); n < 1000 {
					return fmt.Errorf("%d red pixels: the sheet is not drawn", n)
				}
				return nil
			}
			if c.drapes {
				draped = stepsUntil(t, s, "solver-"+c.name, check)
			} else {
				afterSteps(t, s, "solver-"+c.name, draped*2, check)
			}
		})
	}
}
