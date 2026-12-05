package palette

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"os"
	"reflect"
	"runtime"
	"sync"
	"testing"
	"time"
)

var updateVectors = flag.Bool("update-vectors", false, "rewrite testdata/bridge-v1.json")

// Two palettes at size 64. The ramp has one colour per cell. The second puts
// 0x101010 and 0x111111 in one cell (16*64/255 = 17*64/255 = 4), which forces
// an exact-colour override.
var bridgePalettes = map[string][]uint32{
	"ramp":      goldenColors,
	"colliding": {0x101010, 0x111111, 0x000000, 0xff0000, 0x00ff00, 0x0000ff, 0xffff00, 0xff00ff, 0x00ffff, 0xffffff, 0x804020, 0x2060c0},
}

func TestAtlasEqualsLUT(t *testing.T) {
	for name, colors := range bridgePalettes {
		lut := mustLUT(t, colors, nil)
		g := lut.GPUSnap(0.03)
		if g.Side != 512 || g.TilesPerRow != 8 || len(g.Atlas) != 512*512*4 {
			t.Fatalf("%s: atlas %dx%d tiles %d bytes %d", name, g.Side, g.Side, g.TilesPerRow, len(g.Atlas))
		}
		cells := 0
		for b := 0; b < 64; b++ {
			for y := 0; y < 64; y++ {
				for x := 0; x < 64; x++ {
					n, p, tt := lut.Cell(x, y, b)
					i := ((y+(b/8)*64)*512 + x + (b%8)*64) * 4
					if i != AtlasIndex(64, x, y, b) {
						t.Fatalf("%s: AtlasIndex(%d,%d,%d) = %d, want %d", name, x, y, b, AtlasIndex(64, x, y, b), i)
					}
					if got := g.Atlas[i : i+4]; got[0] != n || got[1] != p || got[2] != tt || got[3] != 255 {
						t.Fatalf("%s: cell %d,%d,%d atlas %v, LUT %d %d %d 255", name, x, y, b, got, n, p, tt)
					}
					cells++
				}
			}
		}
		if cells != 262144 {
			t.Fatalf("checked %d cells", cells)
		}
		for i, c := range colors {
			if g.PaletteRow[i*4] != byte(c>>16) || g.PaletteRow[i*4+1] != byte(c>>8) || g.PaletteRow[i*4+2] != byte(c) || g.PaletteRow[i*4+3] != 255 {
				t.Fatalf("%s: palette row %d", name, i)
			}
		}
		for i := len(colors) * 4; i < len(g.PaletteRow); i++ {
			if g.PaletteRow[i] != 0 {
				t.Fatalf("%s: unused palette byte %d is %d", name, i, g.PaletteRow[i])
			}
		}
		for v := 0; v < 256; v++ {
			if int(g.Cells[v]) != min(63, v*64/255) {
				t.Fatalf("cell of %d = %d", v, g.Cells[v])
			}
		}
		if (name == "colliding") != (len(g.Overrides) > 0) {
			t.Fatalf("%s: %d overrides", name, len(g.Overrides))
		}
	}
}

func TestAtlasSideAndIndex(t *testing.T) {
	for _, c := range []struct{ size, side, tiles int }{{2, 4, 2}, {4, 8, 2}, {5, 15, 3}, {8, 24, 3}, {16, 64, 4}, {64, 512, 8}, {256, 4096, 16}} {
		side, tiles := AtlasSide(c.size)
		if side != c.side || tiles != c.tiles {
			t.Errorf("AtlasSide(%d) = %d,%d want %d,%d", c.size, side, tiles, c.side, c.tiles)
		}
	}
	if AtlasIndex(64, 63, 63, 63) != ((63+7*64)*512+63+7*64)*4 || AtlasIndex(64, 64, 0, 0) != -1 || AtlasIndex(64, 0, -1, 0) != -1 || AtlasIndex(1, 0, 0, 0) != -1 {
		t.Error("AtlasIndex corner or bounds")
	}
}

// sweepSnap compares GPUSnap.Pixel with Snap for all 16,777,216 colours at all
// 16 Bayer cells. Snap gets the whole colour cube as a 4096 x 4096 image
// (pixel i is colour i) at each of the 16 origin shifts, so every colour meets
// every matrix cell.
func sweepSnap(t *testing.T, lut *LUT, strength float64) {
	const w, h = 4096, 4096
	g := lut.GPUSnap(strength)
	src := make([]byte, w*h*4)
	for i := 0; i < w*h; i++ {
		src[i*4], src[i*4+1], src[i*4+2], src[i*4+3] = byte(i>>16), byte(i>>8), byte(i), 255
	}
	dst := make([]byte, len(src))
	workers := min(4, runtime.NumCPU())
	var bad sync.Map
	for oy := 0; oy < 4; oy++ {
		for ox := 0; ox < 4; ox++ {
			copy(dst, src)
			var wg sync.WaitGroup
			for k := 0; k < workers; k++ {
				y0, y1 := k*h/workers, (k+1)*h/workers
				wg.Add(1)
				go func() {
					defer wg.Done()
					Snap(dst[y0*w*4:y1*w*4], w, y1-y0, lut, ox, oy+y0, strength)
					for y := y0; y < y1; y++ {
						row := ((y + oy) & 3) * 4
						for x := 0; x < w; x++ {
							i := (y*w + x) * 4
							r, gr, b := g.Pixel(src[i], src[i+1], src[i+2], row+((x+ox)&3))
							if dst[i] != r || dst[i+1] != gr || dst[i+2] != b || dst[i+3] != 255 {
								bad.Store(y*w+x, [3]int{ox, oy, 0})
							}
						}
					}
				}()
			}
			wg.Wait()
		}
	}
	n := 0
	bad.Range(func(k, v any) bool {
		if n < 5 {
			t.Errorf("colour %06x differs (origin %v)", k.(int), v)
		}
		n++
		return true
	})
	if n > 0 {
		t.Fatalf("%d colours differ from Snap", n)
	}
}

func TestGPUSnapEqualsSnapAllColours(t *testing.T) {
	if testing.Short() {
		t.Skip("full sweep of 16,777,216 colours x 16 Bayer cells; skipped with -short")
	}
	if raceEnabled {
		// The sweep is integer arithmetic on unshared data: the race detector
		// finds nothing in it and makes it about 50 times slower.
		t.Skip("full sweep skipped under -race; the plain test run covers it")
	}
	for name, colors := range bridgePalettes {
		start := time.Now()
		sweepSnap(t, mustLUT(t, colors, nil), 0.03)
		t.Logf("%s: 268,435,456 comparisons in %v", name, time.Since(start).Round(time.Millisecond))
	}
}

// Other strengths change only the 16 thresholds, so a stride covers them.
func TestGPUSnapStrengths(t *testing.T) {
	for name, colors := range bridgePalettes {
		lut := mustLUT(t, colors, nil)
		for _, s := range []float64{0, 0.03, 0.25, 1, 4} {
			g := lut.GPUSnap(s)
			if g.Thresholds != SnapThresholds(s) {
				t.Fatalf("thresholds for %v", s)
			}
			for i := 0; i < 1<<24; i += 251 {
				for k := 0; k < 16; k++ {
					px := []byte{byte(i >> 16), byte(i >> 8), byte(i), 7}
					// k as a position: x&3 = k&3, y&3 = k>>2.
					Snap(px, 1, 1, lut, k&3, k>>2, s)
					r, gr, b := g.Pixel(byte(i>>16), byte(i>>8), byte(i), k)
					if px[0] != r || px[1] != gr || px[2] != b {
						t.Fatalf("%s strength %v colour %06x cell %d", name, s, i, k)
					}
				}
			}
		}
	}
}

func TestGPUSnapPixelAllocs(t *testing.T) {
	g := mustLUT(t, bridgePalettes["colliding"], nil).GPUSnap(0.03)
	n := testing.AllocsPerRun(100, func() { g.Pixel(0x11, 0x11, 0x11, 5); g.Pixel(1, 2, 3, 9) })
	if n != 0 {
		t.Errorf("Pixel allocates %v", n)
	}
}

func TestGPUSnapDeterministicAndIndependent(t *testing.T) {
	lut := mustLUT(t, bridgePalettes["colliding"], nil)
	a, b := lut.GPUSnap(0.03), lut.GPUSnap(0.03)
	if !reflect.DeepEqual(a, b) {
		t.Fatal("two exports differ")
	}
	a.Atlas[0] ^= 0xff
	if n, _, _ := lut.Cell(0, 0, 0); n == a.Atlas[0] {
		t.Fatal("atlas aliases the LUT")
	}
}

// vectors is the file client/runtime/lit2d/palette-bridge.test.mts also reads.
type vectors struct {
	Version     int       `json:"version"`
	Note        string    `json:"note"`
	Bayer       [16]uint8 `json:"bayer"`
	Small       smallCase `json:"small"`
	Full        fullCase  `json:"full"`
	LayoutProbe []probe   `json:"layoutProbes"`
}

type smallCase struct {
	Size       int        `json:"size"`
	Side       int        `json:"side"`
	Colors     []string   `json:"colors"`
	AtlasHex   string     `json:"atlasHex"`
	PaletteHex string     `json:"paletteRowHex"`
	Overrides  [][2]uint  `json:"overrides"`
	Strengths  []float64  `json:"strengths"`
	Thresholds [][16]int  `json:"thresholds"`
	Grid       gridSweep  `json:"grid"`
	Samples    []snapCase `json:"samples"`
}

type gridSweep struct {
	Note   string   `json:"note"`
	Levels []int    `json:"levels"`
	SHA256 []string `json:"sha256PerStrength"`
}

type snapCase struct {
	Strength int    `json:"strengthIndex"`
	RGB      [3]int `json:"rgb"`
	K        int    `json:"k"`
	Out      [3]int `json:"out"`
}

type fullCase struct {
	Note        string `json:"note"`
	Size        int    `json:"size"`
	Side        int    `json:"side"`
	AtlasSHA256 string `json:"atlasSha256"`
	PaletteSHA  string `json:"paletteRowSha256"`
}

type probe struct {
	Size int    `json:"size"`
	Cell [3]int `json:"cell"`
	XY   [2]int `json:"xy"`
}

// smallColors includes a pair of colours that share a cell at size 8, so the
// override list is not empty.
var smallColors = []uint32{0x000000, 0x1c1c1c, 0x1e1e1e, 0x808080, 0xffffff, 0xd02020, 0x20c040, 0x2040d0, 0xf0d020, 0x8030a0, 0x30c0d0, 0x604020}

func buildVectors(t *testing.T) *vectors {
	v := &vectors{Version: 1, Bayer: bayer4,
		Note: "Generated by render/palette bridge_test.go (go test ./render/palette -run TestVectorsFile -update-vectors). Do not edit."}
	small := mustLUT(t, smallColors, &Options{Size: 8, MaxDitherDist: 0.25, ChromaWeight: 4, DeadZone: 0.08})
	strengths := []float64{0, 0.03, 1}
	g := small.GPUSnap(0.03)
	s := &v.Small
	s.Size, s.Side = g.Size, g.Side
	for _, c := range smallColors {
		s.Colors = append(s.Colors, hex.EncodeToString([]byte{byte(c >> 16), byte(c >> 8), byte(c)}))
	}
	s.AtlasHex, s.PaletteHex = hex.EncodeToString(g.Atlas), hex.EncodeToString(g.PaletteRow)
	s.Overrides = [][2]uint{}
	for _, o := range g.Overrides {
		s.Overrides = append(s.Overrides, [2]uint{uint(o.RGB), uint(o.Color)})
	}
	s.Strengths = strengths
	// The grid is every 17th level: 16^3 colours x 16 cells, three output
	// bytes each, in the order strength, r, g, b, k (k fastest).
	for i := 0; i < 256; i += 17 {
		s.Grid.Levels = append(s.Grid.Levels, i)
	}
	s.Grid.Note = "sha256 of 3-byte outputs, loops r, g, b over levels then k 0..15 (k fastest), one digest per strength"
	for si, st := range strengths {
		gs := small.GPUSnap(st)
		var th [16]int
		for i, x := range gs.Thresholds {
			th[i] = int(x)
		}
		s.Thresholds = append(s.Thresholds, th)
		h := sha256.New()
		for _, r := range s.Grid.Levels {
			for _, gr := range s.Grid.Levels {
				for _, b := range s.Grid.Levels {
					for k := 0; k < 16; k++ {
						or, og, ob := gs.Pixel(byte(r), byte(gr), byte(b), k)
						h.Write([]byte{or, og, ob})
					}
				}
			}
		}
		s.Grid.SHA256 = append(s.Grid.SHA256, hex.EncodeToString(h.Sum(nil)))
		for i := 0; i < 24; i++ { // spread over the cube; includes the exact palette colours below
			c := (i*0x0a3b57 + si*0x1357) & 0xffffff
			if i < len(smallColors) {
				c = int(smallColors[i])
			}
			r, gr, b := byte(c>>16), byte(c>>8), byte(c)
			k := (i*5 + si) & 15
			or, og, ob := gs.Pixel(r, gr, b, k)
			s.Samples = append(s.Samples, snapCase{si, [3]int{int(r), int(gr), int(b)}, k, [3]int{int(or), int(og), int(ob)}})
		}
	}
	full := mustLUT(t, goldenColors, nil).GPUSnap(0.03)
	fa, fp := sha256.Sum256(full.Atlas), sha256.Sum256(full.PaletteRow)
	v.Full = fullCase{Note: "default 64-cell LUT of a 16-step grey ramp (0x00..0xff step 0x11); layout only, the atlas bytes are not stored",
		Size: 64, Side: full.Side, AtlasSHA256: hex.EncodeToString(fa[:]), PaletteSHA: hex.EncodeToString(fp[:])}
	for _, c := range []struct {
		size    int
		r, g, b int
	}{{8, 0, 0, 0}, {8, 7, 7, 7}, {8, 3, 5, 8 - 1}, {64, 0, 0, 0}, {64, 63, 0, 0}, {64, 0, 63, 0}, {64, 0, 0, 8}, {64, 5, 6, 9}, {64, 63, 63, 63}, {16, 15, 1, 15}, {5, 4, 4, 4}} {
		i := AtlasIndex(c.size, c.r, c.g, c.b) / 4
		side, _ := AtlasSide(c.size)
		v.LayoutProbe = append(v.LayoutProbe, probe{c.size, [3]int{c.r, c.g, c.b}, [2]int{i % side, i / side}})
	}
	return v
}

func TestVectorsFile(t *testing.T) {
	const path = "testdata/bridge-v1.json"
	want, err := json.MarshalIndent(buildVectors(t), "", " ")
	if err != nil {
		t.Fatal(err)
	}
	want = append(want, '\n')
	if *updateVectors {
		if err := os.WriteFile(path, want, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(want) {
		t.Fatalf("%s is out of date; rerun with -update-vectors and review the diff", path)
	}
	var v vectors
	if err := json.Unmarshal(got, &v); err != nil || len(v.Small.Overrides) == 0 {
		t.Fatalf("decode: %v, overrides %d", err, len(v.Small.Overrides))
	}
}
