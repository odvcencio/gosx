package actions

import (
	"testing"
	"time"
)

func TestSwipeFiresOnceAtTheDistance(t *testing.T) {
	var s Swipe
	s.Down(1, 100, 100)
	if _, ok := s.Move(1, 100, 140); ok {
		t.Fatal("a stroke of 40 px fired before 56")
	}
	if d, ok := s.Move(1, 102, 160); !ok || d != DirDown {
		t.Fatalf("a downward stroke gave %v %v", d, ok)
	}
	if _, ok := s.Move(1, 102, 300); ok {
		t.Fatal("a stroke fired twice with Repeat off")
	}
	if !s.Up(1) {
		t.Fatal("Up did not report that the stroke had fired")
	}
	if s.Active() != 0 {
		t.Fatalf("%d strokes left after Up", s.Active())
	}
}

func TestSwipeDirections(t *testing.T) {
	for _, c := range []struct {
		dx, dy float64
		want   Direction
	}{{-80, 5, DirLeft}, {80, -5, DirRight}, {4, -80, DirUp}, {-4, 80, DirDown}} {
		var s Swipe
		s.Down(7, 0, 0)
		if d, ok := s.Move(7, c.dx, c.dy); !ok || d != c.want {
			t.Errorf("stroke %+v: %v %v, want %v", c, d, ok, c.want)
		}
	}
}

func TestSwipeDiagonalWaitsToStraighten(t *testing.T) {
	var s Swipe
	s.Down(1, 0, 0)
	if _, ok := s.Move(1, 70, 60); ok {
		t.Fatal("a diagonal stroke fired")
	}
	if d, ok := s.Move(1, 130, 60); !ok || d != DirRight {
		t.Fatalf("the straightened stroke gave %v %v", d, ok)
	}
}

func TestSwipeRepeatFiresEachDistance(t *testing.T) {
	s := Swipe{Repeat: true}
	s.Down(1, 0, 0)
	n := 0
	for y := 10.0; y <= 200; y += 10 {
		if d, ok := s.Move(1, 0, y); ok {
			if d != DirDown {
				t.Fatalf("direction %v", d)
			}
			n++
		}
	}
	if n != 3 {
		t.Fatalf("a 200 px drag fired %d times, want 3 (every 56 px)", n)
	}
}

func TestSwipeFingersAreIndependent(t *testing.T) {
	var s Swipe
	s.Down(1, 0, 0)
	s.Down(2, 0, 0)
	if _, ok := s.Move(1, 0, 80); !ok {
		t.Fatal("finger 1 did not fire")
	}
	if _, ok := s.Move(2, 0, 20); ok {
		t.Fatal("finger 2 fired on finger 1's travel")
	}
	if s.Up(2) {
		t.Fatal("finger 2 reported a fired stroke")
	}
}

func TestDetentsCutMotionIntoSteps(t *testing.T) {
	d := Detents{}
	frame := 16 * time.Millisecond
	if got := d.Update(40, frame); got != 0 {
		t.Fatalf("40 of 100 gave %d steps", got)
	}
	if got := d.Update(70, frame); got != 1 {
		t.Fatalf("110 in all gave %d steps, want 1", got)
	}
	if got := d.Update(-100, frame); got != 0 && got != -1 {
		t.Fatalf("a reversal gave %d", got)
	}
}

func TestDetentsReversalDropsTheCarry(t *testing.T) {
	d := Detents{}
	d.Update(90, time.Millisecond)
	if got := d.Update(-100, time.Millisecond); got != -1 {
		t.Fatalf("a full notch back after a nearly full notch forward gave %d, want -1", got)
	}
}

func TestDetentsForgetAStillNudge(t *testing.T) {
	d := Detents{}
	d.Update(60, time.Millisecond)
	for range 20 {
		d.Update(0, 16*time.Millisecond)
	}
	if got := d.Update(60, time.Millisecond); got != 0 {
		t.Fatalf("a nudge after a pause stepped (%d): the carry was not cleared", got)
	}
}

func TestDetentsStepAndSeveralNotches(t *testing.T) {
	d := Detents{Step: 3}
	if got := d.Update(9, time.Millisecond); got != 3 {
		t.Fatalf("9 of 3 gave %d steps, want 3", got)
	}
	d.Reset()
	if got := d.Update(2, time.Millisecond); got != 0 {
		t.Fatalf("2 of 3 gave %d steps", got)
	}
}
