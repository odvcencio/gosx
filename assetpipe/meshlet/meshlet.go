// Package meshlet builds deterministic 64-vertex / 124-triangle GPU meshlets,
// bounding sphere and backface-cull normal cones, packed GPU buffers, and
// hierarchical LOD cluster DAGs for GPU-driven rendering.
package meshlet

import (
	"encoding/binary"
	"fmt"
	"math"
	"sort"
)

const (
	// MaxVertices is the hardware-friendly vertex cap per meshlet.
	MaxVertices = 64
	// MaxTriangles is the hardware-friendly triangle cap per meshlet (124*3 = 372 indices).
	MaxTriangles = 124
	// GPUMeshletStrideBytes is the byte size of one packed GPUMeshletDesc record (48 bytes).
	GPUMeshletStrideBytes = 48
	// GPUVertexStrideBytes is the byte size of one packed GPUVertex record (32 bytes).
	GPUVertexStrideBytes = 32
)

// Mesh is an indexed triangle mesh input to meshlet clustering.
type Mesh struct {
	Positions  []float32 // 3 floats per vertex
	Normals    []float32 // optional, 3 floats per vertex; in a hierarchy, zeros light each triangle on its own
	UVs        []float32 // optional, 2 floats per vertex
	Tangents   []float32 // optional, 4 floats per vertex
	Indices    []uint32  // 3 indices per triangle
	MaterialID uint32
	Materials  []uint32 // optional, the material of each triangle; MaterialID counts without it
}

// VertexCount returns the number of vertices in m.
func (m Mesh) VertexCount() int { return len(m.Positions) / 3 }

// TriangleCount returns the number of triangles in m.
func (m Mesh) TriangleCount() int { return len(m.Indices) / 3 }

// Options configures meshlet partitioning.
type Options struct {
	MaxVertices  int     // defaults to MaxVertices (64), clamped to [3, 64]
	MaxTriangles int     // defaults to MaxTriangles (124), clamped to [1, 124]
	ConeWeight   float32 // weight for normal-cone compactness during clustering (0..1)
}

func (o Options) normalized() Options {
	out := o
	if out.MaxVertices <= 0 || out.MaxVertices > MaxVertices {
		out.MaxVertices = MaxVertices
	}
	if out.MaxVertices < 3 {
		out.MaxVertices = 3
	}
	if out.MaxTriangles <= 0 || out.MaxTriangles > MaxTriangles {
		out.MaxTriangles = MaxTriangles
	}
	if out.ConeWeight < 0 {
		out.ConeWeight = 0
	} else if out.ConeWeight > 1 {
		out.ConeWeight = 1
	}
	return out
}

// Bounds stores a cluster bounding sphere and AABB.
type Bounds struct {
	Center  [3]float32
	Radius  float32
	AABBMin [3]float32
	AABBMax [3]float32
}

// CullCone stores backface cone-culling metadata for a meshlet.
// A cluster is guaranteed backfacing from eye E if dot(normalize(Center - E), Axis) >= Cutoff
// (using the meshlet center when Apex is omitted, or exact Apex test).
type CullCone struct {
	Apex       [3]float32
	Axis       [3]float32
	Cutoff     float32 // sin(halfAngle); >= 1.0 means degenerate (never cull)
	AxisI8     [4]int8 // quantized [nx, ny, nz, cutoffI8] for GPU MeshletDesc
	Degenerate bool
}

// Meshlet is a single bounded cluster of <= 64 vertices and <= 124 triangles.
type Meshlet struct {
	ID            uint32
	Vertices      []uint32 // global vertex indices into Mesh
	Indices       []uint8  // local vertex indices [0..len(Vertices)-1], length 3*TriangleCount
	VertexOffset  uint32   // offset in global MeshletVertices table
	VertexCount   uint32
	IndexOffset   uint32 // offset in global local-index stream (in uint32 indices when expanded, or uint8)
	TriangleCount uint32
	Bounds        Bounds
	Cone          CullCone
	MaterialID    uint32
	LODError      float32
	ParentError   float32
	Level         uint32
}

// Result holds all meshlets built from a Mesh.
type Result struct {
	Meshlets       []Meshlet
	TotalVertices  int
	TotalTriangles int
}

// PackedGPUBuffers holds little-endian binary buffers matching client/runtime/scene3d/gpu-scene-wgpu.ts.
type PackedGPUBuffers struct {
	VertexPool    []byte // GPUVertexStrideBytes (32B) per global vertex
	IndexPool     []byte // uint32 global vertex indices (3 * totalTris * 4B)
	MeshletDescs  []byte // GPUMeshletStrideBytes (48B) per meshlet
	VertexCount   uint32
	IndexCount    uint32
	MeshletCount  uint32
	TriangleCount uint32
}

// Build partitions mesh into deterministic 64-vertex / 124-triangle meshlets
// with bounding spheres and backface-cull normal cones. A meshlet has one
// material.
func Build(mesh Mesh, opts Options) (Result, error) {
	if len(mesh.Positions)%3 != 0 {
		return Result{}, fmt.Errorf("meshlet: positions length %d is not a multiple of 3", len(mesh.Positions))
	}
	if len(mesh.Indices)%3 != 0 {
		return Result{}, fmt.Errorf("meshlet: indices length %d is not a multiple of 3", len(mesh.Indices))
	}
	vCount := mesh.VertexCount()
	tCount := mesh.TriangleCount()
	if tCount == 0 || vCount == 0 {
		return Result{}, nil
	}
	for i, idx := range mesh.Indices {
		if uint64(idx) >= uint64(vCount) {
			return Result{}, fmt.Errorf("meshlet: index[%d]=%d out of range [0,%d)", i, idx, vCount)
		}
	}

	if len(mesh.Materials) > 0 && len(mesh.Materials) != tCount {
		return Result{}, fmt.Errorf("meshlet: %d materials for %d triangles", len(mesh.Materials), tCount)
	}

	o := opts.normalized()

	// Precompute triangle centroids, bounding AABBs, normals, and Morton codes for deterministic spatial seeding.
	type triInfo struct {
		cx, cy, cz float64
		nx, ny, nz float64
		morton     uint32
		origIndex  int
	}
	tris := make([]triInfo, tCount)
	minX, minY, minZ := math.Inf(1), math.Inf(1), math.Inf(1)
	maxX, maxY, maxZ := math.Inf(-1), math.Inf(-1), math.Inf(-1)

	for t := 0; t < tCount; t++ {
		i0, i1, i2 := mesh.Indices[t*3+0], mesh.Indices[t*3+1], mesh.Indices[t*3+2]
		ax, ay, az := float64(mesh.Positions[i0*3+0]), float64(mesh.Positions[i0*3+1]), float64(mesh.Positions[i0*3+2])
		bx, by, bz := float64(mesh.Positions[i1*3+0]), float64(mesh.Positions[i1*3+1]), float64(mesh.Positions[i1*3+2])
		cx, cy, cz := float64(mesh.Positions[i2*3+0]), float64(mesh.Positions[i2*3+1]), float64(mesh.Positions[i2*3+2])

		mx, my, mz := (ax+bx+cx)/3.0, (ay+by+cy)/3.0, (az+bz+cz)/3.0
		if mx < minX {
			minX = mx
		}
		if my < minY {
			minY = my
		}
		if mz < minZ {
			minZ = mz
		}
		if mx > maxX {
			maxX = mx
		}
		if my > maxY {
			maxY = my
		}
		if mz > maxZ {
			maxZ = mz
		}

		ux, uy, uz := bx-ax, by-ay, bz-az
		vx, vy, vz := cx-ax, cy-ay, cz-az
		nx := uy*vz - uz*vy
		ny := uz*vx - ux*vz
		nz := ux*vy - uy*vx
		nLen := math.Sqrt(nx*nx + ny*ny + nz*nz)
		if nLen > 1e-12 {
			nx /= nLen
			ny /= nLen
			nz /= nLen
		} else {
			nx, ny, nz = 0, 0, 0
		}
		tris[t] = triInfo{
			cx: mx, cy: my, cz: mz,
			nx: nx, ny: ny, nz: nz,
			origIndex: t,
		}
	}

	extX := math.Max(maxX-minX, 1e-6)
	extY := math.Max(maxY-minY, 1e-6)
	extZ := math.Max(maxZ-minZ, 1e-6)
	seedOrder := make([]int, tCount)
	for t := 0; t < tCount; t++ {
		nx := clamp01((tris[t].cx - minX) / extX)
		ny := clamp01((tris[t].cy - minY) / extY)
		nz := clamp01((tris[t].cz - minZ) / extZ)
		tris[t].morton = morton3D(uint32(nx*1023.0), uint32(ny*1023.0), uint32(nz*1023.0))
		seedOrder[t] = t
	}
	sort.Slice(seedOrder, func(i, j int) bool {
		ti, tj := seedOrder[i], seedOrder[j]
		if a, b := mesh.material(ti), mesh.material(tj); a != b {
			return a < b
		}
		if tris[ti].morton != tris[tj].morton {
			return tris[ti].morton < tris[tj].morton
		}
		return ti < tj
	})

	// Build deterministic CSR vertex -> triangle adjacency.
	offsets := make([]int32, vCount+1)
	for _, idx := range mesh.Indices {
		offsets[idx+1]++
	}
	for i := 1; i <= vCount; i++ {
		offsets[i] += offsets[i-1]
	}
	adjTris := make([]int32, tCount*3)
	fill := make([]int32, vCount)
	for t := 0; t < tCount; t++ {
		for k := 0; k < 3; k++ {
			v := mesh.Indices[t*3+k]
			adjTris[offsets[v]+fill[v]] = int32(t)
			fill[v]++
		}
	}
	// Ensure each vertex's adjacency list is strictly sorted by triangle index.
	for v := 0; v < vCount; v++ {
		seg := adjTris[offsets[v]:offsets[v+1]]
		if len(seg) > 1 {
			sort.Slice(seg, func(i, j int) bool { return seg[i] < seg[j] })
		}
	}

	emitted := make([]bool, tCount)
	usedStamp := make([]int32, vCount)
	localIndex := make([]int32, vCount)
	candStamp := make([]int32, tCount)
	var currentStamp int32 = 1
	var candRound int32 = 1

	var meshlets []Meshlet
	var totalVerts int
	var totalTris int
	seedCursor := 0

	nextSeed := func() int {
		for seedCursor < tCount {
			t := seedOrder[seedCursor]
			seedCursor++
			if !emitted[t] {
				return t
			}
		}
		return -1
	}

	localVerts := make([]uint32, 0, o.MaxVertices)
	localIndices := make([]uint8, 0, o.MaxTriangles*3)
	clusterTris := make([]int, 0, o.MaxTriangles)
	candidates := make([]int, 0, 256)

	for {
		seed := nextSeed()
		if seed < 0 {
			break
		}

		currentStamp++
		localVerts = localVerts[:0]
		localIndices = localIndices[:0]
		clusterTris = clusterTris[:0]

		addTri := func(t int) {
			emitted[t] = true
			clusterTris = append(clusterTris, t)
			for k := 0; k < 3; k++ {
				v := mesh.Indices[t*3+k]
				if usedStamp[v] != currentStamp {
					usedStamp[v] = currentStamp
					localIndex[v] = int32(len(localVerts))
					localVerts = append(localVerts, v)
				}
				localIndices = append(localIndices, uint8(localIndex[v]))
			}
		}

		addTri(seed)
		sumCX, sumCY, sumCZ := tris[seed].cx, tris[seed].cy, tris[seed].cz
		sumNX, sumNY, sumNZ := tris[seed].nx, tris[seed].ny, tris[seed].nz

		for len(clusterTris) < o.MaxTriangles {
			candRound++
			candidates = candidates[:0]
			for _, v := range localVerts {
				for _, nt := range adjTris[offsets[v]:offsets[v+1]] {
					t := int(nt)
					if emitted[t] || candStamp[t] == candRound || mesh.material(t) != mesh.material(seed) {
						continue
					}
					candStamp[t] = candRound
					candidates = append(candidates, t)
				}
			}

			invCount := 1.0 / float64(len(clusterTris))
			mcx, mcy, mcz := sumCX*invCount, sumCY*invCount, sumCZ*invCount
			conePenaltyFor := func(t int) float64 {
				if o.ConeWeight == 0 {
					return 0
				}
				axisX, axisY, axisZ := sumNX+tris[t].nx, sumNY+tris[t].ny, sumNZ+tris[t].nz
				axisLen := math.Sqrt(axisX*axisX + axisY*axisY + axisZ*axisZ)
				if axisLen <= 1e-12 {
					return float64(o.ConeWeight) * 2.0
				}
				axisX, axisY, axisZ = axisX/axisLen, axisY/axisLen, axisZ/axisLen
				minDot := 1.0
				for _, clusterTri := range clusterTris {
					n := tris[clusterTri]
					if n.nx == 0 && n.ny == 0 && n.nz == 0 {
						continue
					}
					dot := axisX*n.nx + axisY*n.ny + axisZ*n.nz
					if dot < minDot {
						minDot = dot
					}
				}
				if tris[t].nx != 0 || tris[t].ny != 0 || tris[t].nz != 0 {
					dot := axisX*tris[t].nx + axisY*tris[t].ny + axisZ*tris[t].nz
					if dot < minDot {
						minDot = dot
					}
				}
				// Penalize the worst normal in the prospective cone, not its average.
				return float64(o.ConeWeight) * (1.0 - minDot)
			}

			bestTri := -1
			bestScore := math.Inf(1)
			bestNewVerts := 4

			for _, t := range candidates {
				newVerts := 0
				for k := 0; k < 3; k++ {
					v := mesh.Indices[t*3+k]
					if usedStamp[v] != currentStamp {
						newVerts++
					}
				}
				if len(localVerts)+newVerts > o.MaxVertices {
					continue
				}
				dx := tris[t].cx - mcx
				dy := tris[t].cy - mcy
				dz := tris[t].cz - mcz
				dist2 := dx*dx + dy*dy + dz*dz
				// Prefer sharing more existing vertices first, then spatial closeness + conservative cone fit.
				conePenalty := conePenaltyFor(t) * (dist2 + 1.0)
				score := float64(newVerts)*1e6 + dist2 + conePenalty
				if score < bestScore || (score == bestScore && t < bestTri) {
					bestScore = score
					bestTri = t
					bestNewVerts = newVerts
				}
			}
			_ = bestNewVerts

			// If no 1-ring boundary triangle fits, try nearest remaining Morton-window unemitted triangle
			// only if the meshlet is small (< MaxTriangles/2), else close the tight meshlet.
			if bestTri < 0 && len(clusterTris) < o.MaxTriangles/2 && len(localVerts)+3 <= o.MaxVertices {
				scanned := 0
				for idx := seedCursor; idx < tCount && scanned < 128; idx++ {
					t := seedOrder[idx]
					if mesh.material(t) != mesh.material(seed) {
						break
					}
					if emitted[t] {
						continue
					}
					scanned++
					newVerts := 0
					for k := 0; k < 3; k++ {
						v := mesh.Indices[t*3+k]
						if usedStamp[v] != currentStamp {
							newVerts++
						}
					}
					if len(localVerts)+newVerts > o.MaxVertices {
						continue
					}
					dx := tris[t].cx - mcx
					dy := tris[t].cy - mcy
					dz := tris[t].cz - mcz
					d2 := dx*dx + dy*dy + dz*dz
					score := float64(newVerts)*1e6 + d2 + conePenaltyFor(t)*(d2+1.0)
					if score < bestScore || (score == bestScore && t < bestTri) {
						bestScore = score
						bestTri = t
					}
				}
			}

			if bestTri < 0 {
				break
			}

			addTri(bestTri)
			sumCX += tris[bestTri].cx
			sumCY += tris[bestTri].cy
			sumCZ += tris[bestTri].cz
			sumNX += tris[bestTri].nx
			sumNY += tris[bestTri].ny
			sumNZ += tris[bestTri].nz
		}

		vertsCopy := make([]uint32, len(localVerts))
		copy(vertsCopy, localVerts)
		indicesCopy := make([]uint8, len(localIndices))
		copy(indicesCopy, localIndices)

		bounds := computeMeshletBounds(mesh.Positions, vertsCopy)
		cone := computeMeshletCone(mesh.Positions, vertsCopy, indicesCopy, bounds.Center)

		m := Meshlet{
			ID:            uint32(len(meshlets)),
			Vertices:      vertsCopy,
			Indices:       indicesCopy,
			VertexOffset:  uint32(totalVerts),
			VertexCount:   uint32(len(vertsCopy)),
			IndexOffset:   uint32(totalTris * 3),
			TriangleCount: uint32(len(clusterTris)),
			Bounds:        bounds,
			Cone:          cone,
			MaterialID:    mesh.material(seed),
			LODError:      0,
			ParentError:   math.MaxFloat32,
			Level:         0,
		}
		meshlets = append(meshlets, m)
		totalVerts += len(vertsCopy)
		totalTris += len(clusterTris)
	}

	return Result{
		Meshlets:       meshlets,
		TotalVertices:  totalVerts,
		TotalTriangles: totalTris,
	}, nil
}

// PackGPUBuffers encodes mesh vertex attributes and meshlet descriptors into the
// 32B vertex / uint32 index / 48B meshlet layout consumed by gpu-scene-wgpu.ts & visbuffer-wgpu.ts.
func PackGPUBuffers(mesh Mesh, meshlets []Meshlet) PackedGPUBuffers {
	vCount := mesh.VertexCount()
	normals := mesh.Normals
	if len(normals) < vCount*3 {
		normals = computeSmoothNormals(mesh.Positions, mesh.Indices, vCount)
	}

	vertexPool := make([]byte, vCount*GPUVertexStrideBytes)
	for v := 0; v < vCount; v++ {
		off := v * GPUVertexStrideBytes
		binary.LittleEndian.PutUint32(vertexPool[off+0:], math.Float32bits(mesh.Positions[v*3+0]))
		binary.LittleEndian.PutUint32(vertexPool[off+4:], math.Float32bits(mesh.Positions[v*3+1]))
		binary.LittleEndian.PutUint32(vertexPool[off+8:], math.Float32bits(mesh.Positions[v*3+2]))

		nx, ny, nz := normals[v*3+0], normals[v*3+1], normals[v*3+2]
		binary.LittleEndian.PutUint32(vertexPool[off+12:], packOctNormalU32(nx, ny, nz))

		var u, tv float32
		if len(mesh.UVs) >= (v+1)*2 {
			u, tv = mesh.UVs[v*2+0], mesh.UVs[v*2+1]
		}
		binary.LittleEndian.PutUint32(vertexPool[off+16:], packHalf2x16(u, tv))

		tx, ty, tz, tw := float32(1), float32(0), float32(0), float32(1)
		if len(mesh.Tangents) >= (v+1)*4 {
			tx, ty, tz, tw = mesh.Tangents[v*4+0], mesh.Tangents[v*4+1], mesh.Tangents[v*4+2], mesh.Tangents[v*4+3]
		}
		binary.LittleEndian.PutUint32(vertexPool[off+20:], packSnorm4x8(tx, ty, tz, tw))
		binary.LittleEndian.PutUint32(vertexPool[off+24:], 0xffffffff) // RGBA8 white vertex color
		binary.LittleEndian.PutUint32(vertexPool[off+28:], mesh.MaterialID)
	}

	totalTris := 0
	for _, m := range meshlets {
		totalTris += int(m.TriangleCount)
	}
	indexPool := make([]byte, totalTris*3*4)
	meshletDescs := make([]byte, len(meshlets)*GPUMeshletStrideBytes)

	idxWrite := 0
	for mi, m := range meshlets {
		firstIndex := uint32(idxWrite)
		for _, loc := range m.Indices {
			globalIdx := m.Vertices[loc]
			binary.LittleEndian.PutUint32(indexPool[idxWrite*4:], globalIdx)
			idxWrite++
		}

		off := mi * GPUMeshletStrideBytes
		binary.LittleEndian.PutUint32(meshletDescs[off+0:], math.Float32bits(m.Bounds.Center[0]))
		binary.LittleEndian.PutUint32(meshletDescs[off+4:], math.Float32bits(m.Bounds.Center[1]))
		binary.LittleEndian.PutUint32(meshletDescs[off+8:], math.Float32bits(m.Bounds.Center[2]))
		binary.LittleEndian.PutUint32(meshletDescs[off+12:], math.Float32bits(m.Bounds.Radius))

		conePacked := uint32(uint8(m.Cone.AxisI8[0])) |
			(uint32(uint8(m.Cone.AxisI8[1])) << 8) |
			(uint32(uint8(m.Cone.AxisI8[2])) << 16) |
			(uint32(uint8(m.Cone.AxisI8[3])) << 24)
		binary.LittleEndian.PutUint32(meshletDescs[off+16:], conePacked)
		binary.LittleEndian.PutUint32(meshletDescs[off+20:], m.VertexOffset)
		binary.LittleEndian.PutUint32(meshletDescs[off+24:], firstIndex)
		counts := ((m.VertexCount & 0xffff) << 16) | (m.TriangleCount & 0xffff)
		binary.LittleEndian.PutUint32(meshletDescs[off+28:], counts)

		binary.LittleEndian.PutUint32(meshletDescs[off+32:], math.Float32bits(m.LODError))
		binary.LittleEndian.PutUint32(meshletDescs[off+36:], math.Float32bits(m.ParentError))
		binary.LittleEndian.PutUint32(meshletDescs[off+40:], m.MaterialID)
		binary.LittleEndian.PutUint32(meshletDescs[off+44:], m.Level)
	}

	return PackedGPUBuffers{
		VertexPool:    vertexPool,
		IndexPool:     indexPool,
		MeshletDescs:  meshletDescs,
		VertexCount:   uint32(vCount),
		IndexCount:    uint32(idxWrite),
		MeshletCount:  uint32(len(meshlets)),
		TriangleCount: uint32(totalTris),
	}
}

func computeMeshletBounds(positions []float32, verts []uint32) Bounds {
	if len(verts) == 0 {
		return Bounds{}
	}
	var b Bounds
	b.AABBMin = [3]float32{math.MaxFloat32, math.MaxFloat32, math.MaxFloat32}
	b.AABBMax = [3]float32{-math.MaxFloat32, -math.MaxFloat32, -math.MaxFloat32}

	var cx, cy, cz float64
	for _, v := range verts {
		px, py, pz := positions[v*3+0], positions[v*3+1], positions[v*3+2]
		cx += float64(px)
		cy += float64(py)
		cz += float64(pz)
		if px < b.AABBMin[0] {
			b.AABBMin[0] = px
		}
		if py < b.AABBMin[1] {
			b.AABBMin[1] = py
		}
		if pz < b.AABBMin[2] {
			b.AABBMin[2] = pz
		}
		if px > b.AABBMax[0] {
			b.AABBMax[0] = px
		}
		if py > b.AABBMax[1] {
			b.AABBMax[1] = py
		}
		if pz > b.AABBMax[2] {
			b.AABBMax[2] = pz
		}
	}

	// Ritter's bounding sphere seeded from AABB midpoint, then tightened to enclose all vertices.
	rcx := float64(b.AABBMin[0]+b.AABBMax[0]) * 0.5
	rcy := float64(b.AABBMin[1]+b.AABBMax[1]) * 0.5
	rcz := float64(b.AABBMin[2]+b.AABBMax[2]) * 0.5
	var maxR2 float64
	for _, v := range verts {
		dx := float64(positions[v*3+0]) - rcx
		dy := float64(positions[v*3+1]) - rcy
		dz := float64(positions[v*3+2]) - rcz
		d2 := dx*dx + dy*dy + dz*dz
		if d2 > maxR2 {
			maxR2 = d2
		}
	}

	// Compare with centroid sphere and pick smaller radius.
	inv := 1.0 / float64(len(verts))
	ccx, ccy, ccz := cx*inv, cy*inv, cz*inv
	var cMaxR2 float64
	for _, v := range verts {
		dx := float64(positions[v*3+0]) - ccx
		dy := float64(positions[v*3+1]) - ccy
		dz := float64(positions[v*3+2]) - ccz
		d2 := dx*dx + dy*dy + dz*dz
		if d2 > cMaxR2 {
			cMaxR2 = d2
		}
	}

	if cMaxR2 < maxR2 {
		b.Center = [3]float32{float32(ccx), float32(ccy), float32(ccz)}
		b.Radius = float32(math.Sqrt(cMaxR2))
	} else {
		b.Center = [3]float32{float32(rcx), float32(rcy), float32(rcz)}
		b.Radius = float32(math.Sqrt(maxR2))
	}
	return b
}

func computeMeshletCone(positions []float32, verts []uint32, indices []uint8, center [3]float32) CullCone {
	triCount := len(indices) / 3
	if triCount == 0 {
		return CullCone{Apex: center, Cutoff: 1.0, AxisI8: [4]int8{0, 0, 1, 127}, Degenerate: true}
	}

	normals := make([][3]float64, 0, triCount)
	var sumX, sumY, sumZ float64
	for t := 0; t < triCount; t++ {
		v0 := verts[indices[t*3+0]]
		v1 := verts[indices[t*3+1]]
		v2 := verts[indices[t*3+2]]
		ax, ay, az := float64(positions[v0*3+0]), float64(positions[v0*3+1]), float64(positions[v0*3+2])
		bx, by, bz := float64(positions[v1*3+0]), float64(positions[v1*3+1]), float64(positions[v1*3+2])
		cx, cy, cz := float64(positions[v2*3+0]), float64(positions[v2*3+1]), float64(positions[v2*3+2])
		ux, uy, uz := bx-ax, by-ay, bz-az
		vx, vy, vz := cx-ax, cy-ay, cz-az
		nx := uy*vz - uz*vy
		ny := uz*vx - ux*vz
		nz := ux*vy - uy*vx
		l := math.Sqrt(nx*nx + ny*ny + nz*nz)
		if l <= 1e-12 {
			continue
		}
		nx /= l
		ny /= l
		nz /= l
		normals = append(normals, [3]float64{nx, ny, nz})
		sumX += nx
		sumY += ny
		sumZ += nz
	}

	sumLen := math.Sqrt(sumX*sumX + sumY*sumY + sumZ*sumZ)
	if len(normals) == 0 || sumLen <= 1e-8 {
		return CullCone{Apex: center, Cutoff: 1.0, AxisI8: [4]int8{0, 0, 1, 127}, Degenerate: true}
	}
	ax, ay, az := sumX/sumLen, sumY/sumLen, sumZ/sumLen

	minDot := 1.0
	for _, n := range normals {
		d := n[0]*ax + n[1]*ay + n[2]*az
		if d < minDot {
			minDot = d
		}
	}
	if minDot <= 0.0 {
		return CullCone{
			Apex:       center,
			Axis:       [3]float32{float32(ax), float32(ay), float32(az)},
			Cutoff:     1.0,
			AxisI8:     [4]int8{quantSnorm8(ax), quantSnorm8(ay), quantSnorm8(az), 127},
			Degenerate: true,
		}
	}

	// Cone culling: a cluster is backfacing when dot(normalize(center - eye), axis) >= cutoff.
	// Using conservative cutoff = sqrt(1 - minDot^2) + quantization padding (2/127).
	sinHalf := math.Sqrt(math.Max(0.0, 1.0-minDot*minDot))
	cutoff := sinHalf
	cutoffQ := math.Ceil(cutoff*127.0) + 1.0
	if cutoffQ >= 127.0 {
		return CullCone{
			Apex:       center,
			Axis:       [3]float32{float32(ax), float32(ay), float32(az)},
			Cutoff:     1.0,
			AxisI8:     [4]int8{quantSnorm8(ax), quantSnorm8(ay), quantSnorm8(az), 127},
			Degenerate: true,
		}
	}

	return CullCone{
		Apex:   center,
		Axis:   [3]float32{float32(ax), float32(ay), float32(az)},
		Cutoff: float32(cutoff),
		AxisI8: [4]int8{quantSnorm8(ax), quantSnorm8(ay), quantSnorm8(az), int8(cutoffQ)},
	}
}

func computeSmoothNormals(positions []float32, indices []uint32, vCount int) []float32 {
	normals := make([]float32, vCount*3)
	tCount := len(indices) / 3
	for t := 0; t < tCount; t++ {
		i0, i1, i2 := indices[t*3+0], indices[t*3+1], indices[t*3+2]
		ax, ay, az := float64(positions[i0*3+0]), float64(positions[i0*3+1]), float64(positions[i0*3+2])
		bx, by, bz := float64(positions[i1*3+0]), float64(positions[i1*3+1]), float64(positions[i1*3+2])
		cx, cy, cz := float64(positions[i2*3+0]), float64(positions[i2*3+1]), float64(positions[i2*3+2])
		ux, uy, uz := bx-ax, by-ay, bz-az
		vx, vy, vz := cx-ax, cy-ay, cz-az
		nx := uy*vz - uz*vy
		ny := uz*vx - ux*vz
		nz := ux*vy - uy*vx
		for _, idx := range [3]uint32{i0, i1, i2} {
			normals[idx*3+0] += float32(nx)
			normals[idx*3+1] += float32(ny)
			normals[idx*3+2] += float32(nz)
		}
	}
	for v := 0; v < vCount; v++ {
		nx, ny, nz := float64(normals[v*3+0]), float64(normals[v*3+1]), float64(normals[v*3+2])
		l := math.Sqrt(nx*nx + ny*ny + nz*nz)
		if l > 1e-12 {
			normals[v*3+0] = float32(nx / l)
			normals[v*3+1] = float32(ny / l)
			normals[v*3+2] = float32(nz / l)
		} else {
			normals[v*3+0], normals[v*3+1], normals[v*3+2] = 0, 1, 0
		}
	}
	return normals
}

func quantSnorm8(v float64) int8 {
	q := math.Round(math.Max(-1.0, math.Min(1.0, v)) * 127.0)
	if q > 127 {
		return 127
	}
	if q < -127 {
		return -127
	}
	return int8(q)
}

func packOctNormalU32(nx, ny, nz float32) uint32 {
	x, y, z := float64(nx), float64(ny), float64(nz)
	l := math.Abs(x) + math.Abs(y) + math.Abs(z)
	if l > 1e-12 {
		x /= l
		y /= l
		z /= l
	} else {
		x, y, z = 0, 1, 0
	}
	if z < 0 {
		ox := (1.0 - math.Abs(y)) * signNonZero(x)
		oy := (1.0 - math.Abs(x)) * signNonZero(y)
		x, y = ox, oy
	}
	ix := int32(math.Round(math.Max(-1.0, math.Min(1.0, x)) * 32767.0))
	iy := int32(math.Round(math.Max(-1.0, math.Min(1.0, y)) * 32767.0))
	return uint32(uint16(int16(ix))) | (uint32(uint16(int16(iy))) << 16)
}

func packSnorm4x8(x, y, z, w float32) uint32 {
	return uint32(uint8(quantSnorm8(float64(x)))) |
		(uint32(uint8(quantSnorm8(float64(y)))) << 8) |
		(uint32(uint8(quantSnorm8(float64(z)))) << 16) |
		(uint32(uint8(quantSnorm8(float64(w)))) << 24)
}

func packHalf2x16(a, b float32) uint32 {
	return uint32(float32ToFloat16(a)) | (uint32(float32ToFloat16(b)) << 16)
}

func float32ToFloat16(f float32) uint16 {
	bits := math.Float32bits(f)
	sign := uint16((bits >> 16) & 0x8000)
	exp := int((bits>>23)&0xff) - 127 + 15
	mant := bits & 0x7fffff
	if exp <= 0 {
		if exp < -10 {
			return sign
		}
		mant = (mant | 0x800000) >> uint(1-exp)
		return sign | uint16((mant+0x1000)>>13)
	}
	if exp >= 31 {
		return sign | 0x7c00
	}
	return sign | uint16(uint32(exp<<10)+((mant+0x1000)>>13))
}

func signNonZero(v float64) float64 {
	if v < 0 {
		return -1.0
	}
	return 1.0
}

func clamp01(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func expandBits3D(v uint32) uint32 {
	v = (v * 0x00010001) & 0xFF0000FF
	v = (v * 0x00000101) & 0x0F00F00F
	v = (v * 0x00000011) & 0xC30C30C3
	v = (v * 0x00000005) & 0x49249249
	return v
}

func morton3D(x, y, z uint32) uint32 {
	return expandBits3D(x) | (expandBits3D(y) << 1) | (expandBits3D(z) << 2)
}
