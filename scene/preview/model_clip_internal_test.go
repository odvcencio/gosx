package preview

import (
	"bytes"
	"math"
	"strings"
	"testing"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

type testChannel struct {
	node                int
	path, interpolation string
	times, values       []float64
}

func addClip(doc *gltfedit.Document, name string, channels ...testChannel) {
	clip := gltfedit.Animation{Name: name}
	for i, channel := range channels {
		kind := map[string]string{"translation": "VEC3", "scale": "VEC3", "rotation": "VEC4", "weights": "SCALAR"}[channel.path]
		clip.Samplers = append(clip.Samplers, gltfedit.AnimationSampler{Interpolation: channel.interpolation,
			Input: addFloats(doc, "SCALAR", channel.times...), Output: addFloats(doc, kind, channel.values...)})
		clip.Channels = append(clip.Channels, gltfedit.AnimationChannel{Sampler: i, Target: gltfedit.AnimationTarget{Node: &channel.node, Path: channel.path}})
	}
	doc.Animations = append(doc.Animations, clip)
	doc.MarkAnimationsChanged()
}

// slider is a file with one square that moves by four along X in two seconds.
func slider() string {
	return writeModel(func(doc *gltfedit.Document) {
		mesh := 0
		doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{quad(doc, 0.5)}}}
		doc.AddNode(gltfedit.Node{Mesh: &mesh, Translation: []float64{0, 7, 0}, Scale: []float64{2, 2, 2}})
		addClip(doc, "slide", testChannel{0, "translation", "LINEAR", []float64{0, 2}, []float64{0, 0, 0, 4, 0, 0}})
	})
}

func pointer[T any](value T) *T { return &value }

func TestModelClipClock(t *testing.T) {
	src := slider()
	rest := []float64{0, 7, 0}
	for name, tc := range map[string]struct {
		model scene.ModelIR
		time  float64
		want  []float64
	}{
		"no clip":        {scene.ModelIR{}, 0.5, rest},
		"start":          {scene.ModelIR{Animation: "slide"}, 0, []float64{0, 0, 0}},
		"middle":         {scene.ModelIR{Animation: " slide "}, 0.5, []float64{1, 0, 0}},
		"loops":          {scene.ModelIR{Animation: "slide"}, 2.5, []float64{1, 0, 0}},
		"holds its end":  {scene.ModelIR{Animation: "slide", Loop: pointer(false)}, 2.5, []float64{4, 0, 0}},
		"speed":          {scene.ModelIR{Animation: "slide", AnimationSpeed: pointer(2.0)}, 0.5, []float64{2, 0, 0}},
		"zero speed":     {scene.ModelIR{Animation: "slide", AnimationSpeed: pointer(0.0)}, 0.5, []float64{0, 0, 0}},
		"zero weight":    {scene.ModelIR{Animation: "slide", AnimationWeight: pointer(0.0)}, 0.5, rest},
		"half weight":    {scene.ModelIR{Animation: "slide", AnimationWeight: pointer(0.5)}, 0.5, []float64{1, 0, 0}},
		"fade starts":    {scene.ModelIR{Animation: "slide", AnimationFadeInMS: pointer(100)}, 0, rest},
		"fade is on":     {scene.ModelIR{Animation: "slide", AnimationFadeInMS: pointer(100)}, 0.05, []float64{0.1, 0, 0}},
		"sampled frames": {scene.ModelIR{Animation: "slide", ClipSampled: true}, 0.5, rest},
	} {
		tc.model.Src = src
		frame := BundleIR(scene.SceneIR{Models: []scene.ModelIR{tc.model}}, Options{Time: tc.time})
		if got := translation(frame.InstancedMeshes[0].Transforms); !near(got, tc.want) || len(frame.Diagnostics) != 0 {
			t.Errorf("%s: at %v, want %v, diagnostics %+v", name, got, tc.want, frame.Diagnostics)
		}
		if got := frame.InstancedMeshes[0].Transforms[0]; got != 2 {
			t.Errorf("%s: the scale of the file became %v", name, got)
		}
	}
}

func TestModelClipIsMissing(t *testing.T) {
	frame := bundleModel(scene.ModelIR{ObjectIR: scene.ObjectIR{ID: "hero"}, Src: slider(), Animation: "run"})
	if len(frame.InstancedMeshes) != 1 || !near(translation(frame.InstancedMeshes[0].Transforms), []float64{0, 7, 0}) {
		t.Error("the model does not stand in the pose of its file")
	}
	if len(frame.Diagnostics) != 1 || frame.Diagnostics[0].Code != "scene.preview.model_clip_missing" ||
		frame.Diagnostics[0].Target != "hero" || !strings.Contains(frame.Diagnostics[0].Message, `"run"`) {
		t.Errorf("diagnostics %+v", frame.Diagnostics)
	}
}

// TestModelClipInterpolation turns a parent, so that the child shows the pose.
func TestModelClipInterpolation(t *testing.T) {
	half := math.Sqrt2 / 2
	eighth := math.Pi / 8
	for name, tc := range map[string]struct {
		channel testChannel
		want    []float64
	}{
		"linear rotation": {testChannel{1, "rotation", "", []float64{0, 1}, []float64{0, 0, 0, 1, 0, 0, half, half}}, []float64{math.Cos(2 * eighth), math.Sin(2 * eighth), 0}},
		"step":            {testChannel{1, "scale", "STEP", []float64{0, 1}, []float64{3, 3, 3, 9, 9, 9}}, []float64{3, 0, 0}},
		// A cubic with flat tangents passes the middle at half its height.
		"cubic": {testChannel{1, "translation", "CUBICSPLINE", []float64{0, 1}, []float64{
			0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 8, 0, 0, 0, 0}}, []float64{1, 4, 0}},
	} {
		src := writeModel(func(doc *gltfedit.Document) {
			mesh := 0
			doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{quad(doc, 0.5)}}}
			doc.AddNode(gltfedit.Node{Mesh: &mesh, Translation: []float64{1, 0, 0}})
			// The clip replaces the whole matrix of the node.
			doc.AddNode(gltfedit.Node{Children: []int{0}, Matrix: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 50, 0, 0, 1}})
			addClip(doc, "move", tc.channel)
		})
		frame := BundleIR(scene.SceneIR{Models: []scene.ModelIR{{Src: src, Animation: "move"}}}, Options{Time: 0.5})
		if got := translation(frame.InstancedMeshes[0].Transforms); !near(got, tc.want) {
			t.Errorf("%s: the child stands at %v, want %v", name, got, tc.want)
		}
	}
}

func TestModelClipMorphWeights(t *testing.T) {
	src := writeModel(func(doc *gltfedit.Document) {
		p := quad(doc, 1)
		p.Targets = []map[string]int{
			{"POSITION": addVec3(doc, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1)},
			{"POSITION": addVec3(doc, 0, 0, 10, 0, 0, 10, 0, 0, 10, 0, 0, 10)},
		}
		doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{p}, Extras: []byte(`{"targetNames":["smile","jaw"]}`)}}
		mesh := 0
		doc.AddNode(gltfedit.Node{Mesh: &mesh})
		doc.AddNode(gltfedit.Node{Mesh: &mesh})
		addClip(doc, "talk", testChannel{0, "weights", "LINEAR", []float64{0, 1}, []float64{0, 0, 1, 0.4}})
	})
	frame := BundleIR(scene.SceneIR{Models: []scene.ModelIR{{Src: src, Animation: "talk", MorphWeights: map[string]float64{"smile": 3}}}}, Options{Time: 0.5})
	// The clip wins over the scene on its own node only.
	for i, want := range []float64{0.5 + 2, 3} {
		if got := frame.InstancedMeshes[i].Vertices.Positions[2]; math.Abs(got-want) > 1e-6 {
			t.Errorf("node %d moved by %v, want %v", i, got, want)
		}
	}
}

func TestModelClipKeepsTheFit(t *testing.T) {
	src := writeModel(func(doc *gltfedit.Document) {
		mesh := 0
		doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{quad(doc, 1)}}}
		doc.AddNode(gltfedit.Node{Mesh: &mesh})
		addClip(doc, "grow", testChannel{0, "scale", "LINEAR", []float64{0, 1}, []float64{1, 1, 1, 3, 3, 3}})
	})
	frame := BundleIR(scene.SceneIR{Models: []scene.ModelIR{{Src: src, Animation: "grow", Fit: "contain", Bounds: 1}}}, Options{Time: 0.5})
	if got := frame.InstancedMeshes[0].Transforms[0]; math.Abs(got-1) > 1e-6 {
		t.Errorf("scale %v, want the clip's 2 times the fit's 0.5", got)
	}
}

func TestModelBatchPosesEachInstance(t *testing.T) {
	src := slider()
	frame := BundleIR(scene.SceneIR{InstancedGLBMeshes: []scene.InstancedGLBMeshIR{{ID: "crowd", Src: src, Instances: []scene.MeshInstanceIR{
		{Animation: "slide", AnimationTime: 1},
		{Z: 1},
		{Z: 2, Animation: "slide", AnimationTime: 1},
		{Z: 3, Animation: "slide", AnimationTime: 9},
		{Z: 4, Animation: "slide", AnimationTime: 9, AnimationLoop: true},
		{Z: 5, Animation: "run"},
		{Z: 6, Animation: "run", AnimationTime: 1},
	}}}}, Options{Time: 100})
	want := map[string][]float64{
		"crowd/mesh-0-prim-0":        {2, 0, 0, 2, 0, 2},
		"crowd/pose-1/mesh-0-prim-0": {0, 7, 1},
		"crowd/pose-2/mesh-0-prim-0": {4, 0, 3},
		"crowd/pose-3/mesh-0-prim-0": {2, 0, 4},
		"crowd/pose-4/mesh-0-prim-0": {0, 7, 5},
		"crowd/pose-5/mesh-0-prim-0": {0, 7, 6},
	}
	if len(frame.InstancedMeshes) != len(want) {
		t.Fatalf("%d meshes, want %d", len(frame.InstancedMeshes), len(want))
	}
	for _, mesh := range frame.InstancedMeshes {
		var got []float64
		for m := 0; m < len(mesh.Transforms); m += 16 {
			got = append(got, translation(mesh.Transforms[m:m+16])...)
		}
		if !near(got, want[mesh.ID]) {
			t.Errorf("%s stands at %v, want %v", mesh.ID, got, want[mesh.ID])
		}
	}
	if len(frame.Diagnostics) != 1 {
		t.Errorf("one missing clip gives %+v", frame.Diagnostics)
	}
}

// TestModelClipMovesTheSkin checks a real rig in the picture and in its vertices.
func TestModelClipMovesTheSkin(t *testing.T) {
	at := func(time float64) (engine.RenderBundle, []byte) {
		ir := scene.SceneIR{Models: []scene.ModelIR{{Src: docsModels + "wind-frond.glb", Animation: "cycle", Fit: "contain", Bounds: 3}},
			Lights: []scene.LightIR{{Kind: "ambient", Color: "#ffffff", Intensity: 1}}}
		opts := Options{Width: 96, Height: 96, Time: time, Camera: &scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 5), FOV: 50}}
		result, err := RenderIR(ir, opts)
		if err != nil {
			t.Fatal(err)
		}
		return result.Bundle, result.Image.Pix
	}
	start, startPixels := at(0)
	quarter, quarterPixels := at(0.5)
	again, _ := at(2.5)
	if bytes.Equal(startPixels, quarterPixels) {
		t.Error("the picture does not change")
	}
	a, b, c := start.InstancedMeshes[0].Vertices.Positions, quarter.InstancedMeshes[0].Vertices.Positions, again.InstancedMeshes[0].Vertices.Positions
	if near(a, b) || !near(b, c) {
		t.Error("the clip does not move the skin, or does not repeat after two seconds")
	}
}
