package scene

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"hash/fnv"
	"math"
	"os"
	"reflect"
	"strconv"
	"strings"
	"testing"
)

// terrainNoiseGolden is the FNV-64a digest of the samples of the TerrainNoise
// in TestGenerateHeightmapIsDeterministic.
const terrainNoiseGolden = 0x84f7084bb2f6f583

func planeHeightmap(t *testing.T, columns, rows int, f func(u, v float64) float64) *Heightmap {
	t.Helper()
	h, err := HeightmapFromFunc(columns, rows, f)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func TestHeightmapValidate(t *testing.T) {
	cases := map[string]*Heightmap{
		"nil":       nil,
		"too small": {Columns: 1, Rows: 4, Data: make([]uint16, 4)},
		"short":     {Columns: 3, Rows: 3, Data: make([]uint16, 8)},
	}
	for name, h := range cases {
		if h.Validate() == nil {
			t.Errorf("%s: Validate accepted an invalid heightmap", name)
		}
	}
	if err := (&Heightmap{Columns: 2, Rows: 2, Data: make([]uint16, 4)}).Validate(); err != nil {
		t.Fatalf("valid 2x2 heightmap rejected: %v", err)
	}
}

func TestHeightmapFromRawByteOrder(t *testing.T) {
	data := []byte{0x01, 0x02, 0x03, 0x04, 0xff, 0x00, 0x00, 0xff}
	little, err := HeightmapFromRaw(data, 2, 2, binary.LittleEndian)
	if err != nil {
		t.Fatal(err)
	}
	if want := []uint16{0x0201, 0x0403, 0x00ff, 0xff00}; !reflect.DeepEqual(little.Data, want) {
		t.Fatalf("little endian = %#x, want %#x", little.Data, want)
	}
	big, err := HeightmapFromRaw(data, 2, 2, binary.BigEndian)
	if err != nil {
		t.Fatal(err)
	}
	if big.Data[0] != 0x0102 {
		t.Fatalf("big endian first sample = %#x", big.Data[0])
	}
	if _, err := HeightmapFromRaw(data[:6], 2, 2, nil); err == nil {
		t.Fatal("short raw data accepted")
	}
}

func TestTerrainHeightAtMatchesPlaneExactly(t *testing.T) {
	// A plane is reproduced exactly by triangle interpolation, at samples and
	// between them.
	h := planeHeightmap(t, 65, 33, func(u, v float64) float64 { return 0.25*u + 0.5*v })
	terrain := &Terrain{Heightmap: h, Position: Vector3{X: 10, Y: -4, Z: 20}, Width: 128, Depth: 64, HeightScale: 40}
	for _, p := range [][2]float64{{-54, -12}, {0, 0}, {30.3, 7.7}, {73.99, 51.9}, {-53.5, 51.25}} {
		x, z := p[0], p[1]
		u := (x - (10 - 64)) / 128
		v := (z - (20 - 32)) / 64
		want := -4 + 40*(0.25*u+0.5*v)
		if got := terrain.HeightAt(x, z); math.Abs(got-want) > 40.0/65535*1.01 {
			t.Errorf("HeightAt(%v, %v) = %v, want %v", x, z, got, want)
		}
	}
	// Outside the terrain the query clamps to the nearest edge.
	if got, edge := terrain.HeightAt(-500, 0), terrain.HeightAt(-54, 0); got != edge {
		t.Errorf("outside query = %v, want edge height %v", got, edge)
	}
}

func TestTerrainHeightAtUsesSharedDiagonal(t *testing.T) {
	// One cell, corners 0,0,0,1 (only (1,1) raised). The diagonal from (0,0)
	// to (1,1) means the cell center sits at half the raised corner.
	h := &Heightmap{Columns: 2, Rows: 2, Data: []uint16{0, 0, 0, 65535}}
	terrain := &Terrain{Heightmap: h, Width: 2, Depth: 2, HeightScale: 10}
	if got := terrain.HeightAt(0, 0); math.Abs(got-5) > 1e-9 {
		t.Fatalf("center height = %v, want 5 (diagonal split)", got)
	}
	// Below the diagonal (fx > fz) the height follows corners 00,10,11.
	if got := terrain.HeightAt(0.5, -0.5); math.Abs(got-2.5) > 1e-9 {
		t.Fatalf("(fx=0.75,fz=0.25) height = %v, want 2.5", got)
	}
}

func TestTerrainNormalAndSlope(t *testing.T) {
	// Height rises 1 m per meter of X: a 45 degree slope facing -X.
	h := planeHeightmap(t, 33, 33, func(u, v float64) float64 { return u })
	terrain := &Terrain{Heightmap: h, Width: 32, HeightScale: 32}
	s := terrain.Sample(3, -2)
	want := Vector3{X: -math.Sqrt2 / 2, Y: math.Sqrt2 / 2}
	if math.Abs(s.Normal.X-want.X) > 1e-3 || math.Abs(s.Normal.Y-want.Y) > 1e-3 || math.Abs(s.Normal.Z) > 1e-3 {
		t.Fatalf("normal = %+v, want %+v", s.Normal, want)
	}
	if math.Abs(s.Slope-45) > 0.1 {
		t.Fatalf("slope = %v, want 45", s.Slope)
	}
	if !s.Inside || terrain.Sample(100, 0).Inside {
		t.Fatal("Inside does not follow the terrain rectangle")
	}
	if n := terrain.NormalAt(0, 0); math.Abs(n.X*n.X+n.Y*n.Y+n.Z*n.Z-1) > 1e-9 {
		t.Fatalf("NormalAt is not unit length: %+v", n)
	}
}

func TestGenerateHeightmapIsDeterministic(t *testing.T) {
	noise := TerrainNoise{Seed: 42, Columns: 129, Rows: 97, Octaves: 5, Ridged: 0.4, Island: 0.6}
	a := GenerateHeightmap(noise)
	b := GenerateHeightmap(noise)
	if !reflect.DeepEqual(a.Data, b.Data) {
		t.Fatal("same seed produced different samples")
	}
	other := GenerateHeightmap(TerrainNoise{Seed: 43, Columns: 129, Rows: 97, Octaves: 5, Ridged: 0.4, Island: 0.6})
	if reflect.DeepEqual(a.Data, other.Data) {
		t.Fatal("different seeds produced identical samples")
	}
	low, high := uint16(65535), uint16(0)
	for _, value := range a.Data {
		low, high = min(low, value), max(high, value)
	}
	if low != 0 || high != 65535 {
		t.Fatalf("generated range = %d..%d, want the full 16-bit range", low, high)
	}
	// The golden digest pins the generator across platforms (amd64, arm64,
	// js/wasm). Update it only on an intended generator change.
	sum := fnv.New64a()
	_ = binary.Write(sum, binary.LittleEndian, a.Data)
	if got, want := sum.Sum64(), uint64(terrainNoiseGolden); got != want {
		t.Fatalf("generator digest = %#x, want %#x", got, want)
	}
}

func TestTerrainLODTable(t *testing.T) {
	flat := planeHeightmap(t, 257, 257, func(u, v float64) float64 { return 0.3*u + 0.1*v })
	lod := computeTerrainLOD(flat, 256, 256)
	// 256 m over 256 texels: root 256 m = 32 quads * 1 m * 2^3.
	if lod.levels != 4 || lod.spacing != 1 {
		t.Fatalf("levels=%d spacing=%v, want 4 and 1", lod.levels, lod.spacing)
	}
	for level, value := range lod.errors {
		if value > 1.0/65535 {
			t.Fatalf("a plane has error %v at level %d", value, level)
		}
	}
	rough := GenerateHeightmap(TerrainNoise{Seed: 7, Columns: 257, Rows: 257})
	errs := computeTerrainLOD(rough, 512, 512).errors
	if errs[0] > 1e-9 {
		t.Fatalf("finest level error %v, want 0 where the grid matches the samples", errs[0])
	}
	for level := 1; level < len(errs); level++ {
		if errs[level] < errs[level-1] {
			t.Fatalf("errors not monotonic: %v", errs)
		}
	}
	if errs[len(errs)-1] <= 0 {
		t.Fatalf("coarsest level of a noisy map has no error: %v", errs)
	}
}

func TestTerrainSceneIRDefaultsAndHeights(t *testing.T) {
	h := GenerateHeightmap(TerrainNoise{Seed: 1, Columns: 65, Rows: 65})
	terrain := &Terrain{Heightmap: h, Position: Vector3{Y: -3}}
	ir := terrain.SceneIR()
	if ir == nil {
		t.Fatal("valid terrain lowered to nil")
	}
	if ir.ID != "terrain" || ir.SizeX != 256 || ir.SizeZ != 256 || ir.HeightScale != 32 || ir.PixelError != 1 || ir.TriplanarSlope != 35 {
		t.Fatalf("defaults not applied: %+v", ir)
	}
	if ir.MinX != -128 || ir.MinZ != -128 || ir.BaseY != -3 || ir.MinHeight != -3 || ir.MaxHeight != 29 {
		t.Fatalf("frame wrong: minX=%v minZ=%v baseY=%v range %v..%v", ir.MinX, ir.MinZ, ir.BaseY, ir.MinHeight, ir.MaxHeight)
	}
	if !ir.CastShadow || !ir.ReceiveShadow {
		t.Fatal("shadows default off")
	}
	if len(ir.Layers) != 1 || ir.Layers[0].Color != defaultTerrainLayerColor || ir.Layers[0].MinHeight != -terrainOpenHeight {
		t.Fatalf("default layer = %+v", ir.Layers)
	}
	if len(ir.LODErrors) != ir.Levels {
		t.Fatalf("lodErrors has %d entries for %d levels", len(ir.LODErrors), ir.Levels)
	}
	raw, err := base64.StdEncoding.DecodeString(ir.Heights)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := HeightmapFromRaw(raw, ir.Columns, ir.Rows, binary.LittleEndian)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(decoded.Data, h.Data) {
		t.Fatal("wire heights do not round-trip")
	}

	withSrc := &Terrain{Heightmap: h, Src: " /terrain.r16 ", CastShadow: Bool(false)}
	srcIR := withSrc.SceneIR()
	if srcIR.Src != "/terrain.r16" || srcIR.Heights != "" || srcIR.CastShadow {
		t.Fatalf("Src mode: src=%q heights=%d castShadow=%v", srcIR.Src, len(srcIR.Heights), srcIR.CastShadow)
	}
	if (&Terrain{}).SceneIR() != nil || (*Terrain)(nil).SceneIR() != nil {
		t.Fatal("terrain without a heightmap must lower to nil")
	}
}

func TestTerrainLayerLowering(t *testing.T) {
	layers := make([]TerrainLayer, 6)
	layers[1] = TerrainLayer{Albedo: " rock.png ", MinSlope: 30, MaxSlope: 120, MinHeight: Float(4), Roughness: 3}
	got := lowerTerrainLayers(layers)
	if len(got) != TerrainMaxLayers {
		t.Fatalf("lowered %d layers, want %d", len(got), TerrainMaxLayers)
	}
	rock := got[1]
	if rock.Albedo != "rock.png" || rock.Color != "#ffffff" || rock.MinSlope != 30 || rock.MaxSlope != 90 || rock.MinHeight != 4 || rock.MaxHeight != terrainOpenHeight || rock.Roughness != 1 {
		t.Fatalf("rock layer = %+v", rock)
	}
	if got[0].Color != "#808080" || got[0].Scale != 4 || got[0].HeightBlend != 2 || got[0].SlopeBlend != 6 {
		t.Fatalf("empty layer defaults = %+v", got[0])
	}
}

func TestTerrainEnvironmentWire(t *testing.T) {
	h := GenerateHeightmap(TerrainNoise{Seed: 3, Columns: 33, Rows: 33})
	props := Props{Environment: Environment{
		FogDensity: 0.01,
		Terrain:    &Terrain{Heightmap: h, Splat: &SplatMap{Columns: 1, Rows: 1, Data: []byte{255, 0, 0, 0}}},
	}}
	sceneIR := props.SceneIR()
	if sceneIR.Environment.Terrain == nil || sceneIR.Environment.IsZero() {
		t.Fatal("terrain did not lower into the environment")
	}
	direct, err := json.Marshal(sceneIR)
	if err != nil {
		t.Fatal(err)
	}
	legacy, err := json.Marshal(sceneIR.legacyProps())
	if err != nil {
		t.Fatal(err)
	}
	var a, b any
	if err := json.Unmarshal(direct, &a); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(legacy, &b); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(a, b) {
		t.Fatalf("direct and legacy terrain wire differ\n%s\n%s", direct, legacy)
	}
	if !strings.Contains(string(direct), `"terrain":{"id":"terrain"`) || !strings.Contains(string(direct), `"splat":{"columns":1,"rows":1,"data":"/wAAAA=="}`) {
		t.Fatalf("terrain wire missing: %s", direct)
	}
	// Lowering twice reuses the cached heights string.
	first := h.derived(256, 256)
	second := h.derived(256, 256)
	if first != second {
		t.Fatal("derived heightmap data is recomputed on every lowering")
	}
}

func TestTerrainValidateRejectsBadInput(t *testing.T) {
	h := GenerateHeightmap(TerrainNoise{Seed: 1, Columns: 9, Rows: 9})
	bad := []*Terrain{
		{Heightmap: h, Width: -1},
		{Heightmap: h, Position: Vector3{X: math.NaN()}},
		{Heightmap: h, Splat: &SplatMap{Columns: 2, Rows: 2, Data: make([]byte, 4)}},
	}
	for i, terrain := range bad {
		if terrain.Validate() == nil || terrain.SceneIR() != nil {
			t.Errorf("case %d: invalid terrain accepted", i)
		}
		if terrain.HeightAt(0, 0) != 0 {
			t.Errorf("case %d: invalid terrain answered a height query", i)
		}
	}
}

// TestTerrainBrowserFixture pins the browser parity fixture: a TerrainIR and
// Go height queries that client/js/scene3d-terrain.test.mts replays against the
// browser's decoder and height function. Set GOSX_UPDATE_TERRAIN_FIXTURE=1 to
// rewrite it after an intended change.
func TestTerrainBrowserFixture(t *testing.T) {
	h := GenerateHeightmap(TerrainNoise{Seed: 11, Columns: 33, Rows: 25, Ridged: 0.5})
	terrain := &Terrain{Heightmap: h, Position: Vector3{X: 4, Y: -6, Z: -3}, Width: 96, Depth: 72, HeightScale: 30,
		Layers: []TerrainLayer{{Color: "#556b2f"}, {Color: "#8a8a8a", MinSlope: 30}}}
	type query struct {
		X, Z, Height float64
		Normal       Vector3
	}
	type gust struct {
		X, Z, T, VX, VZ float64
	}
	wind := &Wind{Direction: 30, Speed: 6, Gust: 0.4, GustScale: 20}
	fixture := struct {
		Terrain *TerrainIR `json:"terrain"`
		Queries []query    `json:"queries"`
		Wind    *WindIR    `json:"wind"`
		Gusts   []gust     `json:"gusts"`
	}{Terrain: terrain.SceneIR(), Wind: wind.SceneIR()}
	for i := 0; i < 12; i++ {
		x, z, t := float64(float64(i)*7.3)-30, float64(float64(i%5)*11.1)-20, float64(i)*0.37
		v := wind.Sample(x, z, t)
		fixture.Gusts = append(fixture.Gusts, gust{X: x, Z: z, T: t, VX: v.X, VZ: v.Z})
	}
	for i := 0; i < 40; i++ {
		// Explicit conversions keep the inputs identical on fusing builds (arm64).
		x := -44 + float64(float64(i%8)*12.9) + float64(float64(i)*0.37)
		z := -39 + float64(float64(i/8)*17.3) + float64(float64(i%3)*0.71)
		s := terrain.Sample(x, z)
		fixture.Queries = append(fixture.Queries, query{X: x, Z: z, Height: s.Height, Normal: s.Normal})
	}
	got, err := json.MarshalIndent(fixture, "", " ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')
	path := "../client/js/testdata/scene3d-terrain-fixture.json"
	if os.Getenv("GOSX_UPDATE_TERRAIN_FIXTURE") == "1" {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read fixture (set GOSX_UPDATE_TERRAIN_FIXTURE=1 to create it): %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatal("browser terrain fixture is stale; rerun with GOSX_UPDATE_TERRAIN_FIXTURE=1")
	}
}

func TestHeightmapDimensionsOverflowRejected(t *testing.T) {
	if strconv.IntSize < 64 {
		t.Skip("dimension overflow trigger needs a 64-bit int")
	}
	columns, rows := 1<<32, 1<<32 // Product wraps to zero on 64-bit int.
	if _, err := HeightmapFromRaw(nil, columns, rows, nil); err == nil {
		t.Fatal("HeightmapFromRaw accepted wrapping dimensions")
	}
	called := false
	if _, err := HeightmapFromFunc(columns, rows, func(u, v float64) float64 {
		called = true
		return 0
	}); err == nil {
		t.Fatal("HeightmapFromFunc accepted wrapping dimensions")
	}
	if called {
		t.Fatal("HeightmapFromFunc invoked callback for rejected dimensions")
	}
	if err := (&Heightmap{Columns: columns, Rows: rows}).Validate(); err == nil {
		t.Fatal("Validate accepted wrapping dimensions")
	}
	// The generator halves oversized grids into range.
	generated := GenerateHeightmap(TerrainNoise{Columns: 20000, Rows: 20000, Octaves: 1})
	if err := generated.Validate(); err != nil {
		t.Fatalf("generated heightmap invalid: %v", err)
	}
	if generated.Columns != 2500 || generated.Rows != 2500 {
		t.Fatalf("generator reduced to %dx%d, want 2500x2500", generated.Columns, generated.Rows)
	}
}

func TestTerrainTilesSceneIRAndZeroWireLeak(t *testing.T) {
	hSingle := planeHeightmap(t, 17, 17, func(u, v float64) float64 { return 0.2*u + 0.3*v })
	single := &Terrain{Heightmap: hSingle, Width: 64, Depth: 64, HeightScale: 16}
	singleData, err := json.Marshal(single.SceneIR())
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{`"tiles"`, `"tileLoadRadius"`, `"tileUnloadRadius"`} {
		if strings.Contains(string(singleData), key) {
			t.Fatalf("single terrain leaked %s into wire JSON: %s", key, singleData)
		}
	}
	// Even if radii are set without any tiles, nothing leaks onto the wire.
	singleWithRadii := &Terrain{
		Heightmap:        hSingle,
		Width:            64,
		Depth:            64,
		HeightScale:      16,
		TileLoadRadius:   100,
		TileUnloadRadius: 150,
	}
	singleRadiiData, err := json.Marshal(singleWithRadii.SceneIR())
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(singleData, singleRadiiData) {
		t.Fatalf("single terrain with radii differed from plain single terrain\nplain: %s\nradii: %s", singleData, singleRadiiData)
	}

	hWest := GenerateHeightmap(TerrainNoise{Seed: 5, Columns: 17, Rows: 17})
	hEast := GenerateHeightmap(TerrainNoise{Seed: 9, Columns: 17, Rows: 17})
	tiled := &Terrain{
		ID:               "world",
		TileLoadRadius:   120,
		TileUnloadRadius: 180,
		Tiles: []TerrainTile{
			{
				ID:          "west",
				Heightmap:   hWest,
				MinX:        0,
				MinZ:        0,
				Width:       64,
				Depth:       64,
				BaseY:       -2,
				HeightScale: 20,
				Splat:       &SplatMap{Columns: 1, Rows: 1, Data: []byte{255, 0, 0, 0}},
			},
			{
				Heightmap:   hEast,
				Src:         " /tiles/east.r16 ",
				MinX:        64,
				MinZ:        0,
				Width:       64,
				Depth:       64,
				BaseY:       -2,
				HeightScale: 20,
			},
		},
	}
	ir := tiled.SceneIR()
	if ir == nil {
		t.Fatal("valid tiled terrain lowered to nil")
	}
	if ir.ID != "world" || ir.TileLoadRadius != 120 || ir.TileUnloadRadius != 180 {
		t.Fatalf("tiled header wrong: %+v", ir)
	}
	if ir.MinX != 0 || ir.MinZ != 0 || ir.SizeX != 128 || ir.SizeZ != 64 {
		t.Fatalf("tiled bounds wrong: minX=%v minZ=%v sizeX=%v sizeZ=%v", ir.MinX, ir.MinZ, ir.SizeX, ir.SizeZ)
	}
	if len(ir.Tiles) != 2 {
		t.Fatalf("len(Tiles) = %d, want 2", len(ir.Tiles))
	}
	west, east := ir.Tiles[0], ir.Tiles[1]
	if west.ID != "west" || west.Columns != 17 || west.Rows != 17 || west.Heights == "" || west.Src != "" || west.Splat == nil {
		t.Fatalf("west tile lowering wrong: %+v", west)
	}
	if west.MinX != 0 || west.MinZ != 0 || west.SizeX != 64 || west.SizeZ != 64 || west.BaseY != -2 || west.HeightScale != 20 {
		t.Fatalf("west tile frame wrong: %+v", west)
	}
	if len(west.LODErrors) != west.Levels || west.Levels < 1 || west.Spacing <= 0 {
		t.Fatalf("west tile LOD wrong: levels=%d spacing=%v errors=%v", west.Levels, west.Spacing, west.LODErrors)
	}
	raw, err := base64.StdEncoding.DecodeString(west.Heights)
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := HeightmapFromRaw(raw, west.Columns, west.Rows, binary.LittleEndian)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(decoded.Data, hWest.Data) {
		t.Fatal("west tile wire heights do not round-trip")
	}
	if east.ID != "tile-1" || east.Src != "/tiles/east.r16" || east.Heights != "" || east.Splat != nil {
		t.Fatalf("east tile lowering wrong: %+v", east)
	}
	tiledData, err := json.Marshal(ir)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{`"tiles"`, `"tileLoadRadius":120`, `"tileUnloadRadius":180`, `"src":"/tiles/east.r16"`} {
		if !strings.Contains(string(tiledData), key) {
			t.Fatalf("tiled wire missing %s: %s", key, tiledData)
		}
	}
}

func TestTerrainTilesMultiTileQueries(t *testing.T) {
	hA := planeHeightmap(t, 9, 9, func(u, v float64) float64 { return 0.2 })
	hB := planeHeightmap(t, 9, 9, func(u, v float64) float64 { return 0.5 })
	hC := planeHeightmap(t, 9, 9, func(u, v float64) float64 { return 0.8 })
	terrain := &Terrain{
		Tiles: []TerrainTile{
			{ID: "a", Heightmap: hA, MinX: 0, MinZ: 0, Width: 32, Depth: 32, BaseY: 0, HeightScale: 10},
			{ID: "b", Heightmap: hB, MinX: 32, MinZ: 0, Width: 32, Depth: 32, BaseY: 5, HeightScale: 10},
			{ID: "c", Heightmap: hC, MinX: 0, MinZ: 32, Width: 32, Depth: 32, BaseY: -1, HeightScale: 10},
		},
	}
	if !terrain.Contains(10, 10) || !terrain.Contains(48, 10) || !terrain.Contains(10, 48) {
		t.Fatal("Contains returned false inside a tile")
	}
	// Empty corner of the L-shaped layout is outside all tiles.
	if terrain.Contains(48, 48) || terrain.Contains(-5, 10) {
		t.Fatal("Contains returned true outside all tiles")
	}
	bMin, bMax := terrain.Bounds()
	if bMin.X != 0 || bMin.Z != 0 || bMax.X != 64 || bMax.Z != 64 {
		t.Fatalf("Bounds XZ = %+v..%+v, want (0,0)..(64,64)", bMin, bMax)
	}
	if math.Abs(bMin.Y-2) > 1e-3 || math.Abs(bMax.Y-10) > 1e-3 {
		t.Fatalf("Bounds Y = %v..%v, want 2..10", bMin.Y, bMax.Y)
	}
	if got := terrain.HeightAt(10, 10); math.Abs(got-2) > 1e-3 {
		t.Fatalf("HeightAt tile A = %v, want 2", got)
	}
	if got := terrain.HeightAt(48, 10); math.Abs(got-10) > 1e-3 {
		t.Fatalf("HeightAt tile B = %v, want 10", got)
	}
	if got := terrain.HeightAt(10, 48); math.Abs(got-7) > 1e-3 {
		t.Fatalf("HeightAt tile C = %v, want 7", got)
	}
	// Outside all tiles clamps to the nearest tile edge.
	if got := terrain.HeightAt(-20, 10); math.Abs(got-2) > 1e-3 {
		t.Fatalf("HeightAt clamped to A = %v, want 2", got)
	}
	if got := terrain.HeightAt(100, 10); math.Abs(got-10) > 1e-3 {
		t.Fatalf("HeightAt clamped to B = %v, want 10", got)
	}
	sIn := terrain.Sample(48, 10)
	if !sIn.Inside || math.Abs(sIn.Height-10) > 1e-3 || math.Abs(sIn.Normal.Y-1) > 1e-6 || sIn.Slope > 1e-3 {
		t.Fatalf("Sample inside tile B = %+v", sIn)
	}
	sOut := terrain.Sample(48, 48)
	if sOut.Inside {
		t.Fatalf("Sample in empty corner marked Inside: %+v", sOut)
	}
}

func TestTerrainTilesBoundarySeamNormalContinuity(t *testing.T) {
	// Symmetric ridge peaking along x = 32: west tile slopes up toward the seam,
	// east tile slopes down away from it. Their unblended one-sided normals
	// point in opposite X directions, while the blended seam normal points up.
	hWest := planeHeightmap(t, 33, 33, func(u, v float64) float64 {
		return 0.5 + 0.4*math.Sin(u*math.Pi/2)
	})
	hEast := planeHeightmap(t, 33, 33, func(u, v float64) float64 {
		return 0.5 + 0.4*math.Sin((1+u)*math.Pi/2)
	})
	terrain := &Terrain{
		Tiles: []TerrainTile{
			{ID: "west", Heightmap: hWest, MinX: 0, MinZ: 0, Width: 32, Depth: 32, HeightScale: 20},
			{ID: "east", Heightmap: hEast, MinX: 32, MinZ: 0, Width: 32, Depth: 32, HeightScale: 20},
		},
	}
	for _, z := range []float64{4, 16, 28} {
		nLeft := terrain.NormalAt(32-1e-7, z)
		nSeam := terrain.NormalAt(32, z)
		nRight := terrain.NormalAt(32+1e-7, z)
		sSeam := terrain.Sample(32, z)
		for name, n := range map[string]Vector3{"left": nLeft, "seam": nSeam, "right": nRight, "sample": sSeam.Normal} {
			length := math.Sqrt(n.X*n.X + n.Y*n.Y + n.Z*n.Z)
			if math.Abs(length-1) > 1e-9 {
				t.Errorf("z=%v %s normal not unit length: %+v (len=%v)", z, name, n, length)
			}
		}
		if math.Abs(nSeam.X) > 1e-4 || math.Abs(nSeam.Y-1) > 1e-4 || math.Abs(nSeam.Z) > 1e-4 {
			t.Errorf("z=%v blended seam normal = %+v, want ~{0, 1, 0}", z, nSeam)
		}
		if math.Abs(nLeft.X-nRight.X) > 1e-5 || math.Abs(nLeft.Y-nRight.Y) > 1e-5 || math.Abs(nLeft.Z-nRight.Z) > 1e-5 {
			t.Errorf("z=%v seam normal discontinuous: left=%+v right=%+v", z, nLeft, nRight)
		}
		if math.Abs(nSeam.X-sSeam.Normal.X) > 1e-9 || math.Abs(nSeam.Y-sSeam.Normal.Y) > 1e-9 || math.Abs(nSeam.Z-sSeam.Normal.Z) > 1e-9 {
			t.Errorf("z=%v NormalAt=%+v differs from Sample.Normal=%+v", z, nSeam, sSeam.Normal)
		}
	}
}

func TestTerrainTilesValidate(t *testing.T) {
	h := GenerateHeightmap(TerrainNoise{Seed: 1, Columns: 9, Rows: 9})
	// Valid tiled terrain with Heightmap == nil and duplicate empty IDs.
	ok := &Terrain{
		TileLoadRadius:   50,
		TileUnloadRadius: 80,
		Tiles: []TerrainTile{
			{Heightmap: h, MinX: 0, MinZ: 0, Width: 32, Depth: 32},
			{Heightmap: h, MinX: 32, MinZ: 0, Width: 32, Depth: 32},
		},
	}
	if err := ok.Validate(); err != nil {
		t.Fatalf("valid tiled terrain rejected: %v", err)
	}
	if ok.SceneIR() == nil {
		t.Fatal("valid tiled terrain lowered to nil")
	}

	cases := map[string]*Terrain{
		"missing heightmap": {
			Tiles: []TerrainTile{{ID: "a", MinX: 0, MinZ: 0, Width: 32, Depth: 32}},
		},
		"invalid heightmap": {
			Tiles: []TerrainTile{{ID: "a", Heightmap: &Heightmap{Columns: 1, Rows: 1, Data: []uint16{0}}}},
		},
		"negative width": {
			Tiles: []TerrainTile{{ID: "a", Heightmap: h, Width: -1}},
		},
		"negative depth": {
			Tiles: []TerrainTile{{ID: "a", Heightmap: h, Depth: -1}},
		},
		"negative heightScale": {
			Tiles: []TerrainTile{{ID: "a", Heightmap: h, HeightScale: -1}},
		},
		"non-finite minX": {
			Tiles: []TerrainTile{{ID: "a", Heightmap: h, MinX: math.Inf(1)}},
		},
		"non-finite minZ": {
			Tiles: []TerrainTile{{ID: "a", Heightmap: h, MinZ: math.NaN()}},
		},
		"non-finite baseY": {
			Tiles: []TerrainTile{{ID: "a", Heightmap: h, BaseY: math.Inf(-1)}},
		},
		"bad splat": {
			Tiles: []TerrainTile{{ID: "a", Heightmap: h, Splat: &SplatMap{Columns: 2, Rows: 2, Data: make([]byte, 4)}}},
		},
		"unload less than load": {
			TileLoadRadius:   100,
			TileUnloadRadius: 50,
			Tiles:            []TerrainTile{{ID: "a", Heightmap: h}},
		},
		"negative load radius": {
			TileLoadRadius: -1,
			Tiles:          []TerrainTile{{ID: "a", Heightmap: h}},
		},
		"non-finite unload radius": {
			TileUnloadRadius: math.NaN(),
			Tiles:            []TerrainTile{{ID: "a", Heightmap: h}},
		},
		"duplicate tile ID": {
			Tiles: []TerrainTile{
				{ID: "east", Heightmap: h, MinX: 0, MinZ: 0},
				{ID: " east ", Heightmap: h, MinX: 32, MinZ: 0},
			},
		},
		"blank tile ID collides with explicit default": {
			Tiles: []TerrainTile{
				{ID: "tile-1", Heightmap: h, MinX: 0, MinZ: 0},
				{ID: "   ", Heightmap: h, MinX: 32, MinZ: 0},
			},
		},
	}
	for name, terrain := range cases {
		if err := terrain.Validate(); err == nil {
			t.Errorf("%s: Validate accepted invalid tiled terrain", name)
		}
		if terrain.SceneIR() != nil {
			t.Errorf("%s: SceneIR did not lower invalid tiled terrain to nil", name)
		}
	}
}
