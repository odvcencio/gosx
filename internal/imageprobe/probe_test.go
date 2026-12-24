package imageprobe

import (
	"image"
	"image/png"
	"os"
	"path/filepath"
	"testing"
)

// Package imagepipe tests the formats and the limits through its own API. This
// test keeps the PNG decoder and the limits linked here without imagepipe.
func TestProbeWithoutImagepipe(t *testing.T) {
	path := filepath.Join(t.TempDir(), "small.png")
	file, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := png.Encode(file, image.NewGray(image.Rect(0, 0, 4, 3))); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	dims, format, err := Probe(path)
	if err != nil || format != "png" || dims != (Dimensions{Width: 4, Height: 3}) {
		t.Fatalf("Probe = %+v, %q, %v; want 4x3 png", dims, format, err)
	}
	if _, _, err := ProbeWithLimits(path, Limits{MaxDimension: 3}); err == nil {
		t.Fatal("ProbeWithLimits accepted an image over its limit")
	}
}
