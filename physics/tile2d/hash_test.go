package tile2d

import (
	"slices"
	"testing"
)

func TestBoxOverlapEdges(t *testing.T) {
	a := Box{0, 0, 4, 4}
	cases := []struct {
		b    Box
		pad  int
		want bool
	}{
		{Box{4, 0, 2, 2}, 0, false}, // touching edges do not overlap
		{Box{3, 3, 2, 2}, 0, true},
		{Box{4, 0, 2, 2}, 1, true}, // padding closes the gap
		{Box{6, 0, 2, 2}, 1, false},
		{Box{-3, -3, 3, 3}, 0, false},
	}
	for _, c := range cases {
		if got := a.OverlapsPad(c.b, c.pad); got != c.want {
			t.Errorf("%v pad %d: %v want %v", c.b, c.pad, got, c.want)
		}
	}
	if !a.Contains(0, 0) || a.Contains(4, 0) || a.Contains(-1, 0) {
		t.Fatal("Contains is half-open")
	}
}

func TestBoxHashQuerySortedUnique(t *testing.T) {
	for _, cell := range []int{1, 7, 32, 1000} {
		h := NewBoxHash(cell)
		// ids inserted out of order, a big box spanning many cells
		h.Insert(9, Box{0, 0, 100, 100})
		h.Insert(3, Box{10, 10, 5, 5})
		h.Insert(7, Box{12, 12, 5, 5})
		h.Insert(1, Box{-50, -50, 10, 10})
		h.Insert(5, Box{200, 200, 5, 5})
		got := h.Query(Box{11, 11, 3, 3}, nil)
		if !slices.Equal(got, []int{3, 7, 9}) {
			t.Errorf("cell %d: got %v", cell, got)
		}
		if got := h.Query(Box{-45, -45, 1, 1}, nil); !slices.Equal(got, []int{1}) {
			t.Errorf("cell %d: negative coords: %v", cell, got)
		}
		if got := h.Query(Box{15, 15, 0, 5}, nil); len(got) != 0 {
			t.Errorf("empty query matched %v", got)
		}
		if got := h.Query(Box{-1 << 40, -1 << 40, 1 << 41, 1 << 41}, nil); !slices.Equal(got, []int{1, 3, 5, 7, 9}) {
			t.Errorf("cell %d: huge query: %v", cell, got)
		}
		if id, ok := h.First(Box{0, 0, 300, 300}, nil); !ok || id != 3 {
			// ids 1 (negative corner) excluded; 3 is the lowest overlapping
			t.Errorf("cell %d: First = %d,%v", cell, id, ok)
		}
		h.Clear()
		if h.Len() != 0 || len(h.Query(Box{0, 0, 1000, 1000}, nil)) != 0 {
			t.Error("Clear must forget everything")
		}
	}
}

// the hash must agree with a brute-force scan.
func TestBoxHashMatchesBruteForce(t *testing.T) {
	h := NewBoxHash(16)
	var boxes []Box
	seed := uint64(12345)
	next := func(n int) int {
		seed = seed*6364136223846793005 + 1442695040888963407
		return int(seed>>33) % n
	}
	for i := 0; i < 200; i++ {
		b := Box{next(400) - 100, next(400) - 100, next(40), next(40)}
		boxes = append(boxes, b)
		h.Insert(i*2, b) // sparse ids
	}
	var out []int
	for i := 0; i < 300; i++ {
		q := Box{next(500) - 150, next(500) - 150, next(80), next(80)}
		out = h.Query(q, out[:0])
		var want []int
		for j, b := range boxes {
			if b.W > 0 && b.H > 0 && q.W > 0 && q.H > 0 && b.Overlaps(q) {
				want = append(want, j*2)
			}
		}
		if !slices.Equal(out, want) {
			t.Fatalf("query %v: got %v want %v", q, out, want)
		}
	}
}

func TestBoxHashOrderIndependent(t *testing.T) {
	boxes := []Box{{0, 0, 10, 10}, {5, 5, 10, 10}, {8, 8, 3, 3}, {40, 40, 2, 2}}
	a, b := NewBoxHash(4), NewBoxHash(4)
	for i, bx := range boxes {
		a.Insert(i, bx)
	}
	for i := len(boxes) - 1; i >= 0; i-- {
		b.Insert(i, boxes[i])
	}
	q := Box{6, 6, 3, 3}
	if x, y := a.Query(q, nil), b.Query(q, nil); !slices.Equal(x, y) || !slices.Equal(x, []int{0, 1, 2}) {
		t.Fatalf("%v vs %v", x, y)
	}
}
