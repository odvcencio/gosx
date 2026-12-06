//go:build e2e

package e2e

import "testing"

// TestPhaseAfterSkipsPhasesBeforeCountdown needs no browser: it pins which
// leading phases the rooms e2e test may see before the countdown.
func TestPhaseAfterSkipsPhasesBeforeCountdown(t *testing.T) {
	want := []string{"countdown", "running", "results"}
	for _, order := range [][]string{
		{"countdown", "running", "results"},
		{"lobby", "countdown", "running", "results"},
		{"unknown", "countdown", "running", "results"},
		{"unknown", "lobby", "countdown", "running", "results"},
	} {
		for i, phase := range want {
			if !phaseAfter(order, i, phase) {
				t.Fatalf("phaseAfter(%v, %d, %q) = false, want true", order, i, phase)
			}
		}
	}
	if phaseAfter([]string{"running", "countdown", "results"}, 0, "countdown") {
		t.Fatal("phaseAfter accepted running before countdown")
	}
}
