package meshlet

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"math/bits"
)

// The lattice-packed cluster pool.
//
// PackDAG snaps every vertex of a cluster DAG onto one integer lattice shared
// by the whole asset, then stores each cluster as bit-packed integers relative
// to its own minimum. A vertex that sits on a seam between two clusters has one
// lattice tuple G(v); each cluster stores G(v) - min(cluster), so the decoder
// rebuilds exactly G(v) in integer arithmetic and both clusters compute the
// same float position, bit for bit. Bounds and LOD errors are measured after
// the snap and rounded outward and upward.
//
// Pool layout, in 32-bit words, per cluster starting at PackedCluster.DataBase:
//
//	indices   TriangleCount*3 entries of IndexBits bits each
//	positions VertexCount entries of (BitsX+BitsY+BitsZ) bits: x, then y, then z
//	normals   VertexCount entries of 16 bits: octahedral x then y, snorm8 each
//
// Each section starts on a word boundary. Entries are packed little-endian by
// bit position: entry i starts at bit i*width of its section.
const (
	// LatticeBits is the lattice resolution per axis.
	LatticeBits = 15
	// PackedClusterBytes is the size of one serialized PackedCluster.
	PackedClusterBytes = 48
	// PackedGroupBytes is the size of one serialized PackedGroup.
	PackedGroupBytes = 32
	// PackedHeaderBytes is the size of the serialized header.
	PackedHeaderBytes = 64
	// NoGroup marks a cluster that has no lod group (a leaf) or no parent group (a root).
	NoGroup = 0xffffffff

	packedMagic   = "GVMP"
	packedVersion = 1
)

// PackedCluster is one cluster in the packed pool. It serializes to 12 words.
type PackedCluster struct {
	CullSphere  [4]float32 // center xyz, radius; encloses the decoded vertices, rounded outward
	Cone        uint32     // snorm8 axis xyz and cutoff in the top byte, as Meshlet.Cone.AxisI8
	LODGroup    uint32     // group whose simplification produced this cluster, or NoGroup for a leaf
	ParentGroup uint32     // group this cluster is a child of, or NoGroup for a root
	Counts      uint32     // see PackCounts
	DataBase    uint32     // word offset of the cluster in the pool
	MinG        [3]uint16  // lattice minimum of the cluster's vertices
	MaterialID  uint32
	Level       uint32
}

// PackedGroup is one simplification group: the shared sphere and error that
// every child and every parent of the group projects.
type PackedGroup struct {
	Sphere [4]float32
	Error  float32
}

// PackCounts packs the cluster shape into one word: triangles in bits 0-7,
// vertices in 8-15, index bits in 16-18, and the x, y, z bit widths in 19-22,
// 23-26 and 27-30.
func PackCounts(tris, verts, idxBits, bx, by, bz int) uint32 {
	return uint32(tris) | uint32(verts)<<8 | uint32(idxBits)<<16 |
		uint32(bx)<<19 | uint32(by)<<23 | uint32(bz)<<27
}

// UnpackCounts is the inverse of PackCounts.
func UnpackCounts(c uint32) (tris, verts, idxBits, bx, by, bz int) {
	return int(c & 0xff), int(c >> 8 & 0xff), int(c >> 16 & 7),
		int(c >> 19 & 15), int(c >> 23 & 15), int(c >> 27 & 15)
}

// PackedAsset is a cluster DAG on a global lattice, ready for the GPU.
type PackedAsset struct {
	Origin      [3]float32
	Step        float32
	LatticeBits uint32
	Clusters    []PackedCluster // index equals the DAG node ID
	Groups      []PackedGroup   // index equals the DAG group ID
	Pool        []uint32
	RootIDs     []uint32
	LevelCount  uint32
	// SnapSlack is the error added to every non-leaf LOD error to cover the
	// lattice snap: half the lattice cell diagonal.
	SnapSlack float32
}

// PackStats reports the byte cost of an asset against the 32-byte-vertex pool.
type PackStats struct {
	Clusters, Groups              int
	Level0Vertices, Level0Tris    int
	TotalTris                     int
	PoolBytes, ClusterBytes       int
	GroupBytes, TotalBytes        int
	LegacyVertexPoolBytes         int // 32 B per level-0 vertex
	LegacyIndexPoolBytes          int // 12 B per level-0 triangle
	LegacyAllLevelsVertexBytes    int // 32 B per vertex id the DAG references
	RatioToLegacyVertexPool       float64
	RatioToLegacyVertexAndIndices float64
}

// PackDAG packs a validated DAG onto the global lattice.
func PackDAG(dag DAGResult) (PackedAsset, error) {
	if len(dag.Nodes) == 0 {
		return PackedAsset{}, errors.New("meshlet: pack: empty DAG")
	}
	for i, n := range dag.Nodes {
		if int(n.ID) != i {
			return PackedAsset{}, fmt.Errorf("meshlet: pack: node %d has ID %d", i, n.ID)
		}
		if n.Meshlet.TriangleCount > 255 || n.Meshlet.VertexCount > 255 {
			return PackedAsset{}, fmt.Errorf("meshlet: pack: node %d exceeds 255 triangles or vertices", i)
		}
	}

	vcount := len(dag.Positions) / 3
	used := make([]bool, vcount)
	for _, n := range dag.Nodes {
		for _, v := range n.Meshlet.Vertices {
			used[v] = true
		}
	}

	// Asset lattice: the origin rounds down and the step rounds up, so no
	// vertex falls outside [0, 2^bits-1].
	lo := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
	hi := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
	for v := 0; v < vcount; v++ {
		if !used[v] {
			continue
		}
		for a := 0; a < 3; a++ {
			p := float64(dag.Positions[v*3+a])
			lo[a] = math.Min(lo[a], p)
			hi[a] = math.Max(hi[a], p)
		}
	}
	var origin [3]float32
	extent := 0.0
	for a := 0; a < 3; a++ {
		origin[a] = float32(lo[a])
		if float64(origin[a]) > lo[a] {
			origin[a] = math.Nextafter32(origin[a], float32(math.Inf(-1)))
		}
	}
	for a := 0; a < 3; a++ {
		extent = math.Max(extent, hi[a]-float64(origin[a]))
	}
	maxG := float64(uint32(1)<<LatticeBits - 1)
	step := float32(1)
	if extent > 0 {
		step = float32(extent / maxG)
		if float64(step)*maxG < extent {
			step = math.Nextafter32(step, float32(math.Inf(1)))
		}
	}

	g := make([][3]uint16, vcount)
	snapped := make([]float32, vcount*3)
	for v := 0; v < vcount; v++ {
		if !used[v] {
			continue
		}
		for a := 0; a < 3; a++ {
			q := math.Round((float64(dag.Positions[v*3+a]) - float64(origin[a])) / float64(step))
			q = math.Max(0, math.Min(maxG, q))
			g[v][a] = uint16(q)
			snapped[v*3+a] = DecodeLattice(origin[a], step, uint32(q))
		}
	}

	asset := PackedAsset{
		Origin:      origin,
		Step:        step,
		LatticeBits: LatticeBits,
		Clusters:    make([]PackedCluster, len(dag.Nodes)),
		Groups:      make([]PackedGroup, len(dag.Groups)),
		RootIDs:     append([]uint32(nil), dag.RootIDs...),
		LevelCount:  uint32(dag.LevelCount),
	}
	// A vertex moves by at most half the lattice cell diagonal when it snaps.
	// Every non-leaf error grows by that slack and rounds up; the leaf error
	// stays zero. The same group record feeds the child's parent error and the
	// parent's own error, so the equality that ValidateDAG checks survives.
	slack := float64(step) * math.Sqrt(3) / 2
	asset.SnapSlack = roundUp32(slack)
	pad := 4e-7 * math.Max(extent, 1e-9)

	// Group spheres, bottom-up. Groups come in creation order, which is level
	// order, so a group's child groups precede it.
	nodeLODGroup := make([]int32, len(dag.Nodes))
	for i, n := range dag.Nodes {
		nodeLODGroup[i] = n.ChildGroupID
	}
	for gi, grp := range dag.Groups {
		var ids []uint32
		for _, cid := range grp.ChildClusterIDs {
			ids = append(ids, dag.Nodes[cid].Meshlet.Vertices...)
		}
		for _, pid := range grp.ParentClusterIDs {
			ids = append(ids, dag.Nodes[pid].Meshlet.Vertices...)
		}
		c, r := sphereOf(snapped, ids)
		for _, cid := range grp.ChildClusterIDs {
			if cg := nodeLODGroup[cid]; cg >= 0 {
				if int(cg) >= gi {
					return PackedAsset{}, fmt.Errorf("meshlet: pack: group %d lists child group %d out of order", gi, cg)
				}
				cs := asset.Groups[cg].Sphere
				d := dist3(c, [3]float64{float64(cs[0]), float64(cs[1]), float64(cs[2])})
				r = math.Max(r, d+float64(cs[3]))
			}
		}
		asset.Groups[gi] = PackedGroup{
			Sphere: [4]float32{float32(c[0]), float32(c[1]), float32(c[2]), roundUp32(r + pad)},
			Error:  roundUp32(float64(grp.Error) + slack),
		}
	}

	for i, n := range dag.Nodes {
		m := n.Meshlet
		verts := m.Vertices
		c, r := sphereOf(snapped, verts)
		cone := computeMeshletCone(snapped, verts, m.Indices, [3]float32{float32(c[0]), float32(c[1]), float32(c[2])})

		var minG, maxG3 [3]uint32
		for a := 0; a < 3; a++ {
			minG[a] = math.MaxUint32
		}
		for _, v := range verts {
			for a := 0; a < 3; a++ {
				x := uint32(g[v][a])
				minG[a] = min(minG[a], x)
				maxG3[a] = max(maxG3[a], x)
			}
		}
		var bw [3]int
		for a := 0; a < 3; a++ {
			bw[a] = bits.Len32(maxG3[a] - minG[a])
		}
		idxBits := max(1, bits.Len(uint(len(verts)-1)))
		if idxBits > 7 {
			return PackedAsset{}, fmt.Errorf("meshlet: pack: node %d has %d vertices; at most 128 fit 7 index bits", i, len(verts))
		}

		base := uint32(len(asset.Pool))
		triCount := int(m.TriangleCount)
		asset.Pool = appendBits(asset.Pool, len(m.Indices), idxBits, func(k int) uint32 { return uint32(m.Indices[k]) })
		stride := bw[0] + bw[1] + bw[2]
		asset.Pool = appendBitsWide(asset.Pool, len(verts)*stride, func(w *bitWriter) {
			for _, v := range verts {
				w.put(uint32(g[v][0])-minG[0], bw[0])
				w.put(uint32(g[v][1])-minG[1], bw[1])
				w.put(uint32(g[v][2])-minG[2], bw[2])
			}
		})
		asset.Pool = appendBits(asset.Pool, len(verts), 16, func(k int) uint32 {
			v := verts[k]
			return EncodeOct8(dag.Normals[v*3], dag.Normals[v*3+1], dag.Normals[v*3+2])
		})

		cl := PackedCluster{
			CullSphere:  [4]float32{float32(c[0]), float32(c[1]), float32(c[2]), roundUp32(r + pad)},
			Cone:        uint32(uint8(cone.AxisI8[0])) | uint32(uint8(cone.AxisI8[1]))<<8 | uint32(uint8(cone.AxisI8[2]))<<16 | uint32(uint8(cone.AxisI8[3]))<<24,
			LODGroup:    NoGroup,
			ParentGroup: NoGroup,
			Counts:      PackCounts(triCount, len(verts), idxBits, bw[0], bw[1], bw[2]),
			DataBase:    base,
			MinG:        [3]uint16{uint16(minG[0]), uint16(minG[1]), uint16(minG[2])},
			MaterialID:  m.MaterialID,
			Level:       n.Level,
		}
		if n.ChildGroupID >= 0 {
			cl.LODGroup = uint32(n.ChildGroupID)
		}
		if n.GroupID >= 0 {
			cl.ParentGroup = uint32(n.GroupID)
		}
		asset.Clusters[i] = cl
	}
	// One pad word keeps the shader's two-word reads of the last entry in range.
	asset.Pool = append(asset.Pool, 0)
	return asset, nil
}

// DecodeLattice returns the float position of lattice coordinate g. The GPU
// evaluates the same expression, so it depends only on g.
func DecodeLattice(origin, step float32, g uint32) float32 {
	return float32(float32(g)*step) + origin
}

// DecodedCluster is the result of reading one cluster back from the pool.
type DecodedCluster struct {
	G       [][3]uint32  // lattice tuples, one per cluster vertex
	Pos     [][3]float32 // decoded positions
	Normals [][3]float32
	Tris    [][3]uint8 // local vertex indices
}

// DecodeCluster reads cluster id from the pool with the same integer steps the
// shader uses.
func (a PackedAsset) DecodeCluster(id uint32) DecodedCluster {
	cl := a.Clusters[id]
	tris, verts, idxBits, bx, by, bz := UnpackCounts(cl.Counts)
	idxWords := (tris*3*idxBits + 31) / 32
	stride := bx + by + bz
	posWords := (verts*stride + 31) / 32
	posBase := int(cl.DataBase) + idxWords
	nrmBase := posBase + posWords

	var out DecodedCluster
	for t := 0; t < tris; t++ {
		var tri [3]uint8
		for k := 0; k < 3; k++ {
			tri[k] = uint8(readBits(a.Pool, int(cl.DataBase), (t*3+k)*idxBits, idxBits))
		}
		out.Tris = append(out.Tris, tri)
	}
	for v := 0; v < verts; v++ {
		bit := v * stride
		gx := uint32(cl.MinG[0]) + readBits(a.Pool, posBase, bit, bx)
		gy := uint32(cl.MinG[1]) + readBits(a.Pool, posBase, bit+bx, by)
		gz := uint32(cl.MinG[2]) + readBits(a.Pool, posBase, bit+bx+by, bz)
		out.G = append(out.G, [3]uint32{gx, gy, gz})
		out.Pos = append(out.Pos, [3]float32{
			DecodeLattice(a.Origin[0], a.Step, gx),
			DecodeLattice(a.Origin[1], a.Step, gy),
			DecodeLattice(a.Origin[2], a.Step, gz),
		})
		nx, ny, nz := DecodeOct8(readBits(a.Pool, nrmBase, v*16, 16))
		out.Normals = append(out.Normals, [3]float32{nx, ny, nz})
	}
	return out
}

// Stats counts bytes against the legacy 32-byte-vertex pool for the same
// level-0 mesh.
func (a PackedAsset) Stats() PackStats {
	s := PackStats{Clusters: len(a.Clusters), Groups: len(a.Groups)}
	s.PoolBytes = len(a.Pool) * 4
	s.ClusterBytes = len(a.Clusters) * PackedClusterBytes
	s.GroupBytes = len(a.Groups) * PackedGroupBytes
	s.TotalBytes = s.PoolBytes + s.ClusterBytes + s.GroupBytes
	seen := map[[3]uint32]struct{}{}
	for id, cl := range a.Clusters {
		tris, _, _, _, _, _ := UnpackCounts(cl.Counts)
		s.TotalTris += tris
		if cl.Level != 0 {
			continue
		}
		s.Level0Tris += tris
		for _, g := range a.DecodeCluster(uint32(id)).G {
			seen[g] = struct{}{}
		}
	}
	s.Level0Vertices = len(seen)
	s.LegacyVertexPoolBytes = GPUVertexStrideBytes * s.Level0Vertices
	s.LegacyIndexPoolBytes = 12 * s.Level0Tris
	if s.LegacyVertexPoolBytes > 0 {
		s.RatioToLegacyVertexPool = float64(s.TotalBytes) / float64(s.LegacyVertexPoolBytes)
		s.RatioToLegacyVertexAndIndices = float64(s.TotalBytes) / float64(s.LegacyVertexPoolBytes+s.LegacyIndexPoolBytes)
	}
	return s
}

// MarshalBinary serializes the asset: a 64-byte header, the cluster table, the
// group table, the pool words, then the root IDs. All fields are little-endian.
func (a PackedAsset) MarshalBinary() ([]byte, error) {
	size := PackedHeaderBytes + len(a.Clusters)*PackedClusterBytes + len(a.Groups)*PackedGroupBytes + len(a.Pool)*4 + len(a.RootIDs)*4
	b := make([]byte, size)
	le := binary.LittleEndian
	copy(b[0:4], packedMagic)
	le.PutUint32(b[4:], packedVersion)
	le.PutUint32(b[8:], a.LatticeBits)
	le.PutUint32(b[12:], uint32(len(a.Clusters)))
	le.PutUint32(b[16:], uint32(len(a.Groups)))
	le.PutUint32(b[20:], uint32(len(a.Pool)))
	le.PutUint32(b[24:], a.LevelCount)
	le.PutUint32(b[28:], uint32(len(a.RootIDs)))
	for i := 0; i < 3; i++ {
		le.PutUint32(b[32+4*i:], math.Float32bits(a.Origin[i]))
	}
	le.PutUint32(b[44:], math.Float32bits(a.Step))
	le.PutUint32(b[48:], math.Float32bits(a.SnapSlack))
	off := PackedHeaderBytes
	for _, c := range a.Clusters {
		for i := 0; i < 4; i++ {
			le.PutUint32(b[off+4*i:], math.Float32bits(c.CullSphere[i]))
		}
		le.PutUint32(b[off+16:], c.Cone)
		le.PutUint32(b[off+20:], c.LODGroup)
		le.PutUint32(b[off+24:], c.ParentGroup)
		le.PutUint32(b[off+28:], c.Counts)
		le.PutUint32(b[off+32:], c.DataBase)
		le.PutUint32(b[off+36:], uint32(c.MinG[0])|uint32(c.MinG[1])<<15)
		le.PutUint32(b[off+40:], uint32(c.MinG[2])|c.MaterialID<<15)
		le.PutUint32(b[off+44:], c.Level)
		off += PackedClusterBytes
	}
	for _, g := range a.Groups {
		for i := 0; i < 4; i++ {
			le.PutUint32(b[off+4*i:], math.Float32bits(g.Sphere[i]))
		}
		le.PutUint32(b[off+16:], math.Float32bits(g.Error))
		off += PackedGroupBytes
	}
	for _, w := range a.Pool {
		le.PutUint32(b[off:], w)
		off += 4
	}
	for _, r := range a.RootIDs {
		le.PutUint32(b[off:], r)
		off += 4
	}
	return b, nil
}

// UnmarshalPackedAsset parses the output of MarshalBinary.
func UnmarshalPackedAsset(b []byte) (PackedAsset, error) {
	le := binary.LittleEndian
	if len(b) < PackedHeaderBytes || string(b[0:4]) != packedMagic {
		return PackedAsset{}, errors.New("meshlet: packed asset: bad magic")
	}
	if v := le.Uint32(b[4:]); v != packedVersion {
		return PackedAsset{}, fmt.Errorf("meshlet: packed asset: version %d, want %d", v, packedVersion)
	}
	var a PackedAsset
	a.LatticeBits = le.Uint32(b[8:])
	nc, ng, np := int(le.Uint32(b[12:])), int(le.Uint32(b[16:])), int(le.Uint32(b[20:]))
	a.LevelCount = le.Uint32(b[24:])
	nr := int(le.Uint32(b[28:]))
	if want := PackedHeaderBytes + nc*PackedClusterBytes + ng*PackedGroupBytes + np*4 + nr*4; len(b) != want {
		return PackedAsset{}, fmt.Errorf("meshlet: packed asset: %d bytes, header implies %d", len(b), want)
	}
	for i := 0; i < 3; i++ {
		a.Origin[i] = math.Float32frombits(le.Uint32(b[32+4*i:]))
	}
	a.Step = math.Float32frombits(le.Uint32(b[44:]))
	a.SnapSlack = math.Float32frombits(le.Uint32(b[48:]))
	off := PackedHeaderBytes
	a.Clusters = make([]PackedCluster, nc)
	for i := range a.Clusters {
		c := &a.Clusters[i]
		for k := 0; k < 4; k++ {
			c.CullSphere[k] = math.Float32frombits(le.Uint32(b[off+4*k:]))
		}
		c.Cone = le.Uint32(b[off+16:])
		c.LODGroup = le.Uint32(b[off+20:])
		c.ParentGroup = le.Uint32(b[off+24:])
		c.Counts = le.Uint32(b[off+28:])
		c.DataBase = le.Uint32(b[off+32:])
		xy := le.Uint32(b[off+36:])
		zm := le.Uint32(b[off+40:])
		c.MinG = [3]uint16{uint16(xy & 0x7fff), uint16(xy >> 15 & 0x7fff), uint16(zm & 0x7fff)}
		c.MaterialID = zm >> 15
		c.Level = le.Uint32(b[off+44:])
		off += PackedClusterBytes
	}
	a.Groups = make([]PackedGroup, ng)
	for i := range a.Groups {
		for k := 0; k < 4; k++ {
			a.Groups[i].Sphere[k] = math.Float32frombits(le.Uint32(b[off+4*k:]))
		}
		a.Groups[i].Error = math.Float32frombits(le.Uint32(b[off+16:]))
		off += PackedGroupBytes
	}
	a.Pool = make([]uint32, np)
	for i := range a.Pool {
		a.Pool[i] = le.Uint32(b[off:])
		off += 4
	}
	a.RootIDs = make([]uint32, nr)
	for i := range a.RootIDs {
		a.RootIDs[i] = le.Uint32(b[off:])
		off += 4
	}
	return a, nil
}

// ValidatePacked checks the invariants the GPU relies on: every decoded vertex
// lies inside its cluster's cull sphere, each group sphere holds the spheres of
// its child groups, and errors rise from child to parent.
func ValidatePacked(a PackedAsset) error {
	for id := range a.Clusters {
		cl := a.Clusters[id]
		dec := a.DecodeCluster(uint32(id))
		for vi, p := range dec.Pos {
			d := dist3([3]float64{float64(p[0]), float64(p[1]), float64(p[2])},
				[3]float64{float64(cl.CullSphere[0]), float64(cl.CullSphere[1]), float64(cl.CullSphere[2])})
			if d > float64(cl.CullSphere[3]) {
				return fmt.Errorf("meshlet: pack: cluster %d vertex %d is %g from the center, radius %g", id, vi, d, cl.CullSphere[3])
			}
		}
		for _, t := range dec.Tris {
			if int(t[0]) >= len(dec.G) || int(t[1]) >= len(dec.G) || int(t[2]) >= len(dec.G) {
				return fmt.Errorf("meshlet: pack: cluster %d has an out-of-range local index", id)
			}
		}
		if cl.LODGroup != NoGroup && cl.ParentGroup != NoGroup && !(a.Groups[cl.LODGroup].Error < a.Groups[cl.ParentGroup].Error) {
			return fmt.Errorf("meshlet: pack: cluster %d error does not rise: lod %g, parent %g", id, a.Groups[cl.LODGroup].Error, a.Groups[cl.ParentGroup].Error)
		}
		if cl.LODGroup != NoGroup && cl.ParentGroup != NoGroup {
			ps, cs := a.Groups[cl.ParentGroup].Sphere, a.Groups[cl.LODGroup].Sphere
			d := dist3([3]float64{float64(ps[0]), float64(ps[1]), float64(ps[2])}, [3]float64{float64(cs[0]), float64(cs[1]), float64(cs[2])})
			if d+float64(cs[3]) > float64(ps[3]) {
				return fmt.Errorf("meshlet: pack: cluster %d: parent group sphere does not hold the lod group sphere", id)
			}
		}
	}
	return nil
}

// EncodeOct8 packs a unit vector as two snorm8 octahedral coordinates.
func EncodeOct8(nx, ny, nz float32) uint32 {
	x, y, z := float64(nx), float64(ny), float64(nz)
	l := math.Abs(x) + math.Abs(y) + math.Abs(z)
	if l < 1e-12 {
		x, y, z, l = 0, 1, 0, 1
	}
	x, y, z = x/l, y/l, z/l
	if z < 0 {
		ox := (1 - math.Abs(y)) * signNonZero(x)
		oy := (1 - math.Abs(x)) * signNonZero(y)
		x, y = ox, oy
	}
	q := func(v float64) uint32 {
		return uint32(int32(math.Round(math.Max(-1, math.Min(1, v))*127))) & 0xff
	}
	return q(x) | q(y)<<8
}

// DecodeOct8 is the inverse of EncodeOct8, using the shader's arithmetic.
func DecodeOct8(p uint32) (float32, float32, float32) {
	x := float32(int8(p&0xff)) / 127
	y := float32(int8(p>>8&0xff)) / 127
	z := 1 - float32(math.Abs(float64(x))) - float32(math.Abs(float64(y)))
	t := float32(math.Max(0, float64(-z)))
	if x >= 0 {
		x -= t
	} else {
		x += t
	}
	if y >= 0 {
		y -= t
	} else {
		y += t
	}
	l := float32(math.Sqrt(float64(x*x + y*y + z*z)))
	if l < 1e-12 {
		return 0, 1, 0
	}
	return x / l, y / l, z / l
}

// --- helpers ---

type bitWriter struct {
	words []uint32
	pos   int
}

func (w *bitWriter) put(v uint32, n int) {
	for n > 0 {
		wi, off := w.pos>>5, w.pos&31
		for wi >= len(w.words) {
			w.words = append(w.words, 0)
		}
		take := min(n, 32-off)
		w.words[wi] |= (v & (1<<take - 1)) << off
		v >>= take
		n -= take
		w.pos += take
	}
}

// appendBits appends count entries of width bits, word aligned, to pool.
func appendBits(pool []uint32, count, width int, get func(int) uint32) []uint32 {
	return appendBitsWide(pool, count*width, func(w *bitWriter) {
		for k := 0; k < count; k++ {
			w.put(get(k), width)
		}
	})
}

// appendBitsWide appends a section of totalBits bits, word aligned.
func appendBitsWide(pool []uint32, totalBits int, fill func(*bitWriter)) []uint32 {
	w := &bitWriter{words: make([]uint32, 0, (totalBits+31)/32)}
	fill(w)
	for len(w.words) < (totalBits+31)/32 {
		w.words = append(w.words, 0)
	}
	return append(pool, w.words...)
}

// readBits reads n (<= 16) bits at bitPos from the section starting at word base.
func readBits(pool []uint32, base, bitPos, n int) uint32 {
	if n == 0 {
		return 0
	}
	w, o := base+bitPos>>5, uint(bitPos&31)
	v := pool[w] >> o
	if int(o)+n > 32 {
		v |= pool[w+1] << (32 - o)
	}
	return v & (1<<uint(n) - 1)
}

// sphereOf returns a sphere over the snapped positions of ids: the AABB center
// and the largest distance to it, in float64.
func sphereOf(pos []float32, ids []uint32) ([3]float64, float64) {
	lo := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
	hi := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
	for _, v := range ids {
		for a := 0; a < 3; a++ {
			p := float64(pos[int(v)*3+a])
			lo[a] = math.Min(lo[a], p)
			hi[a] = math.Max(hi[a], p)
		}
	}
	var c [3]float64
	for a := 0; a < 3; a++ {
		c[a] = float64(float32((lo[a] + hi[a]) / 2))
	}
	r := 0.0
	for _, v := range ids {
		r = math.Max(r, dist3(c, [3]float64{float64(pos[int(v)*3]), float64(pos[int(v)*3+1]), float64(pos[int(v)*3+2])}))
	}
	return c, r
}

func dist3(a, b [3]float64) float64 {
	return math.Sqrt((a[0]-b[0])*(a[0]-b[0]) + (a[1]-b[1])*(a[1]-b[1]) + (a[2]-b[2])*(a[2]-b[2]))
}

// roundUp32 converts v to float32 without ever rounding down.
func roundUp32(v float64) float32 {
	f := float32(v)
	if float64(f) < v {
		f = math.Nextafter32(f, float32(math.Inf(1)))
	}
	return f
}
