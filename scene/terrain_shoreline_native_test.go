//go:build !js || !wasm

package scene

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"go/build"
	"image"
	"image/png"
	"math"
	"slices"
	"strings"
	"testing"
)

func pinnedShorelineTerrain(t *testing.T) *Terrain {
	t.Helper()
	h, err := HeightmapFromFunc(65, 65, func(u, v float64) float64 {
		return clampFloat(0.9-math.Hypot(u-0.45, v-0.55)*1.6+0.1*u, 0, 1)
	})
	if err != nil {
		t.Fatal(err)
	}
	return &Terrain{Heightmap: h, Width: 160, HeightScale: 30, Position: Vector3{Y: -12}}
}

func TestBakeShorelineNativeBytesArePinned(t *testing.T) {
	// Every Go version must bake the same pixels. The bytes of the PNG also
	// depend on compress/flate, whose output changed in Go 1.27, so each case
	// has a digest for both. To regenerate them, run this test and copy the
	// "got" hashes from the failure messages.
	flate := 0
	if slices.Contains(build.Default.ReleaseTags, "go1.27") {
		flate = 1
	}
	cases := []struct {
		resolution int
		pixels     string
		sum        [2]string // up to Go 1.26, and since Go 1.27
	}{
		{
			resolution: 0,
			pixels:     "5e7f068e0ad3c59b237cfc4265fa8f43d3772af6e56d3bed3f88f54f94d3d966",
			sum: [2]string{
				"fc899c65484459711af58a90cb711a05264667d46829ff66524dedcb71450776",
				"7990e70d73a421596b172a2a47796def2d9661ab03d99f9b84a16319b87a124d",
			},
		},
		{
			resolution: 32,
			pixels:     "ac8af1113854db90d4a93c44c5102882e4ca26bbab37ac421c724a4f61a306dc",
			sum: [2]string{
				"6d8984e7f26599207a2caa6579f4724891b889a2b124e23d1d1258748fd79741",
				"176255ba1f89ec58e625f43dd8b6702a98c4e2425344510655eb2c153a638ada",
			},
		},
	}
	for _, c := range cases {
		b, err := BakeShoreline(pinnedShorelineTerrain(t), 0, OceanShoreline{Resolution: c.resolution, Distance: 24})
		if err != nil {
			t.Fatal(err)
		}
		if got := shorelineDigest([]byte(b.Src)); got != c.sum[flate] {
			t.Errorf("resolution %d: sha256 = %s, want %s (len %d)", c.resolution, got, c.sum[flate], len(b.Src))
		}
		encoded, err := base64.StdEncoding.DecodeString(strings.TrimPrefix(b.Src, "data:image/png;base64,"))
		if err != nil {
			t.Fatal(err)
		}
		img, err := png.Decode(bytes.NewReader(encoded))
		if err != nil {
			t.Fatal(err)
		}
		rgba, ok := img.(*image.RGBA)
		if !ok {
			t.Fatalf("resolution %d: decoded as %T, want an opaque 8-bit image", c.resolution, img)
		}
		if got := shorelineDigest(rgba.Pix); got != c.pixels {
			t.Errorf("resolution %d: pixels sha256 = %s, want %s (%v)", c.resolution, got, c.pixels, rgba.Rect)
		}
	}
}

func shorelineDigest(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}
