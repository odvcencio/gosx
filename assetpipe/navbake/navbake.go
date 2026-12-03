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
	"strings"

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

// Bake builds a deterministic 3D NavMesh from triangle geometry.
func Bake(cfg BakeConfig) (*navmesh.NavMesh, error) {
	if len(cfg.Vertices) == 0 || len(cfg.Triangles) == 0 {
		return nil, errors.New("navbake: vertices and triangles are required")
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

	// 1. Compute bounds.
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

	// 2. Rasterize triangles into solid voxel heightfield columns.
	cols := make([][]solidSpan, width*depth)
	for _, tri := range cfg.Triangles {
		if int(tri[0]) >= len(cfg.Vertices) || int(tri[1]) >= len(cfg.Vertices) || int(tri[2]) >= len(cfg.Vertices) {
			return nil, fmt.Errorf("navbake: triangle vertex index out of bounds: %v", tri)
		}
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
		if ny/nLen >= cosSlope {
			area = 1
		}

		tMinX := math.Min(v0[0], math.Min(v1[0], v2[0]))
		tMaxX := math.Max(v0[0], math.Max(v1[0], v2[0]))
		tMinZ := math.Min(v0[2], math.Min(v1[2], v2[2]))
		tMaxZ := math.Max(v0[2], math.Max(v1[2], v2[2]))

		gx0 := clampInt(int(math.Floor((tMinX-bmin[0])/cs)), 0, width-1)
		gx1 := clampInt(int(math.Floor((tMaxX-bmin[0])/cs)), 0, width-1)
		gz0 := clampInt(int(math.Floor((tMinZ-bmin[2])/cs)), 0, depth-1)
		gz1 := clampInt(int(math.Floor((tMaxZ-bmin[2])/cs)), 0, depth-1)

		for gz := gz0; gz <= gz1; gz++ {
			cz0 := bmin[2] + float64(gz)*cs
			cz1 := cz0 + cs
			for gx := gx0; gx <= gx1; gx++ {
				cx0 := bmin[0] + float64(gx)*cs
				cx1 := cx0 + cs
				minY, maxY, hit := clipTriangleCellY(v0, v1, v2, cx0, cx1, cz0, cz1)
				if !hit {
					continue
				}
				sMin := int(math.Floor((minY - bmin[1]) / ch))
				sMax := int(math.Ceil((maxY - bmin[1]) / ch))
				if sMin < 0 {
					sMin = 0
				}
				if sMax <= sMin {
					sMax = sMin + 1
				}
				idx := gz*width + gx
				cols[idx] = addSolidSpan(cols[idx], solidSpan{minY: sMin, maxY: sMax, area: area}, walkableClimb)
			}
		}
	}

	// 3. Filter low-hanging climbable obstacles and low-headroom ceilings.
	for i := range cols {
		col := cols[i]
		if len(col) < 2 {
			continue
		}
		for s := 0; s+1 < len(col); s++ {
			if col[s+1].area == 0 && col[s].area != 0 && col[s+1].maxY-col[s].maxY <= walkableClimb {
				col[s+1].area = col[s].area
			}
		}
	}

	// 4. Build compact open spans with headroom clearance.
	cells := make([]gridCell, width*depth)
	var spans []openSpan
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
				if clearance < walkableHeight {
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
			}
			cells[ci] = gridCell{start: start, count: len(spans) - start}
		}
	}

	if len(spans) == 0 {
		return &navmesh.NavMesh{
			Version:       1,
			CellSize:      cs,
			CellHeight:    ch,
			AgentRadius:   agentR,
			AgentHeight:   agentH,
			AgentMaxClimb: maxClimb,
			BoundsMin:     navmesh.Vec3{X: bmin[0], Y: bmin[1], Z: bmin[2]},
			BoundsMax:     navmesh.Vec3{X: bmax[0], Y: bmax[1], Z: bmax[2]},
		}, nil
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
						if top-bot >= walkableHeight && absInt(nsp.y-sp.y) <= walkableClimb {
							sp.neighbors[d] = nsi
							break
						}
					}
				}
			}
		}
	}

	// 5. Distance field & agent-radius erosion.
	erodeWalkableArea(width, depth, cells, spans, walkableRadius)

	// Unlink neighbors to eroded spans.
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

	// 6. Deterministic 2.5D non-overlapping region flood fill.
	regionCount := buildNonOverlappingRegions(width, depth, cells, spans, minRegion)

	// 7. Trace contours per region, handle holes, triangulate & merge convex polygons.
	var outVerts []navmesh.Vec3
	vertMap := make(map[[3]int64]int32)
	internVert := func(gx, gz int, yWorld float64) int32 {
		qy := int64(math.Round(yWorld * 10000))
		key := [3]int64{int64(gx), qy, int64(gz)}
		if idx, ok := vertMap[key]; ok {
			return idx
		}
		idx := int32(len(outVerts))
		outVerts = append(outVerts, navmesh.Vec3{
			X: bmin[0] + float64(gx)*cs,
			Y: yWorld,
			Z: bmin[2] + float64(gz)*cs,
		})
		vertMap[key] = idx
		return idx
	}

	// Track visited boundary half-edges across all spans.
	visitedEdges := make([]uint8, len(spans))
	type rawPoly struct {
		verts     []int32
		clearance float64
	}
	var rawPolys []rawPoly

	// Collect loops per region in deterministic scan order.
	type contourLoop struct {
		pts       []gridContourPt
		area2     int64
		clearance float64
	}
	regionLoops := make([][]contourLoop, regionCount+1)

	for gz := 0; gz < depth; gz++ {
		for gx := 0; gx < width; gx++ {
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
					pts, minClr := walkRegionContour(gx, gz, si, d, width, cells, spans, visitedEdges, bmin[1], ch)
					if len(pts) < 3 {
						continue
					}
					simp := simplifyGridContour(pts, maxErr/cs)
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

	for rID := 1; rID <= regionCount; rID++ {
		loops := regionLoops[rID]
		if len(loops) == 0 {
			continue
		}
		// Find outer loop (largest absolute signed area).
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

		// Intern grid vertices and greedily merge into convex polygons <= maxVerts.
		vIdx := make([]int32, len(merged))
		for i, pt := range merged {
			vIdx[i] = internVert(pt.x, pt.z, pt.y)
		}
		polyVerts := make([][]int32, 0, len(tris))
		for _, t := range tris {
			polyVerts = append(polyVerts, []int32{vIdx[t[0]], vIdx[t[1]], vIdx[t[2]]})
		}
		polyVerts = mergeConvexPolys(polyVerts, outVerts, maxVerts)
		for _, pv := range polyVerts {
			rawPolys = append(rawPolys, rawPoly{verts: pv, clearance: minClr})
		}
	}

	mesh := &navmesh.NavMesh{
		Version:       1,
		CellSize:      cs,
		CellHeight:    ch,
		AgentRadius:   agentR,
		AgentHeight:   agentH,
		AgentMaxClimb: maxClimb,
		BoundsMin:     navmesh.Vec3{X: bmin[0], Y: bmin[1], Z: bmin[2]},
		BoundsMax:     navmesh.Vec3{X: bmax[0], Y: bmax[1], Z: bmax[2]},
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

func buildNonOverlappingRegions(width, depth int, cells []gridCell, spans []openSpan, minArea int) int {
	spanCol := make([]int, len(spans))
	for ci, c := range cells {
		for si := c.start; si < c.start+c.count; si++ {
			spanCol[si] = ci
		}
	}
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
				var members []int
				for head := 0; head < len(queue); head++ {
					cur := queue[head]
					members = append(members, cur)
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
				if len(members) < minArea {
					// Tiny isolated island: drop or merge into neighbor region.
					mergedTo := 0
					for _, m := range members {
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
						for _, m := range members {
							if colRegion[spanCol[m]] == mergedTo {
								okOverlap = false
								break
							}
						}
						if okOverlap {
							for _, m := range members {
								spans[m].region = mergedTo
							}
							continue
						}
					}
					for _, m := range members {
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

func walkRegionContour(gx, gz, startSpan, startDir, width int, cells []gridCell, spans []openSpan, visited []uint8, bminY, ch float64) ([]gridContourPt, float64) {
	spanGX := make([]int, len(spans))
	spanGZ := make([]int, len(spans))
	for z := 0; z < len(cells)/width; z++ {
		for x := 0; x < width; x++ {
			c := cells[z*width+x]
			for s := c.start; s < c.start+c.count; s++ {
				spanGX[s] = x
				spanGZ[s] = z
			}
		}
	}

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
	for _, hole := range holes {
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
		// Find closest visible vertex in outer polygon.
		bestOuter := 0
		bestDist := math.Inf(1)
		hx, hz := float64(hole[hi].x), float64(hole[hi].z)
		for oi, op := range poly {
			dx := float64(op.x) - hx
			dz := float64(op.z) - hz
			d := dx*dx + dz*dz
			if d < bestDist && bridgeClear(poly, hole, oi, hi) {
				bestDist = d
				bestOuter = oi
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

func bridgeClear(outer, hole []gridContourPt, oi, hi int) bool {
	ax, az := float64(outer[oi].x), float64(outer[oi].z)
	bx, bz := float64(hole[hi].x), float64(hole[hi].z)
	checkLoop := func(loop []gridContourPt, skipIdx int) bool {
		n := len(loop)
		for i := 0; i < n; i++ {
			j := (i + 1) % n
			if i == skipIdx || j == skipIdx {
				continue
			}
			if segsProperlyIntersect(ax, az, bx, bz, float64(loop[i].x), float64(loop[i].z), float64(loop[j].x), float64(loop[j].z)) {
				return false
			}
		}
		return true
	}
	return checkLoop(outer, oi) && checkLoop(hole, hi)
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

func mergeConvexPolys(polys [][]int32, verts []navmesh.Vec3, maxVerts int) [][]int32 {
	for {
		bestI, bestJ, bestEI, bestEJ := -1, -1, -1, -1
		bestEdgeLen2 := -1.0
		var bestMerged []int32

		for i := 0; i < len(polys); i++ {
			pi := polys[i]
			if len(pi) == 0 {
				continue
			}
			for j := i + 1; j < len(polys); j++ {
				pj := polys[j]
				if len(pj) == 0 || len(pi)+len(pj)-2 > maxVerts {
					continue
				}
				for ei := 0; ei < len(pi); ei++ {
					a := pi[ei]
					b := pi[(ei+1)%len(pi)]
					for ej := 0; ej < len(pj); ej++ {
						if pj[ej] == b && pj[(ej+1)%len(pj)] == a {
							cand := buildMergedPoly(pi, ei, pj, ej)
							if isConvexXZ(cand, verts) {
								va, vb := verts[a], verts[b]
								l2 := (va.X-vb.X)*(va.X-vb.X) + (va.Z-vb.Z)*(va.Z-vb.Z)
								if l2 > bestEdgeLen2 {
									bestEdgeLen2 = l2
									bestI, bestJ, bestEI, bestEJ = i, j, ei, ej
									bestMerged = cand
								}
							}
						}
					}
				}
			}
		}
		if bestI < 0 {
			break
		}
		_ = bestEI
		_ = bestEJ
		polys[bestI] = bestMerged
		polys[bestJ] = nil
	}

	var out [][]int32
	for _, p := range polys {
		if len(p) >= 3 {
			out = append(out, p)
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
