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
					OptimizerModel:     "eos-nedo-v4-96-q8.mll",
					WaitForOptimizer:   true,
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
	if got.Solver.OptimizerModel != "eos-nedo-v4-96-q8.mll" || !got.Solver.WaitForOptimizer || got.Solver.CollisionMode != DeformableCollisionDAT || got.Solver.TierIterations["ultra"] != 6 ||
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
	if defaultProps.SceneIR().Deformables[0].Solver.WaitForOptimizer {
		t.Fatal("WaitForOptimizer must default to false when omitted")
	}
	rawDefault, err := json.Marshal(DeformableSolverConfig{})
	if err != nil {
		t.Fatal(err)
	}
	if got := string(rawDefault); got != "{}" {
		t.Fatalf("empty DeformableSolverConfig JSON = %s, want {} (waitForOptimizer omitted)", got)
	}
	if !(DeformableSolverConfig{}).IsZero() || (DeformableSolverConfig{WaitForOptimizer: true}).IsZero() {
		t.Fatal("IsZero must account for WaitForOptimizer")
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
	// The first deformable also changes which backends draw the scene in full.
	if !reflect.DeepEqual(diff.RemountFields, []string{"BackendCaps", "Deformables"}) {
		t.Fatalf("DiffScene RemountFields = %v, want [BackendCaps Deformables]", diff.RemountFields)
	}
}

func TestDeformableGetsTheDeclaredColliders(t *testing.T) {
	ir := Props{
		Graph: NewGraph(Group{Position: Vec3(0, 2, 0), Children: []Node{
			Mesh{ID: "ball", Position: Vec3(1, 0, 0), Geometry: SphereGeometry{Radius: 1},
				RigidBody: &RigidBody3D{Mass: 1, Colliders: []Collider3D{{Shape: "sphere", Radius: 1}}}},
		}}),
		Physics: PhysicsWorld{Colliders: []Collider3D{{Shape: "Box", Width: 2, Height: 1, Depth: 2, Rotation: Euler{Z: 0.5}}}},
		Deformables: []Deformable{
			{ID: "meets", TargetObjectID: "ball", UsePhysicsColliders: true},
			{ID: "ignores", TargetObjectID: "ball"},
		},
	}.SceneIR()
	raw, err := json.Marshal(ir.Deformables)
	if err != nil {
		t.Fatal(err)
	}
	var got []map[string]any
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	want := []any{
		map[string]any{"shape": "box", "width": 2.0, "height": 1.0, "depth": 2.0, "rotation": map[string]any{"x": 0.0, "y": 0.0, "z": 0.5}},
		map[string]any{"shape": "sphere", "radius": 1.0, "object": "ball", "bodyPosition": map[string]any{"x": 1.0, "y": 2.0, "z": 0.0}},
	}
	if !reflect.DeepEqual(got[0]["colliders"], want) {
		t.Errorf("colliders = %v, want %v", got[0]["colliders"], want)
	}
	if got[1]["colliders"] != nil {
		t.Errorf("a deformable without UsePhysicsColliders got %v", got[1]["colliders"])
	}
}
