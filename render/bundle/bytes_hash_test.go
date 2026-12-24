package bundle

import (
	"slices"
	"testing"

	"m31labs.dev/gosx/engine"
)

// TestBytesHash64IsXXHash64 checks reference values of the published algorithm.
// The lengths reach every branch: 32-byte blocks, 8 bytes, 4 bytes and single
// bytes.
func TestBytesHash64IsXXHash64(t *testing.T) {
	for in, want := range map[string]uint64{
		"":     0xef46db3751d8e999,
		"a":    0xd24ec4f1a98c6e5b,
		"as":   0x1c330fb2d66be179,
		"asd":  0x631c37ce72a97393,
		"asdf": 0x415872f599cea71e,
		"Call me Ishmael. Some years ago--never mind how long precisely-": 0x02a2e85470d6fd96,
	} {
		if got := bytesHash64([]byte(in)); got != want {
			t.Errorf("bytesHash64(%q) = %#x, want %#x", in, got, want)
		}
	}
}

// triangleAndLines has a triangle that casts a static shadow, and twelve lines
// of one color.
func triangleAndLines(x, y, green float64) engine.RenderBundle {
	b := engine.RenderBundle{
		Camera:    engine.RenderCamera{Z: 5, FOV: 1, Near: 0.1, Far: 100},
		Materials: []engine.RenderMaterial{{Kind: "standard", Color: "#ffffff"}},
		Lights:    []engine.RenderLight{{Kind: "directional", Intensity: 1, CastShadow: true, DirectionY: -1}},
		Objects: []engine.RenderObject{
			{ID: "triangle", Kind: "model-mesh", VertexCount: 3, CastShadow: true, StaticShadow: true},
			{ID: "lines", Kind: "line-list", VertexOffset: 3, VertexCount: 24},
		},
		WorldPositions: make([]float64, (3+24)*3),
		WorldNormals:   []float64{0, 0, 1, 0, 0, 1, 0, 0, 1},
		WorldColors:    slices.Repeat([]float64{1, green, 1, 1}, 3+24),
	}
	corners := []float64{0, y, 0, x, 0, 0}
	copy(b.WorldPositions, corners)
	copy(b.WorldPositions[3*3:], corners)
	return b
}

// TestFrameFollowsPairedChanges changes signs and round numbers in pairs. Such
// changes cancel in a weak hash, and then the old picture or shadow stays.
func TestFrameFollowsPairedChanges(t *testing.T) {
	staticBox := func(x, y float64) engine.RenderBundle {
		b := staticShadowBundle(0.3, x, true)
		b.InstancedMeshes[0].Transforms[13] = y
		return b
	}
	cutOut := func(u, v float64) engine.RenderBundle {
		b := triangleAndLines(5, 3, 0.25)
		b.Materials[0].AlphaCutoff = 0.5
		b.WorldUVs = []float64{0, 0, u, 0, 0, v}
		return b
	}
	for _, change := range []struct {
		name     string
		from, to engine.RenderBundle
		wrote    string
		shadows  [2]int // static shadow passes in each frame
	}{
		{"turned triangle", triangleAndLines(5, 3, 0.25), triangleAndLines(-5, -3, 0.25), "bundle.object.positions:", [2]int{1, 1}},
		{"turned line", triangleAndLines(5, 3, 0.25), triangleAndLines(-5, -3, 0.25), "bundle.worldLine.positions", [2]int{1, 1}},
		{"recolored lines", triangleAndLines(5, 3, 0.25), triangleAndLines(5, 3, 1), "bundle.worldLine.colors", [2]int{1, 0}},
		{"turned texture of a cut-out triangle", cutOut(1, 1), cutOut(-1, -1), "bundle.object.uvs:", [2]int{1, 1}},
		{"instance through the origin", staticBox(5, 3), staticBox(-5, -3), "bundle.cull.input:", [2]int{1, 1}},
		{"instance from the origin", staticBox(0, 0), staticBox(2, 2), "bundle.cull.input:", [2]int{1, 1}},
	} {
		t.Run(change.name, func(t *testing.T) {
			d := newFakeDevice()
			r, err := New(Config{Device: d, Surface: fakeSurface{}})
			if err != nil {
				t.Fatalf("New: %v", err)
			}
			defer r.Destroy()

			for i, b := range []engine.RenderBundle{change.from, change.to} {
				d.queue.writes = nil
				if err := r.Frame(b, 320, 240, float64(i)*0.016); err != nil {
					t.Fatalf("Frame: %v", err)
				}
				if got := countWritesTo(d, change.wrote); got != 1 {
					t.Errorf("frame %d wrote %s %d times, want 1", i, change.wrote, got)
				}
				if got := countStaticShadowPasses(d.encoders[i]); got != change.shadows[i] {
					t.Errorf("frame %d drew %d static shadow passes, want %d", i, got, change.shadows[i])
				}
			}
		})
	}
}
