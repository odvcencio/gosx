package schema

import (
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

func validateCapsulesForTest(items []scene.DeformableIR, targets map[string]struct{}, strict bool) *Report {
	report := &Report{}
	validateDeformables(report, items, func(id, path string, required bool) {}, targets, Options{Strict: strict})
	return report
}

func validCapsules(n int) []scene.DeformableBoneCapsule {
	capsules := make([]scene.DeformableBoneCapsule, n)
	for i := range capsules {
		capsules[i] = scene.DeformableBoneCapsule{Joint: 0, A: [3]float64{0, 0, 0}, B: [3]float64{1, 0, 0}, Radius: 0.25}
	}
	return capsules
}

func TestDeformableBoneCapsulesValidKnownChildSphereAndCoexistence(t *testing.T) {
	report := validateCapsulesForTest([]scene.DeformableIR{{
		ID:             "cape-sim",
		TargetObjectID: "hero-cape",
		Kind:           scene.DeformableCloth,
		SkinnedBodyID:  "hero/cape-primitive",
		PinnedVertices: []int{0},
		BonePins:       []scene.DeformableBonePin{{Vertex: 0, Joint: 1, Bind: [3]float64{0, 1, 2}}},
		BoneCapsules: []scene.DeformableBoneCapsule{
			// Zero-length segment is a valid sphere.
			{Joint: 1, A: [3]float64{0, 1, 2}, B: [3]float64{0, 1, 2}, Radius: 0.5},
			{Joint: 1, A: [3]float64{0, 1, 2}, B: [3]float64{-1, 0.5, 2}, Radius: 0.25},
		},
	}}, map[string]struct{}{"hero-cape": {}, "hero": {}}, true)
	if len(report.Diagnostics) != 0 {
		t.Fatalf("expected no diagnostics (hydrated child root is known; pins and capsules may coexist), got %+v", report.Diagnostics)
	}
}

func TestDeformableBoneCapsulesMissingSkinnedBodyCapsuleOnly(t *testing.T) {
	for _, bodyID := range []string{"", "  \t "} {
		report := validateCapsulesForTest([]scene.DeformableIR{{
			ID:             "cape-sim",
			TargetObjectID: "hero-cape",
			SkinnedBodyID:  bodyID,
			BoneCapsules:   []scene.DeformableBoneCapsule{{Joint: 0, A: [3]float64{0, 0, 0}, B: [3]float64{1, 0, 0}, Radius: 1}},
		}}, map[string]struct{}{"hero-cape": {}}, true)
		if len(report.Diagnostics) != 1 || report.Diagnostics[0].Code != "scene.deformable.bone_capsule_missing_skinned_body" ||
			report.Diagnostics[0].Severity != Error || report.Diagnostics[0].Path != "deformables[0].skinnedBodyId" {
			t.Fatalf("bodyID %q: expected single missing-skinned-body capsule error, got %+v", bodyID, report.Diagnostics)
		}
	}
}

func TestDeformableBoneCapsulesMissingBodyWithPinsPreservesPinCode(t *testing.T) {
	report := validateCapsulesForTest([]scene.DeformableIR{{
		ID:             "cape-sim",
		TargetObjectID: "hero-cape",
		BonePins:       []scene.DeformableBonePin{{Vertex: 0, Joint: 0}},
		BoneCapsules:   []scene.DeformableBoneCapsule{{Joint: 0, A: [3]float64{0, 0, 0}, B: [3]float64{1, 0, 0}, Radius: 1}},
	}}, map[string]struct{}{"hero-cape": {}}, true)
	if len(report.Diagnostics) != 1 || report.Diagnostics[0].Code != "scene.deformable.bone_pin_missing_skinned_body" ||
		report.Diagnostics[0].Severity != Error || report.Diagnostics[0].Path != "deformables[0].skinnedBodyId" {
		t.Fatalf("expected single preserved missing-skinned-body pin error, got %+v", report.Diagnostics)
	}
}

func TestDeformableBoneCapsulesLimit64(t *testing.T) {
	targets := map[string]struct{}{"hero-cape": {}, "hero": {}}
	item := scene.DeformableIR{
		ID:             "cape-sim",
		TargetObjectID: "hero-cape",
		SkinnedBodyID:  "hero",
		BoneCapsules:   validCapsules(64),
	}
	if got := validateCapsulesForTest([]scene.DeformableIR{item}, targets, true); len(got.Diagnostics) != 0 {
		t.Fatalf("64 capsules: expected no diagnostics, got %+v", got.Diagnostics)
	}
	item.BoneCapsules = validCapsules(65)
	got := validateCapsulesForTest([]scene.DeformableIR{item}, targets, true)
	if len(got.Diagnostics) != 1 || got.Diagnostics[0].Code != "scene.deformable.bone_capsule_too_many" ||
		got.Diagnostics[0].Severity != Error || got.Diagnostics[0].Path != "deformables[0].boneCapsules" {
		t.Fatalf("65 capsules: expected single too-many error, got %+v", got.Diagnostics)
	}
}

func TestDeformableBoneCapsulesMalformedFields(t *testing.T) {
	report := validateCapsulesForTest([]scene.DeformableIR{{
		ID:             "cape-sim",
		TargetObjectID: "hero-cape",
		SkinnedBodyID:  "hero",
		BoneCapsules: []scene.DeformableBoneCapsule{
			{Joint: -1, A: [3]float64{math.Inf(1), 0, 0}, B: [3]float64{0, math.NaN(), 0}, Radius: 0},
			{Joint: 0, A: [3]float64{0, 0, 0}, B: [3]float64{0, 0, math.Inf(-1)}, Radius: -1},
			{Joint: 0, A: [3]float64{0, 0, 0}, B: [3]float64{0, 0, 0}, Radius: math.NaN()},
			{Joint: 0, A: [3]float64{0, 0, 0}, B: [3]float64{0, 0, 0}, Radius: math.Inf(1)},
		},
	}}, map[string]struct{}{"hero-cape": {}, "hero": {}}, true)
	want := []struct{ code, path string }{
		{"scene.deformable.bone_capsule_invalid_joint", "deformables[0].boneCapsules[0].joint"},
		{"scene.deformable.bone_capsule_invalid_a", "deformables[0].boneCapsules[0].a[0]"},
		{"scene.deformable.bone_capsule_invalid_b", "deformables[0].boneCapsules[0].b[1]"},
		{"scene.deformable.bone_capsule_invalid_radius", "deformables[0].boneCapsules[0].radius"},
		{"scene.deformable.bone_capsule_invalid_b", "deformables[0].boneCapsules[1].b[2]"},
		{"scene.deformable.bone_capsule_invalid_radius", "deformables[0].boneCapsules[1].radius"},
		{"scene.deformable.bone_capsule_invalid_radius", "deformables[0].boneCapsules[2].radius"},
		{"scene.deformable.bone_capsule_invalid_radius", "deformables[0].boneCapsules[3].radius"},
	}
	if len(report.Diagnostics) != len(want) {
		t.Fatalf("expected %d diagnostics, got %+v", len(want), report.Diagnostics)
	}
	for i, w := range want {
		d := report.Diagnostics[i]
		if d.Code != w.code || d.Path != w.path || d.Severity != Error {
			t.Errorf("diagnostic %d: got %+v, want code=%q path=%q severity=error (all: %+v)", i, d, w.code, w.path, report.Diagnostics)
		}
	}
}

func TestDeformableBoneCapsulesUnknownSkinnedBodyWarnVsStrict(t *testing.T) {
	item := scene.DeformableIR{
		ID:             "cape-sim",
		TargetObjectID: "hero-cape",
		SkinnedBodyID:  "ghost/primitive",
		BoneCapsules:   []scene.DeformableBoneCapsule{{Joint: 0, A: [3]float64{0, 0, 0}, B: [3]float64{1, 0, 0}, Radius: 1}},
	}
	targets := map[string]struct{}{"hero-cape": {}}
	if got := validateCapsulesForTest([]scene.DeformableIR{item}, targets, false); len(got.Diagnostics) != 1 ||
		got.Diagnostics[0].Code != "scene.deformable.unknown_skinned_body" || got.Diagnostics[0].Severity != Warn ||
		got.Diagnostics[0].Path != "deformables[0].skinnedBodyId" {
		t.Fatalf("non-strict: expected one warn unknown_skinned_body, got %+v", got.Diagnostics)
	}
	if got := validateCapsulesForTest([]scene.DeformableIR{item}, targets, true); len(got.Diagnostics) != 1 ||
		got.Diagnostics[0].Code != "scene.deformable.unknown_skinned_body" || got.Diagnostics[0].Severity != Error {
		t.Fatalf("strict: expected one error unknown_skinned_body, got %+v", got.Diagnostics)
	}
	// No pins and no capsules keep prior behavior: an unknown skinnedBodyId alone is silent.
	noCapsules := item
	noCapsules.BoneCapsules = nil
	if got := validateCapsulesForTest([]scene.DeformableIR{noCapsules}, targets, true); len(got.Diagnostics) != 0 {
		t.Fatalf("no boneCapsules: expected no diagnostics, got %+v", got.Diagnostics)
	}
}

func TestDeformableBoneCapsulesJSONHydratedChildStrictValid(t *testing.T) {
	data := []byte(`{
		"schema": "gosx.scene3d.ir.v1",
		"objects": [
			{"id": "hero-cape", "kind": "box", "width": 1, "height": 2, "depth": 0.05},
			{"id": "hero", "kind": "box", "width": 1, "height": 1, "depth": 1}
		],
		"deformables": [{
			"id": "cape-sim",
			"targetObjectId": "hero-cape",
			"kind": "cloth",
			"skinnedBodyId": "hero/skinned-primitive",
			"pinnedVertices": [0],
			"bonePins": [{"vertex": 0, "joint": 2, "bind": [0, 0, 0]}],
			"boneCapsules": [{"joint": 1, "a": [0, 0, 0], "b": [0, 0, 0], "radius": 0.25}]
		}]
	}`)
	report := ValidateJSON(data, Options{Strict: true})
	if !report.Valid || len(report.Diagnostics) != 0 {
		t.Fatalf("expected valid strict SceneIR, got valid=%v diagnostics=%+v", report.Valid, report.Diagnostics)
	}
}
