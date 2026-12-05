package tile2d

import "math"

// Outside says what lies beyond the grid edge.
type Outside uint8

const (
	// OutsideWalls (the default) makes the left, right and top outside solid and
	// the bottom open, so an actor can fall out of the bottom of the room.
	// Adapted from the pixelcore tilemap with no exits (phys/tilemap.js:8-15).
	OutsideWalls Outside = iota
	// OutsideOpen makes everything beyond the grid empty.
	OutsideOpen
)

// Options configure NewMap.
type Options struct {
	Outside Outside
}

// RayFlag modifies Map.Raycast.
type RayFlag uint8

// RayOneWay makes one-way tops block a ray that travels downward through them
// (pixelcore RAY_ONEWAY, phys/tilemap.js:42).
const RayOneWay RayFlag = 1

// RayHit is the result of Map.Raycast.
type RayHit struct {
	Hit bool
	// X, Y is the hit point, or the ray end when nothing was hit.
	X, Y float64
	// TX, TY is the tile that was hit.
	TX, TY int
	// NX, NY is the surface normal; (0, 0) when the ray started inside a solid.
	NX, NY float64
	// T is the position along the segment, 0..1; Dist is the distance in units.
	T, Dist float64
	Kind    Kind
}

// Map is the collision view of a Grid. It owns a copy of the kinds, so games
// can change tiles (crumble, break) while the Grid stays as authored.
type Map struct {
	grid     *Grid
	w, h     int
	tile     int
	kinds    []Kind
	flags    [256]KindFlag
	outside  Outside
	version  uint32
	pxW, pxH int

	// OnChange, when set, is called after Set changes a tile.
	OnChange func(tx, ty int, kind, prev Kind)
}

// NewMap builds a Map from a grid. The Map copies the kinds and keeps the grid
// for Reset and Mat. A nil grid is treated as an empty 0 by 0 grid of tile 8.
func NewMap(g *Grid, o Options) *Map {
	if g == nil {
		g = &Grid{Tile: 8}
	}
	m := &Map{grid: g, w: g.W, h: g.H, tile: g.Tile, outside: o.Outside}
	if m.tile < 1 {
		m.tile = 1
	}
	m.kinds = append([]Kind(nil), g.Kinds...)
	m.pxW, m.pxH = m.w*m.tile, m.h*m.tile
	m.flags[KindSolid] = FlagBlocks
	m.flags[KindOneWay] = FlagOneWayTop
	m.flags[KindLadder] = FlagClimb
	return m
}

// W and H are the size in tiles.
func (m *Map) W() int { return m.w }

// H is the height in tiles.
func (m *Map) H() int { return m.h }

// Tile is the tile edge in world units.
func (m *Map) Tile() int { return m.tile }

// PxW is the grid width in world units.
func (m *Map) PxW() int { return m.pxW }

// PxH is the grid height in world units.
func (m *Map) PxH() int { return m.pxH }

// Version counts tile changes, so a renderer can poll cheaply.
func (m *Map) Version() uint32 { return m.version }

// SetKindFlags gives a game kind (KindUser and up) its collision properties.
// Built-in kinds are fixed, and the call reports false for them.
func (m *Map) SetKindFlags(k Kind, f KindFlag) bool {
	if k < KindUser {
		return false
	}
	m.flags[k] = f
	return true
}

// Mat returns the material of tile (tx, ty), 0 outside the grid.
func (m *Map) Mat(tx, ty int) uint8 {
	if tx < 0 || ty < 0 || tx >= m.w || ty >= m.h {
		return 0
	}
	return m.grid.Mats[ty*m.w+tx]
}

// MatAt returns the material under world point (x, y).
func (m *Map) MatAt(x, y int) uint8 { return m.Mat(fdiv(x, m.tile), fdiv(y, m.tile)) }

// Kind returns the kind of tile (tx, ty), applying the Outside rule beyond the grid.
func (m *Map) Kind(tx, ty int) Kind {
	if tx >= 0 && ty >= 0 && tx < m.w && ty < m.h {
		return m.kinds[ty*m.w+tx]
	}
	if m.outside == OutsideOpen {
		return KindEmpty
	}
	if tx < 0 || tx >= m.w || ty < 0 {
		return KindSolid
	}
	return KindEmpty
}

// KindAt returns the kind of the tile under world point (x, y).
func (m *Map) KindAt(x, y int) Kind { return m.Kind(fdiv(x, m.tile), fdiv(y, m.tile)) }

// Set changes one tile and reports whether (tx, ty) is inside the grid and the
// kind differed. It bumps Version and calls OnChange.
func (m *Map) Set(tx, ty int, k Kind) bool {
	if tx < 0 || ty < 0 || tx >= m.w || ty >= m.h {
		return false
	}
	i := ty*m.w + tx
	prev := m.kinds[i]
	if prev == k {
		return false
	}
	m.kinds[i] = k
	m.version++
	if m.OnChange != nil {
		m.OnChange(tx, ty, k, prev)
	}
	return true
}

// Reset restores every tile to the authored grid.
func (m *Map) Reset() {
	copy(m.kinds, m.grid.Kinds)
	m.version++
}

// Blocks reports whether kind k is a full solid.
func (m *Map) Blocks(k Kind) bool { return m.flags[k]&FlagBlocks != 0 }

func (m *Map) isSlope(k Kind) bool { return k == KindSlopeR || k == KindSlopeL }

// OneWayTop reports whether tile (tx, ty) carries a one-way top on its upper
// edge: a one-way tile, the top tile of a ladder, or a ladder tile that crosses
// a row of one-way tiles (phys/tilemap.js:169-181).
func (m *Map) OneWayTop(tx, ty int) bool {
	k := m.Kind(tx, ty)
	f := m.flags[k]
	if f&FlagOneWayTop != 0 {
		return true
	}
	if f&FlagClimb != 0 {
		above := m.Kind(tx, ty-1)
		if m.flags[above]&FlagClimb == 0 && !m.Blocks(above) && !m.isSlope(above) {
			return true
		}
		return m.flags[above]&FlagClimb != 0 &&
			(m.flags[m.Kind(tx-1, ty)]&FlagOneWayTop != 0 || m.flags[m.Kind(tx+1, ty)]&FlagOneWayTop != 0)
	}
	return false
}

// solidPx is the exact solidity of one unit cell: full solids and the filled half of slopes.
func (m *Map) solidPx(ix, iy int) bool {
	t := m.tile
	tx, ty := fdiv(ix, t), fdiv(iy, t)
	k := m.Kind(tx, ty)
	switch k {
	case KindEmpty:
		return false
	case KindSlopeR:
		return iy-ty*t >= t-1-(ix-tx*t)
	case KindSlopeL:
		return iy-ty*t >= ix-tx*t
	}
	return m.flags[k]&FlagBlocks != 0
}

// SolidCell reports whether the unit cell at integer world point (x, y) is
// solid. One-way tops are not included.
func (m *Map) SolidCell(x, y int) bool { return m.solidPx(x, y) }

// SolidAt reports whether the world point (x, y) is inside a solid tile or the
// filled half of a slope. It floors the coordinates, so the cell [n, n+1) is
// solid for every point in it. NaN is never solid. One-way tops are not
// included. The signature fits interface{ SolidAt(x, y float64) bool }.
func (m *Map) SolidAt(x, y float64) bool {
	if x != x || y != y {
		return false
	}
	return m.solidPx(floorInt(x), floorInt(y))
}

// RectSolid reports whether the integer rectangle overlaps a full solid or the
// filled part of a slope. One-way tops are not included, because they depend on
// the direction of travel (see OneWayAt).
func (m *Map) RectSolid(x, y, rw, rh int) bool {
	if rw <= 0 || rh <= 0 {
		return false
	}
	t := m.tile
	right, bottom := x+rw-1, y+rh-1
	if m.outside == OutsideWalls && (x < 0 || right >= m.pxW || y < 0) {
		return true
	}
	tx0, tx1 := max(fdiv(x, t), 0), min(fdiv(right, t), m.w-1)
	ty0, ty1 := max(fdiv(y, t), 0), min(fdiv(bottom, t), m.h-1)
	for ty := ty0; ty <= ty1; ty++ {
		for tx := tx0; tx <= tx1; tx++ {
			k := m.kinds[ty*m.w+tx]
			if k == KindEmpty {
				continue
			}
			switch k {
			case KindSlopeR:
				x0, y0 := tx*t, ty*t
				rx := min(right, x0+t-1) - x0
				by := min(bottom, y0+t-1) - y0
				if by >= t-1-rx {
					return true
				}
			case KindSlopeL:
				x0, y0 := tx*t, ty*t
				lx := max(x, x0) - x0
				by := min(bottom, y0+t-1) - y0
				if by >= lx {
					return true
				}
			default:
				if m.flags[k]&FlagBlocks != 0 {
					return true
				}
			}
		}
	}
	return false
}

// OneWayAt reports whether a one-way top lies exactly on world row y under the
// span [x, x+rw). y is the row just below a box's bottom edge.
func (m *Map) OneWayAt(x, y, rw int) bool {
	t := m.tile
	if rw <= 0 || fmod(y, t) != 0 {
		return false
	}
	ty := y / t
	tx0, tx1 := fdiv(x, t), fdiv(x+rw-1, t)
	if tx0 < -1 {
		tx0 = -1
	}
	if tx1 > m.w {
		tx1 = m.w
	}
	for tx := tx0; tx <= tx1; tx++ {
		if m.OneWayTop(tx, ty) {
			return true
		}
	}
	return false
}

// SlopeY returns the y of the walkable surface of a slope tile in column px
// (the top solid unit), clamped to the tile.
func (m *Map) SlopeY(tx, ty, px int) int {
	t := m.tile
	c := min(max(px-tx*t, 0), t-1)
	if m.Kind(tx, ty) == KindSlopeL {
		return ty*t + c
	}
	return ty*t + t - 1 - c
}

// GroundBelow returns the y of the first standable row at or below (px, py)
// within maxDist: solid tops, slope surfaces and one-way tops. It returns py
// when the start is already inside a solid. ok is false when nothing is found.
func (m *Map) GroundBelow(px, py, maxDist int) (y int, ok bool) {
	t := m.tile
	tx := fdiv(px, t)
	end := py + maxDist
	for ty := fdiv(py, t); ty*t <= end; ty++ {
		if ty >= m.h {
			return 0, false
		}
		k := m.Kind(tx, ty)
		if k == KindEmpty {
			continue
		}
		y0 := ty * t
		s := -1 << 62
		switch {
		case k == KindSlopeR:
			s = y0 + t - 1 - (px - tx*t)
		case k == KindSlopeL:
			s = y0 + (px - tx*t)
		case m.Blocks(k):
			s = y0
		case py <= y0 && m.OneWayTop(tx, ty):
			s = y0
		}
		if s != -1<<62 {
			hit := max(s, py)
			if hit <= end {
				return hit, true
			}
			return 0, false
		}
	}
	return 0, false
}

// CeilingAbove returns the first solid row at or above (px, py) within maxDist.
func (m *Map) CeilingAbove(px, py, maxDist int) (y int, ok bool) {
	for d := 0; d <= maxDist; d++ {
		if m.solidPx(px, py-d) {
			return py - d, true
		}
	}
	return 0, false
}

// OverlapKind reports whether any in-grid tile of kind k overlaps the rectangle.
func (m *Map) OverlapKind(x, y, rw, rh int, k Kind) bool {
	if rw <= 0 || rh <= 0 {
		return false
	}
	t := m.tile
	tx0, tx1 := max(fdiv(x, t), 0), min(fdiv(x+rw-1, t), m.w-1)
	ty0, ty1 := max(fdiv(y, t), 0), min(fdiv(y+rh-1, t), m.h-1)
	for ty := ty0; ty <= ty1; ty++ {
		for tx := tx0; tx <= tx1; tx++ {
			if m.kinds[ty*m.w+tx] == k {
				return true
			}
		}
	}
	return false
}

// LadderAt returns the centre x of the first ladder tile that overlaps the rectangle.
func (m *Map) LadderAt(x, y, rw, rh int) (cx int, ok bool) {
	if rw <= 0 || rh <= 0 {
		return 0, false
	}
	t := m.tile
	tx0, tx1 := max(fdiv(x, t), 0), min(fdiv(x+rw-1, t), m.w-1)
	ty0, ty1 := max(fdiv(y, t), 0), min(fdiv(y+rh-1, t), m.h-1)
	for ty := ty0; ty <= ty1; ty++ {
		for tx := tx0; tx <= tx1; tx++ {
			if m.kinds[ty*m.w+tx] == KindLadder {
				return tx*t + t/2, true
			}
		}
	}
	return 0, false
}

// ClimbAt returns the centre x of the first climbable tile overlapping the
// rectangle: a tile with FlagClimb, or a one-way tile that lies directly on one
// (a platform laid across the head of a ladder is climbed through both ways).
func (m *Map) ClimbAt(x, y, rw, rh int) (cx int, ok bool) {
	if rw <= 0 || rh <= 0 {
		return 0, false
	}
	t := m.tile
	tx0, tx1 := max(fdiv(x, t), 0), min(fdiv(x+rw-1, t), m.w-1)
	ty0, ty1 := max(fdiv(y, t), 0), min(fdiv(y+rh-1, t), m.h-1)
	for ty := ty0; ty <= ty1; ty++ {
		for tx := tx0; tx <= tx1; tx++ {
			f := m.flags[m.kinds[ty*m.w+tx]]
			if f&FlagClimb != 0 || (f&FlagOneWayTop != 0 && m.flags[m.Kind(tx, ty+1)]&FlagClimb != 0) {
				return tx*t + t/2, true
			}
		}
	}
	return 0, false
}

// Raycast casts the segment (x0,y0)-(x1,y1) against the tiles with a grid walk,
// exact against slope fill. It tests at most 2*(W+H)+16 tile steps, which covers
// any segment that starts inside the grid. Non-finite input reports no hit.
func (m *Map) Raycast(x0, y0, x1, y1 float64, flags RayFlag) RayHit {
	out := RayHit{X: x1, Y: y1, T: 1}
	for _, v := range [4]float64{x0, y0, x1, y1} {
		if v != v || math.IsInf(v, 0) {
			return out
		}
	}
	t := float64(m.tile)
	dx, dy := x1-x0, y1-y0
	length := math.Sqrt(float64(dx*dx) + float64(dy*dy))
	tx, ty := fdiv(floorInt(x0), m.tile), fdiv(floorInt(y0), m.tile)
	stepX, stepY := 0, 0
	if dx > 0 {
		stepX = 1
	} else if dx < 0 {
		stepX = -1
	}
	if dy > 0 {
		stepY = 1
	} else if dy < 0 {
		stepY = -1
	}
	inf := math.Inf(1)
	tDeltaX, tDeltaY, tMaxX, tMaxY := inf, inf, inf, inf
	if dx != 0 {
		tDeltaX = math.Abs(t / dx)
		if dx > 0 {
			tMaxX = (float64((tx+1)*m.tile) - x0) / dx
		} else {
			tMaxX = (float64(tx*m.tile) - x0) / dx
		}
	}
	if dy != 0 {
		tDeltaY = math.Abs(t / dy)
		if dy > 0 {
			tMaxY = (float64((ty+1)*m.tile) - y0) / dy
		} else {
			tMaxY = (float64(ty*m.tile) - y0) / dy
		}
	}
	var tt, nx, ny float64
	maxIter := abs(fdiv(floorInt(x1), m.tile)-tx) + abs(fdiv(floorInt(y1), m.tile)-ty) + 2
	if lim := 2*(m.w+m.h) + 16; maxIter > lim {
		maxIter = lim
	}
	const root = 0.7071067811865476
	for iter := 0; iter < maxIter; iter++ {
		k := m.Kind(tx, ty)
		if k != KindEmpty {
			hitT, hnx, hny := -1.0, nx, ny
			switch {
			case k == KindSlopeR || k == KindSlopeL:
				tExit := math.Min(math.Min(tMaxX, tMaxY), 1)
				n := int(math.Max(1, math.Ceil(float64((tExit-tt)*length)*2)))
				for s := 0; s <= n; s++ {
					u := tt + float64((tExit-tt)*(float64(s)/float64(n)))
					sx := x0 + float64(dx*u)
					sy := y0 + float64(dy*u)
					bx := float64(tx * m.tile)
					lo, hi := bx+0.001, bx+t-0.001
					cx := math.Min(math.Max(sx, lo), hi)
					by := float64(ty * m.tile)
					lo, hi = by+0.001, by+t-0.001
					cy := math.Min(math.Max(sy, lo), hi)
					if m.SolidAt(cx, cy) {
						hitT = u
						if s > 0 {
							hnx, hny = root, -root
							if k == KindSlopeR {
								hnx = -root
							}
						}
						break
					}
				}
			case m.Blocks(k):
				hitT = tt
			case flags&RayOneWay != 0 && dy > 0 && ny == -1 && m.OneWayTop(tx, ty):
				hitT = tt
			}
			if hitT >= 0 {
				return RayHit{Hit: true, T: hitT, X: x0 + float64(dx*hitT), Y: y0 + float64(dy*hitT),
					TX: tx, TY: ty, NX: hnx, NY: hny, Dist: float64(length * hitT), Kind: k}
			}
		}
		if tMaxX < tMaxY {
			tt = tMaxX
			if tt > 1 {
				break
			}
			tMaxX += tDeltaX
			tx += stepX
			nx, ny = float64(-stepX), 0
		} else {
			tt = tMaxY
			if tt > 1 || math.IsInf(tt, 1) {
				break
			}
			tMaxY += tDeltaY
			ty += stepY
			nx, ny = 0, float64(-stepY)
		}
	}
	out.TX, out.TY = fdiv(floorInt(x1), m.tile), fdiv(floorInt(y1), m.tile)
	out.Dist = length
	return out
}

// LineOfSight reports whether no solid or slope fill blocks the segment.
// One-way tops do not block.
func (m *Map) LineOfSight(x0, y0, x1, y1 float64) bool {
	return !m.Raycast(x0, y0, x1, y1, 0).Hit
}

// fdiv is floor division for a positive divisor.
func fdiv(a, b int) int {
	q := a / b
	if a%b < 0 {
		q--
	}
	return q
}

// fmod is the non-negative remainder for a positive divisor.
func fmod(a, b int) int {
	r := a % b
	if r < 0 {
		r += b
	}
	return r
}

func abs(a int) int {
	if a < 0 {
		return -a
	}
	return a
}

// floorInt floors f into an int, clamping far outside the range any grid uses.
func floorInt(f float64) int {
	const lim = 1 << 40
	f = math.Floor(f)
	if f > lim {
		return lim
	}
	if f < -lim {
		return -lim
	}
	return int(f)
}
