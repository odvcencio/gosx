package room

import (
	"container/heap"
	"math"

	"m31labs.dev/gosx/room/wire"
)

const (
	// KindAOISnapshot identifies an AOI-filtered spatial entity snapshot frame
	// sent per client after wire.Prefix (0x00).
	KindAOISnapshot = wire.KindAOISnapshot

	defaultAOICellSize   = 32.0
	defaultAOIRadius     = 128.0
	defaultAOIByteBudget = 1400
	aoiMaxSpanPerAxis    = 4
)

// AOIConfig configures grid-cell spatial Area of Interest (AOI) relevancy and
// priority-accumulator bandwidth budgeting for a Room.
type AOIConfig struct {
	Enabled     bool
	CellSize    float64
	Radius      float64
	ByteBudget  int
	MaxEntities int
}

func (c AOIConfig) normalized() AOIConfig {
	if c.CellSize <= 0 || math.IsNaN(c.CellSize) || math.IsInf(c.CellSize, 0) {
		c.CellSize = defaultAOICellSize
	}
	if c.Radius <= 0 || math.IsNaN(c.Radius) || math.IsInf(c.Radius, 0) {
		c.Radius = defaultAOIRadius
	}
	if c.ByteBudget <= 0 {
		c.ByteBudget = defaultAOIByteBudget
	}
	return c
}

// AOIEntity describes one replicable spatial entity in the simulation.
type AOIEntity = wire.AOIEntity

// SpatialSnapshotProvider may be implemented by a sim.Simulation to supply
// per-entity positions and observer locations for spatial AOI replication.
type SpatialSnapshotProvider interface {
	SpatialEntities() []AOIEntity
	ObserverPosition(seat int) ([3]float64, bool)
}

// AOIStats reports spatial relevancy and bandwidth budgeting counters.
type AOIStats struct {
	Snapshots          uint64
	EntitiesConsidered uint64
	EntitiesCulled     uint64
	EntitiesSent       uint64
	EntitiesDeferred   uint64
	BytesSent          uint64
}

type aoiCell struct {
	x, y, z int32
}

type aoiCandidate struct {
	idx      int
	accum    float64
	byteSize int
	always   bool
}

type aoiCandidates struct {
	items    []aoiCandidate
	entities []AOIEntity
}

func (h aoiCandidates) Len() int { return len(h.items) }
func (h aoiCandidates) Less(i, j int) bool {
	a, b := h.items[i], h.items[j]
	if a.always != b.always {
		return a.always
	}
	if a.accum != b.accum {
		return a.accum > b.accum
	}
	return h.entities[a.idx].ID < h.entities[b.idx].ID
}
func (h aoiCandidates) Swap(i, j int)   { h.items[i], h.items[j] = h.items[j], h.items[i] }
func (h *aoiCandidates) Push(value any) { h.items = append(h.items, value.(aoiCandidate)) }
func (h *aoiCandidates) Pop() any {
	last := len(h.items) - 1
	value := h.items[last]
	h.items = h.items[:last]
	return value
}

type aoiScratch struct {
	candidates []aoiCandidate
	relevant   map[uint32]struct{}
}

type SpatialAOI struct {
	cfg      AOIConfig
	entities []AOIEntity
	grid     map[aoiCell][]int
	wide     []int
	always   []int
	accum    map[string]map[uint32]float64
	scratch  map[string]*aoiScratch
	stats    AOIStats
}

// NewSpatialAOI constructs a SpatialAOI filter with cfg.
func NewSpatialAOI(cfg AOIConfig) *SpatialAOI {
	return &SpatialAOI{
		cfg:     cfg.normalized(),
		grid:    make(map[aoiCell][]int),
		accum:   make(map[string]map[uint32]float64),
		scratch: make(map[string]*aoiScratch),
	}
}

// Config returns the normalized AOIConfig.
func (a *SpatialAOI) Config() AOIConfig { return a.cfg }

// SetConfig updates the AOI configuration.
func (a *SpatialAOI) SetConfig(cfg AOIConfig) { a.cfg = cfg.normalized() }

// Stats returns cumulative AOI replication counters.
func (a *SpatialAOI) Stats() AOIStats { return a.stats }

// HasEntities reports whether any spatial entities are currently indexed.
func (a *SpatialAOI) HasEntities() bool { return len(a.entities) > 0 }

func cellSpanCount(minC, maxC int32) int64 {
	return int64(maxC) - int64(minC) + 1
}

// UpdateEntities rebuilds the spatial grid index for the current snapshot tick.
func (a *SpatialAOI) UpdateEntities(entities []AOIEntity) {
	clear(a.grid)
	a.wide = a.wide[:0]
	a.always = a.always[:0]
	a.entities = append(a.entities[:0], entities...)
	invCell := 1.0 / a.cfg.CellSize
	for i := range a.entities {
		e := &a.entities[i]
		if e.AlwaysRelevant {
			a.always = append(a.always, i)
			continue
		}
		if !finite3(e.Pos) {
			continue
		}
		r := 0.0
		if e.Radius > 0 && !math.IsNaN(e.Radius) && !math.IsInf(e.Radius, 0) {
			r = e.Radius
		}
		minCX := clampGridCoord(math.Floor((e.Pos[0] - r) * invCell))
		maxCX := clampGridCoord(math.Floor((e.Pos[0] + r) * invCell))
		minCY := clampGridCoord(math.Floor((e.Pos[1] - r) * invCell))
		maxCY := clampGridCoord(math.Floor((e.Pos[1] + r) * invCell))
		minCZ := clampGridCoord(math.Floor((e.Pos[2] - r) * invCell))
		maxCZ := clampGridCoord(math.Floor((e.Pos[2] + r) * invCell))
		if cellSpanCount(minCX, maxCX) > aoiMaxSpanPerAxis ||
			cellSpanCount(minCY, maxCY) > aoiMaxSpanPerAxis ||
			cellSpanCount(minCZ, maxCZ) > aoiMaxSpanPerAxis {
			a.wide = append(a.wide, i)
			continue
		}
		for cx := int64(minCX); cx <= int64(maxCX); cx++ {
			for cy := int64(minCY); cy <= int64(maxCY); cy++ {
				for cz := int64(minCZ); cz <= int64(maxCZ); cz++ {
					c := aoiCell{x: int32(cx), y: int32(cy), z: int32(cz)}
					a.grid[c] = append(a.grid[c], i)
				}
			}
		}
	}
}

// ForgetClient drops accumulated priority state for a disconnected client.
func (a *SpatialAOI) ForgetClient(clientID string) {
	delete(a.accum, clientID)
	delete(a.scratch, clientID)
}

func uvarintSize(v uint64) int {
	n := 1
	for v >= 0x80 {
		v >>= 7
		n++
	}
	return n
}

// SelectForObserver returns the subset of relevant entities around observerPos
// that fit within the configured ByteBudget (and MaxEntities), updating the
// client's priority accumulators so deferred entities gain priority each tick.
func (a *SpatialAOI) SelectForObserver(clientID string, observerPos [3]float64, dst []AOIEntity) (selected []AOIEntity, usedBytes, culled, deferred int) {
	dst = dst[:0]
	if len(a.entities) == 0 || !finite3(observerPos) {
		return dst, 0, len(a.entities), 0
	}

	clientAccum := a.accum[clientID]
	if clientAccum == nil {
		clientAccum = make(map[uint32]float64)
		a.accum[clientID] = clientAccum
	}

	invCell := 1.0 / a.cfg.CellSize
	radius := a.cfg.Radius
	minCX := clampGridCoord(math.Floor((observerPos[0] - radius) * invCell))
	maxCX := clampGridCoord(math.Floor((observerPos[0] + radius) * invCell))
	minCY := clampGridCoord(math.Floor((observerPos[1] - radius) * invCell))
	maxCY := clampGridCoord(math.Floor((observerPos[1] + radius) * invCell))
	minCZ := clampGridCoord(math.Floor((observerPos[2] - radius) * invCell))
	maxCZ := clampGridCoord(math.Floor((observerPos[2] + radius) * invCell))

	scratch := a.scratch[clientID]
	if scratch == nil {
		scratch = &aoiScratch{
			candidates: make([]aoiCandidate, 0, 32),
			relevant:   make(map[uint32]struct{}),
		}
		a.scratch[clientID] = scratch
	}
	candidates := scratch.candidates[:0]
	relevant := scratch.relevant
	clear(relevant)

	consider := func(idx int) {
		e := &a.entities[idx]
		if _, seen := relevant[e.ID]; seen {
			return
		}
		dx := e.Pos[0] - observerPos[0]
		dy := e.Pos[1] - observerPos[1]
		dz := e.Pos[2] - observerPos[2]
		distSq := dx*dx + dy*dy + dz*dz
		maxDist := radius + max(e.Radius, 0)
		if !e.AlwaysRelevant && distSq > maxDist*maxDist {
			return
		}
		dist := math.Sqrt(distSq)
		relevant[e.ID] = struct{}{}

		prio := e.Priority
		if prio <= 0 || math.IsNaN(prio) || math.IsInf(prio, 0) {
			prio = 1.0
		}
		distFactor := 1.0 / (1.0 + dist/max(a.cfg.CellSize, 1.0))
		gain := prio * distFactor
		if e.AlwaysRelevant {
			gain += 1e6
		}
		acc := clientAccum[e.ID] + gain
		clientAccum[e.ID] = acc

		sz := e.ByteSize
		if sz <= 0 {
			sz = 16 + uvarintSize(uint64(len(e.Payload))) + len(e.Payload)
		}
		candidates = append(candidates, aoiCandidate{
			idx:      idx,
			accum:    acc,
			byteSize: sz,
			always:   e.AlwaysRelevant,
		})
	}

	for _, idx := range a.always {
		consider(idx)
	}
	for _, idx := range a.wide {
		consider(idx)
	}
	spanX := cellSpanCount(minCX, maxCX)
	spanY := cellSpanCount(minCY, maxCY)
	spanZ := cellSpanCount(minCZ, maxCZ)
	limit := int64(len(a.grid))
	// Iterate occupied grid directly when the clamped query box has more cells
	// than occupied buckets (also guarding against 64-bit product overflow).
	scanOccupied := spanX > limit || spanY > limit || spanZ > limit || spanX*spanY > limit || spanX*spanY*spanZ > limit
	if scanOccupied {
		for cell, idxs := range a.grid {
			if cell.x < minCX || cell.x > maxCX || cell.y < minCY || cell.y > maxCY || cell.z < minCZ || cell.z > maxCZ {
				continue
			}
			for _, idx := range idxs {
				consider(idx)
			}
		}
	} else {
		for cx := int64(minCX); cx <= int64(maxCX); cx++ {
			for cy := int64(minCY); cy <= int64(maxCY); cy++ {
				for cz := int64(minCZ); cz <= int64(maxCZ); cz++ {
					for _, idx := range a.grid[aoiCell{int32(cx), int32(cy), int32(cz)}] {
						consider(idx)
					}
				}
			}
		}
	}

	// Prune accumulators for entities that left this observer's AOI.
	for id := range clientAccum {
		if _, ok := relevant[id]; !ok {
			delete(clientAccum, id)
		}
	}

	culled = len(a.entities) - len(candidates)

	budget := a.cfg.ByteBudget
	ordered := aoiCandidates{items: candidates, entities: a.entities}
	heap.Init(&ordered)
	for ordered.Len() > 0 {
		if a.cfg.MaxEntities > 0 && len(dst) >= a.cfg.MaxEntities {
			deferred += ordered.Len()
			break
		}
		c := heap.Pop(&ordered).(aoiCandidate)
		if usedBytes+c.byteSize > budget && !c.always {
			deferred++
			continue
		}
		dst = append(dst, a.entities[c.idx])
		usedBytes += c.byteSize
		clientAccum[a.entities[c.idx].ID] = 0
	}
	scratch.candidates = candidates[:0]

	a.stats.Snapshots++
	a.stats.EntitiesConsidered += uint64(len(a.entities))
	a.stats.EntitiesCulled += uint64(culled)
	a.stats.EntitiesSent += uint64(len(dst))
	a.stats.EntitiesDeferred += uint64(deferred)
	a.stats.BytesSent += uint64(usedBytes)
	return dst, usedBytes, culled, deferred
}

// EncodeAOISnapshot encodes a filtered AOI entity slice into a binary room
// frame starting with wire.Prefix and KindAOISnapshot.
func EncodeAOISnapshot(tick uint64, entities []AOIEntity, dst []byte) []byte {
	return wire.AppendAOISnapshot(dst, tick, entities)
}

// DecodeAOISnapshot decodes a frame encoded by EncodeAOISnapshot.
func DecodeAOISnapshot(frame []byte) (uint64, []AOIEntity, error) {
	return wire.DecodeAOISnapshot(frame)
}

func clampGridCoord(v float64) int32 {
	if math.IsNaN(v) {
		return 0
	}
	if v > float64(math.MaxInt32) {
		return math.MaxInt32
	}
	if v < float64(math.MinInt32) {
		return math.MinInt32
	}
	return int32(v)
}

func finite3(v [3]float64) bool {
	return !math.IsNaN(v[0]) && !math.IsInf(v[0], 0) &&
		!math.IsNaN(v[1]) && !math.IsInf(v[1], 0) &&
		!math.IsNaN(v[2]) && !math.IsInf(v[2], 0)
}
