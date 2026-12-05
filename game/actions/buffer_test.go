package actions

import (
	"testing"
	"time"
)

func TestBufferAgesOnTicksAndConsumesOnce(t *testing.T) {
	for _, step := range []time.Duration{10 * time.Millisecond, 25 * time.Millisecond, time.Second / 120} {
		m, tk := tickMap()
		b := NewBuffer(tk, step)
		press(m, Key("Space"))
		m.Update(frame)
		if b.BufferedTicks("jump", 3) {
			t.Fatal("press visible before delivery")
		}
		// Several drawn frames do not consume buffered tick age.
		m.Update(frame)
		m.Update(frame)
		tk.Tick()
		for age := 0; age < 4; age++ {
			if age > 0 {
				tk.Tick()
			}
			want := age < 3
			if b.BufferedTicks("jump", 3) != want || b.Buffered("jump", 3*step) != want {
				t.Fatalf("step=%v age=%d want=%v", step, age, want)
			}
			if b.BufferedTicks("missing", 3) || b.BufferedTicks("jump", 0) || b.Buffered("jump", 0) {
				t.Fatal("missing/empty window")
			}
		}
		release(m, Key("Space"))
		m.Update(frame)
		press(m, Key("Space"))
		m.Update(frame)
		tk.Tick()
		if !b.Buffered("jump", step) {
			t.Fatal("new press did not rearm")
		}
		b.Consume("jump")
		b.Consume("jump")
		if b.BufferedTicks("jump", 100) {
			t.Fatal("press consumed twice")
		}
		m.Update(frame)
		tk.Tick()
		if b.BufferedTicks("jump", 100) {
			t.Fatal("held level rearmed buffer")
		}
	}
}

func TestBufferPulseClearCancelAndDetach(t *testing.T) {
	_, tk := tickMap()
	b := NewBuffer(tk, 10*time.Millisecond)
	tk.Pulse("menu")
	tk.Tick()
	if !b.BufferedTicks("menu", 1) {
		t.Fatal("pulse missing")
	}
	tk.Tick()
	if !b.Buffered("menu", 11*time.Millisecond) || b.Buffered("menu", 10*time.Millisecond) {
		t.Fatal("strict age boundary")
	}
	tk.Clear()
	if b.BufferedTicks("menu", 100) {
		t.Fatal("clear retained press")
	}
	tk.record(Edge{Name: "jump", Kind: PressEdge})
	tk.record(Edge{Name: "jump", Kind: ReleaseEdge, Canceled: true})
	tk.Tick()
	if b.BufferedTicks("jump", 100) {
		t.Fatal("canceled press retained")
	}
	b.Detach()
	tk.Pulse("menu")
	tk.Tick()
	if b.BufferedTicks("menu", 100) {
		t.Fatal("detached buffer heard pulse")
	}
}

// Character.Step's retained level-based buffer refreshes on a held Jump and
// checks jumpTimer before decrementing. Its last positive timer therefore
// survives one more update than this edge-based age window.
func TestCharacterBufferIsNotEquivalent(t *testing.T) {
	_, tk := tickMap()
	b := NewBuffer(tk, 10*time.Millisecond)
	tk.Pulse("jump")
	tk.Tick()
	timer := .02
	for age := 1; age <= 2; age++ {
		tk.Tick()
		wantJump := timer > 0
		timer -= .01
		if age == 2 && (!wantJump || b.Buffered("jump", 20*time.Millisecond)) {
			t.Fatal("fixture must distinguish character expiry")
		}
	}
}
