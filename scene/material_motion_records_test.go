package scene

import (
	"encoding/base64"
	"encoding/json"
	"reflect"
	"strings"
	"testing"

	"m31labs.dev/gosx/motion"
)

func emissivePulse() []MaterialUniformAnim {
	return []MaterialUniformAnim{{Uniform: "emissive", Arity: 1, Times: []float64{0, 1}, Values: []float64{0, 1}, Loop: true}}
}

func motionTargets(t *testing.T, scene map[string]any) []string {
	t.Helper()
	encoded, _ := scene["materialMotionProgram"].(string)
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatal(err)
	}
	timeline, refs, _, err := motion.DecodeProgram(raw)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, child := range timeline.Children {
		if refs[child.Track.TargetID] != child.Track.Target.Ref {
			t.Errorf("track names %q by the id of %q", child.Track.Target.Ref, refs[child.Track.TargetID])
		}
		out = append(out, child.Track.Target.Ref)
	}
	return out
}

func TestMergeMaterialMotion(t *testing.T) {
	mesh := Mesh{ID: "lamp", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}, MaterialAnims: emissivePulse()}
	batch := InstancedMesh{ID: "lamps", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 1}, Count: 1, MaterialAnims: emissivePulse()}
	own, err := json.Marshal(Props{Graph: NewGraph(Mesh{ID: "first", Geometry: mesh.Geometry, MaterialAnims: emissivePulse()})}.SceneIR().MaterialMotionProgram)
	if err != nil {
		t.Fatal(err)
	}
	scene := map[string]any{"materialMotionProgram": json.RawMessage(own)}
	records := map[string]any{
		"objects":         []map[string]any{mesh.SpreadProps()},
		"instancedMeshes": []map[string]any{batch.SpreadProps()},
		// A template that writes the animations as plain data.
		"points": []any{map[string]any{"id": "dust", "materialAnims": []any{map[string]any{"uniform": "opacity", "arity": 1, "times": []any{0, 1}, "values": []any{0, 1}}}}},
	}
	if err := MergeMaterialMotion(scene, records); err != nil {
		t.Fatal(err)
	}
	if got, want := motionTargets(t, scene), []string{"first", "lamp", "points:dust", "instanced:lamps"}; !reflect.DeepEqual(got, want) {
		t.Errorf("animated records = %q, want %q", got, want)
	}
	for list, value := range records {
		for _, record := range sceneRecordMaps(value) {
			if _, kept := record["materialAnims"]; kept {
				t.Errorf("%s still sends its own copy of the animations", list)
			}
		}
	}
}

func TestMergeMaterialMotionLeavesOtherScenesAlone(t *testing.T) {
	scene := map[string]any{}
	if err := MergeMaterialMotion(scene, map[string]any{"objects": []map[string]any{{"id": "still"}}}); err != nil || len(scene) != 0 {
		t.Errorf("a scene without animations became %v (%v)", scene, err)
	}
	err := MergeMaterialMotion(scene, map[string]any{"objects": []map[string]any{{"materialAnims": emissivePulse()}}})
	if err == nil || !strings.Contains(err.Error(), "objects[0].materialAnims") {
		t.Errorf("an animated record without an id gave %v", err)
	}
}
