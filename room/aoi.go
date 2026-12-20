package room

import (
	"bytes"
	"container/heap"
	"encoding/binary"
	"math"
	"sort"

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
	// DeltaEnabled opts observer snapshots into Enter/Update/Leave deltas.
	// Room.SetAOIDelta can enable the same mode for individual clients.
	DeltaEnabled bool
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
	previous   map[uint32]AOIEntity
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

// EncodeAOISnapshotQuantized encodes an AOI snapshot using millimeter-quantized
// positions. The legacy EncodeAOISnapshot format remains the default.
func EncodeAOISnapshotQuantized(tick uint64, entities []AOIEntity, dst []byte) []byte {
	return wire.AppendAOISnapshotQuantized(dst, tick, entities)
}

// DecodeAOISnapshotQuantized decodes a quantized AOI snapshot.
func DecodeAOISnapshotQuantized(frame []byte) (uint64, []AOIEntity, error) {
	return wire.DecodeAOISnapshotQuantized(frame)
}

// AOIDeltaKind identifies a change in one observer's replicated entity set.
type AOIDeltaKind byte

const (
	AOIEnter AOIDeltaKind = iota + 1
	AOIUpdate
	AOILeave
	aoiDeltaVersion = 2
)

// AOIDelta describes one entity entering, changing within, or leaving an
// observer's AOI. Enter and Update carry Entity; Leave carries only ID.
type AOIDelta struct {
	Kind   AOIDeltaKind
	ID     uint32
	Entity AOIEntity
}

// SelectDeltaForObserver selects relevant entities and returns only changes
// since this observer's previous selection. Positions in the changes are
// quantized to millimeters using the wire AOI quantized encoder. Entities that
// are relevant but deferred by the byte budget retain their previous state.
func (a *SpatialAOI) SelectDeltaForObserver(clientID string, observerPos [3]float64, dst []AOIDelta) []AOIDelta {
	dst = dst[:0]
	forceClear := len(a.entities) == 0 || !finite3(observerPos)
	selected, _, _, _ := a.SelectForObserver(clientID, observerPos, nil)
	scratch := a.scratch[clientID]
	if scratch == nil {
		scratch = &aoiScratch{relevant: make(map[uint32]struct{})}
		a.scratch[clientID] = scratch
	}
	if scratch.previous == nil {
		scratch.previous = make(map[uint32]AOIEntity)
	}
	previous := scratch.previous
	selectedNow := make(map[uint32]struct{}, len(selected))
	for _, e := range selected {
		quantized, ok := quantizedAOIEntity(e)
		if !ok {
			continue
		}
		selectedNow[quantized.ID] = struct{}{}
		old, exists := previous[quantized.ID]
		if !exists {
			dst = append(dst, AOIDelta{Kind: AOIEnter, ID: quantized.ID, Entity: quantized})
		} else if !sameAOIState(old, quantized) {
			dst = append(dst, AOIDelta{Kind: AOIUpdate, ID: quantized.ID, Entity: quantized})
		} else {
			continue
		}
		previous[quantized.ID] = cloneAOIEntity(quantized)
	}
	for id := range previous {
		if _, ok := selectedNow[id]; ok {
			continue
		}
		if !forceClear {
			if _, stillRelevant := scratch.relevant[id]; stillRelevant {
				continue
			}
		}
		dst = append(dst, AOIDelta{Kind: AOILeave, ID: id})
		delete(previous, id)
	}
	sort.Slice(dst, func(i, j int) bool {
		if dst[i].ID != dst[j].ID {
			return dst[i].ID < dst[j].ID
		}
		return dst[i].Kind < dst[j].Kind
	})
	return dst
}

// EncodeAOIDeltaSnapshot encodes Enter/Update/Leave changes. Enter and Update
// records embed a one-entity frame from the wire quantized AOI encoder.
func EncodeAOIDeltaSnapshot(tick uint64, changes []AOIDelta, dst []byte) []byte {
	start := len(dst)
	body := make([]byte, 0, min(len(changes)*16, wire.MaxStateSize))
	count := 0
	for _, change := range changes {
		if count >= wire.MaxAOIEntities {
			break
		}
		if change.Kind != AOIEnter && change.Kind != AOIUpdate && change.Kind != AOILeave {
			continue
		}
		id := change.ID
		record := []byte{byte(change.Kind)}
		record = binary.AppendUvarint(record, uint64(id))
		if change.Kind != AOILeave {
			entity := change.Entity
			entity.ID = id
			encoded := wire.AppendAOISnapshotQuantized(nil, tick, []AOIEntity{entity})
			_, quantized, err := wire.DecodeAOISnapshotQuantized(encoded)
			if err != nil || len(quantized) != 1 {
				continue
			}
			record = binary.AppendUvarint(record, uint64(len(encoded)))
			record = append(record, encoded...)
		}
		if start+3+uvarintSize(tick)+uvarintSize(uint64(count+1))+len(body)+len(record) > wire.MaxStateSize {
			break
		}
		body = append(body, record...)
		count++
	}
	dst = append(dst, wire.Prefix, byte(wire.KindAOISnapshot), byte(aoiDeltaVersion))
	dst = binary.AppendUvarint(dst, tick)
	dst = binary.AppendUvarint(dst, uint64(count))
	return append(dst, body...)
}

// DecodeAOIDeltaSnapshot decodes a frame encoded by EncodeAOIDeltaSnapshot.
func DecodeAOIDeltaSnapshot(frame []byte) (uint64, []AOIDelta, error) {
	if len(frame) < 3 || len(frame) > wire.MaxStateSize || frame[0] != wire.Prefix || wire.Kind(frame[1]) != wire.KindAOISnapshot || frame[2] != byte(aoiDeltaVersion) {
		return 0, nil, wire.ErrMalformed
	}
	off := 3
	tick, ok := readAOIUint(frame, &off)
	if !ok {
		return 0, nil, wire.ErrMalformed
	}
	count, ok := readAOIUint(frame, &off)
	if !ok || count > wire.MaxAOIEntities {
		return 0, nil, wire.ErrMalformed
	}
	changes := make([]AOIDelta, 0, count)
	for i := uint64(0); i < count; i++ {
		if off >= len(frame) {
			return 0, nil, wire.ErrMalformed
		}
		kind := AOIDeltaKind(frame[off])
		off++
		if kind != AOIEnter && kind != AOIUpdate && kind != AOILeave {
			return 0, nil, wire.ErrMalformed
		}
		id, ok := readAOIUint(frame, &off)
		if !ok || id > math.MaxUint32 {
			return 0, nil, wire.ErrMalformed
		}
		change := AOIDelta{Kind: kind, ID: uint32(id)}
		if kind != AOILeave {
			n, ok := readAOIUint(frame, &off)
			if !ok || n > uint64(len(frame)-off) {
				return 0, nil, wire.ErrMalformed
			}
			entityTick, entities, err := wire.DecodeAOISnapshotQuantized(frame[off : off+int(n)])
			if err != nil || entityTick != tick || len(entities) != 1 || entities[0].ID != change.ID {
				return 0, nil, wire.ErrMalformed
			}
			change.Entity = entities[0]
			off += int(n)
		}
		changes = append(changes, change)
	}
	if off != len(frame) {
		return 0, nil, wire.ErrMalformed
	}
	return tick, changes, nil
}

func readAOIUint(frame []byte, off *int) (uint64, bool) {
	if *off >= len(frame) {
		return 0, false
	}
	v, n := binary.Uvarint(frame[*off:])
	if n <= 0 {
		return 0, false
	}
	*off += n
	return v, true
}

func quantizedAOIEntity(entity AOIEntity) (AOIEntity, bool) {
	frame := wire.AppendAOISnapshotQuantized(nil, 0, []AOIEntity{entity})
	_, entities, err := wire.DecodeAOISnapshotQuantized(frame)
	if err != nil || len(entities) != 1 {
		return AOIEntity{}, false
	}
	return entities[0], true
}

func sameAOIState(a, b AOIEntity) bool {
	return a.Pos == b.Pos && bytes.Equal(a.Payload, b.Payload)
}

func cloneAOIEntity(entity AOIEntity) AOIEntity {
	entity.Payload = append([]byte(nil), entity.Payload...)
	return entity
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
