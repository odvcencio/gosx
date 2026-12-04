package engine

import (
	"fmt"
	"testing"
)

func TestFrameScaleReferenceTable(t *testing.T) {
	for _, tc := range []struct {
		w, h              int
		k, area           float64
		px, count, fx, fy int
		length            float64
	}{
		{640, 360, 1, 1, 12, 120, 320, 72, 46},
		{320, 180, 0.5, 0.25, 6, 30, 160, 36, 23},
		{270, 480, 0.75, 0.5625, 9, 68, 135, 96, 34.5},
		{960, 540, 1.5, 2.25, 18, 270, 480, 108, 69},
	} {
		t.Run(fmt.Sprintf("%dx%d", tc.w, tc.h), func(t *testing.T) {
			s := ScaleOf(tc.w, tc.h)
			if s.Width != tc.w || s.Height != tc.h || s.K != tc.k || s.Area != tc.area ||
				s.Px(12) != tc.px || s.Len(46) != tc.length || s.Count(120) != tc.count || s.Fx(0.5) != tc.fx || s.Fy(0.2) != tc.fy {
				t.Fatalf("reference scale mismatch: %+v Px=%d Len=%g Count=%d Fx=%d Fy=%d", s, s.Px(12), s.Len(46), s.Count(120), s.Fx(0.5), s.Fy(0.2))
			}
		})
	}
}

func TestFrameScaleEdges(t *testing.T) {
	s := ScaleOf(0, -1)
	if s.Width != 1 || s.Height != 1 || s.Px(0) != 0 || s.Px(0.01) != 1 || s.Px(-0.01) != -1 || s.Count(0) != 1 {
		t.Fatalf("scale floors: %+v", s)
	}
	s = ScaleOf(320, 180)
	if s.Px(1) != 1 || s.Px(-1) != -1 || s.Px(-3) != -2 || s.Fx(-0.5/320) != 0 || s.Fy(-0.5/180) != 0 {
		t.Fatal("pixelcore rounding semantics")
	}
}
