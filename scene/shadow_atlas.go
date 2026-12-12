package scene

import (
	"math"
	"sort"
)

const (
	// ShadowAtlasDefaultSize is the default square shadow atlas resolution in texels.
	ShadowAtlasDefaultSize = 4096
	// ShadowAtlasMinTileSize is the smallest square tile allocated inside a shadow atlas.
	ShadowAtlasMinTileSize = 128
	// ShadowAtlasMaxSize caps atlas resolution to a safe GPU 2D texture limit.
	ShadowAtlasMaxSize = 8192
)

// ShadowAtlasPointMode selects how omnidirectional point-light shadows map into atlas tiles.
type ShadowAtlasPointMode string

const (
	// ShadowAtlasPointCube6 allocates 6 perspective face tiles (+X,-X,+Y,-Y,+Z,-Z) per point light.
	ShadowAtlasPointCube6 ShadowAtlasPointMode = "cube6"
	// ShadowAtlasPointParaboloid allocates 2 dual-paraboloid hemisphere tiles (+Z/-Z) per point light.
	ShadowAtlasPointParaboloid ShadowAtlasPointMode = "paraboloid"
)

// ShadowAtlasRequest describes one shadow-casting light's tile budget request.
type ShadowAtlasRequest struct {
	LightIndex    int
	Kind          string // "directional" | "spot" | "point"
	Priority      float64
	RequestedSize int
	Cascades      int
	PointMode     ShadowAtlasPointMode
}

// ShadowAtlasTile describes one allocated square sub-rectangle inside the 2D shadow atlas.
type ShadowAtlasTile struct {
	LightIndex int
	Kind       string
	LayerIndex int
	X          int
	Y          int
	Size       int
	UVRect     [4]float32 // [uMin, vMin, uScale, vScale] in normalized [0,1] atlas UV space
}

// ShadowAtlasPlan holds the non-overlapping tile layout for one frame's shadow-casting lights.
type ShadowAtlasPlan struct {
	AtlasSize       int
	Tiles           []ShadowAtlasTile
	AllocatedLights int
	DroppedLights   int
	Utilization     float64
}

type shadowAtlasQuadNode struct {
	x, y, size int
	occupied   bool
	children   [4]*shadowAtlasQuadNode
}

// ShadowAtlasAllocator packs power-of-two square shadow tiles into a single 2D atlas
// without overlap using a recursive quadtree.
type ShadowAtlasAllocator struct {
	atlasSize int
	root      *shadowAtlasQuadNode
	usedArea  int
}

// NewShadowAtlasAllocator constructs a fresh quadtree allocator for a square atlas.
func NewShadowAtlasAllocator(atlasSize int) *ShadowAtlasAllocator {
	size := normalizeShadowAtlasSize(atlasSize)
	return &ShadowAtlasAllocator{
		atlasSize: size,
		root:      &shadowAtlasQuadNode{x: 0, y: 0, size: size},
	}
}

// AtlasSize returns the power-of-two atlas side length in texels.
func (a *ShadowAtlasAllocator) AtlasSize() int {
	if a == nil {
		return ShadowAtlasDefaultSize
	}
	return a.atlasSize
}

// Reset clears all tile allocations while keeping the configured atlas size.
func (a *ShadowAtlasAllocator) Reset() {
	if a == nil {
		return
	}
	a.root = &shadowAtlasQuadNode{x: 0, y: 0, size: a.atlasSize}
	a.usedArea = 0
}

// Allocate reserves one square power-of-two tile of side length >= ShadowAtlasMinTileSize.
func (a *ShadowAtlasAllocator) Allocate(tileSize int) (int, int, bool) {
	if a == nil || a.root == nil {
		return 0, 0, false
	}
	size := normalizeShadowTileSize(tileSize, a.atlasSize)
	if size <= 0 || size > a.atlasSize {
		return 0, 0, false
	}
	node := allocQuadNode(a.root, size)
	if node == nil {
		return 0, 0, false
	}
	a.usedArea += size * size
	return node.x, node.y, true
}

func allocQuadNode(node *shadowAtlasQuadNode, wantSize int) *shadowAtlasQuadNode {
	if node == nil || node.occupied || node.size < wantSize {
		return nil
	}
	hasChildren := node.children[0] != nil
	if node.size == wantSize {
		if hasChildren {
			return nil
		}
		node.occupied = true
		return node
	}
	if !hasChildren {
		half := node.size / 2
		if half < ShadowAtlasMinTileSize {
			return nil
		}
		node.children[0] = &shadowAtlasQuadNode{x: node.x, y: node.y, size: half}
		node.children[1] = &shadowAtlasQuadNode{x: node.x + half, y: node.y, size: half}
		node.children[2] = &shadowAtlasQuadNode{x: node.x, y: node.y + half, size: half}
		node.children[3] = &shadowAtlasQuadNode{x: node.x + half, y: node.y + half, size: half}
	}
	for _, child := range node.children {
		if hit := allocQuadNode(child, wantSize); hit != nil {
			return hit
		}
	}
	return nil
}

// Plan allocates non-overlapping atlas tiles for all shadow-casting light requests.
// When the combined requested area exceeds the atlas budget or maxPixels, tile sizes
// scale down in power-of-two steps down to ShadowAtlasMinTileSize so N lights fit cleanly.
func (a *ShadowAtlasAllocator) Plan(requests []ShadowAtlasRequest, maxPixels int) ShadowAtlasPlan {
	if a == nil {
		a = NewShadowAtlasAllocator(ShadowAtlasDefaultSize)
	}
	a.Reset()
	plan := ShadowAtlasPlan{AtlasSize: a.atlasSize}
	if len(requests) == 0 {
		return plan
	}

	type normalizedReq struct {
		req       ShadowAtlasRequest
		kind      string
		kindRank  int
		tileCount int
		tileSize  int
	}

	sorted := make([]normalizedReq, 0, len(requests))
	totalBudgetPixels := a.atlasSize * a.atlasSize
	if maxPixels > 0 && maxPixels < totalBudgetPixels {
		totalBudgetPixels = maxPixels
	}

	for _, r := range requests {
		kind, rank, count := normalizeAtlasRequestKind(r)
		reqSize := r.RequestedSize
		if reqSize <= 0 {
			if kind == "directional" {
				reqSize = 1024
			} else {
				reqSize = 512
			}
		}
		sorted = append(sorted, normalizedReq{
			req:       r,
			kind:      kind,
			kindRank:  rank,
			tileCount: count,
			tileSize:  normalizeShadowTileSize(reqSize, a.atlasSize),
		})
	}

	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].req.Priority != sorted[j].req.Priority {
			return sorted[i].req.Priority > sorted[j].req.Priority
		}
		if sorted[i].kindRank != sorted[j].kindRank {
			return sorted[i].kindRank < sorted[j].kindRank
		}
		return sorted[i].req.LightIndex < sorted[j].req.LightIndex
	})

	// Step down tile resolutions on lower-priority lights (then all lights) until
	// the planned area fits within the atlas budget.
	for attempt := 0; attempt < 8; attempt++ {
		totalArea := 0
		for _, item := range sorted {
			totalArea += item.tileCount * item.tileSize * item.tileSize
		}
		if totalArea <= totalBudgetPixels {
			break
		}
		shrunk := false
		for idx := len(sorted) - 1; idx >= 0 && totalArea > totalBudgetPixels; idx-- {
			if sorted[idx].tileSize > ShadowAtlasMinTileSize {
				oldArea := sorted[idx].tileCount * sorted[idx].tileSize * sorted[idx].tileSize
				sorted[idx].tileSize = max(ShadowAtlasMinTileSize, sorted[idx].tileSize/2)
				newArea := sorted[idx].tileCount * sorted[idx].tileSize * sorted[idx].tileSize
				totalArea -= (oldArea - newArea)
				shrunk = true
			}
		}
		if !shrunk {
			break
		}
	}

	invAtlas := float32(1.0) / float32(a.atlasSize)
	allocatedPixels := 0
	for _, item := range sorted {
		size := item.tileSize
		var lightTiles []ShadowAtlasTile
		for size >= ShadowAtlasMinTileSize {
			if allocatedPixels+item.tileCount*size*size > totalBudgetPixels {
				size /= 2
				continue
			}
			// Snapshot by restarting cleanly from current placements only on retry:
			// allocate all tiles for this light at `size`; if any fails, retry at size/2.
			// Because quadtree nodes split monotonically, checking feasibility or falling
			// back per-light keeps earlier lights untouched when we use a dry-run probe.
			coords, ok := a.tryAllocateGroup(item.tileCount, size)
			if ok {
				lightTiles = make([]ShadowAtlasTile, 0, item.tileCount)
				for layer := 0; layer < item.tileCount; layer++ {
					x, y := coords[layer][0], coords[layer][1]
					lightTiles = append(lightTiles, ShadowAtlasTile{
						LightIndex: item.req.LightIndex,
						Kind:       item.kind,
						LayerIndex: layer,
						X:          x,
						Y:          y,
						Size:       size,
						UVRect: [4]float32{
							float32(float32(x) * invAtlas),
							float32(float32(y) * invAtlas),
							float32(float32(size) * invAtlas),
							float32(float32(size) * invAtlas),
						},
					})
				}
				break
			}
			size /= 2
		}
		if len(lightTiles) == item.tileCount {
			if len(lightTiles) > 0 {
				allocatedPixels += item.tileCount * lightTiles[0].Size * lightTiles[0].Size
			}
			plan.Tiles = append(plan.Tiles, lightTiles...)
			plan.AllocatedLights++
		} else {
			plan.DroppedLights++
		}
	}

	if a.atlasSize > 0 {
		plan.Utilization = float64(a.usedArea) / float64(a.atlasSize*a.atlasSize)
	}
	return plan
}

// tryAllocateGroup allocates count tiles of tileSize atomically: if fewer than count
// tiles fit, no nodes are permanently marked occupied.
func (a *ShadowAtlasAllocator) tryAllocateGroup(count, tileSize int) ([][2]int, bool) {
	if count <= 0 {
		return nil, false
	}
	allocatedNodes := make([]*shadowAtlasQuadNode, 0, count)
	coords := make([][2]int, 0, count)
	for i := 0; i < count; i++ {
		node := allocQuadNode(a.root, tileSize)
		if node == nil {
			for _, n := range allocatedNodes {
				n.occupied = false
			}
			return nil, false
		}
		allocatedNodes = append(allocatedNodes, node)
		coords = append(coords, [2]int{node.x, node.y})
	}
	a.usedArea += count * tileSize * tileSize
	return coords, true
}

// BuildShadowAtlasRequests builds prioritized shadow atlas requests from lowered lights
// relative to the camera position. Directional lights get highest priority; spot and
// point lights are prioritized by intensity and inverse distance to the camera.
func BuildShadowAtlasRequests(lights []LightIR, cameraPos Vector3) []ShadowAtlasRequest {
	var out []ShadowAtlasRequest
	for idx, l := range lights {
		if !l.CastShadow {
			continue
		}
		switch l.Kind {
		case "directional":
			cascades := normalizeShadowCascades(l.ShadowCascades)
			if cascades < 1 {
				cascades = 1
			}
			out = append(out, ShadowAtlasRequest{
				LightIndex:    idx,
				Kind:          "directional",
				Priority:      1e6 + max(0, l.Intensity),
				RequestedSize: l.ShadowSize,
				Cascades:      cascades,
			})
		case "spot":
			dist := vecDistance(Vec3(l.X, l.Y, l.Z), cameraPos)
			prio := 1e3*max(0.1, l.Intensity)/max(1.0, dist) + max(0.0, l.Range-dist)
			out = append(out, ShadowAtlasRequest{
				LightIndex:    idx,
				Kind:          "spot",
				Priority:      prio,
				RequestedSize: l.ShadowSize,
				Cascades:      1,
			})
		case "point":
			dist := vecDistance(Vec3(l.X, l.Y, l.Z), cameraPos)
			prio := 1e3*max(0.1, l.Intensity)/max(1.0, dist) + max(0.0, l.Range-dist)
			out = append(out, ShadowAtlasRequest{
				LightIndex:    idx,
				Kind:          "point",
				Priority:      prio,
				RequestedSize: l.ShadowSize,
				Cascades:      6,
				PointMode:     ShadowAtlasPointCube6,
			})
		}
	}
	return out
}

func vecDistance(a, b Vector3) float64 {
	dx, dy, dz := a.X-b.X, a.Y-b.Y, a.Z-b.Z
	return math.Sqrt(float64(dx*dx) + float64(dy*dy) + float64(dz*dz))
}

func normalizeAtlasRequestKind(r ShadowAtlasRequest) (string, int, int) {
	switch r.Kind {
	case "directional":
		c := r.Cascades
		if c < 1 {
			c = 1
		}
		if c > 4 {
			c = 4
		}
		return "directional", 0, c
	case "point":
		if r.PointMode == ShadowAtlasPointParaboloid {
			return "point", 2, 2
		}
		return "point", 2, 6
	default:
		return "spot", 1, 1
	}
}

func normalizeShadowAtlasSize(size int) int {
	if size <= 0 {
		return ShadowAtlasDefaultSize
	}
	if size < ShadowAtlasMinTileSize {
		return ShadowAtlasMinTileSize
	}
	if size > ShadowAtlasMaxSize {
		size = ShadowAtlasMaxSize
	}
	p := ShadowAtlasMinTileSize
	for p*2 <= size {
		p *= 2
	}
	return p
}

func normalizeShadowTileSize(size, atlasSize int) int {
	if size <= 0 {
		return ShadowAtlasMinTileSize
	}
	if size > atlasSize {
		size = atlasSize
	}
	if size < ShadowAtlasMinTileSize {
		return ShadowAtlasMinTileSize
	}
	p := ShadowAtlasMinTileSize
	for p*2 <= size {
		p *= 2
	}
	return p
}
