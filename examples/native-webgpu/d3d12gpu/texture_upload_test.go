package d3d12gpu

import (
	"math"
	"testing"
)

func TestCheckedTextureUploadLayoutRejectsOverflowingSourceRange(t *testing.T) {
	// Two rows of a 1-pixel-wide RGBA upload with bytesPerRow at MaxInt:
	// the required source length (height-1)*bytesPerRow+rowBytes overflows
	// int, which previously let the length check pass with 4 source bytes
	// and panicked on the second row copy.
	_, _, _, ok := checkedTextureUploadLayout(4, 1, 2, 1, 0, 0, math.MaxInt, 2, 1, 2, 4)
	if ok {
		t.Fatal("overflowing source range was accepted")
	}
}

func TestCheckedTextureUploadLayoutRejectsInvalidExtents(t *testing.T) {
	tests := []struct {
		name string
		args [11]int // blockSize, destW, destH, destLayers, level, layer, bytesPerRow, rowsPerImage, width, height, dataLen
	}{
		{"width beyond mip", [11]int{4, 2, 2, 1, 0, 0, 12, 2, 3, 2, 24}},
		{"height beyond mip level", [11]int{4, 4, 4, 1, 1, 0, 8, 3, 2, 3, 24}},
		{"layer beyond texture", [11]int{4, 1, 1, 1, 0, 1, 4, 1, 1, 1, 4}},
		{"short source", [11]int{4, 1, 2, 1, 0, 0, 4, 2, 1, 2, 7}},
		{"row bytes too small", [11]int{4, 1, 1, 1, 0, 0, 3, 1, 1, 1, 4}},
		{"level overflows uint32 cast", [11]int{4, 1, 1, 1, 1 << 32, 0, 4, 1, 1, 1, 4}},
		{"huge width overflows row bytes", [11]int{4, math.MaxInt, 1, 1, 0, 0, math.MaxInt, 1, math.MaxInt / 2, 1, 4}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, _, ok := checkedTextureUploadLayout(tc.args[0], tc.args[1], tc.args[2], tc.args[3], tc.args[4], tc.args[5], tc.args[6], tc.args[7], tc.args[8], tc.args[9], tc.args[10]); ok {
				t.Fatalf("descriptor %v was accepted", tc.args)
			}
		})
	}
}

func TestCheckedTextureUploadLayoutAcceptsValidUpload(t *testing.T) {
	rowBytes, pitch, stagingSize, ok := checkedTextureUploadLayout(4, 2, 2, 1, 0, 0, 8, 2, 2, 2, 16)
	if !ok {
		t.Fatal("valid upload was rejected")
	}
	if rowBytes != 8 || pitch != 768 || stagingSize != 1536 {
		t.Fatalf("layout = rowBytes %d pitch %d staging %d, want 8/768/1536", rowBytes, pitch, stagingSize)
	}
	// A sub-extent of a mip level is valid.
	if _, _, _, ok := checkedTextureUploadLayout(4, 4, 4, 1, 1, 0, 4, 1, 1, 1, 4); !ok {
		t.Fatal("valid mip sub-extent was rejected")
	}
}
