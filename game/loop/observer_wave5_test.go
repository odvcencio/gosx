package loop

import (
	"testing"
	"time"
)

func TestObserveDuration(t *testing.T) {
	if ObserveDuration(nil) != nil {
		t.Fatal("ObserveDuration(nil) must return nil")
	}
	var got []time.Duration
	obs := ObserveDuration(func(d time.Duration) {
		got = append(got, d)
	})
	if obs == nil {
		t.Fatal("ObserveDuration(non-nil) returned nil")
	}
	obs.ObserveFrame(FrameEvent{Duration: 3 * time.Millisecond, Interval: 16 * time.Millisecond})
	if len(got) != 1 || got[0] != 3*time.Millisecond {
		t.Fatalf("recorded durations = %v, want [3ms]", got)
	}
}
