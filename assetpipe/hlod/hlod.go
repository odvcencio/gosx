// Package hlod builds deterministic Hierarchical Level of Detail (HLOD) cluster
// proxies from world-space source meshes, maintaining 64-bit cluster centers and
// cluster-local float32 proxy geometry for long-distance rendering.
package hlod

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/fnv"
	"math"
	"sort"
	"strings"

	"m31labs.dev/gosx/assetpipe/meshsimplify"
)

const (
	// ProxyBinaryMagic identifies a packed HLOD ProxyMesh binary ("GHLD").
	ProxyBinaryMagic uint32 = 0x444C4847
	// ProxyBinaryVersion is the version of the packed HLOD proxy format.
	ProxyBinaryVersion uint32 = 1

	defaultCellSize           = 128.0
	defaultLevels             = 3
	defaultTargetRatio        = 0.35
	defaultMaxErrorFraction   = 0.08
	defaultBaseSwitchDistance = 256.0
	defaultMaxTriangles       = 4096
)

// SourceMesh is a world-placed triangle mesh participating in HLOD proxy generation.
type SourceMesh struct {
	ID            string     `json:"id"`
	Positions     []float32  `json:"positions"`
	Normals       []float32  `json:"normals,omitempty"`
	UVs           []float32  `json:"uvs,omitempty"`
	Indices       []uint32   `json:"indices"`
	WorldPosition [3]float64 `json:"worldPosition"`
	Scale         [3]float64 `json:"scale,omitempty"`
	MaterialID    uint32     `json:"materialId,omitempty"`
}

// ProxyMesh holds simplified geometry in cluster-local float32 coordinates
// relative to the owning HLODCluster.Center.
type ProxyMesh struct {
	Positions   []float32 `json:"positions"`
	Normals     []float32 `json:"normals,omitempty"`
	UVs         []float32 `json:"uvs,omitempty"`
	Indices     []uint32  `json:"indices"`
	MaterialIDs []uint32  `json:"materialIds,omitempty"`
}

// VertexCount returns the number of vertices in p.
func (p ProxyMesh) VertexCount() int { return len(p.Positions) / 3 }

// TriangleCount returns the number of triangles in p.
func (p ProxyMesh) TriangleCount() int { return len(p.Indices) / 3 }

// BuildOptions configures deterministic HLOD cluster generation.
type BuildOptions struct {
	CellSize               float64 `json:"cellSize,omitempty"`
	Levels                 int     `json:"levels,omitempty"`
	TargetRatio            float64 `json:"targetRatio,omitempty"`
	MaxErrorFraction       float64 `json:"maxErrorFraction,omitempty"`
	BaseSwitchDistance     float64 `json:"baseSwitchDistance,omitempty"`
	MaxTrianglesPerCluster int     `json:"maxTrianglesPerCluster,omitempty"`
}

func (o BuildOptions) normalized() BuildOptions {
	out := o
	if !isFinite(out.CellSize) || out.CellSize <= 0 {
		out.CellSize = defaultCellSize
	}
	if out.Levels <= 0 {
		out.Levels = defaultLevels
	}
	if out.Levels > 8 {
		out.Levels = 8
	}
	if !isFinite(out.TargetRatio) || out.TargetRatio <= 0 || out.TargetRatio >= 1 {
		out.TargetRatio = defaultTargetRatio
	}
	if out.TargetRatio < 0.05 {
		out.TargetRatio = 0.05
	}
	if !isFinite(out.MaxErrorFraction) || out.MaxErrorFraction <= 0 {
		out.MaxErrorFraction = defaultMaxErrorFraction
	}
	if !isFinite(out.BaseSwitchDistance) || out.BaseSwitchDistance <= 0 {
		out.BaseSwitchDistance = defaultBaseSwitchDistance
	}
	if out.MaxTrianglesPerCluster <= 0 {
		out.MaxTrianglesPerCluster = defaultMaxTriangles
	}
	return out
}

// HLODCluster represents one node in the hierarchical LOD proxy tree.
type HLODCluster struct {
	ID              string     `json:"id"`
	Level           int        `json:"level"`
	Cell            [3]int32   `json:"cell"`
	ParentID        string     `json:"parentId,omitempty"`
	ChildIDs        []string   `json:"childIds,omitempty"`
	SourceObjectIDs []string   `json:"sourceObjectIds"`
	Center          [3]float64 `json:"center"`
	BoundsMin       [3]float64 `json:"boundsMin"`
	BoundsMax       [3]float64 `json:"boundsMax"`
	Radius          float64    `json:"radius"`
	GeometricError  float64    `json:"geometricError"`
	SwitchDistance  float64    `json:"switchDistance"`
	InputTriangles  int        `json:"inputTriangles"`
	OutputTriangles int        `json:"outputTriangles"`
	Proxy           ProxyMesh  `json:"proxy"`
	DigestHex       string     `json:"digestHex"`
}

// BuildResult holds the complete deterministic HLOD hierarchy.
type BuildResult struct {
	Levels    int           `json:"levels"`
	Clusters  []HLODCluster `json:"clusters"`
	RootIDs   []string      `json:"rootIds"`
	DigestHex string        `json:"digestHex"`
}

type cellKey struct {
	x, y, z int32
}

// BuildHLODClusters constructs a deterministic multi-level HLOD cluster hierarchy
// from world-placed SourceMeshes.
func BuildHLODClusters(sources []SourceMesh, opts BuildOptions) (BuildResult, error) {
	o := opts.normalized()
	if len(sources) == 0 {
		return BuildResult{Levels: o.Levels, Clusters: []HLODCluster{}, RootIDs: []string{}, DigestHex: "0000000000000000"}, nil
	}

	sorted := make([]SourceMesh, len(sources))
	copy(sorted, sources)
	sort.Slice(sorted, func(i, j int) bool {
		return sorted[i].ID < sorted[j].ID
	})

	for _, s := range sorted {
		if strings.TrimSpace(s.ID) == "" {
			return BuildResult{}, errors.New("hlod: source mesh missing ID")
		}
		if len(s.Positions)%3 != 0 || len(s.Indices)%3 != 0 {
			return BuildResult{}, fmt.Errorf("hlod: source %q has invalid vertex/index stride", s.ID)
		}
	}

	// Level 0 spatial clustering.
	l0Buckets := make(map[cellKey][]SourceMesh)
	for _, s := range sorted {
		cx := clampInt32(math.Floor(finiteOrZero(s.WorldPosition[0]) / o.CellSize))
		cy := clampInt32(math.Floor(finiteOrZero(s.WorldPosition[1]) / o.CellSize))
		cz := clampInt32(math.Floor(finiteOrZero(s.WorldPosition[2]) / o.CellSize))
		k := cellKey{cx, cy, cz}
		l0Buckets[k] = append(l0Buckets[k], s)
	}

	l0Keys := sortedCellKeys(l0Buckets)
	allClusters := make([]HLODCluster, 0, len(l0Keys)*2)
	prevLevelIndices := make([]int, 0, len(l0Keys))

	for _, k := range l0Keys {
		bucket := l0Buckets[k]
		cluster, err := buildLevel0Cluster(k, bucket, o)
		if err != nil {
			return BuildResult{}, err
		}
		idx := len(allClusters)
		allClusters = append(allClusters, cluster)
		prevLevelIndices = append(prevLevelIndices, idx)
	}

	// Build coarser levels by grouping 2x2x2 child cells deterministically.
	for lvl := 1; lvl < o.Levels; lvl++ {
		if len(prevLevelIndices) <= 1 {
			break
		}
		parentBuckets := make(map[cellKey][]int)
		for _, cIdx := range prevLevelIndices {
			c := allClusters[cIdx].Cell
			pk := cellKey{
				x: floorDiv2(c[0]),
				y: floorDiv2(c[1]),
				z: floorDiv2(c[2]),
			}
			parentBuckets[pk] = append(parentBuckets[pk], cIdx)
		}
		pKeys := sortedIntBucketsKeys(parentBuckets)
		nextLevelIndices := make([]int, 0, len(pKeys))
		for _, pk := range pKeys {
			childIdxs := parentBuckets[pk]
			sort.Slice(childIdxs, func(i, j int) bool {
				return allClusters[childIdxs[i]].ID < allClusters[childIdxs[j]].ID
			})
			parent, err := buildParentCluster(lvl, pk, childIdxs, allClusters, o)
			if err != nil {
				return BuildResult{}, err
			}
			pIdx := len(allClusters)
			allClusters = append(allClusters, parent)
			for _, cIdx := range childIdxs {
				allClusters[cIdx].ParentID = parent.ID
			}
			nextLevelIndices = append(nextLevelIndices, pIdx)
		}
		prevLevelIndices = nextLevelIndices
	}

	// Canonical cluster sorting: Level asc, Cell (x,y,z) asc, ID asc.
	sort.Slice(allClusters, func(i, j int) bool {
		if allClusters[i].Level != allClusters[j].Level {
			return allClusters[i].Level < allClusters[j].Level
		}
		for a := 0; a < 3; a++ {
			if allClusters[i].Cell[a] != allClusters[j].Cell[a] {
				return allClusters[i].Cell[a] < allClusters[j].Cell[a]
			}
		}
		return allClusters[i].ID < allClusters[j].ID
	})

	var rootIDs []string
	maxLevel := 0
	for i := range allClusters {
		if allClusters[i].Level > maxLevel {
			maxLevel = allClusters[i].Level
		}
		if allClusters[i].ParentID == "" {
			rootIDs = append(rootIDs, allClusters[i].ID)
		}
	}
	sort.Strings(rootIDs)

	res := BuildResult{
		Levels:   maxLevel + 1,
		Clusters: allClusters,
		RootIDs:  rootIDs,
	}
	res.DigestHex = computeResultDigest(res)
	return res, nil
}

// SelectActiveHLODClusters performs a deterministic top-down HLOD tree cut from Roots
// for camera position camPos, returning the active proxy clusters for rendering.
func SelectActiveHLODClusters(res BuildResult, camPos [3]float64) []HLODCluster {
	if len(res.Clusters) == 0 {
		return nil
	}
	byID := make(map[string]HLODCluster, len(res.Clusters))
	for _, c := range res.Clusters {
		byID[c.ID] = c
	}

	var active []HLODCluster
	var visit func(id string)
	visit = func(id string) {
		c, ok := byID[id]
		if !ok {
			return
		}
		dist := math.Hypot(math.Hypot(camPos[0]-c.Center[0], camPos[1]-c.Center[1]), camPos[2]-c.Center[2])
		if dist < c.SwitchDistance && len(c.ChildIDs) > 0 {
			for _, childID := range c.ChildIDs {
				visit(childID)
			}
			return
		}
		active = append(active, c)
	}

	roots := append([]string(nil), res.RootIDs...)
	sort.Strings(roots)
	for _, rootID := range roots {
		visit(rootID)
	}
	sort.Slice(active, func(i, j int) bool {
		return active[i].ID < active[j].ID
	})
	return active
}

func buildLevel0Cluster(k cellKey, bucket []SourceMesh, o BuildOptions) (HLODCluster, error) {
	bMin, bMax, valid := computeSourcesWorldBounds(bucket)
	center := [3]float64{
		float64(k.x)*o.CellSize + 0.5*o.CellSize,
		float64(k.y)*o.CellSize + 0.5*o.CellSize,
		float64(k.z)*o.CellSize + 0.5*o.CellSize,
	}
	if valid {
		center = [3]float64{
			0.5 * (bMin[0] + bMax[0]),
			0.5 * (bMin[1] + bMax[1]),
			0.5 * (bMin[2] + bMax[2]),
		}
	}

	var mergedPositions []float32
	var mergedNormals []float32
	var mergedUVs []float32
	var mergedIndices []uint32
	var mergedMaterials []uint32
	sourceIDs := make([]string, 0, len(bucket))

	for _, s := range bucket {
		sourceIDs = append(sourceIDs, s.ID)
		vCount := len(s.Positions) / 3
		if vCount == 0 || len(s.Indices) == 0 {
			continue
		}
		baseVertex := uint32(len(mergedPositions) / 3)
		sx, sy, sz := resolvedScale(s.Scale)
		relX := s.WorldPosition[0] - center[0]
		relY := s.WorldPosition[1] - center[1]
		relZ := s.WorldPosition[2] - center[2]

		hasNormals := len(s.Normals) >= vCount*3
		hasUVs := len(s.UVs) >= vCount*2
		var fallbackNormals []float32
		if !hasNormals {
			fallbackNormals = computeVertexNormals(s.Positions, s.Indices)
		}

		for v := 0; v < vCount; v++ {
			px := relX + float64(s.Positions[v*3+0])*sx
			py := relY + float64(s.Positions[v*3+1])*sy
			pz := relZ + float64(s.Positions[v*3+2])*sz
			mergedPositions = append(mergedPositions, float32(px), float32(py), float32(pz))

			if hasNormals {
				mergedNormals = append(mergedNormals, s.Normals[v*3+0], s.Normals[v*3+1], s.Normals[v*3+2])
			} else {
				mergedNormals = append(mergedNormals, fallbackNormals[v*3+0], fallbackNormals[v*3+1], fallbackNormals[v*3+2])
			}

			if hasUVs {
				mergedUVs = append(mergedUVs, s.UVs[v*2+0], s.UVs[v*2+1])
			} else {
				mergedUVs = append(mergedUVs, 0, 0)
			}
		}

		triCount := len(s.Indices) / 3
		for t := 0; t < triCount; t++ {
			i0, i1, i2 := s.Indices[t*3+0], s.Indices[t*3+1], s.Indices[t*3+2]
			if int(i0) >= vCount || int(i1) >= vCount || int(i2) >= vCount {
				continue
			}
			mergedIndices = append(mergedIndices, baseVertex+i0, baseVertex+i1, baseVertex+i2)
			mergedMaterials = append(mergedMaterials, s.MaterialID)
		}
	}

	sort.Strings(sourceIDs)
	proxy, maxErr, inputTris, outputTris := simplifyProxyMesh(mergedPositions, mergedNormals, mergedUVs, mergedIndices, mergedMaterials, o)

	radius := boundsRadius(bMin, bMax)
	geomErr := math.Max(maxErr, radius*0.005)
	if geomErr <= 0 {
		geomErr = 0.01
	}

	cluster := HLODCluster{
		ID:              fmt.Sprintf("hlod_L0_%d_%d_%d", k.x, k.y, k.z),
		Level:           0,
		Cell:            [3]int32{k.x, k.y, k.z},
		SourceObjectIDs: sourceIDs,
		Center:          center,
		BoundsMin:       bMin,
		BoundsMax:       bMax,
		Radius:          radius,
		GeometricError:  geomErr,
		SwitchDistance:  o.BaseSwitchDistance,
		InputTriangles:  inputTris,
		OutputTriangles: outputTris,
		Proxy:           proxy,
	}
	cluster.DigestHex = computeClusterDigest(cluster)
	return cluster, nil
}

func buildParentCluster(level int, pk cellKey, childIdxs []int, all []HLODCluster, o BuildOptions) (HLODCluster, error) {
	var bMin, bMax [3]float64
	for i, cIdx := range childIdxs {
		c := all[cIdx]
		if i == 0 {
			bMin, bMax = c.BoundsMin, c.BoundsMax
		} else {
			for a := 0; a < 3; a++ {
				if c.BoundsMin[a] < bMin[a] {
					bMin[a] = c.BoundsMin[a]
				}
				if c.BoundsMax[a] > bMax[a] {
					bMax[a] = c.BoundsMax[a]
				}
			}
		}
	}
	center := [3]float64{
		0.5 * (bMin[0] + bMax[0]),
		0.5 * (bMin[1] + bMax[1]),
		0.5 * (bMin[2] + bMax[2]),
	}

	var mergedPositions []float32
	var mergedNormals []float32
	var mergedUVs []float32
	var mergedIndices []uint32
	var mergedMaterials []uint32

	childIDs := make([]string, 0, len(childIdxs))
	sourceSet := make(map[string]struct{})
	maxChildErr := 0.0
	maxChildDist := 0.0

	for _, cIdx := range childIdxs {
		c := all[cIdx]
		childIDs = append(childIDs, c.ID)
		for _, sid := range c.SourceObjectIDs {
			sourceSet[sid] = struct{}{}
		}
		if c.GeometricError > maxChildErr {
			maxChildErr = c.GeometricError
		}
		if c.SwitchDistance > maxChildDist {
			maxChildDist = c.SwitchDistance
		}

		vCount := c.Proxy.VertexCount()
		if vCount == 0 || len(c.Proxy.Indices) == 0 {
			continue
		}
		baseVertex := uint32(len(mergedPositions) / 3)
		relX := c.Center[0] - center[0]
		relY := c.Center[1] - center[1]
		relZ := c.Center[2] - center[2]

		for v := 0; v < vCount; v++ {
			mergedPositions = append(mergedPositions,
				float32(relX+float64(c.Proxy.Positions[v*3+0])),
				float32(relY+float64(c.Proxy.Positions[v*3+1])),
				float32(relZ+float64(c.Proxy.Positions[v*3+2])),
			)
			if len(c.Proxy.Normals) >= vCount*3 {
				mergedNormals = append(mergedNormals, c.Proxy.Normals[v*3+0], c.Proxy.Normals[v*3+1], c.Proxy.Normals[v*3+2])
			} else {
				mergedNormals = append(mergedNormals, 0, 1, 0)
			}
			if len(c.Proxy.UVs) >= vCount*2 {
				mergedUVs = append(mergedUVs, c.Proxy.UVs[v*2+0], c.Proxy.UVs[v*2+1])
			} else {
				mergedUVs = append(mergedUVs, 0, 0)
			}
		}

		triCount := c.Proxy.TriangleCount()
		for t := 0; t < triCount; t++ {
			mergedIndices = append(mergedIndices,
				baseVertex+c.Proxy.Indices[t*3+0],
				baseVertex+c.Proxy.Indices[t*3+1],
				baseVertex+c.Proxy.Indices[t*3+2],
			)
			var mat uint32
			if t < len(c.Proxy.MaterialIDs) {
				mat = c.Proxy.MaterialIDs[t]
			}
			mergedMaterials = append(mergedMaterials, mat)
		}
	}

	sort.Strings(childIDs)
	sourceIDs := make([]string, 0, len(sourceSet))
	for sid := range sourceSet {
		sourceIDs = append(sourceIDs, sid)
	}
	sort.Strings(sourceIDs)

	proxy, maxErr, inputTris, outputTris := simplifyProxyMesh(mergedPositions, mergedNormals, mergedUVs, mergedIndices, mergedMaterials, o)
	radius := boundsRadius(bMin, bMax)
	geomErr := math.Max(maxChildErr*1.5, math.Max(maxErr, radius*0.01))
	switchDist := math.Max(maxChildDist*2.0, o.BaseSwitchDistance*math.Pow(2.0, float64(level)))

	cluster := HLODCluster{
		ID:              fmt.Sprintf("hlod_L%d_%d_%d_%d", level, pk.x, pk.y, pk.z),
		Level:           level,
		Cell:            [3]int32{pk.x, pk.y, pk.z},
		ChildIDs:        childIDs,
		SourceObjectIDs: sourceIDs,
		Center:          center,
		BoundsMin:       bMin,
		BoundsMax:       bMax,
		Radius:          radius,
		GeometricError:  geomErr,
		SwitchDistance:  switchDist,
		InputTriangles:  inputTris,
		OutputTriangles: outputTris,
		Proxy:           proxy,
	}
	cluster.DigestHex = computeClusterDigest(cluster)
	return cluster, nil
}

func simplifyProxyMesh(
	positions, normals, uvs []float32,
	indices, materialIDs []uint32,
	o BuildOptions,
) (ProxyMesh, float64, int, int) {
	inTris := len(indices) / 3
	if inTris == 0 || len(positions) < 9 {
		return ProxyMesh{}, 0, 0, 0
	}

	targetTris := int(math.Round(float64(inTris) * o.TargetRatio))
	if targetTris < 1 {
		targetTris = 1
	}
	if targetTris > o.MaxTrianglesPerCluster {
		targetTris = o.MaxTrianglesPerCluster
	}

	if inTris <= 4 && inTris <= targetTris {
		return ProxyMesh{
			Positions:   append([]float32(nil), positions...),
			Normals:     append([]float32(nil), normals...),
			UVs:         append([]float32(nil), uvs...),
			Indices:     append([]uint32(nil), indices...),
			MaterialIDs: append([]uint32(nil), materialIDs...),
		}, 0, inTris, inTris
	}

	res := meshsimplify.Simplify(
		meshsimplify.Mesh{Positions: positions, Indices: indices},
		meshsimplify.Options{
			TargetTriangles:  targetTris,
			MaxErrorFraction: o.MaxErrorFraction,
		},
	)

	outVerts := res.Mesh.VertexCount()
	outNormals := make([]float32, outVerts*3)
	outUVs := make([]float32, outVerts*2)
	inVerts := len(positions) / 3

	for v := 0; v < outVerts; v++ {
		if v < len(res.Sources) {
			src := res.Sources[v]
			a, b, t := int(src.A), int(src.B), float32(src.T)
			if a >= 0 && a < inVerts && b >= 0 && b < inVerts {
				nx := normals[a*3+0]*(1-t) + normals[b*3+0]*t
				ny := normals[a*3+1]*(1-t) + normals[b*3+1]*t
				nz := normals[a*3+2]*(1-t) + normals[b*3+2]*t
				nLen := float32(math.Sqrt(float64(nx*nx + ny*ny + nz*nz)))
				if nLen > 1e-6 {
					outNormals[v*3+0], outNormals[v*3+1], outNormals[v*3+2] = nx/nLen, ny/nLen, nz/nLen
				} else {
					outNormals[v*3+1] = 1
				}
				outUVs[v*2+0] = uvs[a*2+0]*(1-t) + uvs[b*2+0]*t
				outUVs[v*2+1] = uvs[a*2+1]*(1-t) + uvs[b*2+1]*t
				continue
			}
		}
		outNormals[v*3+1] = 1
	}

	outTris := res.Mesh.TriangleCount()
	outMats := make([]uint32, outTris)
	for t := 0; t < outTris; t++ {
		// Simplification can move and merge triangles, so associate each output
		// triangle with the nearest input triangle instead of assigning one
		// cluster-wide dominant material to the entire proxy.
		var cx, cy, cz float64
		for k := 0; k < 3; k++ {
			v := res.Mesh.Indices[t*3+k]
			cx += float64(res.Mesh.Positions[v*3+0]) / 3
			cy += float64(res.Mesh.Positions[v*3+1]) / 3
			cz += float64(res.Mesh.Positions[v*3+2]) / 3
		}
		bestInput := -1
		bestDist2 := math.Inf(1)
		for inputTri := 0; inputTri < inTris; inputTri++ {
			var ix, iy, iz float64
			for k := 0; k < 3; k++ {
				v := indices[inputTri*3+k]
				ix += float64(positions[v*3+0]) / 3
				iy += float64(positions[v*3+1]) / 3
				iz += float64(positions[v*3+2]) / 3
			}
			dx, dy, dz := cx-ix, cy-iy, cz-iz
			dist2 := dx*dx + dy*dy + dz*dz
			if dist2 < bestDist2 {
				bestDist2 = dist2
				bestInput = inputTri
			}
		}
		if bestInput >= 0 && bestInput < len(materialIDs) {
			outMats[t] = materialIDs[bestInput]
		}
	}

	return ProxyMesh{
		Positions:   res.Mesh.Positions,
		Normals:     outNormals,
		UVs:         outUVs,
		Indices:     res.Mesh.Indices,
		MaterialIDs: outMats,
	}, res.MaxCollapseError, inTris, outTris
}

// MarshalProxyMeshBinary packs p into a compact little-endian binary blob with FNV-1a verification.
func MarshalProxyMeshBinary(p ProxyMesh) ([]byte, error) {
	vCount := p.VertexCount()
	tCount := p.TriangleCount()
	if len(p.Positions) != vCount*3 || len(p.Indices) != tCount*3 {
		return nil, errors.New("hlod: invalid proxy mesh buffer lengths")
	}
	var buf bytes.Buffer
	writeU32(&buf, ProxyBinaryMagic)
	writeU32(&buf, ProxyBinaryVersion)
	writeU32(&buf, uint32(vCount))
	writeU32(&buf, uint32(tCount))

	var flags uint32
	if len(p.Normals) == vCount*3 {
		flags |= 1 << 0
	}
	if len(p.UVs) == vCount*2 {
		flags |= 1 << 1
	}
	if len(p.MaterialIDs) == tCount {
		flags |= 1 << 2
	}
	writeU32(&buf, flags)

	for _, f := range p.Positions {
		writeF32(&buf, f)
	}
	if flags&1 != 0 {
		for _, f := range p.Normals {
			writeF32(&buf, f)
		}
	}
	if flags&2 != 0 {
		for _, f := range p.UVs {
			writeF32(&buf, f)
		}
	}
	for _, idx := range p.Indices {
		writeU32(&buf, idx)
	}
	if flags&4 != 0 {
		for _, mat := range p.MaterialIDs {
			writeU32(&buf, mat)
		}
	}

	h := fnv.New64a()
	_, _ = h.Write(buf.Bytes())
	var sum [8]byte
	binary.LittleEndian.PutUint64(sum[:], h.Sum64())
	buf.Write(sum[:])
	return buf.Bytes(), nil
}

// UnmarshalProxyMeshBinary decodes a packed ProxyMesh binary blob and verifies its checksum.
func UnmarshalProxyMeshBinary(data []byte) (ProxyMesh, error) {
	if len(data) < 28 {
		return ProxyMesh{}, errors.New("hlod: binary proxy mesh truncated")
	}
	payload := data[:len(data)-8]
	gotSum := binary.LittleEndian.Uint64(data[len(data)-8:])
	h := fnv.New64a()
	_, _ = h.Write(payload)
	if h.Sum64() != gotSum {
		return ProxyMesh{}, errors.New("hlod: binary proxy mesh checksum mismatch")
	}
	magic := binary.LittleEndian.Uint32(payload[0:4])
	ver := binary.LittleEndian.Uint32(payload[4:8])
	if magic != ProxyBinaryMagic || ver != ProxyBinaryVersion {
		return ProxyMesh{}, errors.New("hlod: invalid binary proxy header")
	}
	vCount := int(binary.LittleEndian.Uint32(payload[8:12]))
	tCount := int(binary.LittleEndian.Uint32(payload[12:16]))
	flags := binary.LittleEndian.Uint32(payload[16:20])

	off := 20
	readF32Slice := func(n int) ([]float32, error) {
		if off+n*4 > len(payload) {
			return nil, errors.New("hlod: unexpected EOF reading float32 slice")
		}
		out := make([]float32, n)
		for i := 0; i < n; i++ {
			out[i] = math.Float32frombits(binary.LittleEndian.Uint32(payload[off : off+4]))
			off += 4
		}
		return out, nil
	}
	readU32Slice := func(n int) ([]uint32, error) {
		if off+n*4 > len(payload) {
			return nil, errors.New("hlod: unexpected EOF reading uint32 slice")
		}
		out := make([]uint32, n)
		for i := 0; i < n; i++ {
			out[i] = binary.LittleEndian.Uint32(payload[off : off+4])
			off += 4
		}
		return out, nil
	}

	var out ProxyMesh
	var err error
	if out.Positions, err = readF32Slice(vCount * 3); err != nil {
		return ProxyMesh{}, err
	}
	if flags&1 != 0 {
		if out.Normals, err = readF32Slice(vCount * 3); err != nil {
			return ProxyMesh{}, err
		}
	}
	if flags&2 != 0 {
		if out.UVs, err = readF32Slice(vCount * 2); err != nil {
			return ProxyMesh{}, err
		}
	}
	if out.Indices, err = readU32Slice(tCount * 3); err != nil {
		return ProxyMesh{}, err
	}
	if flags&4 != 0 {
		if out.MaterialIDs, err = readU32Slice(tCount); err != nil {
			return ProxyMesh{}, err
		}
	}
	if off != len(payload) {
		return ProxyMesh{}, errors.New("hlod: trailing bytes in binary proxy mesh")
	}
	return out, nil
}

func computeSourcesWorldBounds(sources []SourceMesh) (bMin, bMax [3]float64, valid bool) {
	for _, s := range sources {
		sx, sy, sz := resolvedScale(s.Scale)
		vCount := len(s.Positions) / 3
		for v := 0; v < vCount; v++ {
			wx := s.WorldPosition[0] + float64(s.Positions[v*3+0])*sx
			wy := s.WorldPosition[1] + float64(s.Positions[v*3+1])*sy
			wz := s.WorldPosition[2] + float64(s.Positions[v*3+2])*sz
			p := [3]float64{wx, wy, wz}
			if !valid {
				bMin, bMax, valid = p, p, true
			} else {
				for a := 0; a < 3; a++ {
					if p[a] < bMin[a] {
						bMin[a] = p[a]
					}
					if p[a] > bMax[a] {
						bMax[a] = p[a]
					}
				}
			}
		}
	}
	return bMin, bMax, valid
}

func computeVertexNormals(positions []float32, indices []uint32) []float32 {
	vCount := len(positions) / 3
	out := make([]float32, vCount*3)
	for t := 0; t+2 < len(indices); t += 3 {
		i0, i1, i2 := int(indices[t]), int(indices[t+1]), int(indices[t+2])
		if i0 >= vCount || i1 >= vCount || i2 >= vCount {
			continue
		}
		ax, ay, az := positions[i0*3], positions[i0*3+1], positions[i0*3+2]
		e1x, e1y, e1z := positions[i1*3]-ax, positions[i1*3+1]-ay, positions[i1*3+2]-az
		e2x, e2y, e2z := positions[i2*3]-ax, positions[i2*3+1]-ay, positions[i2*3+2]-az
		nx := e1y*e2z - e1z*e2y
		ny := e1z*e2x - e1x*e2z
		nz := e1x*e2y - e1y*e2x
		for _, vi := range []int{i0, i1, i2} {
			out[vi*3+0] += nx
			out[vi*3+1] += ny
			out[vi*3+2] += nz
		}
	}
	for v := 0; v < vCount; v++ {
		nx, ny, nz := out[v*3], out[v*3+1], out[v*3+2]
		l := float32(math.Sqrt(float64(nx*nx + ny*ny + nz*nz)))
		if l > 1e-6 {
			out[v*3], out[v*3+1], out[v*3+2] = nx/l, ny/l, nz/l
		} else {
			out[v*3+1] = 1
		}
	}
	return out
}

func dominantMaterial(mats []uint32) uint32 {
	if len(mats) == 0 {
		return 0
	}
	counts := make(map[uint32]int)
	for _, m := range mats {
		counts[m]++
	}
	keys := make([]uint32, 0, len(counts))
	for k := range counts {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	bestID := keys[0]
	bestCount := -1
	for _, k := range keys {
		if counts[k] > bestCount {
			bestCount = counts[k]
			bestID = k
		}
	}
	return bestID
}

func computeClusterDigest(c HLODCluster) string {
	h := fnv.New64a()
	_, _ = h.Write([]byte(c.ID))
	var tmp [8]byte
	putU64 := func(v uint64) {
		binary.LittleEndian.PutUint64(tmp[:], v)
		_, _ = h.Write(tmp[:])
	}
	putU64(uint64(c.Level))
	putU64(uint64(uint32(c.Cell[0])))
	putU64(uint64(uint32(c.Cell[1])))
	putU64(uint64(uint32(c.Cell[2])))
	for _, f := range c.Center {
		putU64(math.Float64bits(f))
	}
	for _, f := range c.Proxy.Positions {
		putU64(uint64(math.Float32bits(f)))
	}
	for _, idx := range c.Proxy.Indices {
		putU64(uint64(idx))
	}
	return fmt.Sprintf("%016x", h.Sum64())
}

func computeResultDigest(r BuildResult) string {
	h := fnv.New64a()
	for _, c := range r.Clusters {
		_, _ = h.Write([]byte(c.DigestHex))
	}
	return fmt.Sprintf("%016x", h.Sum64())
}

func sortedCellKeys(m map[cellKey][]SourceMesh) []cellKey {
	keys := make([]cellKey, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return compareCellKey(keys[i], keys[j]) < 0 })
	return keys
}

func sortedIntBucketsKeys(m map[cellKey][]int) []cellKey {
	keys := make([]cellKey, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return compareCellKey(keys[i], keys[j]) < 0 })
	return keys
}

func compareCellKey(a, b cellKey) int {
	if a.x != b.x {
		if a.x < b.x {
			return -1
		}
		return 1
	}
	if a.y != b.y {
		if a.y < b.y {
			return -1
		}
		return 1
	}
	if a.z != b.z {
		if a.z < b.z {
			return -1
		}
		return 1
	}
	return 0
}

func floorDiv2(v int32) int32 {
	if v >= 0 {
		return v / 2
	}
	return (v - 1) / 2
}

func resolvedScale(s [3]float64) (float64, float64, float64) {
	x, y, z := s[0], s[1], s[2]
	if !isFinite(x) || x == 0 {
		x = 1
	}
	if !isFinite(y) || y == 0 {
		y = 1
	}
	if !isFinite(z) || z == 0 {
		z = 1
	}
	return x, y, z
}

func boundsRadius(bMin, bMax [3]float64) float64 {
	dx := 0.5 * (bMax[0] - bMin[0])
	dy := 0.5 * (bMax[1] - bMin[1])
	dz := 0.5 * (bMax[2] - bMin[2])
	return math.Sqrt(dx*dx + dy*dy + dz*dz)
}

func clampInt32(v float64) int32 {
	if v > float64(math.MaxInt32) {
		return math.MaxInt32
	}
	if v < float64(math.MinInt32) {
		return math.MinInt32
	}
	return int32(v)
}

func isFinite(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }
func finiteOrZero(v float64) float64 {
	if isFinite(v) {
		return v
	}
	return 0
}

func writeU32(b *bytes.Buffer, v uint32) {
	var tmp [4]byte
	binary.LittleEndian.PutUint32(tmp[:], v)
	b.Write(tmp[:])
}

func writeF32(b *bytes.Buffer, v float32) {
	writeU32(b, math.Float32bits(v))
}
