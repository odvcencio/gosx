package gamepad

import (
	"math"
	"testing"

	"m31labs.dev/gosx/game"
)

type fakeSource struct {
	pads []State
}

func (f fakeSource) Gamepads() []State { return f.pads }

func standardPad(index int, id string, buttons, axes []float64) State {
	return State{Index: index, ID: id, Mapping: "standard", Buttons: buttons, Axes: axes}
}

func TestPollAppliesButtonPressAsBoundAction(t *testing.T) {
	input := game.NewInput(game.Button("jump", "button0"))
	poller := NewPoller(Config{})

	src := fakeSource{pads: []State{standardPad(0, "pad-1", []float64{1}, nil)}}
	poller.Poll(src, input)
	if !input.Down("jump") || !input.Pressed("jump") {
		t.Fatalf("expected jump down+pressed, got %+v", input.Action("jump"))
	}

	input.EndFrame()
	// Held steady: no change, so Pressed should not re-trigger.
	poller.Poll(src, input)
	if !input.Down("jump") || input.Pressed("jump") {
		t.Fatalf("expected jump held without re-pressing, got %+v", input.Action("jump"))
	}

	input.EndFrame()
	src.pads[0].Buttons = []float64{0}
	poller.Poll(src, input)
	if input.Down("jump") || !input.Released("jump") {
		t.Fatalf("expected jump released, got %+v", input.Action("jump"))
	}
}

func TestPollSkipsUnchangedValuesBelowEpsilon(t *testing.T) {
	input := game.NewInput(game.Button("jump", "button0"))
	poller := NewPoller(Config{})
	src := fakeSource{pads: []State{standardPad(0, "pad-1", []float64{0.5}, nil)}}
	poller.Poll(src, input)
	input.EndFrame()

	// A change smaller than changeEpsilon must not re-fire the binding.
	src.pads[0].Buttons = []float64{0.5 + changeEpsilon/2}
	poller.Poll(src, input)
	if len(input.Events()) != 0 {
		t.Fatalf("expected no events for a sub-epsilon change, got %v", input.Events())
	}
}

func TestPollAppliesRadialDeadzoneToStickPair(t *testing.T) {
	input := game.NewInput(game.Axis("move.x", "axis0", 1), game.Axis("move.y", "axis1", 1))
	poller := NewPoller(Config{Deadzone: 0.2})

	// Inside the deadzone: both axes should read as exactly zero, so no
	// event should fire at all past the initial zero baseline.
	src := fakeSource{pads: []State{standardPad(0, "pad-1", nil, []float64{0.1, 0.1})}}
	poller.Poll(src, input)
	if len(input.Events()) != 0 {
		t.Fatalf("expected no events inside the deadzone, got %v", input.Events())
	}

	input.EndFrame()
	src.pads[0].Axes = []float64{1, 0}
	poller.Poll(src, input)
	action := input.Action("move.x")
	if !action.Down || action.Value <= 0.99 {
		t.Fatalf("expected move.x near full deflection, got %+v", action)
	}
	if v := input.Action("move.y").Value; v != 0 {
		t.Fatalf("expected move.y to stay at 0, got %v", v)
	}
}

func TestPollRampsSmoothlyAcrossDeadzoneBoundary(t *testing.T) {
	x, y := applyRadialDeadzone(0.15, 0, 0.15)
	if x != 0 || y != 0 {
		t.Fatalf("expected exactly zero at the deadzone boundary, got (%v,%v)", x, y)
	}
	x, _ = applyRadialDeadzone(1, 0, 0.15)
	if math.Abs(x-1) > 1e-9 {
		t.Fatalf("expected full deflection to remain 1, got %v", x)
	}
}

func TestPollIgnoresNonStandardMappingByDefault(t *testing.T) {
	input := game.NewInput(game.Button("jump", "button0"))
	poller := NewPoller(Config{})
	pad := standardPad(0, "weird-pad", []float64{1}, nil)
	pad.Mapping = ""
	poller.Poll(fakeSource{pads: []State{pad}}, input)
	if input.Down("jump") {
		t.Fatal("expected non-standard mapping to be ignored")
	}
}

func TestPollAllowNonStandardOptIn(t *testing.T) {
	input := game.NewInput(game.Button("jump", "button0"))
	poller := NewPoller(Config{AllowNonStandard: true})
	pad := standardPad(0, "weird-pad", []float64{1}, nil)
	pad.Mapping = ""
	poller.Poll(fakeSource{pads: []State{pad}}, input)
	if !input.Down("jump") {
		t.Fatal("expected non-standard mapping to be honored with AllowNonStandard")
	}
}

func TestPollResetsEdgeStateOnGamepadSwap(t *testing.T) {
	input := game.NewInput(game.Button("jump", "button0"))
	poller := NewPoller(Config{})
	src := fakeSource{pads: []State{standardPad(0, "pad-a", []float64{1}, nil)}}
	poller.Poll(src, input)
	input.EndFrame()

	// A different pad takes slot 0. Its resting value happens to be 0, so
	// pad-a's held button is released under pad-a's device ID, not pad-b's.
	src.pads[0] = standardPad(0, "pad-b", []float64{0}, nil)
	poller.Poll(src, input)
	if input.Down("jump") {
		t.Fatal("held button from replaced pad stayed down after swap")
	}
	events := input.Events()
	if len(events) != 1 {
		t.Fatalf("expected one release on gamepad swap, got %v", events)
	}
	if events[0].DeviceID != "pad-a" || events[0].Code != "button0" || events[0].Value != 0 {
		t.Fatalf("release not attributed to old pad: %+v", events[0])
	}
	for _, ev := range events {
		if ev.DeviceID == "pad-b" {
			t.Fatalf("release attributed to replacement pad: %+v", ev)
		}
	}
}

func TestApplyRadialDeadzoneDiagonalFullDeflection(t *testing.T) {
	for _, c := range []struct{ x, y float64 }{{1, 0}, {1, 1}, {0.6, 0.8}} {
		x, y := applyRadialDeadzone(c.x, c.y, 0.2)
		if mag := math.Hypot(x, y); mag > 1+1e-9 || math.Abs(mag-1) > 1e-9 {
			t.Errorf("(%v,%v): magnitude = %v, want 1", c.x, c.y, mag)
		}
		// Direction preserved: y/x ratio matches the input's.
		if c.x != 0 && math.Abs(y/x-c.y/c.x) > 1e-9 {
			t.Errorf("(%v,%v) -> (%v,%v): direction changed", c.x, c.y, x, y)
		}
	}
}

func TestPollShrinkingSampleReleasesRemovedControlsOnce(t *testing.T) {
	input := game.NewInput(game.Button("jump", "button1"), game.Axis("move.y", "axis1", 1))
	poller := NewPoller(Config{Deadzone: 0.1})
	src := fakeSource{pads: []State{
		standardPad(0, "pad-a", []float64{0, 1}, []float64{0, 1}),
		standardPad(1, "pad-b", []float64{0, 1}, []float64{0, 1}),
	}}
	poller.Poll(src, input)
	input.EndFrame()

	// pad-a reports shorter arrays. Removed controls must be neutralized,
	// without disturbing the other connected pad.
	src.pads[0] = standardPad(0, "pad-a", []float64{0}, []float64{0})
	poller.Poll(src, input)
	events := input.Events()
	if len(events) != 2 {
		t.Fatalf("expected only the two removed controls to be released, got %+v", events)
	}
	releases := make(map[string]int)
	for _, event := range events {
		if event.DeviceID == "pad-a" && event.Value == 0 {
			if event.Code == "button1" || event.Code == "axis1" {
				releases[event.Code]++
			}
		}
	}
	if releases["button1"] != 1 || releases["axis1"] != 1 {
		t.Fatalf("expected one button1 and axis1 release for pad-a, got %+v", input.Events())
	}
	input.EndFrame()

	// Disconnect pad-a after the shrink. Its removed controls must not be
	// released a second time, and pad-b remains present and unchanged.
	src.pads = src.pads[1:]
	poller.Poll(src, input)
	if len(input.Events()) != 0 {
		t.Fatalf("expected no duplicate release or event for pad-b, got %+v", input.Events())
	}
}

func TestPollDropsDisconnectedSlotState(t *testing.T) {
	input := game.NewInput(game.Button("jump", "button0"))
	poller := NewPoller(Config{})
	poller.Poll(fakeSource{pads: []State{standardPad(0, "pad-a", []float64{1}, nil)}}, input)
	if len(poller.buttons) != 1 {
		t.Fatalf("expected tracked state for one pad, got %d", len(poller.buttons))
	}
	poller.Poll(fakeSource{pads: nil}, input)
	if len(poller.buttons) != 0 || len(poller.connectedID) != 0 {
		t.Fatalf("expected disconnect to clear tracked state, got buttons=%d ids=%d", len(poller.buttons), len(poller.connectedID))
	}
}

func TestPollStampsConfiguredPlayerID(t *testing.T) {
	input := game.NewInput(game.Button("jump", "button0"))
	poller := NewPoller(Config{PlayerID: "p1"})
	poller.Poll(fakeSource{pads: []State{standardPad(0, "pad-a", []float64{1}, nil)}}, input)
	if got := input.Action("jump").Source; got != "button0" {
		t.Fatalf("action source = %q, want button0", got)
	}
	events := input.Events()
	if len(events) != 1 || events[0].PlayerID != "p1" {
		t.Fatalf("expected event stamped with player p1, got %+v", events)
	}
}

type fixedSource []State

func (s fixedSource) Gamepads() []State { return s }

// Steady-state polling allocates nothing, whether the pad is idle or moving.
func TestPollerSteadyStateAllocatesNothing(t *testing.T) {
	pad := State{Index: 0, ID: "pad", Mapping: "standard", Buttons: make([]float64, 17), Axes: make([]float64, 4)}
	var source Source = fixedSource{pad} // converted once: boxing a slice allocates
	input := game.NewInput()
	poller := NewPoller(Config{})
	step := 0
	poll := func() {
		step++
		pad.Buttons[0] = float64(step % 2)
		pad.Axes[0] = float64(step%3) / 2
		poller.Poll(source, input)
		input.EndFrame()
	}
	for i := 0; i < 8; i++ {
		poll()
	}
	if allocs := testing.AllocsPerRun(500, poll); allocs != 0 {
		t.Fatalf("Poll allocated %v times per call", allocs)
	}
	if len(input.Events()) != 0 {
		t.Fatal("EndFrame must clear the polled events")
	}
}
