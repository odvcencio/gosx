package preview

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/scene"
)

// gearRig is a square on the joint "hand", which stands one unit above the joint
// "root", with a rigid square "badge" one unit to the right of the hand. The clip
// of an animated rig keeps the hand in place. A morphed rig has the target "wide".
func gearRig(animated, morphed bool) string {
	return writeModel(func(doc *gltfedit.Document) {
		body, badge := quad(doc, 1), quad(doc, 1)
		body.Attributes["JOINTS_0"] = addFloats(doc, "VEC4", 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0)
		body.Attributes["WEIGHTS_0"] = addFloats(doc, "VEC4", 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0)
		body.Material = new(int)
		if morphed {
			body.Targets = []map[string]int{{"POSITION": addVec3(doc, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)}}
		}
		setSection(doc, "materials", `[{"pbrMetallicRoughness":{"baseColorFactor":[1,0,0,1]}}]`)
		doc.Meshes = []gltfedit.Mesh{{Name: "body", Primitives: []gltfedit.Primitive{body}, Extras: []byte(`{"targetNames":["wide"]}`)},
			{Name: "badge", Primitives: []gltfedit.Primitive{badge}}}
		doc.AddNode(gltfedit.Node{Mesh: pointer(0), Skin: pointer(0)})
		doc.AddNode(gltfedit.Node{Name: "root", Children: []int{2}})
		doc.AddNode(gltfedit.Node{Name: "hand", Children: []int{3}, Translation: []float64{0, 1, 0}})
		doc.AddNode(gltfedit.Node{Name: "badge", Mesh: pointer(1), Translation: []float64{1, 0, 0}})
		bind := addFloats(doc, "MAT4", append(identityMatrix(), 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1)...)
		doc.Skins = []gltfedit.Skin{{Joints: []int{1, 2}, InverseBindMatrices: &bind}}
		doc.MarkSkinsChanged()
		if animated {
			addClip(doc, "hold", testChannel{node: 2, path: "translation", times: []float64{0, 1}, values: []float64{0, 1, 0, 0, 1, 0}})
		}
	})
}

// gearFile holds the squares "hat", two units up, and "scarf".
func gearFile() string {
	return writeModel(func(doc *gltfedit.Document) {
		doc.Meshes = []gltfedit.Mesh{{Name: "hat", Primitives: []gltfedit.Primitive{quad(doc, 1)}}, {Name: "scarf", Primitives: []gltfedit.Primitive{quad(doc, 1)}}}
		doc.AddNode(gltfedit.Node{Mesh: pointer(0), Translation: []float64{0, 2, 0}})
		doc.AddNode(gltfedit.Node{Mesh: pointer(1)})
	})
}

func meshNamed(t *testing.T, frame engine.RenderBundle, id string) engine.RenderInstancedMesh {
	t.Helper()
	for _, mesh := range frame.InstancedMeshes {
		if mesh.ID == id {
			return mesh
		}
	}
	t.Fatalf("the frame has no mesh %q", id)
	return engine.RenderInstancedMesh{}
}

// TestJointScalesScaleWhatTheJointMoves: a joint scales its vertices and the nodes
// below it. The browser scales a rigid node only when a clip of the file can move it.
func TestJointScalesScaleWhatTheJointMoves(t *testing.T) {
	for _, animated := range []bool{false, true} {
		for _, tc := range []struct {
			scales map[string]float64
			corner []float64 // the upper right vertex of the body
			badge  []float64
			size   float64
		}{
			{nil, []float64{1, 1, 0}, []float64{1, 1, 0}, 1},
			// The body reaches from -1 to 1, and the hand stands at 1.
			{map[string]float64{"hand": 2}, []float64{2, 1, 0}, []float64{2, 1, 0}, 2},
			{map[string]float64{"root": 2}, []float64{2, 2, 0}, []float64{2, 2, 0}, 2},
			{map[string]float64{"hand": -1, "root": 0, "nobody": 3}, []float64{1, 1, 0}, []float64{1, 1, 0}, 1},
		} {
			frame := bundleModel(scene.ModelIR{ObjectIR: scene.ObjectIR{ID: "m"}, Src: gearRig(animated, false), JointScales: tc.scales})
			if got := meshNamed(t, frame, "m/body-prim-0").Vertices.Positions[6:9]; !near(got, tc.corner) {
				t.Errorf("animated %t, %v: the body reaches %v, want %v", animated, tc.scales, got, tc.corner)
			}
			badge, size := tc.badge, tc.size
			if !animated {
				badge, size = []float64{1, 1, 0}, 1
			}
			matrix := meshNamed(t, frame, "m/badge-prim-0").Transforms
			if !near(translation(matrix), badge) || !near(matrix[:1], []float64{size}) {
				t.Errorf("animated %t, %v: the badge has the matrix %v, want size %g at %v", animated, tc.scales, matrix, size, badge)
			}
			if len(frame.Diagnostics) != 0 {
				t.Errorf("%v is reported: %+v", tc.scales, frame.Diagnostics)
			}
		}
	}
}

// TestAttachmentsRideTheirJoint: gear follows the pose of its joint from where it
// stands in its own file.
func TestAttachmentsRideTheirJoint(t *testing.T) {
	gear := gearFile()
	model := func(attachments ...scene.AttachmentIR) scene.ModelIR {
		return scene.ModelIR{ObjectIR: scene.ObjectIR{ID: "m", X: 10, CastShadow: true, ReceiveShadow: true}, Src: gearRig(false, false),
			JointScales: map[string]float64{"hand": 2}, Attachments: attachments}
	}
	frame := bundleModel(model(scene.AttachmentIR{Name: "top", Src: gear, Joint: "hand", Mesh: "hat"}, scene.AttachmentIR{Name: "off", Src: gear, Joint: "hand", Hidden: true}))
	if len(frame.InstancedMeshes) != 3 || len(frame.Diagnostics) != 0 {
		t.Fatalf("%d meshes, want the body, the badge and the hat; diagnostics %+v", len(frame.InstancedMeshes), frame.Diagnostics)
	}
	// The hat is one unit above the hand, and the hand doubles that.
	hat := meshNamed(t, frame, "m/top/hat-prim-0")
	if !near(translation(hat.Transforms), []float64{10, 3, 0}) || !near(hat.Transforms[:1], []float64{2}) {
		t.Errorf("the hat has the matrix %v", hat.Transforms)
	}
	if hat.CastShadow || !hat.ReceiveShadow {
		t.Errorf("cast %t receive %t, want gear that only receives shadows", hat.CastShadow, hat.ReceiveShadow)
	}

	frame = bundleModel(model(scene.AttachmentIR{Name: "all", Src: gear, Joint: "root", Material: &scene.ObjectIR{ID: "all", Kind: "attachment", Color: "#00ff00"}}))
	scarf := meshNamed(t, frame, "m/all/scarf-prim-0")
	meshNamed(t, frame, "m/all/hat-prim-0")
	if got := frame.Materials[scarf.MaterialIndex].Color; got != "#00ff00" {
		t.Errorf("the scarf has the color %s of another material", got)
	}

	for _, tc := range []struct{ joint, src, code string }{
		{"foot", gear, "scene.preview.model_joint_missing"},
		// A node that no skin uses is not a joint.
		{"badge", gear, "scene.preview.model_joint_missing"},
		{"hand", "missing.glb", "scene.preview.unsupported_model"},
	} {
		frame = bundleModel(model(scene.AttachmentIR{Name: "top", Src: tc.src, Joint: tc.joint}))
		if len(frame.InstancedMeshes) != 2 || len(frame.Diagnostics) != 1 || frame.Diagnostics[0].Code != tc.code {
			t.Errorf("%s on %s: %d meshes, diagnostics %+v", tc.src, tc.joint, len(frame.InstancedMeshes), frame.Diagnostics)
		}
	}
}

// TestGearOfAMorphedBodyTakesItsMaterial: the browser draws the two as one mesh.
func TestGearOfAMorphedBodyTakesItsMaterial(t *testing.T) {
	gear, rig := gearFile(), gearRig(false, true)
	for _, morphs := range []map[string]float64{nil, {"wide": 1}} {
		frame := bundleModel(scene.ModelIR{ObjectIR: scene.ObjectIR{ID: "m", CastShadow: true}, Src: rig, MorphWeights: morphs,
			Attachments: []scene.AttachmentIR{{Name: "top", Src: gear, Joint: "hand", Mesh: "hat"}}})
		hat, body := meshNamed(t, frame, "m/top/hat-prim-0"), meshNamed(t, frame, "m/body-prim-0")
		joined := frame.Materials[hat.MaterialIndex].Color == frame.Materials[body.MaterialIndex].Color
		if want := morphs != nil; joined != want || hat.CastShadow != want {
			t.Errorf("morph weights %v: the hat shares the material: %t, casts: %t, want both %t", morphs, joined, hat.CastShadow, want)
		}
		if !strings.HasPrefix(frame.Materials[body.MaterialIndex].Color, "#ff") {
			t.Errorf("the body has the color %s", frame.Materials[body.MaterialIndex].Color)
		}
	}
}

// TestJointScalesScaleMorphedNodes: the browser poses a rigid mesh again when it
// keeps the morph targets, so there the joint scale counts without a clip.
func TestJointScalesScaleMorphedNodes(t *testing.T) {
	src := writeModel(func(doc *gltfedit.Document) {
		face := quad(doc, 1)
		face.Targets = []map[string]int{{"POSITION": addVec3(doc, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)}}
		doc.Meshes = []gltfedit.Mesh{{Name: "face", Primitives: []gltfedit.Primitive{face}, Extras: []byte(`{"targetNames":["wide"]}`)}}
		doc.AddNode(gltfedit.Node{Name: "head", Children: []int{1}, Translation: []float64{0, 1, 0}})
		doc.AddNode(gltfedit.Node{Mesh: pointer(0), Translation: []float64{1, 0, 0}})
	})
	for _, tc := range []struct {
		morphs map[string]float64
		place  []float64
		size   float64
	}{{nil, []float64{1, 1, 0}, 1}, {map[string]float64{"wide": 1}, []float64{2, 1, 0}, 2}} {
		frame := bundleModel(scene.ModelIR{ObjectIR: scene.ObjectIR{ID: "m"}, Src: src, MorphWeights: tc.morphs, JointScales: map[string]float64{"head": 2}})
		if matrix := meshNamed(t, frame, "m/face-prim-0").Transforms; !near(translation(matrix), tc.place) || !near(matrix[:1], []float64{tc.size}) {
			t.Errorf("morph weights %v: the face has the matrix %v, want size %g at %v", tc.morphs, matrix, tc.size, tc.place)
		}
	}
}
