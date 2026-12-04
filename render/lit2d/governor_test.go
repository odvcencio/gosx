// Ported test cases from the documented rules of pixelcore,
// https://github.com/xikhar/pixelcore, commit 0f429331b51c02bf42aece0c371ec30704129adc.
// MIT License, Copyright (c) 2026 Shikhar. See THIRD_PARTY_NOTICES.md.
// Source: assets/engine/gfx/governor.js; synthetic intervals only.
package lit2d

import (
	"math"
	"testing"
	"time"
)

func testGovernor(t *testing.T, initial Quality) *Governor {
	t.Helper()
	g, err := NewGovernor(GovernorConfig{DisplayInterval: 20 * time.Millisecond, Initial: initial, WindowFrames: 10})
	if err != nil {
		t.Fatal(err)
	}
	settled(g)
	return g
}

// A visibility gap advances the caller's wall time past warm-up without adding
// a sample. Actual warm-up frame/time boundaries have their own tests below.
func settled(g *Governor) { g.Hidden(); g.Frame(time.Second) }
func feed(g *Governor, n int, dt time.Duration) {
	for i := 0; i < n; i++ {
		g.Frame(dt)
	}
}

func TestGovernorTraceTransitions(t *testing.T) {
	type phase struct {
		n      int
		dt     time.Duration
		settle bool
		want   Quality
		why    string
	}
	for _, tt := range []struct {
		name   string
		phases []phase
	}{
		{"two slow windows and useful step", []phase{{10, 30 * time.Millisecond, false, QualityHigh, ""}, {10, 30 * time.Millisecond, false, QualityMed, "slow"}, {10, 20 * time.Millisecond, true, QualityMed, "slow"}}},
		{"one busy window recovers", []phase{{10, 30 * time.Millisecond, false, QualityHigh, ""}, {10, 20 * time.Millisecond, false, QualityHigh, ""}, {10, 30 * time.Millisecond, false, QualityHigh, ""}}},
		{"hopeless skips middle tiers", []phase{{2, 400 * time.Millisecond, false, QualityHigh, ""}, {1, 400 * time.Millisecond, false, QualityFlat, "slow"}}},
		{"one dire frame", []phase{{1, 3 * time.Second, false, QualityFlat, "slow"}}},
		{"two dire frames", []phase{{1, 1500 * time.Millisecond, false, QualityHigh, ""}, {1, 1500 * time.Millisecond, false, QualityFlat, "slow"}}},
		{"hitch after a fast frame", []phase{{1, 20 * time.Millisecond, false, QualityHigh, ""}, {1, 3 * time.Second, false, QualityHigh, ""}}},
		{"useless step reverts", []phase{{20, 30 * time.Millisecond, false, QualityMed, "slow"}, {10, 30 * time.Millisecond, true, QualityHigh, "same"}, {100, 30 * time.Millisecond, true, QualityHigh, "same"}}},
		{"CPU bound emergency reverts once", []phase{{10, 100 * time.Millisecond, false, QualityFlat, "slow"}, {10, 100 * time.Millisecond, true, QualityHigh, "same"}, {100, 100 * time.Millisecond, true, QualityHigh, "same"}}},
		{"full ladder reaches flat", []phase{{20, 40 * time.Millisecond, false, QualityMed, "slow"}, {10, 20 * time.Millisecond, true, QualityMed, "slow"}, {20, 40 * time.Millisecond, false, QualityLow, "slow"}, {10, 20 * time.Millisecond, true, QualityLow, "slow"}, {20, 40 * time.Millisecond, false, QualityFlat, "slow"}, {10, 20 * time.Millisecond, true, QualityFlat, "slow"}, {100, 20 * time.Millisecond, false, QualityFlat, "slow"}}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			g := testGovernor(t, QualityHigh)
			for i, p := range tt.phases {
				if p.settle {
					settled(g)
				}
				feed(g, p.n, p.dt)
				if g.Tier() != p.want || g.Stats().Last != p.why {
					t.Fatalf("phase %d: %+v, want tier %v / %q", i, g.Stats(), p.want, p.why)
				}
			}
		})
	}
}

func TestGovernorDisplayIntervals(t *testing.T) {
	for _, tt := range []struct {
		hz         int
		fast, slow time.Duration
	}{{30, 34 * time.Millisecond, 40 * time.Millisecond}, {50, 20 * time.Millisecond, 25 * time.Millisecond}, {60, 16 * time.Millisecond, 20 * time.Millisecond}, {120, 8 * time.Millisecond, 11 * time.Millisecond}, {144, 7 * time.Millisecond, 9 * time.Millisecond}} {
		t.Run(time.Duration(tt.hz).String(), func(t *testing.T) {
			display := time.Second / time.Duration(tt.hz)
			g, err := NewGovernor(GovernorConfig{DisplayInterval: display, Initial: QualityHigh, WindowFrames: 10})
			if err != nil {
				t.Fatal(err)
			}
			settled(g)
			if math.Abs(g.Stats().ThresholdMS-ms(display)*1.11) > 1e-12 {
				t.Fatal(g.Stats())
			}
			feed(g, 30, tt.fast)
			if g.Tier() != QualityHigh {
				t.Fatal("fast native cadence downgraded", g.Stats())
			}
			feed(g, 20, tt.slow)
			if g.Tier() != QualityMed {
				t.Fatal("slow native cadence did not downgrade", g.Stats())
			}
		})
	}
}

func TestGovernorWindowBoundaries(t *testing.T) {
	t.Run("strictly more than ten percent", func(t *testing.T) {
		g := testGovernor(t, QualityHigh)
		for i := 0; i < 3; i++ {
			feed(g, 9, 20*time.Millisecond)
			feed(g, 1, 30*time.Millisecond)
		}
		if g.Stats().SlowWindows != 0 || g.Tier() != QualityHigh {
			t.Fatal(g.Stats())
		}
	})
	t.Run("strictly greater than threshold", func(t *testing.T) {
		g := testGovernor(t, QualityHigh)
		feed(g, 20, 22200*time.Microsecond)
		if g.Tier() != QualityHigh {
			t.Fatal(g.Stats())
		}
		feed(g, 20, 22201*time.Microsecond)
		if g.Tier() != QualityMed {
			t.Fatal(g.Stats())
		}
	})
	t.Run("wall time closes window", func(t *testing.T) {
		g, _ := NewGovernor(GovernorConfig{DisplayInterval: 20 * time.Millisecond, Initial: QualityHigh})
		settled(g)
		feed(g, 99, 20*time.Millisecond)
		if g.Stats().WindowFrames != 99 {
			t.Fatal(g.Stats())
		}
		g.Frame(20 * time.Millisecond)
		if g.Stats().WindowFrames != 0 || g.Stats().GoodMS != 2000 {
			t.Fatal(g.Stats())
		}
	})
	t.Run("frame count closes window", func(t *testing.T) {
		g, _ := NewGovernor(GovernorConfig{DisplayInterval: time.Second / 144, Initial: QualityHigh})
		settled(g)
		feed(g, 119, 6*time.Millisecond)
		if g.Stats().WindowFrames != 119 {
			t.Fatal(g.Stats())
		}
		g.Frame(6 * time.Millisecond)
		if g.Stats().WindowFrames != 0 || g.Stats().GoodMS != 720 {
			t.Fatal(g.Stats())
		}
	})
	t.Run("never fewer than three samples", func(t *testing.T) {
		g, _ := NewGovernor(GovernorConfig{DisplayInterval: time.Second, Initial: QualityHigh, WindowFrames: 1, Window: time.Nanosecond})
		settled(g)
		feed(g, 2, time.Millisecond)
		if g.Stats().WindowFrames != 2 {
			t.Fatal(g.Stats())
		}
		g.Frame(time.Millisecond)
		if g.Stats().WindowFrames != 0 {
			t.Fatal(g.Stats())
		}
	})
	for _, tt := range []struct {
		dt   time.Duration
		want Quality
	}{{34 * time.Millisecond, QualityMed}, {35 * time.Millisecond, QualityHigh}} {
		t.Run("fifteen percent "+tt.dt.String(), func(t *testing.T) {
			g := testGovernor(t, QualityHigh)
			feed(g, 20, 40*time.Millisecond)
			settled(g)
			feed(g, 10, tt.dt)
			if g.Tier() != tt.want {
				t.Fatal(g.Stats())
			}
		})
	}
}

func TestGovernorProbeAndBackoff(t *testing.T) {
	g := testGovernor(t, QualityLow)
	feed(g, 2000, 10*time.Millisecond)
	if g.Tier() != QualityLow || g.Stats().GoodMS != 20000 {
		t.Fatal("upgrade outside scene load", g.Stats())
	}
	for _, wantBackoff := range []int{2, 4, 8, 16, 16} {
		if g.NewScene() != QualityMed || !g.Stats().Probing {
			t.Fatal("scene did not probe", g.Stats())
		}
		settled(g)
		feed(g, 20, 30*time.Millisecond)
		if g.Tier() != QualityLow || g.Stats().Backoff != wantBackoff {
			t.Fatal("failed probe did not back off", g.Stats())
		}
		settled(g)
		feed(g, 10, 10*time.Millisecond) // verifies the useful return to low
		// One good window was counted above. Stop one window short of the new wait.
		feed(g, 2000*wantBackoff-20, 10*time.Millisecond)
		if g.NewScene() != QualityLow {
			t.Fatal("probed before backed-off deadline", g.Stats())
		}
		settled(g)
		feed(g, 10, 10*time.Millisecond)
	}
	if g.NewScene() != QualityMed {
		t.Fatal(g.Stats())
	}
	settled(g)
	feed(g, 810, 10*time.Millisecond)
	if g.Stats().Probing || g.Stats().Backoff != 1 {
		t.Fatal("successful probe did not reset backoff", g.Stats())
	}
}

func TestGovernorHoldsAndHidden(t *testing.T) {
	g, err := NewGovernor(GovernorConfig{DisplayInterval: 20 * time.Millisecond, Initial: QualityHigh, WindowFrames: 10})
	if err != nil {
		t.Fatal(err)
	}
	g.Frame(time.Millisecond)
	feed(g, 30, time.Millisecond)
	g.Hold(3)
	feed(g, 3, 10*time.Millisecond)
	if g.Stats().WindowFrames != 0 {
		t.Fatal(g.Stats())
	}
	g.Frame(10 * time.Millisecond)
	if g.Stats().WindowFrames != 1 {
		t.Fatal(g.Stats())
	}
	g.NewScene()
	g.Frame(800 * time.Millisecond)
	if g.Stats().WindowFrames != 1 {
		t.Fatal("750ms hold did not expire", g.Stats())
	}
	before := g.Stats().WindowFrames
	g.Hidden()
	g.Frame(9 * time.Second)
	g.Frame(21 * time.Second)
	g.Frame(0)
	g.Frame(-time.Second)
	if g.Stats().WindowFrames != before || g.Tier() != QualityHigh {
		t.Fatal("hidden gap was judged", g.Stats())
	}
	g.SetEnabled(false)
	feed(g, 100, 3*time.Second)
	if g.Tier() != QualityHigh {
		t.Fatal(g.Stats())
	}
	g.SetEnabled(true)
	g.Frame(time.Millisecond)
	feed(g, 30, time.Millisecond)
	if g.Stats().WindowFrames != 0 {
		t.Fatal("initial 30-frame hold", g.Stats())
	}
	g.Frame(time.Millisecond)
	if g.Stats().WindowFrames != 1 {
		t.Fatal(g.Stats())
	}
}

func TestGovernorFloorBaselineAndBounds(t *testing.T) {
	g := testGovernor(t, QualityFlat)
	feed(g, 10, 30*time.Millisecond)
	if g.Stats().ThresholdMS != 39 {
		t.Fatal("floor did not set baseline", g.Stats())
	}
	g, err := NewGovernor(GovernorConfig{DisplayInterval: 20 * time.Millisecond, Initial: QualityHigh, Floor: QualityLow, Ceiling: QualityMed})
	if err != nil {
		t.Fatal(err)
	}
	settled(g)
	if g.Tier() != QualityMed {
		t.Fatal("initial not clamped")
	}
	g.Frame(3 * time.Second)
	if g.Tier() != QualityLow {
		t.Fatal("ignored configured floor")
	}
	for _, c := range []GovernorConfig{{Initial: QualityHigh}, {DisplayInterval: time.Second, Initial: QualityAuto}, {DisplayInterval: time.Second, Initial: QualityHigh, Floor: QualityMed, Ceiling: QualityLow}, {DisplayInterval: time.Second, Initial: QualityHigh, Window: -1}, {DisplayInterval: time.Second, Initial: QualityHigh, Floor: 99}} {
		if _, err := NewGovernor(c); err == nil {
			t.Fatalf("accepted invalid config %+v", c)
		}
	}
}

func TestGovernorLongFrameMean(t *testing.T) {
	g := testGovernor(t, QualityFlat)
	g.Frame(20 * time.Millisecond)
	g.Frame(500 * time.Millisecond)
	feed(g, 8, 20*time.Millisecond)
	// Best floor mean caps 500 to 250: (9*20+250)/10 = 43 ms.
	// The reported/verification mean keeps the real 500: 68 ms.
	if g.Stats().AverageMS != 68 || math.Abs(g.Stats().ThresholdMS-55.9) > 1e-12 {
		t.Fatal(g.Stats())
	}
}

func TestStartQuality(t *testing.T) {
	for _, tt := range []struct {
		w, h   int
		device DeviceClass
		want   Quality
	}{{320, 180, DeviceIntegrated, QualityHigh}, {320, 180, DevicePhone, QualityMed}, {640, 360, DeviceIntegrated, QualityMed}, {640, 360, DevicePhone, QualityLow}, {960, 540, DeviceIntegrated, QualityLow}, {960, 540, DevicePhone, QualityFlat}, {math.MaxInt, math.MaxInt, DeviceIntegrated, QualityLow}} {
		if got := StartQuality(tt.w, tt.h, tt.device, false, true); got != tt.want {
			t.Errorf("%+v: %v", tt, got)
		}
		if StartQuality(tt.w, tt.h, tt.device, true, true) != QualityFlat || StartQuality(tt.w, tt.h, tt.device, false, false) != QualityFlat {
			t.Fatal("capability floor ignored")
		}
	}
}
