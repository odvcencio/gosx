package headless

import "testing"

// TestFoamLiesWhereWavesFold needs no picture: the waves of an open sea fold so rarely
// that a view shows hardly any foam.
func TestFoamLiesWhereWavesFold(t *testing.T) {
	sea := ocean{}
	sea.p[3][3] = 1
	white := func(jacobian, distance float64) (points int) {
		for i := range 400 {
			at := seaPoint{world: [3]float64{float64(i%20) * 0.7, 0, float64(i/20) * 0.7}, jacobian: jacobian}
			if sea.foam(at, distance, 3, 1e4, 1e4, nil) > 0.2 {
				points++
			}
		}
		return points
	}
	if folded, flat, far := white(0, 5), white(1, 5), white(0, 260); folded < 10 || folded > 200 || flat != 0 || far != 0 {
		t.Errorf("foam covers %d of 400 points where waves fold, %d where they don't, %d far away", folded, flat, far)
	}
}
