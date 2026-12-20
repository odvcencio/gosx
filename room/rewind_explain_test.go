package room

import (
	"math"
	"testing"
)

func TestRewindExplainReportsClampInterpolationAndHit(t *testing.T) {
	buffer := NewHitboxRewindBuffer(RewindConfig{Capacity: 4, MaxRewindTicks: 10})
	for tick, x := range []float64{0, 10} {
		buffer.RecordCapsules(uint64(tick*10), 7, [3]float64{x, 0, 0}, HitboxCapsule{
			PartID: 1, A: [3]float64{x, 0, 0}, B: [3]float64{x, 2, 0}, Radius: 0.5,
		})
	}
	explanation, ok := buffer.ExplainRewindRaycast(5, [3]float64{5, 1, -5}, [3]float64{0, 0, 1}, 20, 0)
	if !ok || explanation.Reason != "hit" || !explanation.Hit.Hit {
		t.Fatalf("explanation = %+v, ok=%v", explanation, ok)
	}
	if explanation.RequestedTick != 5 || explanation.ClampedTick != 5 || explanation.LowerTick != 0 || explanation.UpperTick != 10 || explanation.Alpha != 0.5 {
		t.Fatalf("unexpected frame diagnostics: %+v", explanation)
	}
}

func TestRewindExplainReportsMissAndInvalidInput(t *testing.T) {
	buffer := NewHitboxRewindBuffer(RewindConfig{})
	buffer.RecordCapsules(3, 9, [3]float64{}, HitboxCapsule{PartID: 2, A: [3]float64{100, 0, 0}, B: [3]float64{100, 2, 0}, Radius: 1})
	miss, ok := buffer.ExplainRewindRaycast(1, [3]float64{0, 1, -5}, [3]float64{0, 0, 1}, 20, 0)
	if !ok || miss.Reason != "miss" || miss.RequestedTick != 1 || miss.ClampedTick != 3 || miss.LowerTick != 3 || miss.UpperTick != 3 {
		t.Fatalf("miss explanation = %+v, ok=%v", miss, ok)
	}
	invalid, ok := buffer.ExplainRewindRaycast(math.NaN(), [3]float64{}, [3]float64{0, 0, 1}, 20, 0)
	if ok || invalid.Reason != "invalid_tick" {
		t.Fatalf("invalid explanation = %+v, ok=%v", invalid, ok)
	}
}
