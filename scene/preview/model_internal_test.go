package preview

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

const docsModels = "../../examples/gosx-docs/public/models/scene3d-bench/"

// modelDir holds the files that writeModel makes.
var modelDir string

func TestMain(m *testing.M) {
	var err error
	if modelDir, err = os.MkdirTemp("", "gosx-models-"); err != nil {
		panic(err)
	}
	code := m.Run()
	_ = os.RemoveAll(modelDir)
	os.Exit(code)
}

// writeModel writes a GLB whose scene holds every node that fill adds, or one
// node with mesh 0 when it adds none, and returns the name of the file.
func writeModel(fill func(*gltfedit.Document)) string {
	doc := gltfedit.New("test")
	fill(doc)
	if len(doc.Nodes) == 0 {
		mesh := 0
		doc.AddNode(gltfedit.Node{Mesh: &mesh})
	}
	child := map[int]bool{}
	for _, node := range doc.Nodes {
		for _, index := range node.Children {
			child[index] = true
		}
	}
	var roots []int
	for index := range doc.Nodes {
		if !child[index] {
			roots = append(roots, index)
		}
	}
	doc.Scenes = []gltfedit.Scene{{Nodes: roots}}
	doc.MarkScenesChanged()
	data, err := doc.WriteGLB()
	if err != nil {
		panic(err)
	}
	file, err := os.CreateTemp(modelDir, "*.glb")
	if err != nil {
		panic(err)
	}
	defer file.Close()
	if _, err := file.Write(data); err != nil {
		panic(err)
	}
	return file.Name()
}

func addFloats(doc *gltfedit.Document, kind string, values ...float64) int {
	index, err := doc.AddAccessor(values, kind, gltfedit.ComponentFloat, false, 0)
	if err != nil {
		panic(err)
	}
	return index
}

func addVec3(doc *gltfedit.Document, values ...float64) int { return addFloats(doc, "VEC3", values...) }

// quad is a square of the given half size that faces +Z, as two triangles.
func quad(doc *gltfedit.Document, half float64) gltfedit.Primitive {
	indices, err := doc.AddAccessorInts([]int32{0, 1, 2, 0, 2, 3}, "SCALAR", gltfedit.ComponentUnsignedShort, false, 0)
	if err != nil {
		panic(err)
	}
	return gltfedit.Primitive{Indices: &indices, Attributes: map[string]int{
		"POSITION":   addVec3(doc, -half, -half, 0, half, -half, 0, half, half, 0, -half, half, 0),
		"NORMAL":     addVec3(doc, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1),
		"TEXCOORD_0": addFloats(doc, "VEC2", 0, 1, 1, 1, 1, 0, 0, 0),
	}}
}

func setSection(doc *gltfedit.Document, name, value string) {
	if err := doc.SetSection(name, json.RawMessage(value)); err != nil {
		panic(err)
	}
}

func bundleModel(model scene.ModelIR) engine.RenderBundle {
	return BundleIR(scene.SceneIR{Models: []scene.ModelIR{model}}, Options{})
}

func near(got, want []float64) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if math.Abs(got[i]-want[i]) > 1e-5 {
			return false
		}
	}
	return true
}

func translation(matrix []float64) []float64 { return matrix[12:15] }

func TestModelPlacesNodesAndSharesGeometry(t *testing.T) {
	src := writeModel(func(doc *gltfedit.Document) {
		doc.Meshes = []gltfedit.Mesh{{Name: "leaf", Primitives: []gltfedit.Primitive{quad(doc, 0.5)}}}
		mesh, turn := 0, math.Sqrt2/2
		doc.AddNode(gltfedit.Node{Mesh: &mesh, Translation: []float64{1, 0, 0}})
		doc.AddNode(gltfedit.Node{Children: []int{0}, Rotation: []float64{0, 0, turn, turn}, Scale: []float64{2, 2, 2}})
		doc.AddNode(gltfedit.Node{Mesh: &mesh, Matrix: []float64{1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 5, 1}})
	})
	frame := bundleModel(scene.ModelIR{ObjectIR: scene.ObjectIR{ID: "tree", X: 10, CastShadow: true, StaticShadow: true}, Src: src, ScaleY: 3})
	if len(frame.InstancedMeshes) != 2 || len(frame.Diagnostics) != 0 {
		t.Fatalf("%d meshes, diagnostics %+v", len(frame.InstancedMeshes), frame.Diagnostics)
	}
	first, second := frame.InstancedMeshes[0], frame.InstancedMeshes[1]
	if first.ID != "tree/leaf-prim-0-n0" || second.ID != "tree/leaf-prim-0-n2" {
		t.Errorf("IDs %q and %q", first.ID, second.ID)
	}
	// The parent turns +X to +Y and doubles it. The model scales Y by three.
	if got := translation(first.Transforms); !near(got, []float64{10, 6, 0}) {
		t.Errorf("the child stands at %v", got)
	}
	if got := translation(second.Transforms); !near(got, []float64{10, 0, 5}) {
		t.Errorf("the second root stands at %v", got)
	}
	if &first.Vertices.Positions[0] != &second.Vertices.Positions[0] {
		t.Error("two nodes with one mesh do not share its vertices")
	}
	if !first.CastShadow || !first.StaticShadow || first.ReceiveShadow {
		t.Error("the parts do not take the shadow settings of the model")
	}
}

func TestModelMaterials(t *testing.T) {
	src := writeModel(func(doc *gltfedit.Document) {
		index := []int{0, 1, 2}
		primitives := []gltfedit.Primitive{quad(doc, 1), quad(doc, 1), quad(doc, 1), quad(doc, 1)}
		for i := range index {
			primitives[i].Material = &index[i]
		}
		doc.Meshes = []gltfedit.Mesh{{Primitives: primitives}}
		setSection(doc, "materials", `[
			{"pbrMetallicRoughness":{"baseColorFactor":[0.5,0,1,0.25],"metallicFactor":0.3,"roughnessFactor":0},"alphaMode":"BLEND","doubleSided":true,
			 "emissiveFactor":[1,0.5,0],"extensions":{"KHR_materials_emissive_strength":{"emissiveStrength":3},"KHR_materials_ior":{"ior":1.8}}},
			{"pbrMetallicRoughness":{"baseColorFactor":[1,1,1,0.25]},"alphaMode":"MASK","alphaCutoff":0.2,"extensions":{"KHR_materials_unlit":{}}},
			{"pbrMetallicRoughness":{"baseColorFactor":[1,1,1,0.25]}}]`)
	})
	materials := func(model scene.ModelIR) []engine.RenderMaterial {
		model.Src = src
		frame := bundleModel(model)
		if len(frame.InstancedMeshes) != 4 {
			t.Fatalf("%d meshes, diagnostics %+v", len(frame.InstancedMeshes), frame.Diagnostics)
		}
		out := make([]engine.RenderMaterial, 4)
		for i, mesh := range frame.InstancedMeshes {
			out[i] = frame.Materials[mesh.MaterialIndex]
		}
		return out
	}
	got := materials(scene.ModelIR{})
	blend, mask, opaque, unset := got[0], got[1], got[2], got[3]
	if blend.Color != "#bc00ff" || blend.Opacity != 0.25 || blend.RenderPass != "alpha" || !blend.DoubleSided ||
		blend.Metalness != 0.3 || blend.Roughness != smallestRoughness || blend.Emissive != 3 ||
		*blend.EmissiveColor != [3]float64{1, 0.5, 0} || *blend.IOR != 1.8 {
		t.Errorf("blended material %+v", blend)
	}
	if mask.Kind != "flat" || mask.AlphaCutoff != 0.2 || mask.Opacity != 0.25 || mask.RenderPass != "opaque" {
		t.Errorf("masked material %+v", mask)
	}
	if opaque.Opacity != 1 || opaque.Metalness != 1 || opaque.Roughness != 1 || opaque.DoubleSided {
		t.Errorf("opaque material %+v", opaque)
	}
	if unset.Color != "#cccccc" || unset.Metalness != 1 || unset.Roughness != 1 {
		t.Errorf("a primitive without a material got %+v", unset)
	}
	for _, m := range materials(scene.ModelIR{ObjectIR: scene.ObjectIR{Color: "#ff0000", Roughness: 0.7}}) {
		if m.Color != "#ff0000" || m.Roughness != 0.7 {
			t.Errorf("the material of the model does not win: %+v", m)
		}
	}
	if got := materials(scene.ModelIR{ObjectIR: scene.ObjectIR{Color: "#ff0000"}})[0]; got.Metalness != 0.3 {
		t.Errorf("a field that the model leaves out changed: %+v", got)
	}
}

func TestModelFit(t *testing.T) {
	// The file spans 2 by 4 around (3, 4, 0).
	src := writeModel(func(doc *gltfedit.Document) {
		doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{{Attributes: map[string]int{"POSITION": addVec3(doc, 2, 2, 0, 4, 2, 0, 4, 6, 0)}}}}}
	})
	for _, tc := range []struct {
		fit, align string
		scale      float64
		at         []float64
	}{
		{"", "", 1, []float64{1, 0, 0}},
		{"contain", "none", 0.5, []float64{1, 0, 0}},
		{"bounds", "", 0.5, []float64{-0.5, -2, 0}},
		{"contain", "center-bottom", 0.5, []float64{-0.5, -1, 0}},
		{"contain", "center-min-y", 0.5, []float64{-0.5, -3, 0}},
	} {
		frame := bundleModel(scene.ModelIR{ObjectIR: scene.ObjectIR{X: 1}, Src: src, Bounds: 2, Fit: tc.fit, FitAlign: tc.align})
		matrix := frame.InstancedMeshes[0].Transforms
		if math.Abs(matrix[0]-tc.scale) > 1e-9 || !near(translation(matrix), tc.at) {
			t.Errorf("fit %q align %q: scale %v at %v, want %v at %v", tc.fit, tc.align, matrix[0], translation(matrix), tc.scale, tc.at)
		}
	}
}

func TestModelSkinStandsInItsRestPose(t *testing.T) {
	src := writeModel(func(doc *gltfedit.Document) {
		p := quad(doc, 1)
		joints, err := doc.AddAccessorInts([]int32{0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0}, "VEC4", gltfedit.ComponentUnsignedByte, false, 0)
		if err != nil {
			t.Fatal(err)
		}
		p.Attributes["JOINTS_0"] = joints
		p.Attributes["WEIGHTS_0"] = addFloats(doc, "VEC4", 1, 0, 0, 0, 0.5, 0.5, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0)
		doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{p}}}
		bind := addFloats(doc, "MAT4", append(identityMatrix(), 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1)...)
		mesh, skin := 0, 0
		// The place of the skinned node itself does not count.
		doc.AddNode(gltfedit.Node{Mesh: &mesh, Skin: &skin, Translation: []float64{100, 0, 0}})
		doc.AddNode(gltfedit.Node{Children: []int{2}})
		doc.AddNode(gltfedit.Node{Translation: []float64{0, 3, 0}})
		doc.Skins = []gltfedit.Skin{{Joints: []int{1, 2}, InverseBindMatrices: &bind}}
		doc.MarkSkinsChanged()
	})
	mesh := bundleModel(scene.ModelIR{Src: src}).InstancedMeshes[0]
	// Joint 1 lifts its vertices by 3-1. The second vertex follows it by half.
	if want := []float64{-1, -1, 0, 1, 0, 0, 1, 3, 0, -1, 3, 0}; !near(mesh.Vertices.Positions, want) {
		t.Errorf("positions %v, want %v", mesh.Vertices.Positions, want)
	}
	if !near(mesh.Transforms, identityMatrix()) {
		t.Errorf("transform %v", mesh.Transforms)
	}
}

// skinnedQuad is a square whose vertices all follow one joint.
func skinnedQuad(joint float64, scale []float64, indexed bool) string {
	return writeModel(func(doc *gltfedit.Document) {
		p := quad(doc, 0.5)
		if !indexed {
			p.Indices = nil
			p.Attributes = map[string]int{"POSITION": addVec3(doc, -0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0)}
		}
		var joints, weights []float64
		for range 6 {
			joints, weights = append(joints, joint, 0, 0, 0), append(weights, 1, 0, 0, 0)
		}
		if indexed {
			joints, weights = joints[:16], weights[:16]
		}
		p.Attributes["JOINTS_0"], p.Attributes["WEIGHTS_0"] = addFloats(doc, "VEC4", joints...), addFloats(doc, "VEC4", weights...)
		doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{p}}}
		mesh, skin := 0, 0
		doc.AddNode(gltfedit.Node{Mesh: &mesh, Skin: &skin})
		doc.AddNode(gltfedit.Node{Scale: scale})
		doc.Skins = []gltfedit.Skin{{Joints: []int{1}}}
		doc.MarkSkinsChanged()
	})
}

// TestModelSkinUnderAMirroredJointKeepsItsFront: the mirrored square covers the
// same pixels, so it must draw them. Back faces of its material do not show.
func TestModelSkinUnderAMirroredJointKeepsItsFront(t *testing.T) {
	covered := func(scale []float64, indexed bool) int {
		t.Helper()
		opts := Options{Width: 64, Height: 64, Background: "#000000", Camera: &scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 2), FOV: 50}}
		ir := scene.SceneIR{Models: []scene.ModelIR{{Src: skinnedQuad(0, scale, indexed)}}, Environment: scene.EnvironmentIR{AmbientIntensity: 1}}
		result, err := renderBundle(BundleIR(ir, opts), opts)
		if err != nil {
			t.Fatal(err)
		}
		count := 0
		for i := 0; i < len(result.Image.Pix); i += 4 {
			if int(result.Image.Pix[i])+int(result.Image.Pix[i+1])+int(result.Image.Pix[i+2]) > 40 {
				count++
			}
		}
		return count
	}
	for _, indexed := range []bool{true, false} {
		plain, mirrored := covered(nil, indexed), covered([]float64{-1, 1, 1}, indexed)
		if plain == 0 || mirrored != plain {
			t.Errorf("indexed %t: the mirrored square covers %d pixels, want %d", indexed, mirrored, plain)
		}
	}
}

func TestModelWithAJointOutsideItsSkinIsReported(t *testing.T) {
	for _, joint := range []float64{-1, 1, 1e30} {
		frame := bundleModel(scene.ModelIR{Src: skinnedQuad(joint, nil, true)})
		if len(frame.InstancedMeshes) != 0 || len(frame.Diagnostics) == 0 {
			t.Errorf("joint %g: %d meshes, diagnostics %+v", joint, len(frame.InstancedMeshes), frame.Diagnostics)
		}
	}
}

func TestModelMorphWeights(t *testing.T) {
	src := writeModel(func(doc *gltfedit.Document) {
		p := quad(doc, 1)
		p.Targets = []map[string]int{
			{"POSITION": addVec3(doc, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1)},
			{"POSITION": addVec3(doc, 0, 0, 10, 0, 0, 10, 0, 0, 10, 0, 0, 10)},
		}
		doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{p}, Weights: []float64{0.5, 0}, Extras: json.RawMessage(`{"targetNames":["smile","jaw"]}`)}}
		mesh := 0
		doc.AddNode(gltfedit.Node{Mesh: &mesh})
		doc.AddNode(gltfedit.Node{Mesh: &mesh, Weights: []float64{0, 0.2}})
	})
	for _, tc := range []struct {
		weights map[string]float64
		want    [2]float64
	}{{nil, [2]float64{0.5, 2}}, {map[string]float64{"smile": 1, "unknown": 5}, [2]float64{1, 3}}} {
		frame := bundleModel(scene.ModelIR{Src: src, MorphWeights: tc.weights})
		for i, want := range tc.want {
			if got := frame.InstancedMeshes[i].Vertices.Positions[2]; math.Abs(got-want) > 1e-6 {
				t.Errorf("weights %v: node %d moved by %v, want %v", tc.weights, i, got, want)
			}
		}
	}
}

func TestModelStripsFansAndMissingNormals(t *testing.T) {
	for mode, want := range map[int][]uint32{5: {0, 1, 2, 3, 2, 1}, 6: {0, 1, 2, 0, 2, 3}} {
		if got := triangleIndices(mode, nil, 4); fmt.Sprint(got) != fmt.Sprint(want) {
			t.Errorf("mode %d: %v, want %v", mode, got, want)
		}
	}
	src := writeModel(func(doc *gltfedit.Document) {
		p := quad(doc, 1)
		delete(p.Attributes, "NORMAL")
		doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{p}}}
	})
	vertices := bundleModel(scene.ModelIR{Src: src}).InstancedMeshes[0].Vertices
	if len(vertices.Positions) != 18 || len(vertices.UVs) != 12 || !near(vertices.Normals[:6], []float64{0, 0, 1, 0, 0, 1}) {
		t.Errorf("vertices without normals became %+v", vertices)
	}
}

// TestModelDrawsItsTexture covers an embedded image, a UV transform and the
// picture as a whole.
func TestModelDrawsItsTexture(t *testing.T) {
	src := writeModel(func(doc *gltfedit.Document) {
		p, material := quad(doc, 2), 0
		p.Material = &material
		doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{p}}}
		// Red on the left half, green on the right half.
		img := image.NewRGBA(image.Rect(0, 0, 64, 64))
		for i := range 64 * 64 {
			img.Set(i%64, i/64, color.RGBA{R: 255, A: 255})
			if i%64 >= 32 {
				img.Set(i%64, i/64, color.RGBA{G: 255, A: 255})
			}
		}
		var data bytes.Buffer
		if err := png.Encode(&data, img); err != nil {
			t.Fatal(err)
		}
		view := doc.AddBufferView(data.Bytes(), 0)
		setSection(doc, "images", fmt.Sprintf(`[{"mimeType":"image/png","bufferView":%d}]`, view))
		setSection(doc, "textures", `[{"source":0}]`)
		// The shift swaps the halves.
		setSection(doc, "materials", `[{"pbrMetallicRoughness":{"baseColorTexture":{"index":0,"extensions":{"KHR_texture_transform":{"offset":[0.5,0]}}}},
			"extensions":{"KHR_materials_unlit":{}}}]`)
	})
	result, err := RenderIR(scene.SceneIR{Models: []scene.ModelIR{{Src: src}}}, Options{Width: 40, Height: 40,
		Camera: &scene.PerspectiveCamera{Position: scene.Vec3(0, 0, 4), FOV: 50}})
	if err != nil {
		t.Fatal(err)
	}
	left, right := result.Image.RGBAAt(12, 20), result.Image.RGBAAt(28, 20)
	if left.G < 200 || left.R > 60 || right.R < 200 || right.G > 60 {
		t.Errorf("left %v and right %v, want green and red", left, right)
	}
	if len(result.Bundle.Diagnostics) != 0 {
		t.Errorf("diagnostics %+v", result.Bundle.Diagnostics)
	}
}

// TestCompressedModelDrawsTheSamePicture compares a file with its
// EXT_meshopt_compression copy.
func TestCompressedModelDrawsTheSamePicture(t *testing.T) {
	const dir = "../../client/js/testdata/blender-meshopt/"
	draw := func(name string) *Result {
		return renderProbe(t, scene.SceneIR{Models: []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "m"}, Src: dir + name, Fit: "contain", Bounds: 3}},
			Environment: scene.EnvironmentIR{AmbientColor: "#ffffff", AmbientIntensity: 1}})
	}
	plain, packed := draw("plain.glb"), draw("packed.glb")
	if len(plain.Bundle.InstancedMeshes) == 0 || len(plain.Bundle.InstancedMeshes) != len(packed.Bundle.InstancedMeshes) {
		t.Fatalf("%d and %d meshes, diagnostics %+v", len(plain.Bundle.InstancedMeshes), len(packed.Bundle.InstancedMeshes), packed.Bundle.Diagnostics)
	}
	// Quantized positions may move an edge by a pixel.
	different, drawn := 0, 0
	for i := 0; i < len(plain.Image.Pix); i += 4 {
		if plain.Image.Pix[i] != plain.Image.Pix[0] {
			drawn++
		}
		if d := int(plain.Image.Pix[i]) - int(packed.Image.Pix[i]); d < -12 || d > 12 {
			different++
		}
	}
	if drawn < 50 || different > drawn/20 {
		t.Errorf("%d of %d drawn pixels differ", different, drawn)
	}
}

func TestInstancedModels(t *testing.T) {
	src := writeModel(func(doc *gltfedit.Document) {
		doc.Meshes = []gltfedit.Mesh{{Name: "leaf", Primitives: []gltfedit.Primitive{quad(doc, 0.5)}}}
		mesh := 0
		doc.AddNode(gltfedit.Node{Mesh: &mesh, Translation: []float64{0, 1, 0}})
		copies := gltfedit.Node{Mesh: &mesh}
		if err := gltfedit.SetInstanceAttributes(&copies, map[string]int{"TRANSLATION": addVec3(doc, 2, 0, 0, 4, 0, 0)}); err != nil {
			t.Fatal(err)
		}
		doc.AddNode(copies)
	})
	frame := bundleModel(scene.ModelIR{ObjectIR: scene.ObjectIR{ID: "m", Z: 3}, Src: src})
	if len(frame.InstancedMeshes) != 2 {
		t.Fatalf("%d meshes, diagnostics %+v", len(frame.InstancedMeshes), frame.Diagnostics)
	}
	copies := frame.InstancedMeshes[1]
	if copies.InstanceCount != 2 || !near(translation(copies.Transforms), []float64{2, 0, 3}) || !near(translation(copies.Transforms[16:]), []float64{4, 0, 3}) {
		t.Errorf("EXT_mesh_gpu_instancing gave %+v", copies)
	}

	frame = BundleIR(scene.SceneIR{
		InstancedGLBMeshes: []scene.InstancedGLBMeshIR{{ID: "crowd", Src: src, Color: "#00ff00", CastShadow: true, Palette: []string{"#ff0000"},
			Instances: []scene.MeshInstanceIR{{X: 10}, {X: 20, ScaleX: 2, Tint: 1}}}},
	}, Options{})
	if len(frame.InstancedMeshes) != 2 || len(frame.Diagnostics) != 0 {
		t.Fatalf("%d meshes, diagnostics %+v", len(frame.InstancedMeshes), frame.Diagnostics)
	}
	single, double := frame.InstancedMeshes[0], frame.InstancedMeshes[1]
	if single.ID != "crowd/leaf-prim-0-n0" || single.InstanceCount != 2 || !single.CastShadow ||
		!near(translation(single.Transforms[16:]), []float64{20, 1, 0}) || !near(single.Colors, []float64{1, 1, 1, 1, 1, 0, 0, 1}) {
		t.Errorf("batch %+v", single)
	}
	if double.InstanceCount != 4 || !near(translation(double.Transforms[48:]), []float64{28, 0, 0}) {
		t.Errorf("batch of instances %+v", double)
	}
	if color := frame.Materials[single.MaterialIndex].Color; color != "#00ff00" {
		t.Errorf("the batch material does not win: %s", color)
	}
}

func TestModelLights(t *testing.T) {
	src := writeModel(func(doc *gltfedit.Document) {
		setSection(doc, "extensions", `{"KHR_lights_punctual":{"lights":[
			{"type":"spot","name":"lamp","color":[1,0.5,0],"intensity":683,"range":7,"spot":{"innerConeAngle":0.2,"outerConeAngle":0.4}}]}}`)
		turn := math.Sqrt2 / 2 // A turn around X points -Z down.
		doc.AddNode(gltfedit.Node{Translation: []float64{0, 5, 0}, Rotation: []float64{-turn, 0, 0, turn}, Extensions: json.RawMessage(`{"KHR_lights_punctual":{"light":0}}`)})
	})
	frame := bundleModel(scene.ModelIR{ObjectIR: scene.ObjectIR{ID: "m", X: 2}, Src: src, ScaleX: 2, ScaleY: 2, ScaleZ: 2})
	if len(frame.Lights) != 1 {
		t.Fatalf("%d lights, diagnostics %+v", len(frame.Lights), frame.Diagnostics)
	}
	light := frame.Lights[0]
	if light.ID != "m/gltf-light-lamp-n0" || light.Kind != "spot" || light.Color != "#ff8000" || math.Abs(light.Intensity-1) > 1e-9 || light.Range != 7 ||
		!near([]float64{light.X, light.Y, light.Z, light.DirectionX, light.DirectionY, light.DirectionZ, light.Angle, light.Penumbra}, []float64{2, 10, 0, 0, -1, 0, 0.4, 0.5}) {
		t.Errorf("light %+v", light)
	}
}

// TestModelFilesThatCannotLoadAreReported also covers the limits on where a
// file may lie.
func TestModelFilesThatCannotLoadAreReported(t *testing.T) {
	inside := t.TempDir()
	outside := writeModel(func(doc *gltfedit.Document) {
		doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{quad(doc, 1)}}}
	})
	broken := filepath.Join(inside, "broken.glb")
	if err := os.WriteFile(broken, []byte("glTF, but not really"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		src, want string
		roots     []string
	}{
		{"", "only .glb and .gltf", nil},
		{"/robot.gosx3d.json", "only .glb and .gltf", nil},
		{"https://example.com/a.glb", "local files only", nil},
		{"/no/such/model.glb", "no such file", nil},
		{"/no/such/model.glb", "no asset root", []string{inside}},
		{outside, "no asset root", []string{inside}},
		{"/broken.glb", "gltfedit", []string{inside}},
	} {
		frame := BundleIR(scene.SceneIR{Models: []scene.ModelIR{{ObjectIR: scene.ObjectIR{ID: "m"}, Src: tc.src}},
			InstancedGLBMeshes: []scene.InstancedGLBMeshIR{{ID: "batch", Src: tc.src}}}, Options{AssetRoots: tc.roots})
		if len(frame.InstancedMeshes) != 0 || len(frame.Diagnostics) != 2 {
			t.Errorf("%q: %d meshes, diagnostics %+v", tc.src, len(frame.InstancedMeshes), frame.Diagnostics)
			continue
		}
		for i, code := range []string{"scene.preview.unsupported_model", "scene.preview.unsupported_instanced-model"} {
			if d := frame.Diagnostics[i]; d.Code != code || !strings.Contains(d.Message, tc.want) {
				t.Errorf("%q: diagnostic %+v, want %s with %q", tc.src, d, code, tc.want)
			}
		}
	}
	// The same file loads when a root holds it.
	if frame := BundleIR(scene.SceneIR{Models: []scene.ModelIR{{Src: "/" + filepath.Base(outside)}}}, Options{AssetRoots: []string{modelDir}}); len(frame.InstancedMeshes) != 1 {
		t.Errorf("the model did not load from its root: %+v", frame.Diagnostics)
	}
}

func TestModelIRKeepsTheCallersRecords(t *testing.T) {
	src := writeModel(func(doc *gltfedit.Document) {
		doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{quad(doc, 1)}}}
	})
	objects := make([]scene.ObjectIR, 1, 8)
	objects[0] = scene.ObjectIR{ID: "box", Kind: "box", Width: 1, Height: 1, Depth: 1}
	BundleIR(scene.SceneIR{Objects: objects, Models: []scene.ModelIR{{Src: src}}}, Options{})
	if objects[:2][1].ID != "" {
		t.Error("loading a model wrote into the caller's object list")
	}
}

// TestModelBrushedMetalKeepsItsStrength turns a brushed material in the file.
// The rotation turns the highlight and leaves its strength alone.
func TestModelBrushedMetalKeepsItsStrength(t *testing.T) {
	for _, turn := range []float64{0, math.Pi / 4, math.Pi / 2, 3} {
		frame := bundleModel(scene.ModelIR{Src: writeModel(func(doc *gltfedit.Document) {
			index, primitive := 0, quad(doc, 1)
			primitive.Material = &index
			doc.Meshes = []gltfedit.Mesh{{Primitives: []gltfedit.Primitive{primitive}}}
			setSection(doc, "materials", fmt.Sprintf(`[{"extensions":{"KHR_materials_anisotropy":{"anisotropyStrength":0.8,"anisotropyRotation":%g}}}]`, turn))
		})})
		if m := frame.Materials[frame.InstancedMeshes[0].MaterialIndex]; m.Anisotropy != 0.8 || m.AnisotropyRotation != turn {
			t.Errorf("turned by %g: strength %g, rotation %g", turn, m.Anisotropy, m.AnisotropyRotation)
		}
	}
}
