package scene

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"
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
