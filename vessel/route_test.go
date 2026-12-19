package vessel

import "testing"

func TestFlowWaitBounds(t *testing.T) {
	flow := &Flow{FreeAt: []float64{5}}
	for _, portal := range []int{-1, 1} {
		if got := flow.Wait(portal, 2); got != 0 {
			t.Errorf("Wait(%d) = %v, want 0", portal, got)
		}
	}
	if got := (*Flow)(nil).Wait(0, 0); got != 0 {
		t.Errorf("nil Flow Wait = %v, want 0", got)
	}
}

func TestFlowAdmitBounds(t *testing.T) {
	layout := &Layout{Portals: []Portal{{Kind: Stairs, Stops: []int{0, 1}, Capacity: 1, PerLevel: 2}}}
	for _, tc := range []struct {
		name   string
		layout *Layout
		flow   *Flow
		portal int
	}{
		{name: "negative portal", layout: layout, flow: &Flow{FreeAt: []float64{0}}, portal: -1},
		{name: "portal outside layout", layout: layout, flow: &Flow{FreeAt: []float64{0}}, portal: 1},
		{name: "portal outside flow", layout: layout, flow: &Flow{}, portal: 0},
		{name: "nil layout", layout: nil, flow: &Flow{FreeAt: []float64{0}}, portal: 0},
		{name: "nil flow", layout: layout, flow: nil, portal: 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			start, arrive, ok := tc.flow.Admit(tc.layout, tc.portal, 0, 1, 1, 0)
			if start != 0 || arrive != 0 || ok {
				t.Fatalf("Admit = (%v, %v, %v), want (0, 0, false)", start, arrive, ok)
			}
		})
	}
}
