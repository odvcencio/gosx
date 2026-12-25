package scene

import (
	"encoding/binary"
	"errors"
	"math"
	"slices"
	"strconv"
	"strings"

	"m31labs.dev/gosx/det"
)

const (
	// GPUBVHMagic identifies a serialized GPUBVHPack binary blob ("GBVH").
	GPUBVHMagic uint32 = 0x48564247
	// GPUBVHVersion is the binary wire format version for GPUBVHPack.
	GPUBVHVersion uint32 = 1

	// GPUBVHHeaderBytes is the 16-byte-aligned binary header size.
	GPUBVHHeaderBytes = 64
	// GPUBVHNodeStrideBytes is the byte stride of one packed BVH node (2 x vec4).
	GPUBVHNodeStrideBytes = 32
	// GPUBVHTriangleStrideBytes is the byte stride of one packed triangle (3 x vec4).
	GPUBVHTriangleStrideBytes = 48
	// GPUBVHShadingStrideBytes is the byte stride of one triangle shading record (4 x vec4).
	GPUBVHShadingStrideBytes = 64
	// GPUBVHMaterialStrideBytes is the byte stride of one packed material record (6 x vec4).
	GPUBVHMaterialStrideBytes = 96

	// gpubvhSAHBins is the fixed bin count for deterministic binned SAH splits.
	gpubvhSAHBins = 12
	// gpubvhDefaultMaxLeafSize is the default leaf primitive cap for GPU BVH.
	gpubvhDefaultMaxLeafSize = 4

	gpubvhFlagSAH       uint32 = 1 << 0
	gpubvhFlagStackless uint32 = 1 << 1
)

// GPUBVHNode is a 32-byte cache-aligned BVH node supporting both stackless
// preorder traversal and indexed near-to-far stack traversal.
//
// In preorder DFS layout:
//   - Interior nodes (Meta1 == 0): left child is nodeIndex + 1; Meta0 stores
//     MissNext (the preorder index immediately after this node's subtree,
//     equal to NodeCount at the root). Right child is nodeIndex + 2 if the left
//     child is a leaf (Nodes[nodeIndex+1].Meta1 > 0), or Nodes[nodeIndex+1].Meta0
//     if the left child is interior.
//   - Leaf nodes (Meta1 > 0): Meta0 stores FirstTri (offset into TriIndices)
//     and Meta1 stores TriCount.
type GPUBVHNode struct {
	Min   [3]float32
	Meta0 uint32
	Max   [3]float32
	Meta1 uint32
}

// IsLeaf reports whether the node is a leaf owning triangles.
func (n GPUBVHNode) IsLeaf() bool { return n.Meta1 > 0 }

// GPUBVHTriangle stores compact 48-byte hot intersection geometry (Möller-Trumbore).
type GPUBVHTriangle struct {
	V0            [3]float32
	MaterialIndex uint32
	E1            [3]float32
	ObjectIndex   uint32
	E2            [3]float32
	Flags         uint32
}

// GPUBVHTriangleShading stores 64-byte vertex normals, UVs, and surface area
// separated from hot intersection geometry to reduce traversal cache pressure.
type GPUBVHTriangleShading struct {
	N0   [3]float32
	U0   float32
	N1   [3]float32
	V0   float32
	N2   [3]float32
	U1   float32
	V1   float32
	U2   float32
	V2   float32
	Area float32
}

// GPUBVHMaterial stores 96-byte GoSX PBR material parameters aligned to 6 x vec4f.
type GPUBVHMaterial struct {
	BaseColorOpacity      [4]float32 // linear RGB, opacity
	PBRParams             [4]float32 // roughness, metalness, ior, transmission
	EmissiveColorStrength [4]float32 // linear emissive RGB, emissive scalar
	CoatSheen             [4]float32 // clearcoat, clearcoatRoughness, sheen, sheenRoughness
	SheenColorAniso       [4]float32 // sheenR, sheenG, sheenB, anisotropy
	ExtraLobes            [4]float32 // iridescence, iridescenceIOR, iridescenceThicknessMax, specularIntensity
}

// GPUBVHTriangleInput supplies an explicit world-space triangle for PackTriangles.
type GPUBVHTriangleInput struct {
	V0, V1, V2    Vector3
	N0, N1, N2    Vector3
	UV0, UV1, UV2 [2]float32
	HasNormals    bool
	MaterialIndex uint32
	ObjectIndex   uint32
	Flags         uint32
}

// GPUBVHPackOptions configures deterministic BVH packing.
type GPUBVHPackOptions struct {
	TimeSeconds   float64
	IncludeHidden bool
	MaxLeafSize   int
}

// GPUBVHPack holds deterministic GPU-ready BVH nodes, triangle/material tables,
// surface-area metrics, and a canonical FNV-1a payload digest.
type GPUBVHPack struct {
	Flags            uint32
	WorldMin         [3]float32
	WorldMax         [3]float32
	TotalSurfaceArea float64
	SAHCost          float64
	Digest           uint64
	Nodes            []GPUBVHNode
	TriIndices       []uint32
	Triangles        []GPUBVHTriangle
	Shading          []GPUBVHTriangleShading
	Materials        []GPUBVHMaterial
}

// GPUBVHHit describes a ray intersection against a GPUBVHPack.
type GPUBVHHit struct {
	Distance      float64
	U             float64
	V             float64
	TriangleIndex uint32
	MaterialIndex uint32
	ObjectIndex   uint32
	Normal        Vector3
	Point         Vector3
}

// PackGraph flattens graph at t=0 and builds a deterministic SAH GPU BVH pack.
func PackGraph(graph Graph) (*GPUBVHPack, error) {
	return PackGraphWithOptions(graph, GPUBVHPackOptions{})
}

// PackGraphWithOptions flattens graph under opts and builds a deterministic SAH GPU BVH pack.
func PackGraphWithOptions(graph Graph, opts GPUBVHPackOptions) (*GPUBVHPack, error) {
	if math.IsNaN(opts.TimeSeconds) || math.IsInf(opts.TimeSeconds, 0) {
		return nil, errors.New("scene: invalid time for GPU BVH pack")
	}
	collector := &gpubvhCollector{
		graph:         graph,
		parents:       rayParentResolver{graph: graph, seconds: opts.TimeSeconds},
		timeSeconds:   opts.TimeSeconds,
		includeHidden: opts.IncludeHidden,
		matIndexByKey: make(map[string]uint32),
	}
	for _, node := range graph.Nodes {
		collector.visit(node, identityTransform())
	}
	if len(collector.materials) == 0 {
		collector.materials = append(collector.materials, defaultGPUBVHMaterial())
	}
	return PackTriangles(collector.triangles, collector.materials, opts)
}

// PackTriangles builds a deterministic SAH GPUBVHPack from world-space triangles and materials.
func PackTriangles(inputs []GPUBVHTriangleInput, materials []GPUBVHMaterial, opts GPUBVHPackOptions) (*GPUBVHPack, error) {
	maxLeaf := opts.MaxLeafSize
	if maxLeaf <= 0 {
		maxLeaf = gpubvhDefaultMaxLeafSize
	}
	mats := make([]GPUBVHMaterial, len(materials))
	copy(mats, materials)
	if len(mats) == 0 {
		mats = append(mats, defaultGPUBVHMaterial())
	}

	n := len(inputs)
	pack := &GPUBVHPack{
		Flags:     gpubvhFlagSAH | gpubvhFlagStackless,
		Triangles: make([]GPUBVHTriangle, n),
		Shading:   make([]GPUBVHTriangleShading, n),
		Materials: mats,
	}
	if n == 0 {
		pack.Digest = pack.computeDigest()
		return pack, nil
	}

	boxes := make([]gpubvhBox, n)
	centroids := make([]Vector3, n)
	triIndices := make([]uint32, n)

	for i, tri := range inputs {
		e1 := subVectors(tri.V1, tri.V0)
		e2 := subVectors(tri.V2, tri.V0)
		crossN := crossVector(e1, e2)
		crossLen := math.Sqrt(dotVector(crossN, crossN))
		area := float64(crossLen * 0.5)
		geoN := Vector3{X: 0, Y: 1, Z: 0}
		if crossLen > 0 {
			invLen := 1.0 / crossLen
			geoN = Vector3{
				X: float64(crossN.X * invLen),
				Y: float64(crossN.Y * invLen),
				Z: float64(crossN.Z * invLen),
			}
		}
		n0, n1, n2 := geoN, geoN, geoN
		if tri.HasNormals {
			n0 = normalizeOrFallback(tri.N0, geoN)
			n1 = normalizeOrFallback(tri.N1, geoN)
			n2 = normalizeOrFallback(tri.N2, geoN)
		}
		matIdx := tri.MaterialIndex
		if int(matIdx) >= len(mats) {
			matIdx = 0
		}
		pack.Triangles[i] = GPUBVHTriangle{
			V0:            vec3f32(tri.V0),
			MaterialIndex: matIdx,
			E1:            vec3f32(e1),
			ObjectIndex:   tri.ObjectIndex,
			E2:            vec3f32(e2),
			Flags:         tri.Flags,
		}
		pack.Shading[i] = GPUBVHTriangleShading{
			N0:   vec3f32(n0),
			U0:   tri.UV0[0],
			N1:   vec3f32(n1),
			V0:   tri.UV0[1],
			N2:   vec3f32(n2),
			U1:   tri.UV1[0],
			V1:   tri.UV1[1],
			U2:   tri.UV2[0],
			V2:   tri.UV2[1],
			Area: float32(area),
		}

		b := triBoundsFromPacked(pack.Triangles[i])
		boxes[i] = b
		centroids[i] = Vector3{
			X: float64((b.min[0] + b.max[0]) * 0.5),
			Y: float64((b.min[1] + b.max[1]) * 0.5),
			Z: float64((b.min[2] + b.max[2]) * 0.5),
		}
		triIndices[i] = uint32(i)
	}

	builder := &gpubvhBuilder{
		boxes:      boxes,
		centroids:  centroids,
		triIndices: triIndices,
		nodes:      make([]GPUBVHNode, 0, n*2),
		maxLeaf:    maxLeaf,
	}
	builder.build(0, uint32(n))

	pack.Nodes = builder.nodes
	pack.TriIndices = builder.triIndices
	root := pack.Nodes[0]
	pack.WorldMin = root.Min
	pack.WorldMax = root.Max
	pack.TotalSurfaceArea = boxSurfaceArea32(root.Min, root.Max)
	pack.SAHCost = computeBVHSAHCost(pack.Nodes, pack.TotalSurfaceArea)
	pack.Digest = pack.computeDigest()
	return pack, nil
}

// gpubvhBox stores float64 bounds during build so node boxes match float32 rounding.
type gpubvhBox struct {
	min [3]float64
	max [3]float64
}

func emptyBVHBox() gpubvhBox {
	inf := math.Inf(1)
	ninf := math.Inf(-1)
	return gpubvhBox{
		min: [3]float64{inf, inf, inf},
		max: [3]float64{ninf, ninf, ninf},
	}
}

func (b gpubvhBox) expandBox(other gpubvhBox) gpubvhBox {
	return gpubvhBox{
		min: [3]float64{
			lowerOf(b.min[0], other.min[0]),
			lowerOf(b.min[1], other.min[1]),
			lowerOf(b.min[2], other.min[2]),
		},
		max: [3]float64{
			upperOf(b.max[0], other.max[0]),
			upperOf(b.max[1], other.max[1]),
			upperOf(b.max[2], other.max[2]),
		},
	}
}

func (b gpubvhBox) expandPoint(p Vector3) gpubvhBox {
	return gpubvhBox{
		min: [3]float64{lowerOf(b.min[0], p.X), lowerOf(b.min[1], p.Y), lowerOf(b.min[2], p.Z)},
		max: [3]float64{upperOf(b.max[0], p.X), upperOf(b.max[1], p.Y), upperOf(b.max[2], p.Z)},
	}
}

func (b gpubvhBox) surfaceArea() float64 {
	dx := upperOf(0, b.max[0]-b.min[0])
	dy := upperOf(0, b.max[1]-b.min[1])
	dz := upperOf(0, b.max[2]-b.min[2])
	area := float64(dx*dy) + float64(dy*dz) + float64(dz*dx)
	return float64(area * 2.0)
}

func triBoundsFromPacked(t GPUBVHTriangle) gpubvhBox {
	v0x, v0y, v0z := float64(t.V0[0]), float64(t.V0[1]), float64(t.V0[2])
	v1x, v1y, v1z := float64(t.V0[0]+t.E1[0]), float64(t.V0[1]+t.E1[1]), float64(t.V0[2]+t.E1[2])
	v2x, v2y, v2z := float64(t.V0[0]+t.E2[0]), float64(t.V0[1]+t.E2[1]), float64(t.V0[2]+t.E2[2])
	return gpubvhBox{
		min: [3]float64{
			lowerOf(v0x, lowerOf(v1x, v2x)),
			lowerOf(v0y, lowerOf(v1y, v2y)),
			lowerOf(v0z, lowerOf(v1z, v2z)),
		},
		max: [3]float64{
			upperOf(v0x, upperOf(v1x, v2x)),
			upperOf(v0y, upperOf(v1y, v2y)),
			upperOf(v0z, upperOf(v1z, v2z)),
		},
	}
}

type gpubvhBuilder struct {
	boxes      []gpubvhBox
	centroids  []Vector3
	triIndices []uint32
	nodes      []GPUBVHNode
	maxLeaf    int
}

func (b *gpubvhBuilder) build(first, count uint32) uint32 {
	self := uint32(len(b.nodes))
	b.nodes = append(b.nodes, GPUBVHNode{})

	span := b.triIndices[first : first+count]
	bounds := emptyBVHBox()
	cbounds := emptyBVHBox()
	for _, idx := range span {
		bounds = bounds.expandBox(b.boxes[idx])
		cbounds = cbounds.expandPoint(b.centroids[idx])
	}

	if int(count) <= b.maxLeaf {
		b.nodes[self] = GPUBVHNode{
			Min:   boxMin32(bounds),
			Meta0: first,
			Max:   boxMax32(bounds),
			Meta1: count,
		}
		return uint32(len(b.nodes))
	}

	mid, ok := b.findSAHSplit(span, bounds, cbounds)
	if !ok {
		b.nodes[self] = GPUBVHNode{
			Min:   boxMin32(bounds),
			Meta0: first,
			Max:   boxMax32(bounds),
			Meta1: count,
		}
		return uint32(len(b.nodes))
	}

	b.build(first, mid)
	subtreeEnd := b.build(first+mid, count-mid)

	b.nodes[self] = GPUBVHNode{
		Min:   boxMin32(bounds),
		Meta0: subtreeEnd,
		Max:   boxMax32(bounds),
		Meta1: 0,
	}
	return subtreeEnd
}

type sahBin struct {
	bounds gpubvhBox
	count  uint32
}

func (b *gpubvhBuilder) findSAHSplit(span []uint32, bounds, cbounds gpubvhBox) (uint32, bool) {
	parentArea := bounds.surfaceArea()
	bestCost := math.Inf(1)
	bestAxis := -1
	bestSplitBin := -1

	if parentArea > 0 {
		for axis := 0; axis < 3; axis++ {
			cmin := cbounds.min[axis]
			cmax := cbounds.max[axis]
			extent := cmax - cmin
			if extent <= 1e-12 {
				continue
			}

			var bins [gpubvhSAHBins]sahBin
			for i := range bins {
				bins[i].bounds = emptyBVHBox()
			}
			scale := float64(gpubvhSAHBins) / extent
			for _, idx := range span {
				c := axisComponent(b.centroids[idx], axis)
				binIdx := int(float64((c - cmin) * scale))
				if binIdx < 0 {
					binIdx = 0
				} else if binIdx >= gpubvhSAHBins {
					binIdx = gpubvhSAHBins - 1
				}
				bins[binIdx].count++
				bins[binIdx].bounds = bins[binIdx].bounds.expandBox(b.boxes[idx])
			}

			var leftArea [gpubvhSAHBins - 1]float64
			var leftCount [gpubvhSAHBins - 1]uint32
			curBox := emptyBVHBox()
			var curCount uint32
			for i := 0; i < gpubvhSAHBins-1; i++ {
				if bins[i].count > 0 {
					curBox = curBox.expandBox(bins[i].bounds)
					curCount += bins[i].count
				}
				leftArea[i] = curBox.surfaceArea()
				leftCount[i] = curCount
			}

			curBox = emptyBVHBox()
			curCount = 0
			for i := gpubvhSAHBins - 1; i >= 1; i-- {
				if bins[i].count > 0 {
					curBox = curBox.expandBox(bins[i].bounds)
					curCount += bins[i].count
				}
				lc := leftCount[i-1]
				if lc == 0 || curCount == 0 {
					continue
				}
				rightArea := curBox.surfaceArea()
				sah := float64(leftArea[i-1]*float64(lc)) + float64(rightArea*float64(curCount))
				cost := 0.125 + sah/parentArea
				if cost < bestCost {
					bestCost = cost
					bestAxis = axis
					bestSplitBin = i
				}
			}
		}
	}

	n := uint32(len(span))
	if bestAxis >= 0 && bestCost < float64(n) {
		cmin := cbounds.min[bestAxis]
		extent := cbounds.max[bestAxis] - cmin
		scale := float64(gpubvhSAHBins) / extent
		leftCount := partitionBySAHBin(span, b.centroids, bestAxis, cmin, scale, bestSplitBin)
		if leftCount > 0 && leftCount < n {
			return leftCount, true
		}
	}

	// Deterministic fallback: split along widest centroid axis at median.
	wideAxis := 0
	wideSpan := cbounds.max[0] - cbounds.min[0]
	for axis := 1; axis < 3; axis++ {
		s := cbounds.max[axis] - cbounds.min[axis]
		if s > wideSpan {
			wideSpan = s
			wideAxis = axis
		}
	}
	if wideSpan <= 0 {
		return 0, false
	}
	half := n / 2
	if half == 0 {
		return 0, false
	}
	slices.SortFunc(span, func(a, c uint32) int {
		va := axisComponent(b.centroids[a], wideAxis)
		vc := axisComponent(b.centroids[c], wideAxis)
		if va < vc {
			return -1
		}
		if va > vc {
			return 1
		}
		if a < c {
			return -1
		}
		if a > c {
			return 1
		}
		return 0
	})
	return half, true
}

func partitionBySAHBin(span []uint32, centroids []Vector3, axis int, cmin, scale float64, splitBin int) uint32 {
	i := 0
	j := len(span) - 1
	for i <= j {
		for i <= j {
			c := axisComponent(centroids[span[i]], axis)
			binIdx := int(float64((c - cmin) * scale))
			if binIdx < 0 {
				binIdx = 0
			} else if binIdx >= gpubvhSAHBins {
				binIdx = gpubvhSAHBins - 1
			}
			if binIdx >= splitBin {
				break
			}
			i++
		}
		for i <= j {
			c := axisComponent(centroids[span[j]], axis)
			binIdx := int(float64((c - cmin) * scale))
			if binIdx < 0 {
				binIdx = 0
			} else if binIdx >= gpubvhSAHBins {
				binIdx = gpubvhSAHBins - 1
			}
			if binIdx < splitBin {
				break
			}
			j--
		}
		if i < j {
			span[i], span[j] = span[j], span[i]
			i++
			j--
		}
	}
	return uint32(i)
}

func boxMin32(b gpubvhBox) [3]float32 {
	return [3]float32{float32(b.min[0]), float32(b.min[1]), float32(b.min[2])}
}

func boxMax32(b gpubvhBox) [3]float32 {
	return [3]float32{float32(b.max[0]), float32(b.max[1]), float32(b.max[2])}
}

func boxSurfaceArea32(bmin, bmax [3]float32) float64 {
	dx := upperOf(0, float64(bmax[0])-float64(bmin[0]))
	dy := upperOf(0, float64(bmax[1])-float64(bmin[1]))
	dz := upperOf(0, float64(bmax[2])-float64(bmin[2]))
	area := float64(dx*dy) + float64(dy*dz) + float64(dz*dx)
	return float64(area * 2.0)
}

func computeBVHSAHCost(nodes []GPUBVHNode, rootArea float64) float64 {
	if len(nodes) == 0 || rootArea <= 0 {
		return 0
	}
	cost := 0.0
	for _, n := range nodes {
		area := boxSurfaceArea32(n.Min, n.Max)
		prob := area / rootArea
		if n.IsLeaf() {
			cost += float64(prob * float64(n.Meta1))
		} else {
			cost += float64(prob * 0.125)
		}
	}
	return cost
}

// NodeBufferBytes returns the packed little-endian storage buffer bytes for Nodes.
func (p *GPUBVHPack) NodeBufferBytes() []byte {
	if p == nil || len(p.Nodes) == 0 {
		return nil
	}
	buf := make([]byte, len(p.Nodes)*GPUBVHNodeStrideBytes)
	for i, n := range p.Nodes {
		writeNodeAt(buf, i*GPUBVHNodeStrideBytes, n)
	}
	return buf
}

// TriIndexBufferBytes returns the packed little-endian storage buffer bytes for TriIndices.
func (p *GPUBVHPack) TriIndexBufferBytes() []byte {
	if p == nil || len(p.TriIndices) == 0 {
		return nil
	}
	aligned := align16(len(p.TriIndices) * 4)
	buf := make([]byte, aligned)
	for i, idx := range p.TriIndices {
		binary.LittleEndian.PutUint32(buf[i*4:], idx)
	}
	return buf
}

// TriBufferBytes returns the packed little-endian storage buffer bytes for Triangles.
func (p *GPUBVHPack) TriBufferBytes() []byte {
	if p == nil || len(p.Triangles) == 0 {
		return nil
	}
	buf := make([]byte, len(p.Triangles)*GPUBVHTriangleStrideBytes)
	for i, t := range p.Triangles {
		writeTriangleAt(buf, i*GPUBVHTriangleStrideBytes, t)
	}
	return buf
}

// ShadingBufferBytes returns the packed little-endian storage buffer bytes for Shading.
func (p *GPUBVHPack) ShadingBufferBytes() []byte {
	if p == nil || len(p.Shading) == 0 {
		return nil
	}
	buf := make([]byte, len(p.Shading)*GPUBVHShadingStrideBytes)
	for i, s := range p.Shading {
		writeShadingAt(buf, i*GPUBVHShadingStrideBytes, s)
	}
	return buf
}

// MaterialBufferBytes returns the packed little-endian storage buffer bytes for Materials.
func (p *GPUBVHPack) MaterialBufferBytes() []byte {
	if p == nil || len(p.Materials) == 0 {
		return nil
	}
	buf := make([]byte, len(p.Materials)*GPUBVHMaterialStrideBytes)
	for i, m := range p.Materials {
		writeMaterialAt(buf, i*GPUBVHMaterialStrideBytes, m)
	}
	return buf
}

// MarshalBinary serializes the entire GPUBVHPack deterministically into a
// single 16-byte-aligned little-endian binary blob suitable for direct GPU upload.
func (p *GPUBVHPack) MarshalBinary() ([]byte, error) {
	if p == nil {
		return nil, errors.New("scene: nil GPUBVHPack")
	}
	if len(p.Triangles) != len(p.Shading) {
		return nil, errors.New("scene: triangle and shading counts differ")
	}
	nodeBytes := len(p.Nodes) * GPUBVHNodeStrideBytes
	idxBytes := align16(len(p.TriIndices) * 4)
	triBytes := len(p.Triangles) * GPUBVHTriangleStrideBytes
	shadeBytes := len(p.Shading) * GPUBVHShadingStrideBytes
	matBytes := len(p.Materials) * GPUBVHMaterialStrideBytes
	total := GPUBVHHeaderBytes + nodeBytes + idxBytes + triBytes + shadeBytes + matBytes

	buf := make([]byte, total)
	binary.LittleEndian.PutUint32(buf[0:4], GPUBVHMagic)
	binary.LittleEndian.PutUint32(buf[4:8], GPUBVHVersion)
	binary.LittleEndian.PutUint32(buf[8:12], p.Flags)
	binary.LittleEndian.PutUint32(buf[12:16], uint32(len(p.Nodes)))
	binary.LittleEndian.PutUint32(buf[16:20], uint32(len(p.TriIndices)))
	binary.LittleEndian.PutUint32(buf[20:24], uint32(len(p.Triangles)))
	binary.LittleEndian.PutUint32(buf[24:28], uint32(len(p.Materials)))
	binary.LittleEndian.PutUint32(buf[28:32], 0)
	putFloat32(buf[40:44], p.WorldMin[0])
	putFloat32(buf[44:48], p.WorldMin[1])
	putFloat32(buf[48:52], p.WorldMin[2])
	putFloat32(buf[52:56], p.WorldMax[0])
	putFloat32(buf[56:60], p.WorldMax[1])
	putFloat32(buf[60:64], p.WorldMax[2])

	off := GPUBVHHeaderBytes
	for i, n := range p.Nodes {
		writeNodeAt(buf, off+i*GPUBVHNodeStrideBytes, n)
	}
	off += nodeBytes
	for i, idx := range p.TriIndices {
		binary.LittleEndian.PutUint32(buf[off+i*4:], idx)
	}
	off += idxBytes
	for i, t := range p.Triangles {
		writeTriangleAt(buf, off+i*GPUBVHTriangleStrideBytes, t)
	}
	off += triBytes
	for i, s := range p.Shading {
		writeShadingAt(buf, off+i*GPUBVHShadingStrideBytes, s)
	}
	off += shadeBytes
	for i, m := range p.Materials {
		writeMaterialAt(buf, off+i*GPUBVHMaterialStrideBytes, m)
	}

	digest := fnv1a64(buf[GPUBVHHeaderBytes:])
	binary.LittleEndian.PutUint64(buf[32:40], digest)
	return buf, nil
}

// UnmarshalGPUBVHPack decodes and validates a binary GPUBVHPack blob.
func UnmarshalGPUBVHPack(data []byte) (*GPUBVHPack, error) {
	if len(data) < GPUBVHHeaderBytes {
		return nil, errors.New("scene: GPUBVHPack binary truncated")
	}
	if binary.LittleEndian.Uint32(data[0:4]) != GPUBVHMagic {
		return nil, errors.New("scene: invalid GPUBVHPack magic")
	}
	if binary.LittleEndian.Uint32(data[4:8]) != GPUBVHVersion {
		return nil, errors.New("scene: unsupported GPUBVHPack version")
	}
	flags := binary.LittleEndian.Uint32(data[8:12])
	nodeCount32 := binary.LittleEndian.Uint32(data[12:16])
	idxCount32 := binary.LittleEndian.Uint32(data[16:20])
	triCount32 := binary.LittleEndian.Uint32(data[20:24])
	matCount32 := binary.LittleEndian.Uint32(data[24:28])
	digest := binary.LittleEndian.Uint64(data[32:40])

	// Compute the expected length in uint64 so hostile counts cannot wrap
	// host int arithmetic before the length check.
	idxBytes64 := (uint64(idxCount32)*4 + 15) &^ 15
	expected := uint64(GPUBVHHeaderBytes) + uint64(nodeCount32)*GPUBVHNodeStrideBytes + idxBytes64 +
		uint64(triCount32)*GPUBVHTriangleStrideBytes + uint64(triCount32)*GPUBVHShadingStrideBytes +
		uint64(matCount32)*GPUBVHMaterialStrideBytes
	if uint64(len(data)) != expected {
		return nil, errors.New("scene: GPUBVHPack byte length mismatch")
	}
	nodeCount, idxCount, triCount, matCount := int(nodeCount32), int(idxCount32), int(triCount32), int(matCount32)
	nodeBytes := nodeCount * GPUBVHNodeStrideBytes
	idxBytes := align16(idxCount * 4)
	triBytes := triCount * GPUBVHTriangleStrideBytes
	shadeBytes := triCount * GPUBVHShadingStrideBytes
	if fnv1a64(data[GPUBVHHeaderBytes:]) != digest {
		return nil, errors.New("scene: GPUBVHPack digest mismatch")
	}

	pack := &GPUBVHPack{
		Flags: flags,
		WorldMin: [3]float32{
			getFloat32(data[40:44]), getFloat32(data[44:48]), getFloat32(data[48:52]),
		},
		WorldMax: [3]float32{
			getFloat32(data[52:56]), getFloat32(data[56:60]), getFloat32(data[60:64]),
		},
		Digest:     digest,
		Nodes:      make([]GPUBVHNode, nodeCount),
		TriIndices: make([]uint32, idxCount),
		Triangles:  make([]GPUBVHTriangle, triCount),
		Shading:    make([]GPUBVHTriangleShading, triCount),
		Materials:  make([]GPUBVHMaterial, matCount),
	}

	off := GPUBVHHeaderBytes
	for i := 0; i < nodeCount; i++ {
		pack.Nodes[i] = readNodeAt(data, off+i*GPUBVHNodeStrideBytes)
	}
	off += nodeBytes
	for i := 0; i < idxCount; i++ {
		pack.TriIndices[i] = binary.LittleEndian.Uint32(data[off+i*4:])
	}
	off += idxBytes
	for i := 0; i < triCount; i++ {
		pack.Triangles[i] = readTriangleAt(data, off+i*GPUBVHTriangleStrideBytes)
	}
	off += triBytes
	for i := 0; i < triCount; i++ {
		pack.Shading[i] = readShadingAt(data, off+i*GPUBVHShadingStrideBytes)
	}
	off += shadeBytes
	for i := 0; i < matCount; i++ {
		pack.Materials[i] = readMaterialAt(data, off+i*GPUBVHMaterialStrideBytes)
	}
	if err := validateGPUBVHTopology(pack); err != nil {
		return nil, err
	}
	pack.TotalSurfaceArea = boxSurfaceArea32(pack.WorldMin, pack.WorldMax)
	pack.SAHCost = computeBVHSAHCost(pack.Nodes, pack.TotalSurfaceArea)
	return pack, nil
}

// validateGPUBVHTopology rejects packs whose node links or leaf spans would
// panic or stall traversal: every referenced triangle index must exist,
// every leaf span must fit in TriIndices, and every interior skip link must
// advance to a valid right child inside its own subtree.
func validateGPUBVHTopology(pack *GPUBVHPack) error {
	for _, triIdx := range pack.TriIndices {
		if int64(triIdx) >= int64(len(pack.Triangles)) {
			return errors.New("scene: GPUBVHPack triangle index out of range")
		}
	}
	nodes := uint64(len(pack.Nodes))
	for i, node := range pack.Nodes {
		if node.IsLeaf() {
			if uint64(node.Meta0)+uint64(node.Meta1) > uint64(len(pack.TriIndices)) {
				return errors.New("scene: GPUBVHPack leaf span out of range")
			}
			continue
		}
		// Interior: left child is i+1 and Meta0 is the skip (miss) link.
		if uint64(i)+1 >= nodes {
			return errors.New("scene: GPUBVHPack interior node has no left child")
		}
		if uint64(node.Meta0) <= uint64(i) || uint64(node.Meta0) > nodes {
			return errors.New("scene: GPUBVHPack interior skip link does not advance")
		}
		left := pack.Nodes[i+1]
		var right uint64
		if left.IsLeaf() {
			right = uint64(i) + 2
		} else {
			right = uint64(left.Meta0)
		}
		if right <= uint64(i)+1 || right >= nodes || right >= uint64(node.Meta0) {
			return errors.New("scene: GPUBVHPack interior right child link out of range")
		}
	}
	return nil
}

// Intersect traces a ray using the indexed stack traversal against the packed BVH.
func (p *GPUBVHPack) Intersect(ray Ray) (GPUBVHHit, bool) {
	if p == nil || len(p.Nodes) == 0 || len(p.Triangles) == 0 {
		return GPUBVHHit{}, false
	}
	dir := normalizeVector(ray.Direction)
	if dir == (Vector3{}) {
		return GPUBVHHit{}, false
	}
	inv := safeInvDir(dir)
	bestT := math.Inf(1)
	var bestHit GPUBVHHit
	hitAny := false

	var stack [64]uint32
	sp := 1
	stack[0] = 0
	for sp > 0 {
		sp--
		idx := stack[sp]
		node := p.Nodes[idx]
		if !slabHit32(ray.Origin, inv, node.Min, node.Max, bestT) {
			continue
		}
		if node.IsLeaf() {
			p.testLeaf(ray.Origin, dir, node, &bestT, &bestHit, &hitAny)
			continue
		}
		left := idx + 1
		var right uint32
		if p.Nodes[left].IsLeaf() {
			right = left + 1
		} else {
			right = p.Nodes[left].Meta0
		}
		if sp+2 <= len(stack) {
			stack[sp] = right
			stack[sp+1] = left
			sp += 2
		}
	}
	return bestHit, hitAny
}

// IntersectStackless traces a ray using stackless preorder skip-link traversal.
func (p *GPUBVHPack) IntersectStackless(ray Ray) (GPUBVHHit, bool) {
	if p == nil || len(p.Nodes) == 0 || len(p.Triangles) == 0 {
		return GPUBVHHit{}, false
	}
	dir := normalizeVector(ray.Direction)
	if dir == (Vector3{}) {
		return GPUBVHHit{}, false
	}
	inv := safeInvDir(dir)
	bestT := math.Inf(1)
	var bestHit GPUBVHHit
	hitAny := false

	nodeCount := uint32(len(p.Nodes))
	idx := uint32(0)
	for idx < nodeCount {
		node := p.Nodes[idx]
		if !slabHit32(ray.Origin, inv, node.Min, node.Max, bestT) {
			if node.IsLeaf() {
				idx++
			} else {
				idx = node.Meta0
			}
			continue
		}
		if node.IsLeaf() {
			p.testLeaf(ray.Origin, dir, node, &bestT, &bestHit, &hitAny)
			idx++
			continue
		}
		idx++
	}
	return bestHit, hitAny
}

func (p *GPUBVHPack) testLeaf(origin, dir Vector3, node GPUBVHNode, bestT *float64, bestHit *GPUBVHHit, hitAny *bool) {
	end := node.Meta0 + node.Meta1
	for k := node.Meta0; k < end; k++ {
		triIdx := p.TriIndices[k]
		tri := p.Triangles[triIdx]
		t, u, v, ok := intersectPackedTriangle(origin, dir, tri)
		if !ok {
			continue
		}
		if t < *bestT || (t == *bestT && (!*hitAny || triIdx < bestHit.TriangleIndex)) {
			*bestT = t
			*hitAny = true
			sh := p.Shading[triIdx]
			w := 1.0 - u - v
			n := normalizeOrFallback(Vector3{
				X: float64(w*float64(sh.N0[0])) + float64(u*float64(sh.N1[0])) + float64(v*float64(sh.N2[0])),
				Y: float64(w*float64(sh.N0[1])) + float64(u*float64(sh.N1[1])) + float64(v*float64(sh.N2[1])),
				Z: float64(w*float64(sh.N0[2])) + float64(u*float64(sh.N1[2])) + float64(v*float64(sh.N2[2])),
			}, Vector3{X: 0, Y: 1, Z: 0})
			*bestHit = GPUBVHHit{
				Distance:      t,
				U:             u,
				V:             v,
				TriangleIndex: triIdx,
				MaterialIndex: tri.MaterialIndex,
				ObjectIndex:   tri.ObjectIndex,
				Normal:        n,
				Point: Vector3{
					X: origin.X + float64(dir.X*t),
					Y: origin.Y + float64(dir.Y*t),
					Z: origin.Z + float64(dir.Z*t),
				},
			}
		}
	}
}

func intersectPackedTriangle(origin, dir Vector3, tri GPUBVHTriangle) (float64, float64, float64, bool) {
	v0 := Vector3{X: float64(tri.V0[0]), Y: float64(tri.V0[1]), Z: float64(tri.V0[2])}
	e1 := Vector3{X: float64(tri.E1[0]), Y: float64(tri.E1[1]), Z: float64(tri.E1[2])}
	e2 := Vector3{X: float64(tri.E2[0]), Y: float64(tri.E2[1]), Z: float64(tri.E2[2])}
	pvec := crossVector(dir, e2)
	detVal := dotVector(e1, pvec)
	if detVal > -1e-12 && detVal < 1e-12 {
		return 0, 0, 0, false
	}
	invDet := 1.0 / detVal
	tvec := subVectors(origin, v0)
	u := float64(dotVector(tvec, pvec) * invDet)
	if u < -1e-7 || u > 1.0+1e-7 {
		return 0, 0, 0, false
	}
	qvec := crossVector(tvec, e1)
	v := float64(dotVector(dir, qvec) * invDet)
	if v < -1e-7 || u+v > 1.0+1e-7 {
		return 0, 0, 0, false
	}
	t := float64(dotVector(e2, qvec) * invDet)
	if t < 0 {
		return 0, 0, 0, false
	}
	return t, u, v, true
}

func safeInvDir(d Vector3) Vector3 {
	const tiny = 1e-30
	if d.X == 0 {
		d.X = tiny
	}
	if d.Y == 0 {
		d.Y = tiny
	}
	if d.Z == 0 {
		d.Z = tiny
	}
	return Vector3{X: 1.0 / d.X, Y: 1.0 / d.Y, Z: 1.0 / d.Z}
}

func slabHit32(origin, inv Vector3, bmin, bmax [3]float32, maxT float64) bool {
	near := 0.0
	far := maxT
	for axis := 0; axis < 3; axis++ {
		o := axisComponent(origin, axis)
		iv := axisComponent(inv, axis)
		lo := float64((float64(bmin[axis]) - o) * iv)
		hi := float64((float64(bmax[axis]) - o) * iv)
		if lo > hi {
			lo, hi = hi, lo
		}
		near = upperOf(near, lo)
		far = lowerOf(far, hi)
		if near > far {
			return false
		}
	}
	return true
}

// --- Scene Graph Flattening --------------------------------------------------

type gpubvhCollector struct {
	graph         Graph
	parents       rayParentResolver
	timeSeconds   float64
	includeHidden bool
	triangles     []GPUBVHTriangleInput
	materials     []GPUBVHMaterial
	matIndexByKey map[string]uint32
	objectCounter uint32
}

func (c *gpubvhCollector) visit(node Node, parent worldTransform) {
	switch cur := node.(type) {
	case Mesh:
		c.visitMesh(cur, parent)
	case *Mesh:
		if cur != nil {
			c.visitMesh(*cur, parent)
		}
	case InstancedMesh:
		c.visitInstancedMesh(cur, parent)
	case *InstancedMesh:
		if cur != nil {
			c.visitInstancedMesh(*cur, parent)
		}
	case Group:
		if !validSpinTime(cur.Spin, c.timeSeconds) {
			return
		}
		world := combineTransforms(parent, spinningTransform(cur.Position, cur.Rotation, cur.Scale, cur.Spin, c.timeSeconds))
		for _, child := range cur.Children {
			c.visit(child, world)
		}
	case *Group:
		if cur != nil && validSpinTime(cur.Spin, c.timeSeconds) {
			world := combineTransforms(parent, spinningTransform(cur.Position, cur.Rotation, cur.Scale, cur.Spin, c.timeSeconds))
			for _, child := range cur.Children {
				c.visit(child, world)
			}
		}
	case LODGroup:
		world := combineTransforms(parent, localTransform(cur.Position, cur.Rotation))
		if len(cur.Levels) > 0 && cur.Levels[0].Node != nil {
			c.visit(cur.Levels[0].Node, world)
		}
	case *LODGroup:
		if cur != nil {
			world := combineTransforms(parent, localTransform(cur.Position, cur.Rotation))
			if len(cur.Levels) > 0 && cur.Levels[0].Node != nil {
				c.visit(cur.Levels[0].Node, world)
			}
		}
	case Decal:
		c.visitMesh(decalAsMesh(cur), parent)
	case *Decal:
		if cur != nil {
			c.visitMesh(decalAsMesh(*cur), parent)
		}
	case Model:
		c.visitModel(cur, parent)
	case *Model:
		if cur != nil {
			c.visitModel(*cur, parent)
		}
	}
}

func (c *gpubvhCollector) visitMesh(mesh Mesh, parent worldTransform) {
	local := localTransform(mesh.Position, mesh.Rotation)
	if mesh.Spin != (Euler{}) || mesh.Drift != (Vector3{}) {
		var valid bool
		if local, valid = meshTransform(&mesh, c.timeSeconds); !valid {
			return
		}
	}
	world := combineTransforms(parent, local)
	if c.includeHidden || mesh.Visible == nil || *mesh.Visible {
		scale := meshScaleOrUnit(mesh.Scale)
		matIdx := c.internMaterial(mesh.Material)
		c.appendGeometry(mesh.Geometry, worldAffineWithScale(world, scale), matIdx)
	}
	for _, child := range mesh.Children {
		c.visit(child, world)
	}
}

func (c *gpubvhCollector) visitInstancedMesh(mesh InstancedMesh, parent worldTransform) {
	if mesh.ParentNode != "" {
		resolved, ok := c.parents.resolve(mesh.ParentNode)
		if !ok {
			return
		}
		parent = resolved
	}
	count := instanceCount(mesh)
	matIdx := c.internMaterial(mesh.Material)
	tm, ok := Tessellate(mesh.Geometry)
	if !ok {
		return
	}
	for i := 0; i < count; i++ {
		pos := vectorAt(mesh.Positions, i, Vector3{})
		rot := eulerAt(mesh.Rotations, i, Euler{})
		world := combineTransforms(parent, localTransform(pos, rot))
		scale := sanitizedScale(vectorAt(mesh.Scales, i, sceneUnitScale()))
		c.appendTriangleMesh(tm, worldAffineWithScale(world, scale), matIdx)
	}
}

func (c *gpubvhCollector) visitModel(model Model, parent worldTransform) {
	if model.Bounds <= 0 {
		return
	}
	if !c.includeHidden && model.Visible != nil && !*model.Visible {
		return
	}
	world := combineTransforms(parent, localTransform(model.Position, model.Rotation))
	scale := meshScaleOrUnit(model.Scale)
	matIdx := c.internMaterial(model.Material)
	c.appendGeometry(BoxGeometry{Width: model.Bounds, Height: model.Bounds, Depth: model.Bounds}, worldAffineWithScale(world, scale), matIdx)
}

func (c *gpubvhCollector) appendGeometry(geometry Geometry, mat affineMatrix, matIdx uint32) {
	tm, ok := Tessellate(geometry)
	if !ok {
		return
	}
	c.appendTriangleMesh(tm, mat, matIdx)
}

func (c *gpubvhCollector) appendTriangleMesh(tm TriangleMesh, mat affineMatrix, matIdx uint32) {
	triCount := tm.TriangleCount()
	if triCount <= 0 {
		return
	}
	objIdx := c.objectCounter
	c.objectCounter++
	hasNormals := len(tm.Normals) >= 3
	hasUVs := len(tm.UVs) >= 2
	indexed := len(tm.Indices) >= 3

	for t := 0; t < triCount; t++ {
		var i0, i1, i2 int
		if indexed {
			base := t * 3
			if base+2 >= len(tm.Indices) {
				break
			}
			i0, i1, i2 = tm.Indices[base], tm.Indices[base+1], tm.Indices[base+2]
		} else {
			base := t * 3
			i0, i1, i2 = base, base+1, base+2
		}
		p0, ok0 := meshPosAt(tm.Positions, i0)
		p1, ok1 := meshPosAt(tm.Positions, i1)
		p2, ok2 := meshPosAt(tm.Positions, i2)
		if !ok0 || !ok1 || !ok2 {
			continue
		}
		w0 := affinePoint(mat, p0)
		w1 := affinePoint(mat, p1)
		w2 := affinePoint(mat, p2)

		var n0, n1, n2 Vector3
		triHasN := false
		if hasNormals {
			ln0, nok0 := meshPosAt(tm.Normals, i0)
			ln1, nok1 := meshPosAt(tm.Normals, i1)
			ln2, nok2 := meshPosAt(tm.Normals, i2)
			if nok0 && nok1 && nok2 {
				n0 = affineNormal(mat, ln0)
				n1 = affineNormal(mat, ln1)
				n2 = affineNormal(mat, ln2)
				triHasN = true
			}
		}
		var uv0, uv1, uv2 [2]float32
		if hasUVs {
			uv0 = meshUVAt(tm.UVs, i0)
			uv1 = meshUVAt(tm.UVs, i1)
			uv2 = meshUVAt(tm.UVs, i2)
		}
		c.triangles = append(c.triangles, GPUBVHTriangleInput{
			V0:            w0,
			V1:            w1,
			V2:            w2,
			N0:            n0,
			N1:            n1,
			N2:            n2,
			UV0:           uv0,
			UV1:           uv1,
			UV2:           uv2,
			HasNormals:    triHasN,
			MaterialIndex: matIdx,
			ObjectIndex:   objIdx,
		})
	}
}

func meshPosAt(pos []float64, idx int) (Vector3, bool) {
	base := idx * 3
	if idx < 0 || base+2 >= len(pos) {
		return Vector3{}, false
	}
	return Vector3{X: pos[base], Y: pos[base+1], Z: pos[base+2]}, true
}

func meshUVAt(uvs []float64, idx int) [2]float32 {
	base := idx * 2
	if idx < 0 || base+1 >= len(uvs) {
		return [2]float32{}
	}
	return [2]float32{float32(uvs[base]), float32(uvs[base+1])}
}

func (c *gpubvhCollector) internMaterial(mat Material) uint32 {
	packed := packMaterialToGPU(mat)
	key := materialKey(packed)
	if idx, ok := c.matIndexByKey[key]; ok {
		return idx
	}
	idx := uint32(len(c.materials))
	c.materials = append(c.materials, packed)
	c.matIndexByKey[key] = idx
	return idx
}

func defaultGPUBVHMaterial() GPUBVHMaterial {
	return GPUBVHMaterial{
		BaseColorOpacity:      [4]float32{0.8, 0.8, 0.8, 1.0},
		PBRParams:             [4]float32{0.5, 0.0, 1.5, 0.0},
		EmissiveColorStrength: [4]float32{0, 0, 0, 0},
		CoatSheen:             [4]float32{0, 0, 0, 0.5},
		SheenColorAniso:       [4]float32{0, 0, 0, 0},
		ExtraLobes:            [4]float32{0, 1.3, 400.0, 1.0},
	}
}

func packMaterialToGPU(mat Material) GPUBVHMaterial {
	out := defaultGPUBVHMaterial()
	if mat == nil {
		return out
	}
	switch m := mat.(type) {
	case StandardMaterial:
		return packStandardMaterialToGPU(m)
	case *StandardMaterial:
		if m != nil {
			return packStandardMaterialToGPU(*m)
		}
	case CustomMaterial:
		return packStandardMaterialToGPU(m.StandardMaterial)
	case *CustomMaterial:
		if m != nil {
			return packStandardMaterialToGPU(m.StandardMaterial)
		}
	case FlatMaterial:
		return packStyleMaterialToGPU(MaterialStyle(m), 1.0, 0.0, 0.0)
	case MatteMaterial:
		return packStyleMaterialToGPU(MaterialStyle(m), 0.92, 0.0, 0.0)
	case GlassMaterial:
		return packStyleMaterialToGPU(MaterialStyle(m), 0.06, 0.0, 0.95)
	case GhostMaterial:
		out = packStyleMaterialToGPU(MaterialStyle(m), 0.4, 0.0, 0.0)
		if m.Opacity == nil {
			out.BaseColorOpacity[3] = 0.35
		}
		return out
	case GlowMaterial:
		out = packStyleMaterialToGPU(MaterialStyle(m), 0.35, 0.0, 0.0)
		if out.EmissiveColorStrength[3] == 0 {
			out.EmissiveColorStrength = [4]float32{
				out.BaseColorOpacity[0], out.BaseColorOpacity[1], out.BaseColorOpacity[2], 1.5,
			}
		}
		return out
	}
	return out
}

func packStyleMaterialToGPU(s MaterialStyle, roughness, metalness, transmission float32) GPUBVHMaterial {
	out := defaultGPUBVHMaterial()
	r, g, b := parseLinearColor(s.Color, [3]float32{0.8, 0.8, 0.8})
	opacity := float32(1.0)
	if s.Opacity != nil {
		opacity = clampFloat32(float32(*s.Opacity), 0, 1)
	}
	out.BaseColorOpacity = [4]float32{r, g, b, opacity}
	out.PBRParams = [4]float32{roughness, metalness, 1.5, transmission}
	if s.Emissive != nil && *s.Emissive > 0 {
		e := float32(*s.Emissive)
		out.EmissiveColorStrength = [4]float32{r, g, b, e}
	}
	return out
}

func packStandardMaterialToGPU(m StandardMaterial) GPUBVHMaterial {
	out := defaultGPUBVHMaterial()
	r, g, b := parseLinearColor(m.Color, [3]float32{0.8, 0.8, 0.8})
	opacity := float32(1.0)
	if m.Opacity != nil {
		opacity = clampFloat32(float32(*m.Opacity), 0, 1)
	}
	out.BaseColorOpacity = [4]float32{r, g, b, opacity}

	rough := clampFloat32(float32(m.Roughness), 0.04, 1.0)
	if m.Roughness == 0 {
		rough = 0.5
	}
	metal := clampFloat32(float32(m.Metalness), 0.0, 1.0)
	ior := float32(1.5)
	if m.IOR != nil && *m.IOR >= 1.0 {
		ior = float32(*m.IOR)
	}
	trans := clampFloat32(float32(m.Transmission), 0.0, 1.0)
	out.PBRParams = [4]float32{rough, metal, ior, trans}

	emStrength := clampFloat32(float32(m.Emissive), 0.0, 1000.0)
	if m.EmissiveColor != nil {
		er := float32(upperOf(0, m.EmissiveColor[0]))
		eg := float32(upperOf(0, m.EmissiveColor[1]))
		eb := float32(upperOf(0, m.EmissiveColor[2]))
		if emStrength == 0 && (er > 0 || eg > 0 || eb > 0) {
			emStrength = 1.0
		}
		out.EmissiveColorStrength = [4]float32{er, eg, eb, emStrength}
	} else if emStrength > 0 {
		out.EmissiveColorStrength = [4]float32{r, g, b, emStrength}
	}

	coat := clampFloat32(float32(m.Clearcoat), 0.0, 1.0)
	coatRough := clampFloat32(float32(m.ClearcoatRoughness), 0.04, 1.0)
	sheen := clampFloat32(float32(m.Sheen), 0.0, 1.0)
	sheenRough := float32(0.5)
	if m.SheenRoughness != nil {
		sheenRough = clampFloat32(float32(*m.SheenRoughness), 0.07, 1.0)
	}
	out.CoatSheen = [4]float32{coat, coatRough, sheen, sheenRough}

	sheenCol := [3]float32{0, 0, 0}
	if m.SheenColor != nil {
		scale := sheen
		if scale == 0 {
			scale = 1.0
		}
		sheenCol = [3]float32{
			float32(float64(upperOf(0, m.SheenColor[0])) * float64(scale)),
			float32(float64(upperOf(0, m.SheenColor[1])) * float64(scale)),
			float32(float64(upperOf(0, m.SheenColor[2])) * float64(scale)),
		}
	} else if sheen > 0 {
		sheenCol = [3]float32{sheen, sheen, sheen}
	}
	aniso := clampFloat32(float32(m.Anisotropy), -1.0, 1.0)
	out.SheenColorAniso = [4]float32{sheenCol[0], sheenCol[1], sheenCol[2], aniso}

	iri := clampFloat32(float32(m.Iridescence), 0.0, 1.0)
	iriIOR := float32(1.3)
	if m.IridescenceIOR != nil && *m.IridescenceIOR >= 1.0 {
		iriIOR = float32(*m.IridescenceIOR)
	}
	iriMax := float32(400.0)
	if m.IridescenceThicknessMax != nil && *m.IridescenceThicknessMax >= 0 {
		iriMax = float32(*m.IridescenceThicknessMax)
	}
	specInt := float32(1.0)
	if m.SpecularIntensity != nil {
		specInt = clampFloat32(float32(*m.SpecularIntensity), 0.0, 2.0)
	}
	out.ExtraLobes = [4]float32{iri, iriIOR, iriMax, specInt}
	return out
}

func parseLinearColor(raw string, fallback [3]float32) (float32, float32, float32) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return fallback[0], fallback[1], fallback[2]
	}
	rgb, ok := crowdHexRGB(s)
	if !ok {
		return fallback[0], fallback[1], fallback[2]
	}
	return srgbByteToLinear(rgb[0]), srgbByteToLinear(rgb[1]), srgbByteToLinear(rgb[2])
}

func srgbByteToLinear(b byte) float32 {
	c := float64(b) / 255.0
	if c <= 0.04045 {
		return float32(c / 12.92)
	}
	return float32(det.Pow((c+0.055)/1.055, 2.4))
}

func clampFloat32(v, lo, hi float32) float32 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func materialKey(m GPUBVHMaterial) string {
	var b strings.Builder
	b.Grow(192)
	writeF := func(v float32) {
		b.WriteString(strconv.FormatUint(uint64(math.Float32bits(v)), 16))
		b.WriteByte(',')
	}
	for _, v := range m.BaseColorOpacity {
		writeF(v)
	}
	for _, v := range m.PBRParams {
		writeF(v)
	}
	for _, v := range m.EmissiveColorStrength {
		writeF(v)
	}
	for _, v := range m.CoatSheen {
		writeF(v)
	}
	for _, v := range m.SheenColorAniso {
		writeF(v)
	}
	for _, v := range m.ExtraLobes {
		writeF(v)
	}
	return b.String()
}

func normalizeOrFallback(v, fallback Vector3) Vector3 {
	n := normalizeVector(v)
	if n == (Vector3{}) {
		return fallback
	}
	return n
}

func vec3f32(v Vector3) [3]float32 {
	return [3]float32{float32(v.X), float32(v.Y), float32(v.Z)}
}

func align16(n int) int {
	return (n + 15) &^ 15
}

func putFloat32(dst []byte, v float32) {
	binary.LittleEndian.PutUint32(dst, math.Float32bits(v))
}

func getFloat32(src []byte) float32 {
	return math.Float32frombits(binary.LittleEndian.Uint32(src))
}

func writeNodeAt(buf []byte, off int, n GPUBVHNode) {
	putFloat32(buf[off+0:off+4], n.Min[0])
	putFloat32(buf[off+4:off+8], n.Min[1])
	putFloat32(buf[off+8:off+12], n.Min[2])
	binary.LittleEndian.PutUint32(buf[off+12:off+16], n.Meta0)
	putFloat32(buf[off+16:off+20], n.Max[0])
	putFloat32(buf[off+20:off+24], n.Max[1])
	putFloat32(buf[off+24:off+28], n.Max[2])
	binary.LittleEndian.PutUint32(buf[off+28:off+32], n.Meta1)
}

func readNodeAt(buf []byte, off int) GPUBVHNode {
	return GPUBVHNode{
		Min:   [3]float32{getFloat32(buf[off+0 : off+4]), getFloat32(buf[off+4 : off+8]), getFloat32(buf[off+8 : off+12])},
		Meta0: binary.LittleEndian.Uint32(buf[off+12 : off+16]),
		Max:   [3]float32{getFloat32(buf[off+16 : off+20]), getFloat32(buf[off+20 : off+24]), getFloat32(buf[off+24 : off+28])},
		Meta1: binary.LittleEndian.Uint32(buf[off+28 : off+32]),
	}
}

func writeTriangleAt(buf []byte, off int, t GPUBVHTriangle) {
	putFloat32(buf[off+0:off+4], t.V0[0])
	putFloat32(buf[off+4:off+8], t.V0[1])
	putFloat32(buf[off+8:off+12], t.V0[2])
	binary.LittleEndian.PutUint32(buf[off+12:off+16], t.MaterialIndex)
	putFloat32(buf[off+16:off+20], t.E1[0])
	putFloat32(buf[off+20:off+24], t.E1[1])
	putFloat32(buf[off+24:off+28], t.E1[2])
	binary.LittleEndian.PutUint32(buf[off+28:off+32], t.ObjectIndex)
	putFloat32(buf[off+32:off+36], t.E2[0])
	putFloat32(buf[off+36:off+40], t.E2[1])
	putFloat32(buf[off+40:off+44], t.E2[2])
	binary.LittleEndian.PutUint32(buf[off+44:off+48], t.Flags)
}

func readTriangleAt(buf []byte, off int) GPUBVHTriangle {
	return GPUBVHTriangle{
		V0:            [3]float32{getFloat32(buf[off+0 : off+4]), getFloat32(buf[off+4 : off+8]), getFloat32(buf[off+8 : off+12])},
		MaterialIndex: binary.LittleEndian.Uint32(buf[off+12 : off+16]),
		E1:            [3]float32{getFloat32(buf[off+16 : off+20]), getFloat32(buf[off+20 : off+24]), getFloat32(buf[off+24 : off+28])},
		ObjectIndex:   binary.LittleEndian.Uint32(buf[off+28 : off+32]),
		E2:            [3]float32{getFloat32(buf[off+32 : off+36]), getFloat32(buf[off+36 : off+40]), getFloat32(buf[off+40 : off+44])},
		Flags:         binary.LittleEndian.Uint32(buf[off+44 : off+48]),
	}
}

func writeShadingAt(buf []byte, off int, s GPUBVHTriangleShading) {
	putFloat32(buf[off+0:off+4], s.N0[0])
	putFloat32(buf[off+4:off+8], s.N0[1])
	putFloat32(buf[off+8:off+12], s.N0[2])
	putFloat32(buf[off+12:off+16], s.U0)
	putFloat32(buf[off+16:off+20], s.N1[0])
	putFloat32(buf[off+20:off+24], s.N1[1])
	putFloat32(buf[off+24:off+28], s.N1[2])
	putFloat32(buf[off+28:off+32], s.V0)
	putFloat32(buf[off+32:off+36], s.N2[0])
	putFloat32(buf[off+36:off+40], s.N2[1])
	putFloat32(buf[off+40:off+44], s.N2[2])
	putFloat32(buf[off+44:off+48], s.U1)
	putFloat32(buf[off+48:off+52], s.V1)
	putFloat32(buf[off+52:off+56], s.U2)
	putFloat32(buf[off+56:off+60], s.V2)
	putFloat32(buf[off+60:off+64], s.Area)
}

func readShadingAt(buf []byte, off int) GPUBVHTriangleShading {
	return GPUBVHTriangleShading{
		N0:   [3]float32{getFloat32(buf[off+0 : off+4]), getFloat32(buf[off+4 : off+8]), getFloat32(buf[off+8 : off+12])},
		U0:   getFloat32(buf[off+12 : off+16]),
		N1:   [3]float32{getFloat32(buf[off+16 : off+20]), getFloat32(buf[off+20 : off+24]), getFloat32(buf[off+24 : off+28])},
		V0:   getFloat32(buf[off+28 : off+32]),
		N2:   [3]float32{getFloat32(buf[off+32 : off+36]), getFloat32(buf[off+36 : off+40]), getFloat32(buf[off+40 : off+44])},
		U1:   getFloat32(buf[off+44 : off+48]),
		V1:   getFloat32(buf[off+48 : off+52]),
		U2:   getFloat32(buf[off+52 : off+56]),
		V2:   getFloat32(buf[off+56 : off+60]),
		Area: getFloat32(buf[off+60 : off+64]),
	}
}

func writeMaterialAt(buf []byte, off int, m GPUBVHMaterial) {
	writeVec4 := func(base int, v [4]float32) {
		putFloat32(buf[base+0:base+4], v[0])
		putFloat32(buf[base+4:base+8], v[1])
		putFloat32(buf[base+8:base+12], v[2])
		putFloat32(buf[base+12:base+16], v[3])
	}
	writeVec4(off+0, m.BaseColorOpacity)
	writeVec4(off+16, m.PBRParams)
	writeVec4(off+32, m.EmissiveColorStrength)
	writeVec4(off+48, m.CoatSheen)
	writeVec4(off+64, m.SheenColorAniso)
	writeVec4(off+80, m.ExtraLobes)
}

func readMaterialAt(buf []byte, off int) GPUBVHMaterial {
	readVec4 := func(base int) [4]float32 {
		return [4]float32{
			getFloat32(buf[base+0 : base+4]),
			getFloat32(buf[base+4 : base+8]),
			getFloat32(buf[base+8 : base+12]),
			getFloat32(buf[base+12 : base+16]),
		}
	}
	return GPUBVHMaterial{
		BaseColorOpacity:      readVec4(off + 0),
		PBRParams:             readVec4(off + 16),
		EmissiveColorStrength: readVec4(off + 32),
		CoatSheen:             readVec4(off + 48),
		SheenColorAniso:       readVec4(off + 64),
		ExtraLobes:            readVec4(off + 80),
	}
}

func (p *GPUBVHPack) computeDigest() uint64 {
	const (
		offsetBasis uint64 = 14695981039346656037
		prime       uint64 = 1099511628211
	)
	h := offsetBasis
	mixBytes := func(b []byte) {
		for _, c := range b {
			h ^= uint64(c)
			h *= prime
		}
	}
	var scratch [GPUBVHMaterialStrideBytes]byte
	for _, n := range p.Nodes {
		writeNodeAt(scratch[:], 0, n)
		mixBytes(scratch[:GPUBVHNodeStrideBytes])
	}
	idxAlign := align16(len(p.TriIndices) * 4)
	if idxAlign > 0 {
		idxBuf := p.TriIndexBufferBytes()
		mixBytes(idxBuf)
	}
	for _, t := range p.Triangles {
		writeTriangleAt(scratch[:], 0, t)
		mixBytes(scratch[:GPUBVHTriangleStrideBytes])
	}
	for _, s := range p.Shading {
		writeShadingAt(scratch[:], 0, s)
		mixBytes(scratch[:GPUBVHShadingStrideBytes])
	}
	for _, m := range p.Materials {
		writeMaterialAt(scratch[:], 0, m)
		mixBytes(scratch[:GPUBVHMaterialStrideBytes])
	}
	return h
}

func fnv1a64(data []byte) uint64 {
	const (
		offsetBasis uint64 = 14695981039346656037
		prime       uint64 = 1099511628211
	)
	h := offsetBasis
	for _, c := range data {
		h ^= uint64(c)
		h *= prime
	}
	return h
}
