package preview

import (
	"testing"

	"m31labs.dev/gosx/scene"
)

// TestSheenLightsTheEdgeOfFabric looks at a black ball in an even light.
func TestSheenLightsTheEdgeOfFabric(t *testing.T) {
	look := func(edit func(*scene.StandardMaterial)) (middle, edge [3]uint8) {
		picture := coatedBall(t, 0, "#808080", edit)
		a, b := picture.RGBAAt(50, 50), picture.RGBAAt(12, 50)
		return [3]uint8{a.R, a.G, a.B}, [3]uint8{b.R, b.G, b.B}
	}
	red := &[3]float64{1, 0, 0}
	if _, edge := look(func(m *scene.StandardMaterial) {}); edge != [3]uint8{} {
		t.Errorf("without sheen the edge shows %v", edge)
	}
	if middle, edge := look(func(m *scene.StandardMaterial) { m.Sheen = 1 }); edge[0] < middle[0]+20 || edge[0] != edge[2] {
		t.Errorf("white sheen shows %v in the middle and %v at the edge", middle, edge)
	}
	// A color alone counts as full sheen.
	_, full := look(func(m *scene.StandardMaterial) { m.SheenColor = red })
	if _, half := look(func(m *scene.StandardMaterial) { m.SheenColor, m.Sheen = red, 0.5 }); full[0] < half[0]+20 || full[1] != 0 {
		t.Errorf("red sheen shows %v, at half strength %v", full, half)
	}
	if middle, _ := look(func(m *scene.StandardMaterial) { m.Sheen, m.SheenRoughness = 1, scene.Float(1) }); middle[0] < 40 {
		t.Errorf("rough fibers show %v in the middle, want them to light the whole ball", middle)
	}
}

func TestSheenFollowsTheLightAndDimsTheBase(t *testing.T) {
	picture := coatedBall(t, 1, "#000000", func(m *scene.StandardMaterial) { m.Sheen = 1 })
	if lit, side, dark := picture.RGBAAt(87, 50).R, picture.RGBAAt(70, 50).R, picture.RGBAAt(12, 50).R; lit < side+5 || dark != 0 {
		t.Errorf("the edge at the light shows %d, the surface beside it %d, the edge behind %d", lit, side, dark)
	}
	red := coatedBall(t, 0, "#808080", func(m *scene.StandardMaterial) {
		m.Color, m.SheenColor, m.SheenRoughness = "#00ff00", &[3]float64{1, 0, 0}, scene.Float(1)
	}).RGBAAt(14, 50)
	bare := coatedBall(t, 0, "#808080", func(m *scene.StandardMaterial) { m.Color = "#00ff00" }).RGBAAt(14, 50)
	if red.G+30 > bare.G {
		t.Errorf("the green below red sheen shows %d, bare it shows %d", red.G, bare.G)
	}
}
