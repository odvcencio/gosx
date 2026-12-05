package tile2d

import "testing"

func TestParseGrid(t *testing.T) {
	g, err := ParseGrid([]string{
		"..@.",
		"#-H",
		"",
	}, map[rune]Cell{'m': {KindEmpty, 7}}, 6)
	if err != nil {
		t.Fatal(err)
	}
	if g.W != 4 || g.H != 3 || g.Tile != 6 {
		t.Fatalf("size %dx%d tile %d", g.W, g.H, g.Tile)
	}
	cases := []struct {
		tx, ty int
		want   Cell
	}{
		{0, 1, Cell{KindSolid, 1}},
		{1, 1, Cell{KindOneWay, 1}},
		{2, 1, Cell{KindLadder, 0}},
		{3, 1, Cell{}}, // padded
		{2, 0, Cell{}}, // mark over an empty tile
		{9, 9, Cell{}}, // outside
	}
	for _, c := range cases {
		if got := g.At(c.tx, c.ty); got != c.want {
			t.Errorf("At(%d,%d) = %v, want %v", c.tx, c.ty, got, c.want)
		}
	}
	if len(g.Marks) != 1 || g.Marks[0] != (Mark{Char: '@', TX: 2, TY: 0, X: 15, Y: 6}) {
		t.Errorf("marks = %+v", g.Marks)
	}
}

func TestParseGridLegendOverridesDefault(t *testing.T) {
	g, err := ParseGrid([]string{"#"}, map[rune]Cell{'#': {KindUser, 9}}, 8)
	if err != nil {
		t.Fatal(err)
	}
	if got := g.At(0, 0); got != (Cell{KindUser, 9}) {
		t.Fatalf("got %v", got)
	}
}

func TestGridErrors(t *testing.T) {
	for _, tile := range []int{0, -1, MaxTile + 1} {
		if _, err := NewGrid(2, 2, tile); err == nil {
			t.Errorf("tile %d: want error", tile)
		}
	}
	if _, err := NewGrid(-1, 2, 8); err == nil {
		t.Error("negative width: want error")
	}
	if _, err := NewGrid(MaxCells, 2, 8); err == nil {
		t.Error("oversize grid: want error")
	}
	if _, err := ParseGrid([]string{"..."}, nil, 0); err == nil {
		t.Error("parse with tile 0: want error")
	}
}

func TestGridSetFill(t *testing.T) {
	g, _ := NewGrid(4, 4, 8)
	if g.Set(4, 0, Cell{KindSolid, 0}) || g.Set(-1, 0, Cell{}) {
		t.Fatal("Set outside the grid must report false")
	}
	g.Fill(-3, 2, 9, 9, Cell{KindSolid, 2})
	if g.At(0, 2).Kind != KindSolid || g.At(3, 3).Mat != 2 || g.At(0, 1).Kind != KindEmpty {
		t.Fatal("Fill did not clip to the grid")
	}
}
