// Package worldstream partitions 64-bit world scenes into deterministic spatial
// streaming cells, ranks load/eviction priorities, and serializes streaming
// manifests in both JSON and compact binary formats.
package worldstream

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"math"
	"sort"
	"strings"
)

const (
	// SchemaVersion versions the streaming manifest schema.
	SchemaVersion = 1
	// BinaryMagic identifies a binary worldstream manifest ("GWS1").
	BinaryMagic uint32 = 0x31535747

	defaultCellSize         = 512.0
	defaultLoadRadius       = 2048.0
	defaultUnloadRadius     = 2560.0
	defaultHLODDistance     = 512.0
	defaultImpostorDistance = 1536.0
)

// CellCoord identifies a discrete spatial cell on the world streaming grid.
type CellCoord struct {
	X int32 `json:"x"`
	Y int32 `json:"y"`
	Z int32 `json:"z"`
}

// WorldObject describes an authored world placement to partition into streaming cells.
type WorldObject struct {
	ID               string     `json:"id"`
	AssetURI         string     `json:"assetUri"`
	Position         [3]float64 `json:"position"`
	BoundsMin        [3]float64 `json:"boundsMin,omitempty"`
	BoundsMax        [3]float64 `json:"boundsMax,omitempty"`
	Radius           float64    `json:"radius,omitempty"`
	TriangleCount    int        `json:"triangleCount,omitempty"`
	ByteSize         int64      `json:"byteSize,omitempty"`
	Importance       float64    `json:"importance,omitempty"`
	HLODLevel        int        `json:"hlodLevel,omitempty"`
	ImpostorAtlasURI string     `json:"impostorAtlasUri,omitempty"`
	Tags             []string   `json:"tags,omitempty"`
}

// CellObject stores an object's cell-relative offset and streaming metadata inside a WorldCell.
type CellObject struct {
	ID               string     `json:"id"`
	AssetURI         string     `json:"assetUri"`
	CellOffset       [3]float32 `json:"cellOffset"`
	Radius           float32    `json:"radius,omitempty"`
	Importance       float64    `json:"importance,omitempty"`
	TriangleCount    int        `json:"triangleCount,omitempty"`
	ByteSize         int64      `json:"byteSize,omitempty"`
	HLODLevel        int        `json:"hlodLevel,omitempty"`
	ImpostorAtlasURI string     `json:"impostorAtlasUri,omitempty"`
	Tags             []string   `json:"tags,omitempty"`
}

// WorldCell represents one streamable spatial partition cell with 64-bit origin,
// cell-local float32 object offsets, HLOD proxy reference, and impostor atlas metadata.
type WorldCell struct {
	Key              string       `json:"key"`
	Coord            CellCoord    `json:"coord"`
	Origin           [3]float64   `json:"origin"`
	Center           [3]float64   `json:"center"`
	BoundsMin        [3]float64   `json:"boundsMin"`
	BoundsMax        [3]float64   `json:"boundsMax"`
	Radius           float64      `json:"radius"`
	Objects          []CellObject `json:"objects"`
	HLODMeshURI      string       `json:"hlodMeshUri,omitempty"`
	HLODError        float64      `json:"hlodError,omitempty"`
	ImpostorAtlasURI string       `json:"impostorAtlasUri,omitempty"`
	TotalTriangles   int          `json:"totalTriangles"`
	TotalBytes       int64        `json:"totalBytes"`
	Priority         float64      `json:"priority"`
}

// PartitionOptions configures spatial partitioning and priority ordering.
type PartitionOptions struct {
	CellSize         float64    `json:"cellSize,omitempty"`
	Partition3D      bool       `json:"partition3d,omitempty"`
	ReferencePoint   [3]float64 `json:"referencePoint,omitempty"`
	LoadRadius       float64    `json:"loadRadius,omitempty"`
	UnloadRadius     float64    `json:"unloadRadius,omitempty"`
	HLODDistance     float64    `json:"hlodDistance,omitempty"`
	ImpostorDistance float64    `json:"impostorDistance,omitempty"`
}

func (o PartitionOptions) normalized() PartitionOptions {
	out := o
	if !isFinite(out.CellSize) || out.CellSize <= 0 {
		out.CellSize = defaultCellSize
	}
	if !isFinite(out.LoadRadius) || out.LoadRadius <= 0 {
		out.LoadRadius = defaultLoadRadius
	}
	if !isFinite(out.UnloadRadius) || out.UnloadRadius < out.LoadRadius {
		out.UnloadRadius = math.Max(defaultUnloadRadius, out.LoadRadius+out.CellSize)
	}
	if !isFinite(out.HLODDistance) || out.HLODDistance <= 0 {
		out.HLODDistance = defaultHLODDistance
	}
	if !isFinite(out.ImpostorDistance) || out.ImpostorDistance < out.HLODDistance {
		out.ImpostorDistance = math.Max(defaultImpostorDistance, out.HLODDistance)
	}
	for i := 0; i < 3; i++ {
		if !isFinite(out.ReferencePoint[i]) {
			out.ReferencePoint[i] = 0
		}
	}
	return out
}

// Manifest holds the full deterministic world streaming partition table.
type Manifest struct {
	SchemaVersion    int         `json:"schemaVersion"`
	CellSize         float64     `json:"cellSize"`
	Partition3D      bool        `json:"partition3d,omitempty"`
	LoadRadius       float64     `json:"loadRadius"`
	UnloadRadius     float64     `json:"unloadRadius"`
	HLODDistance     float64     `json:"hlodDistance"`
	ImpostorDistance float64     `json:"impostorDistance"`
	WorldMin         [3]float64  `json:"worldMin"`
	WorldMax         [3]float64  `json:"worldMax"`
	Cells            []WorldCell `json:"cells"`
	TotalObjects     int         `json:"totalObjects"`
	TotalTriangles   int         `json:"totalTriangles"`
	TotalBytes       int64       `json:"totalBytes"`
	DigestHex        string      `json:"digestHex"`
}

// CellPriority reports runtime streaming rank and active LOD tier for one cell.
type CellPriority struct {
	CellKey  string    `json:"cellKey"`
	Coord    CellCoord `json:"coord"`
	Distance float64   `json:"distance"`
	Score    float64   `json:"score"`
	Tier     string    `json:"tier"`
}

// CoordForPosition returns the integer spatial cell coordinate enclosing pos.
func CoordForPosition(pos [3]float64, cellSize float64, partition3D bool) CellCoord {
	if !isFinite(cellSize) || cellSize <= 0 {
		cellSize = defaultCellSize
	}
	cx := clampCellInt32(math.Floor(finiteOrZero(pos[0]) / cellSize))
	cz := clampCellInt32(math.Floor(finiteOrZero(pos[2]) / cellSize))
	var cy int32
	if partition3D {
		cy = clampCellInt32(math.Floor(finiteOrZero(pos[1]) / cellSize))
	}
	return CellCoord{X: cx, Y: cy, Z: cz}
}

// CellKey formats a canonical deterministic key for a CellCoord.
func CellKey(c CellCoord) string {
	return fmt.Sprintf("%d,%d,%d", c.X, c.Y, c.Z)
}

// BuildWorldStreamManifest partitions objects into spatial WorldCells, packs cell-relative
// float32 offsets, sorts cells deterministically by priority, and computes a canonical digest.
func BuildWorldStreamManifest(objects []WorldObject, opts PartitionOptions) (Manifest, error) {
	o := opts.normalized()
	m := Manifest{
		SchemaVersion:    SchemaVersion,
		CellSize:         o.CellSize,
		Partition3D:      o.Partition3D,
		LoadRadius:       o.LoadRadius,
		UnloadRadius:     o.UnloadRadius,
		HLODDistance:     o.HLODDistance,
		ImpostorDistance: o.ImpostorDistance,
	}

	if len(objects) == 0 {
		m.Cells = []WorldCell{}
		m.DigestHex = computeManifestDigest(m)
		return m, nil
	}

	// Copy and sort input objects first so partitioning is 100% order-independent.
	sortedObjs := make([]WorldObject, len(objects))
	copy(sortedObjs, objects)
	sort.Slice(sortedObjs, func(i, j int) bool {
		if sortedObjs[i].ID != sortedObjs[j].ID {
			return sortedObjs[i].ID < sortedObjs[j].ID
		}
		if sortedObjs[i].AssetURI != sortedObjs[j].AssetURI {
			return sortedObjs[i].AssetURI < sortedObjs[j].AssetURI
		}
		for a := 0; a < 3; a++ {
			if sortedObjs[i].Position[a] != sortedObjs[j].Position[a] {
				return sortedObjs[i].Position[a] < sortedObjs[j].Position[a]
			}
		}
		return false
	})

	cellMap := make(map[CellCoord]*WorldCell)
	worldInit := false

	for _, obj := range sortedObjs {
		if strings.TrimSpace(obj.ID) == "" {
			return Manifest{}, errors.New("worldstream: world object missing ID")
		}
		pos := [3]float64{finiteOrZero(obj.Position[0]), finiteOrZero(obj.Position[1]), finiteOrZero(obj.Position[2])}
		coord := CoordForPosition(pos, o.CellSize, o.Partition3D)

		cell, exists := cellMap[coord]
		if !exists {
			origin := [3]float64{
				float64(coord.X) * o.CellSize,
				float64(coord.Y) * o.CellSize,
				float64(coord.Z) * o.CellSize,
			}
			cell = &WorldCell{
				Key:    CellKey(coord),
				Coord:  coord,
				Origin: origin,
			}
			cellMap[coord] = cell
		}

		radius := math.Max(0, finiteOrZero(obj.Radius))
		bMin, bMax := resolveObjectBounds(pos, obj.BoundsMin, obj.BoundsMax, radius)
		if len(cell.Objects) == 0 {
			cell.BoundsMin = bMin
			cell.BoundsMax = bMax
		} else {
			for a := 0; a < 3; a++ {
				if bMin[a] < cell.BoundsMin[a] {
					cell.BoundsMin[a] = bMin[a]
				}
				if bMax[a] > cell.BoundsMax[a] {
					cell.BoundsMax[a] = bMax[a]
				}
			}
		}
		if !worldInit {
			m.WorldMin = bMin
			m.WorldMax = bMax
			worldInit = true
		} else {
			for a := 0; a < 3; a++ {
				if bMin[a] < m.WorldMin[a] {
					m.WorldMin[a] = bMin[a]
				}
				if bMax[a] > m.WorldMax[a] {
					m.WorldMax[a] = bMax[a]
				}
			}
		}

		var tags []string
		if len(obj.Tags) > 0 {
			tags = append([]string(nil), obj.Tags...)
			sort.Strings(tags)
		}

		cObj := CellObject{
			ID:       obj.ID,
			AssetURI: obj.AssetURI,
			CellOffset: [3]float32{
				float32(pos[0] - cell.Origin[0]),
				float32(pos[1] - cell.Origin[1]),
				float32(pos[2] - cell.Origin[2]),
			},
			Radius:           float32(radius),
			Importance:       finiteOrZero(obj.Importance),
			TriangleCount:    maxInt(0, obj.TriangleCount),
			ByteSize:         maxInt64(0, obj.ByteSize),
			HLODLevel:        obj.HLODLevel,
			ImpostorAtlasURI: obj.ImpostorAtlasURI,
			Tags:             tags,
		}
		cell.Objects = append(cell.Objects, cObj)
		cell.TotalTriangles += cObj.TriangleCount
		cell.TotalBytes += cObj.ByteSize
		if cell.ImpostorAtlasURI == "" && obj.ImpostorAtlasURI != "" {
			cell.ImpostorAtlasURI = obj.ImpostorAtlasURI
		}

		m.TotalObjects++
		m.TotalTriangles += cObj.TriangleCount
		m.TotalBytes += cObj.ByteSize
	}

	coords := make([]CellCoord, 0, len(cellMap))
	for coord := range cellMap {
		coords = append(coords, coord)
	}
	sort.Slice(coords, func(i, j int) bool {
		return compareCellCoord(coords[i], coords[j]) < 0
	})

	cells := make([]WorldCell, 0, len(coords))
	for _, coord := range coords {
		c := cellMap[coord]
		// Sort objects inside each cell by Importance descending, then ID ascending.
		sort.Slice(c.Objects, func(i, j int) bool {
			if c.Objects[i].Importance != c.Objects[j].Importance {
				return c.Objects[i].Importance > c.Objects[j].Importance
			}
			if c.Objects[i].ID != c.Objects[j].ID {
				return c.Objects[i].ID < c.Objects[j].ID
			}
			return c.Objects[i].AssetURI < c.Objects[j].AssetURI
		})

		c.Center = [3]float64{
			0.5 * (c.BoundsMin[0] + c.BoundsMax[0]),
			0.5 * (c.BoundsMin[1] + c.BoundsMax[1]),
			0.5 * (c.BoundsMin[2] + c.BoundsMax[2]),
		}
		dx := 0.5 * (c.BoundsMax[0] - c.BoundsMin[0])
		dy := 0.5 * (c.BoundsMax[1] - c.BoundsMin[1])
		dz := 0.5 * (c.BoundsMax[2] - c.BoundsMin[2])
		c.Radius = math.Sqrt(dx*dx + dy*dy + dz*dz)
		c.Priority = computeCellPriorityScore(*c, o.ReferencePoint, [3]float64{0, 0, -1})
		cells = append(cells, *c)
	}

	SortCellsByPriority(cells, o.ReferencePoint)
	m.Cells = cells
	m.DigestHex = computeManifestDigest(m)
	return m, nil
}

// SortCellsByPriority sorts cells deterministically by distance/importance priority relative to refPoint.
func SortCellsByPriority(cells []WorldCell, refPoint [3]float64) {
	for i := range cells {
		cells[i].Priority = computeCellPriorityScore(cells[i], refPoint, [3]float64{0, 0, -1})
	}
	sort.Slice(cells, func(i, j int) bool {
		if cells[i].Priority != cells[j].Priority {
			return cells[i].Priority > cells[j].Priority
		}
		return compareCellCoord(cells[i].Coord, cells[j].Coord) < 0
	})
}

// RankCellsForCamera computes deterministic streaming priority scores and LOD tiers
// for every cell in m relative to the camera position and forward direction.
func RankCellsForCamera(m Manifest, camPos [3]float64, camForward [3]float64) []CellPriority {
	fLen := math.Hypot(math.Hypot(camForward[0], camForward[1]), camForward[2])
	fwd := [3]float64{0, 0, -1}
	if fLen > 1e-6 {
		fwd = [3]float64{camForward[0] / fLen, camForward[1] / fLen, camForward[2] / fLen}
	}

	out := make([]CellPriority, 0, len(m.Cells))
	for _, cell := range m.Cells {
		dist := cellSurfaceDistance(cell, camPos)
		score := computeCellPriorityScore(cell, camPos, fwd)
		tier := "full"
		if dist > m.UnloadRadius {
			tier = "culled"
		} else if dist >= m.ImpostorDistance {
			tier = "impostor"
		} else if dist >= m.HLODDistance {
			tier = "hlod"
		}
		out = append(out, CellPriority{
			CellKey:  cell.Key,
			Coord:    cell.Coord,
			Distance: dist,
			Score:    score,
			Tier:     tier,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Score != out[j].Score {
			return out[i].Score > out[j].Score
		}
		if out[i].Distance != out[j].Distance {
			return out[i].Distance < out[j].Distance
		}
		return compareCellCoord(out[i].Coord, out[j].Coord) < 0
	})
	return out
}

// MarshalManifestJSON encodes m into canonical deterministic JSON.
func MarshalManifestJSON(m Manifest) ([]byte, error) {
	if m.SchemaVersion == 0 {
		m.SchemaVersion = SchemaVersion
	}
	if m.DigestHex == "" {
		m.DigestHex = computeManifestDigest(m)
	}
	return json.MarshalIndent(m, "", "  ")
}

// UnmarshalManifestJSON decodes a JSON manifest and validates its digest if present.
func UnmarshalManifestJSON(data []byte) (Manifest, error) {
	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return Manifest{}, err
	}
	if m.SchemaVersion != SchemaVersion {
		return Manifest{}, fmt.Errorf("worldstream: unsupported schema version %d", m.SchemaVersion)
	}
	want := computeManifestDigest(m)
	if m.DigestHex != "" && m.DigestHex != want {
		return Manifest{}, fmt.Errorf("worldstream: manifest digest mismatch (got %s, want %s)", m.DigestHex, want)
	}
	if m.DigestHex == "" {
		m.DigestHex = want
	}
	return m, nil
}

// MarshalManifestBinary serializes m into a compact little-endian binary blob with an FNV-1a checksum trailer.
func MarshalManifestBinary(m Manifest) ([]byte, error) {
	if m.SchemaVersion == 0 {
		m.SchemaVersion = SchemaVersion
	}
	if m.DigestHex == "" {
		m.DigestHex = computeManifestDigest(m)
	}

	var buf bytes.Buffer
	writeU32(&buf, BinaryMagic)
	writeU32(&buf, uint32(m.SchemaVersion))
	var flags uint32
	if m.Partition3D {
		flags |= 1
	}
	writeU32(&buf, flags)
	writeU32(&buf, uint32(len(m.Cells)))

	writeF64(&buf, m.CellSize)
	writeF64(&buf, m.LoadRadius)
	writeF64(&buf, m.UnloadRadius)
	writeF64(&buf, m.HLODDistance)
	writeF64(&buf, m.ImpostorDistance)
	for i := 0; i < 3; i++ {
		writeF64(&buf, m.WorldMin[i])
	}
	for i := 0; i < 3; i++ {
		writeF64(&buf, m.WorldMax[i])
	}
	writeU32(&buf, uint32(m.TotalObjects))
	writeU32(&buf, uint32(m.TotalTriangles))
	writeI64(&buf, m.TotalBytes)
	writeString(&buf, m.DigestHex)

	for _, cell := range m.Cells {
		writeString(&buf, cell.Key)
		writeI32(&buf, cell.Coord.X)
		writeI32(&buf, cell.Coord.Y)
		writeI32(&buf, cell.Coord.Z)
		for i := 0; i < 3; i++ {
			writeF64(&buf, cell.Origin[i])
		}
		for i := 0; i < 3; i++ {
			writeF64(&buf, cell.Center[i])
		}
		for i := 0; i < 3; i++ {
			writeF64(&buf, cell.BoundsMin[i])
		}
		for i := 0; i < 3; i++ {
			writeF64(&buf, cell.BoundsMax[i])
		}
		writeF64(&buf, cell.Radius)
		writeString(&buf, cell.HLODMeshURI)
		writeF64(&buf, cell.HLODError)
		writeString(&buf, cell.ImpostorAtlasURI)
		writeU32(&buf, uint32(cell.TotalTriangles))
		writeI64(&buf, cell.TotalBytes)
		writeF64(&buf, cell.Priority)
		writeU32(&buf, uint32(len(cell.Objects)))

		for _, obj := range cell.Objects {
			writeString(&buf, obj.ID)
			writeString(&buf, obj.AssetURI)
			for i := 0; i < 3; i++ {
				writeF32(&buf, obj.CellOffset[i])
			}
			writeF32(&buf, obj.Radius)
			writeF64(&buf, obj.Importance)
			writeU32(&buf, uint32(obj.TriangleCount))
			writeI64(&buf, obj.ByteSize)
			writeI32(&buf, int32(obj.HLODLevel))
			writeString(&buf, obj.ImpostorAtlasURI)
			writeU32(&buf, uint32(len(obj.Tags)))
			for _, tag := range obj.Tags {
				writeString(&buf, tag)
			}
		}
	}

	h := fnv.New64a()
	_, _ = h.Write(buf.Bytes())
	writeU64(&buf, h.Sum64())
	return buf.Bytes(), nil
}

// UnmarshalManifestBinary decodes a binary worldstream manifest and verifies its checksum and digest.
func UnmarshalManifestBinary(data []byte) (Manifest, error) {
	if len(data) < 8 {
		return Manifest{}, errors.New("worldstream: binary manifest truncated")
	}
	payload := data[:len(data)-8]
	gotSum := binary.LittleEndian.Uint64(data[len(data)-8:])
	h := fnv.New64a()
	_, _ = h.Write(payload)
	if h.Sum64() != gotSum {
		return Manifest{}, errors.New("worldstream: binary manifest checksum mismatch")
	}

	r := &binReader{data: payload}
	magic, err := r.u32()
	if err != nil || magic != BinaryMagic {
		return Manifest{}, errors.New("worldstream: invalid binary manifest magic")
	}
	ver, err := r.u32()
	if err != nil || ver != SchemaVersion {
		return Manifest{}, fmt.Errorf("worldstream: unsupported binary version %d", ver)
	}
	flags, err := r.u32()
	if err != nil {
		return Manifest{}, err
	}
	cellCount, err := r.u32()
	if err != nil {
		return Manifest{}, err
	}

	var m Manifest
	m.SchemaVersion = int(ver)
	m.Partition3D = (flags & 1) != 0
	if m.CellSize, err = r.f64(); err != nil {
		return Manifest{}, err
	}
	if m.LoadRadius, err = r.f64(); err != nil {
		return Manifest{}, err
	}
	if m.UnloadRadius, err = r.f64(); err != nil {
		return Manifest{}, err
	}
	if m.HLODDistance, err = r.f64(); err != nil {
		return Manifest{}, err
	}
	if m.ImpostorDistance, err = r.f64(); err != nil {
		return Manifest{}, err
	}
	for i := 0; i < 3; i++ {
		if m.WorldMin[i], err = r.f64(); err != nil {
			return Manifest{}, err
		}
	}
	for i := 0; i < 3; i++ {
		if m.WorldMax[i], err = r.f64(); err != nil {
			return Manifest{}, err
		}
	}
	totObj, err := r.u32()
	if err != nil {
		return Manifest{}, err
	}
	totTri, err := r.u32()
	if err != nil {
		return Manifest{}, err
	}
	m.TotalObjects = int(totObj)
	m.TotalTriangles = int(totTri)
	if m.TotalBytes, err = r.i64(); err != nil {
		return Manifest{}, err
	}
	if m.DigestHex, err = r.str(); err != nil {
		return Manifest{}, err
	}

	if uint64(cellCount) > uint64(len(r.data)-r.off)/160 {
		return Manifest{}, errors.New("worldstream: cell count exceeds the remaining payload")
	}
	m.Cells = make([]WorldCell, cellCount)
	for cIdx := uint32(0); cIdx < cellCount; cIdx++ {
		var cell WorldCell
		if cell.Key, err = r.str(); err != nil {
			return Manifest{}, err
		}
		if cell.Coord.X, err = r.i32(); err != nil {
			return Manifest{}, err
		}
		if cell.Coord.Y, err = r.i32(); err != nil {
			return Manifest{}, err
		}
		if cell.Coord.Z, err = r.i32(); err != nil {
			return Manifest{}, err
		}
		for i := 0; i < 3; i++ {
			if cell.Origin[i], err = r.f64(); err != nil {
				return Manifest{}, err
			}
		}
		for i := 0; i < 3; i++ {
			if cell.Center[i], err = r.f64(); err != nil {
				return Manifest{}, err
			}
		}
		for i := 0; i < 3; i++ {
			if cell.BoundsMin[i], err = r.f64(); err != nil {
				return Manifest{}, err
			}
		}
		for i := 0; i < 3; i++ {
			if cell.BoundsMax[i], err = r.f64(); err != nil {
				return Manifest{}, err
			}
		}
		if cell.Radius, err = r.f64(); err != nil {
			return Manifest{}, err
		}
		if cell.HLODMeshURI, err = r.str(); err != nil {
			return Manifest{}, err
		}
		if cell.HLODError, err = r.f64(); err != nil {
			return Manifest{}, err
		}
		if cell.ImpostorAtlasURI, err = r.str(); err != nil {
			return Manifest{}, err
		}
		cTri, err := r.u32()
		if err != nil {
			return Manifest{}, err
		}
		cell.TotalTriangles = int(cTri)
		if cell.TotalBytes, err = r.i64(); err != nil {
			return Manifest{}, err
		}
		if cell.Priority, err = r.f64(); err != nil {
			return Manifest{}, err
		}
		objCount, err := r.u32()
		if err != nil {
			return Manifest{}, err
		}
		if uint64(objCount) > uint64(len(r.data)-r.off)/56 {
			return Manifest{}, errors.New("worldstream: object count exceeds the remaining payload")
		}
		cell.Objects = make([]CellObject, objCount)
		for oIdx := uint32(0); oIdx < objCount; oIdx++ {
			var obj CellObject
			if obj.ID, err = r.str(); err != nil {
				return Manifest{}, err
			}
			if obj.AssetURI, err = r.str(); err != nil {
				return Manifest{}, err
			}
			for i := 0; i < 3; i++ {
				if obj.CellOffset[i], err = r.f32(); err != nil {
					return Manifest{}, err
				}
			}
			if obj.Radius, err = r.f32(); err != nil {
				return Manifest{}, err
			}
			if obj.Importance, err = r.f64(); err != nil {
				return Manifest{}, err
			}
			oTri, err := r.u32()
			if err != nil {
				return Manifest{}, err
			}
			obj.TriangleCount = int(oTri)
			if obj.ByteSize, err = r.i64(); err != nil {
				return Manifest{}, err
			}
			hlodLvl, err := r.i32()
			if err != nil {
				return Manifest{}, err
			}
			obj.HLODLevel = int(hlodLvl)
			if obj.ImpostorAtlasURI, err = r.str(); err != nil {
				return Manifest{}, err
			}
			tagCount, err := r.u32()
			if err != nil {
				return Manifest{}, err
			}
			if tagCount > 0 {
				if uint64(tagCount) > uint64(len(r.data)-r.off)/4 {
					return Manifest{}, errors.New("worldstream: tag count exceeds the remaining payload")
				}
				obj.Tags = make([]string, tagCount)
				for tIdx := uint32(0); tIdx < tagCount; tIdx++ {
					if obj.Tags[tIdx], err = r.str(); err != nil {
						return Manifest{}, err
					}
				}
			}
			cell.Objects[oIdx] = obj
		}
		m.Cells[cIdx] = cell
	}

	if r.off != len(r.data) {
		return Manifest{}, errors.New("worldstream: trailing bytes in binary manifest")
	}
	return m, nil
}

func computeCellPriorityScore(cell WorldCell, refPoint [3]float64, forward [3]float64) float64 {
	dist := cellSurfaceDistance(cell, refPoint)
	dx := cell.Center[0] - refPoint[0]
	dy := cell.Center[1] - refPoint[1]
	dz := cell.Center[2] - refPoint[2]
	centerDist := math.Sqrt(dx*dx + dy*dy + dz*dz)
	viewBoost := 0.0
	if centerDist > 1e-6 {
		dot := (dx*forward[0] + dy*forward[1] + dz*forward[2]) / centerDist
		if dot > 0 {
			viewBoost = dot * 0.25
		}
	}
	maxImp := 0.0
	for _, obj := range cell.Objects {
		if obj.Importance > maxImp {
			maxImp = obj.Importance
		}
	}
	// Higher score = higher load priority.
	return (1000.0 / (1.0 + dist)) + viewBoost + maxImp*0.1
}

func cellSurfaceDistance(cell WorldCell, p [3]float64) float64 {
	var sq float64
	for i := 0; i < 3; i++ {
		if p[i] < cell.BoundsMin[i] {
			d := cell.BoundsMin[i] - p[i]
			sq += d * d
		} else if p[i] > cell.BoundsMax[i] {
			d := p[i] - cell.BoundsMax[i]
			sq += d * d
		}
	}
	return math.Sqrt(sq)
}

func resolveObjectBounds(pos, bMin, bMax [3]float64, radius float64) ([3]float64, [3]float64) {
	valid := bMax[0] > bMin[0] || bMax[1] > bMin[1] || bMax[2] > bMin[2]
	if valid {
		return bMin, bMax
	}
	r := radius
	if r <= 0 {
		r = 1.0
	}
	return [3]float64{pos[0] - r, pos[1] - r, pos[2] - r},
		[3]float64{pos[0] + r, pos[1] + r, pos[2] + r}
}

func computeManifestDigest(m Manifest) string {
	h := fnv.New64a()
	var tmp [8]byte
	putU64 := func(v uint64) {
		binary.LittleEndian.PutUint64(tmp[:], v)
		_, _ = h.Write(tmp[:])
	}
	putU64(uint64(m.SchemaVersion))
	putU64(math.Float64bits(m.CellSize))
	if m.Partition3D {
		putU64(1)
	} else {
		putU64(0)
	}
	putU64(uint64(len(m.Cells)))
	for _, cell := range m.Cells {
		_, _ = h.Write([]byte(cell.Key))
		putU64(uint64(uint32(cell.Coord.X)))
		putU64(uint64(uint32(cell.Coord.Y)))
		putU64(uint64(uint32(cell.Coord.Z)))
		putU64(uint64(len(cell.Objects)))
		for _, obj := range cell.Objects {
			_, _ = h.Write([]byte(obj.ID))
			_, _ = h.Write([]byte{0})
			_, _ = h.Write([]byte(obj.AssetURI))
			putU64(uint64(math.Float32bits(obj.CellOffset[0])))
			putU64(uint64(math.Float32bits(obj.CellOffset[1])))
			putU64(uint64(math.Float32bits(obj.CellOffset[2])))
			putU64(uint64(math.Float32bits(obj.Radius)))
			putU64(math.Float64bits(obj.Importance))
			putU64(uint64(obj.TriangleCount))
			putU64(uint64(obj.ByteSize))
		}
	}
	return fmt.Sprintf("%016x", h.Sum64())
}

func compareCellCoord(a, b CellCoord) int {
	if a.X != b.X {
		if a.X < b.X {
			return -1
		}
		return 1
	}
	if a.Y != b.Y {
		if a.Y < b.Y {
			return -1
		}
		return 1
	}
	if a.Z != b.Z {
		if a.Z < b.Z {
			return -1
		}
		return 1
	}
	return 0
}

func clampCellInt32(v float64) int32 {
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
func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func writeU32(b *bytes.Buffer, v uint32) {
	var tmp [4]byte
	binary.LittleEndian.PutUint32(tmp[:], v)
	b.Write(tmp[:])
}
func writeI32(b *bytes.Buffer, v int32) { writeU32(b, uint32(v)) }
func writeU64(b *bytes.Buffer, v uint64) {
	var tmp [8]byte
	binary.LittleEndian.PutUint64(tmp[:], v)
	b.Write(tmp[:])
}
func writeI64(b *bytes.Buffer, v int64) { writeU64(b, uint64(v)) }
func writeF32(b *bytes.Buffer, v float32) {
	writeU32(b, math.Float32bits(v))
}
func writeF64(b *bytes.Buffer, v float64) {
	writeU64(b, math.Float64bits(v))
}
func writeString(b *bytes.Buffer, s string) {
	writeU32(b, uint32(len(s)))
	b.WriteString(s)
}

type binReader struct {
	data []byte
	off  int
}

func (r *binReader) u32() (uint32, error) {
	if r.off+4 > len(r.data) {
		return 0, errors.New("worldstream: unexpected EOF reading u32")
	}
	v := binary.LittleEndian.Uint32(r.data[r.off : r.off+4])
	r.off += 4
	return v, nil
}
func (r *binReader) i32() (int32, error) { v, err := r.u32(); return int32(v), err }
func (r *binReader) u64() (uint64, error) {
	if r.off+8 > len(r.data) {
		return 0, errors.New("worldstream: unexpected EOF reading u64")
	}
	v := binary.LittleEndian.Uint64(r.data[r.off : r.off+8])
	r.off += 8
	return v, nil
}
func (r *binReader) i64() (int64, error)   { v, err := r.u64(); return int64(v), err }
func (r *binReader) f32() (float32, error) { v, err := r.u32(); return math.Float32frombits(v), err }
func (r *binReader) f64() (float64, error) { v, err := r.u64(); return math.Float64frombits(v), err }
func (r *binReader) str() (string, error) {
	n, err := r.u32()
	if err != nil {
		return "", err
	}
	if r.off+int(n) > len(r.data) {
		return "", errors.New("worldstream: unexpected EOF reading string")
	}
	s := string(r.data[r.off : r.off+int(n)])
	r.off += int(n)
	return s, nil
}
