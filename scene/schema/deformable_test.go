package schema_test

import (
	"testing"

	"m31labs.dev/gosx/scene/schema"
)

func TestValidateDeformablesValidAndInvalid(t *testing.T) {
	validJSON := []byte(`{
		"schema": "gosx.scene3d.ir.v1",
		"objects": [{"id": "hero-cape", "kind": "box", "width": 1, "height": 2, "depth": 0.05}],
		"deformables": [{
			"id": "cape-sim",
			"targetObjectId": "hero-cape",
			"kind": "cloth",
			"material": {"density": 0.25, "mu": 1000, "lambda": 500, "thickness": 0.002, "bendingStiffness": 0.1, "friction": 0.5, "damping": 0.01},
			"solver": {"optimizerModel": "nedo-newton-96-q8.mll", "substeps": 2, "iterations": 6, "tierIterations": {"low": 2, "high": 6}, "collisionMode": "dat", "contactRadius": 0.01, "queryRadius": 0.03, "datRelaxation": 0.8, "historyAtStepStart": "clear", "initialization": "inertia-velocity-only", "scaleResponse": "original"},
			"usePhysicsColliders": true,
			"windCoupling": 0.6,
			"pinnedVertices": [0, 1, 2]
		}]
	}`)
	report := schema.ValidateJSON(validJSON, schema.Options{Strict: true})
	if !report.Valid || len(report.Diagnostics) != 0 {
		t.Fatalf("expected valid deformable SceneIR with 0 diagnostics, got valid=%v diagnostics=%+v", report.Valid, report.Diagnostics)
	}

	invalidJSON := []byte(`{
		"schema": "gosx.scene3d.ir.v1",
		"objects": [{"id": "hero-cape", "kind": "box"}],
		"deformables": [{
			"id": "bad-sim",
			"targetObjectId": "missing-object",
			"kind": "gelatin",
			"material": {"density": -1, "thickness": -0.01, "damping": -0.1},
			"solver": {"substeps": -1, "iterations": -2, "tierIterations": {"low": -1}, "collisionMode": "magic", "contactRadius": -0.1, "historyAtStepStart": "bogus", "initialization": "magic_init", "scaleResponse": "tanh_plus"},
			"windCoupling": -0.5,
			"pinnedVertices": [-3]
		}]
	}`)
	badReport := schema.ValidateJSON(invalidJSON, schema.Options{Strict: true})
	if badReport.Valid {
		t.Fatalf("expected invalid deformable SceneIR to fail validation: %+v", badReport)
	}
	codes := map[string]bool{}
	for _, d := range badReport.Diagnostics {
		codes[d.Code] = true
	}
	for _, want := range []string{
		"scene.deformable.unknown_target",
		"scene.deformable.invalid_kind",
		"scene.deformable.invalid_collision_mode",
		"scene.deformable.invalid_substeps",
		"scene.deformable.invalid_iterations",
		"scene.deformable.invalid_tier_iterations",
		"scene.deformable.invalid_pinned_vertex",
		"scene.deformable.invalid_history_policy",
		"scene.deformable.invalid_initialization",
		"scene.deformable.invalid_scale_response",
		"scene.numeric.negative",
	} {
		if !codes[want] {
			t.Errorf("missing expected diagnostic code %q; got %+v", want, badReport.Diagnostics)
		}
	}
}
