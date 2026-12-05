package tile2d

import (
	"errors"
	"fmt"
	"unicode/utf8"
)

// Kind is the collision kind of one tile.
type Kind uint8

// Built-in tile kinds. Kinds from KindUser up are free for games.
const (
	// KindEmpty has no collision.
	KindEmpty Kind = iota
	// KindSolid blocks movement on every side.
	KindSolid
	// KindOneWay is solid from above only: a thin ledge an actor can drop through.
	KindOneWay
	// KindLadder is climbable. Its top (or a ladder crossing a one-way tile) is a one-way top.
	KindLadder
	// KindSlopeR is a 45 degree floor rising toward +x: low on the left, high on the right.
	KindSlopeR
	// KindSlopeL is a 45 degree floor rising toward -x.
	KindSlopeL
	// KindUser is the first kind id left for games; it has no collision until Map.SetKindFlags.
	KindUser Kind = 16
)

// KindFlag is a set of collision properties a Kind can carry.
type KindFlag uint8

const (
	// FlagBlocks makes a kind a full solid.
	FlagBlocks KindFlag = 1 << iota
	// FlagOneWayTop gives the tile a one-way top on its upper edge.
	FlagOneWayTop
	// FlagClimb makes the tile climbable like a ladder.
	FlagClimb
)

// Limits on grid data, because map data can come from outside the program.
const (
	// MaxCells is the largest width times height of a Grid.
	MaxCells = 1 << 22
	// MaxTile is the largest tile size.
	MaxTile = 1 << 16
)

// Cell is one legend entry: a collision kind and an opaque material id that the
// caller's art or sound code interprets (0 = none).
type Cell struct {
	Kind Kind
	Mat  uint8
}

// Mark is a legend-less character found while parsing: a spawn point, an anchor.
// The tile under it is empty. X and Y are the tile's bottom centre, where the
// feet of a standing actor go.
type Mark struct {
	Char   rune
	TX, TY int
	X, Y   int
}

// Grid is tile data: a kind and a material per cell, row-major, plus marks.
type Grid struct {
	// W and H are the size in tiles; Tile is the tile edge in world units.
	W, H, Tile int
	Kinds      []Kind
	Mats       []uint8
	// Marks lists marks in reading order (row by row).
	Marks []Mark
}

// DefaultLegend returns a new legend: '.' and ' ' empty, '#' solid (material 1),
// '-' one-way (material 1), 'H' ladder.
func DefaultLegend() map[rune]Cell {
	return map[rune]Cell{
		'.': {KindEmpty, 0},
		' ': {KindEmpty, 0},
		'#': {KindSolid, 1},
		'-': {KindOneWay, 1},
		'H': {KindLadder, 0},
	}
}

func checkSize(w, h, tile int) error {
	if tile < 1 || tile > MaxTile {
		return fmt.Errorf("tile2d: tile size %d out of range 1..%d", tile, MaxTile)
	}
	if w < 0 || h < 0 {
		return errors.New("tile2d: negative grid size")
	}
	if w > 0 && h > MaxCells/w {
		return fmt.Errorf("tile2d: grid %dx%d exceeds %d cells", w, h, MaxCells)
	}
	return nil
}

// NewGrid returns an empty w by h grid of the given tile size.
func NewGrid(w, h, tile int) (*Grid, error) {
	if err := checkSize(w, h, tile); err != nil {
		return nil, err
	}
	return &Grid{W: w, H: h, Tile: tile, Kinds: make([]Kind, w*h), Mats: make([]uint8, w*h)}, nil
}

// ParseGrid parses text rows into a grid. The legend is merged over
// DefaultLegend, and a nil legend uses only the default. Rows shorter than the
// longest are padded with empty cells. A rune that is not in the legend becomes
// a Mark over an empty tile. Width counts runes.
func ParseGrid(rows []string, legend map[rune]Cell, tile int) (*Grid, error) {
	w := 0
	for _, r := range rows {
		if n := utf8.RuneCountInString(r); n > w {
			w = n
		}
	}
	g, err := NewGrid(w, len(rows), tile)
	if err != nil {
		return nil, err
	}
	def := DefaultLegend()
	for ty, row := range rows {
		tx := 0
		for _, ch := range row {
			c, ok := legend[ch]
			if !ok {
				c, ok = def[ch]
			}
			if ok {
				g.Kinds[ty*w+tx] = c.Kind
				g.Mats[ty*w+tx] = c.Mat
			} else {
				g.Marks = append(g.Marks, Mark{Char: ch, TX: tx, TY: ty, X: tx*tile + tile/2, Y: (ty + 1) * tile})
			}
			tx++
		}
	}
	return g, nil
}

// At returns the cell at tile (tx, ty); outside the grid it returns the zero Cell.
func (g *Grid) At(tx, ty int) Cell {
	if tx < 0 || ty < 0 || tx >= g.W || ty >= g.H {
		return Cell{}
	}
	return Cell{g.Kinds[ty*g.W+tx], g.Mats[ty*g.W+tx]}
}

// Set writes a cell and reports whether (tx, ty) was inside the grid.
func (g *Grid) Set(tx, ty int, c Cell) bool {
	if tx < 0 || ty < 0 || tx >= g.W || ty >= g.H {
		return false
	}
	g.Kinds[ty*g.W+tx] = c.Kind
	g.Mats[ty*g.W+tx] = c.Mat
	return true
}

// Fill sets every cell of the inclusive tile rectangle, clipped to the grid.
func (g *Grid) Fill(tx0, ty0, tx1, ty1 int, c Cell) {
	for ty := max(ty0, 0); ty <= min(ty1, g.H-1); ty++ {
		for tx := max(tx0, 0); tx <= min(tx1, g.W-1); tx++ {
			g.Kinds[ty*g.W+tx] = c.Kind
			g.Mats[ty*g.W+tx] = c.Mat
		}
	}
}
