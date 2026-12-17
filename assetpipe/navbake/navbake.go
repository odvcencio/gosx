// Package navbake is the offline 3D NavMesh baker: it voxelizes triangle
// meshes into a solid heightfield, filters walkable surfaces by slope and
// headroom clearance, erodes by agent radius, traces and simplifies region
// contours, triangulates and merges convex polygons, and emits a deterministic
// binary navmesh.NavMesh (.gsnm).
package navbake

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"

	"m31labs.dev/gosx/det"
	"m31labs.dev/gosx/game/navmesh"
)

// BakeConfig configures deterministic 3D NavMesh voxel baking.
type BakeConfig struct {
	Vertices         [][3]float64
	Triangles        [][3]int32
	CellSize         float64 // XZ voxel size in meters (default 0.25)
	CellHeight       float64 // Y voxel height in meters (default 0.1)
	AgentHeight      float64 // minimum headroom in meters (default 1.8)
	AgentRadius      float64 // horizontal obstacle erosion radius in meters (default 0.4)
	AgentMaxClimb    float64 // maximum step height in meters (default 0.4)
	AgentMaxSlopeDeg float64 // maximum walkable slope in degrees (default 45)
	MaxVertsPerPoly  int     // max vertices per convex polygon [3..6] (default 6)
	MaxEdgeError     float64 // contour simplification tolerance in meters (default 1.3*CellSize)
	MinRegionArea    int     // minimum walkable cells per region (default 4)
	TileSize         int     // optional tile width/depth in cells (<= 0 = single-mesh Bake; BakeTiled defaults to 64)
}

// BakeResult summarizes a file bake run.
type BakeResult struct {
	OutPath   string
	Bytes     int64
	VertCount int
	PolyCount int
	Skipped   bool
	Digest    uint64
}

type solidSpan struct {
	minY int
	maxY int
	area uint8
}

type openSpan struct {
	y         int
	top       int
	clearance int
	area      uint8
	region    int
	dist      int
	neighbors [4]int // -1 if none
}

type gridCell struct {
	start int
	count int
}

var (
	dirDX = [4]int{1, 0, -1, 0}
	dirDZ = [4]int{0, 1, 0, -1}
)

type bakeParams struct {
	cs             float64
	ch             float64
	agentH         float64
	agentR         float64
	maxClimb       float64
	maxSlope       float64
	maxVerts       int
	maxErr         float64
	minRegion      int
	walkableHeight int
	walkableClimb  int
	walkableRadius int
	cosSlope       float64
	bmin           [3]float64
	bmax           [3]float64
	width          int
	depth          int
}

type rawPoly struct {
	verts     []int32
	clearance float64
}

func prepareBakeParams(cfg BakeConfig) (bakeParams, error) {
	if len(cfg.Vertices) == 0 || len(cfg.Triangles) == 0 {
		return bakeParams{}, errors.New("navbake: vertices and triangles are required")
	}
	cs := cfg.CellSize
	if cs <= 0 {
		cs = 0.25
	}
	ch := cfg.CellHeight
	if ch <= 0 {
		ch = 0.1
	}
	agentH := cfg.AgentHeight
	if agentH <= 0 {
		agentH = 1.8
	}
	agentR := cfg.AgentRadius
	if agentR < 0 {
		agentR = 0
	}
	maxClimb := cfg.AgentMaxClimb
	if maxClimb <= 0 {
		maxClimb = 0.4
	}
	maxSlope := cfg.AgentMaxSlopeDeg
	if maxSlope <= 0 {
		maxSlope = 45
	}
	maxVerts := cfg.MaxVertsPerPoly
	if maxVerts < 3 {
		maxVerts = 6
	}
	if maxVerts > 6 {
		maxVerts = 6
	}
	maxErr := cfg.MaxEdgeError
	if maxErr <= 0 {
		maxErr = 1.3 * cs
	}
	minRegion := cfg.MinRegionArea
	if minRegion <= 0 {
		minRegion = 4
	}

	walkableHeight := int(math.Ceil(agentH / ch))
	if walkableHeight < 1 {
		walkableHeight = 1
	}
	walkableClimb := int(math.Floor(maxClimb / ch))
	walkableRadius := int(math.Ceil(agentR / cs))
	cosSlope := det.Cos(maxSlope * det.Pi / 180.0)

	bmin := cfg.Vertices[0]
	bmax := cfg.Vertices[0]
	for _, v := range cfg.Vertices[1:] {
		for k := 0; k < 3; k++ {
			if v[k] < bmin[k] {
				bmin[k] = v[k]
			}
			if v[k] > bmax[k] {
				bmax[k] = v[k]
			}
		}
	}
	width := int(math.Ceil((bmax[0] - bmin[0]) / cs))
	depth := int(math.Ceil((bmax[2] - bmin[2]) / cs))
	if width < 1 {
		width = 1
	}
	if depth < 1 {
		depth = 1
	}

	for _, tri := range cfg.Triangles {
		if tri[0] < 0 || tri[1] < 0 || tri[2] < 0 ||
			int(tri[0]) >= len(cfg.Vertices) || int(tri[1]) >= len(cfg.Vertices) || int(tri[2]) >= len(cfg.Vertices) {
			return bakeParams{}, fmt.Errorf("navbake: triangle vertex index out of bounds: %v", tri)
		}
	}

	return bakeParams{
		cs:             cs,
		ch:             ch,
		agentH:         agentH,
		agentR:         agentR,
		maxClimb:       maxClimb,
		maxSlope:       maxSlope,
		maxVerts:       maxVerts,
		maxErr:         maxErr,
		minRegion:      minRegion,
		walkableHeight: walkableHeight,
		walkableClimb:  walkableClimb,
		walkableRadius: walkableRadius,
		cosSlope:       cosSlope,
		bmin:           bmin,
		bmax:           bmax,
		width:          width,
		depth:          depth,
	}, nil
}

// Bake builds a deterministic 3D NavMesh from triangle geometry. When
// cfg.TileSize > 0, it delegates to BakeTiled.
func Bake(cfg BakeConfig) (*navmesh.NavMesh, error) {
	if cfg.TileSize > 0 {
		return BakeTiled(cfg)
	}
	p, err := prepareBakeParams(cfg)
	if err != nil {
		return nil, err
	}

	var outVerts []navmesh.Vec3
	vertMap := make(map[[3]int64]int32)
	allTris := make([]int, len(cfg.Triangles))
	for i := range allTris {
		allTris[i] = i
	}

	rawPolys := bakeGridRegion(cfg, p, 0, 0, p.width, p.depth, 0, p.width, 0, p.depth, allTris, &outVerts, vertMap)

	mesh := &navmesh.NavMesh{
		Version:       1,
		CellSize:      p.cs,
		CellHeight:    p.ch,
		AgentRadius:   p.agentR,
		AgentHeight:   p.agentH,
		AgentMaxClimb: p.maxClimb,
		BoundsMin:     navmesh.Vec3{X: p.bmin[0], Y: p.bmin[1], Z: p.bmin[2]},
		BoundsMax:     navmesh.Vec3{X: p.bmax[0], Y: p.bmax[1], Z: p.bmax[2]},
		Verts:         outVerts,
		Polys:         make([]navmesh.Poly, len(rawPolys)),
	}
	for i, rp := range rawPolys {
		mesh.Polys[i] = navmesh.Poly{
			Verts:              rp.verts,
			Area:               1,
			Flags:              1,
			MinClearanceHeight: rp.clearance,
		}
	}
	mesh.RecomputeBoundsAndAdjacency()
	return mesh, nil
}

// BakeTiled builds a deterministic 3D NavMesh using padded XZ tiles of size
// cfg.TileSize (defaulting to 64 cells per side if <= 0), stitching tile
// boundaries seamlessly across tiles.
func BakeTiled(cfg BakeConfig) (*navmesh.NavMesh, error) {
	p, err := prepareBakeParams(cfg)
	if err != nil {
		return nil, err
	}
	tileSize := cfg.TileSize
	if tileSize <= 0 {
		tileSize = 64
	}
	tilesX := (p.width + tileSize - 1) / tileSize
	tilesZ := (p.depth + tileSize - 1) / tileSize
	border := p.walkableRadius + 2
	if border < 2 {
		border = 2
	}

	// Bin triangles into overlapping tiles once in O(Triangles).
	tileTris := make([][]int, tilesX*tilesZ)
	for ti, tri := range cfg.Triangles {
		v0 := cfg.Vertices[tri[0]]
		v1 := cfg.Vertices[tri[1]]
		v2 := cfg.Vertices[tri[2]]
		tMinX := math.Min(v0[0], math.Min(v1[0], v2[0]))
		tMaxX := math.Max(v0[0], math.Max(v1[0], v2[0]))
		tMinZ := math.Min(v0[2], math.Min(v1[2], v2[2]))
		tMaxZ := math.Max(v0[2], math.Max(v1[2], v2[2]))

		gx0 := int(math.Floor((tMinX-p.bmin[0])/p.cs)) - border
		gx1 := int(math.Floor((tMaxX-p.bmin[0])/p.cs)) + border
		gz0 := int(math.Floor((tMinZ-p.bmin[2])/p.cs)) - border
		gz1 := int(math.Floor((tMaxZ-p.bmin[2])/p.cs)) + border

		tx0 := clampInt(floorDiv(gx0, tileSize), 0, tilesX-1)
		tx1 := clampInt(floorDiv(gx1, tileSize), 0, tilesX-1)
		tz0 := clampInt(floorDiv(gz0, tileSize), 0, tilesZ-1)
		tz1 := clampInt(floorDiv(gz1, tileSize), 0, tilesZ-1)
		for tz := tz0; tz <= tz1; tz++ {
			for tx := tx0; tx <= tx1; tx++ {
				tileTris[tz*tilesX+tx] = append(tileTris[tz*tilesX+tx], ti)
			}
		}
	}

	type tileResult struct {
		verts []navmesh.Vec3
		polys []rawPoly
	}
	tileResults := make([]tileResult, tilesX*tilesZ)
	workerCount := runtime.GOMAXPROCS(0)
	if workerCount < 1 {
		workerCount = 1
	}
	if workerCount > len(tileResults) {
		workerCount = len(tileResults)
	}
	jobs := make(chan int)
	var wg sync.WaitGroup
	for w := 0; w < workerCount; w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for tileIdx := range jobs {
				tz, tx := tileIdx/tilesX, tileIdx%tilesX
				tris := tileTris[tileIdx]
				if len(tris) == 0 {
					continue
				}
				coreGZ0 := tz * tileSize
				coreGZ1 := minInt(p.depth, coreGZ0+tileSize)
				extGZ0 := maxInt(0, coreGZ0-border)
				extGZ1 := minInt(p.depth, coreGZ1+border)
				coreGX0 := tx * tileSize
				coreGX1 := minInt(p.width, coreGX0+tileSize)
				extGX0 := maxInt(0, coreGX0-border)
				extGX1 := minInt(p.width, coreGX1+border)
				localVerts := make([]navmesh.Vec3, 0)
				localVertMap := make(map[[3]int64]int32)
				tileResults[tileIdx].polys = bakeGridRegion(
					cfg, p, extGX0, extGZ0, extGX1-extGX0, extGZ1-extGZ0,
					coreGX0-extGX0, coreGX1-extGX0, coreGZ0-extGZ0, coreGZ1-extGZ0,
					tris, &localVerts, localVertMap,
				)
				tileResults[tileIdx].verts = localVerts
			}
		}()
	}
	for tileIdx := range tileResults {
		jobs <- tileIdx
	}
	close(jobs)
	wg.Wait()

	// Merge local tile meshes in canonical (tz, tx) order. Re-interning here
	// preserves the same global vertex and polygon order as a serial tile pass.
	var outVerts []navmesh.Vec3
	vertMap := make(map[[3]int64]int32)
	var rawPolys []rawPoly
	for _, tile := range tileResults {
		remap := make([]int32, len(tile.verts))
		for vi, v := range tile.verts {
			key := [3]int64{
				int64(math.Round((v.X - p.bmin[0]) / p.cs)),
				int64(math.Round(v.Y * 10000)),
				int64(math.Round((v.Z - p.bmin[2]) / p.cs)),
			}
			if idx, ok := vertMap[key]; ok {
				remap[vi] = idx
				continue
			}
			remap[vi] = int32(len(outVerts))
			vertMap[key] = remap[vi]
			outVerts = append(outVerts, v)
		}
		for _, rp := range tile.polys {
			verts := make([]int32, len(rp.verts))
			for i, localIdx := range rp.verts {
				verts[i] = remap[localIdx]
			}
			rp.verts = verts
			rawPolys = append(rawPolys, rp)
		}
	}

	mesh := &navmesh.NavMesh{
		Version:       1,
		CellSize:      p.cs,
		CellHeight:    p.ch,
		AgentRadius:   p.agentR,
		AgentHeight:   p.agentH,
		AgentMaxClimb: p.maxClimb,
		BoundsMin:     navmesh.Vec3{X: p.bmin[0], Y: p.bmin[1], Z: p.bmin[2]},
		BoundsMax:     navmesh.Vec3{X: p.bmax[0], Y: p.bmax[1], Z: p.bmax[2]},
		Verts:         outVerts,
		Polys:         make([]navmesh.Poly, len(rawPolys)),
	}
	for i, rp := range rawPolys {
		mesh.Polys[i] = navmesh.Poly{
			Verts:              rp.verts,
			Area:               1,
			Flags:              1,
			MinClearanceHeight: rp.clearance,
		}
	}
	mesh.RecomputeBoundsAndAdjacency()
	splitTiledBoundaryTJunctions(mesh, p.cs)
	mesh.RecomputeBoundsAndAdjacency()
	return mesh, nil
}

func floorDiv(a, b int) int {
	if a >= 0 {
		return a / b
	}
	return -((-a + b - 1) / b)
}

func bakeGridRegion(
	cfg BakeConfig,
	p bakeParams,
	originGX, originGZ, width, depth int,
	coreX0, coreX1, coreZ0, coreZ1 int,
	triIndices []int,
	outVerts *[]navmesh.Vec3,
	vertMap map[[3]int64]int32,
) []rawPoly {
	// 1. Rasterize triangles into local solid voxel heightfield columns.
	cols := make([][]solidSpan, width*depth)
	for _, ti := range triIndices {
		tri := cfg.Triangles[ti]
		v0 := cfg.Vertices[tri[0]]
		v1 := cfg.Vertices[tri[1]]
		v2 := cfg.Vertices[tri[2]]
		e1 := [3]float64{v1[0] - v0[0], v1[1] - v0[1], v1[2] - v0[2]}
		e2 := [3]float64{v2[0] - v0[0], v2[1] - v0[1], v2[2] - v0[2]}
		nx := e1[1]*e2[2] - e1[2]*e2[1]
		ny := e1[2]*e2[0] - e1[0]*e2[2]
		nz := e1[0]*e2[1] - e1[1]*e2[0]
		nLen := math.Sqrt(nx*nx + ny*ny + nz*nz)
		if nLen < 1e-12 {
			continue
		}
		area := uint8(0)
		if ny/nLen >= p.cosSlope {
			area = 1
		}

		tMinX := math.Min(v0[0], math.Min(v1[0], v2[0]))
		tMaxX := math.Max(v0[0], math.Max(v1[0], v2[0]))
		tMinZ := math.Min(v0[2], math.Min(v1[2], v2[2]))
		tMaxZ := math.Max(v0[2], math.Max(v1[2], v2[2]))

		gx0 := clampInt(int(math.Floor((tMinX-p.bmin[0])/p.cs))-originGX, 0, width-1)
		gx1 := clampInt(int(math.Floor((tMaxX-p.bmin[0])/p.cs))-originGX, 0, width-1)
		gz0 := clampInt(int(math.Floor((tMinZ-p.bmin[2])/p.cs))-originGZ, 0, depth-1)
		gz1 := clampInt(int(math.Floor((tMaxZ-p.bmin[2])/p.cs))-originGZ, 0, depth-1)

		for gz := gz0; gz <= gz1; gz++ {
			cz0 := p.bmin[2] + float64(originGZ+gz)*p.cs
			cz1 := cz0 + p.cs
			for gx := gx0; gx <= gx1; gx++ {
				cx0 := p.bmin[0] + float64(originGX+gx)*p.cs
				cx1 := cx0 + p.cs
				minY, maxY, hit := clipTriangleCellY(v0, v1, v2, cx0, cx1, cz0, cz1)
				if !hit {
					continue
				}
				sMin := int(math.Floor((minY - p.bmin[1]) / p.ch))
				sMax := int(math.Ceil((maxY - p.bmin[1]) / p.ch))
				if sMin < 0 {
					sMin = 0
				}
				if sMax <= sMin {
					sMax = sMin + 1
				}
				idx := gz*width + gx
				cols[idx] = addSolidSpan(cols[idx], solidSpan{minY: sMin, maxY: sMax, area: area}, p.walkableClimb)
			}
		}
	}

	// 2. Filter low-hanging climbable obstacles.
	for i := range cols {
		col := cols[i]
		if len(col) < 2 {
			continue
		}
		for s := 0; s+1 < len(col); s++ {
			if col[s+1].area == 0 && col[s].area != 0 && col[s+1].maxY-col[s].maxY <= p.walkableClimb {
				col[s+1].area = col[s].area
			}
		}
	}

	// 3. Build compact open spans and precompute spanGX / spanGZ / spanCol once.
	cells := make([]gridCell, width*depth)
	var spans []openSpan
	var spanGX []int
	var spanGZ []int
	var spanCol []int
	const skyHeight = 10000
	for gz := 0; gz < depth; gz++ {
		for gx := 0; gx < width; gx++ {
			ci := gz*width + gx
			col := cols[ci]
			start := len(spans)
			for si := range col {
				if col[si].area == 0 {
					continue
				}
				bot := col[si].maxY
				top := bot + skyHeight
				if si+1 < len(col) {
					top = col[si+1].minY
				}
				clearance := top - bot
				if clearance < p.walkableHeight {
					continue
				}
				spans = append(spans, openSpan{
					y:         bot,
					top:       top,
					clearance: clearance,
					area:      col[si].area,
					dist:      255,
					neighbors: [4]int{-1, -1, -1, -1},
				})
				spanGX = append(spanGX, gx)
				spanGZ = append(spanGZ, gz)
				spanCol = append(spanCol, ci)
			}
			cells[ci] = gridCell{start: start, count: len(spans) - start}
		}
	}

	if len(spans) == 0 {
		return nil
	}

	// Link 4-connected walkable neighbor spans.
	for gz := 0; gz < depth; gz++ {
		for gx := 0; gx < width; gx++ {
			cell := cells[gz*width+gx]
			for si := cell.start; si < cell.start+cell.count; si++ {
				sp := &spans[si]
				for d := 0; d < 4; d++ {
					nx, nz := gx+dirDX[d], gz+dirDZ[d]
					if nx < 0 || nx >= width || nz < 0 || nz >= depth {
						continue
					}
					nc := cells[nz*width+nx]
					for nsi := nc.start; nsi < nc.start+nc.count; nsi++ {
						nsp := &spans[nsi]
						bot := maxInt(sp.y, nsp.y)
						top := minInt(sp.top, nsp.top)
						if top-bot >= p.walkableHeight && absInt(nsp.y-sp.y) <= p.walkableClimb {
							sp.neighbors[d] = nsi
							break
						}
					}
				}
			}
		}
	}

	// 4. Distance field & agent-radius erosion (computed on full padded region).
	erodeWalkableArea(width, depth, cells, spans, p.walkableRadius)

	// Unlink neighbors to eroded spans before building regions across the full padded tile
	// so walkable border fragments still merge with padded neighbors instead of failing minRegion.
	unlinkZeroAreaNeighbors(spans)

	// 5. O(Spans) deterministic 2.5D non-overlapping region flood fill on the padded tile.
	regionCount := buildNonOverlappingRegions(width, depth, cells, spans, spanCol, p.minRegion)

	isTiled := coreX0 > 0 || coreX1 < width || coreZ0 > 0 || coreZ1 < depth
	var preMaskWalkable []bool
	if isTiled {
		preMaskWalkable = make([]bool, len(spans))
		for i := range spans {
			preMaskWalkable[i] = spans[i].area != 0
		}
		// Mask out tile border padding cells only after region labeling.
		for i := range spans {
			gx := spanGX[i]
			gz := spanGZ[i]
			if gx < coreX0 || gx >= coreX1 || gz < coreZ0 || gz >= coreZ1 {
				spans[i].area = 0
				spans[i].region = -1
			}
		}
		unlinkZeroAreaNeighbors(spans)
	}

	// 6. Trace contours per region, handle holes, triangulate & O(P log P) convex poly merge.
	internVert := func(gx, gz int, yWorld float64) int32 {
		ggx := originGX + gx
		ggz := originGZ + gz
		qy := int64(math.Round(yWorld * 10000))
		key := [3]int64{int64(ggx), qy, int64(ggz)}
		if idx, ok := vertMap[key]; ok {
			return idx
		}
		idx := int32(len(*outVerts))
		*outVerts = append(*outVerts, navmesh.Vec3{
			X: p.bmin[0] + float64(ggx)*p.cs,
			Y: yWorld,
			Z: p.bmin[2] + float64(ggz)*p.cs,
		})
		vertMap[key] = idx
		return idx
	}

	visitedEdges := make([]uint8, len(spans))
	type contourLoop struct {
		pts       []gridContourPt
		area2     int64
		clearance float64
	}
	regionLoops := make([][]contourLoop, regionCount+1)

	for gz := coreZ0; gz < coreZ1; gz++ {
		for gx := coreX0; gx < coreX1; gx++ {
			cell := cells[gz*width+gx]
			for si := cell.start; si < cell.start+cell.count; si++ {
				sp := &spans[si]
				if sp.area == 0 || sp.region <= 0 {
					continue
				}
				for d := 0; d < 4; d++ {
					if visitedEdges[si]&(1<<d) != 0 {
						continue
					}
					nb := sp.neighbors[d]
					if nb >= 0 && spans[nb].region == sp.region {
						continue
					}
					pts, minClr := walkRegionContour(si, d, width, depth, cells, spanGX, spanGZ, spans, visitedEdges, p.bmin[1], p.ch)
					if isTiled {
						// Match corner Y deterministically across adjacent tile borders on slopes.
						for pi := range pts {
							pt := &pts[pi]
							if pt.x == coreX0 || pt.x == coreX1 || pt.z == coreZ0 || pt.z == coreZ1 {
								baseY := int(math.Round((pt.y - p.bmin[1]) / p.ch))
								bestY := baseY
								for dz := -1; dz <= 0; dz++ {
									cz := pt.z + dz
									if cz < 0 || cz >= depth {
										continue
									}
									for dx := -1; dx <= 0; dx++ {
										cx := pt.x + dx
										if cx < 0 || cx >= width {
											continue
										}
										nc := cells[cz*width+cx]
										for nsi := nc.start; nsi < nc.start+nc.count; nsi++ {
											if preMaskWalkable[nsi] && absInt(spans[nsi].y-baseY) <= p.walkableClimb {
												if spans[nsi].y > bestY {
													bestY = spans[nsi].y
												}
											}
										}
									}
								}
								pt.y = p.bmin[1] + float64(bestY)*p.ch
							}
						}
					}
					if len(pts) < 3 {
						continue
					}
					simp := simplifyGridContour(pts, p.maxErr/p.cs)
					if len(simp) < 3 {
						continue
					}
					area2 := signedGridArea2(simp)
					if area2 == 0 {
						continue
					}
					regionLoops[sp.region] = append(regionLoops[sp.region], contourLoop{
						pts:       simp,
						area2:     area2,
						clearance: minClr,
					})
				}
			}
		}
	}

	var rawPolys []rawPoly
	for rID := 1; rID <= regionCount; rID++ {
		loops := regionLoops[rID]
		if len(loops) == 0 {
			continue
		}
		outerIdx := 0
		for i := 1; i < len(loops); i++ {
			if absInt64(loops[i].area2) > absInt64(loops[outerIdx].area2) {
				outerIdx = i
			}
		}
		outer := ensureOuterLoopOrientation(loops[outerIdx].pts)
		minClr := loops[outerIdx].clearance
		var holes [][]gridContourPt
		for i := range loops {
			if i == outerIdx {
				continue
			}
			if loops[i].clearance < minClr {
				minClr = loops[i].clearance
			}
			holes = append(holes, ensureHoleLoopOrientation(loops[i].pts))
		}
		merged := bridgeHolesIntoOuter(outer, holes)
		tris := triangulateEarClip(merged)
		if len(tris) == 0 {
			continue
		}

		vIdx := make([]int32, len(merged))
		for i, pt := range merged {
			vIdx[i] = internVert(pt.x, pt.z, pt.y)
		}
		polyVerts := make([][]int32, 0, len(tris))
		for _, t := range tris {
			polyVerts = append(polyVerts, []int32{vIdx[t[0]], vIdx[t[1]], vIdx[t[2]]})
		}
		polyVerts = mergeConvexPolys(polyVerts, *outVerts, p.maxVerts)
		for _, pv := range polyVerts {
			rawPolys = append(rawPolys, rawPoly{verts: pv, clearance: minClr})
		}
	}
	return rawPolys
}

func splitTiledBoundaryTJunctions(m *navmesh.NavMesh, cs float64) {
	if m == nil || len(m.Polys) == 0 || len(m.Verts) == 0 {
		return
	}
	gridSize := cs * 8.0
	if gridSize < 1.0 {
		gridSize = 1.0
	}
	type cellKey struct {
		x, z int32
	}
	vertHead := make(map[cellKey]int32, len(m.Verts))
	vertNext := make([]int32, len(m.Verts))
	for vi, v := range m.Verts {
		k := cellKey{
			x: int32(math.Floor(v.X / gridSize)),
			z: int32(math.Floor(v.Z / gridSize)),
		}
		if h, ok := vertHead[k]; ok {
			vertNext[vi] = h
		} else {
			vertNext[vi] = -1
		}
		vertHead[k] = int32(vi)
	}

	type insertion struct {
		t    float64
		vIdx int32
	}
	vertStamp := make([]int, len(m.Verts))
	stampGen := 0

	for pi := range m.Polys {
		p := &m.Polys[pi]
		nv := len(p.Verts)
		if nv < 3 {
			continue
		}
		var nextVerts []int32
		for ei := 0; ei < nv; ei++ {
			vaIdx := p.Verts[ei]
			vbIdx := p.Verts[(ei+1)%nv]
			nextVerts = append(nextVerts, vaIdx)
			if ei < len(p.Neighbors) && p.Neighbors[ei] >= 0 {
				continue
			}
			va := m.Verts[vaIdx]
			vb := m.Verts[vbIdx]
			ex := vb.X - va.X
			ez := vb.Z - va.Z
			edgeLen2 := ex*ex + ez*ez
			if edgeLen2 <= 1e-10 {
				continue
			}
			stampGen++
			stamp := stampGen
			vertStamp[vaIdx] = stamp
			vertStamp[vbIdx] = stamp

			minX := math.Min(va.X, vb.X) - 1e-2
			maxX := math.Max(va.X, vb.X) + 1e-2
			minZ := math.Min(va.Z, vb.Z) - 1e-2
			maxZ := math.Max(va.Z, vb.Z) + 1e-2
			gx0 := int32(math.Floor(minX / gridSize))
			gx1 := int32(math.Floor(maxX / gridSize))
			gz0 := int32(math.Floor(minZ / gridSize))
			gz1 := int32(math.Floor(maxZ / gridSize))

			var ins []insertion
			for cz := gz0; cz <= gz1; cz++ {
				for cx := gx0; cx <= gx1; cx++ {
					vi, ok := vertHead[cellKey{x: cx, z: cz}]
					if !ok {
						continue
					}
					for vi >= 0 {
						if vertStamp[vi] != stamp {
							vertStamp[vi] = stamp
							v := m.Verts[vi]
							if math.Abs(v.Y-va.Y) <= 0.25 || math.Abs(v.Y-vb.Y) <= 0.25 {
								t := ((v.X-va.X)*ex + (v.Z-va.Z)*ez) / edgeLen2
								if t > 1e-5 && t < 1-1e-5 {
									px := va.X + t*ex
									pz := va.Z + t*ez
									d2 := (v.X-px)*(v.X-px) + (v.Z-pz)*(v.Z-pz)
									if d2 <= 1e-8 {
										ins = append(ins, insertion{t: t, vIdx: vi})
									}
								}
							}
						}
						vi = vertNext[vi]
					}
				}
			}
			if len(ins) > 0 {
				sort.Slice(ins, func(i, j int) bool {
					if ins[i].t != ins[j].t {
						return ins[i].t < ins[j].t
					}
					return ins[i].vIdx < ins[j].vIdx
				})
				for _, item := range ins {
					nextVerts = append(nextVerts, item.vIdx)
				}
			}
		}
		if len(nextVerts) != len(p.Verts) {
			p.Verts = nextVerts
		}
	}
}

// BakeBinary bakes cfg and encodes the deterministic binary .gsnm payload.
func BakeBinary(cfg BakeConfig) (*navmesh.NavMesh, []byte, error) {
	mesh, err := Bake(cfg)
	if err != nil {
		return nil, nil, err
	}
	bin, err := mesh.MarshalBinary()
	if err != nil {
		return nil, nil, err
	}
	return mesh, bin, nil
}

// BakeFile writes the baked NavMesh to dstPath using a SHA-256 stamp sidecar.
func BakeFile(dstPath string, cfg BakeConfig) (BakeResult, error) {
	mesh, bin, err := BakeBinary(cfg)
	if err != nil {
		return BakeResult{}, err
	}
	sumBytes := sha256.Sum256(bin)
	sum := hex.EncodeToString(sumBytes[:])
	stampPath := dstPath + ".sha256"

	if got, err := os.ReadFile(stampPath); err == nil && strings.TrimSpace(string(got)) == sum {
		if info, err := os.Stat(dstPath); err == nil {
			return BakeResult{
				OutPath:   dstPath,
				Bytes:     info.Size(),
				VertCount: len(mesh.Verts),
				PolyCount: len(mesh.Polys),
				Skipped:   true,
				Digest:    mesh.Digest(),
			}, nil
		}
	}
	if err := os.MkdirAll(filepath.Dir(dstPath), 0o755); err != nil {
		return BakeResult{}, err
	}
	if err := os.WriteFile(dstPath, bin, 0o644); err != nil {
		return BakeResult{}, err
	}
	if err := os.WriteFile(stampPath, []byte(sum+"\n"), 0o644); err != nil {
		return BakeResult{}, err
	}
	return BakeResult{
		OutPath:   dstPath,
		Bytes:     int64(len(bin)),
		VertCount: len(mesh.Verts),
		PolyCount: len(mesh.Polys),
		Skipped:   false,
		Digest:    mesh.Digest(),
	}, nil
}

// --- Voxel & Contour Helpers ---

func clipTriangleCellY(v0, v1, v2 [3]float64, x0, x1, z0, z1 float64) (minY, maxY float64, ok bool) {
	poly := [][3]float64{v0, v1, v2}
	poly = clipPolyPlane(poly, func(p [3]float64) float64 { return p[0] - x0 })
	if len(poly) < 3 {
		return 0, 0, false
	}
	poly = clipPolyPlane(poly, func(p [3]float64) float64 { return x1 - p[0] })
	if len(poly) < 3 {
		return 0, 0, false
	}
	poly = clipPolyPlane(poly, func(p [3]float64) float64 { return p[2] - z0 })
	if len(poly) < 3 {
		return 0, 0, false
	}
	poly = clipPolyPlane(poly, func(p [3]float64) float64 { return z1 - p[2] })
	if len(poly) < 3 {
		return 0, 0, false
	}
	minY, maxY = poly[0][1], poly[0][1]
	for _, p := range poly[1:] {
		if p[1] < minY {
			minY = p[1]
		}
		if p[1] > maxY {
			maxY = p[1]
		}
	}
	return minY, maxY, true
}

func clipPolyPlane(poly [][3]float64, signedDist func([3]float64) float64) [][3]float64 {
	var out [][3]float64
	n := len(poly)
	for i := 0; i < n; i++ {
		a := poly[i]
		b := poly[(i+1)%n]
		da := signedDist(a)
		db := signedDist(b)
		if da >= -1e-9 {
			out = append(out, a)
			if db < -1e-9 {
				t := da / (da - db)
				out = append(out, [3]float64{
					a[0] + (b[0]-a[0])*t,
					a[1] + (b[1]-a[1])*t,
					a[2] + (b[2]-a[2])*t,
				})
			}
		} else if db >= -1e-9 {
			t := da / (da - db)
			out = append(out, [3]float64{
				a[0] + (b[0]-a[0])*t,
				a[1] + (b[1]-a[1])*t,
				a[2] + (b[2]-a[2])*t,
			})
		}
	}
	return out
}

func addSolidSpan(col []solidSpan, ns solidSpan, climb int) []solidSpan {
	out := make([]solidSpan, 0, len(col)+1)
	inserted := false
	for _, s := range col {
		if s.maxY < ns.minY {
			out = append(out, s)
			continue
		}
		if s.minY > ns.maxY {
			if !inserted {
				out = append(out, ns)
				inserted = true
			}
			out = append(out, s)
			continue
		}
		// Overlapping spans: merge.
		if s.minY < ns.minY {
			ns.minY = s.minY
		}
		if s.maxY == ns.maxY {
			if s.area > ns.area {
				ns.area = s.area
			}
		} else if s.maxY > ns.maxY {
			if ns.maxY+climb >= s.maxY && ns.area > s.area {
				s.area = ns.area
			}
			ns.maxY = s.maxY
			ns.area = s.area
		}
	}
	if !inserted {
		out = append(out, ns)
	}
	return out
}

func unlinkZeroAreaNeighbors(spans []openSpan) {
	for i := range spans {
		if spans[i].area == 0 {
			spans[i].neighbors = [4]int{-1, -1, -1, -1}
			continue
		}
		for d := 0; d < 4; d++ {
			if nb := spans[i].neighbors[d]; nb >= 0 && spans[nb].area == 0 {
				spans[i].neighbors[d] = -1
			}
		}
	}
}

func erodeWalkableArea(width, depth int, cells []gridCell, spans []openSpan, walkableRadius int) {
	for gz := 0; gz < depth; gz++ {
		for gx := 0; gx < width; gx++ {
			c := cells[gz*width+gx]
			for si := c.start; si < c.start+c.count; si++ {
				if spans[si].area == 0 {
					continue
				}
				boundary := false
				for d := 0; d < 4; d++ {
					if spans[si].neighbors[d] < 0 {
						boundary = true
						break
					}
				}
				if boundary {
					spans[si].dist = 0
				}
			}
		}
	}

	// Forward pass (bottom-left -> top-right).
	for gz := 0; gz < depth; gz++ {
		for gx := 0; gx < width; gx++ {
			c := cells[gz*width+gx]
			for si := c.start; si < c.start+c.count; si++ {
				sp := &spans[si]
				if sp.dist == 0 {
					continue
				}
				if n2 := sp.neighbors[2]; n2 >= 0 { // -X
					if spans[n2].dist+2 < sp.dist {
						sp.dist = spans[n2].dist + 2
					}
					if n23 := spans[n2].neighbors[3]; n23 >= 0 && spans[n23].dist+3 < sp.dist {
						sp.dist = spans[n23].dist + 3
					}
				}
				if n3 := sp.neighbors[3]; n3 >= 0 { // -Z
					if spans[n3].dist+2 < sp.dist {
						sp.dist = spans[n3].dist + 2
					}
					if n30 := spans[n3].neighbors[0]; n30 >= 0 && spans[n30].dist+3 < sp.dist {
						sp.dist = spans[n30].dist + 3
					}
				}
			}
		}
	}

	// Backward pass (top-right -> bottom-left).
	for gz := depth - 1; gz >= 0; gz-- {
		for gx := width - 1; gx >= 0; gx-- {
			c := cells[gz*width+gx]
			for si := c.start; si < c.start+c.count; si++ {
				sp := &spans[si]
				if sp.dist == 0 {
					continue
				}
				if n0 := sp.neighbors[0]; n0 >= 0 { // +X
					if spans[n0].dist+2 < sp.dist {
						sp.dist = spans[n0].dist + 2
					}
					if n01 := spans[n0].neighbors[1]; n01 >= 0 && spans[n01].dist+3 < sp.dist {
						sp.dist = spans[n01].dist + 3
					}
				}
				if n1 := sp.neighbors[1]; n1 >= 0 { // +Z
					if spans[n1].dist+2 < sp.dist {
						sp.dist = spans[n1].dist + 2
					}
					if n12 := spans[n1].neighbors[2]; n12 >= 0 && spans[n12].dist+3 < sp.dist {
						sp.dist = spans[n12].dist + 3
					}
				}
			}
		}
	}

	thr := walkableRadius * 2
	for i := range spans {
		if spans[i].dist < thr {
			spans[i].area = 0
		}
	}
}

func buildNonOverlappingRegions(width, depth int, cells []gridCell, spans []openSpan, spanCol []int, minArea int) int {
	colRegion := make([]int, width*depth)
	regID := 0
	queue := make([]int, 0, 256)

	for gz := 0; gz < depth; gz++ {
		for gx := 0; gx < width; gx++ {
			c := cells[gz*width+gx]
			for si := c.start; si < c.start+c.count; si++ {
				if spans[si].area == 0 || spans[si].region != 0 {
					continue
				}
				regID++
				spans[si].region = regID
				colRegion[spanCol[si]] = regID
				queue = append(queue[:0], si)
				for head := 0; head < len(queue); head++ {
					cur := queue[head]
					for d := 0; d < 4; d++ {
						nb := spans[cur].neighbors[d]
						if nb < 0 || spans[nb].area == 0 || spans[nb].region != 0 {
							continue
						}
						nc := spanCol[nb]
						if colRegion[nc] == regID {
							// Prevent region from overlapping itself in XZ.
							continue
						}
						spans[nb].region = regID
						colRegion[nc] = regID
						queue = append(queue, nb)
					}
				}
				if len(queue) < minArea {
					// Tiny isolated island: drop or merge into neighbor region.
					mergedTo := 0
					for _, m := range queue {
						for d := 0; d < 4; d++ {
							nb := spans[m].neighbors[d]
							if nb >= 0 && spans[nb].region > 0 && spans[nb].region != regID {
								mergedTo = spans[nb].region
								break
							}
						}
						if mergedTo > 0 {
							break
						}
					}
					if mergedTo > 0 {
						// Only merge if non-overlapping in XZ.
						okOverlap := true
						for _, m := range queue {
							col := cells[spanCol[m]]
							for s := col.start; s < col.start+col.count; s++ {
								if spans[s].region == mergedTo {
									okOverlap = false
									break
								}
							}
							if !okOverlap {
								break
							}
						}
						if okOverlap {
							for _, m := range queue {
								spans[m].region = mergedTo
							}
							continue
						}
					}
					for _, m := range queue {
						spans[m].region = -1
					}
				}
			}
		}
	}
	return regID
}

type gridContourPt struct {
	x      int
	z      int
	y      float64
	portal int // adjacent region ID across outgoing edge, or 0 for solid wall
}

func walkRegionContour(startSpan, startDir, width, depth int, cells []gridCell, spanGX, spanGZ []int, spans []openSpan, visited []uint8, bminY, ch float64) ([]gridContourPt, float64) {
	curSpan := startSpan
	curDir := startDir
	reg := spans[startSpan].region
	minClr := float64(spans[startSpan].clearance) * ch
	var pts []gridContourPt

	for iter := 0; iter < len(spans)*4+16; iter++ {
		if curSpan == startSpan && curDir == startDir && len(pts) > 0 {
			break
		}
		nb := spans[curSpan].neighbors[curDir]
		if nb < 0 || spans[nb].region != reg {
			visited[curSpan] |= 1 << curDir
			vx, vz := cornerCoord(spanGX[curSpan], spanGZ[curSpan], curDir)
			portal := 0
			if nb >= 0 && spans[nb].region > 0 {
				portal = spans[nb].region
			}
			yVal := bminY + float64(spans[curSpan].y)*ch
			if clr := float64(spans[curSpan].clearance) * ch; clr < minClr {
				minClr = clr
			}
			pts = append(pts, gridContourPt{x: vx, z: vz, y: yVal, portal: portal})
			curDir = (curDir + 1) & 3
		} else {
			curSpan = nb
			curDir = (curDir + 3) & 3
		}
	}
	return pts, minClr
}

func cornerCoord(gx, gz, dir int) (int, int) {
	switch dir {
	case 0: // +X edge starts at (gx+1, gz)
		return gx + 1, gz
	case 1: // +Z edge starts at (gx+1, gz+1)
		return gx + 1, gz + 1
	case 2: // -X edge starts at (gx, gz+1)
		return gx, gz + 1
	default: // -Z edge starts at (gx, gz)
		return gx, gz
	}
}

func simplifyGridContour(pts []gridContourPt, maxErrCells float64) []gridContourPt {
	n := len(pts)
	if n <= 3 {
		return pts
	}
	keep := make([]bool, n)
	hasPortal := false
	for i := 0; i < n; i++ {
		prev := (i + n - 1) % n
		if pts[i].portal != pts[prev].portal {
			keep[i] = true
			hasPortal = true
		}
	}
	if !hasPortal {
		// Pick two extreme vertices deterministically (min/max lexicographic).
		minI, maxI := 0, 0
		for i := 1; i < n; i++ {
			if pts[i].x < pts[minI].x || (pts[i].x == pts[minI].x && pts[i].z < pts[minI].z) {
				minI = i
			}
			if pts[i].x > pts[maxI].x || (pts[i].x == pts[maxI].x && pts[i].z > pts[maxI].z) {
				maxI = i
			}
		}
		keep[minI] = true
		keep[maxI] = true
	}

	// Collect kept indices in cyclic order and run Douglas-Peucker on each span.
	var anchors []int
	for i := 0; i < n; i++ {
		if keep[i] {
			anchors = append(anchors, i)
		}
	}
	if len(anchors) < 2 {
		return pts
	}

	maxErr2 := maxErrCells * maxErrCells
	for ai := 0; ai < len(anchors); ai++ {
		i0 := anchors[ai]
		i1 := anchors[(ai+1)%len(anchors)]
		var seg []int
		for k := i0; ; k = (k + 1) % n {
			seg = append(seg, k)
			if k == i1 {
				break
			}
		}
		dpMark(pts, seg, 0, len(seg)-1, maxErr2, keep)
	}

	var out []gridContourPt
	for i := 0; i < n; i++ {
		if keep[i] {
			out = append(out, pts[i])
		}
	}
	return out
}

func dpMark(pts []gridContourPt, seg []int, lo, hi int, maxErr2 float64, keep []bool) {
	if hi-lo <= 1 {
		return
	}
	a := pts[seg[lo]]
	b := pts[seg[hi]]
	bestIdx := -1
	bestD2 := maxErr2
	for i := lo + 1; i < hi; i++ {
		p := pts[seg[i]]
		d2 := pointSegDist2XZ(float64(p.x), float64(p.z), float64(a.x), float64(a.z), float64(b.x), float64(b.z))
		if d2 > bestD2 {
			bestD2 = d2
			bestIdx = i
		}
	}
	if bestIdx >= 0 {
		keep[seg[bestIdx]] = true
		dpMark(pts, seg, lo, bestIdx, maxErr2, keep)
		dpMark(pts, seg, bestIdx, hi, maxErr2, keep)
	}
}

func pointSegDist2XZ(px, pz, ax, az, bx, bz float64) float64 {
	dx, dz := bx-ax, bz-az
	den := dx*dx + dz*dz
	if den <= 1e-12 {
		return (px-ax)*(px-ax) + (pz-az)*(pz-az)
	}
	t := ((px-ax)*dx + (pz-az)*dz) / den
	if t < 0 {
		t = 0
	} else if t > 1 {
		t = 1
	}
	cx := ax + dx*t
	cz := az + dz*t
	return (px-cx)*(px-cx) + (pz-cz)*(pz-cz)
}

func signedGridArea2(pts []gridContourPt) int64 {
	var sum int64
	n := len(pts)
	for i := 0; i < n; i++ {
		a := pts[i]
		b := pts[(i+1)%n]
		sum += int64(a.x)*int64(b.z) - int64(b.x)*int64(a.z)
	}
	return sum
}

func ensureOuterLoopOrientation(pts []gridContourPt) []gridContourPt {
	cp := append([]gridContourPt(nil), pts...)
	if signedGridArea2(cp) < 0 {
		reverseLoop(cp)
	}
	return cp
}

func ensureHoleLoopOrientation(pts []gridContourPt) []gridContourPt {
	cp := append([]gridContourPt(nil), pts...)
	if signedGridArea2(cp) > 0 {
		reverseLoop(cp)
	}
	return cp
}

func reverseLoop(pts []gridContourPt) {
	for i, j := 0, len(pts)-1; i < j; i, j = i+1, j-1 {
		pts[i], pts[j] = pts[j], pts[i]
	}
}

func bridgeHolesIntoOuter(outer []gridContourPt, holes [][]gridContourPt) []gridContourPt {
	poly := append([]gridContourPt(nil), outer...)
	for hn, hole := range holes {
		if len(hole) < 3 {
			continue
		}
		// Find rightmost vertex in hole (tie-break by smallest z).
		hi := 0
		for i := 1; i < len(hole); i++ {
			if hole[i].x > hole[hi].x || (hole[i].x == hole[hi].x && hole[i].z < hole[hi].z) {
				hi = i
			}
		}
		// Find closest vertex in the merged outer polygon that is visible from the hole vertex.
		// The bridge must not cross the polygon, this hole, or any hole not merged yet: a bridge
		// that runs through a later hole makes the spliced polygon self-intersecting, and ear
		// clipping then fills that hole.
		bestOuter := -1
		bestDist := math.Inf(1)
		hx, hz := float64(hole[hi].x), float64(hole[hi].z)
		for oi, op := range poly {
			dx := float64(op.x) - hx
			dz := float64(op.z) - hz
			d := dx*dx + dz*dz
			if d < bestDist && bridgeClear(poly, hole, holes[hn+1:], oi, hi) {
				bestDist = d
				bestOuter = oi
			}
		}
		if bestOuter < 0 {
			// Another hole can hide the rightmost corner. Try other corners
			// without relaxing visibility or crossing any pending hole.
			for h := range hole {
				for oi, op := range poly {
					dx, dz := float64(op.x-hole[h].x), float64(op.z-hole[h].z)
					if d := dx*dx + dz*dz; d < bestDist && bridgeClear(poly, hole, holes[hn+1:], oi, h) {
						bestDist, bestOuter, hi = d, oi, h
					}
				}
			}
			if bestOuter < 0 {
				return nil
			}
		}
		// Splice hole into outer at bestOuter <-> hi.
		var next []gridContourPt
		next = append(next, poly[:bestOuter+1]...)
		for k := 0; k <= len(hole); k++ {
			next = append(next, hole[(hi+k)%len(hole)])
		}
		next = append(next, poly[bestOuter:]...)
		poly = next
	}
	return poly
}

// bridgeClear reports whether the segment from outer[oi] to hole[hi] stays clear of every edge of
// the merged polygon, of the hole itself, and of the holes that are not merged yet. Edges that
// merely touch the segment at its own end points do not block it; an edge that passes through the
// segment or ends on its interior does.
func bridgeClear(outer, hole []gridContourPt, pending [][]gridContourPt, oi, hi int) bool {
	ax, az := float64(outer[oi].x), float64(outer[oi].z)
	bx, bz := float64(hole[hi].x), float64(hole[hi].z)
	checkLoop := func(loop []gridContourPt) bool {
		n := len(loop)
		for i := 0; i < n; i++ {
			j := (i + 1) % n
			cx, cz := float64(loop[i].x), float64(loop[i].z)
			dx, dz := float64(loop[j].x), float64(loop[j].z)
			if segsProperlyIntersect(ax, az, bx, bz, cx, cz, dx, dz) {
				return false
			}
			// An edge end point lying strictly inside the segment blocks it.
			if pointOnSegInterior(cx, cz, ax, az, bx, bz) || pointOnSegInterior(dx, dz, ax, az, bx, bz) {
				return false
			}
		}
		return true
	}
	// The bridge must also leave each end inside the region: a vertex can appear twice in the
	// merged polygon (an earlier bridge ends there), and only one copy faces the new hole.
	if !inCone(outer, oi, bx, bz) || !inCone(hole, hi, ax, az) {
		return false
	}
	if !checkLoop(outer) || !checkLoop(hole) {
		return false
	}
	for _, h := range pending {
		if !checkLoop(h) {
			return false
		}
	}
	return true
}

// inCone reports whether the direction from loop[i] to (tx, tz) lies strictly inside the interior
// angle at loop[i]. The region interior is on the left of every edge (outer loops run
// counter-clockwise, holes clockwise).
func inCone(loop []gridContourPt, i int, tx, tz float64) bool {
	n := len(loop)
	pv, v, nx := loop[(i+n-1)%n], loop[i], loop[(i+1)%n]
	vx, vz := float64(v.x), float64(v.z)
	px, pz := float64(pv.x), float64(pv.z)
	nxx, nxz := float64(nx.x), float64(nx.z)
	if cross2(px, pz, vx, vz, nxx, nxz) >= 0 { // convex or straight corner
		return cross2(vx, vz, tx, tz, px, pz) > 0 && cross2(tx, tz, vx, vz, nxx, nxz) > 0
	}
	// Reflex corner: the target must not lie in the exterior wedge.
	return !(cross2(vx, vz, tx, tz, nxx, nxz) >= 0 && cross2(tx, tz, vx, vz, px, pz) >= 0)
}

// pointOnSegInterior reports whether (px, pz) lies on segment a-b, excluding its end points.
func pointOnSegInterior(px, pz, ax, az, bx, bz float64) bool {
	if (px == ax && pz == az) || (px == bx && pz == bz) {
		return false
	}
	if math.Abs(cross2(ax, az, bx, bz, px, pz)) > 1e-9 {
		return false
	}
	return px >= math.Min(ax, bx) && px <= math.Max(ax, bx) && pz >= math.Min(az, bz) && pz <= math.Max(az, bz)
}

func segsProperlyIntersect(ax, az, bx, bz, cx, cz, dx, dz float64) bool {
	d1 := cross2(cx, cz, dx, dz, ax, az)
	d2 := cross2(cx, cz, dx, dz, bx, bz)
	d3 := cross2(ax, az, bx, bz, cx, cz)
	d4 := cross2(ax, az, bx, bz, dx, dz)
	return ((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) &&
		((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9))
}

func triangulateEarClip(pts []gridContourPt) [][3]int {
	n := len(pts)
	if n < 3 {
		return nil
	}
	idx := make([]int, n)
	for i := 0; i < n; i++ {
		idx[i] = i
	}
	var tris [][3]int
	guard := n * n
	for len(idx) > 3 && guard > 0 {
		guard--
		earFound := false
		m := len(idx)
		for i := 0; i < m; i++ {
			ip := idx[(i+m-1)%m]
			ic := idx[i]
			in := idx[(i+1)%m]
			if !isEar(pts, idx, ip, ic, in) {
				continue
			}
			tris = append(tris, [3]int{ip, ic, in})
			idx = append(idx[:i], idx[i+1:]...)
			earFound = true
			break
		}
		if !earFound {
			// Fallback: clip narrowest positive-area vertex to avoid infinite loop on collinear bridges.
			bestI := -1
			bestArea := math.Inf(1)
			for i := 0; i < m; i++ {
				ip := idx[(i+m-1)%m]
				ic := idx[i]
				in := idx[(i+1)%m]
				a := cross2(float64(pts[ip].x), float64(pts[ip].z), float64(pts[ic].x), float64(pts[ic].z), float64(pts[in].x), float64(pts[in].z))
				if a >= 0 && a < bestArea {
					bestArea = a
					bestI = i
				}
			}
			if bestI < 0 {
				break
			}
			ip := idx[(bestI+m-1)%m]
			ic := idx[bestI]
			in := idx[(bestI+1)%m]
			if bestArea > 0 {
				tris = append(tris, [3]int{ip, ic, in})
			}
			idx = append(idx[:bestI], idx[bestI+1:]...)
		}
	}
	if len(idx) == 3 {
		a := cross2(float64(pts[idx[0]].x), float64(pts[idx[0]].z), float64(pts[idx[1]].x), float64(pts[idx[1]].z), float64(pts[idx[2]].x), float64(pts[idx[2]].z))
		if math.Abs(a) > 1e-6 {
			tris = append(tris, [3]int{idx[0], idx[1], idx[2]})
		}
	}
	return tris
}

func isEar(pts []gridContourPt, active []int, ip, ic, in int) bool {
	ax, az := float64(pts[ip].x), float64(pts[ip].z)
	bx, bz := float64(pts[ic].x), float64(pts[ic].z)
	cx, cz := float64(pts[in].x), float64(pts[in].z)
	if cross2(ax, az, bx, bz, cx, cz) <= 1e-9 {
		return false
	}
	for _, k := range active {
		if k == ip || k == ic || k == in {
			continue
		}
		px, pz := float64(pts[k].x), float64(pts[k].z)
		// A bridge repeats a vertex position. A copy of a triangle corner touches the triangle
		// without lying inside it, so it must not veto the ear.
		if (px == ax && pz == az) || (px == bx && pz == bz) || (px == cx && pz == cz) {
			continue
		}
		if pointInTri2D(px, pz, ax, az, bx, bz, cx, cz) {
			return false
		}
	}
	return true
}

func pointInTri2D(px, pz, ax, az, bx, bz, cx, cz float64) bool {
	c1 := cross2(ax, az, bx, bz, px, pz)
	c2 := cross2(bx, bz, cx, cz, px, pz)
	c3 := cross2(cx, cz, ax, az, px, pz)
	return c1 >= -1e-9 && c2 >= -1e-9 && c3 >= -1e-9
}

type mergePolyState struct {
	verts []int32
	gen   int
}

type dirEdgeKey struct {
	a, b int32
}

type polyEdgeRef struct {
	poly int32
	edge int32
}

type mergeCandidate struct {
	p1, p2   int
	gen1     int
	gen2     int
	e1, e2   int
	edgeLen2 float64
	seq      int
}

type mergeMaxHeap []mergeCandidate

func (h mergeMaxHeap) less(i, j int) bool {
	a, b := h[i], h[j]
	if a.edgeLen2 != b.edgeLen2 {
		return a.edgeLen2 > b.edgeLen2
	}
	aLo, aHi := minInt(a.p1, a.p2), maxInt(a.p1, a.p2)
	bLo, bHi := minInt(b.p1, b.p2), maxInt(b.p1, b.p2)
	if aLo != bLo {
		return aLo < bLo
	}
	if aHi != bHi {
		return aHi < bHi
	}
	return a.seq < b.seq
}

func (h *mergeMaxHeap) push(c mergeCandidate) {
	*h = append(*h, c)
	i := len(*h) - 1
	for i > 0 {
		p := (i - 1) / 2
		if !h.less(i, p) {
			break
		}
		(*h)[i], (*h)[p] = (*h)[p], (*h)[i]
		i = p
	}
}

func (h *mergeMaxHeap) pop() mergeCandidate {
	top := (*h)[0]
	last := len(*h) - 1
	(*h)[0] = (*h)[last]
	*h = (*h)[:last]
	i := 0
	for {
		l := 2*i + 1
		r := l + 1
		best := i
		if l < len(*h) && h.less(l, best) {
			best = l
		}
		if r < len(*h) && h.less(r, best) {
			best = r
		}
		if best == i {
			break
		}
		(*h)[i], (*h)[best] = (*h)[best], (*h)[i]
		i = best
	}
	return top
}

// mergeConvexPolys merges adjacent convex polygons greedily in O(P log P) using
// a directed-edge adjacency index and a max-heap ordered by shared edge length.
func mergeConvexPolys(polys [][]int32, verts []navmesh.Vec3, maxVerts int) [][]int32 {
	if len(polys) <= 1 {
		return polys
	}
	states := make([]mergePolyState, len(polys))
	for i, p := range polys {
		states[i] = mergePolyState{verts: p}
	}
	edgeMap := make(map[dirEdgeKey]polyEdgeRef, len(polys)*3)
	registerEdges := func(pid int) {
		pv := states[pid].verts
		nv := len(pv)
		for ei := 0; ei < nv; ei++ {
			a, b := pv[ei], pv[(ei+1)%nv]
			edgeMap[dirEdgeKey{a: a, b: b}] = polyEdgeRef{poly: int32(pid), edge: int32(ei)}
		}
	}
	unregisterEdges := func(pid int) {
		pv := states[pid].verts
		nv := len(pv)
		for ei := 0; ei < nv; ei++ {
			de := dirEdgeKey{a: pv[ei], b: pv[(ei+1)%nv]}
			if ref, ok := edgeMap[de]; ok && int(ref.poly) == pid {
				delete(edgeMap, de)
			}
		}
	}

	for pid := range states {
		if len(states[pid].verts) >= 3 {
			registerEdges(pid)
		}
	}

	var heap mergeMaxHeap
	nextSeq := 0
	tryPushNeighbors := func(pid int, onlyLower bool) {
		p := &states[pid]
		nv := len(p.verts)
		for ei := 0; ei < nv; ei++ {
			a := p.verts[ei]
			b := p.verts[(ei+1)%nv]
			ref, ok := edgeMap[dirEdgeKey{a: b, b: a}]
			if !ok {
				continue
			}
			nb := int(ref.poly)
			if nb == pid || (onlyLower && nb > pid) {
				continue
			}
			nbState := &states[nb]
			if len(nbState.verts) < 3 || nv+len(nbState.verts)-2 > maxVerts {
				continue
			}
			cand := buildMergedPoly(p.verts, ei, nbState.verts, int(ref.edge))
			if !isConvexXZ(cand, verts) {
				continue
			}
			va, vb := verts[a], verts[b]
			l2 := (va.X-vb.X)*(va.X-vb.X) + (va.Z-vb.Z)*(va.Z-vb.Z)
			heap.push(mergeCandidate{
				p1:       pid,
				p2:       nb,
				gen1:     p.gen,
				gen2:     nbState.gen,
				e1:       ei,
				e2:       int(ref.edge),
				edgeLen2: l2,
				seq:      nextSeq,
			})
			nextSeq++
		}
	}

	for pid := range states {
		if len(states[pid].verts) >= 3 {
			tryPushNeighbors(pid, true)
		}
	}

	for len(heap) > 0 {
		c := heap.pop()
		s1, s2 := &states[c.p1], &states[c.p2]
		if len(s1.verts) < 3 || len(s2.verts) < 3 || s1.gen != c.gen1 || s2.gen != c.gen2 {
			continue
		}
		keep, drop := c.p1, c.p2
		eKeep, eDrop := c.e1, c.e2
		if drop < keep {
			keep, drop = drop, keep
			eKeep, eDrop = eDrop, eKeep
		}
		merged := buildMergedPoly(states[keep].verts, eKeep, states[drop].verts, eDrop)
		if len(merged) > maxVerts || !isConvexXZ(merged, verts) {
			continue
		}

		unregisterEdges(keep)
		unregisterEdges(drop)
		states[keep].verts = merged
		states[keep].gen++
		states[drop].verts = nil
		states[drop].gen++
		registerEdges(keep)
		tryPushNeighbors(keep, false)
	}

	var out [][]int32
	for _, s := range states {
		if len(s.verts) >= 3 {
			out = append(out, s.verts)
		}
	}
	return out
}

func buildMergedPoly(a []int32, ei int, b []int32, ej int) []int32 {
	na, nb := len(a), len(b)
	out := make([]int32, 0, na+nb-2)
	for k := 0; k < na-1; k++ {
		out = append(out, a[(ei+1+k)%na])
	}
	for k := 0; k < nb-1; k++ {
		out = append(out, b[(ej+1+k)%nb])
	}
	return out
}

func isConvexXZ(poly []int32, verts []navmesh.Vec3) bool {
	n := len(poly)
	if n < 3 {
		return false
	}
	for i := 0; i < n; i++ {
		a := verts[poly[i]]
		b := verts[poly[(i+1)%n]]
		c := verts[poly[(i+2)%n]]
		if cross2(a.X, a.Z, b.X, b.Z, c.X, c.Z) <= 1e-7 {
			return false
		}
	}
	return true
}

func cross2(ax, az, bx, bz, cx, cz float64) float64 {
	return (bx-ax)*(cz-az) - (bz-az)*(cx-ax)
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func absInt(a int) int {
	if a < 0 {
		return -a
	}
	return a
}

func absInt64(a int64) int64 {
	if a < 0 {
		return -a
	}
	return a
}
