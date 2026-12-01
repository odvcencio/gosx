package etc2

import (
	"bytes"
	"encoding/binary"
	"math"
	"testing"

	"m31labs.dev/gosx/render/bundle/ktx2"
)

func TestEncodeDecodeRGB8AndRGBA8RoundTrip(t *testing.T) {
	const w, h = 16, 16
	pix := make([]float32, w*h*4)
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			off := (y*w + x) * 4
			// Smooth gradients + step edge (representative of real albedo/ORM maps).
			edge := float32(0)
			if x >= 8 {
				edge = 0.25
			}
			pix[off+0] = 0.15 + 0.6*float32(x)/float32(w-1)
			pix[off+1] = 0.15 + 0.6*float32(y)/float32(h-1)
			pix[off+2] = 0.2 + edge + 0.3*float32(x+y)/float32(w+h-2)
			pix[off+3] = float32(y) / float32(h-1)
		}
	}

	for _, format := range []Format{FormatRGB8, FormatRGBA8} {
		for _, space := range []ColorSpace{Linear, SRGB} {
			enc, err := Encode(Source{Width: w, Height: h, Pix: pix}, Options{
				Format:  format,
				Space:   space,
				Quality: QualityBalanced,
				Workers: -1,
			})
			if err != nil {
				t.Fatalf("Encode(%v, %v): %v", format, space, err)
			}
			if want := EncodedSize(format, w, h); len(enc) != want {
				t.Fatalf("encoded len = %d, want %d", len(enc), want)
			}
			dec, err := Decode(enc, w, h, format, space)
			if err != nil {
				t.Fatalf("Decode(%v, %v): %v", format, space, err)
			}
			var sumSq float64
			var maxAlphaErr float64
			for i := 0; i < w*h; i++ {
				for c := 0; c < 3; c++ {
					d := float64(pix[i*4+c] - dec[i*4+c])
					sumSq += d * d
				}
				if format == FormatRGBA8 {
					da := math.Abs(float64(pix[i*4+3] - dec[i*4+3]))
					if da > maxAlphaErr {
						maxAlphaErr = da
					}
				} else if dec[i*4+3] != 1 {
					t.Fatalf("RGB8 decoded alpha = %v, want 1", dec[i*4+3])
				}
			}
			rmse := math.Sqrt(sumSq / float64(w*h*3))
			psnr := 20 * math.Log10(1.0/math.Max(rmse, 1e-6))
			if psnr < 32 {
				t.Errorf("format=%v space=%v PSNR=%.2f dB (< 32 dB)", format, space, psnr)
			}
			if format == FormatRGBA8 && maxAlphaErr > 0.05 {
				t.Errorf("format=%v maxAlphaErr=%.4f", format, maxAlphaErr)
			}
		}
	}
}

func TestKhronosSpecBitLayoutVector(t *testing.T) {
	// Differential mode (diff=1), vertical split (flip=0):
	// subblock 0 (x=0..1): R0=16 (132), G0=8 (66), B0=24 (198), table0=0 (+2,+8,-2,-8)
	// subblock 1 (x=2..3): dR=+2 -> R1=18 (148), dG=-1 (7) -> G1=7 (57), dB=+1 -> B1=25 (206), table1=2 (+9,+29,-9,-29)
	// pixel k=0 (x=0,y=0): idx=1 (MSB=0, LSB=1) -> +8 -> (140, 74, 206)
	// pixel k=8 (x=2,y=0): idx=2 (MSB=1, LSB=0) -> -9 -> (139, 48, 197)
	word := (uint64(16) << 59) | (uint64(2) << 56) |
		(uint64(8) << 51) | (uint64(7) << 48) |
		(uint64(24) << 43) | (uint64(1) << 40) |
		(uint64(0) << 37) | (uint64(2) << 34) |
		(uint64(1) << 33) | (uint64(0) << 32) |
		(uint64(1) << (16 + 8)) | // k=8 MSB=1
		(uint64(1) << 0) // k=0 LSB=1
	var blk [8]byte
	binary.BigEndian.PutUint64(blk[:], word)

	var out [16][4]uint8
	decodeETC2RGBBlock(blk[:], &out)
	if out[0][0] != 140 || out[0][1] != 74 || out[0][2] != 206 {
		t.Fatalf("pixel (0,0) = %v, want [140 74 206]", out[0][:3])
	}
	if out[8][0] != 139 || out[8][1] != 48 || out[8][2] != 197 {
		t.Fatalf("pixel (2,0) = %v, want [139 48 197]", out[8][:3])
	}
}

func TestWorkersDeterministicAndEdgePadding(t *testing.T) {
	const w, h = 6, 7
	pix := make([]float32, w*h*4)
	for i := 0; i < w*h; i++ {
		pix[i*4+0] = float32((i*37)%255) / 255.0
		pix[i*4+1] = float32((i*73)%255) / 255.0
		pix[i*4+2] = float32((i*19)%255) / 255.0
		pix[i*4+3] = float32((i*53)%255) / 255.0
	}
	single, err := Encode(Source{Width: w, Height: h, Pix: pix}, Options{Format: FormatRGBA8, Workers: 1})
	if err != nil {
		t.Fatal(err)
	}
	multi, err := Encode(Source{Width: w, Height: h, Pix: pix}, Options{Format: FormatRGBA8, Workers: 4})
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(single, multi) {
		t.Fatal("parallel ETC2 encode diverged from single-threaded encode")
	}
	if len(single) != EncodedSize(FormatRGBA8, w, h) || len(single) != 2*2*16 {
		t.Fatalf("6x7 RGBA8 len = %d, want 64", len(single))
	}
}

func TestVkFormatConstantsAndOpaqueAlphaExact(t *testing.T) {
	if FormatRGB8.VkFormat(Linear) != ktx2.VkFormatETC2R8G8B8UnormBlock ||
		FormatRGB8.VkFormat(SRGB) != ktx2.VkFormatETC2R8G8B8SRGBBlock ||
		FormatRGBA8.VkFormat(Linear) != ktx2.VkFormatETC2R8G8B8A8UnormBlock ||
		FormatRGBA8.VkFormat(SRGB) != ktx2.VkFormatETC2R8G8B8A8SRGBBlock {
		t.Fatal("VkFormat constants mismatch render/bundle/ktx2")
	}

	pix := make([]float32, 16*4)
	for i := 0; i < 16; i++ {
		pix[i*4+0] = 0.5
		pix[i*4+1] = 0.25
		pix[i*4+2] = 0.75
		pix[i*4+3] = 1.0
	}
	enc, err := Encode(Source{Width: 4, Height: 4, Pix: pix}, Options{Format: FormatRGBA8})
	if err != nil {
		t.Fatal(err)
	}
	dec, err := Decode(enc, 4, 4, FormatRGBA8, Linear)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 16; i++ {
		if dec[i*4+3] != 1.0 {
			t.Fatalf("constant opaque alpha decoded as %v", dec[i*4+3])
		}
	}
}
