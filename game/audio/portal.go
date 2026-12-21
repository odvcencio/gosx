package audio

import (
	"fmt"
	"math"
	"sort"

	"m31labs.dev/gosx/game"
)

// AcousticRoom is a node in an acoustic portal graph. Zones contribute the
// room's reverb environment; their spatial weights are sampled at Position.
type AcousticRoom struct {
	ID       string
	Position game.Vec3
	Zone     *ReverbZone
	Zones    []*ReverbZone
}

// AcousticPortal connects two rooms bidirectionally. Aperture is the open-area
// fraction [0,1], WallTransmission is the closed-wall amplitude transmission
// [0,1], and DiffractionLossDB is optional additional edge loss. A simple
// narrow-aperture diffraction penalty of up to 6 dB is also applied as the
// aperture closes.
type AcousticPortal struct {
	ID                string
	RoomA             string
	RoomB             string
	Aperture          float64
	WallTransmission  float64
	DiffractionLossDB float64
}

// Transmission returns the portal's linear amplitude transmission after
// combining open-area and wall paths and applying the diffraction heuristic.
func (p AcousticPortal) Transmission() float64 {
	aperture := clamp01(p.Aperture)
	wall := clamp01(p.WallTransmission)
	openAndWall := aperture + (1-aperture)*wall
	diffractionDB := p.DiffractionLossDB + 6*(1-aperture)
	if math.IsNaN(diffractionDB) || math.IsInf(diffractionDB, 0) || diffractionDB < 0 {
		return 0
	}
	return openAndWall * math.Pow(10, -diffractionDB/20)
}

type acousticEdge struct {
	to        string
	portalIdx int
}

// AcousticGraph stores rooms and bidirectional portals. AddRoom and AddPortal
// are setup operations; graph queries are deterministic for a given graph.
type AcousticGraph struct {
	rooms     map[string]AcousticRoom
	portals   []AcousticPortal
	adjacency map[string][]acousticEdge
}

// PortalGraph is a shorter name for AcousticGraph.
type PortalGraph = AcousticGraph

// NewAcousticGraph creates an empty room/portal graph.
func NewAcousticGraph() *AcousticGraph {
	return &AcousticGraph{
		rooms:     make(map[string]AcousticRoom),
		adjacency: make(map[string][]acousticEdge),
	}
}

// NewPortalGraph is an alias constructor for NewAcousticGraph.
func NewPortalGraph() *PortalGraph { return NewAcousticGraph() }

// AddRoom adds a room. Its ID must be unique and non-empty.
func (g *AcousticGraph) AddRoom(room AcousticRoom) error {
	if g == nil {
		return fmt.Errorf("nil acoustic graph")
	}
	if g.rooms == nil {
		g.rooms = make(map[string]AcousticRoom)
	}
	if g.adjacency == nil {
		g.adjacency = make(map[string][]acousticEdge)
	}
	if room.ID == "" {
		return fmt.Errorf("acoustic room ID must not be empty")
	}
	if _, exists := g.rooms[room.ID]; exists {
		return fmt.Errorf("duplicate acoustic room %q", room.ID)
	}
	room.Zones = append([]*ReverbZone(nil), room.Zones...)
	if room.Zone != nil {
		room.Zones = append(room.Zones, room.Zone)
	}
	g.rooms[room.ID] = room
	g.adjacency[room.ID] = nil
	return nil
}

// AddPortal attaches a portal between two existing, distinct rooms. Portal IDs
// are required and unique, so equal-cost paths can be resolved consistently.
func (g *AcousticGraph) AddPortal(portal AcousticPortal) error {
	if g == nil {
		return fmt.Errorf("nil acoustic graph")
	}
	if portal.ID == "" {
		return fmt.Errorf("acoustic portal ID must not be empty")
	}
	if portal.RoomA == "" || portal.RoomB == "" || portal.RoomA == portal.RoomB {
		return fmt.Errorf("acoustic portal %q must connect two distinct rooms", portal.ID)
	}
	if _, ok := g.rooms[portal.RoomA]; !ok {
		return fmt.Errorf("portal %q references unknown room %q", portal.ID, portal.RoomA)
	}
	if _, ok := g.rooms[portal.RoomB]; !ok {
		return fmt.Errorf("portal %q references unknown room %q", portal.ID, portal.RoomB)
	}
	if !finiteAcoustic(portal.Aperture) || portal.Aperture < 0 || portal.Aperture > 1 {
		return fmt.Errorf("portal %q aperture must be in [0,1]", portal.ID)
	}
	if !finiteAcoustic(portal.WallTransmission) || portal.WallTransmission < 0 || portal.WallTransmission > 1 {
		return fmt.Errorf("portal %q wall transmission must be in [0,1]", portal.ID)
	}
	if !finiteAcoustic(portal.DiffractionLossDB) || portal.DiffractionLossDB < 0 {
		return fmt.Errorf("portal %q diffraction loss must be finite and non-negative", portal.ID)
	}
	for _, existing := range g.portals {
		if existing.ID == portal.ID {
			return fmt.Errorf("duplicate acoustic portal %q", portal.ID)
		}
	}
	index := len(g.portals)
	g.portals = append(g.portals, portal)
	g.adjacency[portal.RoomA] = append(g.adjacency[portal.RoomA], acousticEdge{to: portal.RoomB, portalIdx: index})
	g.adjacency[portal.RoomB] = append(g.adjacency[portal.RoomB], acousticEdge{to: portal.RoomA, portalIdx: index})
	for _, roomID := range []string{portal.RoomA, portal.RoomB} {
		sort.Slice(g.adjacency[roomID], func(i, j int) bool {
			a, b := g.adjacency[roomID][i], g.adjacency[roomID][j]
			if g.portals[a.portalIdx].ID != g.portals[b.portalIdx].ID {
				return g.portals[a.portalIdx].ID < g.portals[b.portalIdx].ID
			}
			return a.to < b.to
		})
	}
	return nil
}

// Path finds the least-loss route between rooms and returns its room IDs and
// linear amplitude transmission. The route cost is additive dB loss (equivalent
// to maximizing the product of portal transmissions); equal routes are broken
// lexicographically by their room-ID sequence.
func (g *AcousticGraph) Path(fromRoom, toRoom string) ([]string, float64, bool) {
	if g == nil || g.rooms[fromRoom].ID == "" || g.rooms[toRoom].ID == "" {
		return nil, 0, false
	}
	if fromRoom == toRoom {
		return []string{fromRoom}, 1, true
	}
	ids := make([]string, 0, len(g.rooms))
	for id := range g.rooms {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	const infinity = math.MaxFloat64
	distance := make(map[string]float64, len(ids))
	hops := make(map[string]int, len(ids))
	pathKey := make(map[string]string, len(ids))
	previous := make(map[string]string, len(ids))
	visited := make(map[string]bool, len(ids))
	for _, id := range ids {
		distance[id] = infinity
	}
	distance[fromRoom] = 0
	pathKey[fromRoom] = fromRoom
	for range len(ids) {
		current := ""
		best := infinity
		for _, id := range ids {
			if visited[id] {
				continue
			}
			if distance[id] < best || (distance[id] == best && (current == "" || hops[id] < hops[current] || (hops[id] == hops[current] && pathKey[id] < pathKey[current]))) {
				current, best = id, distance[id]
			}
		}
		if current == "" || best == infinity {
			break
		}
		if current == toRoom {
			break
		}
		visited[current] = true
		for _, edge := range g.adjacency[current] {
			if visited[edge.to] {
				continue
			}
			transmission := g.portals[edge.portalIdx].Transmission()
			if transmission <= 0 {
				continue
			}
			candidate := best - math.Log(transmission)
			candidateHops := hops[current] + 1
			candidateKey := pathKey[current] + "\x00" + edge.to
			if candidate < distance[edge.to]-1e-12 || (math.Abs(candidate-distance[edge.to]) <= 1e-12 && (candidateHops < hops[edge.to] || (candidateHops == hops[edge.to] && (pathKey[edge.to] == "" || candidateKey < pathKey[edge.to])))) {
				distance[edge.to] = candidate
				hops[edge.to] = candidateHops
				pathKey[edge.to] = candidateKey
				previous[edge.to] = current
			}
		}
	}
	if distance[toRoom] == infinity {
		return nil, 0, false
	}
	path := make([]string, 0, len(ids))
	for room := toRoom; room != ""; room = previous[room] {
		path = append(path, room)
		if room == fromRoom {
			break
		}
	}
	if path[len(path)-1] != fromRoom {
		return nil, 0, false
	}
	for i, j := 0, len(path)-1; i < j; i, j = i+1, j-1 {
		path[i], path[j] = path[j], path[i]
	}
	return path, math.Exp(-distance[toRoom]), true
}

// Transmission returns the greatest-amplitude path transmission between two
// rooms, or false if either room is unknown or the rooms are disconnected.
func (g *AcousticGraph) Transmission(fromRoom, toRoom string) (float64, bool) {
	_, transmission, ok := g.Path(fromRoom, toRoom)
	return transmission, ok
}

// BlendReverbSends finds the least-loss path from sourceRoom to every room and
// priority-blends its spatially active reverb zones. Portal attenuation reduces
// each remote zone's share; any remaining blend budget is filled from base.
func (g *AcousticGraph) BlendReverbSends(sourceRoom string, base ReverbZoneParams) ReverbBlendResult {
	baseResolved := base.Resolved()
	fallback := ReverbBlendResult{Duration: baseResolved.Duration, Decay: baseResolved.Decay, Wet: baseResolved.Wet, Dry: baseResolved.Dry}
	if g == nil || g.rooms[sourceRoom].ID == "" {
		return fallback
	}
	type activeSend struct {
		roomID string
		zone   *ReverbZone
		weight float64
		params ReverbZoneParams
	}
	var active []activeSend
	roomIDs := make([]string, 0, len(g.rooms))
	for id := range g.rooms {
		roomIDs = append(roomIDs, id)
	}
	sort.Strings(roomIDs)
	for _, roomID := range roomIDs {
		_, transmission, ok := g.Path(sourceRoom, roomID)
		if !ok || transmission <= 0 {
			continue
		}
		room := g.rooms[roomID]
		for _, zone := range room.Zones {
			weight := transmission * zone.WeightAt(room.Position)
			if weight > 0 {
				active = append(active, activeSend{roomID: roomID, zone: zone, weight: weight, params: zone.Params.Resolved()})
			}
		}
	}
	if len(active) == 0 {
		return fallback
	}
	sort.SliceStable(active, func(i, j int) bool {
		if active[i].zone.Priority != active[j].zone.Priority {
			return active[i].zone.Priority > active[j].zone.Priority
		}
		if active[i].zone.ID != active[j].zone.ID {
			return active[i].zone.ID < active[j].zone.ID
		}
		return active[i].roomID < active[j].roomID
	})
	remaining := 1.0
	var duration, decay, wet, dry float64
	var dominantID string
	maxWeight := -1.0
	usedCount := 0
	for i := 0; i < len(active) && remaining > 1e-9; {
		priority := active[i].zone.Priority
		j := i
		tierWeight := 0.0
		for j < len(active) && active[j].zone.Priority == priority {
			tierWeight += active[j].weight
			j++
		}
		if tierWeight > 0 {
			allocation := math.Min(remaining, tierWeight)
			scale := allocation / tierWeight
			for k := i; k < j; k++ {
				effective := active[k].weight * scale
				if effective <= 0 {
					continue
				}
				usedCount++
				params := active[k].params
				duration += effective * params.Duration
				decay += effective * params.Decay
				wet += effective * params.Wet
				dry += effective * params.Dry
				if effective > maxWeight {
					maxWeight = effective
					dominantID = active[k].zone.ID
				}
			}
			remaining -= allocation
		}
		i = j
	}
	if remaining > 0 {
		duration += remaining * baseResolved.Duration
		decay += remaining * baseResolved.Decay
		wet += remaining * baseResolved.Wet
		dry += remaining * baseResolved.Dry
	}
	return ReverbBlendResult{
		Duration: duration, Decay: decay, Wet: clamp01(wet), Dry: clamp01(dry),
		TotalWeight: clamp01(1 - remaining), ActiveZones: usedCount, DominantID: dominantID,
	}
}

func finiteAcoustic(value float64) bool { return !math.IsNaN(value) && !math.IsInf(value, 0) }

// SpatialVoiceParams is the portal-derived portion of a spatial voice's mixer
// state. Occlusion is the inverse of linear amplitude transmission.
type SpatialVoiceParams struct {
	Path         []string
	Transmission float64
	Occlusion    float64
	Reverb       ReverbBlendResult
	Reachable    bool
}

// EvaluatePortalPath combines route transmission with the source room's
// reverb sends into parameters suitable for updating a live spatial voice.
// An unreachable listener receives zero transmission and full occlusion.
func (g *AcousticGraph) EvaluatePortalPath(sourceRoom, listenerRoom string, base ReverbZoneParams) SpatialVoiceParams {
	params := SpatialVoiceParams{Occlusion: 1, Reverb: g.BlendReverbSends(sourceRoom, base)}
	if g == nil {
		return params
	}
	path, transmission, ok := g.Path(sourceRoom, listenerRoom)
	if !ok {
		return params
	}
	transmission = clamp01(transmission)
	params.Path = path
	params.Transmission = transmission
	params.Occlusion = 1 - transmission
	params.Reachable = true
	return params
}
