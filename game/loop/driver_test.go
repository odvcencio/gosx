package loop

import (
	"testing"
	"time"

	"m31labs.dev/gosx/game"
)

func newCountingRuntime(t *testing.T, fixedStep time.Duration) (*game.Runtime, *int) {
	t.Helper()
	count := 0
	system := game.Func("count", game.PhaseFixedUpdate, func(*game.Context) error {
		count++
		return nil
	})
	rt := game.New(game.Config{
		FixedStep:   fixedStep,
		MaxSubsteps: 10,
		MaxDelta:    time.Second,
		Systems:     []game.System{system},
	})
	return rt, &count
}

func TestDriverStepsRuntimeOnEachFiredFrame(t *testing.T) {
	rt, fixedSteps := newCountingRuntime(t, 10*time.Millisecond)
	source := NewManualFrameSource()
	d := New(rt, source)

	renders := 0
	d.Start(func(alpha float64, frame game.Frame) { renders++ })

	if !source.Pending() {
		t.Fatal("expected Start to request the first frame")
	}
	source.Fire(0)
	source.Fire(10) // 10ms delta -> exactly one fixed step
	source.Fire(25) // 15ms delta -> one more fixed step, 5ms carries over

	if renders != 3 {
		t.Fatalf("renders = %d, want 3", renders)
	}
	if *fixedSteps != 2 {
		t.Fatalf("fixed steps = %d, want 2", *fixedSteps)
	}
}

func TestDriverFirstFrameHasZeroDelta(t *testing.T) {
	rt, fixedSteps := newCountingRuntime(t, 10*time.Millisecond)
	source := NewManualFrameSource()
	d := New(rt, source)

	var firstFrame game.Frame
	first := true
	d.Start(func(alpha float64, frame game.Frame) {
		if first {
			firstFrame = frame
			first = false
		}
	})
	source.Fire(1000) // first callback: no prior timestamp, so delta must be 0.

	if firstFrame.Delta != 0 {
		t.Fatalf("first frame delta = %s, want 0", firstFrame.Delta)
	}
	if *fixedSteps != 0 {
		t.Fatalf("fixed steps after first frame = %d, want 0", *fixedSteps)
	}
}

func TestDriverSkipsStepAndRenderWhileHidden(t *testing.T) {
	rt, _ := newCountingRuntime(t, 10*time.Millisecond)
	source := NewManualFrameSource()
	d := New(rt, source)

	renders := 0
	var lastFrame game.Frame
	d.Start(func(alpha float64, frame game.Frame) {
		renders++
		lastFrame = frame
	})
	source.Fire(0)
	if renders != 1 {
		t.Fatalf("renders after first visible frame = %d, want 1", renders)
	}

	source.SetHidden(true)
	source.Fire(500) // large gap while hidden: must not turn into one huge Step.
	source.Fire(510)
	if renders != 1 {
		t.Fatalf("renders while hidden = %d, want 1 (unchanged)", renders)
	}
	if !source.Pending() {
		t.Fatal("expected driver to keep requesting frames while hidden")
	}

	source.SetHidden(false)
	source.Fire(520)
	if renders != 2 {
		t.Fatalf("renders after becoming visible = %d, want 2", renders)
	}
	if lastFrame.Delta != 0 {
		t.Fatalf("first visible-again frame delta = %s, want 0 (no catch-up jump)", lastFrame.Delta)
	}
}

func TestDriverPauseAndHiddenResumePreservesQueuedInput(t *testing.T) {
	var pressed []bool
	input := game.NewInput(game.Key("jump", "Space"))
	rt := game.New(game.Config{
		FixedStep:   10 * time.Millisecond,
		MaxSubsteps: 10,
		MaxDelta:    time.Second,
		Input:       input,
		Systems: []game.System{
			game.Func("input", game.PhaseFixedUpdate, func(ctx *game.Context) error {
				pressed = append(pressed, ctx.Input.Pressed("jump"))
				return nil
			}),
		},
	})
	source := NewManualFrameSource()
	d := New(rt, source)
	var frames []game.Frame
	d.Start(func(_ float64, frame game.Frame) { frames = append(frames, frame) })

	source.Fire(0)
	rt.SetPaused(true)
	source.Fire(10)
	if !frames[len(frames)-1].Paused || frames[len(frames)-1].FixedSteps != 0 {
		t.Fatalf("paused frame = %+v, want paused with no fixed steps", frames[len(frames)-1])
	}

	source.SetHidden(true)
	source.Fire(1000)
	rt.Input().Apply(game.InputEvent{Kind: game.EventKeyDown, Code: "Space"})
	source.Fire(1010)
	rt.SetPaused(false)
	source.Fire(2000)

	source.SetHidden(false)
	source.Fire(3000)
	firstVisible := frames[len(frames)-1]
	if firstVisible.Delta != 0 || firstVisible.FixedSteps != 0 {
		t.Fatalf("first visible frame = %+v, want zero delta and no catch-up steps", firstVisible)
	}
	if len(pressed) != 0 {
		t.Fatalf("fixed updates on zero-delta visible frame = %d, want 0", len(pressed))
	}

	source.Fire(3010)
	if frame := frames[len(frames)-1]; frame.Delta != 10*time.Millisecond || frame.FixedSteps != 1 {
		t.Fatalf("next frame = %+v, want one 10ms fixed step without catch-up", frame)
	}
	source.Fire(3020)
	if len(pressed) != 2 || !pressed[0] || pressed[1] {
		t.Fatalf("fixed-step pressed edges = %v, want [true false]", pressed)
	}
}

func TestDriverStopCancelsPendingFrame(t *testing.T) {
	rt, _ := newCountingRuntime(t, 10*time.Millisecond)
	source := NewManualFrameSource()
	d := New(rt, source)
	d.Start(func(float64, game.Frame) {})
	if !source.Pending() {
		t.Fatal("expected a pending frame after Start")
	}
	d.Stop()
	if source.Pending() {
		t.Fatal("expected Stop to cancel the pending frame")
	}
	if source.Fire(1000) {
		t.Fatal("expected Fire to report no pending callback after Stop")
	}
}

func TestDriverStartTwiceIsANoOp(t *testing.T) {
	rt, _ := newCountingRuntime(t, 10*time.Millisecond)
	source := NewManualFrameSource()
	d := New(rt, source)
	calls := 0
	d.Start(func(float64, game.Frame) { calls++ })
	d.Start(func(float64, game.Frame) { calls += 100 }) // must not replace the first render func mid-flight in a way that breaks single-flight scheduling
	source.Fire(0)
	source.Fire(10)
	if calls >= 100 {
		t.Fatalf("second Start call should have been a no-op, calls=%d", calls)
	}
}

func TestDriverOnErrorReceivesStepError(t *testing.T) {
	boom := errFixture{}
	system := game.Func("boom", game.PhaseUpdate, func(*game.Context) error { return boom })
	rt := game.New(game.Config{FixedStep: 10 * time.Millisecond, Systems: []game.System{system}})
	source := NewManualFrameSource()
	d := New(rt, source)
	var gotErr error
	d.OnError = func(err error) { gotErr = err }
	d.Start(nil)
	source.Fire(0)
	source.Fire(10)
	if gotErr != boom {
		t.Fatalf("OnError = %v, want %v", gotErr, boom)
	}
}

type errFixture struct{}

func (errFixture) Error() string { return "boom" }

func TestDriverRunWhileHiddenKeepsSteppingWithoutACatchUpJump(t *testing.T) {
	rt, fixedSteps := newCountingRuntime(t, 10*time.Millisecond)
	source := NewManualFrameSource()
	d := New(rt, source)
	d.RunWhileHidden = true

	renders := 0
	var lastFrame game.Frame
	d.Start(func(alpha float64, frame game.Frame) { renders++; lastFrame = frame })
	source.Fire(0)
	source.SetHidden(true)
	source.Fire(10) // hidden, but the simulation must keep its clock
	source.Fire(20)
	source.Fire(30)
	if renders != 4 {
		t.Fatalf("renders = %d, want 4: a RunWhileHidden driver advances on hidden frames", renders)
	}
	if *fixedSteps != 3 {
		t.Fatalf("fixed steps = %d, want 3 (one per 10 ms frame, hidden or not)", *fixedSteps)
	}
	if lastFrame.Delta != 10*time.Millisecond {
		t.Fatalf("hidden frame delta = %s, want 10ms", lastFrame.Delta)
	}
}

func TestDriverDefaultStillPausesWhileHidden(t *testing.T) {
	rt, _ := newCountingRuntime(t, 10*time.Millisecond)
	source := NewManualFrameSource()
	d := New(rt, source)
	if d.RunWhileHidden {
		t.Fatal("RunWhileHidden must default to false so existing games keep pausing")
	}
}

type alphaSource struct {
	*ManualFrameSource
	alphas []float64
}

func (s *alphaSource) SetFrameAlpha(alpha float64) { s.alphas = append(s.alphas, alpha) }

// A source that implements host.FrameAlphaSink gets every frame's alpha after
// the render callback, inside the frame.
func TestDriverReportsAlphaToTheFrameSource(t *testing.T) {
	rt := game.New(game.Config{FixedStep: 10 * time.Millisecond})
	source := &alphaSource{ManualFrameSource: NewManualFrameSource()}
	d := New(rt, source)
	var rendered []float64
	d.Start(func(alpha float64, _ game.Frame) { rendered = append(rendered, alpha) })
	source.Fire(0)
	source.Fire(15)
	source.Fire(20)
	if len(source.alphas) != 3 || source.alphas[1] != rendered[1] || source.alphas[1] != 0.5 || source.alphas[2] != 0 {
		t.Fatalf("alphas %v, rendered %v", source.alphas, rendered)
	}
}
