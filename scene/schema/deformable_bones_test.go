package schema

import (
	"math"
	"testing"

	"m31labs.dev/gosx/scene"
)

func validateBonesForTest(items []scene.DeformableIR, targets map[string]struct{}, strict bool) *Report {
	report := &Report{}
	validateDeformables(report, items, func(id, path string, required bool) {}, targets, Options{Strict: strict})
	return report
}

func TestDeformableBonePinsValidHydratedChildAndStaticCoincidence(t *testing.T) {
	report := validateBonesForTest([]scene.DeformableIR{{
		ID:             "cape-sim",
		TargetObjectID: "hero-cape",
		Kind:           scene.DeformableCloth,
		SkinnedBodyID:  "hero/cape-primitive",
		PinnedVertices: []int{0, 2},
		BonePins: []scene.DeformableBonePin{
			{Vertex: 0, Joint: 1, Bind: [3]float64{0, 1, 2}},
			{Vertex: 2, Joint: 3, Bind: [3]float64{-1, 0.5, 2}},
		},
	}}, map[string]struct{}{"hero-cape": {}, "hero": {}}, true)
	if len(report.Diagnostics) != 0 {
		t.Fatalf("expected no diagnostics (static pins may coincide with bone pins; hydrated child root is known), got %+v", report.Diagnostics)
	}
}

func TestDeformableBonePinsMissingSkinnedBody(t *testing.T) {
	for _, bodyID := range []string{"", "  \t "} {
		report := validateBonesForTest([]scene.DeformableIR{{
			ID:             "cape-sim",
			TargetObjectID: "hero-cape",
			SkinnedBodyID:  bodyID,
			BonePins:       []scene.DeformableBonePin{{Vertex: 0, Joint: 0}},
		}}, map[string]struct{}{"hero-cape": {}}, true)
		if len(report.Diagnostics) != 1 || report.Diagnostics[0].Code != "scene.deformable.bone_pin_missing_skinned_body" ||
			report.Diagnostics[0].Severity != Error || report.Diagnostics[0].Path != "deformables[0].skinnedBodyId" {
			t.Fatalf("bodyID %q: expected single missing-skinned-body error, got %+v", bodyID, report.Diagnostics)
		}
	}
}

func TestDeformableBonePinsInvalidAndDuplicate(t *testing.T) {
	report := validateBonesForTest([]scene.DeformableIR{{
		ID:             "cape-sim",
		TargetObjectID: "hero-cape",
		SkinnedBodyID:  "hero",
		BonePins: []scene.DeformableBonePin{
			{Vertex: -1, Joint: -2, Bind: [3]float64{math.Inf(1), 0, 0}},
			{Vertex: 3, Joint: 0, Bind: [3]float64{0, math.NaN(), 0}},
			{Vertex: 3, Joint: 1, Bind: [3]float64{0, 0, math.Inf(-1)}},
		},
	}}, map[string]struct{}{"hero-cape": {}, "hero": {}}, true)
	want := []struct{ code, path string }{
		{"scene.deformable.bone_pin_invalid_vertex", "deformables[0].bonePins[0].vertex"},
		{"scene.deformable.bone_pin_invalid_joint", "deformables[0].bonePins[0].joint"},
		{"scene.deformable.bone_pin_invalid_bind", "deformables[0].bonePins[0].bind[0]"},
		{"scene.deformable.bone_pin_invalid_bind", "deformables[0].bonePins[1].bind[1]"},
		{"scene.deformable.bone_pin_invalid_bind", "deformables[0].bonePins[2].bind[2]"},
		{"scene.deformable.bone_pin_duplicate_vertex", "deformables[0].bonePins[2].vertex"},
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

func TestDeformableBonePinsUnknownSkinnedBodyWarnVsStrict(t *testing.T) {
	item := scene.DeformableIR{
		ID:             "cape-sim",
		TargetObjectID: "hero-cape",
		SkinnedBodyID:  "ghost/primitive",
		BonePins:       []scene.DeformableBonePin{{Vertex: 0, Joint: 0}},
	}
	targets := map[string]struct{}{"hero-cape": {}}
	if got := validateBonesForTest([]scene.DeformableIR{item}, targets, false); len(got.Diagnostics) != 1 ||
		got.Diagnostics[0].Code != "scene.deformable.unknown_skinned_body" || got.Diagnostics[0].Severity != Warn {
		t.Fatalf("non-strict: expected one warn unknown_skinned_body, got %+v", got.Diagnostics)
	}
	if got := validateBonesForTest([]scene.DeformableIR{item}, targets, true); len(got.Diagnostics) != 1 ||
		got.Diagnostics[0].Code != "scene.deformable.unknown_skinned_body" || got.Diagnostics[0].Severity != Error {
		t.Fatalf("strict: expected one error unknown_skinned_body, got %+v", got.Diagnostics)
	}
	// No-bone declarations keep prior behavior: an unknown skinnedBodyId alone is silent.
	noBones := item
	noBones.BonePins = nil
	if got := validateBonesForTest([]scene.DeformableIR{noBones}, targets, true); len(got.Diagnostics) != 0 {
		t.Fatalf("no bonePins: expected no diagnostics, got %+v", got.Diagnostics)
	}
}

func TestDeformableBonePinsJSONHydratedChildStrictValid(t *testing.T) {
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
			"bonePins": [{"vertex": 0, "joint": 2, "bind": [0, 0, 0]}]
		}]
	}`)
	report := ValidateJSON(data, Options{Strict: true})
	if !report.Valid || len(report.Diagnostics) != 0 {
		t.Fatalf("expected valid strict SceneIR, got valid=%v diagnostics=%+v", report.Valid, report.Diagnostics)
	}
}
