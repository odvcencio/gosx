package worldstream

import (
	"encoding/binary"
	"hash/fnv"
	"math"
	"reflect"
	"testing"
)

func TestWorldStreamPartitionDeterminismAndPrioritySorting(t *testing.T) {
	objsA := []WorldObject{
		{ID: "tower_far", AssetURI: "models/tower.glb", Position: [3]float64{15800.25, 0, -14200.5}, Radius: 24, TriangleCount: 4000, ByteSize: 200000, Importance: 2.0, Tags: []string{"landmark", "tall"}},
		{ID: "rock_near_b", AssetURI: "models/rock.glb", Position: [3]float64{120.5, 2.0, 80.25}, Radius: 3, TriangleCount: 300, ByteSize: 12000, Importance: 1.0},
		{ID: "rock_near_a", AssetURI: "models/rock.glb", Position: [3]float64{10.125, 1.5, 15.75}, Radius: 2, TriangleCount: 250, ByteSize: 10000, Importance: 5.0},
		{ID: "bridge_mid", AssetURI: "models/bridge.glb", Position: [3]float64{1100.0, 10.0, 50.0}, Radius: 40, TriangleCount: 8000, ByteSize: 450000, Importance: 3.0, ImpostorAtlasURI: "impostors/bridge.ktx2"},
	}
	// Reversed input order must yield byte-identical manifest and digest.
	objsB := []WorldObject{objsA[3], objsA[2], objsA[1], objsA[0]}

	opts := PartitionOptions{
		CellSize:         512,
		LoadRadius:       2048,
		UnloadRadius:     2560,
		HLODDistance:     512,
		ImpostorDistance: 1536,
		ReferencePoint:   [3]float64{0, 0, 0},
	}

	mA, err := BuildWorldStreamManifest(objsA, opts)
	if err != nil {
		t.Fatalf("BuildWorldStreamManifest A failed: %v", err)
	}
	mB, err := BuildWorldStreamManifest(objsB, opts)
	if err != nil {
		t.Fatalf("BuildWorldStreamManifest B failed: %v", err)
	}

	if mA.DigestHex != mB.DigestHex {
		t.Fatalf("manifest digest not deterministic across input order: %s vs %s", mA.DigestHex, mB.DigestHex)
	}
	if len(mA.Cells) != 3 {
		t.Fatalf("expected 3 cells, got %d", len(mA.Cells))
	}

	// Closest cell (0,0,0) must be ranked first; far 15.8 km cell must be ranked last.
	if mA.Cells[0].Key != "0,0,0" {
		t.Fatalf("expected nearest cell 0,0,0 first, got %s", mA.Cells[0].Key)
	}
	if mA.Cells[2].Coord.X != 30 || mA.Cells[2].Coord.Z != -28 {
		t.Fatalf("unexpected far cell coord: %+v", mA.Cells[2].Coord)
	}

	// Verify cell-relative offset precision at 15.8 km.
	farCell := mA.Cells[2]
	farObj := farCell.Objects[0]
	reconstructedX := farCell.Origin[0] + float64(farObj.CellOffset[0])
	reconstructedZ := farCell.Origin[2] + float64(farObj.CellOffset[2])
	if math.Abs(reconstructedX-15800.25) > 1e-4 || math.Abs(reconstructedZ-(-14200.5)) > 1e-4 {
		t.Fatalf("cell offset reconstruction error: (%v, %v)", reconstructedX, reconstructedZ)
	}

	// Camera near far tower should rank far cell highest as "full" and origin cell as "culled".
	ranks := RankCellsForCamera(mA, [3]float64{15805, 5, -14195}, [3]float64{0, 0, -1})
	if ranks[0].CellKey != farCell.Key || ranks[0].Tier != "full" {
		t.Fatalf("expected far cell ranked first with full tier, got %+v", ranks[0])
	}
	if ranks[len(ranks)-1].Tier != "culled" {
		t.Fatalf("expected origin cell culled from 15.8 km away, got %+v", ranks[len(ranks)-1])
	}
}

func TestWorldStreamJSONAndBinaryCodecRoundTrip(t *testing.T) {
	m, err := BuildWorldStreamManifest([]WorldObject{
		{ID: "prop_1", AssetURI: "a.glb", Position: [3]float64{512.5, 3.25, -1024.75}, Radius: 4.5, TriangleCount: 600, ByteSize: 32768, Importance: 2, HLODLevel: 1, ImpostorAtlasURI: "imp/a.ktx2", Tags: []string{"z", "a"}},
		{ID: "prop_2", AssetURI: "b.glb", Position: [3]float64{-200.125, 0, 300.625}, Radius: 2.0, TriangleCount: 120, ByteSize: 8192},
	}, PartitionOptions{CellSize: 512})
	if err != nil {
		t.Fatalf("BuildWorldStreamManifest failed: %v", err)
	}

	jsonBytes, err := MarshalManifestJSON(m)
	if err != nil {
		t.Fatalf("MarshalManifestJSON failed: %v", err)
	}
	fromJSON, err := UnmarshalManifestJSON(jsonBytes)
	if err != nil {
		t.Fatalf("UnmarshalManifestJSON failed: %v", err)
	}
	if !reflect.DeepEqual(fromJSON, m) {
		t.Fatalf("JSON round-trip mismatch:\ngot:  %+v\nwant: %+v", fromJSON, m)
	}

	binBytes, err := MarshalManifestBinary(m)
	if err != nil {
		t.Fatalf("MarshalManifestBinary failed: %v", err)
	}
	fromBin, err := UnmarshalManifestBinary(binBytes)
	if err != nil {
		t.Fatalf("UnmarshalManifestBinary failed: %v", err)
	}
	if !reflect.DeepEqual(fromBin, m) {
		t.Fatalf("Binary round-trip mismatch:\ngot:  %+v\nwant: %+v", fromBin, m)
	}

	// Corrupt byte must fail checksum verification.
	corrupt := append([]byte(nil), binBytes...)
	corrupt[len(corrupt)-1] ^= 0xff
	if _, err := UnmarshalManifestBinary(corrupt); err == nil {
		t.Fatal("expected binary checksum error on corrupt payload")
	}
}

func TestUnmarshalManifestBinaryRejectsInflatedCellCount(t *testing.T) {
	data, err := MarshalManifestBinary(Manifest{})
	if err != nil {
		t.Fatal(err)
	}
	// cellCount is the fourth u32 in the payload.
	payload := data[:len(data)-8]
	binary.LittleEndian.PutUint32(payload[12:16], 0xffffffff)
	h := fnv.New64a()
	_, _ = h.Write(payload)
	binary.LittleEndian.PutUint64(data[len(data)-8:], h.Sum64())
	if _, err := UnmarshalManifestBinary(data); err == nil {
		t.Fatal("inflated cell count was accepted")
	}
}
