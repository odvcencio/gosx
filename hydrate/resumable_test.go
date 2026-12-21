package hydrate

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestResumablePolicyValidationAndReadiness(t *testing.T) {
	policies := []struct {
		policy ResumablePolicy
		ready  TriggerSignals
		want   bool
	}{
		{ResumablePolicy{Trigger: TriggerImmediate}, TriggerSignals{}, true},
		{ResumablePolicy{Trigger: TriggerVisible}, TriggerSignals{Visible: true}, true},
		{ResumablePolicy{Trigger: TriggerIdle}, TriggerSignals{}, false},
		{ResumablePolicy{Trigger: TriggerInteraction}, TriggerSignals{Interaction: true}, true},
		{ResumablePolicy{Trigger: TriggerMedia, Media: "(min-width: 40rem)"}, TriggerSignals{MediaMatches: true}, true},
	}
	for _, tc := range policies {
		if err := tc.policy.Validate(); err != nil {
			t.Errorf("Validate(%+v): %v", tc.policy, err)
		}
		if got := tc.policy.Ready(tc.ready); got != tc.want {
			t.Errorf("Ready(%+v): got %t, want %t", tc.policy, got, tc.want)
		}
	}
	for _, policy := range []ResumablePolicy{
		{Trigger: "unknown"},
		{Trigger: TriggerMedia},
		{Trigger: TriggerIdle, Media: "screen"},
	} {
		if err := policy.Validate(); err == nil {
			t.Errorf("Validate(%+v) unexpectedly succeeded", policy)
		}
	}
}

func TestSnapshotStateIsDeterministicAndResumes(t *testing.T) {
	first, err := SnapshotState(map[string]any{"z": 1, "a": []string{"x", "y"}})
	if err != nil {
		t.Fatal(err)
	}
	second, err := SnapshotState(map[string]any{"a": []string{"x", "y"}, "z": 1})
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first, second) {
		t.Fatalf("snapshots are not deterministic: %s != %s", first, second)
	}
	var restored struct {
		Z int      `json:"z"`
		A []string `json:"a"`
	}
	if err := ResumeState(first, &restored); err != nil {
		t.Fatal(err)
	}
	if restored.Z != 1 || len(restored.A) != 2 || restored.A[1] != "y" {
		t.Fatalf("restored state = %+v", restored)
	}
}

func TestResumeStateChecksEnvelopeVersionAndShape(t *testing.T) {
	for _, raw := range []string{
		`{"version":2,"state":{}}`,
		`{"version":1}`,
		`{"version":1,"state":{},"extra":true}`,
		`{"version":1,"state":{}} {}`,
	} {
		var value map[string]any
		if err := ResumeState([]byte(raw), &value); err == nil {
			t.Errorf("ResumeState(%s) unexpectedly succeeded", raw)
		}
	}
	var out struct {
		Value int `json:"value"`
	}
	if err := ResumeState([]byte(`{"version":1,"state":{"value":"wrong"}}`), &out); err == nil {
		t.Fatal("expected state type error")
	}
	if strings.Contains(string(mustSnapshot(t, 7)), " ") {
		t.Fatal("snapshot is not compact JSON")
	}
	var envelope StateSnapshot
	if err := json.Unmarshal(mustSnapshot(t, 7), &envelope); err != nil || envelope.Version != StateSnapshotVersion {
		t.Fatalf("envelope = %+v, err = %v", envelope, err)
	}
}

func mustSnapshot(t *testing.T, state any) []byte {
	t.Helper()
	data, err := SnapshotState(state)
	if err != nil {
		t.Fatal(err)
	}
	return data
}
