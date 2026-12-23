package scene

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestDeformableLoweringRoundTripAndLegacyParity(t *testing.T) {
	props := Props{
		Graph: NewGraph(
			Mesh{ID: "hero-cape", Geometry: BoxGeometry{Width: 1, Height: 2, Depth: 0.05}},
			DirectionalLight{ID: "sun", Intensity: 1.2, Direction: Vec3(1, 2, 1)},
		),
		Deformables: []Deformable{
			{
				ID:             "cape-sim",
				TargetObjectID: "hero-cape",
				Kind:           DeformableCloth,
				Material: DeformableMaterial{
					Density:                  0.25,
					Mu:                       1200,
					Lambda:                   800,
					Thickness:                0.002,
					BendingStiffness:         0.08,
					Friction:                 0.4,
					Damping:                  0.02,
					PlasticYieldAngle:        0.15,
					PlasticHardening:         0.02,
					FractureStretchThreshold: 1.8,
				},
				Solver: DeformableSolverConfig{
					OptimizerModel:     "nedo-newton-96-q8.mll",
					Substeps:           2,
					Iterations:         4,
					TierIterations:     map[string]int{"low": 2, "high": 4, "ultra": 6},
					CollisionMode:      DeformableCollisionDAT,
					ContactRadius:      0.015,
					QueryRadius:        0.04,
					DATRelaxation:      0.75,
					HistoryAtStepStart: "CLEAR",
					Initialization:     "inertia-velocity-only",
					ScaleResponse:      "original",
				},
				SkinnedBodyID:       "hero-rig",
				UsePhysicsColliders: true,
				WindCoupling:        0.8,
				OceanCoupling:       0.1,
				PinnedVertices:      []int{0, 1, 2, 3},
				Enabled:             Bool(true),
			},
		},
	}

	ir := props.SceneIR()
	if len(ir.Deformables) != 1 {
		t.Fatalf("len(ir.Deformables) = %d, want 1", len(ir.Deformables))
	}
	got := ir.Deformables[0]
	if got.ID != "cape-sim" || got.TargetObjectID != "hero-cape" || got.Kind != DeformableCloth {
		t.Fatalf("unexpected DeformableIR identity: %+v", got)
	}
	if got.Material.Thickness != 0.002 || got.Material.Damping != 0.02 {
		t.Fatalf("unexpected DeformableIR thickness/damping: %+v", got.Material)
	}
	if got.Solver.OptimizerModel != "nedo-newton-96-q8.mll" || got.Solver.CollisionMode != DeformableCollisionDAT || got.Solver.TierIterations["ultra"] != 6 ||
		got.Solver.HistoryAtStepStart != "clear" || got.Solver.Initialization != "inertia-velocity-only" || got.Solver.ScaleResponse != "original" {
		t.Fatalf("unexpected DeformableIR solver: %+v", got.Solver)
	}
	if !got.UsePhysicsColliders || got.WindCoupling != 0.8 || got.OceanCoupling != 0.1 || !reflect.DeepEqual(got.PinnedVertices, []int{0, 1, 2, 3}) {
		t.Fatalf("unexpected DeformableIR coupling/pins: %+v", got)
	}

	// JSON round-trip via SceneIR.
	raw, err := json.Marshal(ir)
	if err != nil {
		t.Fatalf("Marshal SceneIR: %v", err)
	}
	var decoded SceneIR
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("Unmarshal SceneIR: %v", err)
	}
	if !reflect.DeepEqual(decoded.Deformables, ir.Deformables) {
		t.Fatalf("round-trip mismatch:\n got: %#v\nwant: %#v", decoded.Deformables, ir.Deformables)
	}

	// LegacyProps JSON parity.
	directJSON, err := json.Marshal(ir.Deformables)
	if err != nil {
		t.Fatalf("Marshal direct deformables: %v", err)
	}
	legacy := ir.legacyProps()
	legacyJSON, err := json.Marshal(legacy["deformables"])
	if err != nil {
		t.Fatalf("Marshal legacy deformables: %v", err)
	}
	var directAny, legacyAny any
	if err := json.Unmarshal(directJSON, &directAny); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(legacyJSON, &legacyAny); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(directAny, legacyAny) {
		t.Fatalf("legacyProps deformables mismatch:\n direct: %s\n legacy: %s", directJSON, legacyJSON)
	}

	// Default UsePhysicsColliders stays false when omitted.
	defaultProps := Props{
		Deformables: []Deformable{{ID: "flag-sim", TargetObjectID: "hero-cape"}},
	}
	if defaultProps.SceneIR().Deformables[0].UsePhysicsColliders {
		t.Fatal("UsePhysicsColliders must default to false when omitted")
	}
}

func TestDeformableDefaultKindAndRemountDiff(t *testing.T) {
	base := Props{
		Graph: NewGraph(Mesh{ID: "flag", Geometry: BoxGeometry{Width: 1, Height: 1, Depth: 0.05}}),
	}
	withDeformable := base
	withDeformable.Deformables = []Deformable{{ID: "flag-sim", TargetObjectID: "flag"}}

	irBase := base.SceneIR()
	irDef := withDeformable.SceneIR()
	if len(irDef.Deformables) != 1 || irDef.Deformables[0].Kind != DeformableCloth {
		t.Fatalf("empty Kind should default to cloth, got %+v", irDef.Deformables)
	}
	diff := DiffScene(irBase, irDef, DiffOptions{})
	if !reflect.DeepEqual(diff.RemountFields, []string{"Deformables"}) {
		t.Fatalf("DiffScene RemountFields = %v, want [Deformables]", diff.RemountFields)
	}
}

func TestDoubleSidedMeshLowersToTheBrowser(t *testing.T) {
	props := Props{
		Graph: NewGraph(
			Mesh{ID: "sheet", Geometry: PlaneGeometry{Width: 2, Height: 1}, DoubleSided: true},
			Mesh{ID: "block", Geometry: CubeGeometry{Size: 1}},
		),
	}
	ir := props.SceneIR()
	if !ir.Objects[0].DoubleSided || ir.Objects[1].DoubleSided {
		t.Fatalf("unexpected mesh face flags: %t, %t", ir.Objects[0].DoubleSided, ir.Objects[1].DoubleSided)
	}
	objects := ir.legacyProps()["objects"].([]map[string]any)
	if objects[0]["doubleSided"] != true {
		t.Fatalf("sheet wire record has doubleSided = %v", objects[0]["doubleSided"])
	}
	if _, present := objects[1]["doubleSided"]; present {
		t.Fatal("a single-sided mesh must keep the default browser record")
	}
	raw, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	var decoded SceneIR
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatal(err)
	}
	if !decoded.Objects[0].DoubleSided || decoded.Objects[1].DoubleSided {
		t.Fatal("round trip lost the authored mesh face flags")
	}
}
