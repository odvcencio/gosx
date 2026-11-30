package texture

import (
	"testing"

	"m31labs.dev/gosx/render/bundle/ktx2"
)

func TestBuildMipStreamSplitsChainWithSharedHash(t *testing.T) {
	img := NewImage(16, 16)
	for i := range len(img.Pix) / 4 {
		img.Pix[i*4+0] = 0.25
		img.Pix[i*4+1] = 0.5
		img.Pix[i*4+2] = 0.75
		img.Pix[i*4+3] = 1.0
	}
	mips, err := MipChain(img, MipOptions{})
	if err != nil {
		t.Fatalf("MipChain failed: %v", err)
	}
	res, err := BuildMipStream(mips, MipStreamOptions{
		Codec:         "bc7-rgba-unorm",
		Quality:       BlockQualityFast,
		SplitMip:      2,
		Supercompress: true,
	})
	if err != nil {
		t.Fatalf("BuildMipStream failed: %v", err)
	}
	if res.ChainHash == "" || res.SplitMip != 2 || res.MipCount != len(mips) {
		t.Fatalf("unexpected MipStreamResult metadata: %+v", res)
	}

	prevImg, err := ktx2.Parse(res.Preview)
	if err != nil {
		t.Fatalf("Parse preview KTX2: %v", err)
	}
	refImg, err := ktx2.Parse(res.Refinement)
	if err != nil {
		t.Fatalf("Parse refinement KTX2: %v", err)
	}
	if len(prevImg.Levels) != len(mips)-2 || len(refImg.Levels) != 2 {
		t.Fatalf("unexpected level split: preview=%d refinement=%d total=%d", len(prevImg.Levels), len(refImg.Levels), len(mips))
	}

	kvPrev, err := ktx2.KeyValues(res.Preview)
	if err != nil {
		t.Fatalf("KeyValues preview: %v", err)
	}
	kvRef, err := ktx2.KeyValues(res.Refinement)
	if err != nil {
		t.Fatalf("KeyValues refinement: %v", err)
	}
	if kvPrev["GoSXMipChain"] != res.ChainHash || kvRef["GoSXMipChain"] != res.ChainHash {
		t.Fatalf("GoSXMipChain mismatch: prev=%q ref=%q want=%q", kvPrev["GoSXMipChain"], kvRef["GoSXMipChain"], res.ChainHash)
	}
	if kvPrev["KTXorientation"] != "rd" || kvRef["KTXorientation"] != "rd" {
		t.Fatalf("expected default KTXorientation=rd, got prev=%q ref=%q", kvPrev["KTXorientation"], kvRef["KTXorientation"])
	}

	encodedKTX, _, err := EncodeKTX2(mips, EncodeOptions{ColorSpace: SRGB, Channels: 4})
	if err != nil {
		t.Fatalf("EncodeKTX2: %v", err)
	}
	fromKTX, err := BuildMipStreamFromKTX2(encodedKTX, MipStreamOptions{Quality: BlockQualityFast})
	if err != nil {
		t.Fatalf("BuildMipStreamFromKTX2: %v", err)
	}
	if fromKTX.Codec != "bc7-rgba-unorm-srgb" {
		t.Fatalf("expected bc7-rgba-unorm-srgb for SRGB KTX2, got %q", fromKTX.Codec)
	}

	if _, err := BuildMipStream(mips[:1], MipStreamOptions{}); err == nil {
		t.Fatal("expected error for single-mip input")
	}
}
