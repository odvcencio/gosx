package main

import (
	"crypto/sha256"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"m31labs.dev/gosx/assetpipe/texture"
	"m31labs.dev/gosx/assetpipe/texture/bc7"
	"m31labs.dev/gosx/render/bundle/ktx2"
)

func TestTerrainDetailMips(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "public", "models", "scene3d-bench", detailName))
	if err != nil {
		t.Fatal(err)
	}
	metadata, err := ktx2.KeyValues(data)
	if err != nil {
		t.Fatal(err)
	}
	if metadata["GoSXBake"] != "elio-webgpu" || metadata["GoSXSeed"] != fmt.Sprint(detailSeed) ||
		metadata["GoSXKernelSHA256"] != fmt.Sprintf("%x", sha256.Sum256(detailSource)) {
		t.Fatal("baked detail no longer matches its Elio source and seed")
	}
	image, err := ktx2.Parse(data)
	if err != nil {
		t.Fatal(err)
	}
	if image.Format != ktx2.VkFormatR8G8B8A8Unorm || image.Width != detailWidth || image.Height != detailWidth ||
		len(image.Levels) != texture.MipLevelCount(detailWidth, detailWidth) || image.Layers != 1 || image.Faces != 1 {
		t.Fatalf("invalid linear detail texture: %dx%d, format %d, %d levels, %d layers, %d faces",
			image.Width, image.Height, image.Format, len(image.Levels), image.Layers, image.Faces)
	}

	base := image.Levels[0].Bytes
	const width = detailWidth
	height := func(x, y int) float64 {
		x, y = (x+width)%width, (y+width)%width
		return float64(base[4*(y*width+x)+2]) / 255
	}
	for y := range width {
		for x := range width {
			i := 4 * (y*width + x)
			dx := (height(x+1, y) - height(x-1, y)) * (.018 * width)
			dy := (height(x, y+1) - height(x, y-1)) * (.018 * width)
			sx, sy := (float64(base[i])-128)/127, (float64(base[i+1])-128)/127
			// Allow quantization of two heights and one encoded slope.
			if math.Abs(sx-math.Max(-1, math.Min(1, dx))) > .023 ||
				math.Abs(sy-math.Max(-1, math.Min(1, dy))) > .023 {
				t.Fatalf("detail pixel (%d,%d) has slopes (%g,%g), want wrapped difference (%g,%g)", x, y, sx, sy, dx, dy)
			}
			if moment := 2 * float64(base[i+3]) / 255; math.Abs(moment-sx*sx-sy*sy) > .021 {
				t.Fatalf("detail pixel (%d,%d) has an invalid second moment %g", x, y, moment)
			}
		}
	}

	for mip, level := range image.Levels[1:] {
		span := 1 << (mip + 1)
		size := width / span
		if level.Width != size || level.Height != size || len(level.Bytes) != 4*size*size {
			t.Fatalf("mip %d has invalid dimensions or byte count", mip+1)
		}
		for y := range size {
			for x := range size {
				var sum [4]int
				for dy := range span {
					for dx := range span {
						i := 4 * ((y*span+dy)*width + x*span + dx)
						for c := range sum {
							sum[c] += int(base[i+c])
						}
					}
				}
				for c, total := range sum {
					mean := float64(total) / float64(span*span)
					got := float64(level.Bytes[4*(y*size+x)+c])
					if math.Abs(mean-got) > 1 {
						t.Fatalf("mip %d pixel (%d,%d) channel %d = %g, want box mean %g within 1 code", mip+1, x, y, c, got, mean)
					}
				}
			}
		}
	}
	last := image.Levels[len(image.Levels)-1].Bytes
	if last[0] < 127 || last[0] > 129 || last[1] < 127 || last[1] > 129 || last[3] <= 2 {
		t.Fatalf("1x1 mip should tend to a flat normal with retained variance, got %v", last)
	}
}

func TestTerrainDetailBC7Parts(t *testing.T) {
	read := func(name string) []byte {
		t.Helper()
		data, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "public", "models", "scene3d-bench", name))
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	readPart := func(name string) (*ktx2.Image, string) {
		t.Helper()
		data := read(name)
		image, err := ktx2.Parse(data)
		if err != nil {
			t.Fatal(err)
		}
		metadata, err := ktx2.KeyValues(data)
		if err != nil {
			t.Fatal(err)
		}
		if image.Format != ktx2.VkFormatBC7UnormBlock || image.Faces != 1 || image.Layers != 1 {
			t.Fatalf("%s is not a 2D linear BC7 texture", name)
		}
		return image, metadata["GoSXMipChain"]
	}
	reference, _, _, err := texture.DecodeKTX2(read(detailName))
	if err != nil {
		t.Fatal(err)
	}
	head, headID := readPart(detailRefinementName)
	tail, tailID := readPart(detailPreviewName)
	levels := append(slices.Clone(head.Levels), tail.Levels...)
	if len(head.Levels) != detailPreviewMip || len(levels) != len(reference) {
		t.Fatalf("expected %d refinement and %d total mips, got %d and %d", detailPreviewMip, len(reference), len(head.Levels), len(levels))
	}
	hash := sha256.New()
	for mip, level := range levels {
		_, _ = hash.Write(level.Bytes)
		source := reference[mip]
		if level.Width != source.Width || level.Height != source.Height {
			t.Fatalf("mip %d has the wrong dimensions", mip)
		}
		decoded, err := bc7.Decode(level.Bytes, level.Width, level.Height, bc7.Linear)
		if err != nil {
			t.Fatal(err)
		}
		// Bound the error in the material's derived GGX alpha at its
		// strongest slope perturbation and lowest base roughness.
		alpha := func(pixel []float32) float64 {
			x, y := (float64(pixel[0])*255-128)/127, (float64(pixel[1])*255-128)/127
			variance := math.Max(0, 2*float64(pixel[3])-x*x-y*y)
			const base = .66 * .66
			return math.Sqrt(base*base + .42*.42*variance)
		}
		errors := make([]float64, level.Width*level.Height)
		for i := range errors {
			errors[i] = math.Abs(alpha(decoded.Pix[4*i:]) - alpha(source.Pix[4*i:]))
		}
		slices.Sort(errors)
		if p99 := errors[(99*len(errors)-1)/100]; p99 > .02 {
			t.Errorf("mip %d p99 GGX alpha error %g exceeds 0.02", mip, p99)
		}
		if len(errors) == 1 {
			for c, value := range decoded.Pix {
				if math.Abs(float64(value-source.Pix[c])) > 1.001/255 {
					t.Errorf("1x1 mip channel %d differs by more than one code", c)
				}
			}
		}
	}
	if actual := fmt.Sprintf("%x", hash.Sum(nil)); headID != actual || tailID != actual {
		t.Fatalf("BC7 assets carry different chain identities: %q, %q, want %q", headID, tailID, actual)
	}
}
