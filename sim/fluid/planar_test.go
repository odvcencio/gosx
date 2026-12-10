package fluid

import "testing"

func TestPlanarDyeCorrectionKeepsASharperFront(t *testing.T) {
	g, err := New([3]int{32, 18, 1}, 1)
	if err != nil {
		t.Fatal(err)
	}
	for y := range 18 {
		for x := 1; x < 32; x++ {
			g.SetFaceVelocity(0, [3]int{x, y, 0}, 1)
		}
	}
	for y := 5; y < 14; y++ {
		for x := 8; x < 16; x++ {
			g.SetDensity([3]int{x, y, 0}, 1)
		}
	}
	g.SetSolid([3]int{16, 9, 0}, true)
	g.advectPlanarDye(.37, 1)
	if front := g.density[9*32+8]; front <= .67 || front >= 1 {
		t.Fatalf("front should be sharper than the first-order value .63: %g", front)
	}
	for i, value := range g.density {
		if value < 0 || value > 1 || (g.solid[i] && value != 0) {
			t.Fatalf("density escaped its source bounds at %d: %g", i, value)
		}
	}
}
