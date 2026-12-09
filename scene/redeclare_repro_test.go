package scene

import (
	"fmt"
	"testing"
)

// redeclaredGraph builds the scene a view declares: 22 + 40 models with their
// own material, 4 crowd sections, 40 plain meshes, and some decals. It builds
// everything fresh on each call, as a view that rebuilds does.
func redeclaredGraph(dress string) Graph {
	var nodes []Node
	for i := 0; i < 62; i++ {
		color := "#cccccc"
		if i == 0 {
			color = dress
		}
		nodes = append(nodes, Model{
			ID: fmt.Sprintf("athlete-%d", i), Src: "/models/athlete.glb",
			Position: Vector3{X: float64(i), Y: 0, Z: 0}, CastShadow: true,
			Material: StandardMaterial{Color: color, Roughness: 0.6},
		})
	}
	for s := 0; s < 4; s++ {
		inst := make([]MeshInstance, 700)
		for i := range inst {
			inst[i] = MeshInstance{ID: fmt.Sprintf("c%d-%d", s, i), Position: Vector3{X: float64(i), Z: float64(s)}}
		}
		nodes = append(nodes, InstancedGLBMesh{ID: fmt.Sprintf("crowd-%d", s), Src: "/models/fan.glb", Instances: inst,
			Material: StandardMaterial{Color: "#aa3333"}})
	}
	for i := 0; i < 40; i++ {
		nodes = append(nodes, Mesh{ID: fmt.Sprintf("prop-%d", i), Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1},
			Material: StandardMaterial{Color: "#88aa44", Texture: "/t/turf.png"}, Position: Vector3{X: float64(i)}})
	}
	return NewGraph(nodes...)
}

func TestRedeclareIdenticalProducesNoCommands(t *testing.T) {
	a := Props{Graph: redeclaredGraph("#cccccc")}.SceneIR()
	b := Props{Graph: redeclaredGraph("#cccccc")}.SceneIR()
	d := DiffScene(a, b, DiffOptions{})
	if len(d.Commands) != 0 {
		t.Fatalf("identical re-declaration produced %d commands, first kind %d", len(d.Commands), d.Commands[0].Kind)
	}
}

func TestRedeclareOneDressChangeCommands(t *testing.T) {
	a := Props{Graph: redeclaredGraph("#cccccc")}.SceneIR()
	b := Props{Graph: redeclaredGraph("#ff0000")}.SceneIR()
	d := DiffScene(a, b, DiffOptions{})
	total := 0
	for _, c := range d.Commands {
		raw, _ := MarshalCommands([]Command{c})
		total += len(raw)
		t.Logf("kind %d object %q bytes %d", c.Kind, c.ObjectID, len(raw))
	}
	t.Logf("one dress change: %d commands, %d bytes; models %d, instanced %d", len(d.Commands), total, len(a.Models), len(a.InstancedGLBMeshes))
}
