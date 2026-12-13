package scene

import (
	"testing"

	"m31labs.dev/gosx/scene/capability"
)

// TestDiffSceneEmptyAllocFree: an idle diff of two empty scenes must not
// allocate. Regression for the 6288 B/op / 38 allocs that came from boxing
// nil collections, marshaling empty environments, and escaping SceneIR
// copies through the remount policy closures.
func TestDiffSceneEmptyAllocFree(t *testing.T) {
	allocs := testing.AllocsPerRun(100, func() {
		diff := DiffScene(SceneIR{}, SceneIR{}, DiffOptions{})
		if len(diff.Commands) != 0 || len(diff.RemountFields) != 0 {
			t.Fatalf("empty diff produced %#v", diff)
		}
	})
	if allocs != 0 {
		t.Fatalf("DiffScene(empty, empty) allocated %v times per run, want 0", allocs)
	}
}

// Both sides carrying non-nil empty collections is also idle: empty slices
// encode as [] on both sides and empty record lists emit nothing.
func TestDiffSceneEmptyCollectionsAllocFree(t *testing.T) {
	previous := SceneIR{
		Groups:             []GroupIR{},
		Objects:            []ObjectIR{},
		Models:             []ModelIR{},
		QualityLadder:      []QualityRungIR{},
		PointQualityGroups: map[string]string{},
		ShaderLib:          map[string]string{},
		ModelTemplates:     map[string]ModelTemplateIR{},
	}
	next := previous
	// Fresh empty collections (distinct backing/nilness-identical) per side.
	next.Groups = []GroupIR{}
	next.Objects = []ObjectIR{}
	next.Models = []ModelIR{}
	next.QualityLadder = []QualityRungIR{}
	next.PointQualityGroups = map[string]string{}
	next.ShaderLib = map[string]string{}
	next.ModelTemplates = map[string]ModelTemplateIR{}

	allocs := testing.AllocsPerRun(100, func() {
		diff := DiffScene(previous, next, DiffOptions{})
		if len(diff.Commands) != 0 || len(diff.RemountFields) != 0 {
			t.Fatalf("empty-collection diff produced %#v", diff)
		}
	})
	if allocs != 0 {
		t.Fatalf("DiffScene with both-empty collections allocated %v times per run, want 0", allocs)
	}
}

// nil != non-nil empty for JSON: null vs [] / {}. The idle fast paths must
// preserve that distinction rather than treating both empty forms as equal.
func TestDiffSceneNilVsEmptyCollectionsChanged(t *testing.T) {
	cases := []struct {
		name string
		prev SceneIR
		next SceneIR
	}{
		{"Groups nil to empty", SceneIR{}, SceneIR{Groups: []GroupIR{}}},
		{"Groups empty to nil", SceneIR{Groups: []GroupIR{}}, SceneIR{}},
		{"Models nil to empty", SceneIR{}, SceneIR{Models: []ModelIR{}}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			diff := DiffScene(tc.prev, tc.next, DiffOptions{})
			if len(diff.Commands) == 0 {
				t.Fatalf("nil vs empty collection change produced no command: %#v", diff)
			}
		})
	}

	// Remount-side maps: nil to empty is a change, empty to empty is not.
	if got := DiffScene(SceneIR{}, SceneIR{ShaderLib: map[string]string{}}, DiffOptions{}); len(got.RemountFields) != 1 || got.RemountFields[0] != "ShaderLib" {
		t.Fatalf("ShaderLib nil->empty remount = %v, want [ShaderLib]", got.RemountFields)
	}
	if got := DiffScene(SceneIR{ShaderLib: map[string]string{}}, SceneIR{ShaderLib: map[string]string{}}, DiffOptions{}); len(got.RemountFields) != 0 {
		t.Fatalf("ShaderLib empty->empty remount = %v, want none", got.RemountFields)
	}
	// Pointer remount fields: both nil is idle, nil to a zero value is a change.
	if got := DiffScene(SceneIR{}, SceneIR{GPUDriven: &GPUDrivenIR{}}, DiffOptions{}); len(got.RemountFields) != 1 || got.RemountFields[0] != "GPUDriven" {
		t.Fatalf("GPUDriven nil->zero remount = %v, want [GPUDriven]", got.RemountFields)
	}
	if got := DiffScene(SceneIR{}, SceneIR{BackendCaps: &capability.BackendCaps{}}, DiffOptions{}); len(got.RemountFields) != 1 || got.RemountFields[0] != "BackendCaps" {
		t.Fatalf("BackendCaps nil->zero remount = %v, want [BackendCaps]", got.RemountFields)
	}
}

// The direct remount evaluation must keep the policy table's stable sorted
// order and naming, across every remount field changed at once.
func TestDiffSceneRemountFieldsDirectStableOrder(t *testing.T) {
	next := SceneIR{
		Schema:                "other",
		ShadowMaxPixels:       4096,
		GPUDriven:             &GPUDrivenIR{Occlusion: true},
		QualityLadder:         []QualityRungIR{{Name: "low"}},
		QualityStartRung:      2,
		PointQualityGroups:    map[string]string{"dust": "props"},
		ComputeGraphs:         []ComputeGraphIR{{ID: "g"}},
		Deformables:           []DeformableIR{{ID: "d"}},
		ShaderLib:             map[string]string{"k": "v"},
		ModelTemplates:        map[string]ModelTemplateIR{"k": {}},
		MotionProgram:         []byte{1},
		MaterialMotionProgram: []byte{2},
	}
	diff := DiffScene(SceneIR{}, next, DiffOptions{})
	want := []string{"ComputeGraphs", "Deformables", "GPUDriven", "MaterialMotionProgram", "ModelTemplates", "MotionProgram", "PointQualityGroups", "QualityLadder", "QualityStartRung", "Schema", "ShaderLib", "ShadowMaxPixels"}
	if len(diff.RemountFields) != len(want) {
		t.Fatalf("RemountFields = %v, want %v", diff.RemountFields, want)
	}
	for i := range want {
		if diff.RemountFields[i] != want[i] {
			t.Fatalf("RemountFields = %v, want %v", diff.RemountFields, want)
		}
	}
	// Cross-check the direct path against the policy table closures.
	previous := SceneIR{}
	viaTable := sceneIRRemountFields(&previous, &next)
	if len(viaTable) != len(diff.RemountFields) {
		t.Fatalf("policy table = %v, direct = %v", viaTable, diff.RemountFields)
	}
	for i := range viaTable {
		if viaTable[i] != diff.RemountFields[i] {
			t.Fatalf("policy table = %v, direct = %v", viaTable, diff.RemountFields)
		}
	}
}

// Two zero environments encode identically under the reference marshal
// comparison, which is what licenses the IsZero fast path; a non-zero
// environment still goes through the reference comparison.
func TestEnvironmentJSONChangedZeroEquivalence(t *testing.T) {
	var zeroA, zeroB EnvironmentIR
	if !sceneRecordJSONEqual(zeroA, zeroB) {
		t.Fatal("reference comparison: two zero environments must encode equally")
	}
	if environmentJSONChanged(zeroA, zeroB) {
		t.Fatal("environmentJSONChanged(zero, zero) = changed, want unchanged")
	}
	changed := zeroB
	changed.AmbientIntensity = 0.42
	if !environmentJSONChanged(zeroA, changed) {
		t.Fatal("environmentJSONChanged(zero, non-zero) = unchanged, want changed")
	}
}
