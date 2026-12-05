// Adapted from pixelcore, https://github.com/xikhar/pixelcore, commit
// 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.

package clockfeel

import (
	"math"
	"testing"
	"time"
)

func TestPixelcoreJitterFormulasAtConfiguredRates(t *testing.T) {
	for _, step := range []time.Duration{10 * time.Millisecond, 25 * time.Millisecond, 40 * time.Millisecond} {
		for _, tt := range []struct{ in, want float64 }{{.95, 1}, {1.08, 1}, {.48, .5}, {.55, .5}, {1.9, 2}, {2.1, 2}, {.8, .8}, {1.3, 1.3}, {0, 0}} {
			in, want := time.Duration(float64(step)*tt.in), time.Duration(float64(step)*tt.want)
			if got := Snap(in, step); got != want {
				t.Fatalf("step=%v ratio=%g: %v != %v", step, tt.in, got, want)
			}
		}
	}
}

func TestFrozenSlotsDoNotUseSlowTicks(t *testing.T) {
	s := State{}
	s.Hitstop(3)
	s.Hitstop(1)
	s.SlowMo(.25, 2)
	for range 3 {
		if !s.TakeFrozen() || s.SlowTicks != 2 {
			t.Fatal(s)
		}
	}
	if s.TakeFrozen() {
		t.Fatal("extra freeze")
	}
	s.Updated()
	if s.Scale() != .25 {
		t.Fatal(s)
	}
	s.Updated()
	if s.Scale() != 1 {
		t.Fatal(s)
	}
	for _, scale := range []float64{math.NaN(), math.Inf(1), -1, 0, 2} {
		s.SlowMo(scale, 2)
		if s.SlowTicks != 0 {
			t.Fatal("invalid scale", scale, s)
		}
	}
	if (State{SlowTicks: 1}).Valid() || (State{SlowScale: math.NaN()}).Valid() {
		t.Fatal("invalid state")
	}
}

func TestOddHalfStepRemainder(t *testing.T) {
	s := State{}
	step := time.Second / 120
	var total time.Duration
	for range 20 {
		total += s.SnapDelta(step/2, step)
	}
	if total != 10*step || s.HalfRemainder {
		t.Fatal(total, step, s)
	}
}
