package scene

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestOverlayLowersOnMeshAndInstancedMesh(t *testing.T) {
	props := Props{Graph: NewGraph(
		Mesh{ID: "m-always", Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}, Overlay: OverlayAlways, OverlayOrder: 3},
		Mesh{ID: "m-bias", Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}, Overlay: " Bias "},
		Mesh{ID: "m-plain", Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}, OverlayOrder: 9},
		Mesh{ID: "m-bad", Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}, Overlay: "front", OverlayOrder: 2},
		InstancedMesh{ID: "ring", Count: 1, Geometry: TorusGeometry{Radius: 1, Tube: 0.05}, Material: FlatMaterial{}, Positions: []Vector3{{}}, Overlay: OverlayAlways, OverlayOrder: -1},
		InstancedMesh{ID: "plain", Count: 1, Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}, Positions: []Vector3{{}}, OverlayOrder: 4},
	)}
	ir := props.SceneIR()

	want := map[string][2]any{"m-always": {"always", 3}, "m-bias": {"bias", 0}, "m-plain": {"", 0}, "m-bad": {"", 0}}
	for _, o := range ir.Objects {
		w := want[o.ID]
		if o.Overlay != w[0] || o.OverlayOrder != w[1] {
			t.Errorf("object %s overlay = %q/%d, want %v", o.ID, o.Overlay, o.OverlayOrder, w)
		}
	}
	if len(ir.InstancedMeshes) != 2 {
		t.Fatalf("instanced meshes = %d, want 2", len(ir.InstancedMeshes))
	}
	if r := ir.InstancedMeshes[0]; r.Overlay != "always" || r.OverlayOrder != -1 {
		t.Errorf("ring overlay = %q/%d", r.Overlay, r.OverlayOrder)
	}
	if p := ir.InstancedMeshes[1]; p.Overlay != "" || p.OverlayOrder != 0 {
		t.Errorf("plain instanced overlay = %q/%d, want none", p.Overlay, p.OverlayOrder)
	}

	legacy := ir.InstancedMeshes[0].legacyProps()
	if legacy["overlay"] != "always" || legacy["overlayOrder"] != -1 {
		t.Errorf("instanced legacy props = %v", legacy)
	}
	if _, has := ir.InstancedMeshes[1].legacyProps()["overlay"]; has {
		t.Error("plain instanced mesh emits overlay")
	}
	objLegacy := ir.Objects[0].legacyProps()
	if objLegacy["overlay"] != "always" || objLegacy["overlayOrder"] != 3 {
		t.Errorf("object legacy props = %v", objLegacy)
	}
}

func TestOverlayAbsentLeavesWireUnchanged(t *testing.T) {
	ir := (Props{Graph: NewGraph(
		Mesh{Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}},
		InstancedMesh{Count: 1, Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}, Positions: []Vector3{{}}},
	)}).SceneIR()
	wire, err := json.Marshal(ir)
	if err != nil || strings.Contains(string(wire), "overlay") {
		t.Fatalf("overlay leaked into default wire: %s (%v)", wire, err)
	}
}

func TestOverlayLowersToIRNodes(t *testing.T) {
	mesh := LowerMesh(MeshElementProps{ID: "a", Kind: "cube", Overlay: OverlayBias, OverlayOrder: 5})
	if mesh.Mesh == nil || mesh.Mesh.Overlay != "bias" || mesh.Mesh.OverlayOrder != 5 {
		t.Fatalf("mesh node = %+v", mesh.Mesh)
	}
	inst := LowerInstancedMesh(InstancedMeshElementProps{ID: "b", Count: 1, Kind: "torus", Overlay: "nonsense", OverlayOrder: 5})
	if inst.InstancedMesh == nil || inst.InstancedMesh.Overlay != "" || inst.InstancedMesh.OverlayOrder != 0 {
		t.Fatalf("instanced node = %+v", inst.InstancedMesh)
	}
}

func TestOverlayLowersOnRibbon(t *testing.T) {
	ir := (Props{Graph: NewGraph(
		Ribbon{ID: "marker", Overlay: OverlayBias, OverlayOrder: 4, Points: []Vector3{{}, {X: 1}}},
		Ribbon{ID: "plain", OverlayOrder: 4, Points: []Vector3{{}, {X: 1}}},
	)}).SceneIR()
	if len(ir.Ribbons) != 2 {
		t.Fatalf("ribbons = %d, want 2", len(ir.Ribbons))
	}
	if r := ir.Ribbons[0]; r.Overlay != "bias" || r.OverlayOrder != 4 {
		t.Errorf("marker overlay = %q/%d", r.Overlay, r.OverlayOrder)
	}
	if r := ir.Ribbons[1]; r.Overlay != "" || r.OverlayOrder != 0 {
		t.Errorf("plain overlay = %q/%d", r.Overlay, r.OverlayOrder)
	}
	if got := ir.Ribbons[0].legacyProps(); got["overlay"] != "bias" || got["overlayOrder"] != 4 {
		t.Errorf("legacy props = %v", got)
	}
}
