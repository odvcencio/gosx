package tile2d

import (
	"slices"
	"strings"
	"testing"
)

// FuzzActorsNeverEndInTiles loads random grid data, places actors, and moves
// them with random distances, nudges and solid pushes. After every operation no
// actor may overlap a solid tile or slope fill.
func FuzzActorsNeverEndInTiles(f *testing.F) {
	f.Add([]byte{7, 12, 10, 0, 1, 1, 1, 0, 0, 4, 5, 3, 2, 0, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 9, 40, 200, 3, 77, 13, 5, 9, 250, 1, 2, 3, 4, 5, 6})
	f.Add([]byte{0, 5, 5, 1, 1, 2, 3, 4, 5, 6, 7, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1})
	f.Add([]byte{23, 30, 30, 0, 255, 254, 253, 4, 4, 4, 5, 5, 5, 4, 5, 4, 5, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12})
	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) < 8 {
			return
		}
		next := func() byte {
			if len(data) == 0 {
				return 0
			}
			b := data[0]
			data = data[1:]
			return b
		}
		tile := 1 + int(next())%24
		gw, gh := 1+int(next())%24, 1+int(next())%24
		out := OutsideWalls
		if next()&1 == 1 {
			out = OutsideOpen
		}
		g, err := NewGrid(gw, gh, tile)
		if err != nil {
			t.Fatal(err)
		}
		const ice = KindUser + 1
		for i := range g.Kinds {
			switch k := next() % 9; k {
			case 6:
				g.Kinds[i] = ice
			case 7, 8:
				g.Kinds[i] = KindEmpty
			default:
				g.Kinds[i] = Kind(k)
			}
		}
		m := NewMap(g, Options{Outside: out})
		m.SetKindFlags(ice, FlagBlocks)
		w := NewWorld(m)
		var actors []*Actor
		for i := 0; i < 1+int(next())%4; i++ {
			a := w.AddActor(int(next())%(gw*tile+2)-1, int(next())%(gh*tile+2)-1, 1+int(next())%(2*tile), 1+int(next())%(2*tile))
			a.StepUp = int(next()) % 4
			a.StepDown = int(next()) % 4
			a.StickDown = next()&1 == 1
			a.Climbing = next()&7 == 0
			if m.RectSolid(a.X, a.Y, a.W, a.H) && !a.Depenetrate(2*tile) {
				w.RemoveActor(a)
				continue
			}
			actors = append(actors, a)
		}
		var solids []*Solid
		for i := 0; i < int(next())%3; i++ {
			solids = append(solids, w.AddSolid(int(next())%(gw*tile+1), int(next())%(gh*tile+1), 1+int(next())%(2*tile), 1+int(next())%tile, SolidOpts{OneWay: next()&1 == 1}))
		}
		check := func(op string) {
			for i, a := range actors {
				if m.RectSolid(a.X, a.Y, a.W, a.H) {
					t.Fatalf("after %s: actor %d (%d,%d %dx%d) overlaps a solid tile; tile=%d grid=%dx%d", op, i, a.X, a.Y, a.W, a.H, tile, gw, gh)
				}
				if a.RX < -0.5 || a.RX > 0.5 || a.RY < -0.5 || a.RY > 0.5 {
					t.Fatalf("after %s: remainder out of range: %v %v", op, a.RX, a.RY)
				}
			}
		}
		check("setup")
		for len(data) >= 4 {
			op, who, mag := next(), int(next()), float64(int8(next()))*0.37
			nudge := int(next()) % 5
			if len(actors) == 0 {
				return
			}
			a := actors[who%len(actors)]
			switch op % 9 {
			case 0, 1:
				a.MoveX(mag, nudge, nudge/2)
			case 2, 3:
				a.MoveY(mag, nudge, int(op>>4)%3-1)
			case 4:
				if len(solids) > 0 {
					w.BeginStep(0.02)
					s := solids[who%len(solids)]
					s.Move(float64(int(mag)%(2*tile+1)), float64(int(mag/3)%(tile+1)))
				}
			case 5:
				a.DropTimer = 0.1
				w.BeginStep(0.05)
			case 6:
				a.Rising = !a.Rising
			case 7:
				_ = m.Raycast(float64(a.X), float64(a.Y), float64(a.X)+mag*5, float64(a.Y)+mag*3, RayFlag(nudge&1))
				_ = w.SolidAt(float64(a.X)+mag, float64(a.Y))
			case 8:
				a.UpdateContacts()
			}
			check("op")
			a.UpdateContacts()
		}
	})
}

// FuzzParseGrid feeds arbitrary text and tile sizes to the parser.
func FuzzParseGrid(f *testing.F) {
	f.Add("..#.\n.-H.\n####", 8)
	f.Add("@@@\n\n..", 1)
	f.Add("日本語\n#", 70000)
	f.Fuzz(func(t *testing.T, text string, tile int) {
		rows := strings.Split(text, "\n")
		g, err := ParseGrid(rows, nil, tile)
		if err != nil {
			if tile >= 1 && tile <= MaxTile && len(text) < 1<<10 {
				t.Fatalf("unexpected error for small input: %v", err)
			}
			return
		}
		if len(g.Kinds) != g.W*g.H || len(g.Mats) != g.W*g.H {
			t.Fatalf("data length mismatch")
		}
		m := NewMap(g, Options{})
		for _, mk := range g.Marks {
			if m.Kind(mk.TX, mk.TY) != KindEmpty {
				t.Fatalf("mark over a non-empty tile at %d,%d", mk.TX, mk.TY)
			}
		}
		_ = m.RectSolid(-3, -3, g.W*g.Tile+9, g.H*g.Tile+9)
		_ = m.Raycast(0, 0, float64(g.W*g.Tile), float64(g.H*g.Tile), 0)
	})
}

// FuzzBoxHash checks the hash against a brute-force scan.
func FuzzBoxHash(f *testing.F) {
	f.Add([]byte{3, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18})
	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) < 2 {
			return
		}
		h := NewBoxHash(int(data[0]) % 40)
		data = data[1:]
		var boxes []Box
		for len(data) >= 4 && len(boxes) < 64 {
			b := Box{int(int8(data[0])) * 3, int(int8(data[1])) * 3, int(data[2]), int(data[3])}
			data = data[4:]
			h.Insert(len(boxes), b)
			boxes = append(boxes, b)
		}
		if len(data) < 4 {
			return
		}
		q := Box{int(int8(data[0])) * 3, int(int8(data[1])) * 3, int(data[2]) * 7, int(data[3]) * 7}
		got := h.Query(q, nil)
		var want []int
		for i, b := range boxes {
			if b.W >= 1 && b.H >= 1 && q.W > 0 && q.H > 0 && b.Overlaps(q) {
				want = append(want, i)
			}
		}
		if !slices.Equal(got, want) {
			t.Fatalf("query %v: got %v want %v", q, got, want)
		}
	})
}
