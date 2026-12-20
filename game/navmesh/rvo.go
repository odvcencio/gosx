//gosx:deterministic

package navmesh

import (
	"math"
	"sort"
)

const (
	rvoEpsilon         = 1e-6
	defaultAgentHeight = 1.8
)

// CrowdAgent holds the state and steering parameters of one RVO2 agent.
type CrowdAgent struct {
	ID                int
	Position          Vec3
	Velocity          Vec3
	PreferredVelocity Vec3
	Radius            float64
	Height            float64
	MaxSpeed          float64
	NeighborDist      float64
	TimeHorizon       float64
	TimeHorizonObst   float64
	MaxNeighbors      int
	Active            bool
}

// CrowdConfig configures a deterministic RVO2 crowd simulation.
type CrowdConfig struct {
	CellSize float64
	Mesh     *NavMesh
	Filter   QueryFilter
}

// ObstacleSegment is a static 2D/3D wall segment (A -> B in XZ) avoided by
// crowd agents.
type ObstacleSegment struct {
	A Vec3
	B Vec3
}

// CrowdObstacleSyncStats reports work performed by SyncObstaclesFromDynamicNavMesh.
type CrowdObstacleSyncStats struct {
	FullRebuilds     int
	IncrementalSyncs int
	SkippedSyncs     int
	LastDirtyPolys   int
	LastDirtyRegions int
	LastUpdatedSegs  int
	ActiveSegments   int
}

type vec2 struct {
	x float64
	z float64
}

func (v vec2) add(o vec2) vec2    { return vec2{x: v.x + o.x, z: v.z + o.z} }
func (v vec2) sub(o vec2) vec2    { return vec2{x: v.x - o.x, z: v.z - o.z} }
func (v vec2) mul(s float64) vec2 { return vec2{x: float64(v.x * s), z: float64(v.z * s)} }
func (v vec2) dot(o vec2) float64 { return float64(v.x*o.x) + float64(v.z*o.z) }
func (v vec2) det(o vec2) float64 { return float64(v.x*o.z) - float64(v.z*o.x) }
func (v vec2) len2() float64      { return float64(v.x*v.x) + float64(v.z*v.z) }
func (v vec2) len() float64       { return math.Sqrt(v.len2()) }

type orcaLine struct {
	point     vec2
	direction vec2
}

type agentNeighbor struct {
	idx    int
	id     int
	distSq float64
}

type obstacleGridEntry struct {
	segment int
	next    int
}

// Crowd simulates collision-free multi-agent velocity selection using
// reciprocal velocity obstacles (ORCA/RVO2) backed by a deterministic spatial
// hash grid.
type Crowd struct {
	cellSize  float64
	mesh      *NavMesh
	filter    QueryFilter
	agents    []CrowdAgent
	obstacles []ObstacleSegment
	nextID    int

	// Deterministic flat-array spatial hash (no Go map iteration).
	cellHeads        []int
	nextInCell       []int
	visitedStamp     []int
	stampGen         int
	obstacleHeads    []int
	obstacleCells    []obstacleGridEntry
	obstacleCellFree []int
	obstacleSeen     []int
	obstacleGen      int
	obstacleQuery    []int
	segActive        []bool
	freeObstacles    []int
	activeSegCount   int
	polySegs         [][]int
	syncedNav        *DynamicNavMesh
	syncedRev        uint64
	syncedFilter     QueryFilter
	syncStats        CrowdObstacleSyncStats
	segScratch       [][2]Vec3
	newVels          []vec2
	orcaScratch      []orcaLine
	nbrScratch       []agentNeighbor
	projScratch      []orcaLine
}

// NewCrowd creates an RVO2 crowd steering simulator.
func NewCrowd(cfg CrowdConfig) *Crowd {
	cellSize := cfg.CellSize
	if cellSize <= 0 {
		cellSize = 4.0
	}
	filter := cfg.Filter
	// Only an entirely unspecified filter gets the default: a caller may set
	// just AgentHeight (or AgentRadius/AreaCost) and rely on flag masks of
	// zero meaning "no restriction" in QueryFilter.allows.
	unspecified := filter.IncludeFlags == 0 && filter.ExcludeFlags == 0 &&
		filter.AgentHeight == 0 && filter.AgentRadius == 0
	if unspecified {
		for _, c := range filter.AreaCost {
			if c != 0 {
				unspecified = false
				break
			}
		}
	}
	if unspecified {
		filter = DefaultFilter()
	}
	return &Crowd{
		cellSize: cellSize,
		mesh:     cfg.Mesh,
		filter:   filter,
		nextID:   1,
	}
}

// SetMesh updates the optional navmesh used to clamp stepped agent positions.
func (c *Crowd) SetMesh(m *NavMesh) {
	if c != nil {
		c.mesh = m
	}
}

// SetObstacleSegments replaces static boundary segments avoided by the crowd.
func (c *Crowd) SetObstacleSegments(segs [][2]Vec3) {
	if c == nil {
		return
	}
	c.syncedNav = nil
	c.syncedRev = 0
	c.polySegs = c.polySegs[:0]
	c.freeObstacles = c.freeObstacles[:0]
	c.obstacles = c.obstacles[:0]
	c.segActive = c.segActive[:0]
	for _, s := range segs {
		c.obstacles = append(c.obstacles, ObstacleSegment{A: s[0], B: s[1]})
		c.segActive = append(c.segActive, true)
	}
	c.activeSegCount = len(c.obstacles)
	c.rebuildObstacleGrid()
}

// SyncStats returns metrics from SyncObstaclesFromDynamicNavMesh calls.
func (c *Crowd) SyncStats() CrowdObstacleSyncStats {
	if c == nil {
		return CrowdObstacleSyncStats{}
	}
	st := c.syncStats
	st.ActiveSegments = c.activeSegCount
	return st
}

// ActiveObstacleSegments returns a copy of all currently active obstacle
// wall segments tracked by the crowd.
func (c *Crowd) ActiveObstacleSegments() [][2]Vec3 {
	if c == nil || c.activeSegCount == 0 {
		return nil
	}
	out := make([][2]Vec3, 0, c.activeSegCount)
	for i, seg := range c.obstacles {
		if len(c.segActive) == len(c.obstacles) && !c.segActive[i] {
			continue
		}
		out = append(out, [2]Vec3{seg.A, seg.B})
	}
	return out
}

func (c *Crowd) rebuildObstacleGrid() {
	n := len(c.obstacles)
	c.obstacleCellFree = c.obstacleCellFree[:0]
	if c.activeSegCount == 0 || n == 0 {
		c.obstacleHeads = c.obstacleHeads[:0]
		c.obstacleCells = c.obstacleCells[:0]
		c.obstacleSeen = c.obstacleSeen[:0]
		c.obstacleGen = 0
		c.obstacleQuery = c.obstacleQuery[:0]
		return
	}
	tableSize := 64
	for tableSize < c.activeSegCount*2 {
		tableSize <<= 1
	}
	if cap(c.obstacleHeads) < tableSize {
		c.obstacleHeads = make([]int, tableSize)
	} else {
		c.obstacleHeads = c.obstacleHeads[:tableSize]
	}
	for i := range c.obstacleHeads {
		c.obstacleHeads[i] = -1
	}
	if cap(c.obstacleSeen) < n {
		c.obstacleSeen = make([]int, n)
	} else {
		c.obstacleSeen = c.obstacleSeen[:n]
		for i := range c.obstacleSeen {
			c.obstacleSeen[i] = 0
		}
	}
	c.obstacleGen = 0
	c.obstacleCells = c.obstacleCells[:0]
	c.obstacleQuery = c.obstacleQuery[:0]
	for i, seg := range c.obstacles {
		if len(c.segActive) == n && !c.segActive[i] {
			continue
		}
		c.indexObstacle(i, seg)
	}
}

func (c *Crowd) addObstacleBucket(i, bucket int) {
	head := c.obstacleHeads[bucket]
	// One segment is inserted at a time. A hash collision can only
	// duplicate it at the head of the chain.
	if head >= 0 && c.obstacleCells[head].segment == i {
		return
	}
	entry := obstacleGridEntry{segment: i, next: head}
	if n := len(c.obstacleCellFree); n > 0 {
		idx := c.obstacleCellFree[n-1]
		c.obstacleCellFree = c.obstacleCellFree[:n-1]
		c.obstacleCells[idx] = entry
		c.obstacleHeads[bucket] = idx
		return
	}
	c.obstacleCells = append(c.obstacleCells, entry)
	c.obstacleHeads[bucket] = len(c.obstacleCells) - 1
}

func (c *Crowd) removeObstacleBucket(i, bucket int) {
	prev := -1
	for cur := c.obstacleHeads[bucket]; cur >= 0; {
		nxt := c.obstacleCells[cur].next
		if c.obstacleCells[cur].segment == i {
			if prev < 0 {
				c.obstacleHeads[bucket] = nxt
			} else {
				c.obstacleCells[prev].next = nxt
			}
			c.obstacleCells[cur] = obstacleGridEntry{segment: -1, next: -1}
			c.obstacleCellFree = append(c.obstacleCellFree, cur)
		} else {
			prev = cur
		}
		cur = nxt
	}
}

// visitObstacleBuckets visits the hash buckets crossed by the segment in XZ.
// At a corner it includes both side cells as well as the diagonal. Queries
// still test exact distance after the hash lookup.
func (c *Crowd) visitObstacleBuckets(s ObstacleSegment, fn func(bucket int)) {
	n := len(c.obstacleHeads)
	if n == 0 {
		return
	}
	x, z := c.cellCoords(s.A)
	ex, ez := c.cellCoords(s.B)
	dx, dz := math.Abs(s.B.X-s.A.X), math.Abs(s.B.Z-s.A.Z)
	// Bound very long traversals by the number of possible hash buckets.
	// The query deduplicates segments and rejects distant geometry.
	limit := float64(4 * n)
	if (dx+dz)/c.cellSize > limit || math.Abs(float64(ex)-float64(x))+math.Abs(float64(ez)-float64(z)) > limit+2 {
		for b := range c.obstacleHeads {
			fn(b)
		}
		return
	}
	add := func(x, z int) { fn(cellBucket(x, z, n)) }
	add(x, z)
	stepX, stepZ := 1, 1
	if ex < x {
		stepX = -1
	}
	if ez < z {
		stepZ = -1
	}
	// Compare the two next crossing times by cross multiplication. Use
	// coordinates relative to the original endpoint to avoid cumulative
	// error on long diagonals and keep axis-aligned walls division-free.
	for x != ex || z != ez {
		switch {
		case x == ex:
			z += stepZ
		case z == ez:
			x += stepX
		default:
			tx := float64(math.Abs(float64(float64(x+(stepX+1)/2)*c.cellSize)-s.A.X) * dz)
			tz := float64(math.Abs(float64(float64(z+(stepZ+1)/2)*c.cellSize)-s.A.Z) * dx)
			switch {
			case tx < tz:
				x += stepX
			case tz < tx:
				z += stepZ
			default:
				add(x+stepX, z)
				add(x, z+stepZ)
				x += stepX
				z += stepZ
			}
		}
		add(x, z)
	}
}

func (c *Crowd) indexObstacle(i int, s ObstacleSegment) {
	c.visitObstacleBuckets(s, func(bucket int) {
		c.addObstacleBucket(i, bucket)
	})
}

func (c *Crowd) unindexObstacle(i int, s ObstacleSegment) {
	c.visitObstacleBuckets(s, func(bucket int) {
		c.removeObstacleBucket(i, bucket)
	})
}

func (c *Crowd) obstacleSegmentsNear(pos vec2, rangeDist float64) []int {
	c.obstacleQuery = c.obstacleQuery[:0]
	if len(c.obstacles) == 0 || len(c.obstacleHeads) == 0 {
		return c.obstacleQuery
	}
	minGX, minGZ := c.cellCoords(Vec3{X: pos.x - rangeDist, Z: pos.z - rangeDist})
	maxGX, maxGZ := c.cellCoords(Vec3{X: pos.x + rangeDist, Z: pos.z + rangeDist})
	c.obstacleGen++
	if c.obstacleGen <= 0 {
		for i := range c.obstacleSeen {
			c.obstacleSeen[i] = 0
		}
		c.obstacleGen = 1
	}
	for gz := minGZ; gz <= maxGZ; gz++ {
		for gx := minGX; gx <= maxGX; gx++ {
			bucket := cellBucket(gx, gz, len(c.obstacleHeads))
			for entryIdx := c.obstacleHeads[bucket]; entryIdx >= 0; entryIdx = c.obstacleCells[entryIdx].next {
				segment := c.obstacleCells[entryIdx].segment
				if segment < 0 || segment >= len(c.obstacles) {
					continue
				}
				if len(c.segActive) == len(c.obstacles) && !c.segActive[segment] {
					continue
				}
				if c.obstacleSeen[segment] != c.obstacleGen {
					c.obstacleSeen[segment] = c.obstacleGen
					c.obstacleQuery = append(c.obstacleQuery, segment)
				}
			}
		}
	}
	sort.Ints(c.obstacleQuery)
	return c.obstacleQuery
}

// SyncObstaclesFromDynamicNavMesh updates the crowd's navmesh pointer and
// boundary segments from a DynamicNavMesh. When the crowd is already synced to
// d within its dirty-region revision history, only the dirty polygons'
// boundary segments and spatial hash entries are updated incrementally.
func (c *Crowd) SyncObstaclesFromDynamicNavMesh(d *DynamicNavMesh) {
	if c == nil || d == nil {
		return
	}
	c.mesh = d.Mesh()
	if c.mesh == nil {
		c.SetObstacleSegments(nil)
		c.syncedNav = d
		c.syncedRev = d.obsRev
		c.syncedFilter = c.filter
		c.syncStats.FullRebuilds++
		c.syncStats.LastDirtyPolys = 0
		c.syncStats.LastDirtyRegions = 0
		c.syncStats.LastUpdatedSegs = 0
		return
	}

	if c.syncedNav == d && c.syncedFilter == c.filter {
		if c.syncedRev == d.obsRev {
			c.syncStats.SkippedSyncs++
			c.syncStats.LastDirtyPolys = 0
			c.syncStats.LastDirtyRegions = 0
			c.syncStats.LastUpdatedSegs = 0
			return
		}
		if dirtyPolys, regionCount, ok := d.collectDirtyPolysSince(c.syncedRev); ok {
			c.syncDirtyPolys(d, dirtyPolys, regionCount)
			c.syncedRev = d.obsRev
			return
		}
	}

	// Full sync (initial sync, different DynamicNavMesh/filter, or history overflow).
	c.fullSyncFromDynamicNavMesh(d)
}

func (c *Crowd) ensurePolySegsLen(n int) {
	if len(c.polySegs) >= n {
		return
	}
	grow := make([][]int, n-len(c.polySegs))
	c.polySegs = append(c.polySegs, grow...)
}

func (c *Crowd) fullSyncFromDynamicNavMesh(d *DynamicNavMesh) {
	numPolys := len(d.active.Polys)
	c.ensurePolySegsLen(numPolys)
	for i := range c.polySegs {
		c.polySegs[i] = c.polySegs[i][:0]
	}
	c.obstacles = c.obstacles[:0]
	c.segActive = c.segActive[:0]
	c.freeObstacles = c.freeObstacles[:0]

	for pIdx := 0; pIdx < numPolys; pIdx++ {
		c.segScratch = d.appendPolyBoundarySegments(pIdx, c.filter, c.segScratch[:0])
		for _, s := range c.segScratch {
			segIdx := len(c.obstacles)
			c.obstacles = append(c.obstacles, ObstacleSegment{A: s[0], B: s[1]})
			c.segActive = append(c.segActive, true)
			c.polySegs[pIdx] = append(c.polySegs[pIdx], segIdx)
		}
	}
	c.activeSegCount = len(c.obstacles)
	c.rebuildObstacleGrid()

	c.syncedNav = d
	c.syncedRev = d.obsRev
	c.syncedFilter = c.filter
	c.syncStats.FullRebuilds++
	c.syncStats.LastDirtyPolys = numPolys
	c.syncStats.LastDirtyRegions = 0
	c.syncStats.LastUpdatedSegs = len(c.obstacles)
}

func (c *Crowd) syncDirtyPolys(d *DynamicNavMesh, dirtyPolys []int, regionCount int) {
	if len(dirtyPolys) == 0 {
		c.syncStats.IncrementalSyncs++
		c.syncStats.LastDirtyPolys = 0
		c.syncStats.LastDirtyRegions = regionCount
		c.syncStats.LastUpdatedSegs = 0
		return
	}
	maxPoly := dirtyPolys[len(dirtyPolys)-1] + 1
	c.ensurePolySegsLen(maxPoly)

	needGridRebuild := len(c.obstacleHeads) == 0
	updatedSegs := 0
	for _, pIdx := range dirtyPolys {
		// Remove previous segments owned by pIdx.
		oldSegs := c.polySegs[pIdx]
		for _, segIdx := range oldSegs {
			if segIdx < 0 || segIdx >= len(c.obstacles) || !c.segActive[segIdx] {
				continue
			}
			if !needGridRebuild {
				c.unindexObstacle(segIdx, c.obstacles[segIdx])
			}
			c.segActive[segIdx] = false
			c.activeSegCount--
			c.freeObstacles = append(c.freeObstacles, segIdx)
			updatedSegs++
		}
		c.polySegs[pIdx] = oldSegs[:0]

		// Insert current boundary segments for pIdx.
		c.segScratch = d.appendPolyBoundarySegments(pIdx, c.filter, c.segScratch[:0])
		for _, s := range c.segScratch {
			seg := ObstacleSegment{A: s[0], B: s[1]}
			var segIdx int
			if n := len(c.freeObstacles); n > 0 {
				segIdx = c.freeObstacles[n-1]
				c.freeObstacles = c.freeObstacles[:n-1]
				c.obstacles[segIdx] = seg
				c.segActive[segIdx] = true
			} else {
				segIdx = len(c.obstacles)
				c.obstacles = append(c.obstacles, seg)
				c.segActive = append(c.segActive, true)
				c.obstacleSeen = append(c.obstacleSeen, 0)
			}
			c.activeSegCount++
			c.polySegs[pIdx] = append(c.polySegs[pIdx], segIdx)
			updatedSegs++
			if !needGridRebuild {
				if c.activeSegCount*2 > len(c.obstacleHeads) {
					needGridRebuild = true
				} else {
					c.indexObstacle(segIdx, seg)
				}
			}
		}
	}

	if needGridRebuild {
		c.rebuildObstacleGrid()
	}

	c.syncStats.IncrementalSyncs++
	c.syncStats.LastDirtyPolys = len(dirtyPolys)
	c.syncStats.LastDirtyRegions = regionCount
	c.syncStats.LastUpdatedSegs = updatedSegs
}

// AddAgent registers a new crowd agent with sensible defaults and returns its ID.
func (c *Crowd) AddAgent(a CrowdAgent) int {
	if c == nil {
		return 0
	}
	if a.ID <= 0 {
		a.ID = c.nextID
		c.nextID++
	} else if a.ID >= c.nextID {
		c.nextID = a.ID + 1
	}
	if a.Radius <= 0 {
		a.Radius = 0.4
	}
	if a.Height <= 0 {
		a.Height = defaultAgentHeight
	}
	if a.MaxSpeed <= 0 {
		a.MaxSpeed = 3.5
	}
	if a.NeighborDist <= 0 {
		a.NeighborDist = 6.0
	}
	if a.TimeHorizon <= 0 {
		a.TimeHorizon = 2.0
	}
	if a.TimeHorizonObst <= 0 {
		a.TimeHorizonObst = 1.0
	}
	if a.MaxNeighbors <= 0 {
		a.MaxNeighbors = 10
	}
	a.Active = true
	c.agents = append(c.agents, a)
	return a.ID
}

// RemoveAgent deactivates and removes an agent by ID.
func (c *Crowd) RemoveAgent(id int) bool {
	if c == nil {
		return false
	}
	for i := range c.agents {
		if c.agents[i].ID == id {
			c.agents = append(c.agents[:i], c.agents[i+1:]...)
			return true
		}
	}
	return false
}

// SetPreferredVelocity updates the desired steering velocity for agent id.
func (c *Crowd) SetPreferredVelocity(id int, pref Vec3) bool {
	if c == nil {
		return false
	}
	for i := range c.agents {
		if c.agents[i].ID == id {
			c.agents[i].PreferredVelocity = pref
			return true
		}
	}
	return false
}

// Agent returns a copy of the agent state for id.
func (c *Crowd) Agent(id int) (CrowdAgent, bool) {
	if c == nil {
		return CrowdAgent{}, false
	}
	for i := range c.agents {
		if c.agents[i].ID == id {
			return c.agents[i], true
		}
	}
	return CrowdAgent{}, false
}

// Agents returns a defensive copy of all registered agents.
func (c *Crowd) Agents() []CrowdAgent {
	if c == nil || len(c.agents) == 0 {
		return nil
	}
	out := make([]CrowdAgent, len(c.agents))
	copy(out, c.agents)
	return out
}

// SpatialHashBucketCount returns the current spatial hash bucket table size.
func (c *Crowd) SpatialHashBucketCount() int {
	if c == nil {
		return 0
	}
	return len(c.cellHeads)
}

// Step advances the crowd simulation by dt seconds using spatial hashing and
// RVO2 ORCA half-plane linear programming.
func (c *Crowd) Step(dt float64) {
	if c == nil || dt <= 0 || len(c.agents) == 0 {
		return
	}
	c.rebuildSpatialHash()

	n := len(c.agents)
	if cap(c.newVels) < n {
		c.newVels = make([]vec2, n)
	} else {
		c.newVels = c.newVels[:n]
	}

	for i := 0; i < n; i++ {
		ag := &c.agents[i]
		if !ag.Active {
			c.newVels[i] = vec2{}
			continue
		}
		c.newVels[i] = c.computeAgentVelocity(i, dt)
	}

	for i := 0; i < n; i++ {
		ag := &c.agents[i]
		if !ag.Active {
			continue
		}
		nv := c.newVels[i]
		ag.Velocity.X = nv.x
		ag.Velocity.Z = nv.z
		nextPos := Vec3{
			X: ag.Position.X + float64(nv.x*dt),
			Y: ag.Position.Y + float64(ag.Velocity.Y*dt),
			Z: ag.Position.Z + float64(nv.z*dt),
		}
		if c.mesh != nil {
			if clamped, _, ok := c.mesh.ClampPoint(nextPos, Vec3{X: 2, Y: 4, Z: 2}, c.filter); ok {
				nextPos = clamped
			}
		}
		ag.Position = nextPos
	}
}

func (c *Crowd) rebuildSpatialHash() {
	n := len(c.agents)
	tableSize := 64
	for tableSize < n*2 {
		tableSize <<= 1
	}
	if cap(c.cellHeads) < tableSize {
		c.cellHeads = make([]int, tableSize)
	} else {
		c.cellHeads = c.cellHeads[:tableSize]
	}
	for i := range c.cellHeads {
		c.cellHeads[i] = -1
	}
	if cap(c.nextInCell) < n {
		c.nextInCell = make([]int, n)
	} else {
		c.nextInCell = c.nextInCell[:n]
	}
	if cap(c.visitedStamp) < n {
		c.visitedStamp = make([]int, n)
	} else {
		c.visitedStamp = c.visitedStamp[:n]
	}

	for i := 0; i < n; i++ {
		if !c.agents[i].Active {
			c.nextInCell[i] = -1
			continue
		}
		gx, gz := c.cellCoords(c.agents[i].Position)
		bucket := cellBucket(gx, gz, len(c.cellHeads))
		c.nextInCell[i] = c.cellHeads[bucket]
		c.cellHeads[bucket] = i
	}
}

func (c *Crowd) cellCoords(p Vec3) (int, int) {
	return int(math.Floor(p.X / c.cellSize)), int(math.Floor(p.Z / c.cellSize))
}

func cellBucket(gx, gz, tableSize int) int {
	h := uint64(int64(gx)*73856093) ^ uint64(int64(gz)*19349663)
	return int(h & uint64(tableSize-1))
}

func agentHeight(a *CrowdAgent) float64 {
	if a != nil && a.Height > 0 {
		return a.Height
	}
	return defaultAgentHeight
}

func verticalRangesOverlap(minA, maxA, minB, maxB float64) bool {
	return minA < maxB-rvoEpsilon && minB < maxA-rvoEpsilon
}

func (c *Crowd) queryNeighbors(agentIdx int) []agentNeighbor {
	ag := &c.agents[agentIdx]
	agMinY := ag.Position.Y
	agMaxY := agMinY + agentHeight(ag)
	rangeSq := float64(ag.NeighborDist * ag.NeighborDist)
	minGX, minGZ := c.cellCoords(Vec3{X: ag.Position.X - ag.NeighborDist, Z: ag.Position.Z - ag.NeighborDist})
	maxGX, maxGZ := c.cellCoords(Vec3{X: ag.Position.X + ag.NeighborDist, Z: ag.Position.Z + ag.NeighborDist})

	c.stampGen++
	if c.stampGen == 0 {
		for i := range c.visitedStamp {
			c.visitedStamp[i] = 0
		}
		c.stampGen = 1
	}
	stamp := c.stampGen
	c.visitedStamp[agentIdx] = stamp

	c.nbrScratch = c.nbrScratch[:0]
	posI := vec2{x: ag.Position.X, z: ag.Position.Z}
	mask := len(c.cellHeads)
	lessNeighbor := func(a, b agentNeighbor) bool {
		if a.distSq != b.distSq {
			return a.distSq < b.distSq
		}
		if a.id != b.id {
			return a.id < b.id
		}
		return a.idx < b.idx
	}
	limit := ag.MaxNeighbors
	bounded := limit > 0
	for gz := minGZ; gz <= maxGZ; gz++ {
		for gx := minGX; gx <= maxGX; gx++ {
			bucket := cellBucket(gx, gz, mask)
			for idx := c.cellHeads[bucket]; idx >= 0; idx = c.nextInCell[idx] {
				if c.visitedStamp[idx] == stamp {
					continue
				}
				c.visitedStamp[idx] = stamp
				other := &c.agents[idx]
				if !other.Active {
					continue
				}
				otherMinY := other.Position.Y
				otherMaxY := otherMinY + agentHeight(other)
				if !verticalRangesOverlap(agMinY, agMaxY, otherMinY, otherMaxY) {
					continue
				}
				dSq := vec2{x: other.Position.X, z: other.Position.Z}.sub(posI).len2()
				if dSq <= rangeSq {
					nb := agentNeighbor{idx: idx, id: other.ID, distSq: dSq}
					if !bounded || len(c.nbrScratch) < limit {
						c.nbrScratch = append(c.nbrScratch, nb)
						if bounded {
							for child := len(c.nbrScratch) - 1; child > 0; {
								parent := (child - 1) / 2
								if !lessNeighbor(c.nbrScratch[parent], c.nbrScratch[child]) {
									break
								}
								c.nbrScratch[parent], c.nbrScratch[child] = c.nbrScratch[child], c.nbrScratch[parent]
								child = parent
							}
						}
					} else if lessNeighbor(nb, c.nbrScratch[0]) {
						c.nbrScratch[0] = nb
						for parent := 0; ; {
							left := parent*2 + 1
							if left >= len(c.nbrScratch) {
								break
							}
							worst := left
							if right := left + 1; right < len(c.nbrScratch) && lessNeighbor(c.nbrScratch[worst], c.nbrScratch[right]) {
								worst = right
							}
							if !lessNeighbor(c.nbrScratch[parent], c.nbrScratch[worst]) {
								break
							}
							c.nbrScratch[parent], c.nbrScratch[worst] = c.nbrScratch[worst], c.nbrScratch[parent]
							parent = worst
						}
					}
				}
			}
		}
	}

	sort.Slice(c.nbrScratch, func(i, j int) bool { return lessNeighbor(c.nbrScratch[i], c.nbrScratch[j]) })
	return c.nbrScratch
}

func (c *Crowd) computeAgentVelocity(agentIdx int, dt float64) vec2 {
	ag := &c.agents[agentIdx]
	agMinY := ag.Position.Y
	agH := agentHeight(ag)
	agMaxY := agMinY + agH
	wallH := agH
	if c.mesh != nil && c.mesh.AgentHeight > wallH {
		wallH = c.mesh.AgentHeight
	}
	posA := vec2{x: ag.Position.X, z: ag.Position.Z}
	velA := vec2{x: ag.Velocity.X, z: ag.Velocity.Z}
	pref := vec2{x: ag.PreferredVelocity.X, z: ag.PreferredVelocity.Z}
	if l := pref.len(); l > ag.MaxSpeed && l > rvoEpsilon {
		pref = pref.mul(ag.MaxSpeed / l)
	}

	c.orcaScratch = c.orcaScratch[:0]

	// 1. Static obstacle segment ORCA lines (full avoidance weight 1.0), filtered by vertical overlap.
	invTimeHorizonObst := 1.0 / ag.TimeHorizonObst
	obstRange := float64(ag.TimeHorizonObst*ag.MaxSpeed) + ag.Radius
	for _, segIdx := range c.obstacleSegmentsNear(posA, obstRange) {
		seg := c.obstacles[segIdx]
		a := vec2{x: seg.A.X, z: seg.A.Z}
		b := vec2{x: seg.B.X, z: seg.B.Z}
		ab := b.sub(a)
		abLen2 := ab.len2()
		if abLen2 <= rvoEpsilon*rvoEpsilon {
			continue
		}
		t := posA.sub(a).dot(ab) / abLen2
		if t < 0 {
			t = 0
		} else if t > 1 {
			t = 1
		}
		segY := seg.A.Y + float64((seg.B.Y-seg.A.Y)*t)
		if !verticalRangesOverlap(agMinY, agMaxY, segY, segY+wallH) {
			continue
		}
		if line, ok := obstacleSegmentORCALine(posA, velA, ag.Radius, invTimeHorizonObst, dt, obstRange, a, b); ok {
			c.orcaScratch = append(c.orcaScratch, line)
		}
	}
	numObstLines := len(c.orcaScratch)

	// 2. Reciprocal agent ORCA lines (50/50 split).
	invTimeHorizon := 1.0 / ag.TimeHorizon
	invTimeStep := 1.0 / dt
	neighbors := c.queryNeighbors(agentIdx)
	for _, nb := range neighbors {
		other := &c.agents[nb.idx]
		posB := vec2{x: other.Position.X, z: other.Position.Z}
		velB := vec2{x: other.Velocity.X, z: other.Velocity.Z}

		relPos := posB.sub(posA)
		relVel := velA.sub(velB)
		distSq := relPos.len2()
		combinedRadius := ag.Radius + other.Radius
		combinedRadiusSq := float64(combinedRadius * combinedRadius)

		var line orcaLine
		var u vec2

		if distSq > combinedRadiusSq {
			w := relVel.sub(relPos.mul(invTimeHorizon))
			wLenSq := w.len2()
			dotProduct1 := w.dot(relPos)

			if dotProduct1 < 0 && float64(dotProduct1*dotProduct1) > float64(combinedRadiusSq*wLenSq) {
				wLen := math.Sqrt(wLenSq)
				var unitW vec2
				if wLen > rvoEpsilon {
					unitW = w.mul(1.0 / wLen)
				} else {
					unitW = vec2{x: 1, z: 0}
				}
				// Break exact collinear head-on symmetry deterministically so
				// symmetric antipodal agents pass shoulder-to-shoulder.
				if math.Abs(relPos.det(unitW)) <= 1e-9 {
					unitW = vec2{x: unitW.x - float64(0.02*unitW.z), z: unitW.z + float64(0.02*unitW.x)}
					ul := unitW.len()
					if ul > rvoEpsilon {
						unitW = unitW.mul(1.0 / ul)
					}
				}
				line.direction = vec2{x: unitW.z, z: -unitW.x}
				u = unitW.mul(float64(combinedRadius*invTimeHorizon) - wLen)
			} else {
				leg := math.Sqrt(math.Max(0, distSq-combinedRadiusSq))
				if relPos.det(w) > 0 {
					line.direction = vec2{
						x: float64(relPos.x*leg) - float64(relPos.z*combinedRadius),
						z: float64(relPos.x*combinedRadius) + float64(relPos.z*leg),
					}.mul(1.0 / distSq)
				} else {
					line.direction = vec2{
						x: float64(relPos.x*leg) + float64(relPos.z*combinedRadius),
						z: -float64(relPos.x*combinedRadius) + float64(relPos.z*leg),
					}.mul(-1.0 / distSq)
				}
				dotProduct2 := relVel.dot(line.direction)
				u = line.direction.mul(dotProduct2).sub(relVel)
			}
		} else {
			w := relVel.sub(relPos.mul(invTimeStep))
			wLen := w.len()
			var unitW vec2
			if wLen > rvoEpsilon {
				unitW = w.mul(1.0 / wLen)
			} else if distSq > rvoEpsilon*rvoEpsilon {
				unitW = relPos.mul(-1.0 / math.Sqrt(distSq))
			} else {
				// Deterministic symmetry break when centers coincide exactly.
				if ag.ID < other.ID {
					unitW = vec2{x: -1, z: 0}
				} else {
					unitW = vec2{x: 1, z: 0}
				}
			}
			line.direction = vec2{x: unitW.z, z: -unitW.x}
			u = unitW.mul(float64(combinedRadius*invTimeStep) - wLen)
		}

		line.point = velA.add(u.mul(0.5))
		c.orcaScratch = append(c.orcaScratch, line)
	}

	result := pref
	lineFail := linearProgram2(c.orcaScratch, ag.MaxSpeed, pref, false, &result)
	if lineFail < len(c.orcaScratch) {
		linearProgram3Scratch(c.orcaScratch, numObstLines, lineFail, ag.MaxSpeed, &result, &c.projScratch)
	}
	return result
}

func obstacleSegmentORCALine(pos, vel vec2, radius, invTau, dt, obstRange float64, segA, segB vec2) (orcaLine, bool) {
	ab := segB.sub(segA)
	abLen2 := ab.len2()
	if abLen2 <= rvoEpsilon*rvoEpsilon {
		return orcaLine{}, false
	}
	t := pos.sub(segA).dot(ab) / abLen2
	if t < 0 {
		t = 0
	} else if t > 1 {
		t = 1
	}
	closest := segA.add(ab.mul(t))
	relPos := closest.sub(pos)
	distSq := relPos.len2()
	if distSq > obstRange*obstRange {
		return orcaLine{}, false
	}

	if distSq <= radius*radius {
		dist := math.Sqrt(distSq)
		var away vec2
		if dist > rvoEpsilon {
			away = relPos.mul(-1.0 / dist)
		} else {
			// Perpendicular to segment.
			abLen := math.Sqrt(abLen2)
			away = vec2{x: -ab.z / abLen, z: ab.x / abLen}
		}
		invDt := 1.0 / dt
		return orcaLine{
			point:     away.mul(float64((radius - dist) * invDt)),
			direction: vec2{x: away.z, z: -away.x},
		}, true
	}

	// Half-plane boundary parallel to segment / closest-point normal keeping agent outside.
	dist := math.Sqrt(distSq)
	toward := relPos.mul(1.0 / dist)
	// Feasible velocities must satisfy: (-toward) . (res - pt) >= 0, i.e., toward . res <= (dist - radius) * invTau.
	// Left-hand normal of dir = (-toward.z, toward.x) is (-dir.z, dir.x) = -toward (away from wall).
	dir := vec2{x: -toward.z, z: toward.x}
	pt := toward.mul(float64((dist - radius) * invTau))
	_ = vel
	return orcaLine{point: pt, direction: dir}, true
}

func linearProgram1(lines []orcaLine, lineNo int, radius float64, optVelocity vec2, directionOpt bool, result *vec2) bool {
	dotProduct := lines[lineNo].point.dot(lines[lineNo].direction)
	discriminant := float64(dotProduct*dotProduct) + float64(radius*radius) - lines[lineNo].point.len2()
	if discriminant < 0 {
		return false
	}

	sqrtDisc := math.Sqrt(discriminant)
	tLeft := -dotProduct - sqrtDisc
	tRight := -dotProduct + sqrtDisc

	for i := 0; i < lineNo; i++ {
		denominator := lines[lineNo].direction.det(lines[i].direction)
		numerator := lines[i].direction.det(lines[lineNo].point.sub(lines[i].point))

		if math.Abs(denominator) <= rvoEpsilon {
			if numerator < 0 {
				return false
			}
			continue
		}

		t := numerator / denominator
		if denominator >= 0 {
			if t < tRight {
				tRight = t
			}
		} else {
			if t > tLeft {
				tLeft = t
			}
		}
		if tLeft > tRight {
			return false
		}
	}

	if directionOpt {
		if optVelocity.dot(lines[lineNo].direction) > 0 {
			*result = lines[lineNo].point.add(lines[lineNo].direction.mul(tRight))
		} else {
			*result = lines[lineNo].point.add(lines[lineNo].direction.mul(tLeft))
		}
	} else {
		t := lines[lineNo].direction.dot(optVelocity.sub(lines[lineNo].point))
		if t < tLeft {
			*result = lines[lineNo].point.add(lines[lineNo].direction.mul(tLeft))
		} else if t > tRight {
			*result = lines[lineNo].point.add(lines[lineNo].direction.mul(tRight))
		} else {
			*result = lines[lineNo].point.add(lines[lineNo].direction.mul(t))
		}
	}
	return true
}

func linearProgram2(lines []orcaLine, radius float64, optVelocity vec2, directionOpt bool, result *vec2) int {
	if directionOpt {
		*result = optVelocity.mul(radius)
	} else if optVelocity.len2() > radius*radius {
		l := optVelocity.len()
		if l > rvoEpsilon {
			*result = optVelocity.mul(radius / l)
		} else {
			*result = vec2{}
		}
	} else {
		*result = optVelocity
	}

	for i := 0; i < len(lines); i++ {
		if lines[i].direction.det(lines[i].point.sub(*result)) > 0 {
			tempResult := *result
			if !linearProgram1(lines, i, radius, optVelocity, directionOpt, result) {
				*result = tempResult
				return i
			}
		}
	}
	return len(lines)
}

func linearProgram3(lines []orcaLine, numObstLines, beginLine int, radius float64, result *vec2) {
	var scratch []orcaLine
	linearProgram3Scratch(lines, numObstLines, beginLine, radius, result, &scratch)
}

func linearProgram3Scratch(lines []orcaLine, numObstLines, beginLine int, radius float64, result *vec2, projLines *[]orcaLine) {
	distance := 0.0
	*projLines = (*projLines)[:0]
	for i := beginLine; i < len(lines); i++ {
		if lines[i].direction.det(lines[i].point.sub(*result)) > distance {
			*projLines = (*projLines)[:0]
			*projLines = append(*projLines, lines[:numObstLines]...)
			for j := numObstLines; j < i; j++ {
				var line orcaLine
				determinant := lines[i].direction.det(lines[j].direction)
				if math.Abs(determinant) <= rvoEpsilon {
					if lines[i].direction.dot(lines[j].direction) > 0 {
						continue
					}
					line.point = lines[i].point.add(lines[j].point).mul(0.5)
				} else {
					num := lines[j].direction.det(lines[i].point.sub(lines[j].point))
					line.point = lines[i].point.add(lines[i].direction.mul(num / determinant))
				}
				d := lines[j].direction.sub(lines[i].direction)
				dl := d.len()
				if dl > rvoEpsilon {
					line.direction = d.mul(1.0 / dl)
				} else {
					line.direction = vec2{x: 1, z: 0}
				}
				*projLines = append(*projLines, line)
			}

			tempResult := *result
			optDir := vec2{x: -lines[i].direction.z, z: lines[i].direction.x}
			if linearProgram2(*projLines, radius, optDir, true, result) < len(*projLines) {
				*result = tempResult
			}
			distance = lines[i].direction.det(lines[i].point.sub(*result))
		}
	}
}
