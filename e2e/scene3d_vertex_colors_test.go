//go:build e2e

package e2e

import (
	"errors"
	"fmt"
	"image"
	"testing"
	"time"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	stressweb "m31labs.dev/gosx/examples/game-stress/web"
	"m31labs.dev/gosx/scene"
)

type rgba = [4]float64

var (
	unlitExtension = map[string]any{"KHR_materials_unlit": map[string]any{}}
	quadCorners    = []float64{-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0}
)

// colouredQuad is a square of one unit whose vertices have one color on the
// left side and another on the right. A nil material is white and unlit. A
// morphing one has a clip "Morph" that moves its vertices, but nowhere.
func colouredQuad(t *testing.T, left, right rgba, material map[string]any, morphing bool) []byte {
	t.Helper()
	doc := gltfedit.New("gosx vertex color test")
	accessor := func(values []float64, kind string) int {
		index, err := doc.AddAccessor(values, kind, gltfedit.ComponentFloat, false, 0)
		if err != nil {
			t.Fatal(err)
		}
		return index
	}
	colours := append(append(append(append([]float64{}, left[:]...), right[:]...), right[:]...), left[:]...)
	indices, err := doc.AddAccessorInts([]int32{0, 1, 2, 0, 2, 3}, "SCALAR", gltfedit.ComponentUnsignedShort, false, gltfedit.TargetElementArrayBuffer)
	if err != nil {
		t.Fatal(err)
	}
	mesh := 0
	doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{{Indices: &indices, Material: &mesh, Attributes: map[string]int{
		"POSITION": accessor(quadCorners, "VEC3"),
		"NORMAL":   accessor([]float64{0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1}, "VEC3"),
		"COLOR_0":  accessor(colours, "VEC4"),
	}}}}}
	doc.AddNode(gltfedit.Node{Mesh: &mesh})
	if morphing {
		doc.Meshes[0].Weights = []float64{0}
		doc.Meshes[0].Primitives[0].Targets = []map[string]int{{"POSITION": accessor(make([]float64, 12), "VEC3")}}
		node := 0
		doc.Animations = []gltfedit.Animation{{Name: "Morph",
			Samplers: []gltfedit.AnimationSampler{{Input: accessor([]float64{0, 1}, "SCALAR"), Output: accessor([]float64{0, 1}, "SCALAR"), Interpolation: "LINEAR"}},
			Channels: []gltfedit.AnimationChannel{{Sampler: 0, Target: gltfedit.AnimationTarget{Node: &node, Path: "weights"}}}}}
		doc.MarkAnimationsChanged()
	}
	doc.Scenes = []gltfedit.Scene{{Nodes: []int{0}}}
	doc.MarkScenesChanged()
	if material == nil {
		material = map[string]any{}
	}
	material["extensions"] = unlitExtension
	doc.DeclareExtension("KHR_materials_unlit")
	return writeColoured(t, doc, material)
}

func writeColoured(t *testing.T, doc *gltfedit.Document, material map[string]any) []byte {
	t.Helper()
	if err := doc.SetSection("materials", []any{material}); err != nil {
		t.Fatal(err)
	}
	glb, err := doc.WriteGLB()
	if err != nil {
		t.Fatal(err)
	}
	return glb
}

// colouredFan is the skinned figure of the stress demo with one vertex color.
// A nil material is white.
func colouredFan(t *testing.T, colour rgba, material map[string]any) []byte {
	t.Helper()
	doc, err := gltfedit.Parse(stressweb.FanGLB(), nil)
	if err != nil {
		t.Fatal(err)
	}
	primitive := &doc.Meshes[0].Primitives[0]
	var colours []float64
	for range doc.AccessorInfo(primitive.Attributes["POSITION"]).Count {
		colours = append(colours, colour[:]...)
	}
	if primitive.Attributes["COLOR_0"], err = doc.AddAccessor(colours, "VEC4", gltfedit.ComponentFloat, false, gltfedit.TargetArrayBuffer); err != nil {
		t.Fatal(err)
	}
	white := 0
	primitive.Material = &white
	doc.DeclareExtension("KHR_materials_unlit")
	if material == nil {
		material = map[string]any{}
	}
	material["extensions"] = unlitExtension
	return writeColoured(t, doc, material)
}

// TestScene3DVertexColors draws models with COLOR_0 along each path that a
// model can take: on its own, mirrored, skinned, as instances and as a crowd.
func TestScene3DVertexColors(t *testing.T) {
	red, blue, white, clear := rgba{1, 0, 0, 1}, rgba{0, 0, 1, 1}, rgba{1, 1, 1, 1}, rgba{1, 1, 1, 0}
	assets := map[string][]byte{
		"/plain.glb":  colouredQuad(t, red, blue, nil, false),
		"/morph.glb":  colouredQuad(t, red, blue, nil, true),
		"/factor.glb": colouredQuad(t, white, white, map[string]any{"pbrMetallicRoughness": map[string]any{"baseColorFactor": []float64{0.5, 1, 0, 1}}}, false),
		"/dark.glb":   colouredQuad(t, rgba{0.5, 0.5, 0.5, 1}, rgba{0.5, 0.5, 0.5, 1}, map[string]any{"pbrMetallicRoughness": map[string]any{"baseColorFactor": []float64{0.5, 1, 0, 1}}}, false),
		"/mask.glb":   colouredQuad(t, clear, white, map[string]any{"alphaMode": "MASK", "alphaCutoff": 0.5}, false),
		"/blend.glb":  colouredQuad(t, clear, white, map[string]any{"alphaMode": "BLEND"}, false),
		"/fan.glb":    colouredFan(t, rgba{1, 1, 0, 1}, nil),
	}
	at := func(x, y float64) scene.Vector3 { return scene.Vector3{X: x, Y: y} }
	model := func(id, src string, position scene.Vector3) scene.Model {
		return scene.Model{ID: id, Src: src, Position: position}
	}
	mirrored, morph, loop := model("mirrored", "/plain.glb", at(-2.2, 1)), model("morph", "/morph.glb", at(-1.1, 1)), true
	mirrored.Scale = scene.Vector3{X: -1, Y: 1, Z: 1}
	morph.Animation, morph.Loop = "Morph", &loop
	row := scene.InstancedGLBMesh{ID: "row", Src: "/plain.glb", SharedAppearance: true}
	for _, x := range []float64{-3, -1.8, -0.6} {
		row.Instances = append(row.Instances, scene.MeshInstance{ID: fmt.Sprint("i", x), Position: at(x, -1), Scale: scene.Vector3{X: 1, Y: 1, Z: 1}})
	}
	crowd := scene.InstancedGLBMesh{ID: "crowd", Src: "/fan.glb"}
	for _, x := range []float64{2, 3} {
		crowd.Instances = append(crowd.Instances, scene.MeshInstance{ID: fmt.Sprint("c", x), Position: at(x, -1.6), Scale: scene.Vector3{X: 1, Y: 1, Z: 1}, Animation: "Sway", Color: "#00ffff"})
	}
	props := scene.Props{
		Background: "#000000",
		Camera:     scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 30},
		Graph: scene.NewGraph(model("plain", "/plain.glb", at(-3.3, 1)), mirrored, morph, model("factor", "/factor.glb", at(0, 1)), model("dark", "/dark.glb", at(1.1, 1)),
			model("mask", "/mask.glb", at(2.2, 1)), model("blend", "/blend.glb", at(3.3, 1)), row, model("fan", "/fan.glb", at(0.9, -1.6)), crowd),
	}
	// The color in the middle of the quad is half of each side in linear light.
	quad := func(name string, x, y float64, left, middle, right [3]int) []colourSample {
		return []colourSample{{name + " left", x - 0.35, y, left}, {name + " middle", x, y, middle}, {name + " right", x + 0.35, y, right}}
	}
	nearRed, purple, nearBlue := [3]int{237, 0, 108}, [3]int{188, 0, 188}, [3]int{108, 0, 237}
	samples := append(quad("plain", -3.3, 1, nearRed, purple, nearBlue), quad("mirrored", -2.2, 1, nearBlue, purple, nearRed)...)
	samples = append(samples, quad("morphing", -1.1, 1, nearRed, purple, nearBlue)...)
	for _, x := range []float64{-3, -1.8, -0.6} {
		samples = append(samples, quad(fmt.Sprint("instance at ", x), x, -1, nearRed, purple, nearBlue)...)
	}
	samples = append(samples,
		colourSample{"factor", 0, 1, [3]int{188, 255, 0}}, colourSample{"factor times color", 1.1, 1, [3]int{137, 188, 0}},
		colourSample{"mask below the cutoff", 1.9, 1, [3]int{0, 0, 0}}, colourSample{"mask above the cutoff", 2.5, 1, [3]int{255, 255, 255}}, colourSample{"blend", 3.3, 1, [3]int{127, 127, 127}},
		colourSample{"skinned", 0.9, -1.2, [3]int{255, 255, 0}},
		colourSample{"crowd with a tint", 2, -1.2, [3]int{0, 255, 0}}, colourSample{"crowd with a tint", 3, -1.2, [3]int{0, 255, 0}})

	for _, backend := range []string{"webgl", "webgpu"} {
		t.Run(backend, func(t *testing.T) {
			t.Parallel()
			studio := &settingStudio{backend: backend, pictures: map[string]image.Image{}, patience: 30 * time.Second}
			studio.browser = newBrowserPage(t, e2eChromePath(t), renderUpgradeFlags(backend), settingWidth+80, settingHeight+80, "", 5*time.Minute)
			page := renderUpgradePage(t, "setting", settingWidth, settingHeight, studio.props(t, props))
			studio.browser.navigate(t, renderUpgradeServerWithAssets(t, e2eRepoRoot(t), page, assets)+"/")
			studio.waitForFrame(t)
			studio.shows(t, "vertex-colors", func(picture image.Image) error { return matchesSamples(picture, samples) })
		})
	}
}

// shows waits for a picture that check accepts and keeps it under name.
func (s *settingStudio) shows(t *testing.T, name string, check func(image.Image) error) {
	t.Helper()
	picture, err := s.settled(t, true, check)
	s.keep(t, name, picture)
	if err != nil {
		t.Errorf("%s: %v\nthe last lines of the page's console:\n%s", name, err, s.consoleTail())
	}
	if errs := s.browser.PageErrors(); len(errs) > 0 {
		t.Errorf("%s: the page threw %v", name, errs)
	}
}

// colourSample names a point in the scene's z = 0 plane and its wanted color.
type colourSample struct {
	name string
	x, y float64
	want [3]int
}

// matchesSamples reads the pixels as the camera at z = 6 sees them.
func matchesSamples(picture image.Image, samples []colourSample) error {
	const pixelsPerUnit = settingHeight / 2 / (6 * 0.4663)
	var wrong []error
	for _, s := range samples {
		got := pixel8(picture, settingWidth/2+int(s.x*pixelsPerUnit), settingHeight/2-int(s.y*pixelsPerUnit))
		for i := range got {
			if got[i] < s.want[i]-20 || got[i] > s.want[i]+20 {
				wrong = append(wrong, fmt.Errorf("%s is %v, want %v", s.name, got, s.want))
				break
			}
		}
	}
	return errors.Join(wrong...)
}
