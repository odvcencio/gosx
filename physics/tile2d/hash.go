package tile2d

import "slices"

// Box is an integer rectangle: X, Y is the top-left corner and it covers
// [X, X+W) by [Y, Y+H). Boxes that only touch do not overlap.
type Box struct{ X, Y, W, H int }

// Overlaps reports whether a and b overlap.
func (a Box) Overlaps(b Box) bool {
	return a.X < b.X+b.W && a.X+a.W > b.X && a.Y < b.Y+b.H && a.Y+a.H > b.Y
}

// OverlapsPad reports whether a overlaps b grown by pad on every side (a
// forgiving pickup). Adapted from boxesOverlap in phys/triggers.js:24.
func (a Box) OverlapsPad(b Box, pad int) bool {
	return a.X < b.X+b.W+pad && b.X-pad < a.X+a.W && a.Y < b.Y+b.H+pad && b.Y-pad < a.Y+a.H
}

// Contains reports whether the point is inside the box.
func (a Box) Contains(x, y int) bool {
	return x >= a.X && x < a.X+a.W && y >= a.Y && y < a.Y+a.H
}

type hashEntry struct {
	key int64
	idx int32
}

// BoxHash is a uniform-grid spatial hash for hitbox-versus-hurtbox queries. The
// pattern is: Clear, Insert every hurtbox with its id, then Query with each
// hitbox. Results are the ids of boxes that really overlap, sorted ascending
// with no duplicates, so the order never depends on insertion order or cell
// layout. After the first few steps the slices stop growing and nothing
// allocates. Adapted from SpatialHash and EntityList.query in world/entity.js.
type BoxHash struct {
	cell    int
	entries []hashEntry
	boxes   []Box
	ids     []int
	big     []int32
	sorted  bool
}

// NewBoxHash returns a hash with the given cell edge in world units (at least
// 1). A cell a little larger than the common box works best.
func NewBoxHash(cell int) *BoxHash {
	return &BoxHash{cell: max(cell, 1), sorted: true}
}

// Cell returns the cell edge.
func (h *BoxHash) Cell() int { return h.cell }

// Len returns the number of boxes inserted since the last Clear.
func (h *BoxHash) Len() int { return len(h.boxes) }

// Clear forgets every box and keeps the storage.
func (h *BoxHash) Clear() {
	h.entries = h.entries[:0]
	h.boxes = h.boxes[:0]
	h.ids = h.ids[:0]
	h.big = h.big[:0]
	h.sorted = true
}

// maxSpanCells bounds how many cells one box is entered into. A larger box goes
// on a short list that every query checks, so a huge box never costs a huge loop.
const maxSpanCells = 64

func cellKey(cx, cy int) int64 { return int64(cx)<<32 | int64(uint32(int32(cy))) }

func (h *BoxHash) span(b Box) (x0, y0, x1, y1 int) {
	w, hh := max(b.W, 1), max(b.H, 1)
	x0, y0 = fdiv(b.X, h.cell), fdiv(b.Y, h.cell)
	x1, y1 = fdiv(b.X+w-1, h.cell), fdiv(b.Y+hh-1, h.cell)
	return x0, y0, x1, y1
}

// spanCells returns the number of cells a span covers, saturating at maxSpanCells+1
// per axis so the product cannot overflow.
func spanCells(x0, y0, x1, y1 int) int {
	return min(x1-x0+1, maxSpanCells+1) * min(y1-y0+1, maxSpanCells+1)
}

// Insert adds a box under an id. Ids need not be unique or dense. A box with no
// area (W or H below 1) can never overlap anything and is ignored.
func (h *BoxHash) Insert(id int, b Box) {
	if b.W < 1 || b.H < 1 {
		return
	}
	idx := int32(len(h.boxes))
	h.boxes = append(h.boxes, b)
	h.ids = append(h.ids, id)
	x0, y0, x1, y1 := h.span(b)
	if x1-x0 >= maxSpanCells || y1-y0 >= maxSpanCells {
		h.big = append(h.big, idx)
		return
	}
	for cy := y0; cy <= y1; cy++ {
		for cx := x0; cx <= x1; cx++ {
			h.entries = append(h.entries, hashEntry{cellKey(cx, cy), idx})
		}
	}
	h.sorted = false
}

func (h *BoxHash) sort() {
	if h.sorted {
		return
	}
	slices.SortFunc(h.entries, func(a, b hashEntry) int {
		switch {
		case a.key < b.key:
			return -1
		case a.key > b.key:
			return 1
		}
		return int(a.idx - b.idx)
	})
	h.sorted = true
}

// Query appends to out the ids of every inserted box that overlaps q, sorted
// ascending without duplicates, and returns the extended slice. Pass out[:0] to
// reuse storage. Query sorts lazily after Insert, so do not call it from two
// goroutines at once.
func (h *BoxHash) Query(q Box, out []int) []int {
	if q.W <= 0 || q.H <= 0 {
		return out
	}
	h.sort()
	start := len(out)
	x0, y0, x1, y1 := h.span(q)
	for _, idx := range h.big {
		if h.boxes[idx].Overlaps(q) {
			out = append(out, h.ids[idx])
		}
	}
	if x1-x0 >= maxSpanCells || y1-y0 >= maxSpanCells || spanCells(x0, y0, x1, y1) > len(h.boxes)+16 {
		// a query that covers more cells than there are boxes is cheaper as a scan
		for idx, b := range h.boxes {
			if b.Overlaps(q) {
				out = append(out, h.ids[idx])
			}
		}
		return finishIDs(out, start)
	}
	for cy := y0; cy <= y1; cy++ {
		for cx := x0; cx <= x1; cx++ {
			key := cellKey(cx, cy)
			i, _ := slices.BinarySearchFunc(h.entries, key, func(e hashEntry, k int64) int {
				switch {
				case e.key < k:
					return -1
				case e.key > k:
					return 1
				}
				return 0
			})
			for ; i < len(h.entries) && h.entries[i].key == key; i++ {
				idx := h.entries[i].idx
				if h.boxes[idx].Overlaps(q) {
					out = append(out, h.ids[idx])
				}
			}
		}
	}
	return finishIDs(out, start)
}

func finishIDs(out []int, start int) []int {
	tail := out[start:]
	slices.Sort(tail)
	return out[:start+len(slices.Compact(tail))]
}

// First returns the lowest id whose box overlaps q, and false when none does.
func (h *BoxHash) First(q Box, scratch []int) (int, bool) {
	r := h.Query(q, scratch[:0])
	if len(r) == 0 {
		return 0, false
	}
	return r[0], true
}
