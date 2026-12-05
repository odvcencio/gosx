package tile2d

import (
	"math"
	"testing"
)

var tileSizes = []int{1, 3, 5, 8, 16, 24}

func TestRectSolidAcrossTileSizes(t *testing.T) {
	for _, T := range tileSizes {
		w := testWorld(t, T,
			"......",
			"......",
			"..##..",
			"######",
		)
		m := w.Map
		cases := []struct {
			name       string
			x, y, w, h int
			want       bool
		}{
			{"free air", T, 0, T, T, false},
			{"on top of block", 2 * T, T, T, T, false},
			{"into block", 2 * T, T + 1, T, T, T >= 1},
			{"left wall", -1, 0, 1, 1, true},
			{"right wall", 6 * T, 0, 1, 1, true},
			{"ceiling", 0, -1, 1, 1, true},
			{"below the floor row is open", 0, 4 * T, 4, 4, false},
			{"empty size", 2 * T, 2 * T, 0, 5, false},
			{"huge rect hits wall", -1 << 30, 0, 1 << 31, 1, true},
		}
		for _, c := range cases {
			if got := m.RectSolid(c.x, c.y, c.w, c.h); got != c.want {
				t.Errorf("T=%d %s: RectSolid = %v, want %v", T, c.name, got, c.want)
			}
		}
	}
}

func TestOutsideOpen(t *testing.T) {
	g, _ := ParseGrid([]string{"..", "##"}, nil, 8)
	m := NewMap(g, Options{Outside: OutsideOpen})
	if m.RectSolid(-5, -5, 3, 3) || m.RectSolid(100, 0, 3, 3) {
		t.Fatal("open outside must be empty")
	}
	if !m.RectSolid(0, 8, 2, 2) {
		t.Fatal("tiles still collide")
	}
}

// slope pixel counts must match the formula for every tile size.
func TestSlopesAreUnitExact(t *testing.T) {
	for _, T := range tileSizes {
		w := testWorld(t, T, "/\\", "..")
		m := w.Map
		for lx := 0; lx < T; lx++ {
			for ly := 0; ly < T; ly++ {
				wantR := ly >= T-1-lx
				wantL := ly >= lx // the '\' tile is at tx=1
				if got := m.SolidCell(lx, ly); got != wantR {
					t.Fatalf("T=%d slopeR (%d,%d) = %v want %v", T, lx, ly, got, wantR)
				}
				if got := m.SolidCell(T+lx, ly); got != wantL {
					t.Fatalf("T=%d slopeL (%d,%d) = %v want %v", T, lx, ly, got, wantL)
				}
				// a 1x1 RectSolid must agree with the cell test
				if m.RectSolid(lx, ly, 1, 1) != wantR || m.RectSolid(T+lx, ly, 1, 1) != wantL {
					t.Fatalf("T=%d RectSolid disagrees with SolidCell at (%d,%d)", T, lx, ly)
				}
			}
		}
		if y := m.SlopeY(0, 0, 0); y != T-1 {
			t.Errorf("T=%d SlopeY(slopeR, left col) = %d, want %d", T, y, T-1)
		}
		if y := m.SlopeY(1, 0, T); y != 0 {
			t.Errorf("T=%d SlopeY(slopeL, left col) = %d, want 0", T, y)
		}
	}
}

// RectSolid must equal an any-cell scan of SolidCell.
func TestRectSolidMatchesCellScan(t *testing.T) {
	w := testWorld(t, 5,
		"..../#....",
		"...//#..\\.",
		"..///-.\\\\H",
		"##########",
	)
	m := w.Map
	for x := -2; x < 55; x += 3 {
		for y := -2; y < 25; y += 2 {
			for rw := 1; rw <= 7; rw += 3 {
				for rh := 1; rh <= 9; rh += 4 {
					want := false
					for cx := x; cx < x+rw && !want; cx++ {
						for cy := y; cy < y+rh && !want; cy++ {
							want = m.SolidCell(cx, cy)
						}
					}
					outside := x < 0 || x+rw > m.PxW() || y < 0
					if got := m.RectSolid(x, y, rw, rh); got != (want || outside) {
						t.Fatalf("RectSolid(%d,%d,%d,%d) = %v, scan = %v outside = %v", x, y, rw, rh, got, want, outside)
					}
				}
			}
		}
	}
}

func TestSolidAtFloatCoordinates(t *testing.T) {
	w := testWorld(t, 8, "#.", "..")
	var q interface{ SolidAt(x, y float64) bool } = w.Map
	cases := []struct {
		x, y float64
		want bool
	}{
		{0, 0, true}, {7.99, 7.99, true}, {8, 0, false}, {-0.01, 0, true}, // left wall
		{3, 8, false}, {math.NaN(), 0, false}, {math.Inf(1), 0, true}, {0, math.Inf(1), false},
	}
	for _, c := range cases {
		if got := q.SolidAt(c.x, c.y); got != c.want {
			t.Errorf("SolidAt(%v,%v) = %v, want %v", c.x, c.y, got, c.want)
		}
	}
	q = w // the world satisfies the same interface
	if !q.SolidAt(1, 1) {
		t.Fatal("world SolidAt")
	}
}

func TestOneWayAndLadderTops(t *testing.T) {
	for _, T := range []int{5, 8} {
		w := testWorld(t, T,
			"...",
			".H.",
			".H.",
			"-H-",
			"...",
		)
		m := w.Map
		if !m.OneWayAt(0, 3*T, T) {
			t.Errorf("T=%d: one-way top missing", T)
		}
		if m.OneWayAt(0, 3*T+1, T) {
			t.Errorf("T=%d: one-way top only on the tile edge", T)
		}
		if !m.OneWayTop(1, 1) {
			t.Errorf("T=%d: ladder top is a one-way top", T)
		}
		if !m.OneWayTop(1, 3) {
			t.Errorf("T=%d: ladder crossing a one-way row holds a walker", T)
		}
		if m.OneWayTop(1, 2) {
			t.Errorf("T=%d: mid-ladder is not a top", T)
		}
		cx, ok := m.ClimbAt(0, T, 3*T, T)
		if !ok || cx != T+T/2 {
			t.Errorf("T=%d: ClimbAt = %d,%v", T, cx, ok)
		}
		if _, ok := m.ClimbAt(0, 0, T, 5*T); ok {
			t.Errorf("T=%d: column 0 has nothing to climb", T)
		}
	}
}

func TestGroundBelowAndCeiling(t *testing.T) {
	w := testWorld(t, 8,
		"......",
		"...#..",
		"..../.",
		"######",
	)
	m := w.Map
	if y, ok := m.GroundBelow(1, 0, 64); !ok || y != 24 {
		t.Errorf("GroundBelow flat = %d,%v", y, ok)
	}
	if y, ok := m.GroundBelow(3*8+2, 0, 64); !ok || y != 8 {
		t.Errorf("GroundBelow block = %d,%v", y, ok)
	}
	if _, ok := m.GroundBelow(1, 0, 4); ok {
		t.Error("GroundBelow beyond maxDist must fail")
	}
	if y, ok := m.CeilingAbove(3*8+2, 20, 40); !ok || y != 15 {
		t.Errorf("CeilingAbove = %d,%v", y, ok)
	}
}

func TestSetResetAndUserKinds(t *testing.T) {
	const ice = KindUser + 1
	w := testWorld(t, 8, "..", "..")
	m := w.Map
	var got [3]int
	m.OnChange = func(tx, ty int, k, prev Kind) { got = [3]int{tx, ty, int(k)<<8 | int(prev)} }
	if m.SetKindFlags(KindSolid, 0) {
		t.Fatal("built-in kinds are fixed")
	}
	if !m.SetKindFlags(ice, FlagBlocks) {
		t.Fatal("user kind flags")
	}
	v := m.Version()
	if !m.Set(1, 1, ice) || m.Set(1, 1, ice) || m.Set(5, 5, ice) {
		t.Fatal("Set return values")
	}
	if m.Version() != v+1 || got != [3]int{1, 1, int(ice) << 8} {
		t.Fatalf("version %d, change %v", m.Version(), got)
	}
	if !m.RectSolid(8, 8, 1, 1) {
		t.Fatal("user kind with FlagBlocks must block")
	}
	m.Set(1, 1, KindUser+2) // a user kind with no flags does not block
	if m.RectSolid(8, 8, 1, 1) {
		t.Fatal("user kind with no flags must not block")
	}
	m.Reset()
	if m.Kind(1, 1) != KindEmpty {
		t.Fatal("Reset must restore the authored kinds")
	}
}

func TestRaycast(t *testing.T) {
	for _, T := range []int{5, 8, 16} {
		w := testWorld(t, T,
			"........",
			"....#...",
			"......\\.",
			"########",
		)
		m := w.Map
		ft := float64(T)
		h := m.Raycast(0.5*ft, 1.5*ft, 7*ft, 1.5*ft, 0)
		if !h.Hit || h.TX != 4 || h.TY != 1 || h.NX != -1 || h.Kind != KindSolid {
			t.Errorf("T=%d: hit = %+v", T, h)
		}
		if math.Abs(h.X-4*ft) > 1e-9 {
			t.Errorf("T=%d: hit x = %v want %v", T, h.X, 4*ft)
		}
		if h := m.Raycast(0, 0.5*ft, 4*ft, 0.5*ft, 0); h.Hit {
			t.Errorf("T=%d: clear ray hit %+v", T, h)
		}
		if h := m.Raycast(0.5*ft, 0.5*ft, 0.5*ft, 3.5*ft, 0); !h.Hit || h.TY != 3 || h.NY != -1 {
			t.Errorf("T=%d: downward ray = %+v", T, h)
		}
		// a ray starting inside a solid reports a zero normal at t = 0
		if h := m.Raycast(4.5*ft, 1.5*ft, 6*ft, 1.5*ft, 0); !h.Hit || h.T != 0 || h.NX != 0 {
			t.Errorf("T=%d: inside start = %+v", T, h)
		}
		if h := m.Raycast(math.NaN(), 0, 1, 1, 0); h.Hit {
			t.Error("NaN ray must not hit")
		}
		if !m.LineOfSight(0.5*ft, 0.5*ft, 7*ft, 0.5*ft) || m.LineOfSight(0.5*ft, 1.5*ft, 7*ft, 1.5*ft) {
			t.Errorf("T=%d: LineOfSight", T)
		}
	}
}

func TestRaycastSlopeAndOneWay(t *testing.T) {
	w := testWorld(t, 8, "....", "..-.", "..\\.", "....")
	m := w.Map
	// a ray that crosses the slope tile through its empty half passes, through its filled half hits
	h := m.Raycast(2*8+1, 2*8+0.5, 2*8+1, 3*8-0.5, 0)
	if !h.Hit {
		t.Fatalf("down through slope fill: %+v", h)
	}
	if h := m.Raycast(2*8+7, 2*8+0.5, 2*8+7, 2*8+2, 0); h.Hit {
		t.Fatalf("empty corner of slope hit: %+v", h)
	}
	if m.Raycast(2*8+4, 0.5, 2*8+4, 1*8+4, 0).Hit {
		t.Fatal("one-way must not block without RayOneWay")
	}
	if !m.Raycast(2*8+4, 0.5, 2*8+4, 1*8+4, RayOneWay).Hit {
		t.Fatal("one-way must block a downward ray with RayOneWay")
	}
	if m.Raycast(2*8+4, 1*8+4, 2*8+4, 0.5, RayOneWay).Hit {
		t.Fatal("one-way must pass an upward ray")
	}
}
