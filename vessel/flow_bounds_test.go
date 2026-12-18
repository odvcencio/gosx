package vessel

import "testing"

func flowBoundsLayout() Layout {
	return Layout{
		Decks:   []Deck{{}, {}},
		Portals: []Portal{{Kind: Stairs, Stops: []int{0, 1}, Capacity: 2, PerLevel: 3}},
	}
}

func TestFlowWaitBounds(t *testing.T) {
	if (*Flow)(nil).Wait(0, 0) != 0 || (&Flow{}).Wait(0, 0) != 0 {
		t.Fatal("empty flow wait should be zero")
	}
	f := &Flow{FreeAt: []float64{5}}
	for _, i := range []int{-1, 1} {
		if got := f.Wait(i, 0); got != 0 {
			t.Fatalf("Wait(%d) = %v", i, got)
		}
	}
	if got := f.Wait(0, 2); got != 3 {
		t.Fatalf("valid wait = %v, want 3", got)
	}
}

func TestFlowAdmitBoundsAndMismatch(t *testing.T) {
	l := flowBoundsLayout()
	for _, tc := range []struct {
		name             string
		f                *Flow
		layout           *Layout
		portal, from, to int
	}{
		{"nil flow", nil, &l, 0, 0, 1},
		{"nil layout", &Flow{FreeAt: []float64{7}}, nil, 0, 0, 1},
		{"mismatch", &Flow{}, &l, 0, 0, 1},
		{"negative portal", &Flow{FreeAt: []float64{7}}, &l, -1, 0, 1},
		{"past flow", &Flow{FreeAt: []float64{7}}, &l, 1, 0, 1},
		{"negative deck", &Flow{FreeAt: []float64{7}}, &l, 0, -1, 1},
		{"past deck", &Flow{FreeAt: []float64{7}}, &l, 0, 0, 2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before := []float64(nil)
			if tc.f != nil {
				before = append(before, tc.f.FreeAt...)
			}
			if _, _, ok := tc.f.Admit(tc.layout, tc.portal, tc.from, tc.to, 1, 0); ok {
				t.Fatal("invalid admission succeeded")
			}
			if tc.f != nil && len(before) > 0 && tc.f.FreeAt[0] != before[0] {
				t.Fatal("invalid admission modified flow")
			}
		})
	}
	f := l.NewFlow()
	start, arrive, ok := f.Admit(&l, 0, 0, 1, 2, 4)
	if !ok || start != 4 || arrive != 8 || f.FreeAt[0] != 5 {
		t.Fatalf("valid admission = (%v, %v, %v), FreeAt=%v", start, arrive, ok, f.FreeAt)
	}
}

func TestFlowWaitAndAdmitMismatchedLayout(t *testing.T) {
	l := flowBoundsLayout()
	f := &Flow{FreeAt: []float64{9, 10}}
	if _, _, ok := f.Admit(&l, 0, 0, 1, 1, 0); ok {
		t.Fatal("mismatched flow admitted")
	}
	if f.FreeAt[0] != 9 || f.FreeAt[1] != 10 {
		t.Fatal("mismatched admission modified flow")
	}
}

func TestRouteWithAbsentAndMismatchedFlow(t *testing.T) {
	l := flowBoundsLayout()
	without, ok := l.Route(0, 0, 0, 1, 0, 0, RouteOptions{})
	if !ok {
		t.Fatal("route without flow failed")
	}
	mismatched, ok := l.Route(0, 0, 0, 1, 0, 0, RouteOptions{Flow: &Flow{}})
	if !ok || mismatched.Time != without.Time {
		t.Fatalf("mismatched optional flow changed route: %v, %v", mismatched, ok)
	}
	if _, ok := (*Layout)(nil).Route(0, 0, 0, 1, 0, 0, RouteOptions{}); ok {
		t.Fatal("nil layout routed")
	}
}
