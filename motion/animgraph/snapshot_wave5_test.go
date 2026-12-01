package animgraph

import (
	"math"
	"reflect"
	"testing"
)

func TestSnapshotRestoreDeterminismAndIsolation(t *testing.T) {
	prog := mustProgram(t, locomotion())
	in := prog.New("hero")

	// Drive the graph into an active transition + Blend1D + action overlay.
	in.SetFloat("speed", 2.7)
	for i := 0; i < 8; i++ {
		in.Step(frameDT)
	}
	if !in.PlayAction("Hit", ActionOptions{Layer: 0, BlendIn: 0.1, BlendOut: 0.15, Rate: 1}) {
		t.Fatal("PlayAction Hit failed")
	}
	for i := 0; i < 5; i++ {
		in.Step(frameDT)
	}

	snap := in.Snapshot()

	// Reference branch from snap onward.
	in.SetTrigger("jump")
	var refStates []StateInfo
	var refSamples [][]Sample
	var refCurves []float64
	var refEvents [][]FiredEvent
	for i := 0; i < 12; i++ {
		in.Step(frameDT)
		refStates = append(refStates, in.State(0))
		refSamples = append(refSamples, append([]Sample(nil), in.Samples(0)...))
		refCurves = append(refCurves, in.Curve("leftFootIK"))
		refEvents = append(refEvents, append([]FiredEvent(nil), in.Events()...))
	}

	// Restore and diverge first to ensure no backing-slice aliasing with snap or later steps.
	if err := in.Restore(snap); err != nil {
		t.Fatalf("Restore(snap): %v", err)
	}
	if len(in.Events()) != 0 {
		t.Fatalf("Restore did not clear queued events: %+v", in.Events())
	}
	in.SetFloat("speed", 0)
	for i := 0; i < 20; i++ {
		in.Step(frameDT)
	}

	// Restore again from the untouched snapshot and replay exact reference inputs.
	if err := in.Restore(snap); err != nil {
		t.Fatalf("second Restore(snap): %v", err)
	}
	in.SetTrigger("jump")
	for i := 0; i < 12; i++ {
		in.Step(frameDT)
		if got := in.State(0); !reflect.DeepEqual(got, refStates[i]) {
			t.Fatalf("step %d State = %+v, want %+v", i, got, refStates[i])
		}
		if got := in.Samples(0); len(got) != len(refSamples[i]) || (len(got) > 0 && !reflect.DeepEqual(got, refSamples[i])) {
			t.Fatalf("step %d Samples = %+v, want %+v", i, got, refSamples[i])
		}
		if got := in.Curve("leftFootIK"); math.Float64bits(got) != math.Float64bits(refCurves[i]) {
			t.Fatalf("step %d Curve = %v, want %v", i, got, refCurves[i])
		}
		if got := in.Events(); len(got) != len(refEvents[i]) || (len(got) > 0 && !reflect.DeepEqual(got, refEvents[i])) {
			t.Fatalf("step %d Events = %+v, want %+v", i, got, refEvents[i])
		}
	}
}

func TestRestoreRejectsIncompatibleAndNil(t *testing.T) {
	prog := mustProgram(t, locomotion())
	in := prog.New("hero")

	var nilInst *Instance
	if err := nilInst.Restore(Snapshot{}); err == nil {
		t.Fatal("expected error restoring nil instance")
	}
	if err := in.Restore(Snapshot{}); err == nil {
		t.Fatal("expected error restoring zero/incompatible snapshot")
	}

	otherGraph := locomotion()
	otherGraph.Params = append(otherGraph.Params, Param{Name: "extra", Kind: Float})
	otherProg := mustProgram(t, otherGraph)
	otherInst := otherProg.New("other")
	if err := in.Restore(otherInst.Snapshot()); err == nil {
		t.Fatal("expected error restoring snapshot from different Program")
	}
}
