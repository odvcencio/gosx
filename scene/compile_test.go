package scene

import (
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

func TestCompileCyclicGroupPointer(t *testing.T) {
	group := &Group{ID: "loop"}
	group.Children = []Node{group}
	_, err := Compile(Props{Graph: NewGraph(group)})
	if err == nil {
		t.Fatal("cyclic group compiled without error")
	}
	if !strings.Contains(err.Error(), "cycle") || !strings.Contains(err.Error(), "nodes[0]") {
		t.Fatalf("cycle error = %q, want cycle wording with authored path", err)
	}
}

func TestCompileCyclicMeshPointer(t *testing.T) {
	mesh := &Mesh{ID: "self"}
	mesh.Children = []Node{mesh}
	_, err := Compile(Props{Graph: NewGraph(mesh)})
	if err == nil || !strings.Contains(err.Error(), "cycle") {
		t.Fatalf("cyclic mesh error = %v, want cycle error", err)
	}
}

func TestCompileSharedAcyclicSubtree(t *testing.T) {
	shared := &Group{Children: []Node{Mesh{Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}}}}
	props := Props{Graph: NewGraph(Group{Children: []Node{shared}}, shared)}
	compiled, err := Compile(props)
	if err != nil {
		t.Fatal(err)
	}
	if len(compiled.IR.Objects) != 2 {
		t.Fatalf("objects = %d, want the shared mesh lowered twice", len(compiled.IR.Objects))
	}
}

func TestCompileDuplicateIDs(t *testing.T) {
	props := Props{Graph: NewGraph(
		Mesh{ID: "hero", Geometry: BoxGeometry{}},
		Group{Children: []Node{Mesh{ID: "hero", Geometry: BoxGeometry{}}}},
	)}
	_, err := Compile(props)
	if err == nil {
		t.Fatal("duplicate IDs compiled without error")
	}
	for _, want := range []string{"duplicate", `"hero"`, "nodes[0]", "nodes[1].children[0]"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("duplicate error = %q, want substring %q", err, want)
		}
	}
}

func TestCompileRejectsNonFiniteCoordinates(t *testing.T) {
	for name, props := range map[string]Props{
		"NaN position": {Graph: NewGraph(Mesh{ID: "m", Geometry: BoxGeometry{}, Position: Vec3(math.NaN(), 0, 0)})},
		"Inf rotation": {Graph: NewGraph(Group{Rotation: Rotate(math.Inf(1), 0, 0), Children: []Node{Mesh{Geometry: BoxGeometry{}}}})},
		"NaN geometry": {Graph: NewGraph(Mesh{ID: "m", Geometry: BoxGeometry{Width: math.NaN()}})},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := Compile(props)
			if err == nil || !strings.Contains(err.Error(), "finite") {
				t.Fatalf("error = %v, want a finite-number error with path", err)
			}
		})
	}
}

func TestCompileRejectsMalformedUniforms(t *testing.T) {
	for name, uniforms := range map[string]map[string]any{
		"NaN uniform":       {"glow": math.NaN()},
		"unsupported value": {"callback": func() {}},
	} {
		t.Run(name, func(t *testing.T) {
			props := Props{Graph: NewGraph(Mesh{
				ID:       "m",
				Geometry: BoxGeometry{},
				Material: &CustomMaterial{Uniforms: uniforms},
			})}
			_, err := Compile(props)
			if err == nil {
				t.Fatal("malformed uniforms compiled without error")
			}
			if !strings.Contains(err.Error(), "Uniforms") {
				t.Fatalf("error = %q, want the Uniforms path named", err)
			}
		})
	}
}

func TestCompileRejectsExcessiveDepth(t *testing.T) {
	var node Node = Mesh{Geometry: BoxGeometry{}}
	for i := 0; i < MaxSceneGraphDepth+10; i++ {
		node = Group{Children: []Node{node}}
	}
	_, err := Compile(Props{Graph: NewGraph(node)})
	if err == nil || !strings.Contains(err.Error(), "depth") {
		t.Fatalf("error = %v, want a depth error", err)
	}
}

func TestCompileRejectsUnresolvedReferences(t *testing.T) {
	t.Run("label target", func(t *testing.T) {
		props := Props{Graph: NewGraph(
			Mesh{ID: "hero", Geometry: BoxGeometry{}},
			Label{ID: "caption", Target: "missing", Text: "hi"},
		)}
		_, err := Compile(props)
		if err == nil || !strings.Contains(err.Error(), "unresolved") || !strings.Contains(err.Error(), `"missing"`) {
			t.Fatalf("error = %v, want unresolved reference naming the target", err)
		}
	})
	t.Run("animation channel target index", func(t *testing.T) {
		props := Props{Graph: NewGraph(
			Mesh{ID: "hero", Geometry: BoxGeometry{}},
			AnimationClip{Name: "swing", Channels: []AnimationChannel{{TargetNode: 9, Property: "translation", Times: []float64{0}, Values: []float64{0, 0, 0}}}},
		)}
		_, err := Compile(props)
		if err == nil || !strings.Contains(err.Error(), "unresolved") {
			t.Fatalf("error = %v, want unresolved animation target", err)
		}
	})
}

func TestCompileValidSceneAndVisitor(t *testing.T) {
	props := Props{Graph: NewGraph(
		Group{
			ID:       "cluster",
			Position: Vec3(1, 2, 3),
			Children: []Node{
				Mesh{ID: "hero", Geometry: BoxGeometry{}, Position: Vec3(0, 1, 0)},
				Label{ID: "caption", Target: "hero", Text: "hi"},
			},
		},
	)}
	compiled, err := Compile(props)
	if err != nil {
		t.Fatal(err)
	}
	if len(compiled.IR.Objects) != 1 || compiled.IR.Objects[0].ID != "hero" {
		t.Fatalf("compiled objects = %+v, want one hero object", compiled.IR.Objects)
	}

	var visits []GraphVisit
	err = WalkGraph(props.Graph.Nodes, func(visit GraphVisit) error {
		visits = append(visits, visit)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(visits) != 3 {
		t.Fatalf("visits = %d, want group, mesh, label", len(visits))
	}
	if visits[1].Path != "nodes[0].children[0]" || visits[1].Depth != 1 {
		t.Fatalf("mesh visit = path %q depth %d", visits[1].Path, visits[1].Depth)
	}
	if _, ok := visits[1].Parent.(Group); !ok {
		t.Fatalf("mesh parent = %T, want the authored Group", visits[1].Parent)
	}
	// The mesh visit carries the accumulated parent (group) transform.
	if visits[1].World.Position != (Vector3{X: 1, Y: 2, Z: 3}) {
		t.Fatalf("mesh world position = %+v, want the group position", visits[1].World.Position)
	}
	if visits[0].Parent != nil || visits[0].Depth != 0 {
		t.Fatalf("root visit = parent %v depth %d, want nil parent at depth 0", visits[0].Parent, visits[0].Depth)
	}
}

func TestCompileEmptyProps(t *testing.T) {
	compiled, err := Compile(Props{})
	if err != nil {
		t.Fatal(err)
	}
	if !compiled.IR.isZero() {
		t.Fatalf("empty props compiled to %+v, want zero IR", compiled.IR)
	}
}

func TestCheckedSpreadPropsReportsSerializationFailure(t *testing.T) {
	// Unchecked entry points keep their historical shapes.
	props := Props{Graph: NewGraph(Mesh{ID: "m", Geometry: BoxGeometry{}, Position: Vec3(math.NaN(), 0, 0)})}
	if _, err := props.CheckedSpreadProps(); err == nil {
		t.Fatal("checked spread accepted NaN coordinates")
	}
	cameraNaN := Props{
		Camera: PerspectiveCamera{Position: Vec3(math.NaN(), 0, 0), FOV: 60, Near: 0.1, Far: 100},
		Graph:  NewGraph(Mesh{ID: "m", Geometry: BoxGeometry{}}),
	}
	spread, err := cameraNaN.CheckedSpreadProps()
	if err == nil {
		t.Fatalf("checked spread accepted a NaN camera and returned %v", spread["scene"])
	}
}

func TestCompileDiscardedWireValidationMatchesRetainedErrors(t *testing.T) {
	invalid := SceneIR{AdaptiveCooldownMS: math.NaN()}
	_, retainedErr := invalid.marshalWire()
	discardedErr := validateWireDiscard(invalid)
	if retainedErr == nil || discardedErr == nil {
		t.Fatalf("serialization errors = retained %v, discarded %v; want both to reject NaN", retainedErr, discardedErr)
	}
	if retainedErr.Error() != discardedErr.Error() {
		t.Fatalf("serialization errors differ: retained %q, discarded %q", retainedErr, discardedErr)
	}
}

func TestCompilePreservesConvenienceEntryPoints(t *testing.T) {
	props := Props{
		Width: 320,
		Graph: NewGraph(Mesh{ID: "hero", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}}),
	}
	legacy := props.LegacyProps()
	if legacy["scene"] == nil {
		t.Fatal("LegacyProps lost the scene")
	}
	spread := props.GoSXSpreadProps()
	raw, ok := spread["scene"].(json.RawMessage)
	if !ok || !strings.Contains(string(raw), `"id":"hero"`) {
		t.Fatalf("GoSXSpreadProps scene = %v, want the hero object", spread["scene"])
	}
	data, err := json.Marshal(props)
	if err != nil || !strings.Contains(string(data), `"id":"hero"`) {
		t.Fatalf("MarshalJSON = %s (%v)", data, err)
	}
	checked, err := props.CheckedSpreadProps()
	if err != nil {
		t.Fatal(err)
	}
	checkedRaw, ok := checked["scene"].(json.RawMessage)
	if !ok || string(checkedRaw) != string(raw) {
		t.Fatalf("checked scene = %v, want the same wire bytes as unchecked", checked["scene"])
	}
}

// --- Review round 2 (S3D-01.r1) regression tests ---

func TestCompileRejectsGeneratedIDCollisionBothOrders(t *testing.T) {
	for name, props := range map[string]Props{
		"anonymous mesh then authored scene-object-1": {Graph: NewGraph(
			Mesh{Geometry: BoxGeometry{}},
			Mesh{ID: "scene-object-1", Geometry: BoxGeometry{}},
		)},
		"authored scene-object-1 then anonymous mesh": {Graph: NewGraph(
			Mesh{ID: "scene-object-1", Geometry: BoxGeometry{}},
			Mesh{Geometry: BoxGeometry{}},
		)},
		"anonymous retained group then authored scene-group-1": {Graph: NewGraph(
			Group{Spin: Rotate(0, 1, 0), Children: []Node{Mesh{Geometry: BoxGeometry{}}}},
			Mesh{ID: "scene-group-1", Geometry: BoxGeometry{}},
		)},
	} {
		t.Run(name, func(t *testing.T) {
			_, err := Compile(props)
			if err == nil || !strings.Contains(err.Error(), "duplicate") {
				t.Fatalf("error = %v, want duplicate effective-id error", err)
			}
		})
	}
}

func TestCompileReferenceResolutionAgainstLowering(t *testing.T) {
	t.Run("label targeting another label is unresolved", func(t *testing.T) {
		props := Props{Graph: NewGraph(
			Label{ID: "caption", Text: "hi"},
			Label{ID: "sub", Target: "caption", Text: "yo"},
		)}
		_, err := Compile(props)
		if err == nil || !strings.Contains(err.Error(), "unresolved") {
			t.Fatalf("error = %v, want unresolved reference", err)
		}
	})
	t.Run("label targeting points is unresolved", func(t *testing.T) {
		props := Props{Graph: NewGraph(
			Points{ID: "cloud", Count: 3},
			Label{ID: "caption", Target: "cloud", Text: "hi"},
		)}
		_, err := Compile(props)
		if err == nil || !strings.Contains(err.Error(), "unresolved") {
			t.Fatalf("error = %v, want unresolved reference", err)
		}
	})
	t.Run("label targeting a skipped model is unresolved", func(t *testing.T) {
		props := Props{Graph: NewGraph(
			Model{ID: "ghost"},
			Label{ID: "caption", Target: "ghost", Text: "hi"},
		)}
		_, err := Compile(props)
		if err == nil || !strings.Contains(err.Error(), "unresolved") {
			t.Fatalf("error = %v, want unresolved reference for skipped model", err)
		}
	})
	t.Run("label forward reference to a later mesh resolves", func(t *testing.T) {
		props := Props{Graph: NewGraph(
			Label{ID: "caption", Target: "hero", Text: "hi"},
			Mesh{ID: "hero", Geometry: BoxGeometry{}},
		)}
		if _, err := Compile(props); err != nil {
			t.Fatalf("forward label reference rejected: %v", err)
		}
	})
	t.Run("transform controls forward reference is rejected", func(t *testing.T) {
		props := Props{Graph: NewGraph(
			TransformControls{ID: "gizmo", Target: "hero"},
			Mesh{ID: "hero", Geometry: BoxGeometry{}},
		)}
		_, err := Compile(props)
		if err == nil || !strings.Contains(err.Error(), "before") {
			t.Fatalf("error = %v, want forward transform-controls reference rejected", err)
		}
	})
	t.Run("transform controls backward reference resolves", func(t *testing.T) {
		props := Props{Graph: NewGraph(
			Mesh{ID: "hero", Geometry: BoxGeometry{}},
			TransformControls{ID: "gizmo", Target: "hero"},
		)}
		if _, err := Compile(props); err != nil {
			t.Fatalf("backward controls reference rejected: %v", err)
		}
	})
}

func TestCompileRejectsUnresolvableAnimationTargets(t *testing.T) {
	channel := AnimationChannel{TargetNode: 0, Property: "translation", Times: []float64{0}, Values: []float64{0, 0, 0}}
	for name, nodes := range map[string][]Node{
		"nil root":          {nil, Mesh{ID: "hero", Geometry: BoxGeometry{}}},
		"clip itself":       {AnimationClip{Name: "swing", Channels: []AnimationChannel{channel}}},
		"label root":        {Label{ID: "caption", Text: "hi"}},
		"unnamed mesh root": {Mesh{Geometry: BoxGeometry{}}},
	} {
		t.Run(name, func(t *testing.T) {
			// The clip (when not itself the target) sits after the roots so
			// TargetNode 0 names the case under test.
			root := nodes
			if name != "clip itself" {
				root = append(append([]Node(nil), nodes...), AnimationClip{Name: "swing", Channels: []AnimationChannel{channel}})
			}
			_, err := Compile(Props{Graph: NewGraph(root...)})
			if err == nil || !strings.Contains(err.Error(), "unresolved") {
				t.Fatalf("error = %v, want unresolved animation target", err)
			}
		})
	}
	t.Run("named mesh root resolves", func(t *testing.T) {
		props := Props{Graph: NewGraph(
			Mesh{ID: "hero", Geometry: BoxGeometry{}},
			AnimationClip{Name: "swing", Channels: []AnimationChannel{channel}},
		)}
		if _, err := Compile(props); err != nil {
			t.Fatalf("named animation target rejected: %v", err)
		}
	})
}

func TestWalkGraphAnonymousRetainedGroupMatchesLowering(t *testing.T) {
	props := Props{Graph: NewGraph(
		Group{
			Position: Vec3(1, 0, 0), Scale: Vec3(2, 2, 2),
			Children: []Node{
				Group{
					Spin:     Rotate(0, 1, 0),
					Position: Vec3(0, 3, 0),
					Children: []Node{
						Mesh{ID: "rotor-blade", Geometry: BoxGeometry{}, Position: Vec3(5, 0, 0)},
						Group{Children: []Node{Mesh{ID: "nested-blade", Geometry: BoxGeometry{}}}},
					},
				},
			},
		},
	)}
	compiled, err := Compile(props)
	if err != nil {
		t.Fatal(err)
	}
	if len(compiled.IR.Groups) != 2 {
		t.Fatalf("lowered groups = %+v, want outer spinning group and nested retained group", compiled.IR.Groups)
	}
	outerID := compiled.IR.Groups[0].ID
	if outerID != "scene-group-1" {
		t.Fatalf("outer retained group id = %q, want scene-group-1", outerID)
	}
	var visits []GraphVisit
	if err := WalkGraph(props.Graph.Nodes, func(v GraphVisit) error { visits = append(visits, v); return nil }); err != nil {
		t.Fatal(err)
	}
	byPath := map[string]GraphVisit{}
	for _, v := range visits {
		byPath[v.Path] = v
	}
	blade := byPath["nodes[0].children[0].children[0]"]
	if blade.World.ParentNode != outerID {
		t.Fatalf("blade parent = %q, want lowered retained group %q", blade.World.ParentNode, outerID)
	}
	if blade.World.Position != (Vector3{}) {
		t.Fatalf("blade world position = %+v, want identity reset under retained group", blade.World.Position)
	}
	nested := byPath["nodes[0].children[0].children[1]"]
	if nested.World.ParentNode != outerID {
		t.Fatalf("nested group parent = %q, want %q", nested.World.ParentNode, outerID)
	}
	nestedBlade := byPath["nodes[0].children[0].children[1].children[0]"]
	innerID := compiled.IR.Groups[1].ID
	if nestedBlade.World.ParentNode != innerID {
		t.Fatalf("nested blade parent = %q, want inner retained group %q", nestedBlade.World.ParentNode, innerID)
	}
	// The spinning group's own visit keeps the scaled ancestor transform.
	spin := byPath["nodes[0].children[0]"]
	if spin.World.Position != (Vector3{X: 1, Y: 0, Z: 0}) {
		t.Fatalf("spinning group world position = %+v, want scaled ancestor position", spin.World.Position)
	}
}

func TestCompileRejectsTypedNilGeometryAndMaterial(t *testing.T) {
	t.Run("typed nil geometry", func(t *testing.T) {
		props := Props{Graph: NewGraph(Mesh{ID: "m", Geometry: (*BoxGeometry)(nil)})}
		_, err := Compile(props)
		if err == nil || !strings.Contains(err.Error(), "typed nil") {
			t.Fatalf("error = %v, want typed-nil geometry error without panic", err)
		}
	})
	t.Run("typed nil material", func(t *testing.T) {
		props := Props{Graph: NewGraph(Mesh{ID: "m", Geometry: BoxGeometry{}, Material: (*CustomMaterial)(nil)})}
		_, err := Compile(props)
		if err == nil || !strings.Contains(err.Error(), "typed nil") {
			t.Fatalf("error = %v, want typed-nil material error without panic", err)
		}
	})
}

func TestCompileValidatesNumericPropsOutsideGraph(t *testing.T) {
	for name, props := range map[string]Props{
		"control rotate speed NaN": {ControlRotateSpeed: math.NaN(), Graph: NewGraph(Mesh{ID: "m", Geometry: BoxGeometry{}})},
		"maxFPS Inf":               {MaxFPS: math.Inf(1), Graph: NewGraph(Mesh{ID: "m", Geometry: BoxGeometry{}})},
		"nested walk NaN":          {Walk: &Walk{EyeHeight: math.NaN()}, Graph: NewGraph(Mesh{ID: "m", Geometry: BoxGeometry{}})},
		"nested optics NaN":        {Optics: &Optics{Magnification: math.NaN()}, Graph: NewGraph(Mesh{ID: "m", Geometry: BoxGeometry{}})},
		"frame pacing NaN":         {FrameIntervalMS: math.NaN(), Graph: NewGraph(Mesh{ID: "m", Geometry: BoxGeometry{}})},
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := Compile(props); err == nil || !strings.Contains(err.Error(), "finite") {
				t.Fatalf("Compile error = %v, want finite-number error", err)
			}
			if _, err := props.CheckedSpreadProps(); err == nil || !strings.Contains(err.Error(), "finite") {
				t.Fatalf("CheckedSpreadProps error = %v, want finite-number error agreeing with Compile", err)
			}
		})
	}
}

func TestCompileDescriptorTypedNils(t *testing.T) {
	var geometry *BoxGeometry
	var material *CustomMaterial
	for _, tc := range []struct {
		field string
		node  Node
	}{
		{"Geometry", InstancedMesh{Geometry: geometry}},
		{"Material", InstancedMesh{Geometry: BoxGeometry{}, Material: material}},
		{"Material", InstancedGLBMesh{Src: "mesh.glb", Instances: []MeshInstance{{}}, Material: material}},
		{"Attachments[0].Material", Model{Src: "mesh.glb", Attachments: []Attachment{{Name: "item", Src: "item.glb", Joint: "root", Material: material}}}},
		{"Species[0].LODs[0].Geometry", Scatter{Species: []ScatterSpecies{{LODs: []ScatterLOD{{Geometry: geometry}}}}}},
		{"Species[0].LODs[0].Material", Scatter{Species: []ScatterSpecies{{LODs: []ScatterLOD{{Material: material}}}}}},
		{"Species[0].Billboard.Material", Scatter{Species: []ScatterSpecies{{Billboard: &ScatterBillboard{Material: material}}}}},
	} {
		ptr := reflect.New(reflect.TypeOf(tc.node))
		ptr.Elem().Set(reflect.ValueOf(tc.node))
		for _, node := range []Node{tc.node, ptr.Interface().(Node)} {
			t.Run(fmt.Sprintf("%T/%s", node, tc.field), func(t *testing.T) {
				_, err := Compile(Props{Graph: NewGraph(Group{Children: []Node{node}})})
				if err == nil || !strings.Contains(err.Error(), "typed nil") || !strings.Contains(err.Error(), "nodes[0].children[0]."+tc.field) {
					t.Fatalf("expected typed nil at %s, got %v", tc.field, err)
				}
			})
		}
	}
}

func TestCompileEffectiveAnchors(t *testing.T) {
	for _, tc := range []struct {
		id   string
		node Node
	}{
		{"scene-object-1", Mesh{}},
		{"scene-lod-group-1", LODGroup{Levels: []LODLevel{{Node: Mesh{ID: "level"}}}}},
		{"scene-group-1", &Group{Spin: Rotate(1, 0, 0)}},
		{"axes-x", AxesHelper{ID: "axes"}},
		{"scene-label-1", Label{Text: "label"}},
	} {
		flat := Group{ID: tc.id}
		for _, nodes := range [][]Node{{flat, tc.node}, {tc.node, flat}} {
			_, err := Compile(Props{Graph: NewGraph(nodes...)})
			if err == nil || !strings.Contains(err.Error(), "duplicate") || !strings.Contains(err.Error(), tc.id) ||
				!strings.Contains(err.Error(), "nodes[0]") || !strings.Contains(err.Error(), "nodes[1]") {
				t.Errorf("collision %s with %T first = %v, want both origins", tc.id, nodes[0], err)
			}
		}
	}
	compiled, err := Compile(Props{Graph: NewGraph(Mesh{Position: Vec3(4, 0, 0)}, TransformControls{Target: "scene-object-1"})})
	if err != nil {
		t.Fatal(err)
	}
	if len(compiled.IR.Objects) < 2 || compiled.IR.Objects[1].X != 4 {
		t.Fatal("controls did not bind to the generated mesh anchor")
	}
}

func TestCompileLODOrder(t *testing.T) {
	group := func(id string) Node { return &Group{Spin: Rotate(0, 1, 0), Children: []Node{Mesh{ID: id}}} }
	lod := &LODGroup{Levels: []LODLevel{{Distance: 10, Node: group("far")}, {Node: group("near")}, {Node: group("equal")}}}
	props := Props{Graph: NewGraph(lod)}
	compiled, err := Compile(props)
	if err != nil {
		t.Fatal(err)
	}
	var visits []GraphVisit
	if err := WalkGraph(props.Graph.Nodes, func(v GraphVisit) error {
		if _, ok := v.Node.(Mesh); ok {
			visits = append(visits, v)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if len(visits) != 3 || len(compiled.IR.Objects) != 3 {
		t.Fatal("missing level")
	}
	for i, authored := range []int{1, 2, 0} {
		v, obj := visits[i], compiled.IR.Objects[i]
		want := fmt.Sprintf("nodes[0].levels[%d].node.children[0]", authored)
		if v.Path != want || v.Node.(Mesh).ID != obj.ID || v.World.ParentNode != obj.ParentNode || v.Parent != lod.Levels[authored].Node {
			t.Errorf("visit %s parent %q, want %s parent %q (%s)", v.Path, v.World.ParentNode, want, obj.ParentNode, obj.ID)
		}
	}
	lod.Levels = []LODLevel{{Distance: 10, Node: TransformControls{Target: "anchor"}}, {Node: Mesh{ID: "anchor", Position: Vec3(8, 0, 0)}}}
	if compiled, err := Compile(props); err != nil || len(compiled.IR.Objects) < 2 || compiled.IR.Objects[1].X != 8 {
		t.Errorf("backward reference in distance order failed: %v", err)
	}
	lod.Levels[0].Node, lod.Levels[1].Node = lod.Levels[1].Node, lod.Levels[0].Node
	if _, err := Compile(props); err == nil || !strings.Contains(err.Error(), "nodes[0].levels[1].node") || !strings.Contains(err.Error(), "before") {
		t.Errorf("forward reference in distance order: %v", err)
	}
}

func TestCompileEmittedAnimationTargets(t *testing.T) {
	clip := AnimationClip{Name: "move", Channels: []AnimationChannel{{}, {TargetNode: 1, Property: "translation", Times: []float64{0}, Values: []float64{1, 2, 3}}}}
	for _, node := range []Node{
		InstancedGLBMesh{ID: "target", Instances: []MeshInstance{{}}},
		&InstancedGLBMesh{ID: "target", Src: "item.glb"},
		InstancedMesh{ID: "target", Geometry: BufferGeometry{}, Count: 1},
		&InstancedMesh{ID: "target", Count: -1},
		Group{ID: "target", Children: []Node{Mesh{}}},
	} {
		_, err := Compile(Props{Graph: NewGraph(clip, node)})
		if err == nil || !strings.Contains(err.Error(), "unresolved") || !strings.Contains(err.Error(), "nodes[0].channels[1]") {
			t.Errorf("skipped %T: %v", node, err)
		}
	}
	for _, node := range []Node{
		&Group{ID: "target", Spin: Rotate(0, 1, 0)},
		InstancedMesh{ID: "target", Geometry: BoxGeometry{}, Count: 1},
		InstancedGLBMesh{ID: "target", Src: "item.glb", Instances: []MeshInstance{{}}},
	} {
		compiled, err := Compile(Props{Graph: NewGraph(clip, node)})
		if err != nil || len(compiled.IR.Animations) != 1 || len(compiled.IR.Animations[0].Channels) != 1 ||
			compiled.IR.Animations[0].Channels[0].TargetID != "target" {
			t.Errorf("emitted %T: %v", node, err)
		}
	}
}

func TestCompileUniformContainers(t *testing.T) {
	cycle := map[string]any{}
	cycle["self"] = cycle
	slice := make([]any, 1)
	slice[0] = slice
	var ptr any
	ptr = &ptr
	for _, tc := range []struct {
		name, suffix string
		value        any
	}{
		{"func slice", "", []func(){func() {}}},
		{"empty channel slice", "", []chan int{}},
		{"complex array", "", [1]complex128{1i}},
		{"nested value", "[0].bad", []any{map[string]any{"bad": []func(){func() {}}}}},
		{"unsupported map key", "", map[bool]int{true: 1}},
		{"empty unsupported map", "", map[string]chan bool{}},
		{"nested empty slices", "", [][]func(){}},
		{"nil pointer element", "[0]", []*chan int{nil}},
		{"nil pointer to invalid map", "", (*map[bool]int)(nil)},
		{"map cycle", ".self", cycle},
		{"pointer cycle", "", ptr},
		{"slice cycle", "[0]", slice},
	} {
		material := &CustomMaterial{Uniforms: map[string]any{"param": tc.value}}
		for _, node := range []Node{Mesh{Geometry: BoxGeometry{}, Material: material}, Model{Material: material}} {
			t.Run(fmt.Sprintf("%T/%s", node, tc.name), func(t *testing.T) {
				_, err := Compile(Props{Graph: NewGraph(Group{Children: []Node{node}})})
				want := "nodes[0].children[0].Material.Uniforms.param" + tc.suffix
				if err == nil || !strings.Contains(err.Error(), want) || !strings.Contains(err.Error(), "uniform") {
					t.Fatalf("want authored uniform error at %s, got %v", want, err)
				}
			})
		}
	}
	shared := []any{map[int]float64{1: 2}, nil}
	shared[1] = shared[:1]
	m := CustomMaterial{Uniforms: map[string]any{"a": shared, "b": shared}}
	if _, err := Compile(Props{Graph: NewGraph(Mesh{Material: m})}); err != nil {
		t.Errorf("shared acyclic uniforms: %v", err)
	}
}

func BenchmarkSceneSpreadValidation(b *testing.B) {
	for _, fixture := range []struct {
		name  string
		props Props
	}{
		{"mixed", benchMixedScene()},
		{"galaxy", benchGalaxyScene()},
	} {
		b.Run(fixture.name+"/unchecked", func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				fixture.props.GoSXSpreadProps()
			}
		})
		b.Run(fixture.name+"/checked", func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				if _, err := fixture.props.CheckedSpreadProps(); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkCompileLargeGeometry(b *testing.B) {
	positions := make([]float64, 256*9)
	nodes := make([]Node, 48)
	for i := range nodes {
		nodes[i] = Mesh{Geometry: BufferGeometry{Positions: positions}, Position: Vec3(float64(i), 0, 0)}
	}
	props := Props{Graph: NewGraph(nodes...)}
	// Hold a bounded batch across GC to measure the live result separately
	// from transient compilation and serialization allocations.
	retained := make([]CompiledScene, 32)
	var before, after runtime.MemStats
	runtime.GC()
	runtime.ReadMemStats(&before)
	b.ReportAllocs()
	i := 0
	for b.Loop() {
		result, err := Compile(props)
		if err != nil {
			b.Fatal(err)
		}
		retained[i%len(retained)] = result
		i++
	}
	runtime.GC()
	runtime.ReadMemStats(&after)
	runtime.KeepAlive(retained)
	runtime.KeepAlive(props)
	b.ReportMetric(float64(int64(after.HeapAlloc)-int64(before.HeapAlloc))/float64(min(i, len(retained))), "live-B/scene")
}
