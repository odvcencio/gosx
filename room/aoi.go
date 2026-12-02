package room

import (
	"encoding/binary"
	"errors"
	"math"
	"sort"

	"m31labs.dev/gosx/room/wire"
)

const (
	// KindAOISnapshot identifies an AOI-filtered spatial entity snapshot frame
	// sent per client after wire.Prefix (0x00).
	KindAOISnapshot wire.Kind = 'a'

	defaultAOICellSize   = 32.0
	defaultAOIRadius     = 128.0
	defaultAOIByteBudget = 1400
	defaultEntityBytes   = 32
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
type AOIEntity struct {
	ID             uint32
	Pos            [3]float64
	Radius         float64
	Priority       float64
	ByteSize       int
	AlwaysRelevant bool
	Payload        []byte
}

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
	idx         int
	accum       float64
	byteSize    int
	always      bool
}

// SpatialAOI maintains a uniform spatial hash grid over entities and a
// per-client priority accumulator so bandwidth-constrained rooms replicate
// nearby, high-priority entities first while preventing starvation of deferred
// entities.
type SpatialAOI struct {
	cfg      AOIConfig
	entities []AOIEntity
	grid     map[aoiCell][]int
	always   []int
	accum    map[string]map[uint32]float64
	stats    AOIStats
}

// NewSpatialAOI constructs a SpatialAOI filter with cfg.
func NewSpatialAOI(cfg AOIConfig) *SpatialAOI {
	return &SpatialAOI{
		cfg:   cfg.normalized(),
		grid:  make(map[aoiCell][]int),
		accum: make(map[string]map[uint32]float64),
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

// UpdateEntities rebuilds the spatial grid index for the current snapshot tick.
func (a *SpatialAOI) UpdateEntities(entities []AOIEntity) {
	for k, list := range a.grid {
		a.grid[k] = list[:0]
	}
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
		cell := aoiCell{
			x: clampGridCoord(math.Floor(e.Pos[0] * invCell)),
			y: clampGridCoord(math.Floor(e.Pos[1] * invCell)),
			z: clampGridCoord(math.Floor(e.Pos[2] * invCell)),
		}
		a.grid[cell] = append(a.grid[cell], i)
	}
}

// ForgetClient drops accumulated priority state for a disconnected client.
func (a *SpatialAOI) ForgetClient(clientID string) {
	delete(a.accum, clientID)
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

	candidates := make([]aoiCandidate, 0, 32)
	relevant := make(map[uint32]struct{}, 32)

	consider := func(idx int) {
		e := &a.entities[idx]
		if _, seen := relevant[e.ID]; seen {
			return
		}
		dx := e.Pos[0] - observerPos[0]
		dy := e.Pos[1] - observerPos[1]
		dz := e.Pos[2] - observerPos[2]
		dist := math.Sqrt(dx*dx + dy*dy + dz*dz)
		maxDist := radius + max(e.Radius, 0)
		if !e.AlwaysRelevant && dist > maxDist {
			return
		}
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
			if len(e.Payload) > 0 {
				sz = 16 + len(e.Payload)
			} else {
				sz = defaultEntityBytes
			}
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
	for cx := minCX; cx <= maxCX; cx++ {
		for cy := minCY; cy <= maxCY; cy++ {
			for cz := minCZ; cz <= maxCZ; cz++ {
				for _, idx := range a.grid[aoiCell{cx, cy, cz}] {
					consider(idx)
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

	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].always != candidates[j].always {
			return candidates[i].always
		}
		if candidates[i].accum != candidates[j].accum {
			return candidates[i].accum > candidates[j].accum
		}
		return a.entities[candidates[i].idx].ID < a.entities[candidates[j].idx].ID
	})

	budget := a.cfg.ByteBudget
	for _, c := range candidates {
		if a.cfg.MaxEntities > 0 && len(dst) >= a.cfg.MaxEntities {
			deferred++
			continue
		}
		if usedBytes+c.byteSize > budget && !c.always {
			deferred++
			continue
		}
		dst = append(dst, a.entities[c.idx])
		usedBytes += c.byteSize
		clientAccum[a.entities[c.idx].ID] = 0
	}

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
	dst = append(dst, wire.Prefix, byte(KindAOISnapshot))
	dst = binary.AppendUvarint(dst, tick)
	dst = binary.AppendUvarint(dst, uint64(len(entities)))
	for _, e := range entities {
		dst = binary.LittleEndian.AppendUint32(dst, e.ID)
		dst = binary.LittleEndian.AppendUint32(dst, math.Float32bits(float32(e.Pos[0])))
		dst = binary.LittleEndian.AppendUint32(dst, math.Float32bits(float32(e.Pos[1])))
		dst = binary.LittleEndian.AppendUint32(dst, math.Float32bits(float32(e.Pos[2])))
		dst = binary.AppendUvarint(dst, uint64(len(e.Payload)))
		dst = append(dst, e.Payload...)
	}
	return dst
}

// DecodeAOISnapshot decodes a frame encoded by EncodeAOISnapshot.
func DecodeAOISnapshot(frame []byte) (uint64, []AOIEntity, error) {
	if len(frame) < 2 || frame[0] != wire.Prefix || wire.Kind(frame[1]) != KindAOISnapshot {
		return 0, nil, errors.New("room: malformed AOI snapshot header")
	}
	off := 2
	tick, n := binary.Uvarint(frame[off:])
	if n <= 0 {
		return 0, nil, errors.New("room: malformed AOI tick")
	}
	off += n
	count, n := binary.Uvarint(frame[off:])
	if n <= 0 || count > 65536 {
		return 0, nil, errors.New("room: malformed AOI entity count")
	}
	off += n
	entities := make([]AOIEntity, 0, count)
	for i := uint64(0); i < count; i++ {
		if off+16 > len(frame) {
			return 0, nil, errors.New("room: truncated AOI entity")
		}
		id := binary.LittleEndian.Uint32(frame[off:])
		x := float64(math.Float32frombits(binary.LittleEndian.Uint32(frame[off+4:])))
		y := float64(math.Float32frombits(binary.LittleEndian.Uint32(frame[off+8:])))
		z := float64(math.Float32frombits(binary.LittleEndian.Uint32(frame[off+12:])))
		off += 16
		plen, n := binary.Uvarint(frame[off:])
		if n <= 0 || plen > uint64(len(frame)-off-n) {
			return 0, nil, errors.New("room: malformed AOI payload length")
		}
		off += n
		var payload []byte
		if plen > 0 {
			payload = append([]byte(nil), frame[off:off+int(plen)]...)
			off += int(plen)
		}
		entities = append(entities, AOIEntity{
			ID:      id,
			Pos:     [3]float64{x, y, z},
			Payload: payload,
		})
	}
	if off != len(frame) {
		return 0, nil, errors.New("room: trailing bytes in AOI snapshot")
	}
	return tick, entities, nil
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
