package scene

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/motion"
)

// Settings of motion, transitions and live changes must reach the payload the
// browser reads. Each row lowers one and looks for it there.
func TestMotionSettingsReachTheBrowser(t *testing.T) {
	encode := func(value any) string {
		t.Helper()
		raw, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	graph := func(nodes ...Node) SceneIR { return Props{Graph: NewGraph(nodes...)}.SceneIR() }
	box := func(id string) Mesh { return Mesh{ID: id, Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}} }
	spinning := box("mesh")
	spinning.Spin = Euler{Y: 1}
	spinning.Children = []Node{box("child")}
	// A tween or a command can move any mesh with an ID, at any time.
	still := box("mesh")
	still.Children = []Node{box("child")}
	group, clip := Spin("turn", box("mesh"), SpinOptions{Speed: Euler{Y: math.Pi}})
	instanced := func(wireframe bool) SceneIR {
		return graph(InstancedMesh{ID: "many", Count: 1, Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}, Positions: []Vector3{{}}})
	}
	lod := graph(LODGroup{ID: "lod", Levels: []LODLevel{
		{Node: Points{ID: "near", Count: 1, Positions: []Vector3{{}}}},
		{Node: Label{ID: "far", Text: "far"}, Distance: 5},
	}})
	clipped := graph(
		Label{ID: "label", Text: "a"},
		PointLight{Intensity: 1},
		AnimationClip{Name: "move", Duration: 1, Channels: []AnimationChannel{
			{TargetNode: 0, Property: "translation", Times: []float64{0, 1}, Values: []float64{0, 0, 0, 1, 0, 0}},
			{TargetNode: 1, Property: "translation", Times: []float64{0, 1}, Values: []float64{0, 0, 0, 1, 0, 0}},
		}},
	)

	for _, row := range []struct {
		name, got string
		want      []string
	}{
		{"a state's vector keeps its zeros", encode((&MeshProps{Position: &Vector3{X: 2}, Rotation: &Euler{}}).legacyProps()),
			[]string{`"x":2`, `"y":0`, `"z":0`, `"rotationX":0`}},
		{"a state's integer keeps 0", encode((&ComputeParticlesProps{Count: Int(0)}).legacyProps()), []string{`"count":0`}},
		{"emitter and particle material settings", encode((&ComputeParticlesProps{
			Emitter:  &ParticleEmitter{Rotation: Euler{X: 1}, Spin: Euler{Y: 2}, Once: true},
			Material: &ParticleMaterial{MinPixelSize: 3, MaxPixelSize: 9},
		}).legacyProps()), []string{`"rotationX":1`, `"spinY":2`, `"once":true`, `"minPixelSize":3`, `"maxPixelSize":9`}},
		{"a batch says that it replaces", encode(DiffScene(instanced(false), SceneIR{InstancedMeshes: []InstancedMeshIR{{ID: "many", Count: 1}}}, DiffOptions{}).Commands),
			[]string{`"replace":true`}},
		{"children of a moving mesh follow it", encode(graph(spinning).Groups), []string{`"follow":"mesh"`}},
		{"children of a mesh with an ID follow it", encode(graph(still).Groups), []string{`"follow":"mesh"`}},
		{"a spin loops after one turn", encode(clip), []string{`"Duration":2`}},
		{"a behavior group is a clip target", encode(graph(group, clip).Animations), []string{`"targetID":"turn"`}},
		{"clips name any node", encode(clipped.Animations), []string{`"targetID":"label"`, `"targetID":"scene-target-1"`}},
		{"points and labels keep their band", encode(lod), []string{`"lodGroup":"lod"`, `"lodLevel":1`, `"lodMinDistance":5`, `"lodCenter":[0,0,0]`}},
		{"a transition keeps its exit", encode(graph(Mesh{ID: "mesh", Geometry: BoxGeometry{Width: 1}, Transition: Transition{Out: TransitionTiming{Duration: time.Second}}})),
			[]string{`"out":{"duration":1000`}},
	} {
		for _, want := range row.want {
			if !strings.Contains(row.got, want) {
				t.Errorf("%s: missing %s in %s", row.name, want, row.got)
			}
		}
	}
}

// A retained group's descendants sit in its frame. What reads a place in the
// world, a distance band or transform controls, must not take the local one.
func TestPlacesInARetainedGroup(t *testing.T) {
	cube := BoxGeometry{Width: 1, Height: 1, Depth: 1}
	ir := Props{Graph: NewGraph(
		Group{ID: "arm", Position: Vector3{X: 2}, Spin: Euler{Y: 1}, Children: []Node{
			Mesh{ID: "part", Geometry: cube, Position: Vector3{Y: 1}},
			LODGroup{ID: "lod", Levels: []LODLevel{{Node: Points{Count: 1, Positions: []Vector3{{}}}}}},
		}},
		TransformControls{ID: "gizmo", Target: "part", Mode: "translate"},
	)}.SceneIR()
	if got := ir.Points[0].LODCenter; got == nil || *got != [3]float64{2, 0, 0} {
		t.Errorf("the band is measured from %v, want the group's place [2 0 0]", got)
	}
	for _, object := range ir.Objects {
		if object.ID == "gizmo-ring" && (object.X != 2 || object.Y != 1) {
			t.Errorf("the controls are at (%v, %v), their target at (2, 1)", object.X, object.Y)
		}
	}
}

// The boundary under a mesh leaves its children where they are authored and
// takes them along as far as the mesh moves.
func TestFollowBoundaryMovesChildrenWithTheirMesh(t *testing.T) {
	cube := BoxGeometry{Width: 1, Height: 1, Depth: 1}
	ir := Props{Graph: NewGraph(Mesh{ID: "parent", Geometry: cube, Position: Vector3{X: 2}, Spin: Euler{Z: math.Pi / 2},
		Children: []Node{Mesh{ID: "child", Geometry: cube, Position: Vector3{X: 1}}}})}.SceneIR()
	child := ir.Objects[1]
	for seconds, want := range map[float64]Vector3{0: {X: 3}, 1: {X: 2, Y: 1}} {
		matrices, err := GroupWorldMatrices(ir.Groups, seconds)
		if err != nil {
			t.Fatal(err)
		}
		placed := affineMatrix(matrices[child.ParentNode])
		if len(child.ParentMatrix) == 16 {
			placed = multiplyAffine(placed, affineMatrix(child.ParentMatrix))
		}
		got := affinePoint(placed, Vector3{X: child.X, Y: child.Y, Z: child.Z})
		if math.Abs(got.X-want.X)+math.Abs(got.Y-want.Y)+math.Abs(got.Z-want.Z) > 1e-9 {
			t.Errorf("at %v s the child is at %v, want %v", seconds, got, want)
		}
	}
}

// objectPlace is where the browser draws an object, given the group matrices.
func objectPlace(object ObjectIR, matrices map[string][16]float64) Vector3 {
	placed := worldAffine(identityTransform())
	if object.ParentNode != "" {
		placed = affineMatrix(matrices[object.ParentNode])
	}
	if len(object.ParentMatrix) == 16 {
		placed = multiplyAffine(placed, affineMatrix(object.ParentMatrix))
	}
	return affinePoint(placed, Vector3{X: object.X, Y: object.Y, Z: object.Z})
}

// Two meshes with one ID, such as a prefab used twice, must not stop the scene:
// the browser refuses two groups with one ID, and draws one mesh per ID. The
// children of both stand where they were authored.
func TestMeshesThatShareAnIDKeepTheirChildrenInPlace(t *testing.T) {
	cube := BoxGeometry{Width: 1, Height: 1, Depth: 1}
	lamp := func(x float64, children ...Node) Mesh {
		return Mesh{ID: "lamp", Geometry: cube, Position: Vector3{X: x}, Rotation: Euler{Y: math.Pi / 2}, Children: children}
	}
	bulb := func(id string) Node { return Mesh{ID: id, Geometry: cube, Position: Vector3{Z: 1}} }
	for name, nodes := range map[string][]Node{
		"both have children":     {lamp(2, bulb("one")), lamp(8, bulb("two"))},
		"only the first has any": {lamp(2, bulb("one")), lamp(8)},
		"only the last has any":  {lamp(2), lamp(8, bulb("two"))},
		"in a spinning group":    {Group{ID: "ring", Spin: Euler{Z: 1}, Children: []Node{lamp(2, bulb("one")), lamp(8, bulb("two"))}}},
	} {
		ir := Props{Graph: NewGraph(nodes...)}.SceneIR()
		// The browser's rule for an ID that several meshes have: the last one.
		drawn := map[string]ObjectIR{}
		for _, object := range ir.Objects {
			drawn[object.ID] = object
		}
		for _, group := range ir.Groups {
			if group.Follow != "" && drawn[group.Follow].X != group.X {
				t.Errorf("%s: a boundary made for the mesh at x %v follows the one at x %v", name, group.X, drawn[group.Follow].X)
			}
		}
		matrices, err := GroupWorldMatrices(ir.Groups, 0)
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		for id, want := range map[string]Vector3{"one": {X: 3}, "two": {X: 9}} {
			child, ok := drawn[id]
			if !ok {
				continue
			}
			if got := objectPlace(child, matrices); !vectorClose(got, want, 1e-9) {
				t.Errorf("%s: %s is at %v, want %v", name, id, got, want)
			}
		}
	}
}

// The browser draws the last mesh of an ID, so the children of that one move with it.
func TestChildrenFollowTheLastMeshOfAnID(t *testing.T) {
	cube := BoxGeometry{Width: 1, Height: 1, Depth: 1}
	ir := Props{Graph: NewGraph(
		Mesh{ID: "lamp", Geometry: cube, Position: Vector3{X: 2}},
		Mesh{ID: "lamp", Geometry: cube, Position: Vector3{X: 8}, Spin: Euler{Y: 1}, Children: []Node{Mesh{ID: "bulb", Geometry: cube, Position: Vector3{X: 1}}}},
	)}.SceneIR()
	matrices, err := GroupWorldMatrices(ir.Groups, 1.5)
	if err != nil {
		t.Fatal(err)
	}
	got, want := objectPlace(ir.Objects[len(ir.Objects)-1], matrices), Vector3{X: 8 + math.Cos(1.5), Z: -math.Sin(1.5)}
	if !vectorClose(got, want, 1e-9) {
		t.Errorf("the child of the last lamp is at %v after 1.5 s, want %v", got, want)
	}
}

// A prefab can hold a group with an ID. Used twice, it must not stop the scene.
func TestGroupsThatShareAnIDMount(t *testing.T) {
	cube := BoxGeometry{Width: 1, Height: 1, Depth: 1}
	lamp := func(bulb string) Node {
		return Mesh{ID: "lamp", Geometry: cube, Children: []Node{
			Group{ID: "shade", Position: Vector3{Y: 1}, Children: []Node{Mesh{ID: bulb, Geometry: cube, Position: Vector3{X: 1}}}},
		}}
	}
	ir := Props{Graph: NewGraph(
		Mesh{ID: "post-1", Geometry: cube, Position: Vector3{X: 2}, Children: []Node{lamp("one")}},
		Mesh{ID: "post-2", Geometry: cube, Position: Vector3{X: 8}, Children: []Node{lamp("two")}},
	)}.SceneIR()
	matrices, err := GroupWorldMatrices(ir.Groups, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, object := range ir.Objects {
		want, ok := map[string]Vector3{"one": {X: 3, Y: 1}, "two": {X: 9, Y: 1}}[object.ID]
		if got := objectPlace(object, matrices); ok && !vectorClose(got, want, 1e-9) {
			t.Errorf("%s is at %v, want %v", object.ID, got, want)
		}
	}
}

func TestClipRotationTakesQuaternions(t *testing.T) {
	clip := AnimationClipIR{Name: "turn", Duration: 1, Channels: []AnimationChannelIR{{
		TargetID: "mesh", Property: "rotation", Times: []float64{0, 1},
		Values: []float64{0, 0, 0, 1, 0, 0, 1, 0},
	}}}
	commands := SampleAnimationCommands([]AnimationClipIR{clip}, map[string]ObjectIR{"mesh": {ID: "mesh"}}, 0.5, false)
	raw, err := json.Marshal(commands)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"rotationZ":1.57079`) {
		t.Fatalf("half of a half turn about Z: %s", raw)
	}
}

// Loop and Duration set the length of a pass and what follows it.
func TestMaterialAnimationLoopAndDuration(t *testing.T) {
	cases := []struct {
		name     string
		loop     bool
		duration float64
		at, want float64
	}{
		{"holds the last value", false, 0, 1.5, 1},
		{"loops after the last time", true, 0, 1.25, 0.25},
		{"a longer pass holds until it ends", true, 2, 1.5, 1},
		{"a longer pass then starts again", true, 2, 2.5, 0.5},
		{"a shorter pass is cut", true, 0.5, 0.75, 0.25},
	}
	for _, c := range cases {
		ir := Props{Graph: NewGraph(Mesh{ID: "mesh", Geometry: BoxGeometry{Width: 1}, Material: StandardMaterial{}, MaterialAnims: []MaterialUniformAnim{
			{Uniform: "roughness", Arity: 1, Times: []float64{0, 1}, Values: []float64{0, 1}, Loop: c.loop, Duration: c.duration},
		}})}.SceneIR()
		timeline, _, _, err := motion.DecodeProgram(ir.MaterialMotionProgram)
		if err != nil {
			t.Fatal(err)
		}
		out := motion.NewWriteBuf(16)
		motion.Eval(timeline, c.at, motion.Policy{}, out)
		// One write: target, property, arity and the value.
		if got := out.F[3]; math.Abs(got-c.want) > 1e-9 {
			t.Errorf("%s: at %v s the value is %v, want %v", c.name, c.at, got, c.want)
		}
	}
}
