package gamepad

import (
	"testing"

	"m31labs.dev/gosx/game"
)

func TestPollDisconnectReleasesHeldButtonsAndAxes(t *testing.T) {
	input := game.NewInput(
		game.Button("jump", "button0"),
		game.Axis("move.x", "axis0", 1),
	)
	poller := NewPoller(Config{PlayerID: "p1", Deadzone: 0.1})

	poller.Poll(fakeSource{pads: []State{standardPad(0, "pad-a", []float64{1}, []float64{0.8, 0})}}, input)
	if !input.Down("jump") || input.Action("move.x").Value <= 0 {
		t.Fatalf("expected held button & axis before disconnect, got jump=%+v move.x=%+v", input.Action("jump"), input.Action("move.x"))
	}
	input.EndFrame()

	poller.Poll(fakeSource{pads: nil}, input)
	if input.Down("jump") {
		t.Fatalf("expected jump released after disconnect, got %+v", input.Action("jump"))
	}
	if !input.Released("jump") {
		t.Fatalf("expected jump Released edge after disconnect, got %+v", input.Action("jump"))
	}
	if v := input.Action("move.x").Value; v != 0 {
		t.Fatalf("expected move.x reset to 0 after disconnect, got %v", v)
	}
	var releaseEvents int
	for _, ev := range input.Events() {
		if ev.Value == 0 && ev.DeviceID == "pad-a" && ev.PlayerID == "p1" {
			releaseEvents++
		}
	}
	if releaseEvents != 2 {
		t.Fatalf("expected 2 zero release events on disconnect, got %d (%+v)", releaseEvents, input.Events())
	}
}

func TestPollPreservesSlowAnalogRampsAndExactEndpoints(t *testing.T) {
	input := game.NewInput(game.Axis("aim.x", "axis0", 1))
	poller := NewPoller(Config{})

	src := fakeSource{pads: []State{standardPad(0, "pad-a", nil, []float64{0.5, 0})}}
	poller.Poll(src, input)
	input.EndFrame()

	// Accumulate sub-epsilon steps (0.0004 raw -> ~0.00047 after default radial
	// deadzone scaling); the third poll reaches ~0.00141 >= changeEpsilon relative
	// to the last emitted value.
	for step := 1; step <= 2; step++ {
		src.pads[0].Axes[0] = 0.5 + float64(step)*0.0004
		poller.Poll(src, input)
		if len(input.Events()) != 0 {
			t.Fatalf("step %d: expected no emit below cumulative epsilon, got %+v", step, input.Events())
		}
		input.EndFrame()
	}

	src.pads[0].Axes[0] = 0.5 + 3*0.0004
	poller.Poll(src, input)
	if len(input.Events()) != 1 {
		t.Fatalf("step 3: expected cumulative slow ramp emit, got %+v", input.Events())
	}
	input.EndFrame()

	// Exact endpoints (0, 1, -1) emit even when within changeEpsilon of previous.
	src.pads[0].Axes[0] = 1 - changeEpsilon/2
	poller.Poll(src, input)
	input.EndFrame()

	src.pads[0].Axes[0] = 1
	poller.Poll(src, input)
	if got := len(input.Events()); got != 1 || input.Events()[0].Value != 1 {
		t.Fatalf("expected exact endpoint 1 to emit, got %+v", input.Events())
	}
}
