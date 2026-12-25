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

func TestOverlayBiasConfigLowersAndClamps(t *testing.T) {
	props := Props{Graph: NewGraph(
		Mesh{ID: "custom", Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}, Overlay: OverlayBias, OverlayBias: &OverlayDepthBias{Slope: -4.5, Units: -6000}},
		Mesh{ID: "clamped", Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}, Overlay: OverlayBias, OverlayBias: &OverlayDepthBias{Slope: -120, Units: 99999}},
		Mesh{ID: "zeroed", Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}, Overlay: OverlayBias, OverlayBias: &OverlayDepthBias{}},
		Mesh{ID: "always-drops", Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}, Overlay: OverlayAlways, OverlayBias: &OverlayDepthBias{Slope: -5, Units: -5000}},
		Mesh{ID: "plain-drops", Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}, OverlayBias: &OverlayDepthBias{Slope: -5, Units: -5000}},
		InstancedMesh{ID: "inst", Count: 1, Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}, Positions: []Vector3{{}}, Overlay: OverlayBias, OverlayBias: &OverlayDepthBias{Slope: -3, Units: -4000}},
		Ribbon{ID: "rib", Overlay: OverlayBias, OverlayBias: &OverlayDepthBias{Slope: -1.5, Units: -800}, Points: []Vector3{{}, {X: 1}}},
		Ribbon{ID: "rib-always", Overlay: OverlayAlways, OverlayBias: &OverlayDepthBias{Slope: -1.5, Units: -800}, Points: []Vector3{{}, {X: 1}}},
	)}
	ir := props.SceneIR()

	want := map[string]*OverlayDepthBias{
		"custom":       {Slope: -4.5, Units: -6000},
		"clamped":      {Slope: -64, Units: 65536},
		"zeroed":       {Slope: -2, Units: -2000},
		"always-drops": nil,
		"plain-drops":  nil,
	}
	for _, o := range ir.Objects {
		w := want[o.ID]
		if (o.OverlayBias == nil) != (w == nil) || (w != nil && *o.OverlayBias != *w) {
			t.Errorf("object %s OverlayBias = %+v, want %+v", o.ID, o.OverlayBias, w)
		}
		legacy := o.legacyProps()
		if _, has := legacy["overlayBias"]; has != (w != nil) {
			t.Errorf("object %s legacy overlayBias present = %v, want %v", o.ID, has, w != nil)
		}
	}
	if got := ir.InstancedMeshes[0].OverlayBias; got == nil || *got != (OverlayDepthBias{Slope: -3, Units: -4000}) {
		t.Errorf("inst OverlayBias = %+v", got)
	}
	if _, has := ir.InstancedMeshes[0].legacyProps()["overlayBias"]; !has {
		t.Error("inst legacy props missing overlayBias")
	}
	if got := ir.Ribbons[0].OverlayBias; got == nil || *got != (OverlayDepthBias{Slope: -1.5, Units: -800}) {
		t.Errorf("rib OverlayBias = %+v", got)
	}
	if _, has := ir.Ribbons[0].legacyProps()["overlayBias"]; !has {
		t.Error("rib legacy props missing overlayBias")
	}
	if ir.Ribbons[1].OverlayBias != nil {
		t.Errorf("rib-always OverlayBias = %+v, want nil", ir.Ribbons[1].OverlayBias)
	}

	lm := LowerMesh(MeshElementProps{ID: "lm", Kind: "cube", Overlay: OverlayBias, OverlayBias: &OverlayDepthBias{Slope: 100, Units: -100000}})
	if lm.Mesh.OverlayBias == nil || *lm.Mesh.OverlayBias != (OverlayDepthBias{Slope: 64, Units: -65536}) {
		t.Errorf("LowerMesh OverlayBias = %+v", lm.Mesh.OverlayBias)
	}
	li := LowerInstancedMesh(InstancedMeshElementProps{ID: "li", Count: 1, Kind: "cube", Overlay: OverlayAlways, OverlayBias: &OverlayDepthBias{Slope: -3, Units: -3000}})
	if li.InstancedMesh.OverlayBias != nil {
		t.Errorf("LowerInstancedMesh OverlayAlways OverlayBias = %+v, want nil", li.InstancedMesh.OverlayBias)
	}

	wire, err := json.Marshal(Props{Graph: NewGraph(
		Mesh{ID: "plain", Geometry: CubeGeometry{Size: 1}, Material: FlatMaterial{}, Overlay: OverlayBias},
	)}.SceneIR())
	if err != nil || strings.Contains(string(wire), "overlayBias") {
		t.Fatalf("overlayBias leaked when nil: %s (%v)", wire, err)
	}
}
