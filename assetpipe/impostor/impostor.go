// Package impostor provides deterministic octahedral impostor atlas projection,
// hemisphere and full-sphere direction encoding/decoding, quantized UV lookup,
// and baking metadata for distant 3D object rendering.
package impostor

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"math"
)

// OctahedralMode selects between upper-hemisphere and full-sphere octahedral mapping.
type OctahedralMode string

const (
	// ModeHemisphere maps the Y >= 0 upper hemisphere bijectively onto [0, 1]^2
	// using hemi-octahedral 45-degree rotation (optimal texel utilization for grounded props).
	ModeHemisphere OctahedralMode = "hemisphere"
	// ModeFullSphere maps the entire 3D unit sphere onto [0, 1]^2 using standard octahedral folding.
	ModeFullSphere OctahedralMode = "full-sphere"

	// GridBinaryMagic identifies a binary octahedral impostor metadata blob ("GOIM").
	GridBinaryMagic uint32 = 0x4D494F47
	// GridBinaryVersion versions the binary octahedral metadata format.
	GridBinaryVersion uint32 = 1

	defaultGridSize  = 8
	defaultAtlasSize = 1024
	defaultPadding   = 2
	defaultAlpha     = 0.5
)

// GridOptions configures an OctahedralGrid atlas layout and baking cameras.
type GridOptions struct {
	Mode           OctahedralMode `json:"mode,omitempty"`
	GridSize       int            `json:"gridSize,omitempty"`
	AtlasSize      int            `json:"atlasSize,omitempty"`
	PaddingTexels  int            `json:"paddingTexels,omitempty"`
	BoundingRadius float64        `json:"boundingRadius,omitempty"`
	Center         [3]float64     `json:"center,omitempty"`
	AlphaCutoff    float32        `json:"alphaCutoff,omitempty"`
	ViewDistance   float64        `json:"viewDistance,omitempty"`
}

func (o GridOptions) normalized() GridOptions {
	out := o
	if out.Mode != ModeFullSphere {
		out.Mode = ModeHemisphere
	}
	if out.GridSize <= 0 {
		out.GridSize = defaultGridSize
	}
	if out.GridSize < 2 {
		out.GridSize = 2
	}
	if out.GridSize > 64 {
		out.GridSize = 64
	}
	if out.AtlasSize <= 0 {
		out.AtlasSize = defaultAtlasSize
	}
	if out.AtlasSize < out.GridSize*4 {
		out.AtlasSize = out.GridSize * 4
	}
	if out.AtlasSize > 8192 {
		out.AtlasSize = 8192
	}
	if out.PaddingTexels < 0 {
		out.PaddingTexels = 0
	}
	tileSize := out.AtlasSize / out.GridSize
	if out.PaddingTexels == 0 && o.PaddingTexels == 0 && tileSize >= 16 {
		out.PaddingTexels = defaultPadding
	}
	if out.PaddingTexels*2 >= tileSize {
		out.PaddingTexels = maxInt(0, tileSize/4-1)
	}
	if !isFinite(out.BoundingRadius) || out.BoundingRadius <= 0 {
		out.BoundingRadius = 1.0
	}
	if out.AlphaCutoff <= 0 || out.AlphaCutoff > 1 || math.IsNaN(float64(out.AlphaCutoff)) {
		out.AlphaCutoff = defaultAlpha
	}
	if !isFinite(out.ViewDistance) || out.ViewDistance <= out.BoundingRadius {
		out.ViewDistance = out.BoundingRadius * 2.5
	}
	for i := 0; i < 3; i++ {
		if !isFinite(out.Center[i]) {
			out.Center[i] = 0
		}
	}
	return out
}

// OctahedralView describes one baked cell camera and atlas sub-rectangle inside an OctahedralGrid.
type OctahedralView struct {
	Index          int         `json:"index"`
	GX             int         `json:"gx"`
	GY             int         `json:"gy"`
	UV             [2]float64  `json:"uv"`
	Direction      [3]float64  `json:"direction"`
	Forward        [3]float64  `json:"forward"`
	Right          [3]float64  `json:"right"`
	Up             [3]float64  `json:"up"`
	TileRectPixels [4]int      `json:"tileRectPixels"` // [x, y, width, height]
	UVRect         [4]float32  `json:"uvRect"`         // [uMin, vMin, uScale, vScale]
	ViewMatrix     [16]float32 `json:"viewMatrix"`
	ProjMatrix     [16]float32 `json:"projMatrix"`
}

// OctahedralGrid holds the deterministic baking layout and lookup tables for an impostor atlas.
type OctahedralGrid struct {
	Mode           OctahedralMode   `json:"mode"`
	GridSize       int              `json:"gridSize"`
	AtlasSize      int              `json:"atlasSize"`
	TileSize       int              `json:"tileSize"`
	PaddingTexels  int              `json:"paddingTexels"`
	BoundingRadius float64          `json:"boundingRadius"`
	Center         [3]float64       `json:"center"`
	AlphaCutoff    float32          `json:"alphaCutoff"`
	ViewDistance   float64          `json:"viewDistance"`
	Views          []OctahedralView `json:"views"`
	DigestHex      string           `json:"digestHex"`
}

// QuantizedLookup holds the runtime atlas sampling indices, weights, and quantized UVs
// for a given camera-to-object view direction.
type QuantizedLookup struct {
	OctUV        [2]float64    `json:"octUv"`
	QuantizedUV  [2]uint16     `json:"quantizedUv"`
	GridCoord    [2]float64    `json:"gridCoord"`
	PrimaryCell  [2]int        `json:"primaryCell"`
	TileIndices  [4]int        `json:"tileIndices"`
	BlendWeights [4]float32    `json:"blendWeights"`
	TileUVRects  [4][4]float32 `json:"tileUvRects"`
}

// EncodeDirection maps a 3D unit vector (Y-up) to normalized [0, 1]^2 octahedral UV.
func EncodeDirection(dir [3]float64, mode OctahedralMode) [2]float64 {
	nx, ny, nz := normalize3(dir[0], dir[1], dir[2])
	if mode != ModeFullSphere {
		// Hemi-octahedral mapping on Y >= 0.
		if ny < 0 {
			ny = 0
			nx, _, nz = normalize3(nx, 0, nz)
		}
		l1 := math.Abs(nx) + math.Abs(ny) + math.Abs(nz)
		if l1 <= 1e-12 {
			return [2]float64{0.5, 0.5}
		}
		px := nx / l1
		pz := nz / l1
		ox := px + pz
		oy := px - pz
		return [2]float64{clamp01(ox*0.5 + 0.5), clamp01(oy*0.5 + 0.5)}
	}

	// Full-sphere octahedral mapping (Y-up, folding along Y < 0).
	l1 := math.Abs(nx) + math.Abs(ny) + math.Abs(nz)
	if l1 <= 1e-12 {
		return [2]float64{0.5, 0.5}
	}
	ox := nx / l1
	oz := nz / l1
	if ny < 0 {
		tx := (1.0 - math.Abs(oz)) * signNotZero(ox)
		tz := (1.0 - math.Abs(ox)) * signNotZero(oz)
		ox, oz = tx, tz
	}
	return [2]float64{clamp01(ox*0.5 + 0.5), clamp01(oz*0.5 + 0.5)}
}

// DecodeDirection maps normalized [0, 1]^2 octahedral UV back to a Y-up 3D unit vector.
func DecodeDirection(uv [2]float64, mode OctahedralMode) [3]float64 {
	u := clamp01(uv[0])
	v := clamp01(uv[1])
	if mode != ModeFullSphere {
		ox := u*2.0 - 1.0
		oy := v*2.0 - 1.0
		px := (ox + oy) * 0.5
		pz := (ox - oy) * 0.5
		py := math.Max(0.0, 1.0-math.Abs(px)-math.Abs(pz))
		nx, ny, nz := normalize3(px, py, pz)
		return [3]float64{nx, ny, nz}
	}

	fx := u*2.0 - 1.0
	fz := v*2.0 - 1.0
	fy := 1.0 - math.Abs(fx) - math.Abs(fz)
	x, z := fx, fz
	if fy < 0 {
		x = (1.0 - math.Abs(fz)) * signNotZero(fx)
		z = (1.0 - math.Abs(fx)) * signNotZero(fz)
	}
	nx, ny, nz := normalize3(x, fy, z)
	return [3]float64{nx, ny, nz}
}

// QuantizeOctahedralUV quantizes normalized [0, 1]^2 octahedral coordinates into 16-bit unorm values.
func QuantizeOctahedralUV(uv [2]float64) [2]uint16 {
	return [2]uint16{
		uint16(math.Round(clamp01(uv[0]) * 65535.0)),
		uint16(math.Round(clamp01(uv[1]) * 65535.0)),
	}
}

// DequantizeOctahedralUV converts 16-bit unorm octahedral coordinates back to [0, 1]^2 floats.
func DequantizeOctahedralUV(q [2]uint16) [2]float64 {
	return [2]float64{
		float64(q[0]) / 65535.0,
		float64(q[1]) / 65535.0,
	}
}

// NewOctahedralGrid constructs a deterministic OctahedralGrid with precomputed capture
// cameras, projection matrices, and padded atlas UV sub-rectangles.
func NewOctahedralGrid(opts GridOptions) (OctahedralGrid, error) {
	o := opts.normalized()
	tileSize := o.AtlasSize / o.GridSize
	if tileSize <= o.PaddingTexels*2 {
		return OctahedralGrid{}, errors.New("impostor: atlas tile size too small for padding")
	}

	grid := OctahedralGrid{
		Mode:           o.Mode,
		GridSize:       o.GridSize,
		AtlasSize:      o.AtlasSize,
		TileSize:       tileSize,
		PaddingTexels:  o.PaddingTexels,
		BoundingRadius: o.BoundingRadius,
		Center:         o.Center,
		AlphaCutoff:    o.AlphaCutoff,
		ViewDistance:   o.ViewDistance,
		Views:          make([]OctahedralView, 0, o.GridSize*o.GridSize),
	}

	atlasF := float64(o.AtlasSize)
	inner := float64(tileSize - o.PaddingTexels*2)
	uScale := float32(inner / atlasF)
	vScale := float32(inner / atlasF)

	near := math.Max(0.01, o.ViewDistance-o.BoundingRadius)
	far := o.ViewDistance + o.BoundingRadius
	proj := orthoWebGPUMatrix(-o.BoundingRadius, o.BoundingRadius, -o.BoundingRadius, o.BoundingRadius, near, far)

	denom := float64(o.GridSize - 1)
	for gy := 0; gy < o.GridSize; gy++ {
		v := float64(gy) / denom
		for gx := 0; gx < o.GridSize; gx++ {
			u := float64(gx) / denom
			dir := DecodeDirection([2]float64{u, v}, o.Mode)
			fwd := [3]float64{-dir[0], -dir[1], -dir[2]}
			right, up := orthonormalBasis(fwd)

			eye := [3]float64{
				dir[0] * o.ViewDistance,
				dir[1] * o.ViewDistance,
				dir[2] * o.ViewDistance,
			}
			viewMat := lookBasisMatrix(eye, right, up, fwd)

			px := gx * tileSize
			py := gy * tileSize
			uMin := float32(float64(px+o.PaddingTexels) / atlasF)
			vMin := float32(float64(py+o.PaddingTexels) / atlasF)

			grid.Views = append(grid.Views, OctahedralView{
				Index:          gy*o.GridSize + gx,
				GX:             gx,
				GY:             gy,
				UV:             [2]float64{u, v},
				Direction:      dir,
				Forward:        fwd,
				Right:          right,
				Up:             up,
				TileRectPixels: [4]int{px, py, tileSize, tileSize},
				UVRect:         [4]float32{uMin, vMin, uScale, vScale},
				ViewMatrix:     viewMat,
				ProjMatrix:     proj,
			})
		}
	}

	grid.DigestHex = computeGridDigest(grid)
	return grid, nil
}

// Lookup computes the quantized octahedral UV, surrounding 4 grid tile indices,
// normalized bilinear blend weights, and atlas UV sub-rectangles for viewDir
// (pointing from object center toward the camera).
func (g OctahedralGrid) Lookup(viewDir [3]float64) QuantizedLookup {
	if g.GridSize < 2 || len(g.Views) < g.GridSize*g.GridSize {
		return QuantizedLookup{}
	}
	octUV := EncodeDirection(viewDir, g.Mode)
	qUV := QuantizeOctahedralUV(octUV)
	// Use dequantized UV for grid coordinate so CPU/GPU quantized path is bit-consistent.
	dqUV := DequantizeOctahedralUV(qUV)

	maxIdx := g.GridSize - 1
	gxF := dqUV[0] * float64(maxIdx)
	gyF := dqUV[1] * float64(maxIdx)

	x0 := int(math.Floor(gxF))
	y0 := int(math.Floor(gyF))
	if x0 < 0 {
		x0 = 0
	} else if x0 >= maxIdx {
		x0 = maxIdx - 1
	}
	if y0 < 0 {
		y0 = 0
	} else if y0 >= maxIdx {
		y0 = maxIdx - 1
	}
	x1 := x0 + 1
	y1 := y0 + 1

	fx := clamp01(gxF - float64(x0))
	fy := clamp01(gyF - float64(y0))

	i00 := y0*g.GridSize + x0
	i10 := y0*g.GridSize + x1
	i01 := y1*g.GridSize + x0
	i11 := y1*g.GridSize + x1

	w00 := float32((1.0 - fx) * (1.0 - fy))
	w10 := float32(fx * (1.0 - fy))
	w01 := float32((1.0 - fx) * fy)
	w11 := float32(fx * fy)

	primaryX := x0
	if fx >= 0.5 {
		primaryX = x1
	}
	primaryY := y0
	if fy >= 0.5 {
		primaryY = y1
	}

	return QuantizedLookup{
		OctUV:        octUV,
		QuantizedUV:  qUV,
		GridCoord:    [2]float64{gxF, gyF},
		PrimaryCell:  [2]int{primaryX, primaryY},
		TileIndices:  [4]int{i00, i10, i01, i11},
		BlendWeights: [4]float32{w00, w10, w01, w11},
		TileUVRects: [4][4]float32{
			g.Views[i00].UVRect,
			g.Views[i10].UVRect,
			g.Views[i01].UVRect,
			g.Views[i11].UVRect,
		},
	}
}

// MarshalGridJSON encodes g into deterministic JSON.
func MarshalGridJSON(g OctahedralGrid) ([]byte, error) {
	if g.DigestHex == "" {
		g.DigestHex = computeGridDigest(g)
	}
	return json.MarshalIndent(g, "", "  ")
}

// UnmarshalGridJSON decodes an OctahedralGrid from JSON and verifies its digest.
func UnmarshalGridJSON(data []byte) (OctahedralGrid, error) {
	var g OctahedralGrid
	if err := json.Unmarshal(data, &g); err != nil {
		return OctahedralGrid{}, err
	}
	want := computeGridDigest(g)
	if g.DigestHex != "" && g.DigestHex != want {
		return OctahedralGrid{}, fmt.Errorf("impostor: digest mismatch (got %s, want %s)", g.DigestHex, want)
	}
	if g.DigestHex == "" {
		g.DigestHex = want
	}
	return g, nil
}

// MarshalGridBinary serializes g into a compact little-endian binary blob with an FNV-1a checksum.
func MarshalGridBinary(g OctahedralGrid) ([]byte, error) {
	if g.DigestHex == "" {
		g.DigestHex = computeGridDigest(g)
	}
	var buf bytes.Buffer
	writeU32(&buf, GridBinaryMagic)
	writeU32(&buf, GridBinaryVersion)
	var modeCode uint32
	if g.Mode == ModeFullSphere {
		modeCode = 1
	}
	writeU32(&buf, modeCode)
	writeU32(&buf, uint32(g.GridSize))
	writeU32(&buf, uint32(g.AtlasSize))
	writeU32(&buf, uint32(g.TileSize))
	writeU32(&buf, uint32(g.PaddingTexels))
	writeF64(&buf, g.BoundingRadius)
	for i := 0; i < 3; i++ {
		writeF64(&buf, g.Center[i])
	}
	writeF32(&buf, g.AlphaCutoff)
	writeF64(&buf, g.ViewDistance)
	writeString(&buf, g.DigestHex)
	writeU32(&buf, uint32(len(g.Views)))
	for _, v := range g.Views {
		writeU32(&buf, uint32(v.Index))
		writeU32(&buf, uint32(v.GX))
		writeU32(&buf, uint32(v.GY))
		writeF64(&buf, v.UV[0])
		writeF64(&buf, v.UV[1])
		for i := 0; i < 3; i++ {
			writeF64(&buf, v.Direction[i])
		}
		for i := 0; i < 3; i++ {
			writeF64(&buf, v.Forward[i])
		}
		for i := 0; i < 3; i++ {
			writeF64(&buf, v.Right[i])
		}
		for i := 0; i < 3; i++ {
			writeF64(&buf, v.Up[i])
		}
		for i := 0; i < 4; i++ {
			writeU32(&buf, uint32(v.TileRectPixels[i]))
		}
		for i := 0; i < 4; i++ {
			writeF32(&buf, v.UVRect[i])
		}
		for i := 0; i < 16; i++ {
			writeF32(&buf, v.ViewMatrix[i])
		}
		for i := 0; i < 16; i++ {
			writeF32(&buf, v.ProjMatrix[i])
		}
	}

	h := fnv.New64a()
	_, _ = h.Write(buf.Bytes())
	var sum [8]byte
	binary.LittleEndian.PutUint64(sum[:], h.Sum64())
	buf.Write(sum[:])
	return buf.Bytes(), nil
}

// UnmarshalGridBinary decodes a binary OctahedralGrid and verifies its FNV-1a checksum.
func UnmarshalGridBinary(data []byte) (OctahedralGrid, error) {
	if len(data) < 16 {
		return OctahedralGrid{}, errors.New("impostor: binary grid truncated")
	}
	payload := data[:len(data)-8]
	gotSum := binary.LittleEndian.Uint64(data[len(data)-8:])
	h := fnv.New64a()
	_, _ = h.Write(payload)
	if h.Sum64() != gotSum {
		return OctahedralGrid{}, errors.New("impostor: binary grid checksum mismatch")
	}

	r := &binReader{data: payload}
	magic, err := r.u32()
	if err != nil || magic != GridBinaryMagic {
		return OctahedralGrid{}, errors.New("impostor: invalid binary grid magic")
	}
	ver, err := r.u32()
	if err != nil || ver != GridBinaryVersion {
		return OctahedralGrid{}, errors.New("impostor: unsupported binary grid version")
	}
	modeCode, err := r.u32()
	if err != nil {
		return OctahedralGrid{}, err
	}
	var g OctahedralGrid
	if modeCode == 1 {
		g.Mode = ModeFullSphere
	} else {
		g.Mode = ModeHemisphere
	}
	gs, err := r.u32()
	if err != nil {
		return OctahedralGrid{}, err
	}
	as, err := r.u32()
	if err != nil {
		return OctahedralGrid{}, err
	}
	ts, err := r.u32()
	if err != nil {
		return OctahedralGrid{}, err
	}
	pt, err := r.u32()
	if err != nil {
		return OctahedralGrid{}, err
	}
	g.GridSize, g.AtlasSize, g.TileSize, g.PaddingTexels = int(gs), int(as), int(ts), int(pt)
	if g.BoundingRadius, err = r.f64(); err != nil {
		return OctahedralGrid{}, err
	}
	for i := 0; i < 3; i++ {
		if g.Center[i], err = r.f64(); err != nil {
			return OctahedralGrid{}, err
		}
	}
	if g.AlphaCutoff, err = r.f32(); err != nil {
		return OctahedralGrid{}, err
	}
	if g.ViewDistance, err = r.f64(); err != nil {
		return OctahedralGrid{}, err
	}
	if g.DigestHex, err = r.str(); err != nil {
		return OctahedralGrid{}, err
	}
	viewCount, err := r.u32()
	if err != nil {
		return OctahedralGrid{}, err
	}
	if uint64(viewCount) > uint64(len(r.data)-r.off)/284 {
		return OctahedralGrid{}, errors.New("impostor: view count exceeds the remaining payload")
	}
	g.Views = make([]OctahedralView, viewCount)
	for vi := uint32(0); vi < viewCount; vi++ {
		var v OctahedralView
		idx, err := r.u32()
		if err != nil {
			return OctahedralGrid{}, err
		}
		gx, err := r.u32()
		if err != nil {
			return OctahedralGrid{}, err
		}
		gy, err := r.u32()
		if err != nil {
			return OctahedralGrid{}, err
		}
		v.Index, v.GX, v.GY = int(idx), int(gx), int(gy)
		if v.UV[0], err = r.f64(); err != nil {
			return OctahedralGrid{}, err
		}
		if v.UV[1], err = r.f64(); err != nil {
			return OctahedralGrid{}, err
		}
		for i := 0; i < 3; i++ {
			if v.Direction[i], err = r.f64(); err != nil {
				return OctahedralGrid{}, err
			}
		}
		for i := 0; i < 3; i++ {
			if v.Forward[i], err = r.f64(); err != nil {
				return OctahedralGrid{}, err
			}
		}
		for i := 0; i < 3; i++ {
			if v.Right[i], err = r.f64(); err != nil {
				return OctahedralGrid{}, err
			}
		}
		for i := 0; i < 3; i++ {
			if v.Up[i], err = r.f64(); err != nil {
				return OctahedralGrid{}, err
			}
		}
		for i := 0; i < 4; i++ {
			val, err := r.u32()
			if err != nil {
				return OctahedralGrid{}, err
			}
			v.TileRectPixels[i] = int(val)
		}
		for i := 0; i < 4; i++ {
			if v.UVRect[i], err = r.f32(); err != nil {
				return OctahedralGrid{}, err
			}
		}
		for i := 0; i < 16; i++ {
			if v.ViewMatrix[i], err = r.f32(); err != nil {
				return OctahedralGrid{}, err
			}
		}
		for i := 0; i < 16; i++ {
			if v.ProjMatrix[i], err = r.f32(); err != nil {
				return OctahedralGrid{}, err
			}
		}
		g.Views[vi] = v
	}
	if r.off != len(r.data) {
		return OctahedralGrid{}, errors.New("impostor: trailing bytes in binary grid")
	}
	return g, nil
}

func orthonormalBasis(fwd [3]float64) (right, up [3]float64) {
	refUp := [3]float64{0, 1, 0}
	if math.Abs(fwd[1]) > 0.99 {
		refUp = [3]float64{0, 0, 1}
		if fwd[1] > 0 {
			refUp = [3]float64{0, 0, -1}
		}
	}
	// right = normalize(cross(fwd, refUp))
	rx := fwd[1]*refUp[2] - fwd[2]*refUp[1]
	ry := fwd[2]*refUp[0] - fwd[0]*refUp[2]
	rz := fwd[0]*refUp[1] - fwd[1]*refUp[0]
	rx, ry, rz = normalize3(rx, ry, rz)
	// up = normalize(cross(right, fwd))
	ux := ry*fwd[2] - rz*fwd[1]
	uy := rz*fwd[0] - rx*fwd[2]
	uz := rx*fwd[1] - ry*fwd[0]
	ux, uy, uz = normalize3(ux, uy, uz)
	return [3]float64{rx, ry, rz}, [3]float64{ux, uy, uz}
}

func lookBasisMatrix(eye, right, up, fwd [3]float64) [16]float32 {
	tx := -(right[0]*eye[0] + right[1]*eye[1] + right[2]*eye[2])
	ty := -(up[0]*eye[0] + up[1]*eye[1] + up[2]*eye[2])
	tz := fwd[0]*eye[0] + fwd[1]*eye[1] + fwd[2]*eye[2]
	return [16]float32{
		float32(right[0]), float32(up[0]), float32(-fwd[0]), 0,
		float32(right[1]), float32(up[1]), float32(-fwd[1]), 0,
		float32(right[2]), float32(up[2]), float32(-fwd[2]), 0,
		float32(tx), float32(ty), float32(tz), 1,
	}
}

func orthoWebGPUMatrix(left, right, bottom, top, near, far float64) [16]float32 {
	rl := 1.0 / (right - left)
	tb := 1.0 / (top - bottom)
	fn := 1.0 / (far - near)
	return [16]float32{
		float32(2.0 * rl), 0, 0, 0,
		0, float32(2.0 * tb), 0, 0,
		0, 0, float32(-fn), 0,
		float32(-(right + left) * rl), float32(-(top + bottom) * tb), float32(-near * fn), 1,
	}
}

func computeGridDigest(g OctahedralGrid) string {
	h := fnv.New64a()
	_, _ = h.Write([]byte(g.Mode))
	var tmp [8]byte
	putU64 := func(v uint64) {
		binary.LittleEndian.PutUint64(tmp[:], v)
		_, _ = h.Write(tmp[:])
	}
	putU64(uint64(g.GridSize))
	putU64(uint64(g.AtlasSize))
	putU64(uint64(g.TileSize))
	putU64(uint64(g.PaddingTexels))
	putU64(math.Float64bits(g.BoundingRadius))
	putU64(uint64(math.Float32bits(g.AlphaCutoff)))
	putU64(math.Float64bits(g.ViewDistance))
	for _, v := range g.Views {
		putU64(uint64(v.Index))
		putU64(math.Float64bits(v.Direction[0]))
		putU64(math.Float64bits(v.Direction[1]))
		putU64(math.Float64bits(v.Direction[2]))
		for _, r := range v.UVRect {
			putU64(uint64(math.Float32bits(r)))
		}
	}
	return fmt.Sprintf("%016x", h.Sum64())
}

func normalize3(x, y, z float64) (float64, float64, float64) {
	l := math.Sqrt(x*x + y*y + z*z)
	if !isFinite(l) || l <= 1e-12 {
		return 0, 1, 0
	}
	return x / l, y / l, z / l
}

func signNotZero(v float64) float64 {
	if v >= 0 {
		return 1.0
	}
	return -1.0
}

func clamp01(v float64) float64 {
	if !isFinite(v) || v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func isFinite(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }
func maxInt(a, b int) int {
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
func writeF32(b *bytes.Buffer, v float32) { writeU32(b, math.Float32bits(v)) }
func writeF64(b *bytes.Buffer, v float64) {
	var tmp [8]byte
	binary.LittleEndian.PutUint64(tmp[:], math.Float64bits(v))
	b.Write(tmp[:])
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
		return 0, errors.New("impostor: unexpected EOF")
	}
	v := binary.LittleEndian.Uint32(r.data[r.off : r.off+4])
	r.off += 4
	return v, nil
}
func (r *binReader) f32() (float32, error) { v, err := r.u32(); return math.Float32frombits(v), err }
func (r *binReader) f64() (float64, error) {
	if r.off+8 > len(r.data) {
		return 0, errors.New("impostor: unexpected EOF")
	}
	v := binary.LittleEndian.Uint64(r.data[r.off : r.off+8])
	r.off += 8
	return math.Float64frombits(v), nil
}
func (r *binReader) str() (string, error) {
	n, err := r.u32()
	if err != nil {
		return "", err
	}
	if r.off+int(n) > len(r.data) {
		return "", errors.New("impostor: unexpected EOF reading string")
	}
	s := string(r.data[r.off : r.off+int(n)])
	r.off += int(n)
	return s, nil
}
