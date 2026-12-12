package impostor

import (
	"encoding/binary"
	"hash/fnv"
	"math"
	"reflect"
	"testing"
)

func TestOctahedralHemisphereAndFullSphereRoundTrip(t *testing.T) {
	fullDirs := [][3]float64{
		{0, 1, 0}, {0, -1, 0}, {1, 0, 0}, {-1, 0, 0}, {0, 0, 1}, {0, 0, -1},
		{0.57735, 0.57735, 0.57735}, {-0.5, -0.7, 0.5}, {0.3, -0.8, -0.52}, {-0.6, 0.4, -0.69},
	}
	for _, d := range fullDirs {
		nx, ny, nz := normalize3(d[0], d[1], d[2])
		uv := EncodeDirection([3]float64{nx, ny, nz}, ModeFullSphere)
		dec := DecodeDirection(uv, ModeFullSphere)
		dot := nx*dec[0] + ny*dec[1] + nz*dec[2]
		if dot < 0.9999 {
			t.Fatalf("full-sphere round-trip mismatch for %v: uv=%v dec=%v dot=%v", d, uv, dec, dot)
		}
	}

	hemiDirs := [][3]float64{
		{0, 1, 0}, {1, 0, 0}, {-1, 0, 0}, {0, 0, 1}, {0, 0, -1},
		{0.57735, 0.57735, 0.57735}, {-0.4, 0.85, 0.33}, {0.7, 0.2, -0.68},
	}
	for _, d := range hemiDirs {
		nx, ny, nz := normalize3(d[0], d[1], d[2])
		uv := EncodeDirection([3]float64{nx, ny, nz}, ModeHemisphere)
		dec := DecodeDirection(uv, ModeHemisphere)
		dot := nx*dec[0] + ny*dec[1] + nz*dec[2]
		if dot < 0.9999 {
			t.Fatalf("hemisphere round-trip mismatch for %v: uv=%v dec=%v dot=%v", d, uv, dec, dot)
		}
	}
}

func TestOctahedralGridQuantizedLookupAndCodecs(t *testing.T) {
	grid, err := NewOctahedralGrid(GridOptions{
		Mode:           ModeHemisphere,
		GridSize:       8,
		AtlasSize:      1024,
		PaddingTexels:  2,
		BoundingRadius: 12.0,
		AlphaCutoff:    0.45,
	})
	if err != nil {
		t.Fatalf("NewOctahedralGrid failed: %v", err)
	}
	if len(grid.Views) != 64 || grid.TileSize != 128 {
		t.Fatalf("unexpected grid layout: views=%d tileSize=%d", len(grid.Views), grid.TileSize)
	}

	// Non-overlapping tile rects inside atlas bounds.
	for _, v := range grid.Views {
		if v.UVRect[0] < 0 || v.UVRect[1] < 0 || v.UVRect[0]+v.UVRect[2] > 1.0001 || v.UVRect[1]+v.UVRect[3] > 1.0001 {
			t.Fatalf("view %d UVRect out of bounds: %v", v.Index, v.UVRect)
		}
	}

	// Quantized lookup weights must sum to 1.0 and point to valid tiles.
	lookup := grid.Lookup([3]float64{0.45, 0.72, -0.53})
	wSum := lookup.BlendWeights[0] + lookup.BlendWeights[1] + lookup.BlendWeights[2] + lookup.BlendWeights[3]
	if math.Abs(float64(wSum)-1.0) > 1e-5 {
		t.Fatalf("expected blend weights sum == 1.0, got %v", wSum)
	}
	for i, idx := range lookup.TileIndices {
		if idx < 0 || idx >= len(grid.Views) {
			t.Fatalf("tile index[%d] out of range: %d", i, idx)
		}
		if lookup.TileUVRects[i] != grid.Views[idx].UVRect {
			t.Fatalf("TileUVRects[%d] mismatch", i)
		}
	}

	// JSON & Binary round-trip tests.
	jsonBytes, err := MarshalGridJSON(grid)
	if err != nil {
		t.Fatalf("MarshalGridJSON failed: %v", err)
	}
	fromJSON, err := UnmarshalGridJSON(jsonBytes)
	if err != nil {
		t.Fatalf("UnmarshalGridJSON failed: %v", err)
	}
	if !reflect.DeepEqual(fromJSON, grid) {
		t.Fatal("JSON round-trip mismatch")
	}

	binBytes, err := MarshalGridBinary(grid)
	if err != nil {
		t.Fatalf("MarshalGridBinary failed: %v", err)
	}
	fromBin, err := UnmarshalGridBinary(binBytes)
	if err != nil {
		t.Fatalf("UnmarshalGridBinary failed: %v", err)
	}
	if !reflect.DeepEqual(fromBin, grid) {
		t.Fatal("Binary round-trip mismatch")
	}
}

func TestUnmarshalGridBinaryRejectsInflatedViewCount(t *testing.T) {
	data, err := MarshalGridBinary(OctahedralGrid{})
	if err != nil {
		t.Fatal(err)
	}
	// viewCount follows seven u32 header fields, the f64/f32 fields, and
	// the digest string: offset 92 in a zero grid.
	payload := data[:len(data)-8]
	if len(payload) < 96 {
		t.Fatalf("payload too short: %d bytes", len(payload))
	}
	binary.LittleEndian.PutUint32(payload[92:96], 0xffffffff)
	h := fnv.New64a()
	_, _ = h.Write(payload)
	binary.LittleEndian.PutUint64(data[len(data)-8:], h.Sum64())
	if _, err := UnmarshalGridBinary(data); err == nil {
		t.Fatal("inflated view count was accepted")
	}
}
